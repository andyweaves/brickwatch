# Databricks notebook source
# MAGIC %md
# MAGIC # Brickwatch 06: link items into features
# MAGIC Groups release notes, What's coming entries, blog posts and previews that describe the **same feature**,
# MAGIC so each feature gets one history, e.g. *ABAC GRANT policies: Beta (Jun) → GA (Aug)*.
# MAGIC
# MAGIC Features are nested (ABAC has ~20 sub-features with their own stages) and many share a docs page, so
# MAGIC neither shared links nor embeddings alone are safe. Instead:
# MAGIC 1. Items with the same normalised `feature_name` (from 05_enrich) are the same feature.
# MAGIC 2. **Candidate** pairs of names come from embedding similarity and from sharing a (non-hub) docs page.
# MAGIC 3. An LLM **verifies** each candidate: same feature (renamed or at another stage), or only related?
# MAGIC    Verdicts are cached in `feature_link_judgments`, so later runs only judge new pairs.
# MAGIC 4. Verified pairs are joined (union-find) into features.
# MAGIC
# MAGIC Outputs: `features`, `feature_stage_history` and `feature_item_map` (item → feature).

# COMMAND ----------

# MAGIC %run ./_common

# COMMAND ----------

dbutils.widgets.text("llm_endpoint", "databricks-claude-sonnet-5-5")
dbutils.widgets.text("embedding_endpoint", "databricks-gte-large-en")
LLM_ENDPOINT = dbutils.widgets.get("llm_endpoint").strip()
EMBED_ENDPOINT = dbutils.widgets.get("embedding_endpoint").strip()

NEIGHBOURS = 5          # candidate pairs per name from embeddings
MIN_SIMILARITY = 0.80   # cosine threshold for embedding candidates
HUB_LINK_ITEMS = 10     # docs pages linked from more items than this are ignored (release-types, supported-models...)
MAX_LINKS_PER_ITEM = 3  # items linking to more pages than this are roundups; their links are ignored

# COMMAND ----------

# MAGIC %md
# MAGIC ## Feature names
# MAGIC One row per item with a normalised `name_key` (lowercase; punctuation, stage words and plurals removed).
# MAGIC Previews use their official display name.

# COMMAND ----------

import re
import numpy as np
import pandas as pd

STAGE_WORDS = r"\b(beta|public preview|private preview|preview|generally available|general availability|ga|is now|now)\b"

def name_key(name: str) -> str:
    s = (name or "").lower()
    s = re.sub(r"\(.*?\)", " ", s)                 # "(Beta)", "(Public Preview)"
    s = re.sub(STAGE_WORDS, " ", s)
    s = re.sub(r"[_\-–—:/]", " ", s)
    s = re.sub(r"[^a-z0-9.+# ]", "", s)
    s = re.sub(r"^(the|a|an) ", "", s.strip())
    return " ".join(singular(w) for w in s.split())  # fold plurals: "genie agents" == "genie agent"

def singular(w: str) -> str:
    if len(w) > 4 and w.endswith("ies"):
        return w[:-3] + "y"                           # policies -> policy
    if len(w) > 4 and w.endswith("s") and not w.endswith(("ss", "us", "is")):
        return w[:-1]
    return w

items = spark.sql(f"""
  SELECT item_id, item_type, cloud, title, url, item_date, stage, change_type, product_area, tags, concern_tags, reason,
         coalesce(CASE WHEN item_type = 'preview' THEN title END, feature_name, title) AS feature_name
  FROM {tbl('items_enriched')}
  WHERE stage IS NOT NULL OR item_type = 'preview'
""").toPandas()
items["name_key"] = items["feature_name"].map(name_key)

