// Digests: built from the Lakebase copy of Brickwatch's data and sent to each user's Slack / webhook channel on
// the schedule they chose (hourly, daily or weekly, in their own time zone), or on demand ("Send my digest now").
//
// Contents, filtered by the user's tags (plus heavily used products if include_usage) and clouds:
//   - Recent changes: stage moves and newly listed What's coming entries within the lookback
//     (since the last digest, or the last 7 / 30 / 90 days)
//   - Coming up: What's coming entries with an expected date in the next 90 days, soonest first
//
// Scheduled sends are claimed atomically (last_digest_at compare-and-set), so restarts or several app instances
// never send the same digest twice. Every send is recorded in digest_deliveries.

import type { Application, Request, Response } from 'express';
import { z } from 'zod';

interface Lakebase {
  lakebase: { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
}

const DATA = (process.env.BRICKWATCH_DATA_SCHEMA ?? 'brickwatch_data').replace(/[^a-z0-9_]/gi, '');
const CHECK_EVERY_MS = 5 * 60_000;
const UPCOMING_DAYS = 90;

export const FREQUENCIES = ['off', 'hourly', 'daily', 'weekly'] as const;
export const LOOKBACKS = ['since_last', '7', '30', '90'] as const;

export function digestMigrations(schema: string): string[] {
  const t = `${schema}.subscriptions`;
  return [
    // Existing channels keep the old behaviour (weekly, Monday morning) until the user changes it.
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_frequency TEXT NOT NULL DEFAULT 'weekly'`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_hour INT NOT NULL DEFAULT 8`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_weekday INT NOT NULL DEFAULT 1`, // ISO: 1 = Monday
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_tz TEXT NOT NULL DEFAULT 'UTC'`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_lookback TEXT NOT NULL DEFAULT 'since_last'`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS last_digest_at TIMESTAMPTZ`,
    `CREATE TABLE IF NOT EXISTS ${schema}.digest_deliveries (
       id              BIGSERIAL PRIMARY KEY,
       subscription_id UUID NOT NULL,
       user_email      TEXT NOT NULL,
       sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
       trigger         TEXT NOT NULL,          -- scheduled | now
       status          TEXT NOT NULL,          -- sent | failed
       recent_count    INT NOT NULL DEFAULT 0,
       upcoming_count  INT NOT NULL DEFAULT 0,
       since           TIMESTAMPTZ,
       detail          TEXT
     )`,
    `CREATE INDEX IF NOT EXISTS digest_deliveries_user_idx ON ${schema}.digest_deliveries (user_email, sent_at DESC)`,
  ];
}

export async function sendToChannel(type: 'slack' | 'webhook', url: string, payload: { text: string; [k: string]: unknown }) {
  const body = type === 'slack' ? { text: payload.text } : payload;
  const resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!resp.ok) throw new Error(`Channel responded ${resp.status}`);
}

interface Sub {
  id: string; user_email: string; tags: string[]; clouds: string[]; include_usage: boolean;
  channel_type: 'slack' | 'webhook'; channel_url: string; digest_lookback: string; last_digest_at: Date | null;
}

interface Item {
  section: 'recent' | 'upcoming'; kind: string; title: string; stage_label: string | null; product_area: string | null;
  url: string | null; change_type: string | null; cloud: string | null; expected_when: string | null; event_at: string | null;
  review: string[];
  matched: string[]; // labels of the user's own tags this item has
  via_usage: string[]; // labels of heavily used products it matched through (include_usage)
}

const text = (v: unknown) => (typeof v === 'string' ? v : null);
const toItem = (r: Record<string, unknown>): Item => ({
  section: r.section === 'upcoming' ? 'upcoming' : 'recent', kind: String(r.kind), title: String(r.title),
  stage_label: text(r.stage_label), product_area: text(r.product_area), url: text(r.url), change_type: text(r.change_type),
  cloud: text(r.cloud), expected_when: text(r.expected_when),
  event_at: r.event_at instanceof Date ? r.event_at.toISOString() : text(r.event_at),
  review: Array.isArray(r.review) ? r.review.map(String) : [],
  matched: Array.isArray(r.matched) ? r.matched.map(String) : [],
  via_usage: Array.isArray(r.via_usage) ? r.via_usage.map(String) : [],
});

function sinceFor(sub: Sub): Date {
  const days = sub.digest_lookback === 'since_last' ? null : Number(sub.digest_lookback);
  if (days) return new Date(Date.now() - days * 86_400_000);
  return sub.last_digest_at ?? new Date(Date.now() - 7 * 86_400_000); // first digest: last 7 days
}

