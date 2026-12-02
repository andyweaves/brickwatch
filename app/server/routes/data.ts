// Read-only page data, served from Lakebase (no SQL warehouse start-up). The weekly job copies the published UC
// views into the Postgres schema BRICKWATCH_DATA_SCHEMA (src/11_publish_lakebase.py); these routes only read it.
//
// - GET /api/data/tags                      tags with labels, kind and feature counts
// - GET /api/data/feed?tags=&clouds=&search=&days=  What's new feed (stage moves + coming soon, incl. future dates)
// - GET /api/data/timeline?tags=&clouds=&search=     per-feature stage timeline (past stages + expected moves)
// - GET /api/data/features/:id              one feature's stage history and sources
// - GET /api/data/activity/summary?days=    headline numbers for Previews & activity
// - GET /api/data/activity/changes?scope=&search=&days=
// - GET /api/data/activity/state?scope=     what's on where
// - GET /api/data/activity/terms?days=      terms of service and legal opt-ins
// - GET /api/data/status                    latest ingest status per source (freshness footer)

import type { Application, Request, Response } from 'express';
import { z } from 'zod';

interface LakebaseQuery {
  lakebase: { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
}

const S = (process.env.BRICKWATCH_DATA_SCHEMA ?? 'brickwatch_data').replace(/[^a-z0-9_]/gi, '');

/** Escape LIKE wildcards in user search text. */
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const list = (v: string, max = 60) => v.split(',').map((t) => t.trim()).filter(Boolean).slice(0, max);
const CLOUDS = new Set(['aws', 'azure', 'gcp']);

const FeedParams = z.object({
  tags: z.string().max(4000).default(''),
  clouds: z.string().max(40).default(''),
  search: z.string().trim().max(200).default(''),
  days: z.coerce.number().int().min(1).max(400).default(90),
});
const Days = z.object({ days: z.coerce.number().int().min(1).max(400).default(30) });
const ChangesParams = z.object({
  scope: z.enum(['workspace', 'account', 'all']).default('workspace'),
  search: z.string().trim().max(200).default(''),
  days: z.coerce.number().int().min(1).max(400).default(30),
});
const StateParams = z.object({ scope: z.enum(['workspace', 'account']).default('workspace') });

export function setupDataRoutes(appkit: LakebaseQuery, app: Application) {
  const send = (sql: string, params: (req: Request) => unknown[] = () => []) => async (req: Request, res: Response) => {
    try {
      const { rows } = await appkit.lakebase.query(sql, params(req));
      res.json(rows);
    } catch (err) {
      const msg = (err as Error).message;
      console.error(`[brickwatch] ${req.path} failed:`, msg);
      // Most likely the weekly job hasn't published to Lakebase yet.
      res.status(/does not exist/.test(msg) ? 503 : 500).json({
        error: /does not exist/.test(msg) ? 'Brickwatch data isn’t published yet. Run the Brickwatch refresh job.' : 'Could not load data',
      });
    }
  };
  const parsed = <T>(schema: z.ZodType<T>, req: Request, res: Response): T | null => {
    const r = schema.safeParse(req.query);
    if (!r.success) res.status(400).json({ error: r.error.issues.map((i) => i.message).join('; ') });
    return r.success ? r.data : null;
  };

  // usage_share: this tag's product area's share of DBUs (NULL if not mapped / no usage); is_interest: above threshold.
  app.get('/api/data/tags', send(
    `SELECT tag, label, kind, description, n::int AS n, product_area, usage_share, is_interest, account_usage_share, account_is_interest
     FROM ${S}.tags ORDER BY sort_order`,
  ));

  app.get('/api/data/feed', (req, res) => {
    const p = parsed(FeedParams, req, res);
    if (!p) return;
    const clouds = list(p.clouds).filter((c) => CLOUDS.has(c));
    // Items with no cloud (blog posts, previews) always match a cloud filter.
    return send(
      `SELECT kind, feature_id, title, stage, stage_label, event_at, product_area, tags, concern_tags, url, change_type, cloud,
              current_stage_label, reason, expected_when, expected_date, is_new, first_seen_at
       FROM ${S}.feed
       WHERE event_at >= now() - make_interval(days => $1) AND event_at <= now() + interval '400 days'
         AND (cardinality($2::text[]) = 0 OR tags && $2::text[])
         AND (cardinality($5::text[]) = 0 OR cardinality(clouds) = 0 OR clouds && $5::text[])
         AND ($3 = '' OR title ILIKE $4 OR product_area ILIKE $4)
       ORDER BY event_at DESC
       LIMIT 300`,
      () => [p.days, list(p.tags), p.search, like(p.search), clouds],
    )(req, res);
  });

  // Timeline: the features with the most recent activity (a stage move in the last year, or an expected move),
  // each with every stage it reached and any expected future move from What's coming.
  app.get('/api/data/timeline', (req, res) => {
    const p = parsed(FeedParams.omit({ days: true }), req, res);
    if (!p) return;
    const clouds = list(p.clouds).filter((c) => CLOUDS.has(c));
    return send(
      `WITH picked AS (
         SELECT f.feature_id, max(e.event_at) AS last_at
         FROM ${S}.feed e JOIN ${S}.features f USING (feature_id)
         WHERE e.event_at >= now() - interval '365 days' AND e.event_at <= now() + interval '365 days'
           AND (e.kind = 'stage_move' OR e.expected_date IS NOT NULL)
           AND (cardinality($1::text[]) = 0 OR f.tags && $1::text[])
           AND (cardinality($4::text[]) = 0 OR cardinality(f.clouds) = 0 OR f.clouds && $4::text[])
           AND ($2 = '' OR f.feature_name ILIKE $3 OR f.product_area ILIKE $3)
         GROUP BY f.feature_id
         ORDER BY max(e.event_at) DESC
         LIMIT 60
       )
       SELECT f.feature_id, f.feature_name, f.product_area, f.current_stage_label, f.tags, f.concern_tags, f.latest_url,
              p.last_at,
              coalesce((SELECT json_agg(json_build_object('stage', s.stage_label, 'at', s.changed_at, 'baseline', s.is_baseline,
                                                          'url', s.source_url, 'title', s.source_title) ORDER BY s.changed_at)
                        FROM ${S}.stage_changes s WHERE s.feature_id = f.feature_id), '[]') AS stages,
              coalesce((SELECT json_agg(json_build_object('stage', e.stage_label, 'at', e.expected_date, 'when', e.expected_when,
                                                          'url', e.url, 'title', e.title) ORDER BY e.expected_date)
                        FROM ${S}.feed e WHERE e.feature_id = f.feature_id AND e.kind = 'coming_soon'
                          AND e.expected_date >= current_date - 30), '[]') AS expected
       FROM picked p JOIN ${S}.features f USING (feature_id)
       ORDER BY p.last_at DESC`,
      () => [list(p.tags), p.search, like(p.search), clouds],
    )(req, res);
  });

  app.get('/api/data/features/:id', send(
    `SELECT 'stage' AS row_kind, stage_label AS label, changed_at AS at, source_type AS kind, source_title AS title,
            source_url AS url, is_baseline, NULL::text AS reason, NULL::text AS cloud
     FROM ${S}.stage_changes WHERE feature_id = $1
     UNION ALL
     SELECT 'item', stage_label, item_date::timestamptz, item_type, title, url, FALSE, reason, cloud
     FROM ${S}.items WHERE feature_id = $1
     UNION ALL
     -- Expected moves from What's coming (reason carries the timing as stated, e.g. "Q1 2027").
     SELECT 'expected', stage_label, expected_date::timestamptz, 'whats_coming', title, url, FALSE, expected_when, cloud
     FROM ${S}.feed WHERE feature_id = $1 AND kind = 'coming_soon' AND expected_date IS NOT NULL
     ORDER BY at DESC
     LIMIT 200`,
    (req) => [String(req.params.id).slice(0, 40)],
  ));

  app.get('/api/data/activity/summary', (req, res) => {
    const p = parsed(Days, req, res);
    if (!p) return;
    return send(
      `SELECT
         (SELECT count(*)::int FROM ${S}.preview_activity WHERE enabled AND event_time >= now() - make_interval(days => $1)) AS switched_on,
         (SELECT count(DISTINCT workspace_id)::int FROM ${S}.preview_activity WHERE scope = 'workspace' AND event_time >= now() - make_interval(days => $1)) AS workspaces,
         (SELECT count(DISTINCT actor)::int FROM ${S}.preview_activity WHERE event_time >= now() - make_interval(days => $1)) AS people,
         (SELECT count(*)::int FROM ${S}.terms_events WHERE action IN ('accepted', 'enabled') AND event_time >= now() - make_interval(days => $1)) AS terms`,
      () => [p.days],
    )(req, res);
  });

  app.get('/api/data/activity/changes', (req, res) => {
    const p = parsed(ChangesParams, req, res);
    if (!p) return;
    return send(
      `SELECT event_time, scope, workspace_id, workspace_name, setting_name, preview_name, stage_label, is_preview, description,
              enabled, action, via, actor, actor_name, concern_tags, docs_link
       FROM ${S}.preview_activity
       WHERE ($1 = 'all' OR scope = $1)
         AND ($2 = '' OR preview_name ILIKE $3 OR setting_name ILIKE $3 OR workspace_name ILIKE $3 OR actor ILIKE $3)
         AND event_time >= now() - make_interval(days => $4)
       ORDER BY event_time DESC
       LIMIT 1000`,
      () => [p.scope, p.search, like(p.search), p.days],
    )(req, res);
  });

  // Account scope: one "place" (the account) per setting, so it lists account settings currently on. Names come from
  // the account settings metadata when the optional account step ran (else preview_name is the prettified key).
  app.get('/api/data/activity/state', (req, res) => {
    const p = parsed(StateParams, req, res);
    if (!p) return;
    return send(
      `SELECT preview_name, CASE WHEN $1 = 'account' THEN min(setting_name) END AS setting_name, stage_label,
              bool_or(coalesce(is_preview, TRUE)) AS is_preview, max(description) AS description,
              count(*)::int AS workspaces, max(docs_link) AS docs_link,
              max(concern_tags) AS concern_tags,
              json_agg(json_build_object('workspace', workspace_name, 'workspace_id', workspace_id::text, 'by', changed_by, 'at', changed_at)
                       ORDER BY workspace_name) AS places,
              max(changed_at) AS last_changed_at
       FROM ${S}.preview_state
       WHERE enabled AND scope = $1
       GROUP BY 1, stage_label
       ORDER BY workspaces DESC, last_changed_at DESC
       LIMIT 200`,
      () => [p.scope],
    )(req, res);
  });

  app.get('/api/data/activity/terms', (req, res) => {
    const p = parsed(Days, req, res);
    if (!p) return;
    return send(
      `SELECT event_time, kind, kind_label, action, workspace_name, actor, via, detail
       FROM ${S}.terms_events WHERE event_time >= now() - make_interval(days => $1)
       ORDER BY event_time DESC LIMIT 100`,
      () => [p.days],
    )(req, res);
  });

  app.get('/api/data/status', send(`SELECT source, cloud, status, row_count, message, run_at FROM ${S}.ingest_status ORDER BY source, cloud`));
}
