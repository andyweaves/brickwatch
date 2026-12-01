// Brickwatch server routes.
//
// - GET  /api/config                 namespace + identity disclosure for the client
// - GET  /api/whoami                 signed-in user (from Databricks Apps forwarded headers)
// - GET  /api/me                     the caller's followed tags + weekly digest channel (masked)
// - PUT  /api/me/tags                follow tags (and whether heavily used product areas count)
// - PUT  /api/me/digest              set the weekly digest channel (Slack or generic webhook)
// - DELETE /api/me/digest            stop the weekly digest
// - POST /api/me/digest/test         send a test message to the digest channel
// - PUT  /api/me/digest/schedule     digest schedule (off / hourly / daily / weekly, time zone) and lookback
// - POST /api/me/digest/send-now     send a digest now with the current settings (doesn't affect the schedule)
// Scheduled digests are sent by the app itself (server/routes/digest.ts).
//
// Each user has one row in Lakebase `subscriptions` ("My tags"); the weekly job reads it to personalise Genie and
// send digests (only rows with a channel).
// - POST /api/ask                    Genie chat (SSE). Runs as the app service principal and appends
//                                    "asked by: <email>" server-side so Genie can personalise answers.
//
// Webhook URLs are credentials: they are stored only in Lakebase (schema owned by the app SP),
// never returned to the browser unmasked, and never selected by the Genie/UC views.

import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import { setupDataRoutes } from './data';
import { digestMigrations, sendToChannel, setupDigestRoutes, startDigestScheduler } from './digest';
// Minimal shape of the genie plugin's stream events (the full union isn't exported from the server package).
type GenieStreamEvent = { type: string } & Record<string, unknown>;

