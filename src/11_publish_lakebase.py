# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 11: publish the app's data to Lakebase
# MAGIC The app reads its pages from **Lakebase Postgres** (fast, no SQL warehouse start-up), so this step copies the
# MAGIC `app_*` views into the Postgres schema `lakebase_data_schema` after every refresh. Unity Catalog stays the
# MAGIC system of record: the pipeline and the Genie agent keep using the UC tables and views.
# MAGIC
# MAGIC - **Atomic**: each table is loaded into a staging table and swapped in, all in one transaction, so the app never
# MAGIC   sees a half-loaded state.
# MAGIC - **Small**: a few thousand rows in total, so a full copy each run is simpler and safer than incremental sync.
# MAGIC - **Access**: the app's service principal (`app_service_principal`) gets read access to the schema.
# MAGIC - **Needs**: whoever runs the job must be able to log in to the Lakebase database and create a schema in it
# MAGIC   (the Lakebase project owner, or a role with `CREATE` on the database).

# COMMAND ----------

# MAGIC %pip install --quiet "psycopg[binary]>=3.1" "databricks-sdk>=0.81"
# MAGIC %restart_python

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

dbutils.widgets.text("lakebase_endpoint", "projects/brickwatch/branches/production/endpoints/primary")
dbutils.widgets.text("lakebase_pg_database", "databricks_postgres")
dbutils.widgets.text("lakebase_data_schema", "brickwatch_data")
dbutils.widgets.text("app_service_principal", "")

import re

ENDPOINT = dbutils.widgets.get("lakebase_endpoint").strip()
PG_DATABASE = dbutils.widgets.get("lakebase_pg_database").strip()
PG_SCHEMA = dbutils.widgets.get("lakebase_data_schema").strip()
APP_SP = dbutils.widgets.get("app_service_principal").strip()
assert re.fullmatch(r"[a-z_][a-z0-9_]*", PG_SCHEMA), f"invalid schema name {PG_SCHEMA!r}"

# COMMAND ----------

# MAGIC %md
# MAGIC ## What gets published
# MAGIC One Postgres table per entry, from a Spark SQL query over the published UC views. `indexes` are created after
# MAGIC each load. The feed is pre-joined here (stage moves plus What's coming entries, one per title across clouds), so
# MAGIC the app's query is a simple filter.

# COMMAND ----------

V = lambda name: tbl(name)  # noqa: E731

