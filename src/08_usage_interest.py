# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 08: usage-based interest
# MAGIC Works out which product areas this workspace actually uses, from `system.billing.usage`, so Brickwatch
# MAGIC can say *"you use a lot of Lakeflow Jobs (24% of DBUs), so this Beta is likely relevant"*.
# MAGIC
# MAGIC - Maps `billing_origin_product` to Brickwatch product areas/tags with `usage_mapping` in `config/taxonomy.yml`.
# MAGIC - Scope: this workspace (default) or the whole account (`usage_scope` parameter).
# MAGIC - Writes `usage_by_area` (rebuilt each run): DBUs and share per area over the last `usage_days` days.
# MAGIC   Areas at or above `min_usage_share` count as interests.
# MAGIC - Needs `SELECT` on `system.billing.usage`. If unavailable, logs `SKIPPED` without failing the job.

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# Both scopes are always computed (the app shows either); usage_scope picks which one drives Genie and digests.
dbutils.widgets.dropdown("usage_scope", "workspace", ["workspace", "account"])
dbutils.widgets.text("usage_days", "30")
dbutils.widgets.text("min_usage_share", "0.05")
USAGE_SCOPE = dbutils.widgets.get("usage_scope")
USAGE_DAYS = int(dbutils.widgets.get("usage_days"))
MIN_SHARE = float(dbutils.widgets.get("min_usage_share"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Mapping from billing products to areas
# MAGIC Read from `config/taxonomy.yml`. A product mapped to several areas counts its DBUs towards each.

# COMMAND ----------

import os, yaml
from databricks.sdk import WorkspaceClient

nb_dir = os.path.dirname(dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get())
with open(f"/Workspace{nb_dir}/../config/taxonomy.yml") as f:
    mapping = yaml.safe_load(f).get("usage_mapping", {})

rows = [(product, area, list((m or {}).get("tags", [])))
        for product, m in mapping.items() for area in (m or {}).get("areas", [])]
spark.createDataFrame(rows, "product string, product_area string, tags array<string>").createOrReplaceTempView("usage_mapping")

workspace_id = int(WorkspaceClient().get_workspace_id())

# COMMAND ----------

# MAGIC %md
# MAGIC ## DBUs per product area
# MAGIC Share is relative to all DBUs in scope (including unmapped products), so shares don't overstate interest.

# COMMAND ----------

def scope_sql(scope: str) -> str:
    where = f"workspace_id = {workspace_id}" if scope == "workspace" else "TRUE"
    return f"""
    SELECT * FROM (
      WITH usage AS (
        SELECT billing_origin_product AS product, sum(usage_quantity) AS dbus
        FROM system.billing.usage
        WHERE usage_date >= current_date() - INTERVAL {USAGE_DAYS} DAYS AND usage_unit = 'DBU' AND {where}
        GROUP BY 1
      ),
      total AS (SELECT sum(dbus) AS total_dbus FROM usage)
      SELECT TIMESTAMP'{RUN_AT}' AS computed_at, '{scope}' AS scope,
             {workspace_id if scope == 'workspace' else 'CAST(NULL AS BIGINT)'} AS workspace_id,
             {USAGE_DAYS} AS window_days,
             m.product_area, array_distinct(flatten(collect_list(m.tags))) AS tags,
             collect_set(u.product) AS billing_products,
             round(sum(u.dbus), 1) AS dbus,
             round(sum(u.dbus) / any_value(t.total_dbus), 4) AS share,
             sum(u.dbus) / any_value(t.total_dbus) >= {MIN_SHARE} AS is_interest
      FROM usage u JOIN usage_mapping m ON m.product = u.product CROSS JOIN total t
      WHERE t.total_dbus > 0
      GROUP BY m.product_area
    )"""

try:
    spark.sql(f"""
    CREATE OR REPLACE TABLE {tbl('usage_by_area')}
    COMMENT 'DBU usage per Brickwatch product area, for this workspace (scope = workspace) and the whole account (scope = account); rebuilt each run by 08_usage_interest'
    AS {scope_sql('workspace')} UNION ALL {scope_sql('account')}
    """)
except Exception as e:
    log_run("usage_interest", None, "SKIPPED", 0, f"cannot read system.billing.usage: {e!r}"[:4000])
    dbutils.notebook.exit("SKIPPED")

n = spark.table(tbl("usage_by_area")).count()
log_run("usage_interest", None, "OK", n, f"scope={USAGE_SCOPE} workspace={workspace_id} days={USAGE_DAYS} min_share={MIN_SHARE}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary

# COMMAND ----------

display(spark.sql(f"SELECT scope, product_area, dbus, share, is_interest, billing_products FROM {tbl('usage_by_area')} ORDER BY scope, dbus DESC"))
