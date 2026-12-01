# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 04: ingest blog announcements
# MAGIC Picks up feature announcements from https://www.databricks.com/blog into `blog_posts_raw`.
# MAGIC
# MAGIC The blog's RSS feed only holds the latest 10 posts, and its category pages paginate in the browser,
# MAGIC so neither covers a year. Instead:
# MAGIC 1. Read the **blog sitemap**, which lists every post newest first.
# MAGIC 2. For posts not seen before, fetch the post's **page data** (JSON with title, subtitle, publish date,
# MAGIC    categories and an AI summary).
# MAGIC 3. Stop once posts are older than `backfill_days`.
# MAGIC
# MAGIC Every fetched post is stored, including ones that are filtered out, so nothing is fetched twice.
# MAGIC `is_relevant` marks the posts that go on to tagging (rules in the next section).

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

# MAGIC %md
# MAGIC ## Which posts count as announcements
# MAGIC - **Keep**: Platform and Engineering (and all their subtopics, e.g. Announcements, Security and Trust),
# MAGIC   plus Company → News.
# MAGIC - **Skip**: Research, Industries, Data Strategy, Data + AI Foundations, Company → Culture/Customers/Events.
# MAGIC - Posts tagged **Customers** are case studies, so they're skipped unless also tagged **Announcements**.
# MAGIC
# MAGIC Override with the `blog_sections` parameter (comma-separated section or subtopic names).

# COMMAND ----------

dbutils.widgets.text("blog_sections", "Platform,Engineering,News")
KEEP_SECTIONS = {s.strip().lower() for s in dbutils.widgets.get("blog_sections").split(",") if s.strip()}
SKIP_UNLESS_ANNOUNCEMENT = {"customers"}

BLOG = "https://www.databricks.com"
SITEMAP = f"{BLOG}/en-blog-assets/sitemap/sitemap-index.xml"
PAGE_DATA = BLOG + "/en-blog-assets/page-data/blog/{path}/page-data.json"
NON_POST_PREFIXES = ("category/", "author/", "tag/", "page/")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Blog section tree
# MAGIC Maps each subtopic to its top-level section (e.g. Announcements → Platform), from the blog's own
# MAGIC category data, so the rules above can be written in terms of sections.

# COMMAND ----------

import json

def get_json(url: str):
    return json.loads(fetch(url))

def section_tree() -> dict:
    ctx = get_json(PAGE_DATA.format(path="category/platform"))["result"]["pageContext"]
    parent = {}
    for top in ctx.get("categories", []):
        top_name = top.get("name")
        if not top_name or top_name == "All":
            continue
        parent[top_name.lower()] = top_name
        for child in (top.get("children") or {}).get("entities", []) or []:
            if child and child.get("name"):
                parent[child["name"].lower()] = top_name
    return parent

PARENT = section_tree()
print(f"{len(PARENT)} blog categories; keep sections={sorted(KEEP_SECTIONS)}")

def relevance(categories: list) -> tuple:
    names = [c.lower() for c in categories]
    sections = {PARENT.get(n, n).lower() for n in names}
    if SKIP_UNLESS_ANNOUNCEMENT & set(names) and "announcements" not in names:
        return False, "customer story"
    hit = (KEEP_SECTIONS & set(names)) or (KEEP_SECTIONS & sections)
    return (True, "section: " + ", ".join(sorted(hit))) if hit else (False, "sections: " + ", ".join(sorted(sections)))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Sitemap
# MAGIC Post paths in sitemap order (newest first), excluding category/author/tag pages.

# COMMAND ----------

def sitemap_paths() -> list:
    index = fetch(SITEMAP)
    paths = []
    for sm in re.findall(r"<loc>([^<]+)</loc>", index):
        for loc in re.findall(r"<loc>([^<]+)</loc>", fetch(sm.strip())):
            if "/blog/" not in loc:
                continue
            path = loc.split("/blog/", 1)[1].strip("/")
            if path and not path.startswith(NON_POST_PREFIXES) and path not in paths:
                paths.append(path)
    return paths

