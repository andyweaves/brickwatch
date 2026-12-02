# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 00: setup
# MAGIC Creates the schema and all raw tables, if they don't exist yet. This is the single place where
# MAGIC table schemas are defined; the ingest notebooks only write rows.
# MAGIC
# MAGIC The catalog must already exist (it's a job parameter, so customers can pick their own).

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Schema
# MAGIC Fail early with a clear message if the catalog doesn't exist.

# COMMAND ----------

catalogs = [r[0] for r in spark.sql("SHOW CATALOGS").collect()]
if CATALOG not in catalogs:
    raise ValueError(f"Catalog '{CATALOG}' not found. Create it or pass an existing one via the 'catalog' parameter.")

spark.sql(f"CREATE SCHEMA IF NOT EXISTS `{CATALOG}`.`{SCHEMA}` COMMENT 'Brickwatch: Databricks feature tracking'")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Release notes (from the RSS feeds)
# MAGIC One row per feed item per cloud, upserted on every run. `first_seen_at` never changes after insert,
# MAGIC so it records when Brickwatch first saw the item.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('release_notes_raw')} (
  cloud              STRING    NOT NULL COMMENT 'aws | azure | gcp',
  guid               STRING    NOT NULL COMMENT 'RSS guid (the docs URL with anchor)',
  title              STRING,
  link               STRING,
  pub_date           TIMESTAMP COMMENT 'RSS pubDate (day granularity)',
  categories         ARRAY<STRING> COMMENT 'RSS categories, e.g. Product, Generative AI, whatscoming',
  description_html   STRING,
  description_text   STRING,
  content_hash       STRING    COMMENT 'sha256 of title + description, to detect edits',
  first_seen_at      TIMESTAMP,
  last_seen_at       TIMESTAMP,
  updated_at         TIMESTAMP COMMENT 'Last time title/description changed'
)
CLUSTER BY (cloud, pub_date)
COMMENT 'Raw release-note items from the Databricks docs RSS feeds'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## What's coming
# MAGIC Entries vanish from the page once a change ships, so keep (1) an append-only snapshot per run and
# MAGIC (2) a current-state table with first/last seen and removal dates.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('whats_coming_snapshots')} (
  snapshot_at   TIMESTAMP NOT NULL,
  cloud         STRING    NOT NULL,
  anchor_id     STRING    NOT NULL COMMENT 'h2 id on the page; stable per entry',
  title         STRING,
  body_text     STRING,
  links         ARRAY<STRING>,
  content_hash  STRING
)
CLUSTER BY (cloud, snapshot_at)
COMMENT 'Append-only copies of the What\\'s coming page, one row per entry per run'
""")

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('whats_coming_entries')} (
  cloud          STRING NOT NULL,
  anchor_id      STRING NOT NULL,
  title          STRING,
  body_text      STRING,
  links          ARRAY<STRING>,
  page_url       STRING,
  content_hash   STRING,
  first_seen_at  TIMESTAMP,
  last_seen_at   TIMESTAMP,
  last_changed_at TIMESTAMP COMMENT 'Last time the entry text changed (e.g. date pushed back)',
  removed_at     TIMESTAMP COMMENT 'Set when the entry disappears from the page; NULL while present',
  change_count   INT
)
COMMENT 'Current state of every What\\'s coming entry ever seen'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Workspace previews
# MAGIC From Settings v2 (public) plus, when available, the Previews page API (undocumented). Snapshot per
# MAGIC run, plus detected changes: new previews, stage changes, removals, enabled/disabled.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('previews_snapshot')} (
  snapshot_at     TIMESTAMP NOT NULL,
  workspace_id    BIGINT    NOT NULL,
  setting_name    STRING    NOT NULL,
  display_name    STRING,
  description     STRING,
  docs_link       STRING,
  phase           STRING    COMMENT 'PRIVATE_PREVIEW | BETA | PUBLIC_PREVIEW | GA_SOON | GA (may be NULL)',
  is_enabled      BOOLEAN   COMMENT 'Current effective value; NULL if unknown or not an on/off setting',
  is_set_by_user  BOOLEAN   COMMENT 'FALSE + is_enabled = on by default, nobody switched it on. Previews page API only',
  is_toggleable   BOOLEAN   COMMENT 'Previews page API only',
  in_previews_portal BOOLEAN COMMENT 'Listed on the workspace Previews page; NULL if that API was unavailable',
  source          STRING    COMMENT 'settings_v2 | portal | settings_v2+portal'
)
CLUSTER BY (workspace_id, snapshot_at)
COMMENT 'Copy of the workspace Previews list taken on each run'
""")

