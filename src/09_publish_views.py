# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 09: publish views for the app and the Genie agent
# MAGIC The app and Genie read **only** these `app_*` / `genie_*` views, never the pipeline tables, so the
# MAGIC pipeline can change without breaking them. Views are recreated on every run (cheap; no data is copied).
# MAGIC
# MAGIC | View | Grain | Used by |
# MAGIC |---|---|---|
# MAGIC | `app_features` | one row per feature | app, Genie |
# MAGIC | `app_stage_changes` | one row per feature × stage reached | app, Genie |
# MAGIC | `app_items` | one row per release note / What's coming entry / blog post / preview | app, Genie |
# MAGIC | `app_workspace_previews` | one row per preview × snapshotted workspace (latest snapshot) | app, Genie |
# MAGIC | `app_preview_activity` | one row per preview / account setting on/off change, all workspaces (includes who) | app, Genie |
# MAGIC | `app_preview_state` | one row per preview × workspace: latest on/off and who set it | app, Genie |
# MAGIC | `app_terms_events` | one row per terms of service / legal opt-in event | app, Genie |
# MAGIC | `app_ingest_status` | latest status per source | app (freshness) |
# MAGIC | `genie_user_interests` | one row per user (or everyone) × interest, with reason | app, Genie |
# MAGIC | `app_recommendations` | one row per user (or everyone) × recommended feature, with why | app, Genie |
# MAGIC | `app_tags` (table) | one row per tag in `config/taxonomy.yml`, with its label and kind | app, Genie, notify |

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Shared expressions
# MAGIC Human-readable stage labels, used everywhere a stage is shown.

# COMMAND ----------

def stage_label(col: str) -> str:
    return f"""CASE {col}
      WHEN 'private_preview' THEN 'Private Preview' WHEN 'beta' THEN 'Beta'
      WHEN 'public_preview' THEN 'Public Preview' WHEN 'ga' THEN 'GA'
      WHEN 'deprecation' THEN 'Deprecated' ELSE 'Unstated' END"""

def phase_to_stage(col: str) -> str:
    return f"""CASE {col} WHEN 'PRIVATE_PREVIEW' THEN 'private_preview' WHEN 'BETA' THEN 'beta'
      WHEN 'PUBLIC_PREVIEW' THEN 'public_preview' WHEN 'GA_SOON' THEN 'public_preview' WHEN 'GA' THEN 'ga' END"""

