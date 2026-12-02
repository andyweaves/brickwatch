// Digests: built from the Lakebase copy of Brickwatch's data and sent to each of a user's destinations (Slack or a
// generic webhook) on that destination's schedule (hourly, daily or weekly, in its own time zone), or on demand.
//
// Each user can have several destinations (Lakebase `digest_destinations`, max MAX_DESTINATIONS). A destination
// either follows the user's "My tags" (tags, clouds, heavy-usage switch in `subscriptions`) or has its own.
// Contents:
//   - Recent changes: stage moves and newly listed What's coming entries within the lookback
//     (since that destination's last digest, or the last 7 / 30 / 90 days)
//   - Coming up (optional): What's coming entries with an expected date in the next 14 / 30 / 60 / 90 days, soonest first
//   - Activity (optional): previews / account settings switched on or off and terms accepted across the account,
//     within the same lookback (not filtered by tags: it's about governance)
//
// Scheduled sends are claimed atomically (last_digest_at compare-and-set), so restarts or several app instances
// never send the same digest twice. Every send is recorded in digest_deliveries.
//
// Privacy: every route is scoped to the signed-in user's email (destination id AND user_email), and channel URLs
// are never returned to the browser, only a masked form.
//
// Routes:
//   GET    /api/me/destinations               the caller's destinations (URLs masked)
//   POST   /api/me/destinations               add one
//   PUT    /api/me/destinations/:id           update one (channel_url optional: omitted = unchanged)
//   DELETE /api/me/destinations/:id           remove one
//   POST   /api/me/destinations/:id/test      send a test message
//   POST   /api/me/destinations/:id/send-now  send a digest now (doesn't change the schedule)

import type { Application, Request, Response } from 'express';
import { z } from 'zod';

