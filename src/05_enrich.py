# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 05: enrich (stage, tags, product area)
# MAGIC Brings release notes, What's coming entries, blog announcements and previews together into one `items` view, then uses
# MAGIC an LLM (`ai_query` on a pay-per-token Foundation Model API endpoint) to classify each one against
# MAGIC `config/taxonomy.yml`:
# MAGIC - **stage** (beta, public preview, GA, deprecation…), since 55% of release notes don't state it in the title
# MAGIC - **change type** (new feature, default change, breaking change…)
# MAGIC - **tags** (AI, data egress, security…), with a one-line **reason** the app can show
# MAGIC - **product area** and a short **feature name** (used later to link related items)
# MAGIC
# MAGIC Only public documentation text and preview descriptions are sent to the model, never customer data.
# MAGIC
# MAGIC **Incremental and de-duplicated:** results are keyed by a hash of the (normalised) text, so the same
# MAGIC note on three clouds is classified once, and nothing is re-classified unless its text changes.

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

dbutils.widgets.text("llm_endpoint", "databricks-claude-sonnet-5-5")
dbutils.widgets.text("enrich_limit", "6000")
# Bump when PROMPT_PREFIX or the taxonomy changes meaningfully: older results are then re-classified.
PROMPT_VERSION = 4  # 3: product-aligned tags and areas (Nov 2026); 4: partner-powered-ai split from third-party-model (Dec 2026)
# Version 4 only changes AI tags, so items without one are moved to v4 without being re-read (see below).
V4_AI_TAGS = ["genai-llm", "agents", "genie", "ai-assistant", "model-serving", "ai-search", "mlflow", "aibi-dashboards",
              "third-party-model", "stores-prompts-or-content"]