paths = sitemap_paths()
known = {r[0] for r in spark.sql(f"SELECT path FROM {tbl('blog_posts_raw')}").collect()}
print(f"{len(paths)} posts in sitemap, {len(known)} already stored")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Fetch new posts
# MAGIC Walks the sitemap in batches (4 requests at a time, to be polite). Stops when a whole batch is
# MAGIC older than the backfill window, or after 3 batches in a row with nothing new.

# COMMAND ----------

import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

cutoff = RUN_AT - timedelta(days=BACKFILL_DAYS)

def fetch_post(path: str):
    try:
        a = get_json(PAGE_DATA.format(path=path))["result"]["data"]["drupal"]["article"]
    except Exception as e:
        return {"path": path, "error": repr(e)[:300]}
    cats = [c["entity"]["name"] for c in (a.get("fieldCategories") or []) if c and c.get("entity") and c["entity"].get("name")]
    created = a.get("entityCreatedRaw")
    try:
        published = datetime.strptime(created, "%Y-%m-%dT%H:%M:%S%z").astimezone(timezone.utc).replace(tzinfo=None)
    except (TypeError, ValueError):
        published = None
    summary = html_to_text(((a.get("fieldAiSummary") or {}).get("processed")) or "")
    keep, why = relevance(cats)
    return {
        "path": path, "url": f"{BLOG}/blog/{path}", "title": a.get("title"), "subtitle": a.get("fieldSubtitle"),
        "published_at": published, "categories": cats, "ai_summary": summary,
        "is_relevant": keep, "relevance_reason": why, "error": None,
    }

new_rows, errors, quiet_batches, BATCH = [], [], 0, 40
for start in range(0, len(paths), BATCH):
    batch = [p for p in paths[start:start + BATCH] if p not in known]
    if not batch:
        quiet_batches += 1
        if quiet_batches >= 3 and known:
            break
        continue
    quiet_batches = 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(fetch_post, batch))
    errors += [r for r in results if r.get("error")]
    ok = [r for r in results if not r.get("error")]
    in_window = [r for r in ok if r["published_at"] is None or r["published_at"] >= cutoff]
    new_rows += in_window
    if ok and not in_window:
        break  # whole batch older than the window: done
    time.sleep(1)

print(f"fetched {len(new_rows)} new posts in window, {len(errors)} errors")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Save
# MAGIC Insert-only on `path`: posts are kept even if they later drop out of the sitemap.

# COMMAND ----------

if new_rows:
    spark.createDataFrame(
        [(r["path"], r["url"], r["title"], r["subtitle"], r["published_at"], r["categories"], r["ai_summary"],
          r["is_relevant"], r["relevance_reason"]) for r in new_rows],
        """path string, url string, title string, subtitle string, published_at timestamp, categories array<string>,
           ai_summary string, is_relevant boolean, relevance_reason string""",
    ).createOrReplaceTempView("incoming_blog")
    spark.sql(f"""
      MERGE INTO {tbl('blog_posts_raw')} t USING incoming_blog s ON t.path = s.path
      WHEN NOT MATCHED THEN INSERT (path, url, title, subtitle, published_at, categories, ai_summary,
                                    is_relevant, relevance_reason, first_seen_at)
        VALUES (s.path, s.url, s.title, s.subtitle, s.published_at, s.categories, s.ai_summary,
                s.is_relevant, s.relevance_reason, TIMESTAMP'{RUN_AT}')
    """)

status = "OK" if not errors or new_rows else "FAILED"
log_run("blog", None, status, len(new_rows),
        f"sitemap={len(paths)} errors={len(errors)}" + (f" first_error={errors[0]['path']}: {errors[0]['error']}" if errors else ""))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC Posts kept vs skipped, and why. Fails the task only if nothing could be fetched at all.

# COMMAND ----------

display(spark.sql(f"""
  SELECT is_relevant, relevance_reason, count(*) AS posts, min(published_at)::date AS oldest, max(published_at)::date AS newest
  FROM {tbl('blog_posts_raw')} GROUP BY ALL ORDER BY is_relevant DESC, posts DESC
"""))

if status == "FAILED":
    raise RuntimeError(f"Blog ingest failed: {errors[:3]}")
