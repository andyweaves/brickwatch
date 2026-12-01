# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 07: preview changes and terms from the audit log
# MAGIC Finds who switched previews (and account-level settings) on or off, where, when and how (UI, CLI, Terraform,
# MAGIC SDK), from `system.access.audit`, into `preview_toggle_events`; and terms of service acceptances and legal
# MAGIC opt-ins into `terms_events`.
# MAGIC
# MAGIC A preview toggle is a `workspace` / `setSetting` event with `settingKeyTypeName = 'workspace'`, where
# MAGIC `settingTypeName` is the preview's setting name and `settingValueForAudit` is the new value. Other
# MAGIC workspace settings use the same event, so events are kept only for names Brickwatch knows are previews.
# MAGIC
# MAGIC - The audit table covers **every workspace in this account and region**, so toggles in other workspaces
# MAGIC   show up too. Stage details only exist for workspaces Brickwatch snapshots.
# MAGIC - Incremental: re-reads from 2 days before the newest stored event (audit rows can arrive late). The first
# MAGIC   run reads up to `backfill_days` (the system table keeps 365 days).
# MAGIC - Needs `SELECT` on `system.access.audit` for whoever the job runs as.
# MAGIC - Stores actor email/name. The app and Genie show them to everyone with app access (by design).

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Which settings are previews
# MAGIC Every setting name ever seen in `previews_snapshot` (from Settings v2 or the Previews page), with its
# MAGIC most recent display name and phase.

# COMMAND ----------

spark.sql(f"""
CREATE OR REPLACE TEMP VIEW preview_names AS
SELECT setting_name, max_by(display_name, snapshot_at) AS display_name, max_by(nullif(phase, ''), snapshot_at) AS phase
FROM {tbl('previews_snapshot')} GROUP BY setting_name
""")
n_names = spark.table("preview_names").count()
if n_names == 0:
    log_run("preview_audit", None, "SKIPPED", 0, "no previews snapshot yet")
    dbutils.notebook.exit("SKIPPED")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Shared expressions
# MAGIC `via` comes from the audit identity metadata and user agent. On/off values are parsed from `"true"`/`"false"`
# MAGIC or JSON such as `{"enabled": false}` / `{"boolean_val": {"value": true}}`.

# COMMAND ----------

VIA = """CASE
  WHEN a.user_agent ILIKE '%terraform%'                      THEN 'Terraform'
  WHEN a.user_agent ILIKE 'cli/%' OR a.identity_metadata.acting_resource_display_name = 'Databricks CLI' THEN 'CLI'
  WHEN a.user_agent ILIKE '%databricks-sdk%'                 THEN 'SDK'
  WHEN a.user_agent ILIKE 'mozilla%'                          THEN 'UI'
  WHEN a.user_agent IS NULL OR a.user_agent = ''              THEN 'other'
  ELSE 'API' END"""

def on_off(v: str) -> str:
    return f"""CASE
  WHEN lower({v}) IN ('true', '"true"', 'some(on)', 'on') THEN TRUE
  WHEN lower({v}) IN ('false', '"false"', 'some(off)', 'off') THEN FALSE
  ELSE coalesce(try_cast(get_json_object({v}, '$.enabled') AS BOOLEAN),
                try_cast(get_json_object({v}, '$.boolean_val.value') AS BOOLEAN),
                try_cast(get_json_object({v}, '$.value') AS BOOLEAN),
                try_cast(get_json_object({v}, '$.is_enforced') AS BOOLEAN)) END"""

ACTOR = "coalesce(a.identity_metadata.run_by, a.user_identity.email)"

def since_for(table: str, where: str = "TRUE") -> str:
    last = spark.sql(f"SELECT max(event_date) FROM {tbl(table)} WHERE {where}").first()[0]
    return f"DATE'{last}' - INTERVAL 2 DAYS" if last else f"current_date() - INTERVAL {min(BACKFILL_DAYS, 365)} DAYS"

# COMMAND ----------

