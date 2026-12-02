// Brickwatch server routes.
//
// - GET  /api/config                 namespace + identity disclosure for the client
// - GET  /api/whoami                 signed-in user (from Databricks Apps forwarded headers)
// - GET  /api/me                     the caller's followed tags ("My tags") and clouds
// - PUT  /api/me/tags                follow tags (and whether heavily used product areas count)
// - /api/me/destinations*            digest destinations and schedules (server/routes/digest.ts)
//
// Each user has one row in Lakebase `subscriptions` ("My tags"); the job reads it to personalise Genie.
// - POST /api/ask                    Genie chat (SSE). Runs as the app service principal and appends
//                                    "asked by: <email>" server-side so Genie can personalise answers.
//
// Webhook URLs are credentials: they are stored only in Lakebase (schema owned by the app SP),
// never returned to the browser unmasked, and never selected by the Genie/UC views.

import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import { setupDataRoutes } from './data';
import { digestMigrations, setupDigestRoutes, startDigestScheduler } from './digest';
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
// Local development only: act as this user (AppKit's dev server otherwise forwards your own CLI identity).
const DEV_EMAIL = process.env.NODE_ENV === 'development' ? process.env.BRICKWATCH_DEV_EMAIL : undefined;


// ------------------------------------------------------------------------------------------------
// Identity
// ------------------------------------------------------------------------------------------------
function callerEmail(req: Request): string | null {
  return DEV_EMAIL ?? req.header('x-forwarded-email') ?? null;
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
const TagsBody = z.object({
  tags: z.array(z.string().max(60)).max(60).default([]),
  include_usage: z.boolean().default(false),
  clouds: z.array(z.enum(['aws', 'azure', 'gcp'])).max(3).default([]), // empty = all clouds
});


const PROFILE_COLUMNS = `tags, include_usage, clouds, updated_at`;

const EMPTY_PROFILE = { tags: [] as string[], include_usage: false, clouds: [] as string[], updated_at: null };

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