interface Lakebase {
  lakebase: { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
}

const DATA = (process.env.BRICKWATCH_DATA_SCHEMA ?? 'brickwatch_data').replace(/[^a-z0-9_]/gi, '');
const CHECK_EVERY_MS = 5 * 60_000;
export const UPCOMING_WINDOWS = [14, 30, 60, 90] as const; // Coming up: days ahead (default 90)
const MAX_DESTINATIONS = 10;

export const FREQUENCIES = ['off', 'hourly', 'daily', 'weekly'] as const;
export const LOOKBACKS = ['since_last', '7', '30', '90'] as const;

export function digestMigrations(schema: string): string[] {
  const t = `${schema}.subscriptions`;
  const d = `${schema}.digest_destinations`;
  return [
    // v4 (single channel per user, on subscriptions). Kept so older databases upgrade in order.
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_frequency TEXT NOT NULL DEFAULT 'weekly'`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_hour INT NOT NULL DEFAULT 8`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_weekday INT NOT NULL DEFAULT 1`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_tz TEXT NOT NULL DEFAULT 'UTC'`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS digest_lookback TEXT NOT NULL DEFAULT 'since_last'`,
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS last_digest_at TIMESTAMPTZ`,
    `CREATE TABLE IF NOT EXISTS ${schema}.digest_deliveries (
       id              BIGSERIAL PRIMARY KEY,
       subscription_id UUID,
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
    // v5: several destinations per user, each with its own schedule and (optionally) its own tags.
    `CREATE TABLE IF NOT EXISTS ${d} (
       id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       user_email       TEXT NOT NULL,
       name             TEXT NOT NULL,
       channel_type     TEXT NOT NULL CHECK (channel_type IN ('slack', 'webhook')),
       channel_url      TEXT NOT NULL,
       enabled          BOOLEAN NOT NULL DEFAULT TRUE,
       digest_frequency TEXT NOT NULL DEFAULT 'weekly',
       digest_hour      INT NOT NULL DEFAULT 8,
       digest_weekday   INT NOT NULL DEFAULT 1,     -- ISO: 1 = Monday
       digest_tz        TEXT NOT NULL DEFAULT 'UTC',
       digest_lookback  TEXT NOT NULL DEFAULT 'since_last',
       use_my_tags      BOOLEAN NOT NULL DEFAULT TRUE,
       tags             TEXT[] NOT NULL DEFAULT '{}',
       clouds           TEXT[] NOT NULL DEFAULT '{}',
       include_usage    BOOLEAN NOT NULL DEFAULT FALSE,
       last_digest_at   TIMESTAMPTZ,
       created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS digest_destinations_user_idx ON ${d} (user_email)`,
    `ALTER TABLE ${schema}.digest_deliveries ALTER COLUMN subscription_id DROP NOT NULL`,
    `ALTER TABLE ${schema}.digest_deliveries ADD COLUMN IF NOT EXISTS destination_id UUID`,
    // v6: optional sections (coming up, buttons) and account activity.
    `ALTER TABLE ${d} ADD COLUMN IF NOT EXISTS include_upcoming BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE ${d} ADD COLUMN IF NOT EXISTS upcoming_days INT NOT NULL DEFAULT 90`,
    `ALTER TABLE ${d} ADD COLUMN IF NOT EXISTS include_buttons BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE ${d} ADD COLUMN IF NOT EXISTS activity TEXT[] NOT NULL DEFAULT '{}'`, // workspace | account | terms
    `ALTER TABLE ${schema}.digest_deliveries ADD COLUMN IF NOT EXISTS activity_count INT NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS digest_deliveries_dest_idx ON ${schema}.digest_deliveries (destination_id, sent_at DESC)`,
    // Move each v4 channel into a destination (keeping its schedule and history), then clear it from
    // subscriptions, so the webhook URL lives in one place only. One statement, so it's all or nothing.
    `WITH src AS (
       SELECT s.* FROM ${t} s
       WHERE s.channel_url IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${d} x WHERE x.user_email = s.user_email)
     ), ins AS (
       INSERT INTO ${d} (user_email, name, channel_type, channel_url, digest_frequency, digest_hour, digest_weekday,
                         digest_tz, digest_lookback, last_digest_at)
       SELECT user_email, CASE channel_type WHEN 'slack' THEN 'Slack' ELSE 'Webhook' END, channel_type, channel_url,
              digest_frequency, digest_hour, digest_weekday, digest_tz, digest_lookback, last_digest_at
       FROM src RETURNING id, user_email
     ), hist AS (
       UPDATE ${schema}.digest_deliveries dd SET destination_id = ins.id
       FROM ins, src WHERE dd.subscription_id = src.id AND src.user_email = ins.user_email AND dd.destination_id IS NULL
     )
     UPDATE ${t} SET channel_url = NULL, channel_type = NULL WHERE user_email IN (SELECT user_email FROM ins)`,
  ];
}

// ------------------------------------------------------------------------------------------------
// Sending
// ------------------------------------------------------------------------------------------------
type Block = Record<string, unknown>;

/** Slack gets Block Kit (with `text` as the notification fallback); generic webhooks get the whole JSON payload. */
export async function sendToChannel(type: 'slack' | 'webhook', url: string, payload: { text: string; blocks?: Block[]; [k: string]: unknown }) {
  const { blocks, ...rest } = payload;
  const body = type === 'slack' ? { text: payload.text, ...(blocks ? { blocks } : {}) } : rest;
  const resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!resp.ok) throw new Error(`Channel responded ${resp.status}`);
}

interface Dest {
  id: string; user_email: string; name: string; tags: string[]; clouds: string[]; include_usage: boolean; use_my_tags: boolean;
  channel_type: 'slack' | 'webhook'; channel_url: string; digest_lookback: string; last_digest_at: Date | null;
  include_upcoming: boolean; upcoming_days: number; include_buttons: boolean; activity: string[];
}

export const ACTIVITY_KINDS = ['workspace', 'account', 'terms'] as const;

interface Change { // one preview / setting switched on or off, grouped over the period
  scope: 'workspace' | 'account'; name: string; stage_label: string | null; enabled: boolean; docs_link: string | null; is_preview: boolean;
  places: string[]; who: string[]; last_at: string | null; review: string[];
}
interface TermsEvent { kind_label: string; action: string; place: string | null; who: string | null; at: string | null }
interface Activity { changes: Change[]; terms: TermsEvent[]; total: number }

interface Item {
  section: 'recent' | 'upcoming'; kind: string; title: string; stage_label: string | null; product_area: string | null;
  url: string | null; change_type: string | null; cloud: string | null; expected_when: string | null; event_at: string | null;
  review: string[];
  matched: string[]; // labels of the destination's tags this item has
  via_usage: string[]; // labels of heavily used products it matched through (include_usage)
}

const text = (v: unknown) => (typeof v === 'string' ? v : null);
const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
const toItem = (r: Record<string, unknown>): Item => ({
  section: r.section === 'upcoming' ? 'upcoming' : 'recent', kind: String(r.kind), title: String(r.title),
  stage_label: text(r.stage_label), product_area: text(r.product_area), url: text(r.url), change_type: text(r.change_type),
  cloud: text(r.cloud), expected_when: text(r.expected_when),
  event_at: r.event_at instanceof Date ? r.event_at.toISOString() : text(r.event_at),
  review: strings(r.review), matched: strings(r.matched), via_usage: strings(r.via_usage),
});

function sinceFor(d: Dest): Date {
  const days = d.digest_lookback === 'since_last' ? null : Number(d.digest_lookback);
  if (days) return new Date(Date.now() - days * 86_400_000);
  return d.last_digest_at ?? new Date(Date.now() - 7 * 86_400_000); // first digest: last 7 days
}

async function digestItems(appkit: Lakebase, d: Dest, since: Date): Promise<Item[]> {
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
       WHERE kind = 'coming_soon' AND expected_date BETWEEN current_date AND current_date + $5::int
       ORDER BY (matched IS NULL), expected_date LIMIT 15
     ) upcoming`,
    [d.tags, d.clouds, d.include_usage, since, d.upcoming_days],
  );
  return rows.map(toItem);
}

async function tagLabels(appkit: Lakebase, tags: string[]): Promise<string[]> {
  if (!tags.length) return [];
  const { rows } = await appkit.lakebase.query(`SELECT label FROM ${DATA}.tags WHERE tag = ANY($1::text[]) ORDER BY sort_order`, [tags]);
  return rows.map((r) => String(r.label));
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : text(v));
const SP = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;
const person = (v: unknown) => (typeof v === 'string' && v ? (SP.test(v) ? 'a service principal' : v) : null);

async function activityItems(appkit: Lakebase, kinds: string[], since: Date): Promise<Activity> {
  const scopes = kinds.filter((k) => k === 'workspace' || k === 'account');
  const empty: Activity = { changes: [], terms: [], total: 0 };
  if (!kinds.length) return empty;
  const changes = scopes.length ? (await appkit.lakebase.query(
    `WITH g AS (
       SELECT scope, coalesce(preview_name, setting_name) AS name,
              stage_label, enabled, max(docs_link) AS docs_link, concern_tags, bool_or(coalesce(is_preview, TRUE)) AS is_preview,
              array_agg(DISTINCT workspace_name) FILTER (WHERE workspace_name IS NOT NULL) AS places,
              array_agg(DISTINCT coalesce(actor_name, actor)) FILTER (WHERE actor IS NOT NULL) AS who,
              max(event_time) AS last_at
       FROM ${DATA}.preview_activity
       WHERE scope = ANY($1::text[]) AND event_time > $2
       GROUP BY 1, 2, 3, 4, 6
     )
     SELECT g.*, count(*) OVER ()::int AS total,
            (SELECT array_agg(t.label ORDER BY t.sort_order) FROM ${DATA}.tags t WHERE t.tag = ANY(g.concern_tags)) AS review
     FROM g ORDER BY last_at DESC LIMIT 25`,
    [scopes, since],
  )).rows : [];
  const terms = kinds.includes('terms') ? (await appkit.lakebase.query(
    `SELECT kind_label, action, workspace_name, actor, event_time FROM ${DATA}.terms_events
     WHERE event_time > $1 ORDER BY event_time DESC LIMIT 15`, [since],
  )).rows : [];
  return {
    changes: changes.map((r) => ({
      scope: r.scope === 'account' ? 'account' : 'workspace', name: text(r.name) ?? 'Unknown', stage_label: text(r.stage_label),
      enabled: r.enabled === true || r.enabled === 'true', docs_link: text(r.docs_link), is_preview: r.is_preview !== false && r.is_preview !== 'false', places: strings(r.places),
      who: strings(r.who).map((w) => person(w) ?? w), last_at: iso(r.last_at), review: strings(r.review),
    })),
    terms: terms.map((r) => ({
      kind_label: text(r.kind_label) ?? text(r.kind) ?? 'Terms', action: text(r.action) ?? '', place: text(r.workspace_name),
      who: person(r.actor), at: iso(r.event_time),
    })),
    total: (changes.length ? Number(changes[0].total) : 0) + terms.length,
  };
}

// --- Rendering ---------------------------------------------------------------------------------
const STAGE_EMOJI: Record<string, string> = {
  GA: '🚀', 'Public Preview': '🧪', Beta: '🔬', 'Private Preview': '🔒', Deprecated: '🪦',
};
const CHANGE: Record<string, [string, string]> = {
  breaking_change: ['💥', 'Breaking change'], deprecation: ['⚠️', 'Deprecation'], default_change: ['🔧', 'Default change'],
  pricing: ['💲', 'Pricing'], new_feature: ['✨', 'New feature'], enhancement: ['⬆️', 'Enhancement'], stage_change: ['🔁', 'Stage change'],
};

const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mdLink = (i: Item) => (i.url ? `<${i.url}|${slackEscape(i.title)}>` : `*${slackEscape(i.title)}*`);

function whenLabel(i: Item): string {
  const year = i.event_at?.slice(0, 4);
  if (!i.expected_when) return i.event_at?.slice(0, 10) ?? '';
  return /(19|20)\d{2}/.test(i.expected_when) || !year ? i.expected_when : `${i.expected_when} ${year}`;
}

function meta(i: Item): string {
  const parts: string[] = [];
  if (i.product_area) parts.push(i.product_area);
  if (i.cloud) parts.push(i.cloud.toUpperCase());
  if (i.matched.length) parts.push(`🏷️ ${i.matched.join(', ')}`);
  else if (i.via_usage.length) parts.push(`📈 heavily used here: ${i.via_usage.join(', ')}`);
  if (i.review.length) parts.push(`🔍 review: ${i.review.join(', ')}`);
  return parts.join('  ·  ');
}

function recentLine(i: Item): string {
  if (i.kind === 'stage_move') {
    const e = STAGE_EMOJI[i.stage_label ?? ''] ?? '➡️';
    return `${e} ${mdLink(i)} → *${i.stage_label ?? 'new stage'}*`;
  }
  const [e, label] = CHANGE[i.change_type ?? ''] ?? ['📣', 'Upcoming change'];
  return `${e} ${mdLink(i)}  _${label}${i.expected_when ? ` · expected ${whenLabel(i)}` : ''}_`;
}

function upcomingLine(i: Item): string {
  const [e] = CHANGE[i.change_type ?? ''] ?? ['🗓️'];
  return `${e} *${whenLabel(i)}*  ${mdLink(i)}`;
}

/** Section blocks for a list (each item: its line plus a quieter meta line), split to stay under Slack's limits. */
function itemBlocks(items: Item[], line: (i: Item) => string): Block[] {
  const out: Block[] = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ type: 'section', text: { type: 'mrkdwn', text: buf.trimEnd() } });
    buf = '';
  };
  for (const i of items) {
    const m = meta(i);
    const entry = `${line(i)}${m ? `\n      ${m}` : ''}\n\n`;
    if (buf.length + entry.length > 2800) flush();
    buf += entry;
  }
  flush();
  return out;
}

