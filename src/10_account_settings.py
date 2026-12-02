# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 10: account settings metadata (optional)
# MAGIC The audit log only records an account setting's internal key (e.g. `enable_typesafe_ai_models`). This step reads
# MAGIC the **public account Settings v2 API** (`GET /api/2.1/accounts/<id>/settings-metadata`) for each setting's display
# MAGIC name, description, preview stage and docs link, and tags new or changed ones with the LLM (e.g. *Third-party
# MAGIC model* for a setting that enables a non-Databricks model provider). `09_publish_views` joins the result onto
# MAGIC account activity, so the app, Genie and digests show "TypeSafe AI Models (Beta)" instead of the raw key.
# MAGIC
# MAGIC **Needs an account-level identity.** Jobs run with a workspace token, which account APIs don't accept, so this
# MAGIC uses an account service principal's OAuth secret from the secret scope `account_secret_scope`
# MAGIC (keys `account_client_id`, `account_client_secret`). See the README for setting it up.
# MAGIC
# MAGIC If the secret isn't set up or the call fails, the task logs `SKIPPED` and exits **without failing the job**:
# MAGIC account activity then keeps showing raw setting keys.

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Parameters and credentials

# COMMAND ----------

import os
import yaml

dbutils.widgets.text("account_host", "https://accounts.cloud.databricks.com")
dbutils.widgets.text("account_secret_scope", "brickwatch")
dbutils.widgets.text("account_id", "")  # optional: looked up from system.access.workspaces_latest if empty
dbutils.widgets.text("llm_endpoint", "databricks-claude-sonnet-5-5")
ACCOUNT_HOST = dbutils.widgets.get("account_host").strip().rstrip("/")
SCOPE = dbutils.widgets.get("account_secret_scope").strip()
LLM_ENDPOINT = dbutils.widgets.get("llm_endpoint").strip()
TAG_PROMPT_VERSION = 1  # bump to re-tag every setting

def skip(why: str):
    print(f"SKIPPED: {why}")
    log_run("account_settings", None, "SKIPPED", 0, why[:4000])
    dbutils.notebook.exit("SKIPPED")

try:
    client_id = dbutils.secrets.get(SCOPE, "account_client_id")
    client_secret = dbutils.secrets.get(SCOPE, "account_client_secret")
except Exception as e:
    skip(f"no account service principal secret in scope '{SCOPE}' (account_client_id / account_client_secret): {type(e).__name__}")

