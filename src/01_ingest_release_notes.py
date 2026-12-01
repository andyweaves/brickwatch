# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 01: ingest release notes
# MAGIC Reads the public docs RSS feed for each cloud and upserts items into `release_notes_raw`.
# MAGIC
# MAGIC - The feeds hold roughly two years of items, so the first run covers the whole backfill window.
# MAGIC   Later runs pick up new items and edits.
# MAGIC - Items older than `backfill_days` are ignored on read, but rows already stored are never deleted,
# MAGIC   so history keeps growing past the window.
# MAGIC - Each cloud is processed independently; one failing feed doesn't block the others, but the task
# MAGIC   fails at the end so the problem is visible.

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Parse a feed
# MAGIC Plain RSS 2.0: `title`, `link`, `guid`, `pubDate`, `description` (HTML), and repeated `category`.

# COMMAND ----------

import xml.etree.ElementTree as ET
from datetime import timedelta
from email.utils import parsedate_to_datetime

def parse_feed(xml_text: str, cloud: str, cutoff: datetime) -> list:
    root = ET.fromstring(xml_text)
    rows = []
    for it in root.iter("item"):
        guid = (it.findtext("guid") or it.findtext("link") or "").strip()
        if not guid:
            continue
        raw_date = it.findtext("pubDate")
        pub = parsedate_to_datetime(raw_date).astimezone(timezone.utc).replace(tzinfo=None) if raw_date else None
        if pub is not None and pub < cutoff:
            continue
        title = (it.findtext("title") or "").strip()
        desc_html = it.findtext("description") or ""
        cats = [c.text.strip() for c in it.findall("category") if c.text and c.text.strip()]
        rows.append({
            "cloud": cloud,
            "guid": guid,
            "title": title,
            "link": (it.findtext("link") or guid).strip(),
            "pub_date": pub,
            "categories": cats,
            "description_html": desc_html,
            "description_text": html_to_text(desc_html),
            "content_hash": sha256(title + "\n" + desc_html),
        })
    return rows

# COMMAND ----------

# MAGIC %md
# MAGIC ## Fetch and upsert, one cloud at a time
# MAGIC MERGE on `(cloud, guid)`. `updated_at` moves only when the text actually changed.

# COMMAND ----------

ROW_SCHEMA = """
  cloud string, guid string, title string, link string, pub_date timestamp,
  categories array<string>, description_html string, description_text string, content_hash string
"""

cutoff = RUN_AT - timedelta(days=BACKFILL_DAYS)
failures = {}

for cloud in CLOUDS:
    url = SOURCES[cloud]["feed"]
    try:
        rows = parse_feed(fetch(url), cloud, cutoff)
        if not rows:
            raise RuntimeError(f"feed parsed but returned 0 items within {BACKFILL_DAYS} days")
        spark.createDataFrame(rows, ROW_SCHEMA).createOrReplaceTempView("incoming_release_notes")
        spark.sql(f"""
            MERGE INTO {tbl('release_notes_raw')} t
            USING (SELECT * FROM incoming_release_notes QUALIFY row_number() OVER (PARTITION BY cloud, guid ORDER BY pub_date DESC) = 1) s
              ON t.cloud = s.cloud AND t.guid = s.guid
            WHEN MATCHED AND t.content_hash <> s.content_hash THEN UPDATE SET
              title = s.title, link = s.link, pub_date = s.pub_date, categories = s.categories,
              description_html = s.description_html, description_text = s.description_text,
              content_hash = s.content_hash, last_seen_at = TIMESTAMP'{RUN_AT}', updated_at = TIMESTAMP'{RUN_AT}'
            WHEN MATCHED THEN UPDATE SET last_seen_at = TIMESTAMP'{RUN_AT}'
            WHEN NOT MATCHED THEN INSERT (
              cloud, guid, title, link, pub_date, categories, description_html, description_text,
              content_hash, first_seen_at, last_seen_at, updated_at
            ) VALUES (
              s.cloud, s.guid, s.title, s.link, s.pub_date, s.categories, s.description_html, s.description_text,
              s.content_hash, TIMESTAMP'{RUN_AT}', TIMESTAMP'{RUN_AT}', TIMESTAMP'{RUN_AT}'
            )
        """)
        log_run("release_notes", cloud, "OK", len(rows), url)
    except Exception as e:  # keep going for other clouds
        failures[cloud] = repr(e)
        log_run("release_notes", cloud, "FAILED", 0, f"{url}: {e!r}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC Item counts per cloud and month. Fails the task if any feed failed.

# COMMAND ----------

display(spark.sql(f"""
  SELECT cloud, date_trunc('month', pub_date) AS month, count(*) AS items,
         count_if(first_seen_at = TIMESTAMP'{RUN_AT}') AS new_this_run
  FROM {tbl('release_notes_raw')}
  GROUP BY ALL ORDER BY month DESC, cloud
"""))

if failures:
    raise RuntimeError(f"Release-note feed(s) failed: {failures}")