interface BrickwatchAppKit {
  lakebase: { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
  genie: {
    sendMessage(alias: string, content: string, conversationId?: string, options?: { timeout?: number; signal?: AbortSignal }): AsyncGenerator<GenieStreamEvent>;
  };
  server: { extend(fn: (app: Application) => void): void };
}

const NS = process.env.BRICKWATCH_NS ?? 'main.brickwatch';
const LB_SCHEMA = (process.env.BRICKWATCH_LAKEBASE_SCHEMA ?? 'brickwatch').replace(/[^a-z0-9_]/gi, '');
const DEV_EMAIL = process.env.BRICKWATCH_DEV_EMAIL; // local development only (no forwarded headers)


// ------------------------------------------------------------------------------------------------
// Identity
// ------------------------------------------------------------------------------------------------
function callerEmail(req: Request): string | null {
  return req.header('x-forwarded-email') ?? DEV_EMAIL ?? null;
}

function requireEmail(req: Request, res: Response): string | null {
  const email = callerEmail(req);
  if (!email) res.status(401).json({ error: 'No signed-in user (x-forwarded-email missing)' });
  return email;
}

// ------------------------------------------------------------------------------------------------
// Lakebase schema (created and owned by the app's service principal on first start)
// ------------------------------------------------------------------------------------------------
const SCHEMA_SQL = [
  `CREATE SCHEMA IF NOT EXISTS ${LB_SCHEMA}`,
  `CREATE TABLE IF NOT EXISTS ${LB_SCHEMA}.subscriptions (
     id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     user_email    TEXT NOT NULL,
     name          TEXT NOT NULL,
     tags          TEXT[] NOT NULL DEFAULT '{}',
     product_areas TEXT[] NOT NULL DEFAULT '{}',
     stages        TEXT[] NOT NULL DEFAULT '{}',
     change_types  TEXT[] NOT NULL DEFAULT '{}',
     clouds        TEXT[] NOT NULL DEFAULT '{}',
     include_usage BOOLEAN NOT NULL DEFAULT TRUE,
     channel_type  TEXT NOT NULL CHECK (channel_type IN ('slack', 'webhook')),
     channel_url   TEXT NOT NULL,
     enabled       BOOLEAN NOT NULL DEFAULT TRUE,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS subscriptions_user_idx ON ${LB_SCHEMA}.subscriptions (user_email)`,
];

// Changes since the first version, applied on every start (idempotent; need table ownership, so they only take
// effect in the deployed app). v2: one "My tags" row per user, and the digest channel is optional.
const MIGRATIONS = [
  `ALTER TABLE ${LB_SCHEMA}.subscriptions ALTER COLUMN channel_type DROP NOT NULL`,
  `ALTER TABLE ${LB_SCHEMA}.subscriptions ALTER COLUMN channel_url DROP NOT NULL`,
  // v3: this early, never-used table is retired.
  `DROP TABLE IF EXISTS ${LB_SCHEMA}.deliveries`,
  // v4: per-user digest schedules, sent by the app (digest_deliveries records each send).
  ...digestMigrations(LB_SCHEMA),
];

async function ensureSchema(appkit: BrickwatchAppKit) {
  try {
    // DDL needs table ownership even with IF NOT EXISTS, so skip it when the tables are already there
    // (e.g. local development, where you're not the owning service principal).
    const { rows } = await appkit.lakebase.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'subscriptions'`,
      [LB_SCHEMA],
    );
    if (Number(rows[0]?.n) !== 1) {
      for (const stmt of SCHEMA_SQL) await appkit.lakebase.query(stmt);
      console.log(`[brickwatch] Lakebase schema ${LB_SCHEMA} created`);
    }
    for (const stmt of MIGRATIONS) {
      try {
        await appkit.lakebase.query(stmt);
      } catch (err) {
        console.warn(`[brickwatch] migration skipped (${(err as Error).message}): ${stmt}`);
      }
    }
  } catch (err) {
    console.warn('[brickwatch] Lakebase setup failed; subscription routes will error:', (err as Error).message);
  }
}

// ------------------------------------------------------------------------------------------------
// "My tags" profile
// ------------------------------------------------------------------------------------------------
const httpsUrl = z.string().url().refine((u) => {
  try {
    const url = new URL(u);
    // https only, and no localhost / bare IPs (keeps the app from being used to probe internal hosts)
    return url.protocol === 'https:' && !/^(localhost|\d+\.\d+\.\d+\.\d+|\[.*\])$/i.test(url.hostname);
  } catch {
    return false;
  }
}, 'Must be an https URL on a public hostname');

const TagsBody = z.object({
  tags: z.array(z.string().max(60)).max(60).default([]),
  include_usage: z.boolean().default(false),
  clouds: z.array(z.enum(['aws', 'azure', 'gcp'])).max(3).default([]), // empty = all clouds
});


const DigestBody = z
  .object({ channel_type: z.enum(['slack', 'webhook']), channel_url: httpsUrl })
  .refine((s) => s.channel_type !== 'slack' || s.channel_url.startsWith('https://hooks.slack.com/'), {
    message: 'Slack needs an incoming-webhook URL (https://hooks.slack.com/...)',
    path: ['channel_url'],
  });

const PROFILE_COLUMNS = `tags, include_usage, clouds, channel_type, digest_frequency, digest_hour, digest_weekday, digest_tz,
  digest_lookback, last_digest_at,
  (SELECT row_to_json(d) FROM (SELECT sent_at, trigger, status, recent_count, upcoming_count, detail
     FROM ${LB_SCHEMA}.digest_deliveries WHERE subscription_id = subscriptions.id ORDER BY sent_at DESC LIMIT 1) d) AS last_delivery,
  CASE WHEN channel_url IS NULL THEN NULL WHEN length(channel_url) > 12 THEN split_part(channel_url, '/', 3) || '/…' || right(channel_url, 4) ELSE '…' END AS channel_url_masked,
  updated_at`;

const EMPTY_PROFILE = {
  tags: [] as string[], include_usage: false, clouds: [] as string[], channel_type: null, channel_url_masked: null, updated_at: null,
  digest_frequency: 'weekly', digest_hour: 8, digest_weekday: 1, digest_tz: 'UTC', digest_lookback: 'since_last', last_digest_at: null, last_delivery: null,
};

// ------------------------------------------------------------------------------------------------
// Routes
// ------------------------------------------------------------------------------------------------
export async function setupBrickwatchRoutes(appkit: BrickwatchAppKit) {
  await ensureSchema(appkit);

  startDigestScheduler(appkit, LB_SCHEMA);

  appkit.server.extend((app) => {
    setupDataRoutes(appkit, app);
    setupDigestRoutes(appkit, app, LB_SCHEMA, requireEmail);

    app.get('/api/config', (_req, res) => {
      res.json({ ns: NS, executesAs: 'service_principal' });
    });

    app.get('/api/whoami', (req, res) => {
      res.json({ email: callerEmail(req), user: req.header('x-forwarded-user') ?? null });
    });

    // The caller's single profile row (oldest, if earlier versions left several).
    const profileRow = async (email: string) =>
      (await appkit.lakebase.query(
        `SELECT id, ${PROFILE_COLUMNS} FROM ${LB_SCHEMA}.subscriptions WHERE user_email = $1 ORDER BY created_at LIMIT 1`,
        [email],
      )).rows[0];

    const upsertProfile = async (email: string, set: string, params: unknown[]) => {
      const existing = await profileRow(email);
      if (existing) {
        await appkit.lakebase.query(`UPDATE ${LB_SCHEMA}.subscriptions SET ${set}, enabled = TRUE, updated_at = now() WHERE id = $1`, [existing.id, ...params]);
      } else {
        const { rows } = await appkit.lakebase.query(
          `INSERT INTO ${LB_SCHEMA}.subscriptions (user_email, name) VALUES ($1, 'My tags') RETURNING id`, [email]);
        await appkit.lakebase.query(`UPDATE ${LB_SCHEMA}.subscriptions SET ${set}, updated_at = now() WHERE id = $1`, [rows[0].id, ...params]);
      }
      const { id: _id, ...profile } = (await profileRow(email)) ?? {};
      return profile;
    };

    const fail = (res: Response, what: string) => (err: unknown) => {
      console.error(`${what} failed`, err);
      res.status(500).json({ error: `Could not ${what}` });
    };

    app.get('/api/me', async (req, res) => {
      const email = requireEmail(req, res);
      if (!email) return;
      try {
        const row = await profileRow(email);
        if (!row) {
          res.json(EMPTY_PROFILE);
          return;
        }
        const { id: _id, ...profile } = row;
        res.json(profile);
      } catch (err) {
        fail(res, 'load your tags')(err);
      }
    });

    app.put('/api/me/tags', (req, res) => {
      const email = requireEmail(req, res);
      if (!email) return;
      const parsed = TagsBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }
      upsertProfile(email, 'tags = $2, include_usage = $3, clouds = $4', [parsed.data.tags, parsed.data.include_usage, parsed.data.clouds])
        .then((p) => res.json(p), fail(res, 'save your tags'));
    });

    app.put('/api/me/digest', (req, res) => {
      const email = requireEmail(req, res);
      if (!email) return;
      const parsed = DigestBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }
      upsertProfile(email, 'channel_type = $2, channel_url = $3', [parsed.data.channel_type, parsed.data.channel_url])
        .then((p) => res.json(p), fail(res, 'save the digest channel'));
    });

    app.delete('/api/me/digest', (req, res) => {
      const email = requireEmail(req, res);
      if (!email) return;
      upsertProfile(email, 'channel_type = NULL, channel_url = NULL', [])
        .then((p) => res.json(p), fail(res, 'remove the digest channel'));
    });

    app.post('/api/me/digest/test', async (req, res) => {
      const email = requireEmail(req, res);
      if (!email) return;
      try {
        const { rows } = await appkit.lakebase.query(
          `SELECT channel_type, channel_url FROM ${LB_SCHEMA}.subscriptions WHERE user_email = $1 AND channel_url IS NOT NULL ORDER BY created_at LIMIT 1`,
          [email],
        );
        const sub = rows[0] as { channel_type: 'slack' | 'webhook'; channel_url: string } | undefined;
        if (!sub) {
          res.status(404).json({ error: 'No digest channel set' });
          return;
        }
        await sendToChannel(sub.channel_type, sub.channel_url, {
          text: ':white_check_mark: Brickwatch test. Your weekly digest of features matching your tags will arrive here.',
          type: 'brickwatch.test',
        });
        res.json({ ok: true });
      } catch (err) {
        res.status(502).json({ error: `Test failed: ${(err as Error).message}` });
      }
    });

    // Genie chat as the app service principal, with the caller's identity added server-side.
    const AskBody = z.object({ content: z.string().trim().min(1).max(4000), conversationId: z.string().max(100).optional() });
    app.post('/api/ask', async (req, res) => {
      const parsed = AskBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'content is required' });
        return;
      }
      const email = callerEmail(req);
      const content = email ? `${parsed.data.content}\n\nasked by: ${email}` : parsed.data.content;

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      const abort = new AbortController();
      req.on('close', () => abort.abort());
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
      try {
        for await (const event of appkit.genie.sendMessage('default', content, parsed.data.conversationId, { signal: abort.signal })) {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      } catch (err) {
        if (!abort.signal.aborted) res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: (err as Error).message })}\n\n`);
      } finally {
        clearInterval(heartbeat);
        res.end();
      }
    });
  });
}