TABLES = {
    # The feed: stage moves, plus What's coming entries. What's coming entries that were already on the page when
    # Brickwatch first read it (baseline) have no real announcement date, so they're only included when the text
    # states an expected date, and they're placed at that date. Entries that appeared later are placed at the date
    # they appeared (is_new). event_at can be in the future (expected changes).
    "feed": {
        "sql": f"""
          WITH t0 AS (SELECT cloud, min(snapshot_at) AS t0 FROM {tbl('whats_coming_snapshots')} GROUP BY cloud),
          wc AS (
            SELECT i.title, any_value(i.feature_id) AS feature_id, any_value(i.stage) AS stage, any_value(i.stage_label) AS stage_label,
                   min(i.item_date) AS first_seen_at, bool_and(i.item_date > t0.t0) AS is_new,
                   any_value(i.product_area) AS product_area, array_distinct(flatten(collect_list(i.tags))) AS tags,
                   array_distinct(flatten(collect_list(i.concern_tags))) AS concern_tags, any_value(i.url) AS url,
                   any_value(i.change_type) AS change_type, array_sort(collect_set(i.cloud)) AS clouds,
                   coalesce(max_by(i.expected_when, i.expected_date), any_value(i.expected_when)) AS expected_when,
                   max(i.expected_date) AS expected_date
            FROM {V('app_items')} i JOIN t0 ON t0.cloud = i.cloud
            WHERE i.item_type = 'whats_coming'
            GROUP BY i.title
          ),
          events AS (
            SELECT 'stage_move' AS kind, s.feature_id, s.feature_name AS title, s.stage, s.stage_label, s.changed_at AS event_at,
                   s.product_area, s.tags, s.concern_tags, s.source_url AS url, CAST(NULL AS STRING) AS change_type,
                   coalesce(f.clouds, array()) AS clouds, CAST(NULL AS STRING) AS expected_when, CAST(NULL AS DATE) AS expected_date,
                   FALSE AS is_new, CAST(NULL AS TIMESTAMP) AS first_seen_at
            FROM {V('app_stage_changes')} s LEFT JOIN {V('app_features')} f USING (feature_id)
            WHERE NOT s.is_baseline
            UNION ALL
            SELECT 'coming_soon', feature_id, title, stage, stage_label,
                   CASE WHEN is_new THEN first_seen_at ELSE CAST(expected_date AS TIMESTAMP) END,
                   product_area, tags, concern_tags, url, change_type, clouds, expected_when, expected_date, is_new, first_seen_at
            FROM wc WHERE is_new OR expected_date IS NOT NULL
          )
          SELECT e.*, array_join(transform(e.clouds, c -> upper(c)), ', ') AS cloud, f.current_stage_label, f.latest_reason AS reason
          FROM events e LEFT JOIN {V('app_features')} f USING (feature_id)
          WHERE e.event_at >= current_date() - INTERVAL 400 DAYS""",
        "indexes": ["(event_at DESC)", "USING gin (tags)"],
    },
    # One row per feature, for the timeline view.
    "features": {
        "sql": f"""SELECT feature_id, feature_name, product_area, current_stage_label, tags, concern_tags, clouds, latest_url
                   FROM {V('app_features')}""",
        "indexes": ["(feature_id)"],
    },
    "stage_changes": {
        "sql": f"""SELECT feature_id, stage_label, changed_at, is_baseline, source_type, source_title, source_url
                   FROM {V('app_stage_changes')}""",
        "indexes": ["(feature_id)"],
    },
    "items": {
        "sql": f"""SELECT item_id, feature_id, item_type, cloud, title, url, item_date, stage_label, reason, expected_when
                   FROM {V('app_items')} WHERE feature_id IS NOT NULL""",
        "indexes": ["(feature_id)"],
    },
    "tags": {
        # usage_share / is_interest: the tag's product area's share of DBUs (usage_by_area), for "suggested" hints.
        "sql": f"""SELECT t.tag, t.label, t.kind, t.description, t.sort_order, coalesce(c.n, 0) AS n,
                          t.product_area, w.share AS usage_share, coalesce(w.is_interest, FALSE) AS is_interest,
                          a.share AS account_usage_share, coalesce(a.is_interest, FALSE) AS account_is_interest
                   FROM {V('app_tags')} t
                   LEFT JOIN (SELECT x.tag, count(*) AS n FROM {V('app_features')} LATERAL VIEW explode(tags) x AS tag
                              GROUP BY x.tag) c ON c.tag = t.tag
                   LEFT JOIN {V('usage_by_area')} w ON w.product_area = t.product_area AND w.scope = 'workspace'
                   LEFT JOIN {V('usage_by_area')} a ON a.product_area = t.product_area AND a.scope = 'account'""",
        "indexes": [],
    },
    "preview_activity": {
        "sql": f"""SELECT event_time, scope, workspace_id, workspace_name, setting_name, preview_name, stage_label, is_preview,
                          description, enabled, action, via, actor, actor_name, concern_tags, docs_link
                   FROM {V('app_preview_activity')}""",
        "indexes": ["(event_time DESC)", "(scope)"],
    },
    "preview_state": {
        "sql": f"""SELECT scope, workspace_id, workspace_name, setting_name, preview_name, stage_label, is_preview, description,
                          enabled, changed_at, changed_by, concern_tags, docs_link
                   FROM {V('app_preview_state')}""",
        "indexes": [],
    },
    "terms_events": {
        "sql": f"SELECT event_time, kind, kind_label, action, workspace_name, actor, via, detail FROM {V('app_terms_events')}",
        "indexes": [],
    },
    "ingest_status": {
        "sql": f"SELECT source, cloud, status, row_count, message, run_at FROM {V('app_ingest_status')}",
        "indexes": [],
    },
}

# COMMAND ----------

# MAGIC %md
# MAGIC ## Connect to Lakebase
# MAGIC Short-lived OAuth credential for the job's own identity (user email, or application ID for a service principal).