LLM_ENDPOINT = dbutils.widgets.get("llm_endpoint").strip()
MAX_ITEMS = int(dbutils.widgets.get("enrich_limit"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Unified items view
# MAGIC One row per release note, What's coming entry, relevant blog post, and preview (latest snapshot). `content_hash` is computed
# MAGIC on normalised text ("Azure Databricks" → "Databricks", whitespace collapsed) so cross-cloud copies share it.

# COMMAND ----------

NORM = "regexp_replace(lower(regexp_replace({x}, '(?i)azure databricks', 'Databricks')), '\\\\s+', ' ')"

spark.sql(f"""
CREATE OR REPLACE VIEW {tbl('items')}
COMMENT 'Release notes, What\\'s coming entries, blog announcements and workspace previews in one shape'
AS
SELECT concat('rn:', cloud, ':', guid)            AS item_id,
       'release_note'                             AS item_type,
       cloud,
       title,
       description_text                           AS body_text,
       link                                       AS url,
       pub_date                                   AS item_date,
       CAST(NULL AS STRING)                       AS known_phase,
       sha2({NORM.format(x="concat(title, ' ', coalesce(description_text, ''))")}, 256) AS content_hash
FROM {tbl('release_notes_raw')}
UNION ALL
SELECT concat('wc:', cloud, ':', anchor_id), 'whats_coming', cloud, title, body_text,
       concat(page_url, '#', anchor_id), first_seen_at, CAST(NULL AS STRING),
       sha2({NORM.format(x="concat(title, ' ', coalesce(body_text, ''))")}, 256)
FROM {tbl('whats_coming_entries')}
UNION ALL
SELECT concat('blog:', path), 'blog', CAST(NULL AS STRING), title,
       concat_ws('\n', subtitle, ai_summary), url, published_at, CAST(NULL AS STRING),
       sha2({NORM.format(x="concat('BLOG ', coalesce(title, ''), ' ', coalesce(subtitle, ''), ' ', coalesce(ai_summary, ''))")}, 256)
FROM {tbl('blog_posts_raw')}
WHERE is_relevant
UNION ALL
SELECT concat('pv:', workspace_id, ':', setting_name), 'preview', CAST(NULL AS STRING), display_name, description,
       docs_link, snapshot_at, phase,
       sha2({NORM.format(x="concat('PREVIEW ', coalesce(display_name, setting_name), ' ', coalesce(description, ''))")}, 256)
FROM {tbl('previews_snapshot')}
WHERE snapshot_at = (SELECT max(snapshot_at) FROM {tbl('previews_snapshot')})
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Load the tag list and build the prompt
# MAGIC `config/taxonomy.yml` sits next to `src/` in the bundle. The model must answer with values from it;
# MAGIC anything else is dropped when parsing.

# COMMAND ----------

import os, yaml

nb_dir = os.path.dirname(dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get())
with open(f"/Workspace{nb_dir}/../config/taxonomy.yml") as f:
    TAX = yaml.safe_load(f)

STAGES = list(TAX["stages"])
CHANGE_TYPES = list(TAX["change_types"])
TAGS = list(TAX["tags"])
CONCERN_TAGS = [t for t, v in TAX["tags"].items() if (v or {}).get("concern")]
AREAS = list(TAX["product_areas"])
# Each area's own product tag, added to an item's tags so a tag filter also finds items whose main product it is.
AREA_TAG = {a: (v or {}).get("tag") for a, v in TAX["product_areas"].items() if (v or {}).get("tag")}

def sql_array(values) -> str:
    """Literal ARRAY<STRING> for SQL (values come from our own config file)."""
    return "array(" + ", ".join("'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'" for v in values) + ")"

def bullets(d: dict) -> str:
    return "\n".join(f"- {k}: {(v['description'] if isinstance(v, dict) else v)}" for k, v in d.items())

PROMPT_PREFIX = f"""You classify Databricks product updates for customers who track new and upcoming features.
Answer ONLY with values from the lists below. Be conservative: add a tag only if the text clearly supports it.
Tag what the item itself introduces or changes, not topics it merely discusses. For example, a best-practices
blog post about controlling egress is NOT external-connectivity; a feature that lets data reach the internet IS.
Add a product tag for every product the item changes (e.g. a Genie feature built on metric views: genie, unity-catalog).

STAGE (exactly one):
{bullets(TAX['stages'])}

CHANGE TYPE (exactly one):
{bullets(TAX['change_types'])}

TAGS (zero or more):
{bullets(TAX['tags'])}

PRODUCT AREA (exactly one): {", ".join(AREAS)}

Also give:
- feature_name: the short product name of the feature this is about (e.g. "ABAC on views", "Genie One API"), without stage words.
- reason: one sentence (max 30 words) explaining the stage and the most important tags.

Respond with ONLY a JSON object, no prose or code fences, exactly in this shape:
{{"stage": "...", "change_type": "...", "tags": ["..."], "product_area": "...", "feature_name": "...", "reason": "..."}}

ITEM:
"""

# COMMAND ----------

# MAGIC %md
# MAGIC ## Classify new or changed text
# MAGIC Picks distinct `content_hash` values with no successful enrichment at the current `PROMPT_VERSION`
# MAGIC (failed ones are retried, older prompt versions are redone),
# MAGIC up to `enrich_limit`, and runs `ai_query`. The model answers in JSON, which is parsed and checked against
# MAGIC the tag list.

# COMMAND ----------

# v4 needs only AI-tagged items re-read: bump the rest straight to v4.
spark.sql(f"""
  UPDATE {tbl('enrichment')} SET prompt_version = 4
  WHERE prompt_version = 3 AND error IS NULL
    AND NOT arrays_overlap(coalesce(tags, array()), array({", ".join(f"'{t}'" for t in V4_AI_TAGS)}))
""")

pending = spark.sql(f"""
  SELECT content_hash, any_value(item_type) AS item_type, any_value(title) AS title,
         left(any_value(body_text), 4000) AS body_text, any_value(known_phase) AS known_phase
  FROM {tbl('items')} i
  WHERE NOT EXISTS (SELECT 1 FROM {tbl('enrichment')} e
                    WHERE e.content_hash = i.content_hash AND e.error IS NULL AND e.prompt_version >= {PROMPT_VERSION})
  GROUP BY content_hash
  LIMIT {MAX_ITEMS}
""")
pending.createOrReplaceTempView("pending_items")
n_pending = pending.count()
print(f"{n_pending} distinct texts to classify with {LLM_ENDPOINT}")

# COMMAND ----------

# Newer Claude models on Databricks reject ai_query's responseFormat (structured output needs forced tool
# use), so the prompt asks for JSON and we parse it here. Invalid values are dropped below.
def sql_str(v: str) -> str:
    return "'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'"

area_tag_cases = " ".join(f"WHEN {sql_str(a)} THEN array({sql_str(t)})" for a, t in AREA_TAG.items()) + " ELSE array()"

RESULT_SCHEMA = ("STRUCT<stage: STRING, change_type: STRING, tags: ARRAY<STRING>, "
                 "product_area: STRING, feature_name: STRING, reason: STRING>")

if n_pending:
    spark.sql(f"""
      CREATE OR REPLACE TEMP VIEW classified AS
      SELECT content_hash,
             ai_query(
               :endpoint,
               concat(:prefix,
                      'Type: ', item_type,
                      CASE WHEN known_phase IS NOT NULL THEN concat(' (official stage: ', known_phase, ')') ELSE '' END,
                      '\nTitle: ', coalesce(title, ''),
                      '\nText: ', coalesce(body_text, '')),
               modelParameters => named_struct('max_tokens', 500),  -- newer Claude models reject temperature
               failOnError => false
             ) AS r
      FROM pending_items
    """, args={"endpoint": LLM_ENDPOINT, "prefix": PROMPT_PREFIX})

    # Parse, keep only allowed values, then upsert.
    spark.sql(f"""
      CREATE OR REPLACE TEMP VIEW parsed AS
      WITH p AS (
        SELECT content_hash, r.errorMessage AS err,
               from_json(regexp_extract(r.result, '(?s)[{{].*[}}]', 0), '{RESULT_SCHEMA}') AS j
        FROM classified
      )
      SELECT content_hash,
             CASE WHEN array_contains({sql_array(STAGES)}, j.stage) THEN j.stage END                      AS stage,
             CASE WHEN array_contains({sql_array(CHANGE_TYPES)}, j.change_type) THEN j.change_type END    AS change_type,
             array_distinct(concat(
               filter(coalesce(j.tags, array()), t -> array_contains({sql_array(TAGS)}, t)),
               CASE j.product_area {area_tag_cases} END)) AS tags,
             CASE WHEN array_contains({sql_array(AREAS)}, j.product_area) THEN j.product_area ELSE 'Other' END AS product_area,
             left(j.feature_name, 120) AS feature_name,
             left(j.reason, 400)       AS reason,
             CASE WHEN err IS NOT NULL THEN err WHEN j IS NULL THEN 'unparseable response' END AS error
      FROM p
    """)

    spark.sql(f"""
      MERGE INTO {tbl('enrichment')} t
      USING (SELECT *, array_intersect(tags, {sql_array(CONCERN_TAGS)}) AS concern_tags FROM parsed) s
        ON t.content_hash = s.content_hash
      WHEN MATCHED THEN UPDATE SET
        stage = s.stage, change_type = s.change_type, tags = s.tags, concern_tags = s.concern_tags,
        product_area = s.product_area, reason = s.reason,
        -- Keep a good existing feature name: feature IDs (and so notification keys) derive from names, and
        -- re-tagging after a taxonomy change shouldn't regroup features or re-send alerts.
        feature_name = CASE WHEN t.error IS NULL AND t.feature_name IS NOT NULL THEN t.feature_name ELSE s.feature_name END,
        model = :endpoint, enriched_at = TIMESTAMP'{RUN_AT}', error = s.error, prompt_version = {PROMPT_VERSION}
      WHEN NOT MATCHED THEN INSERT (content_hash, stage, change_type, tags, concern_tags, product_area,
                                    feature_name, reason, model, enriched_at, error, prompt_version)
        VALUES (s.content_hash, s.stage, s.change_type, s.tags, s.concern_tags, s.product_area,
                s.feature_name, s.reason, :endpoint, TIMESTAMP'{RUN_AT}', s.error, {PROMPT_VERSION})
    """, args={"endpoint": LLM_ENDPOINT})

n_err = spark.sql(f"SELECT count(*) FROM {tbl('enrichment')} WHERE enriched_at = TIMESTAMP'{RUN_AT}' AND error IS NOT NULL").first()[0]
log_run("enrich", None, "OK" if not n_err else "PARTIAL", n_pending, f"endpoint={LLM_ENDPOINT} errors={n_err}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Expected timing of upcoming changes
# MAGIC For What's coming entries only: when the change is expected, as the text says it ("January 12, 2027",
# MAGIC "Q1 2027", "next year"), plus the start of that period as a date for sorting. Relative phrases are resolved
# MAGIC against the date the entry was first seen. Cached in `expected_timing` by `content_hash`, so each entry text
# MAGIC is read once (failed ones are retried).

# COMMAND ----------

# v2: never invent a year; a month or date without a year is the occurrence nearest the page date (entries often
# stay on the page after their date has passed), using other years in the text as hints.
TIMING_VERSION = 2
TIMING_PROMPT = """From this upcoming Databricks change, extract WHEN it is expected to happen or take effect.
Answer ONLY with a JSON object, no prose: {"when": "...", "date": "YYYY-MM-DD"}
- when: the timing exactly as the text states it, short (max 6 words), e.g. "January 12, 2027", "Q1 2027", "early 2027",
  "In August", "next year", "in the coming weeks". NEVER add a year the text doesn't state. Use null if there is no timing.
- date: the first day of that period (Q1 2027 = 2027-01-01, early 2027 = 2027-01-01, mid-2027 = 2027-06-01,
  "next year" = January 1 of the year after the page date).
  If the text gives a month or day WITHOUT a year, pick the year that puts it nearest to the page date, before or after:
  What's coming entries often stay on the page after their date has passed. Use other years mentioned in the text as
  hints (e.g. "GA since May 2026 ... In August" means August 2026). Use null if there is no timing or it can't be dated.

Page date: """

timing_pending = spark.sql(f"""
  SELECT content_hash, any_value(title) AS title, left(any_value(body_text), 3000) AS body_text,
         CAST(min(item_date) AS DATE) AS page_date
  FROM {tbl('items')} i
  WHERE item_type = 'whats_coming'
    AND NOT EXISTS (SELECT 1 FROM {tbl('expected_timing')} t WHERE t.content_hash = i.content_hash AND t.error IS NULL
                    AND coalesce(t.prompt_version, 1) >= {TIMING_VERSION})
  GROUP BY content_hash
""")
timing_pending.createOrReplaceTempView("timing_pending")
n_timing = timing_pending.count()
print(f"{n_timing} What's coming texts to extract timing from")

if n_timing:
    spark.sql(f"""
      MERGE INTO {tbl('expected_timing')} t
      USING (
        WITH r AS (
          SELECT content_hash,
                 ai_query(:endpoint, concat(:prompt, CAST(page_date AS STRING), '\\nTitle: ', coalesce(title, ''),
                                            '\\nText: ', coalesce(body_text, '')),
                          modelParameters => named_struct('max_tokens', 300), failOnError => false) AS r
          FROM timing_pending
        ), p AS (
          SELECT content_hash, r.errorMessage AS err,
                 from_json(regexp_extract(r.result, '(?s)[{{].*[}}]', 0), 'STRUCT<when: STRING, date: STRING>') AS j
          FROM r
        )
        SELECT content_hash, left(nullif(lower(j.when), 'null'), 80) AS expected_when_l, left(j.when, 80) AS expected_when,
               try_cast(j.date AS DATE) AS expected_date,
               CASE WHEN err IS NOT NULL THEN err WHEN j IS NULL THEN 'unparseable response' END AS error
        FROM p
      ) s ON t.content_hash = s.content_hash
      WHEN MATCHED THEN UPDATE SET expected_when = CASE WHEN s.expected_when_l IS NULL THEN NULL ELSE s.expected_when END,
                                   expected_date = s.expected_date, extracted_at = TIMESTAMP'{RUN_AT}', error = s.error,
                                   prompt_version = {TIMING_VERSION}
      WHEN NOT MATCHED THEN INSERT (content_hash, expected_when, expected_date, extracted_at, error, prompt_version)
        VALUES (s.content_hash, CASE WHEN s.expected_when_l IS NULL THEN NULL ELSE s.expected_when END, s.expected_date,
                TIMESTAMP'{RUN_AT}', s.error, {TIMING_VERSION})
    """, args={"endpoint": LLM_ENDPOINT, "prompt": TIMING_PROMPT})

# COMMAND ----------

# MAGIC %md
# MAGIC ## Enriched items view
# MAGIC What the app, Genie agent and notifications read. For previews, the official stage from the API wins
# MAGIC over the model's guess.

# COMMAND ----------

spark.sql(f"""
CREATE OR REPLACE VIEW {tbl('items_enriched')}
COMMENT 'Items with stage, tags, product area and reason'
AS
SELECT i.*,
       CASE i.known_phase
         WHEN 'PRIVATE_PREVIEW' THEN 'private_preview' WHEN 'BETA' THEN 'beta'
         WHEN 'PUBLIC_PREVIEW' THEN 'public_preview'   WHEN 'GA_SOON' THEN 'public_preview'
         WHEN 'GA' THEN 'ga' ELSE e.stage END AS stage,
       e.change_type, e.tags, e.concern_tags, e.product_area, e.feature_name, e.reason, e.enriched_at,
       x.expected_when, x.expected_date
FROM {tbl('items')} i
LEFT JOIN {tbl('enrichment')} e ON e.content_hash = i.content_hash AND e.error IS NULL
LEFT JOIN {tbl('expected_timing')} x ON x.content_hash = i.content_hash AND x.error IS NULL AND i.item_type = 'whats_coming'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC Tag counts across all items, and any errors from this run.

# COMMAND ----------

display(spark.sql(f"""
  SELECT tag, count(*) AS items, count_if(item_type = 'preview') AS previews
  FROM {tbl('items_enriched')} LATERAL VIEW explode(tags) t AS tag
  GROUP BY tag ORDER BY items DESC
"""))
display(spark.sql(f"SELECT error, count(*) n FROM {tbl('enrichment')} WHERE error IS NOT NULL GROUP BY error"))