def ensure_columns(table: str, columns: dict):
    """Add columns introduced after a table was first created (CREATE IF NOT EXISTS won't)."""
    existing = {f.name for f in spark.table(tbl(table)).schema.fields}
    for col, ddl in columns.items():
        if col not in existing:
            spark.sql(f"ALTER TABLE {tbl(table)} ADD COLUMNS ({col} {ddl})")
            print(f"added {table}.{col}")

ensure_columns("previews_snapshot", {
    "in_previews_portal": "BOOLEAN COMMENT 'Listed on the workspace Previews page; NULL if that API was unavailable'",
    "source": "STRING COMMENT 'settings_v2 | portal | settings_v2+portal (NULL = portal, pre-v2 rows)'",
})

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('preview_events')} (
  detected_at    TIMESTAMP NOT NULL,
  workspace_id   BIGINT    NOT NULL,
  setting_name   STRING    NOT NULL,
  display_name   STRING,
  event_type     STRING    COMMENT 'NEW | PHASE_CHANGE | REMOVED | ENABLED | DISABLED',
  old_phase      STRING,
  new_phase      STRING,
  old_enabled    BOOLEAN,
  new_enabled    BOOLEAN,
  is_baseline    BOOLEAN   COMMENT 'TRUE for the NEW rows written on the very first snapshot'
)
CLUSTER BY (workspace_id, detected_at)
COMMENT 'Changes between consecutive Previews snapshots'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Blog posts
# MAGIC Every post fetched from databricks.com/blog (relevant or not, so nothing is fetched twice).
# MAGIC `is_relevant` marks the announcement-type posts that go on to tagging.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('blog_posts_raw')} (
  path             STRING NOT NULL COMMENT 'Post slug, e.g. announcing-ga-genie-ontology',
  url              STRING,
  title            STRING,
  subtitle         STRING,
  published_at     TIMESTAMP,
  categories       ARRAY<STRING> COMMENT 'Blog sections and subtopics, e.g. Platform, Announcements',
  ai_summary       STRING COMMENT 'The blog\\'s own AI-generated bullet summary',
  is_relevant      BOOLEAN COMMENT 'Announcement-type post (see 04_ingest_blog rules)',
  relevance_reason STRING,
  first_seen_at    TIMESTAMP
)
CLUSTER BY (published_at)
COMMENT 'Posts from databricks.com/blog'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Enrichment
# MAGIC LLM classification (written by 05_enrich), keyed by a hash of the normalised text so cross-cloud copies
# MAGIC share one result.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('enrichment')} (
  content_hash   STRING NOT NULL,
  stage          STRING COMMENT 'From taxonomy.yml stages',
  change_type    STRING COMMENT 'From taxonomy.yml change_types',
  tags           ARRAY<STRING>,
  concern_tags   ARRAY<STRING> COMMENT 'Subset of tags marked concern: true in taxonomy.yml',
  product_area   STRING,
  feature_name   STRING COMMENT 'Short canonical feature name, used to link related items',
  reason         STRING COMMENT 'One sentence explaining the tags, shown in the app',
  model          STRING,
  enriched_at    TIMESTAMP,
  error          STRING COMMENT 'Non-NULL if the model call or parsing failed; retried next run',
  prompt_version INT    COMMENT 'Prompt version used; older versions are re-classified'
)
COMMENT 'LLM classification of item text against config/taxonomy.yml'
""")

ensure_columns("enrichment", {"prompt_version": "INT COMMENT 'Prompt version used; older versions are re-classified'"})

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('expected_timing')} (
  content_hash   STRING NOT NULL COMMENT 'items.content_hash of a What\\'s coming entry',
  expected_when  STRING COMMENT 'When it is expected, as the text says it (e.g. "January 12, 2027", "Q1 2027", "next year")',
  expected_date  DATE COMMENT 'Start of that period, for sorting (e.g. 2027-01-01 for Q1 2027); NULL if no timing is given',
  extracted_at   TIMESTAMP,
  error          STRING
)
COMMENT 'Expected timing of upcoming changes, extracted by the LLM from What\\'s coming entries'
""")
ensure_columns("expected_timing", {"prompt_version": "INT COMMENT 'Timing prompt version; older rows are re-extracted'"})