# MAGIC %md
# MAGIC ## Preview and setting changes
# MAGIC Three kinds of `setSetting` audit events, into `preview_toggle_events`:
# MAGIC - **Workspace previews switched in the workspace** (`workspace` service), kept only for known preview names.
# MAGIC - **Workspace previews switched from the account console** (`accounts` service, workspace key), same filter.
# MAGIC - **Account-level settings and previews** (`accounts` service, account key, `scope = 'account'`). The audit log
# MAGIC   doesn't say which account settings are previews, so every on/off account setting change is kept (values
# MAGIC   that aren't on/off, such as IP access list rules, are dropped).

# COMMAND ----------

since_ws = since_for("preview_toggle_events", "coalesce(scope, 'workspace') = 'workspace'")
since_acct = since_for("preview_toggle_events", "scope = 'account'")
try:
    spark.sql(f"""
    MERGE INTO {tbl('preview_toggle_events')} t
    USING (
      WITH a AS (
        SELECT *, request_params.settingValueForAudit AS v, request_params.settingTypeName AS name,
               request_params.settingKeyTypeName AS key_type
        FROM system.access.audit
        WHERE action_name = 'setSetting'
          AND ((service_name IN ('workspace', 'accounts') AND request_params.settingKeyTypeName = 'workspace' AND event_date >= {since_ws})
            OR (service_name = 'accounts' AND request_params.settingKeyTypeName = 'account' AND event_date >= {since_acct}))
      )
      SELECT a.event_id, a.event_time, a.event_date,
             CASE WHEN a.key_type = 'workspace' THEN coalesce(try_cast(a.request_params.settingKeyName AS BIGINT), a.workspace_id) END AS workspace_id,
             a.name AS setting_name,
             coalesce(p.display_name, initcap(replace(a.name, '_', ' '))) AS display_name, p.phase,
             {on_off('a.v')} AS enabled, a.v AS value_raw,
             {ACTOR} AS actor, a.identity_metadata.run_by_display_name AS actor_name,
             {VIA} AS via, a.response.status_code AS status_code, a.key_type AS scope
      FROM a LEFT JOIN preview_names p ON p.setting_name = a.name
      WHERE (a.key_type = 'workspace' AND p.setting_name IS NOT NULL)
         OR (a.key_type = 'account' AND {on_off('a.v')} IS NOT NULL)
    ) s ON t.event_id = s.event_id
    WHEN MATCHED THEN UPDATE SET display_name = s.display_name, phase = s.phase, scope = s.scope
    WHEN NOT MATCHED THEN INSERT (event_id, event_time, event_date, workspace_id, setting_name, display_name, phase,
                                  enabled, value_raw, actor, actor_name, via, status_code, first_seen_at, scope)
      VALUES (s.event_id, s.event_time, s.event_date, s.workspace_id, s.setting_name, s.display_name, s.phase,
              s.enabled, s.value_raw, s.actor, s.actor_name, s.via, s.status_code, TIMESTAMP'{RUN_AT}', s.scope)
    """)
    spark.sql(f"UPDATE {tbl('preview_toggle_events')} SET scope = 'workspace' WHERE scope IS NULL")
except Exception as e:
    # Most likely: no SELECT on system.access.audit. Don't fail the job; the rest of Brickwatch still works.
    log_run("preview_audit", None, "SKIPPED", 0, f"cannot read system.access.audit: {e!r}"[:4000])
    dbutils.notebook.exit("SKIPPED")