async function digestItems(appkit: Lakebase, sub: Sub, since: Date): Promise<Item[]> {
  const { rows } = await appkit.lakebase.query(
    `WITH heavy AS (
       SELECT CASE WHEN $3 THEN coalesce((SELECT array_agg(tag) FROM ${DATA}.tags WHERE is_interest AND NOT tag = ANY($1::text[])), '{}') ELSE '{}' END AS tags
     ),
     matched AS (
       SELECT f.*,
              (SELECT array_agg(t.label ORDER BY t.sort_order) FROM ${DATA}.tags t WHERE t.tag = ANY(f.tags) AND t.tag = ANY($1::text[])) AS matched,
              (SELECT array_agg(t.label ORDER BY t.sort_order) FROM ${DATA}.tags t, heavy h WHERE t.tag = ANY(f.tags) AND t.tag = ANY(h.tags)) AS via_usage
       FROM ${DATA}.feed f, heavy h
       WHERE (f.tags && $1::text[] OR f.tags && h.tags)
         AND (cardinality($2::text[]) = 0 OR cardinality(f.clouds) = 0 OR f.clouds && $2::text[])
     )
     SELECT * FROM (
       SELECT 'recent' AS section, kind, title, stage_label, product_area, url, change_type, cloud, expected_when, event_at,
              (SELECT array_agg(t.label ORDER BY t.sort_order) FROM ${DATA}.tags t WHERE t.tag = ANY(m.concern_tags)) AS review,
              matched, via_usage
       FROM matched m
       WHERE (kind = 'stage_move' AND event_at > $4 AND event_at <= now())
          OR (kind = 'coming_soon' AND is_new AND first_seen_at > $4)
       ORDER BY (matched IS NULL), event_at DESC LIMIT 50
     ) recent
     UNION ALL
     SELECT * FROM (
       SELECT 'upcoming', kind, title, stage_label, product_area, url, change_type, cloud, expected_when, expected_date::timestamptz,
              (SELECT array_agg(t.label ORDER BY t.sort_order) FROM ${DATA}.tags t WHERE t.tag = ANY(m.concern_tags)),
              matched, via_usage
       FROM matched m
       WHERE kind = 'coming_soon' AND expected_date BETWEEN current_date AND current_date + ${UPCOMING_DAYS}
       ORDER BY (matched IS NULL), expected_date LIMIT 15
     ) upcoming`,
    [sub.tags, sub.clouds, sub.include_usage, since],
  );
  return rows.map(toItem);
}

function periodLabel(sub: Sub, since: Date): string {
  if (sub.digest_lookback !== 'since_last') return `last ${sub.digest_lookback} days`;
  return `since ${since.toISOString().slice(0, 10)}`;
}

/** Slack mrkdwn text (also the "text" field for generic webhooks). */
function render(items: Item[], period: string, appUrl: string | null, note: string): string {
  const link = (i: Item) => (i.url ? `<${i.url}|${i.title}>` : i.title);
  const why = (i: Item) => (i.matched.length ? `  · Matches: ${i.matched.join(', ')}` : i.via_usage.length ? `  · Heavily used here: ${i.via_usage.join(', ')}` : '');
  const review = (i: Item) => `${why(i)}${i.review.length ? `  · Review: ${i.review.join(', ')}` : ''}`;
  const recent = items.filter((i) => i.section === 'recent');
  const upcoming = items.filter((i) => i.section === 'upcoming');
  const lines = [`*Brickwatch digest* · ${period}${note}`];
  lines.push('', `*Recent changes* (${recent.length})`);
  if (!recent.length) lines.push('Nothing new matched your tags.');
  for (const i of recent.slice(0, 25)) {
    lines.push(i.kind === 'stage_move'
      ? `• ${link(i)} → *${i.stage_label ?? ''}*${i.product_area ? ` (${i.product_area})` : ''}${review(i)}`
      : `• New on What’s coming${i.change_type ? ` (${i.change_type.replace(/_/g, ' ')})` : ''}: ${link(i)}${i.expected_when ? ` · When: ${i.expected_when}` : ''}${review(i)}`);
  }
  if (recent.length > 25) lines.push(`…and ${recent.length - 25} more.`);
  if (upcoming.length) {
    lines.push('', `*Coming up* (next ${UPCOMING_DAYS} days)`);
    const when = (i: Item) => {
      const year = i.event_at?.slice(0, 4);
      if (!i.expected_when) return i.event_at?.slice(0, 10) ?? '';
      return /(19|20)\d{2}/.test(i.expected_when) || !year ? i.expected_when : `${i.expected_when} (${year})`;
    };
    for (const i of upcoming) lines.push(`• *${when(i)}*: ${link(i)}${i.cloud ? ` (${i.cloud})` : ''}${review(i)}`);
  }
  if (appUrl) lines.push('', `<${appUrl}|Open Brickwatch> · <${appUrl}/|Change your tags or schedule>`);
  return lines.join('\n');
}