# COMMAND ----------

# MAGIC %md
# MAGIC ## Preview toggles (audit)
# MAGIC From system.access.audit (written by 07_preview_audit). Keyed by `event_id`. Contains actor emails:
# MAGIC restrict access to admins.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('preview_toggle_events')} (
  event_id        STRING NOT NULL,
  event_time      TIMESTAMP,
  event_date      DATE,
  workspace_id    BIGINT,
  setting_name    STRING,
  display_name    STRING COMMENT 'From the latest previews snapshot (NULL if not seen in a snapshotted workspace)',
  phase           STRING COMMENT 'Preview phase per the latest snapshot',
  enabled         BOOLEAN COMMENT 'New value: TRUE = switched on, FALSE = off, NULL = not an on/off value',
  value_raw       STRING COMMENT 'settingValueForAudit as logged',
  actor           STRING COMMENT 'Email of the user or service principal that made the change',
  actor_name      STRING,
  via             STRING COMMENT 'UI | CLI | Terraform | SDK | API | other',
  status_code     INT,
  first_seen_at   TIMESTAMP
)
CLUSTER BY (event_date, workspace_id)
COMMENT 'Preview on/off changes from system.access.audit'
""")
ensure_columns("preview_toggle_events", {
    "scope": "STRING COMMENT 'workspace = a workspace preview; account = an account-level setting or preview (account console)'",
})

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('terms_events')} (
  event_id        STRING NOT NULL,
  event_time      TIMESTAMP,
  event_date      DATE,
  workspace_id    BIGINT COMMENT 'Workspace the terms apply to (NULL = account-wide)',
  kind            STRING COMMENT 'terms_of_service | partner_powered_ai | serverless_terms',
  action          STRING COMMENT 'accepted | reminder_sent | enabled | disabled | changed',
  detail          STRING COMMENT 'Audit service/action and raw value',
  actor           STRING COMMENT 'Email of the user or service principal',
  via             STRING,
  first_seen_at   TIMESTAMP
)
CLUSTER BY (event_date)
COMMENT 'Terms of service acceptances and legal opt-ins (e.g. partner-powered AI) from system.access.audit'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Retired tables
# MAGIC Digests are now sent by the app (deliveries recorded in Lakebase), so the old Delta delivery log is dropped.

# COMMAND ----------

spark.sql(f"DROP TABLE IF EXISTS {tbl('notification_deliveries')}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Account settings metadata
# MAGIC Written by `10_account_settings` from the public account Settings v2 API (needs an account service principal;
# MAGIC optional). Gives account-level settings and previews a display name, description, stage and docs link, plus
# MAGIC LLM review tags, so account activity reads like workspace previews. One row per setting, upserted each run.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('account_settings_metadata')} (
  setting_name    STRING    NOT NULL,
  display_name    STRING,
  description     STRING,
  docs_link       STRING,
  phase           STRING    COMMENT 'PRIVATE_PREVIEW | BETA | PUBLIC_PREVIEW | GA (NULL = not a preview)',
  setting_type    STRING    COMMENT 'Settings v2 type JSON, e.g. boolean_val',
  content_hash    STRING    COMMENT 'sha256 of name + display name + description; re-tagged when it changes',
  tags            ARRAY<STRING> COMMENT 'Taxonomy tags from the LLM (products, topics, review tags)',
  concern_tags    ARRAY<STRING> COMMENT 'Review tags among tags',
  tagged_hash     STRING    COMMENT 'content_hash the tags were computed for',
  tag_error       STRING,
  first_seen_at   TIMESTAMP,
  last_seen_at    TIMESTAMP COMMENT 'Last run the setting was listed'
)
COMMENT 'Account-level settings and previews (Settings v2 metadata) with review tags'
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Run log
# MAGIC One row per source per run, so the app can show freshness and failures (e.g. preview API unavailable).

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('ingest_runs')} (
  run_at     TIMESTAMP NOT NULL,
  source     STRING    NOT NULL COMMENT 'release_notes | whats_coming | previews | blog | enrich',
  cloud      STRING,
  status     STRING    COMMENT 'OK | SKIPPED | FAILED',
  row_count  BIGINT,
  message    STRING
)
COMMENT 'Per-source ingest status'
""")

display(spark.sql(f"SHOW TABLES IN `{CATALOG}`.`{SCHEMA}`"))