# Previews: date each one by the first snapshot where its current phase was observed (not today's snapshot).
# That date is only "real" if preview_events saw the phase arrive: a non-baseline NEW, or a PHASE_CHANGE into it.
# Otherwise the preview was already in that phase when Brickwatch first saw it (first run, or a source added
# later), so the true date is unknown: is_baseline = TRUE.
pv_dates = spark.sql(f"""
  WITH arrived AS (
    SELECT workspace_id, setting_name, new_phase AS phase, min(detected_at) AS arrived_at
    FROM {tbl('preview_events')}
    WHERE NOT is_baseline AND event_type IN ('NEW', 'PHASE_CHANGE') AND new_phase IS NOT NULL
    GROUP BY ALL
  )
  SELECT concat('pv:', s.workspace_id, ':', s.setting_name) AS item_id, nullif(s.phase, '') AS phase,
         min(s.snapshot_at) AS phase_first_seen, any_value(a.arrived_at) IS NULL AS is_baseline
  FROM {tbl('previews_snapshot')} s
  LEFT JOIN arrived a ON a.workspace_id = s.workspace_id AND a.setting_name = s.setting_name AND a.phase = s.phase
  WHERE nullif(s.phase, '') IS NOT NULL GROUP BY ALL
""").toPandas()
cur_phase = spark.sql(f"""
  SELECT concat('pv:', workspace_id, ':', setting_name) AS item_id, nullif(phase, '') AS phase FROM {tbl('previews_snapshot')}
  WHERE snapshot_at = (SELECT max(snapshot_at) FROM {tbl('previews_snapshot')})
""").toPandas().set_index("item_id")["phase"]
items["phase_raw"] = items["item_id"].map(cur_phase)
items = items.merge(pv_dates.rename(columns={"phase": "phase_raw"}), on=["item_id", "phase_raw"], how="left")
is_pv = items["item_type"] == "preview"
items.loc[is_pv & items["phase_first_seen"].notna(), "item_date"] = items["phase_first_seen"]
items["is_baseline"] = is_pv & items["is_baseline"].fillna(True).astype(bool)  # no dated phase = date unknown
items = items.drop(columns=["phase_raw", "phase_first_seen"])
items = items[items["name_key"] != ""]
print(f"{len(items)} items, {items['name_key'].nunique()} distinct feature names")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Docs pages per item
# MAGIC Normalised docs paths (cloud and language prefix stripped) linked from each item. Used only to propose
# MAGIC candidate pairs, never to merge directly.

# COMMAND ----------

def doc_path(url: str):
    if not url:
        return None
    u = url.split("#")[0].split("?")[0].lower()
    u = re.sub(r"^https?://[^/]+", "", u)
    u = re.sub(r"^/(aws|azure|gcp)/en(?=/)", "", u)
    u = re.sub(r"^/en-us/azure/databricks(?=/)", "", u)
    u = re.sub(r"^/en(?=/)", "", u)
    u = re.sub(r"(\.html)?/?$", "", u)
    if not u or u.startswith(("/release-notes", "/blog")):
        return None
    return u

links = spark.sql(f"""
  SELECT concat('rn:', cloud, ':', guid) AS item_id, regexp_extract_all(description_html, 'href="([^"]+)"', 1) AS links
  FROM {tbl('release_notes_raw')}
  UNION ALL SELECT concat('wc:', cloud, ':', anchor_id), links FROM {tbl('whats_coming_entries')}
  UNION ALL SELECT DISTINCT concat('pv:', workspace_id, ':', setting_name), array(docs_link)
  FROM {tbl('previews_snapshot')} WHERE docs_link IS NOT NULL
""").toPandas()
links["paths"] = links["links"].map(lambda ls: sorted({p for p in (doc_path(l) for l in (ls if ls is not None else [])) if p}))
links = links[links["paths"].map(len).between(1, MAX_LINKS_PER_ITEM)]
item_paths = links.explode("paths").rename(columns={"paths": "path"})[["item_id", "path"]]
item_paths = item_paths.merge(items[["item_id", "name_key"]], on="item_id")
hub = item_paths.groupby("path")["item_id"].nunique()
item_paths = item_paths[item_paths["path"].isin(hub[hub <= HUB_LINK_ITEMS].index)]
print(f"{item_paths['path'].nunique()} usable docs pages ({(hub > HUB_LINK_ITEMS).sum()} hub pages ignored)")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Name embeddings
# MAGIC Embeds each distinct name once (cached in `name_embeddings`), then finds each name's nearest
# MAGIC neighbours by cosine similarity.

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('name_embeddings')} (name_key STRING NOT NULL, embedding ARRAY<FLOAT>, model STRING)
COMMENT 'Embeddings of normalised feature names (cache)'
""")

names = (items.sort_values("item_date")
              .groupby("name_key").agg(display=("feature_name", "last"), area=("product_area", "first"),
                                       example=("title", "last"), n=("item_id", "count"))
              .reset_index())
spark.createDataFrame(names[["name_key"]]).createOrReplaceTempView("all_names")
spark.sql(f"""
  INSERT INTO {tbl('name_embeddings')}
  SELECT name_key, ai_query(:endpoint, name_key), :endpoint
  FROM all_names a
  WHERE NOT EXISTS (SELECT 1 FROM {tbl('name_embeddings')} e WHERE e.name_key = a.name_key AND e.model = :endpoint)