def create_view(name: str, comment: str, body: str):
    spark.sql(f"CREATE OR REPLACE VIEW {tbl(name)} COMMENT '{comment.replace(chr(39), chr(92) + chr(39))}' AS {body}")
    print(f"created {name}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Tag labels
# MAGIC Publishes the tags from `config/taxonomy.yml` as `app_tags` (key, label, kind, description), so the app,
# MAGIC Genie and alert digests all show the same human-friendly names. Rewritten in full every run.

# COMMAND ----------

import os, yaml

_nb_dir = os.path.dirname(dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get())
with open(f"/Workspace{_nb_dir}/../config/taxonomy.yml") as _f:
    TAX = yaml.safe_load(_f)

AREA_TAGS = {(v or {}).get("tag") for v in TAX["product_areas"].values()} - {None}
TAG_AREA = {(v or {}).get("tag"): a for a, v in TAX["product_areas"].items() if (v or {}).get("tag")}
CONCERN_TAGS = [t for t, v in TAX["tags"].items() if (v or {}).get("concern")]
tag_rows = [
    (t, (v or {}).get("label", t),
     "review" if (v or {}).get("concern") else ("product" if t in AREA_TAGS or (v or {}).get("product") else "topic"),
     (v or {}).get("description"), i, TAG_AREA.get(t))
    for i, (t, v) in enumerate(TAX["tags"].items())
]
(spark.createDataFrame(tag_rows, "tag string, label string, kind string, description string, sort_order int, product_area string")
      .write.mode("overwrite").option("overwriteSchema", "true").saveAsTable(tbl("app_tags")))
spark.sql(f"COMMENT ON TABLE {tbl('app_tags')} IS 'Brickwatch tags from config/taxonomy.yml: key, display label, kind (product, topic, review)'")
print(f"app_tags: {len(tag_rows)} tags")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Features and stage changes
# MAGIC `last_stage_change_at` ignores baseline stages (previews already in a stage when tracking started),
# MAGIC so "recently moved" lists only show real moves.

# COMMAND ----------

create_view("app_features", "One row per Databricks feature: current stage, tags, and when it last changed stage", f"""
SELECT f.feature_id, f.feature_name, f.product_area,
       f.current_stage, {stage_label('f.current_stage')} AS current_stage_label,
       f.first_seen_at, f.last_seen_at,
       h.last_stage_change_at, h.stages_reached,
       f.item_count, f.item_types, f.clouds, f.tags, f.concern_tags, size(f.concern_tags) > 0 AS has_concern,
       f.latest_title, f.latest_url, f.latest_reason,
       f.preview_setting_names, size(f.preview_setting_names) > 0 AS is_workspace_preview
FROM {tbl('features')} f
LEFT JOIN (
  SELECT feature_id, max(CASE WHEN NOT is_baseline THEN first_seen_at END) AS last_stage_change_at,
         count(*) AS stages_reached
  FROM {tbl('feature_stage_history')} GROUP BY feature_id
) h USING (feature_id)
""")

create_view("app_stage_changes", "One row per stage a feature reached (Beta, Public Preview, GA, Deprecated), with the source that showed it", f"""
SELECT h.feature_id, f.feature_name, f.product_area,
       h.stage, {stage_label('h.stage')} AS stage_label,
       h.first_seen_at AS changed_at, h.is_baseline,
       h.first_item_type AS source_type, h.first_item_title AS source_title, h.first_item_url AS source_url,
       f.current_stage, f.tags, f.concern_tags, size(f.concern_tags) > 0 AS has_concern
FROM {tbl('feature_stage_history')} h
JOIN {tbl('features')} f USING (feature_id)
""")

create_view("app_items", "Every release note, What's coming entry, blog announcement and workspace preview, with its feature and tags", f"""
SELECT i.item_id, m.feature_id, f.feature_name, i.item_type, i.cloud, i.title, i.url, i.item_date,
       i.stage, {stage_label('i.stage')} AS stage_label, i.change_type, i.product_area,
       i.tags, i.concern_tags, size(i.concern_tags) > 0 AS has_concern, i.reason,
       i.expected_when, i.expected_date
FROM {tbl('items_enriched')} i
LEFT JOIN {tbl('feature_item_map')} m ON m.item_id = i.item_id
LEFT JOIN {tbl('features')} f ON f.feature_id = m.feature_id
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Workspace previews
# MAGIC Latest snapshot per workspace, with the preview's feature tags. `enabled_by_default` = on, and nobody
# MAGIC switched it on (only known when the Previews page API responded).

# COMMAND ----------

create_view("app_workspace_previews", "Previews in each snapshotted workspace (latest snapshot): stage, on/off, on-by-default, tags", f"""
WITH latest AS (
  SELECT * FROM {tbl('previews_snapshot')} s
  WHERE snapshot_at = (SELECT max(snapshot_at) FROM {tbl('previews_snapshot')} x WHERE x.workspace_id = s.workspace_id)
)
SELECT l.workspace_id, l.setting_name, l.display_name, l.description, l.docs_link,
       {phase_to_stage("nullif(l.phase, '')")} AS stage, {stage_label(phase_to_stage("nullif(l.phase, '')"))} AS stage_label,
       l.is_enabled, l.is_set_by_user, l.is_enabled AND NOT l.is_set_by_user AS enabled_by_default,
       l.in_previews_portal, l.is_toggleable, l.snapshot_at AS as_of,
       m.feature_id, f.tags, f.concern_tags, size(f.concern_tags) > 0 AS has_concern
FROM latest l
LEFT JOIN {tbl('feature_item_map')} m ON m.item_id = concat('pv:', l.workspace_id, ':', l.setting_name)
LEFT JOIN {tbl('features')} f ON f.feature_id = m.feature_id
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Preview activity and terms (across all workspaces in the account)
# MAGIC - `app_preview_activity`: every preview on/off change from the audit log, including who made it and how.
# MAGIC   `scope = 'account'` rows are account-level settings and previews changed in the account console; their name,
# MAGIC   stage, docs link, description and review tags come from `account_settings_metadata` (written by
# MAGIC   `10_account_settings`, optional). `is_preview` tells account previews apart from plain account settings.
# MAGIC - `app_preview_state`: the latest change per preview and workspace, i.e. what's on where, as far as the audit
# MAGIC   log shows (previews on by default are only known for snapshotted workspaces: see `app_workspace_previews`).
# MAGIC - `app_terms_events`: terms of service acceptances and legal opt-ins such as partner-powered AI.
# MAGIC
# MAGIC Who made each change (email) is included on purpose: everyone with access to the app can see it.

# COMMAND ----------

ws_name = f"coalesce(w.workspace_name, CAST(t.workspace_id AS STRING))"
create_view("app_preview_activity",
            "Preview and account setting on/off changes from the audit log, across all workspaces, with who made each change and how", f"""
SELECT t.event_time, t.event_date, t.scope, t.workspace_id,
       CASE WHEN t.scope = 'account' THEN 'Account' ELSE {ws_name} END AS workspace_name,
       t.setting_name,
       CASE WHEN t.scope = 'account' THEN coalesce(m.display_name, t.display_name, t.setting_name)
            ELSE coalesce(t.display_name, t.setting_name) END AS preview_name,
       {phase_to_stage("CASE WHEN t.scope = 'account' THEN m.phase ELSE t.phase END")} AS stage,
       {stage_label(phase_to_stage("CASE WHEN t.scope = 'account' THEN m.phase ELSE t.phase END"))} AS stage_label,
       CASE WHEN t.scope = 'account' THEN coalesce(m.phase IN ('PRIVATE_PREVIEW', 'BETA', 'PUBLIC_PREVIEW', 'GA_SOON'), FALSE)
            ELSE TRUE END AS is_preview,
       CASE WHEN t.scope = 'account' THEN m.description END AS description,
       t.enabled, CASE t.enabled WHEN TRUE THEN 'Switched on' WHEN FALSE THEN 'Switched off' ELSE 'Changed' END AS action,
       t.via, t.actor, t.actor_name,
       f.feature_id, coalesce(f.tags, m.tags) AS tags, coalesce(f.concern_tags, m.concern_tags) AS concern_tags,
       coalesce(size(coalesce(f.concern_tags, m.concern_tags)) > 0, FALSE) AS has_concern,
       coalesce(d.docs_link, m.docs_link) AS docs_link
FROM {tbl('preview_toggle_events')} t
LEFT JOIN (SELECT setting_name, max_by(docs_link, snapshot_at) AS docs_link FROM {tbl('previews_snapshot')}
           WHERE docs_link IS NOT NULL GROUP BY 1) d USING (setting_name)
LEFT JOIN {tbl('workspace_names')} w ON w.workspace_id = t.workspace_id
LEFT JOIN (SELECT setting_name, any_value(feature_id) AS feature_id FROM {tbl('app_workspace_previews')} GROUP BY 1) p
  USING (setting_name)
LEFT JOIN {tbl('features')} f ON f.feature_id = p.feature_id
LEFT JOIN {tbl('account_settings_metadata')} m ON t.scope = 'account' AND m.setting_name = t.setting_name
WHERE coalesce(t.status_code, 200) = 200
""")

# A workspace preview drops out once it's GA or no longer listed (it's become normal behaviour, not a toggle):
# judged from the most recent previews snapshot. Account settings are kept (no phase information for them).
create_view("app_preview_state",
            "Latest on/off state per preview and workspace (or account), from the most recent audit log change, with who set it. Workspace previews that are now GA or no longer listed are excluded", f"""
WITH latest AS (
  SELECT state.* FROM (
    SELECT scope, workspace_id, workspace_name, setting_name, preview_name, stage_label, is_preview, description, enabled,
           event_time AS changed_at, actor AS changed_by, via, tags, concern_tags, has_concern, docs_link
    FROM {tbl('app_preview_activity')}
    WHERE enabled IS NOT NULL
    QUALIFY row_number() OVER (PARTITION BY scope, workspace_id, setting_name ORDER BY event_time DESC) = 1
  ) state
),
listing AS (
  SELECT setting_name, max_by(nullif(phase, ''), snapshot_at) AS phase_now,
         max(snapshot_at) = (SELECT max(snapshot_at) FROM {tbl('previews_snapshot')}) AS still_listed
  FROM {tbl('previews_snapshot')} GROUP BY setting_name
)
SELECT l.*
FROM latest l LEFT JOIN listing p USING (setting_name)
WHERE l.scope = 'account' OR (coalesce(p.still_listed, TRUE) AND coalesce(p.phase_now, '') <> 'GA')
""")

create_view("app_terms_events",
            "Terms of service acceptances, reminders and legal opt-ins (partner-powered AI, serverless terms) from the audit log", f"""
SELECT t.event_time, t.event_date, t.workspace_id,
       CASE WHEN t.workspace_id IS NULL THEN 'Account' ELSE {ws_name} END AS workspace_name,
       t.kind, CASE t.kind WHEN 'terms_of_service' THEN 'Terms of service' WHEN 'partner_powered_ai' THEN 'Partner-powered AI'
                           WHEN 'serverless_terms' THEN 'Serverless terms' ELSE t.kind END AS kind_label,
       t.action, t.actor, t.via, t.detail
FROM {tbl('terms_events')} t
LEFT JOIN {tbl('workspace_names')} w ON w.workspace_id = t.workspace_id
""")

for old in ("app_preview_toggles", "genie_preview_toggles"):  # replaced by app_preview_activity
    spark.sql(f"DROP VIEW IF EXISTS {tbl(old)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Ingest status
# MAGIC Latest outcome per source and cloud, so the app can show "data as of …" and flag failed sources.

# COMMAND ----------

create_view("app_ingest_status", "Latest ingest status per source", f"""
SELECT source, cloud, status, row_count, message, run_at
FROM {tbl('ingest_runs')}
QUALIFY row_number() OVER (PARTITION BY source, cloud ORDER BY run_at DESC) = 1
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Interests and recommendations ("what might I be interested in?")
# MAGIC Interests come from, in priority order:
# MAGIC 1. **Subscriptions** each user set up in the app (Lakebase, read live through the UC catalog the Lakebase
# MAGIC    database is registered as: `app_catalog`.`app_schema`.subscriptions). Skipped until that table exists.
# MAGIC 2. **Workspace usage**: product areas at or above the usage share threshold (`usage_by_area.is_interest`).
# MAGIC 3. **Default**: concern tags and AI tags, for everyone.
# MAGIC
# MAGIC `user_email IS NULL` rows apply to everyone. Query with `WHERE user_email = <you> OR user_email IS NULL`.
# MAGIC Webhook URLs in the subscriptions table are never selected.

# COMMAND ----------

dbutils.widgets.text("app_catalog", "brickwatch_app")
dbutils.widgets.dropdown("usage_scope", "workspace", ["workspace", "account"])
USAGE_SCOPE = dbutils.widgets.get("usage_scope")  # which usage_by_area scope counts as "heavily used"
dbutils.widgets.text("app_schema", "brickwatch")
APP_SUBS = f"`{dbutils.widgets.get('app_catalog')}`.`{dbutils.widgets.get('app_schema')}`.`subscriptions`"

def table_exists(name: str) -> bool:
    try:
        spark.sql(f"SELECT 1 FROM {name} LIMIT 0").collect()
        return True
    except Exception:
        return False

has_subs = table_exists(APP_SUBS)
print(f"subscriptions table {APP_SUBS}: {'found' if has_subs else 'not found (subscription interests skipped)'}")

# Tracked for everyone by default: generative AI plus the review tags.
DEFAULT_TAGS = "array('genai-llm', " + ", ".join(f"'{t}'" for t in CONCERN_TAGS) + ")"
subs_interests = f"""
  SELECT st.user_email, 'subscription' AS source, 1 AS priority, 'tag' AS kind, st.t AS value,
         concat('You subscribed to ', coalesce(l.label, st.t)) AS reason
  FROM (SELECT s.user_email, t FROM {APP_SUBS} s LATERAL VIEW explode(s.tags) x AS t WHERE s.enabled) st
  LEFT JOIN {tbl('app_tags')} l ON l.tag = st.t
  UNION ALL
  SELECT s.user_email, 'subscription', 1, 'product_area', a, concat('You subscribed to ', a)
  FROM {APP_SUBS} s LATERAL VIEW explode(s.product_areas) x AS a WHERE s.enabled
  UNION ALL
""" if has_subs else ""

create_view("genie_user_interests", "What each user (or everyone, user_email NULL) is likely interested in, and why", f"""
{subs_interests}
SELECT CAST(NULL AS STRING) AS user_email, 'usage' AS source, 2 AS priority, 'product_area' AS kind, product_area AS value,
       concat(product_area, ': ', CAST(round(share * 100) AS INT), '% of ', CASE scope WHEN 'workspace' THEN 'this workspace\\'s' ELSE 'the account\\'s' END,
              ' DBUs in the last ', window_days, ' days') AS reason
FROM {tbl('usage_by_area')} WHERE is_interest AND scope = '{USAGE_SCOPE}'
UNION ALL
SELECT CAST(NULL AS STRING), 'default', 3, 'tag', t,
       CASE WHEN t = 'genai-llm' THEN 'AI features are tracked for everyone by default'
            ELSE 'Review tags are tracked for everyone by default' END
FROM (SELECT explode({DEFAULT_TAGS}) AS t)
""")

create_view("app_recommendations",
            "Features that moved stage in the last 90 days or are in preview, matched to user/workspace interests, with the reason", f"""
WITH candidates AS (
  SELECT f.feature_id, f.feature_name, f.product_area, f.current_stage, f.current_stage_label, f.tags, f.concern_tags,
         f.latest_title, f.latest_url, f.latest_reason, f.is_workspace_preview,
         coalesce(f.last_stage_change_at, f.last_seen_at) AS relevant_at
  FROM {tbl('app_features')} f
  WHERE (f.last_stage_change_at >= current_date() - INTERVAL 90 DAYS)
     OR (f.current_stage IN ('private_preview', 'beta', 'public_preview') AND f.last_seen_at >= current_date() - INTERVAL 90 DAYS)
),
matched AS (
  SELECT i.user_email, c.*, i.source, i.priority, i.reason AS match_reason
  FROM candidates c JOIN {tbl('genie_user_interests')} i
    ON (i.kind = 'tag' AND array_contains(c.tags, i.value))
    OR (i.kind = 'product_area' AND c.product_area = i.value)
)
SELECT user_email, feature_id, feature_name, product_area, current_stage, current_stage_label, tags, concern_tags,
       latest_title, latest_url, latest_reason, is_workspace_preview, relevant_at,
       min(priority) AS best_priority,
       min_by(source, priority) AS best_source,
       array_join(slice(array_distinct(transform(array_sort(collect_list(named_struct('p', priority, 'r', match_reason))), x -> x.r)), 1, 3), '; ') AS why
FROM matched
GROUP BY ALL
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Grant the app access
# MAGIC The app (and the Genie agent it calls) run as the app's service principal, which needs to read these views.
# MAGIC The bundle passes its application ID as `app_service_principal`. Grants are idempotent, so they're re-applied
# MAGIC every run (which also covers an app that was recreated).

# COMMAND ----------

dbutils.widgets.text("app_service_principal", "")
APP_SP = dbutils.widgets.get("app_service_principal").strip()
if APP_SP:
    for stmt in (f"GRANT USE CATALOG ON CATALOG `{CATALOG}` TO `{APP_SP}`",
                 f"GRANT USE SCHEMA, SELECT ON SCHEMA `{CATALOG}`.`{SCHEMA}` TO `{APP_SP}`"):
        spark.sql(stmt)
    print(f"granted read access on {CATALOG}.{SCHEMA} to app service principal {APP_SP}")
else:
    print("app_service_principal not set: skipping grants")

log_run("publish_views", None, "OK", 9, f"app_* and genie_* views; subscriptions={'yes' if has_subs else 'no'}")
display(spark.sql(f"SHOW VIEWS IN `{CATALOG}`.`{SCHEMA}` LIKE '*app_*|genie_*'"))