n_new = spark.sql(f"SELECT count(*) FROM {tbl('preview_toggle_events')} WHERE first_seen_at = TIMESTAMP'{RUN_AT}'").first()[0]
log_run("preview_audit", None, "OK", n_new, f"since_ws={since_ws} since_acct={since_acct} preview_names={n_names}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Terms & consents
# MAGIC Into `terms_events`:
# MAGIC - **Terms of service**: `accountsManager` `acceptTos` (an admin accepted a workspace's terms) and `sendTos`
# MAGIC   (the reminder email to accept them).
# MAGIC - **Partner-powered AI**: changes to the `llm_proxy_partner_powered*` settings (account or workspace), the
# MAGIC   opt-in that lets AI features use models hosted by partners outside Databricks.
# MAGIC - **Serverless terms**: SQL warehouse config changes that set `serverless_agreement`.

# COMMAND ----------

since_terms = since_for("terms_events")
spark.sql(f"""
MERGE INTO {tbl('terms_events')} t
USING (
  SELECT a.event_id, a.event_time, a.event_date,
         CASE WHEN a.action_name IN ('acceptTos', 'sendTos') THEN try_cast(a.request_params.workspace_id AS BIGINT)
              WHEN a.request_params.settingKeyTypeName = 'workspace' THEN coalesce(try_cast(a.request_params.settingKeyName AS BIGINT), a.workspace_id)
              WHEN a.service_name = 'databrickssql' THEN a.workspace_id END AS workspace_id,
         CASE WHEN a.action_name IN ('acceptTos', 'sendTos') THEN 'terms_of_service'
              WHEN a.service_name = 'databrickssql' THEN 'serverless_terms'
              ELSE 'partner_powered_ai' END AS kind,
         CASE WHEN a.action_name = 'acceptTos' THEN 'accepted'
              WHEN a.action_name = 'sendTos' THEN 'reminder_sent'
              WHEN a.action_name = 'deleteSetting' THEN 'reset to default'
              WHEN a.service_name = 'databrickssql' THEN 'changed'
              WHEN {on_off('a.request_params.settingValueForAudit')} THEN 'enabled'
              WHEN NOT {on_off('a.request_params.settingValueForAudit')} THEN 'disabled'
              ELSE 'changed' END AS action,
         concat(a.service_name, '.', a.action_name,
                coalesce(concat(' ', a.request_params.settingTypeName), ''),
                coalesce(concat(' = ', coalesce(a.request_params.settingValueForAudit, a.request_params.serverless_agreement)), '')) AS detail,
         {ACTOR} AS actor, {VIA} AS via
  FROM system.access.audit a
  WHERE a.event_date >= {since_terms}
    AND ((a.service_name = 'accountsManager' AND a.action_name IN ('acceptTos', 'sendTos'))
      OR (a.service_name IN ('accounts', 'workspace') AND a.action_name IN ('setSetting', 'deleteSetting')
          AND a.request_params.settingTypeName LIKE 'llm_proxy_partner_powered%')
      OR (a.service_name = 'databrickssql' AND a.action_name = 'setWarehouseConfig' AND a.request_params.serverless_agreement IS NOT NULL))
) s ON t.event_id = s.event_id
WHEN NOT MATCHED THEN INSERT (event_id, event_time, event_date, workspace_id, kind, action, detail, actor, via, first_seen_at)
  VALUES (s.event_id, s.event_time, s.event_date, s.workspace_id, s.kind, s.action, s.detail, s.actor, s.via, TIMESTAMP'{RUN_AT}')
""")
n_terms = spark.sql(f"SELECT count(*) FROM {tbl('terms_events')} WHERE first_seen_at = TIMESTAMP'{RUN_AT}'").first()[0]
log_run("terms_audit", None, "OK", n_terms, f"since={since_terms}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Workspace names
# MAGIC Copies `system.access.workspaces_latest` into `workspace_names`, so the app can show names without the app's
# MAGIC service principal needing access to system tables. Skipped (IDs shown instead) if the table isn't readable.

# COMMAND ----------

try:
    (spark.sql("SELECT workspace_id, workspace_name, workspace_url, status FROM system.access.workspaces_latest")
          .write.mode("overwrite").option("overwriteSchema", "true").saveAsTable(tbl("workspace_names")))
except Exception as e:
    print(f"workspace names unavailable: {e!r}"[:500])
    spark.sql(f"CREATE TABLE IF NOT EXISTS {tbl('workspace_names')} (workspace_id BIGINT, workspace_name STRING, workspace_url STRING, status STRING)")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC Most recent toggles, and which previews have been switched on most.

# COMMAND ----------

display(spark.sql(f"""
  SELECT event_time, scope, workspace_id, coalesce(display_name, setting_name) AS preview, phase,
         CASE enabled WHEN TRUE THEN 'on' WHEN FALSE THEN 'off' ELSE value_raw END AS new_value, actor, via
  FROM {tbl('preview_toggle_events')} ORDER BY event_time DESC LIMIT 50
"""))
display(spark.sql(f"""
  SELECT coalesce(display_name, setting_name) AS preview, phase, count_if(enabled) AS switched_on,
         count_if(NOT enabled) AS switched_off, count(DISTINCT workspace_id) AS workspaces
  FROM {tbl('preview_toggle_events')} GROUP BY ALL ORDER BY switched_on DESC LIMIT 25
"""))