""", args={"endpoint": EMBED_ENDPOINT})

emb = spark.sql(f"SELECT name_key, embedding FROM {tbl('name_embeddings')} WHERE model = :m", args={"m": EMBED_ENDPOINT}).toPandas()
emb = emb[emb["name_key"].isin(names["name_key"])].reset_index(drop=True)
M = np.vstack(emb["embedding"].map(lambda v: np.asarray(v, dtype=np.float32)))
M /= np.linalg.norm(M, axis=1, keepdims=True)
S = M @ M.T
np.fill_diagonal(S, -1)

cand = set()
for i in range(len(emb)):
    for j in np.argsort(-S[i])[:NEIGHBOURS]:
        if S[i, j] >= MIN_SIMILARITY:
            cand.add(tuple(sorted((emb.at[i, "name_key"], emb.at[j, "name_key"]))) + ("embedding",))

for _, grp in item_paths.groupby("path"):
    ks = sorted(set(grp["name_key"]))
    for a_i in range(len(ks)):
        for b_i in range(a_i + 1, len(ks)):
            cand.add((ks[a_i], ks[b_i], "docs_link"))

pairs = (pd.DataFrame(sorted(cand), columns=["name_a", "name_b", "reason"])
           .groupby(["name_a", "name_b"])["reason"].agg(lambda r: ",".join(sorted(set(r)))).reset_index())
print(f"{len(pairs)} candidate pairs")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Verify candidate pairs with the LLM
# MAGIC Strict definition: **same** = the same capability, possibly renamed or at a different stage.
# MAGIC Sub-features, extensions, and related features are **not** the same (ABAC DENY ≠ ABAC GRANT ≠ ABAC).

# COMMAND ----------

spark.sql(f"""
CREATE TABLE IF NOT EXISTS {tbl('feature_link_judgments')} (
  name_a STRING NOT NULL, name_b STRING NOT NULL, candidate_reason STRING,
  same BOOLEAN, explanation STRING, model STRING, judged_at TIMESTAMP, error STRING
) COMMENT 'Cached LLM verdicts: do two feature names describe the same feature?'
""")

ex = names.set_index("name_key")
pairs["a_display"] = pairs["name_a"].map(ex["display"]); pairs["b_display"] = pairs["name_b"].map(ex["display"])
pairs["a_example"] = pairs["name_a"].map(ex["example"]); pairs["b_example"] = pairs["name_b"].map(ex["example"])
spark.createDataFrame(pairs).createOrReplaceTempView("candidate_pairs")

JUDGE_PROMPT = """You decide whether two names refer to the SAME Databricks feature.
SAME means the same capability: possibly renamed, re-worded, or announced at a different release stage.
NOT the same: a sub-feature vs. its parent, an extension to new object types, two related features, or two
features that just share a product name (e.g. "ABAC DENY policies" vs "ABAC GRANT policies" vs "ABAC" are all different).
Respond with ONLY a JSON object: {"same": true|false, "why": "<max 15 words>"}
"""

spark.sql(f"""
  CREATE OR REPLACE TEMP VIEW judged AS
  SELECT name_a, name_b, reason AS candidate_reason,
         ai_query(:endpoint,
                  concat(:prompt, '\\nA: ', a_display, ' (e.g. "', coalesce(a_example, ''), '")',
                                  '\\nB: ', b_display, ' (e.g. "', coalesce(b_example, ''), '")'),
                  modelParameters => named_struct('max_tokens', 250),
                  failOnError => false) AS r
  FROM candidate_pairs c
  WHERE NOT EXISTS (SELECT 1 FROM {tbl('feature_link_judgments')} j
                    WHERE j.name_a = c.name_a AND j.name_b = c.name_b AND j.error IS NULL)