const day = (v: string | null) => (v ? new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '');
const few = (xs: string[], n = 3) => (xs.length > n ? `${xs.slice(0, n).join(', ')} +${xs.length - n}` : xs.join(', '));

function changeLine(c: Change): string {
  const e = c.enabled ? '🟢' : '⚪';
  const verb = c.enabled ? 'switched on' : 'switched off';
  const label = c.docs_link ? `<${c.docs_link}|${slackEscape(c.name)}>` : `*${slackEscape(c.name)}*`;
  const name = c.scope === 'account' ? `${c.is_preview ? 'Account preview' : 'Account setting'} ${label}` : label;
  const stage = c.is_preview && c.stage_label && c.stage_label !== 'Unstated' ? ` (${c.stage_label})` : '';
  const where = c.scope === 'workspace' && c.places.length ? ` in ${slackEscape(few(c.places))}` : '';
  const parts = [c.who.length ? `by ${slackEscape(few(c.who, 2))}` : '', day(c.last_at), c.review.length ? `🔍 ${c.review.join(', ')}` : ''].filter(Boolean);
  return `${e} ${name}${stage} ${verb}${where}\n      ${parts.join('  ·  ')}`;
}

const TERMS_EMOJI: Record<string, string> = { accepted: '✅', enabled: '🟢', disabled: '⚪' };
function termsLine(t: TermsEvent): string {
  const parts = [t.place, t.who ? `by ${t.who}` : null, day(t.at)].filter(Boolean).map((x) => slackEscape(String(x)));
  return `${TERMS_EMOJI[t.action] ?? '📝'} *${slackEscape(t.kind_label)}* ${t.action}  ·  ${parts.join('  ·  ')}`;
}