# COMMAND ----------

from databricks.sdk import WorkspaceClient
import psycopg

w = WorkspaceClient()
pg_user = w.current_user.me().user_name
host = w.postgres.get_endpoint(name=ENDPOINT).status.hosts.host
token = w.postgres.generate_database_credential(endpoint=ENDPOINT).token
conn = psycopg.connect(host=host, dbname=PG_DATABASE, user=pg_user, password=token, sslmode="require")
print(f"connected to {host}/{PG_DATABASE} as {pg_user}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Load and swap
# MAGIC Spark types map to Postgres types (arrays of strings to `text[]`, structs and other arrays to `jsonb`). Rows are
# MAGIC read with `collect()`: the tables are small.

# COMMAND ----------

import json
from pyspark.sql import types as T
from psycopg import sql as pgsql
from psycopg.types.json import Jsonb

def pg_type(dt) -> str:
    if isinstance(dt, T.StringType): return "text"
    if isinstance(dt, T.TimestampType) or isinstance(dt, T.TimestampNTZType): return "timestamptz"
    if isinstance(dt, T.DateType): return "date"
    if isinstance(dt, T.BooleanType): return "boolean"
    if isinstance(dt, (T.IntegerType, T.LongType, T.ShortType)): return "bigint"
    if isinstance(dt, (T.DoubleType, T.FloatType, T.DecimalType)): return "double precision"
    if isinstance(dt, T.ArrayType) and isinstance(dt.elementType, T.StringType): return "text[]"
    return "jsonb"

def to_json(v):
    if hasattr(v, "asDict"): return {k: to_json(x) for k, x in v.asDict().items()}
    if isinstance(v, list): return [to_json(x) for x in v]
    if hasattr(v, "isoformat"): return v.isoformat()
    return v

def pg_value(v, typ: str):
    if v is None: return None
    if typ == "jsonb": return Jsonb(to_json(v))
    if typ == "text[]": return [str(x) for x in v]
    return v

counts = {}
with conn.transaction():
    with conn.cursor() as cur:
        cur.execute(pgsql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(pgsql.Identifier(PG_SCHEMA)))
        for name, spec in TABLES.items():
            df = spark.sql(spec["sql"])
            cols = [(f.name, pg_type(f.dataType)) for f in df.schema.fields]
            stage = pgsql.Identifier(PG_SCHEMA, f"{name}__new")
            cur.execute(pgsql.SQL("DROP TABLE IF EXISTS {}").format(stage))
            cur.execute(pgsql.SQL("CREATE TABLE {} ({})").format(
                stage, pgsql.SQL(", ").join(pgsql.SQL("{} {}").format(pgsql.Identifier(c), pgsql.SQL(t)) for c, t in cols)))
            rows = [tuple(pg_value(r[c], t) for c, t in cols) for r in df.collect()]
            if rows:
                cur.executemany(pgsql.SQL("INSERT INTO {} VALUES ({})").format(
                    stage, pgsql.SQL(", ").join(pgsql.Placeholder() * len(cols))), rows)
            cur.execute(pgsql.SQL("DROP TABLE IF EXISTS {}").format(pgsql.Identifier(PG_SCHEMA, name)))
            cur.execute(pgsql.SQL("ALTER TABLE {} RENAME TO {}").format(stage, pgsql.Identifier(name)))
            for i, idx in enumerate(spec["indexes"]):
                cur.execute(pgsql.SQL("CREATE INDEX {} ON {} " + idx).format(
                    pgsql.Identifier(f"{name}_idx{i}"), pgsql.Identifier(PG_SCHEMA, name)))
            counts[name] = len(rows)
        if APP_SP:
            cur.execute(pgsql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(pgsql.Identifier(PG_SCHEMA), pgsql.Identifier(APP_SP)))
            cur.execute(pgsql.SQL("GRANT SELECT ON ALL TABLES IN SCHEMA {} TO {}").format(pgsql.Identifier(PG_SCHEMA), pgsql.Identifier(APP_SP)))
conn.close()
print(counts)
log_run("publish_lakebase", None, "OK", sum(counts.values()), json.dumps(counts))