account_id = dbutils.widgets.get("account_id").strip()
if not account_id:
    try:
        from databricks.sdk import WorkspaceClient
        ws_id = int(WorkspaceClient().get_workspace_id())
        account_id = spark.sql(f"SELECT account_id FROM system.access.workspaces_latest WHERE workspace_id = {ws_id} LIMIT 1").first()[0]
    except Exception as e:
        skip(f"couldn't work out the account ID (set the account_id parameter): {e!r}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Read the account settings metadata
# MAGIC Paged like the workspace version. Only the metadata is read: no setting values, nothing is changed.
# MAGIC Settings v2 has docs links for only a few settings. The account Previews page's own API has more, but it only
# MAGIC accepts browser sessions (OAuth tokens, even an account admin's, get `400 Unable to load OAuth Config`).

# COMMAND ----------

from databricks.sdk import AccountClient

try:
    acct = AccountClient(host=ACCOUNT_HOST, account_id=account_id, client_id=client_id, client_secret=client_secret,
                         auth_type="oauth-m2m")
    metadata, token = [], None
    for _ in range(50):  # hard stop on pagination
        resp = acct.api_client.do("GET", f"/api/2.1/accounts/{account_id}/settings-metadata",
                                  query={"page_token": token} if token else None)
        metadata.extend(resp.get("settings_metadata", []))
        token = resp.get("next_page_token")
        if not token:
            break
except Exception as e:
    skip(f"account settings-metadata call failed (does the service principal have access to this account?): {e!r}")

rows = [{
    "setting_name": m["name"],
    "display_name": m.get("display_name") or None,
    "description": m.get("description") or None,
    "docs_link": m.get("docs_link") or None,
    "phase": m.get("preview_phase") or None,  # "" = not a preview
    "setting_type": m.get("type"),
    "content_hash": sha256(f"{TAG_PROMPT_VERSION}|{m['name']}|{m.get('display_name') or ''}|{m.get('description') or ''}"),
} for m in metadata if m.get("name")]
print(f"{len(rows)} account settings")
if not rows:
    skip("the API returned no settings")

spark.createDataFrame(rows, "setting_name STRING, display_name STRING, description STRING, docs_link STRING, phase STRING, "
                            "setting_type STRING, content_hash STRING").createOrReplaceTempView("acct_md")
spark.sql(f"""
MERGE INTO {tbl('account_settings_metadata')} t USING acct_md s ON t.setting_name = s.setting_name
WHEN MATCHED THEN UPDATE SET display_name = s.display_name, description = s.description, docs_link = s.docs_link,
  phase = s.phase, setting_type = s.setting_type, content_hash = s.content_hash, last_seen_at = TIMESTAMP'{RUN_AT}'
WHEN NOT MATCHED THEN INSERT (setting_name, display_name, description, docs_link, phase, setting_type, content_hash,
  first_seen_at, last_seen_at)
  VALUES (s.setting_name, s.display_name, s.description, s.docs_link, s.phase, s.setting_type, s.content_hash,
          TIMESTAMP'{RUN_AT}', TIMESTAMP'{RUN_AT}')
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Tag new or changed settings
# MAGIC Same taxonomy as features (`config/taxonomy.yml`). Only settings whose name or description changed since they
# MAGIC were last tagged are sent to the model, so a normal run makes few or no calls.

# COMMAND ----------

_nb_dir = os.path.dirname(dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get())
with open(f"/Workspace{_nb_dir}/../config/taxonomy.yml") as f:
    TAX = yaml.safe_load(f)
TAGS = list(TAX["tags"])
CONCERN = [t for t, v in TAX["tags"].items() if (v or {}).get("concern")]

def sql_array(values) -> str:
    return "array(" + ", ".join("'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'" for v in values) + ")"

PROMPT = f"""You tag Databricks account-level settings for administrators reviewing what has been switched on.
Answer ONLY with tags from this list, and be conservative: add a tag only if the text clearly supports it.

TAGS:
{chr(10).join(f"- {k}: {(v or {}).get('description', '') if isinstance(v, dict) else v}" for k, v in TAX['tags'].items())}

Respond with ONLY a JSON object, no prose or code fences: {{"tags": ["..."]}}

SETTING:
"""

pending = spark.sql(f"""
  SELECT setting_name, display_name, description FROM {tbl('account_settings_metadata')}
  WHERE last_seen_at = TIMESTAMP'{RUN_AT}' AND (tagged_hash IS NULL OR tagged_hash <> content_hash OR tag_error IS NOT NULL)
""")
n = pending.count()
print(f"{n} settings to tag with {LLM_ENDPOINT}")
if n:
    pending.createOrReplaceTempView("acct_pending")
    spark.sql(f"""
      CREATE OR REPLACE TEMP VIEW acct_tagged AS
      WITH r AS (
        SELECT setting_name,
               ai_query(:endpoint, concat(:prompt, 'Key: ', setting_name, '\\nName: ', coalesce(display_name, ''),
                                          '\\nDescription: ', coalesce(left(description, 3000), '')),
                        modelParameters => named_struct('max_tokens', 200), failOnError => false) AS r
        FROM acct_pending
      ), p AS (
        SELECT setting_name, r.errorMessage AS err,
               from_json(regexp_extract(r.result, '(?s)[{{].*[}}]', 0), 'STRUCT<tags: ARRAY<STRING>>') AS j
        FROM r
      )
      SELECT setting_name,
             array_distinct(filter(coalesce(j.tags, array()), t -> array_contains({sql_array(TAGS)}, t))) AS tags,
             CASE WHEN err IS NOT NULL THEN err WHEN j IS NULL THEN 'unparseable response' END AS error
      FROM p
    """, args={"endpoint": LLM_ENDPOINT, "prompt": PROMPT})
    spark.sql(f"""
      MERGE INTO {tbl('account_settings_metadata')} t USING acct_tagged s ON t.setting_name = s.setting_name
      WHEN MATCHED AND s.error IS NULL THEN UPDATE SET tags = s.tags,
        concern_tags = filter(s.tags, x -> array_contains({sql_array(CONCERN)}, x)), tagged_hash = t.content_hash, tag_error = NULL
      WHEN MATCHED THEN UPDATE SET tag_error = left(s.error, 1000)
    """)

errors = spark.sql(f"SELECT count(*) FROM {tbl('account_settings_metadata')} WHERE tag_error IS NOT NULL").first()[0]
previews = sum(1 for r in rows if r["phase"] and r["phase"] != "GA")
log_run("account_settings", None, "OK", len(rows), f"settings={len(rows)} previews={previews} docs_links={sum(1 for r in rows if r['docs_link'])} tagged={n} tag_errors={errors}")
display(spark.sql(f"SELECT setting_name, display_name, phase, concern_tags FROM {tbl('account_settings_metadata')} "
                  f"WHERE size(concern_tags) > 0 ORDER BY display_name"))