/** Plain lines packed into section blocks under Slack's size limit. */
function lineBlocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let buf = '';
  for (const l of lines) {
    if (buf.length + l.length > 2800) { out.push({ type: 'section', text: { type: 'mrkdwn', text: buf.trimEnd() } }); buf = ''; }
    buf += `${l}\n\n`;
  }
  if (buf) out.push({ type: 'section', text: { type: 'mrkdwn', text: buf.trimEnd() } });
  return out;
}

interface Links { app: string | null; tags: string | null; schedule: string | null }

function linksFor(appUrl: string | null, d: Pick<Dest, 'id' | 'use_my_tags'>): Links {
  if (!appUrl) return { app: null, tags: null, schedule: null };
  const schedule = `${appUrl}/digests#${d.id}`;
  return { app: `${appUrl}/`, tags: d.use_my_tags ? `${appUrl}/?tags=edit` : schedule, schedule };
}

function buttons(links: Links): Block | null {
  const b = [
    links.app && { type: 'button', text: { type: 'plain_text', text: '🧱 Open Brickwatch', emoji: true }, url: links.app, style: 'primary' },
    links.tags && { type: 'button', text: { type: 'plain_text', text: '🏷️ Edit tags', emoji: true }, url: links.tags },
    links.schedule && { type: 'button', text: { type: 'plain_text', text: '⏰ Change schedule', emoji: true }, url: links.schedule },
  ].filter(Boolean);
  return b.length ? { type: 'actions', elements: b } : null;
}