async function deliver(appkit: Lakebase, schema: string, sub: Sub, trigger: 'scheduled' | 'now', appUrl: string | null) {
  const since = sinceFor(sub);
  const items = await digestItems(appkit, sub, since);
  const recent = items.filter((i) => i.section === 'recent').length;
  const upcoming = items.length - recent;
  const period = periodLabel(sub, since);
  if (trigger === 'scheduled' && recent === 0) return { sent: false, recent, upcoming }; // nothing new: stay quiet
  let status = 'sent';
  let detail: string | null = null;
  try {
    await sendToChannel(sub.channel_type, sub.channel_url, {
      text: render(items, period, appUrl, trigger === 'now' ? ' (sent now)' : ''),
      type: 'brickwatch.digest', trigger, since: since.toISOString(), until: new Date().toISOString(),
      recent: items.filter((i) => i.section === 'recent'), upcoming: items.filter((i) => i.section === 'upcoming'),
    });
  } catch (err) {
    status = 'failed';
    detail = (err as Error).message.slice(0, 500);
  }
  await appkit.lakebase.query(
    `INSERT INTO ${schema}.digest_deliveries (subscription_id, user_email, trigger, status, recent_count, upcoming_count, since, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [sub.id, sub.user_email, trigger, status, recent, upcoming, since, detail],
  );
  if (status === 'failed') throw new Error(detail ?? 'send failed');
  return { sent: true, recent, upcoming };
}

const SUB_COLUMNS = `id::text, user_email, tags, clouds, include_usage, channel_type, channel_url, digest_lookback, last_digest_at`;
const asSub = (r: Record<string, unknown>): Sub => ({
  id: String(r.id), user_email: String(r.user_email), tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
  clouds: Array.isArray(r.clouds) ? r.clouds.map(String) : [], include_usage: r.include_usage !== false,
  channel_type: r.channel_type === 'webhook' ? 'webhook' : 'slack', channel_url: String(r.channel_url),
  digest_lookback: text(r.digest_lookback) ?? 'since_last', last_digest_at: r.last_digest_at instanceof Date ? r.last_digest_at : null,
});

/**
 * The most recent scheduled slot for each subscription, in its own time zone: the top of the hour (hourly), today's
 * chosen hour (daily) or this week's chosen day and hour (weekly), stepped back one period if it's still ahead.
 */
const SLOT_SQL = `
  (CASE digest_frequency
     WHEN 'hourly' THEN date_trunc('hour', now() AT TIME ZONE digest_tz)
     WHEN 'daily'  THEN date_trunc('day', now() AT TIME ZONE digest_tz) + make_interval(hours => digest_hour)
                        - CASE WHEN date_trunc('day', now() AT TIME ZONE digest_tz) + make_interval(hours => digest_hour) > now() AT TIME ZONE digest_tz
                               THEN interval '1 day' ELSE interval '0' END
     WHEN 'weekly' THEN date_trunc('week', now() AT TIME ZONE digest_tz) + make_interval(days => digest_weekday - 1, hours => digest_hour)
                        - CASE WHEN date_trunc('week', now() AT TIME ZONE digest_tz) + make_interval(days => digest_weekday - 1, hours => digest_hour) > now() AT TIME ZONE digest_tz
                               THEN interval '7 days' ELSE interval '0' END
   END) AT TIME ZONE digest_tz`;

let knownAppUrl: string | null = process.env.BRICKWATCH_APP_URL ?? null;
let running = false;

async function runDueDigests(appkit: Lakebase, schema: string) {
  if (running) return;
  running = true;
  try {
    const { rows } = await appkit.lakebase.query(
      `SELECT ${SUB_COLUMNS} FROM ${schema}.subscriptions
       WHERE enabled AND channel_url IS NOT NULL AND digest_frequency <> 'off' AND cardinality(tags) > 0
         AND (last_digest_at IS NULL OR last_digest_at < ${SLOT_SQL})`,
    );
    for (const r of rows) {
      const sub = asSub(r);
      // Claim this slot in one statement (row lock + still-due check), so only one instance sends it.
      const claimed = await appkit.lakebase.query(
        `WITH old AS (SELECT id, last_digest_at AS prev FROM ${schema}.subscriptions WHERE id = $1::uuid FOR UPDATE)
         UPDATE ${schema}.subscriptions SET last_digest_at = now()
         FROM old WHERE subscriptions.id = old.id AND (old.prev IS NULL OR old.prev < ${SLOT_SQL})
         RETURNING old.prev`,
        [sub.id],
      );
      if (!claimed.rows.length) continue;
      const prev = claimed.rows[0].prev;
      // Never sent before (e.g. a channel saved before schedules existed): start the schedule from now, so the
      // first digest goes out at the next slot rather than straight away.
      if (!(prev instanceof Date)) continue;
      sub.last_digest_at = prev;
      try {
        const res = await deliver(appkit, schema, sub, 'scheduled', knownAppUrl);
        if (res.sent) console.log(`[brickwatch] digest sent to ${sub.user_email}: ${res.recent} recent, ${res.upcoming} upcoming`);
      } catch (err) {
        // Give the slot back so the next check retries.
        await appkit.lakebase.query(`UPDATE ${schema}.subscriptions SET last_digest_at = $2 WHERE id = $1::uuid`, [sub.id, sub.last_digest_at]);
        console.warn(`[brickwatch] digest to ${sub.user_email} failed:`, (err as Error).message);
      }
    }
  } catch (err) {
    console.warn('[brickwatch] digest check failed:', (err as Error).message);
  } finally {
    running = false;
  }
}

export function startDigestScheduler(appkit: Lakebase, schema: string) {
  setTimeout(() => void runDueDigests(appkit, schema), 60_000);
  setInterval(() => void runDueDigests(appkit, schema), CHECK_EVERY_MS);
  console.log(`[brickwatch] digest scheduler on (checks every ${CHECK_EVERY_MS / 60_000} min)`);
}

const ScheduleBody = z.object({
  digest_frequency: z.enum(FREQUENCIES),
  digest_hour: z.number().int().min(0).max(23).default(8),
  digest_weekday: z.number().int().min(1).max(7).default(1),
  digest_tz: z.string().max(64).refine((tz) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown time zone').default('UTC'),
  digest_lookback: z.enum(LOOKBACKS).default('since_last'),
});

export function setupDigestRoutes(appkit: Lakebase, app: Application, schema: string, requireEmail: (req: Request, res: Response) => string | null) {
  // Remember the app's own URL (for links in scheduled digests).
  app.use((req, _res, next) => {
    const host = req.header('x-forwarded-host');
    if (host && !knownAppUrl) knownAppUrl = `https://${host}`;
    next();
  });

  app.put('/api/me/digest/schedule', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    const parsed = ScheduleBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
      return;
    }
    const s = parsed.data;
    try {
      // Saving a schedule starts it from now: the first digest goes out at the next slot, not immediately.
      const { rows } = await appkit.lakebase.query(
        `UPDATE ${schema}.subscriptions SET digest_frequency = $2, digest_hour = $3, digest_weekday = $4, digest_tz = $5,
                digest_lookback = $6, last_digest_at = coalesce(last_digest_at, now()), updated_at = now()
         WHERE id = (SELECT id FROM ${schema}.subscriptions WHERE user_email = $1 ORDER BY created_at LIMIT 1) RETURNING id`,
        [email, s.digest_frequency, s.digest_hour, s.digest_weekday, s.digest_tz, s.digest_lookback],
      );
      if (!rows.length) {
        res.status(404).json({ error: 'Pick some tags first' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('save digest schedule failed', err);
      res.status(500).json({ error: 'Could not save the schedule' });
    }
  });

  app.post('/api/me/digest/send-now', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    try {
      const { rows } = await appkit.lakebase.query(
        `SELECT ${SUB_COLUMNS} FROM ${schema}.subscriptions WHERE user_email = $1 AND channel_url IS NOT NULL ORDER BY created_at LIMIT 1`,
        [email],
      );
      if (!rows.length) {
        res.status(404).json({ error: 'No digest channel set' });
        return;
      }
      const sub = asSub(rows[0]);
      if (!sub.tags.length) {
        res.status(400).json({ error: 'Pick some tags first: the digest only covers the tags you follow' });
        return;
      }
      const host = req.header('x-forwarded-host') ?? req.header('host');
      const appUrl = host && !host.startsWith('localhost') ? `https://${host}` : knownAppUrl;
      const r = await deliver(appkit, schema, sub, 'now', appUrl);
      res.json({ ok: true, recent: r.recent, upcoming: r.upcoming });
    } catch (err) {
      res.status(502).json({ error: `Send failed: ${(err as Error).message}` });
    }
  });
}