""", args={"endpoint": LLM_ENDPOINT, "prompt": JUDGE_PROMPT})

spark.sql(f"""
  MERGE INTO {tbl('feature_link_judgments')} t
  USING (
    SELECT name_a, name_b, candidate_reason, j.same, left(j.why, 200) AS explanation,
           CASE WHEN r.errorMessage IS NOT NULL THEN r.errorMessage WHEN j.same IS NULL THEN 'unparseable response' END AS error
    FROM (SELECT *, from_json(regexp_extract(r.result, '(?s)[{{].*[}}]', 0), 'STRUCT<same: BOOLEAN, why: STRING>') AS j FROM judged)
  ) s ON t.name_a = s.name_a AND t.name_b = s.name_b
  WHEN MATCHED THEN UPDATE SET same = s.same, explanation = s.explanation, candidate_reason = s.candidate_reason,
                               model = :endpoint, judged_at = TIMESTAMP'{RUN_AT}', error = s.error
  WHEN NOT MATCHED THEN INSERT (name_a, name_b, candidate_reason, same, explanation, model, judged_at, error)
    VALUES (s.name_a, s.name_b, s.candidate_reason, s.same, s.explanation, :endpoint, TIMESTAMP'{RUN_AT}', s.error)
""", args={"endpoint": LLM_ENDPOINT})

same = spark.sql(f"SELECT name_a, name_b FROM {tbl('feature_link_judgments')} WHERE same AND error IS NULL").toPandas()
print(f"{len(same)} pairs judged the same feature")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Group names into features
# MAGIC Union-find over the verified pairs. A feature's id is derived from its earliest-seen name, so it stays
# MAGIC stable from run to run (subscriptions and notifications refer to it).

# COMMAND ----------

import hashlib

parent = {k: k for k in names["name_key"]}
def find(x):
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x
for a, b in same[["name_a", "name_b"]].itertuples(index=False):
    if a in parent and b in parent:
        parent[find(a)] = find(b)

first_seen = items.groupby("name_key")["item_date"].min()
names["root"] = names["name_key"].map(find)
anchor = (names.assign(first=names["name_key"].map(first_seen))
               .sort_values(["first", "name_key"]).groupby("root")["name_key"].first())
names["feature_id"] = names["root"].map(lambda r: "f_" + hashlib.sha1(anchor[r].encode()).hexdigest()[:12])
items = items.merge(names[["name_key", "feature_id"]], on="name_key")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Stage history and current stage
# MAGIC - Only items about the feature itself count (new feature, stage change, deprecation, default/breaking
# MAGIC   change, or the preview's official phase), not "enhancements" roundups that mention Beta add-ons.
# MAGIC - `feature_stage_history`: when each stage was first reached, forward only (Beta → Public Preview → GA,
# MAGIC   plus deprecation), with the item that showed it. `is_baseline` = the only evidence is a preview phase that
# MAGIC   that was already in place when Brickwatch first saw it, so the real date is unknown (notifications skip these).
# MAGIC - Current stage: a matching preview's official phase if there is one; otherwise the most advanced stage
# MAGIC   seen (a GA feature that later gets a Beta add-on stays GA). Deprecation wins if it's the latest stage seen.

# COMMAND ----------

ORDER = {"private_preview": 1, "beta": 2, "public_preview": 3, "ga": 4}
# Only items whose change type is about the feature itself say anything about its stage. Roundup and
# "enhancements" notes often mention Beta add-ons to a GA product and would otherwise drag the history back.
STAGE_BEARING = {"new_feature", "stage_change", "deprecation", "default_change", "breaking_change"}

def stage_evidence(df: pd.DataFrame) -> pd.DataFrame:
    return df[(df["item_type"] == "preview") | df["change_type"].isin(STAGE_BEARING)]

staged = stage_evidence(items)
staged = staged[staged["stage"].isin(list(ORDER) + ["deprecation"])].sort_values("item_date")
def forward_only(g: pd.DataFrame) -> pd.DataFrame:
    """Keep the first item at each stage, but only when it moves the feature forward (or deprecates it).
    A Beta add-on announced after GA stays linked to the feature but isn't a step back in its history."""
    keep, reached = [], 0
    for idx, r in g.iterrows():
        if r["stage"] == "deprecation":
            if not any(g.loc[k, "stage"] == "deprecation" for k in keep):
                keep.append(idx)
        elif ORDER[r["stage"]] > reached:
            keep.append(idx)
            reached = ORDER[r["stage"]]
    return g.loc[keep]

history = (staged.groupby("feature_id", group_keys=False).apply(forward_only)
                 [["feature_id", "stage", "item_date", "item_id", "item_type", "title", "url", "is_baseline"]]
                 .rename(columns={"item_date": "first_seen_at", "item_id": "first_item_id",
                                  "item_type": "first_item_type", "title": "first_item_title", "url": "first_item_url"}))

