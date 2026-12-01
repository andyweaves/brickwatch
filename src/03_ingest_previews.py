# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 03: ingest workspace previews
# MAGIC Saves a copy of this workspace's previews and records what changed since the last run in
# MAGIC `preview_events`: new previews, stage changes (e.g. BETA → PUBLIC_PREVIEW), removals, and
# MAGIC previews switched on or off.
# MAGIC
# MAGIC Two sources:
# MAGIC 1. **Settings v2** (public, documented). Settings metadata gives name, description, docs link and
# MAGIC    `preview_phase`; a per-setting GET gives whether it's on. This is the main source.
# MAGIC 2. **Previews page API** (`/api/2.0/settings-preview/list/workspace/<id>`, undocumented). Optional;
# MAGIC    only adds `is_set_by_user` (so "on by default" can be told apart from "someone switched it on"),
# MAGIC    whether the preview is listed on the Previews page, and the few previews Settings v2 doesn't return.
# MAGIC
# MAGIC If either source fails, the task carries on with the other. If both fail, it logs `SKIPPED` and exits
# MAGIC **without failing the job**.

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Source 1: Settings v2
# MAGIC Page through `/api/2.1/settings-metadata` and keep settings that have a `preview_phase`. Then read each
# MAGIC boolean preview's current value with `/api/2.1/settings/<name>` (in parallel; ~300 small calls).

# COMMAND ----------

import json
from concurrent.futures import ThreadPoolExecutor
from databricks.sdk import WorkspaceClient

w = WorkspaceClient()
workspace_id = int(w.get_workspace_id())
notes = []

def list_settings_metadata() -> list:
    out, token = [], None
    for _ in range(50):  # hard stop on pagination
        resp = w.api_client.do("GET", "/api/2.1/settings-metadata", query={"page_token": token} if token else None)
        out.extend(resp.get("settings_metadata", []))
        token = resp.get("next_page_token")
        if not token:
            return out
    raise RuntimeError("settings-metadata pagination did not terminate")

def is_boolean_setting(md: dict) -> bool:
    try:
        return "boolean_val" in json.loads(md.get("type") or "{}")
    except ValueError:
        return False

def effective_value(name: str):
    try:
        resp = w.api_client.do("GET", f"/api/2.1/settings/{name}")
        return (resp.get("effective_boolean_val") or {}).get("value")
    except Exception:
        return None  # unknown, not "off"