function render(items: Item[], d: Dest, period: string, tagNames: string[], links: Links, now: boolean, activity: Activity = { changes: [], terms: [], total: 0 }) {
  const recent = items.filter((i) => i.section === 'recent');
  const upcoming = d.include_upcoming ? items.filter((i) => i.section === 'upcoming') : [];
  const counts = [`${recent.length} recent change${recent.length === 1 ? '' : 's'}`, d.include_upcoming ? `${upcoming.length} coming up` : '',
    d.activity.length ? `${activity.total} activity` : ''].filter(Boolean).join(', ');
  const tagText = tagNames.length ? tagNames.join(', ') : 'no tags';
  const blocks: Block[] = [
    { type: 'header', text: { type: 'plain_text', text: '🧱 Brickwatch digest', emoji: true } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `*${slackEscape(d.name)}*  ·  ${period}${now ? ' (sent now)' : ''}  ·  🏷️ ${slackEscape(tagText)}${d.clouds.length ? `  ·  ☁️ ${d.clouds.map((c) => c.toUpperCase()).join(', ')}` : ''}` }] },
    { type: 'divider' },
  ];
  const div = () => { if (blocks[blocks.length - 1]?.type !== 'divider') blocks.push({ type: 'divider' }); };
  // A destination with no tags (activity only) skips the feature sections.
  if (d.tags.length) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*🆕 Recent changes* (${recent.length})` } });
    if (recent.length) blocks.push(...itemBlocks(recent.slice(0, 20), recentLine));
    else blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '😴 Nothing new matched your tags in this period.' }] });
  }
  if (recent.length > 20) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `…and ${recent.length - 20} more in Brickwatch.` }] });
  const scopes = d.activity.filter((k) => k !== 'terms');
  if (scopes.length) {
    const what = scopes.length === 2 ? 'workspace previews and account settings' : scopes[0] === 'account' ? 'account settings' : 'workspace previews';
    div(); blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*🔎 Preview activity* (${activity.total - activity.terms.length})` } });
    if (activity.changes.length) blocks.push(...lineBlocks(activity.changes.map(changeLine)));
    else blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `🤫 No ${what} were switched on or off in this period.` }] });
    if (activity.total - activity.terms.length > activity.changes.length) {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `…and ${activity.total - activity.terms.length - activity.changes.length} more on the Previews & activity page.` }] });
    }
  }
  if (d.activity.includes('terms')) {
    div(); blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*📝 Terms & consents* (${activity.terms.length})` } });
    if (activity.terms.length) blocks.push(...lineBlocks(activity.terms.map(termsLine)));
    else blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '🤫 No terms accepted or consents changed in this period.' }] });
  }
  if (upcoming.length) {
    div(); blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*🗓️ Coming up* (next ${d.upcoming_days} days)` } });
    blocks.push(...itemBlocks(upcoming, upcomingLine));
  }
  div();
  const b = d.include_buttons ? buttons(links) : null;
  if (b) blocks.push(b);
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '🤖 Stages and tags are AI-classified from public Databricks docs. Check the source before acting.' }] });

  // Plain-text version: the notification preview for Slack, and `text` for generic webhooks.
  const lines = [`🧱 Brickwatch digest · ${d.name} · ${period}${now ? ' (sent now)' : ''}: ${counts}`];
  if (recent.length) lines.push('', '🆕 Recent changes', ...recent.slice(0, 25).map((i) => `• ${recentLine(i).replace(/<([^|>]+)\|([^>]+)>/g, '$2 ($1)').replace(/\*/g, '')}`));
  const plain = (l: string) => l.replace(/<([^|>]+)\|([^>]+)>/g, '$2 ($1)').replace(/[*`]/g, '').replace(/\n\s+/g, ' · ');
  if (activity.changes.length) lines.push('', '🔎 Preview activity', ...activity.changes.map((c) => `• ${plain(changeLine(c))}`));
  if (activity.terms.length) lines.push('', '📝 Terms & consents', ...activity.terms.map((t) => `• ${plain(termsLine(t))}`));
  if (upcoming.length) lines.push('', '🗓️ Coming up', ...upcoming.map((i) => `• ${upcomingLine(i).replace(/<([^|>]+)\|([^>]+)>/g, '$2 ($1)').replace(/\*/g, '')}`));
  if (links.app && d.include_buttons) lines.push('', `Open Brickwatch: ${links.app}`);
  return { blocks: blocks.slice(0, 50), text: lines.join('\n'), summary: `🧱 Brickwatch: ${counts}` };
}

function periodLabel(d: Dest, since: Date): string {
  if (d.digest_lookback !== 'since_last') return `last ${d.digest_lookback} days`;
  return `since ${since.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`;
}

async function deliver(appkit: Lakebase, schema: string, d: Dest, trigger: 'scheduled' | 'now', appUrl: string | null) {
  const since = sinceFor(d);
  const all = d.tags.length ? await digestItems(appkit, d, since) : [];
  const items = all.filter((i) => i.section === 'recent' || d.include_upcoming);
  const activity = await activityItems(appkit, d.activity, since);
  const recent = items.filter((i) => i.section === 'recent').length;
  const upcoming = items.length - recent;
  // Nothing new (no recent changes and no activity): stay quiet.
  if (trigger === 'scheduled' && recent === 0 && activity.total === 0) return { sent: false, recent, upcoming, activity: activity.total };
  const r = render(items, d, periodLabel(d, since), await tagLabels(appkit, d.tags), linksFor(appUrl, d), trigger === 'now', activity);
  let status = 'sent';
  let detail: string | null = null;
  try {
    await sendToChannel(d.channel_type, d.channel_url, d.channel_type === 'slack'
      ? { text: r.summary, blocks: r.blocks }
      : {
          text: r.text, type: 'brickwatch.digest', destination: d.name, trigger, since: since.toISOString(), until: new Date().toISOString(),
          recent: items.filter((i) => i.section === 'recent'), upcoming: items.filter((i) => i.section === 'upcoming'),
          ...(d.activity.length ? { activity: activity.changes, terms: activity.terms } : {}),
        });
  } catch (err) {
    status = 'failed';
    detail = (err as Error).message.slice(0, 500);
  }
  await appkit.lakebase.query(
    `INSERT INTO ${schema}.digest_deliveries (destination_id, user_email, trigger, status, recent_count, upcoming_count, activity_count, since, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [d.id, d.user_email, trigger, status, recent, upcoming, activity.total, since, detail],
  );
  if (status === 'failed') throw new Error(detail ?? 'send failed');
  return { sent: true, recent, upcoming, activity: activity.total };
}

// A destination with its effective tags / clouds / usage switch (its own, or the user's "My tags").
const destSelect = (schema: string) => `
  SELECT d.id::text, d.user_email, d.name, d.channel_type, d.channel_url, d.digest_lookback, d.last_digest_at, d.use_my_tags,
         d.include_upcoming, d.upcoming_days, d.include_buttons, d.activity,
         CASE WHEN d.use_my_tags THEN coalesce(s.tags, '{}') ELSE d.tags END AS tags,
         CASE WHEN d.use_my_tags THEN coalesce(s.clouds, '{}') ELSE d.clouds END AS clouds,
         CASE WHEN d.use_my_tags THEN coalesce(s.include_usage, FALSE) ELSE d.include_usage END AS include_usage
  FROM ${schema}.digest_destinations d
  LEFT JOIN LATERAL (SELECT tags, clouds, include_usage FROM ${schema}.subscriptions x
                     WHERE x.user_email = d.user_email ORDER BY created_at LIMIT 1) s ON TRUE`;

const asDest = (r: Record<string, unknown>): Dest => ({
  id: String(r.id), user_email: String(r.user_email), name: String(r.name), tags: strings(r.tags), clouds: strings(r.clouds),
  include_usage: r.include_usage === true || r.include_usage === 'true', use_my_tags: r.use_my_tags !== false && r.use_my_tags !== 'false',
  channel_type: r.channel_type === 'webhook' ? 'webhook' : 'slack', channel_url: String(r.channel_url),
  digest_lookback: text(r.digest_lookback) ?? 'since_last', last_digest_at: r.last_digest_at instanceof Date ? r.last_digest_at : null,
  include_upcoming: r.include_upcoming !== false && r.include_upcoming !== 'false',
  upcoming_days: UPCOMING_WINDOWS.includes(Number(r.upcoming_days) as 90) ? Number(r.upcoming_days) : 90,
  include_buttons: r.include_buttons !== false && r.include_buttons !== 'false', activity: strings(r.activity),
});

/**
 * The most recent scheduled slot for each destination, in its own time zone: the top of the hour (hourly), today's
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
      `SELECT * FROM (${destSelect(schema)}) x
       WHERE id::uuid IN (SELECT id FROM ${schema}.digest_destinations
                          WHERE enabled AND digest_frequency <> 'off' AND (last_digest_at IS NULL OR last_digest_at < ${SLOT_SQL}))
         AND (cardinality(tags) > 0 OR cardinality(activity) > 0)`,
    );
    for (const r of rows) {
      const d = asDest(r);
      // Claim this slot in one statement (row lock + still-due check), so only one instance sends it.
      const claimed = await appkit.lakebase.query(
        `WITH old AS (SELECT id, last_digest_at AS prev FROM ${schema}.digest_destinations WHERE id = $1::uuid FOR UPDATE)
         UPDATE ${schema}.digest_destinations SET last_digest_at = now()
         FROM old WHERE digest_destinations.id = old.id AND (old.prev IS NULL OR old.prev < ${SLOT_SQL})
         RETURNING old.prev`,
        [d.id],
      );
      if (!claimed.rows.length) continue;
      const prev = claimed.rows[0].prev;
      // Never sent before: start the schedule from now, so the first digest goes out at the next slot.
      if (!(prev instanceof Date)) continue;
      d.last_digest_at = prev;
      try {
        const res = await deliver(appkit, schema, d, 'scheduled', knownAppUrl);
        if (res.sent) console.log(`[brickwatch] digest "${d.name}" sent for ${d.user_email}: ${res.recent} recent, ${res.upcoming} upcoming`);
      } catch (err) {
        // Give the slot back so the next check retries.
        await appkit.lakebase.query(`UPDATE ${schema}.digest_destinations SET last_digest_at = $2 WHERE id = $1::uuid`, [d.id, d.last_digest_at]);
        console.warn(`[brickwatch] digest "${d.name}" for ${d.user_email} failed:`, (err as Error).message);
      }
    }
  } catch (err) {
    console.warn('[brickwatch] digest check failed:', (err as Error).message);
  } finally {
    running = false;
  }
}

export function startDigestScheduler(appkit: Lakebase, schema: string) {
  // Local development / screen captures: never send real users' digests from a laptop.
  if (process.env.BRICKWATCH_DIGEST_SCHEDULER === 'off') {
    console.log('[brickwatch] digest scheduler off (BRICKWATCH_DIGEST_SCHEDULER=off)');
    return;
  }
  setTimeout(() => void runDueDigests(appkit, schema), 60_000);
  setInterval(() => void runDueDigests(appkit, schema), CHECK_EVERY_MS);
  console.log(`[brickwatch] digest scheduler on (checks every ${CHECK_EVERY_MS / 60_000} min)`);
}

// ------------------------------------------------------------------------------------------------
// Routes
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

const tz = z.string().max(64).refine((v) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'Unknown time zone');

const DestFields = z.object({
  name: z.string().trim().min(1).max(60),
  channel_type: z.enum(['slack', 'webhook']),
  channel_url: httpsUrl.optional(),
  enabled: z.boolean().default(true),
  digest_frequency: z.enum(FREQUENCIES),
  digest_hour: z.number().int().min(0).max(23),
  digest_weekday: z.number().int().min(1).max(7),
  digest_tz: tz,
  digest_lookback: z.enum(LOOKBACKS),
  use_my_tags: z.boolean(),
  tags: z.array(z.string().max(60)).max(60),
  clouds: z.array(z.enum(['aws', 'azure', 'gcp'])).max(3),
  include_usage: z.boolean(),
  include_upcoming: z.boolean().default(true),
  upcoming_days: z.number().int().refine((n) => (UPCOMING_WINDOWS as readonly number[]).includes(n), 'Coming up must be 14, 30, 60 or 90 days').default(90),
  include_buttons: z.boolean().default(true),
  activity: z.array(z.enum(ACTIVITY_KINDS)).max(3).default([]),
});
const slackUrlOk = (b: { channel_type: string; channel_url?: string }) => !b.channel_url || b.channel_type !== 'slack' || b.channel_url.startsWith('https://hooks.slack.com/');
const SLACK_MSG = { message: 'Slack needs an incoming-webhook URL (https://hooks.slack.com/...)', path: ['channel_url'] };
const CreateBody = DestFields.extend({ channel_url: httpsUrl }).refine(slackUrlOk, SLACK_MSG);
const UpdateBody = DestFields.refine(slackUrlOk, SLACK_MSG);

const DEST_COLUMNS = (schema: string) => `id::text, name, channel_type, enabled, digest_frequency, digest_hour, digest_weekday, digest_tz,
  digest_lookback, use_my_tags, tags, clouds, include_usage, include_upcoming, upcoming_days, include_buttons, activity, last_digest_at, created_at, updated_at,
  split_part(channel_url, '/', 3) || '/…' || right(channel_url, 4) AS channel_url_masked,
  (SELECT row_to_json(x) FROM (SELECT sent_at, trigger, status, recent_count, upcoming_count, activity_count, detail
     FROM ${schema}.digest_deliveries WHERE destination_id = digest_destinations.id ORDER BY sent_at DESC LIMIT 1) x) AS last_delivery`;

export function setupDigestRoutes(appkit: Lakebase, app: Application, schema: string, requireEmail: (req: Request, res: Response) => string | null) {
  // Remember the app's own URL (for links in scheduled digests).
  app.use((req, _res, next) => {
    const host = req.header('x-forwarded-host');
    if (host && !knownAppUrl) knownAppUrl = `https://${host}`;
    next();
  });
  const appUrlFor = (req: Request) => {
    const host = req.header('x-forwarded-host') ?? req.header('host');
    return host && !host.startsWith('localhost') ? `https://${host}` : knownAppUrl;
  };
  const bad = (res: Response, err: z.ZodError) => res.status(400).json({ error: err.issues.map((i) => i.message).join('; ') });
  const fail = (res: Response, what: string) => (err: unknown) => {
    console.error(`${what} failed`, err);
    res.status(500).json({ error: `Could not ${what}` });
  };
  const list = async (email: string) =>
    (await appkit.lakebase.query(`SELECT ${DEST_COLUMNS(schema)} FROM ${schema}.digest_destinations WHERE user_email = $1 ORDER BY created_at`, [email])).rows;
  const own = async (email: string, id: string) =>
    (await appkit.lakebase.query(`SELECT * FROM (${destSelect(schema)}) x WHERE id = $1 AND user_email = $2`, [id, email])).rows[0];
  const idOk = (id: string) => /^[0-9a-f-]{36}$/i.test(id);

  app.get('/api/me/destinations', (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    list(email).then((rows) => res.json(rows), fail(res, 'load your digests'));
  });

  app.post('/api/me/destinations', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    const parsed = CreateBody.safeParse(req.body);
    if (!parsed.success) return void bad(res, parsed.error);
    const b = parsed.data;
    try {
      const { rows: [{ n }] } = await appkit.lakebase.query(`SELECT count(*)::int AS n FROM ${schema}.digest_destinations WHERE user_email = $1`, [email]);
      if (Number(n) >= MAX_DESTINATIONS) return void res.status(400).json({ error: `You can have up to ${MAX_DESTINATIONS} destinations` });
      // last_digest_at = now(): the schedule starts from now, so the first digest goes out at the next slot.
      const { rows } = await appkit.lakebase.query(
        `INSERT INTO ${schema}.digest_destinations (user_email, name, channel_type, channel_url, enabled, digest_frequency, digest_hour,
           digest_weekday, digest_tz, digest_lookback, use_my_tags, tags, clouds, include_usage, include_upcoming, include_buttons, activity,
           upcoming_days, last_digest_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now()) RETURNING id::text`,
        [email, b.name, b.channel_type, b.channel_url, b.enabled, b.digest_frequency, b.digest_hour, b.digest_weekday, b.digest_tz,
          b.digest_lookback, b.use_my_tags, b.tags, b.clouds, b.include_usage, b.include_upcoming, b.include_buttons, b.activity, b.upcoming_days],
      );
      res.json({ id: rows[0].id, destinations: await list(email) });
    } catch (err) {
      fail(res, 'add the destination')(err);
    }
  });

  app.put('/api/me/destinations/:id', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    if (!idOk(req.params.id)) return void res.status(404).json({ error: 'Destination not found' });
    const parsed = UpdateBody.safeParse(req.body);
    if (!parsed.success) return void bad(res, parsed.error);
    const b = parsed.data;
    try {
      const { rows } = await appkit.lakebase.query(
        `UPDATE ${schema}.digest_destinations SET name = $3, channel_type = $4, channel_url = coalesce($5, channel_url), enabled = $6,
           digest_frequency = $7, digest_hour = $8, digest_weekday = $9, digest_tz = $10, digest_lookback = $11, use_my_tags = $12,
           tags = $13, clouds = $14, include_usage = $15, include_upcoming = $16, include_buttons = $17, activity = $18, upcoming_days = $19,
           last_digest_at = coalesce(last_digest_at, now()), updated_at = now()
         WHERE id = $1::uuid AND user_email = $2 RETURNING id`,
        [req.params.id, email, b.name, b.channel_type, b.channel_url ?? null, b.enabled, b.digest_frequency, b.digest_hour, b.digest_weekday,
          b.digest_tz, b.digest_lookback, b.use_my_tags, b.tags, b.clouds, b.include_usage, b.include_upcoming, b.include_buttons, b.activity, b.upcoming_days],
      );
      if (!rows.length) return void res.status(404).json({ error: 'Destination not found' });
      res.json({ destinations: await list(email) });
    } catch (err) {
      fail(res, 'save the destination')(err);
    }
  });

  app.delete('/api/me/destinations/:id', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    if (!idOk(req.params.id)) return void res.status(404).json({ error: 'Destination not found' });
    try {
      await appkit.lakebase.query(`DELETE FROM ${schema}.digest_destinations WHERE id = $1::uuid AND user_email = $2`, [req.params.id, email]);
      res.json({ destinations: await list(email) });
    } catch (err) {
      fail(res, 'remove the destination')(err);
    }
  });

  app.post('/api/me/destinations/:id/test', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    try {
      const row = idOk(req.params.id) ? await own(email, req.params.id) : undefined;
      if (!row) return void res.status(404).json({ error: 'Destination not found' });
      const d = asDest(row);
      const links = linksFor(appUrlFor(req), d);
      const intro = `👋 *Brickwatch is connected!* Digests for *${slackEscape(d.name)}* will arrive here, with new stage moves 🚀 and what's coming up 🗓️ for your tags.`;
      const b = d.include_buttons ? buttons(links) : null;
      await sendToChannel(d.channel_type, d.channel_url, {
        text: `✅ Brickwatch test: digests for "${d.name}" will arrive here.`,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: intro } }, ...(b ? [b] : [])],
        type: 'brickwatch.test', destination: d.name,
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: `Test failed: ${(err as Error).message}` });
    }
  });

  app.post('/api/me/destinations/:id/send-now', async (req, res) => {
    const email = requireEmail(req, res);
    if (!email) return;
    try {
      const row = idOk(req.params.id) ? await own(email, req.params.id) : undefined;
      if (!row) return void res.status(404).json({ error: 'Destination not found' });
      const d = asDest(row);
      if (!d.tags.length && !d.activity.length) return void res.status(400).json({ error: d.use_my_tags ? 'Pick some tags first (My tags)' : 'Pick some tags for this destination first' });
      const r = await deliver(appkit, schema, d, 'now', appUrlFor(req));
      res.json({ ok: true, recent: r.recent, upcoming: r.upcoming, activity: r.activity, destinations: await list(email) });
    } catch (err) {
      res.status(502).json({ error: `Send failed: ${(err as Error).message}` });
    }
  });
}

// For docs/capture/slack-mock.ts (README image of a digest, rendered with the real code).
export { activityItems, digestItems, render as renderDigest, linksFor };
export type { Dest };