def current_stage(g: pd.DataFrame):
    pv = g[(g["item_type"] == "preview") & g["stage"].isin(ORDER)]
    s = stage_evidence(g)
    s = s[s["stage"].isin(list(ORDER) + ["deprecation"])].sort_values("item_date")
    if not s.empty and s.iloc[-1]["stage"] == "deprecation":
        return "deprecation"
    if not pv.empty:
        return pv.iloc[-1]["stage"]
    adv = s[s["stage"].isin(ORDER)]
    return max(adv["stage"], key=ORDER.get) if not adv.empty else "unstated"

def union(series):
    return sorted({t for ts in series for t in (ts if ts is not None else [])})

feat = []
for fid, g in items.groupby("feature_id"):
    g = g.sort_values("item_date")
    named = g[g["item_type"] == "preview"]
    feat.append({
        "feature_id": fid,
        "feature_name": (named["feature_name"].iloc[-1] if not named.empty else g["feature_name"].mode().iloc[0]),
        "product_area": g["product_area"].dropna().mode().iloc[0] if g["product_area"].notna().any() else None,
        "current_stage": current_stage(g),
        "first_seen_at": g["item_date"].min(),
        "last_seen_at": g["item_date"].max(),
        "item_count": int(len(g)),
        "item_types": sorted(g["item_type"].unique()),
        "clouds": sorted(c for c in g["cloud"].dropna().unique()),
        "tags": union(g["tags"]),
        "concern_tags": union(g["concern_tags"]),
        "latest_reason": g["reason"].dropna().iloc[-1] if g["reason"].notna().any() else None,
        "latest_title": g["title"].iloc[-1],
        "latest_url": g["url"].iloc[-1],
        "preview_setting_names": sorted(i.split(":", 2)[2] for i in g.loc[g["item_type"] == "preview", "item_id"]),
    })
features = pd.DataFrame(feat)
print(f"{len(features)} features from {len(items)} items; {int((features['item_count'] > 1).sum())} have more than one item")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Save
# MAGIC Rebuilt in full each run (small tables). Feature ids are stable, so downstream references survive.

# COMMAND ----------

FEATURES_SCHEMA = """feature_id string, feature_name string, product_area string, current_stage string,
  first_seen_at timestamp, last_seen_at timestamp, item_count int, item_types array<string>, clouds array<string>,
  tags array<string>, concern_tags array<string>, latest_reason string, latest_title string, latest_url string,
  preview_setting_names array<string>"""

(spark.createDataFrame(features, FEATURES_SCHEMA).write.mode("overwrite").option("overwriteSchema", "true")
      .saveAsTable(tbl("features")))
(spark.createDataFrame(history).write.mode("overwrite").option("overwriteSchema", "true")
      .saveAsTable(tbl("feature_stage_history")))
(spark.createDataFrame(items[["item_id", "feature_id", "name_key"]]).write.mode("overwrite")
      .option("overwriteSchema", "true").saveAsTable(tbl("feature_item_map")))

# Retired outputs of earlier versions (nothing reads them).
spark.sql(f"DROP VIEW IF EXISTS {tbl('feature_items')}")
spark.sql(f"DROP TABLE IF EXISTS {tbl('feature_names')}")

log_run("link_features", None, "OK", len(features), f"items={len(items)} candidate_pairs={len(pairs)} same={len(same)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Summary
# MAGIC Features by current stage, and the features with the longest stage histories.

# COMMAND ----------

display(spark.sql(f"SELECT current_stage, count(*) features FROM {tbl('features')} GROUP BY 1 ORDER BY 2 DESC"))
display(spark.sql(f"""
  WITH h AS (
    SELECT feature_id, count(*) AS stages,
           array_join(transform(array_sort(collect_list(named_struct('d', first_seen_at, 's', stage))),
                                x -> concat(x.s, ' (', date_format(x.d, 'yyyy-MM-dd'), ')')), ' → ') AS history
    FROM {tbl('feature_stage_history')} GROUP BY feature_id
  )
  SELECT f.feature_name, f.current_stage, f.item_count, h.history
  FROM {tbl('features')} f JOIN h USING (feature_id)
  WHERE h.stages >= 2 ORDER BY h.stages DESC, f.item_count DESC LIMIT 30
"""))