v2 = {}
try:
    previews_md = [m for m in list_settings_metadata() if m.get("preview_phase")]
    bool_names = [m["name"] for m in previews_md if is_boolean_setting(m)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        values = dict(zip(bool_names, pool.map(effective_value, bool_names)))
    for m in previews_md:
        v2[m["name"]] = {
            "display_name": m.get("display_name"),
            "description": m.get("description"),
            "docs_link": m.get("docs_link") or None,
            "phase": m.get("preview_phase") or None,  # "" means no phase
            "is_enabled": values.get(m["name"]),
        }
    notes.append(f"settings_v2={len(v2)}")
except Exception as e:
    notes.append(f"settings_v2 FAILED: {e!r}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Source 2: Previews page API (optional)
# MAGIC Undocumented. Anything it returns only adds detail; nothing depends on it.

# COMMAND ----------

portal = None
try:
    resp = w.api_client.do("GET", f"/api/2.0/settings-preview/list/workspace/{workspace_id}")
    bindings = resp.get("preview_data_binding")
    if not isinstance(bindings, list) or not bindings:
        raise RuntimeError(f"unexpected response shape; keys={list(resp)[:10]}")
    portal = {}
    for b in bindings:
        name = b.get("setting_name") or b.get("preview_name")
        if not name:
            continue
        md = b.get("metadata") or {}
        portal[name] = {  # internal fields (es_component, default_value_flag) deliberately dropped
            "display_name": md.get("display_name"),
            "description": md.get("description"),
            "docs_link": md.get("docs_link") or None,
            "phase": md.get("phase") or None,  # the Previews page API returns "" for no phase
            "is_enabled": b.get("is_enabled"),
            "is_set_by_user": b.get("is_set_by_user"),
            "is_toggleable": b.get("is_toggleable"),
        }
    notes.append(f"portal={len(portal)}")
except Exception as e:
    notes.append(f"portal unavailable: {e!r}")

if not v2 and portal is None:
    log_run("previews", None, "SKIPPED", 0, "; ".join(notes))
    dbutils.notebook.exit("SKIPPED")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Combine and save the snapshot
# MAGIC Settings v2 values win where both sources have a value. `source` records where each row came from.
# MAGIC `in_previews_portal` and `is_set_by_user` are NULL when the Previews page API was unavailable.

# COMMAND ----------

rows = []
for name in sorted(set(v2) | set(portal or {})):
    a, p = v2.get(name), (portal or {}).get(name)
    pick = lambda k: (a or {}).get(k) if (a or {}).get(k) is not None else (p or {}).get(k)
    rows.append((
        RUN_AT, workspace_id, name,
        pick("display_name"), pick("description"), pick("docs_link"), pick("phase"),
        pick("is_enabled"),
        (p or {}).get("is_set_by_user"),
        (p or {}).get("is_toggleable"),
        (name in portal) if portal is not None else None,
        "settings_v2+portal" if a and p else ("settings_v2" if a else "portal"),
    ))

spark.createDataFrame(rows, """
  snapshot_at timestamp, workspace_id bigint, setting_name string, display_name string, description string,
  docs_link string, phase string, is_enabled boolean, is_set_by_user boolean, is_toggleable boolean,
  in_previews_portal boolean, source string
""").write.mode("append").saveAsTable(tbl("previews_snapshot"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Detect changes since the previous snapshot
# MAGIC Compares with the most recent earlier snapshot for this workspace. On the very first run every
# MAGIC preview is recorded as `NEW` with `is_baseline = TRUE`, so notifications can skip them.
# MAGIC
# MAGIC To avoid false alarms when a source is down: a preview only known from one source isn't reported
# MAGIC `REMOVED`/`NEW` just because that source failed this run (or last run). On/off changes are only
# MAGIC reported when both runs actually read the value.

# COMMAND ----------

prev = spark.sql(f"""
  SELECT max(snapshot_at) FROM {tbl('previews_snapshot')}
  WHERE workspace_id = {workspace_id} AND snapshot_at < TIMESTAMP'{RUN_AT}'
""").first()[0]
is_baseline = prev is None
prev_filter = "FALSE" if is_baseline else f"snapshot_at = TIMESTAMP'{prev}'"

# Which sources worked in each run (used to suppress source-outage noise).
cur_has_v2, cur_has_portal = bool(v2), portal is not None
prev_sources = set() if is_baseline else {r[0] or "portal" for r in spark.sql(  # NULL = pre-v2 rows, from the portal API
    f"SELECT DISTINCT source FROM {tbl('previews_snapshot')} WHERE workspace_id = {workspace_id} AND {prev_filter}").collect()}
prev_has_v2 = any(s.startswith("settings_v2") for s in prev_sources)
prev_has_portal = any("portal" in s for s in prev_sources)
both_v2, both_portal = str(cur_has_v2 and prev_has_v2).upper(), str(cur_has_portal and prev_has_portal).upper()

spark.sql(f"""
INSERT INTO {tbl('preview_events')}
WITH cur  AS (SELECT * FROM {tbl('previews_snapshot')} WHERE workspace_id = {workspace_id} AND snapshot_at = TIMESTAMP'{RUN_AT}'),
     prev AS (SELECT * FROM {tbl('previews_snapshot')} WHERE workspace_id = {workspace_id} AND {prev_filter}),
     j AS (
       SELECT coalesce(c.setting_name, p.setting_name) AS setting_name,
              coalesce(c.display_name, p.display_name) AS display_name,
              p.phase AS old_phase, c.phase AS new_phase,
              p.is_enabled AS old_enabled, c.is_enabled AS new_enabled,
              c.setting_name IS NOT NULL AS in_cur, p.setting_name IS NOT NULL AS in_prev,
              -- a presence change is trustworthy if every source that knew about the preview worked in both runs
              CASE coalesce(c.source, p.source, 'portal')
                WHEN 'settings_v2' THEN {both_v2}
                WHEN 'portal'      THEN {both_portal}
                ELSE {both_v2} OR {both_portal}
              END AS presence_reliable
       FROM cur c FULL OUTER JOIN prev p ON c.setting_name = p.setting_name
     ),
     ev AS (
       SELECT *, 'NEW' AS event_type FROM j WHERE in_cur AND NOT in_prev AND ({str(is_baseline).upper()} OR presence_reliable)
       UNION ALL SELECT *, 'REMOVED'      FROM j WHERE in_prev AND NOT in_cur AND presence_reliable
       UNION ALL SELECT *, 'PHASE_CHANGE' FROM j WHERE in_cur AND in_prev AND old_phase IS NOT NULL AND new_phase IS NOT NULL AND old_phase <> new_phase
       UNION ALL SELECT *, 'ENABLED'      FROM j WHERE in_cur AND in_prev AND old_enabled = FALSE AND new_enabled = TRUE
       UNION ALL SELECT *, 'DISABLED'     FROM j WHERE in_cur AND in_prev AND old_enabled = TRUE AND new_enabled = FALSE
     )
SELECT TIMESTAMP'{RUN_AT}', {workspace_id}, setting_name, display_name, event_type,
       old_phase, new_phase, old_enabled, new_enabled, {str(is_baseline).upper()}
FROM ev
""")

log_run("previews", None, "OK", len(rows), f"workspace={workspace_id} baseline={is_baseline} previous={prev}; " + "; ".join(notes))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC Previews by stage and source, how many are on by default, and the events detected this run.

# COMMAND ----------

display(spark.sql(f"""
  SELECT coalesce(phase, '(none)') AS phase, count(*) AS previews,
         count_if(in_previews_portal) AS on_previews_page,
         count_if(is_enabled) AS enabled,
         count_if(is_enabled AND NOT is_set_by_user) AS enabled_by_default
  FROM {tbl('previews_snapshot')}
  WHERE workspace_id = {workspace_id} AND snapshot_at = TIMESTAMP'{RUN_AT}'
  GROUP BY ALL ORDER BY previews DESC
"""))

display(spark.sql(f"""
  SELECT event_type, is_baseline, count(*) AS events
  FROM {tbl('preview_events')}
  WHERE workspace_id = {workspace_id} AND detected_at = TIMESTAMP'{RUN_AT}'
  GROUP BY ALL
"""))
