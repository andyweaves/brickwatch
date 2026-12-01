# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch: shared helpers
# MAGIC Included by every pipeline notebook via `%run ./_common`. Holds job parameters, table names,
# MAGIC source URLs, and small HTTP/HTML utilities. Nothing here writes data.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Parameters
# MAGIC Job-level parameters (set in `resources/brickwatch.job.yml`, overridable per run). Defaults let the
# MAGIC notebook also run interactively.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "brickwatch")
dbutils.widgets.text("clouds", "aws,azure,gcp")
dbutils.widgets.text("backfill_days", "365")

CATALOG = dbutils.widgets.get("catalog").strip()
SCHEMA = dbutils.widgets.get("schema").strip()
CLOUDS = [c.strip().lower() for c in dbutils.widgets.get("clouds").split(",") if c.strip()]
BACKFILL_DAYS = int(dbutils.widgets.get("backfill_days"))

def tbl(name: str) -> str:
    """Fully-qualified, backtick-quoted table name (catalog/schema may contain hyphens)."""
    return f"`{CATALOG}`.`{SCHEMA}`.`{name}`"

print(f"catalog={CATALOG} schema={SCHEMA} clouds={CLOUDS} backfill_days={BACKFILL_DAYS}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Sources
# MAGIC Public documentation sources per cloud. Azure docs are hosted on learn.microsoft.com.

# COMMAND ----------

SOURCES = {
    "aws": {
        "feed": "https://docs.databricks.com/aws/en/feed.xml",
        "whats_coming": "https://docs.databricks.com/aws/en/release-notes/whats-coming",
    },
    "gcp": {
        "feed": "https://docs.databricks.com/gcp/en/feed.xml",
        "whats_coming": "https://docs.databricks.com/gcp/en/release-notes/whats-coming",
    },
    "azure": {
        "feed": "https://learn.microsoft.com/en-us/azure/databricks/feed.xml",
        "whats_coming": "https://learn.microsoft.com/en-us/azure/databricks/release-notes/whats-coming",
    },
}

unknown = set(CLOUDS) - set(SOURCES)
if unknown:
    raise ValueError(f"Unknown cloud(s) {unknown}; expected a subset of {sorted(SOURCES)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## HTTP and HTML utilities
# MAGIC Standard library only (no extra packages to install on serverless).

# COMMAND ----------

import hashlib
import html as _html
import re
import urllib.request
from urllib.parse import urljoin

USER_AGENT = "brickwatch/0.1 (+databricks-app)"

def fetch(url: str, timeout: int = 60) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "en-US"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")

_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"[ \t\r\f\v]+")

def html_to_text(fragment: str) -> str:
    """Rough HTML -> plain text: keep paragraph/list breaks, drop tags and comments."""
    if not fragment:
        return ""
    s = re.sub(r"<!--.*?-->", "", fragment, flags=re.S)
    s = re.sub(r"<(script|style)\b.*?</\1>", "", s, flags=re.S | re.I)
    s = re.sub(r"<\s*(br|/p|/li|/h[1-6]|/tr|/div)\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"<\s*li\b[^>]*>", "- ", s, flags=re.I)
    s = _html.unescape(_TAG_RE.sub("", s))
    s = _WS_RE.sub(" ", s)
    s = re.sub(r"\n\s*\n+", "\n", s)
    return s.strip()

def extract_links(fragment: str, base_url: str) -> list:
    hrefs = re.findall(r"""href=["']?([^"' >]+)""", fragment or "")
    out = []
    for h in hrefs:
        if h.startswith("#"):
            continue
        u = urljoin(base_url, _html.unescape(h))
        if u not in out:
            out.append(u)
    return out

def sha256(s: str) -> str:
    return hashlib.sha256((s or "").encode("utf-8")).hexdigest()

# COMMAND ----------

# MAGIC %md
# MAGIC ## Run log
# MAGIC Records each source's outcome in `ingest_runs` so the app can show data freshness and failures.

# COMMAND ----------

from datetime import datetime, timezone

RUN_AT = datetime.now(timezone.utc).replace(microsecond=0, tzinfo=None)

def log_run(source: str, cloud, status: str, row_count: int = 0, message: str = ""):
    spark.createDataFrame(
        [(RUN_AT, source, cloud, status, int(row_count), (message or "")[:4000])],
        "run_at timestamp, source string, cloud string, status string, row_count bigint, message string",
    ).write.mode("append").saveAsTable(tbl("ingest_runs"))
    print(f"[{source}/{cloud}] {status} rows={row_count} {message}")
