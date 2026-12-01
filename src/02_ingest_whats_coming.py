# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 02: ingest What's coming
# MAGIC Saves a copy of each cloud's **What's coming** page and keeps `whats_coming_entries` up to date.
# MAGIC
# MAGIC Entries are removed from the page once the change ships, so the only way to keep their history is
# MAGIC to save every run's copy and compare:
# MAGIC - **new**: an entry Brickwatch hasn't seen before
# MAGIC - **changed**: same entry, different text (often a date being pushed back)
# MAGIC - **removed**: present last run, gone now (usually means it shipped)

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Parse the page
# MAGIC Each entry is an `<h2>` followed by its body, up to the next `<h2>`. The entry key is the short
# MAGIC `db-defined-anchor` id when present (the same across AWS, Azure and GCP); otherwise the `<h2>` id.

# COMMAND ----------

MIN_EXPECTED_ENTRIES = 5  # below this, assume the page layout changed rather than everything shipping

_H2_SPLIT = re.compile(r"(?=<h2\b)")
_H2 = re.compile(r"<h2\b([^>]*)>(.*?)</h2>", re.S)
_SHORT_ANCHOR = re.compile(r"""<a\s+id=["']?([^"' >]+)["']?\s+class=["']?db-defined-anchor""")
_ID_ATTR = re.compile(r"""\bid=["']?([^"' >]+)""")
_END_MARKERS = re.compile(r"""<footer\b|class=["']?theme-doc-footer|<nav\b|id=["']?feedback|data-bi-name=["']?feedback""")

def parse_whats_coming(page: str, page_url: str) -> list:
    m = re.search(r"<article\b.*?</article>", page, re.S) or re.search(r"<main\b.*?</main>", page, re.S)
    body = m.group(0) if m else page
    entries, seen = [], set()
    for chunk in _H2_SPLIT.split(body)[1:]:
        hm = _H2.match(chunk)
        if not hm:
            continue
        short = _SHORT_ANCHOR.search(hm.group(2))
        h2_id = _ID_ATTR.search(hm.group(1))
        anchor = (short or h2_id).group(1) if (short or h2_id) else None
        if not anchor or anchor.startswith("ms--") or anchor in seen:
            continue  # learn.microsoft.com chrome ("In this article") or duplicates
        seen.add(anchor)
        title = html_to_text(hm.group(2)).replace("​", "").strip()
        rest = _END_MARKERS.split(chunk[hm.end():])[0]
        text = html_to_text(rest)
        entries.append({
            "anchor_id": anchor,
            "title": title,
            "body_text": text,
            "links": extract_links(rest, page_url),
            "content_hash": sha256(title + "\n" + text),
        })
    return entries

# COMMAND ----------

# MAGIC %md
# MAGIC ## Snapshot and update, one cloud at a time
# MAGIC 1. Append this run's entries to `whats_coming_snapshots`.
# MAGIC 2. MERGE into `whats_coming_entries`: insert new entries, update changed ones, and set `removed_at`
# MAGIC    on entries for this cloud that are no longer on the page. A removed entry that comes back gets
# MAGIC    `removed_at` cleared.

# COMMAND ----------

ENTRY_SCHEMA = "anchor_id string, title string, body_text string, links array<string>, content_hash string"
failures = {}

for cloud in CLOUDS:
    url = SOURCES[cloud]["whats_coming"]
    try:
        entries = parse_whats_coming(fetch(url), url)
        if len(entries) < MIN_EXPECTED_ENTRIES:
            raise RuntimeError(f"only {len(entries)} entries parsed; page layout may have changed. Not marking anything removed.")

        df = spark.createDataFrame(entries, ENTRY_SCHEMA)
        (df.selectExpr(f"TIMESTAMP'{RUN_AT}' AS snapshot_at", f"'{cloud}' AS cloud", "*")
           .write.mode("append").saveAsTable(tbl("whats_coming_snapshots")))

        df.createOrReplaceTempView("incoming_whats_coming")
        spark.sql(f"""
            MERGE INTO {tbl('whats_coming_entries')} t
            USING (SELECT '{cloud}' AS cloud, * FROM incoming_whats_coming) s
              ON t.cloud = s.cloud AND t.anchor_id = s.anchor_id
            WHEN MATCHED AND t.content_hash <> s.content_hash THEN UPDATE SET
              title = s.title, body_text = s.body_text, links = s.links, content_hash = s.content_hash,
              last_seen_at = TIMESTAMP'{RUN_AT}', last_changed_at = TIMESTAMP'{RUN_AT}',
              change_count = t.change_count + 1, removed_at = NULL
            WHEN MATCHED THEN UPDATE SET last_seen_at = TIMESTAMP'{RUN_AT}', removed_at = NULL
            WHEN NOT MATCHED THEN INSERT (
              cloud, anchor_id, title, body_text, links, page_url, content_hash,
              first_seen_at, last_seen_at, last_changed_at, removed_at, change_count
            ) VALUES (
              s.cloud, s.anchor_id, s.title, s.body_text, s.links, '{url}', s.content_hash,
              TIMESTAMP'{RUN_AT}', TIMESTAMP'{RUN_AT}', TIMESTAMP'{RUN_AT}', NULL, 0
            )
            WHEN NOT MATCHED BY SOURCE AND t.cloud = '{cloud}' AND t.removed_at IS NULL THEN
              UPDATE SET removed_at = TIMESTAMP'{RUN_AT}'
        """)
        log_run("whats_coming", cloud, "OK", len(entries), url)
    except Exception as e:
        failures[cloud] = repr(e)
        log_run("whats_coming", cloud, "FAILED", 0, f"{url}: {e!r}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC What changed this run, per cloud. Fails the task if any page failed.

# COMMAND ----------

display(spark.sql(f"""
  SELECT cloud,
         count_if(removed_at IS NULL)                      AS on_page,
         count_if(first_seen_at = TIMESTAMP'{RUN_AT}')     AS new_this_run,
         count_if(last_changed_at = TIMESTAMP'{RUN_AT}' AND first_seen_at < TIMESTAMP'{RUN_AT}') AS changed_this_run,
         count_if(removed_at = TIMESTAMP'{RUN_AT}')        AS removed_this_run
  FROM {tbl('whats_coming_entries')}
  GROUP BY cloud ORDER BY cloud
"""))

if failures:
    raise RuntimeError(f"What's coming page(s) failed: {failures}")
