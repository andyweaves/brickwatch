"""Build the Brickwatch Genie agent definition as a bundle resource.

Writes resources/brickwatch.genie.yml (a `genie_spaces` resource whose serialized_space uses
${var.catalog}/${var.schema}), so customers deploy the agent against their own catalog.

IDs are derived from content keys, so re-running keeps them stable. Arrays are sorted the way the
Genie API requires (by id / identifier / column_name).

Usage:
  python3 genie/build_space.py            # write the resource file
  python3 genie/build_space.py --sql CAT.SCHEMA   # print example + benchmark SQL resolved for testing
"""
import hashlib
import json
import sys
from pathlib import Path

import yaml

NS = "${var.catalog}.${var.schema}"
ROOT = Path(__file__).resolve().parent.parent


def hid(key: str) -> str:
    return hashlib.md5(key.encode()).hexdigest()


def t(name: str) -> str:
    return f"{NS}.{name}"


TAX = yaml.safe_load((ROOT / "config" / "taxonomy.yml").read_text())
CONCERN_TAGS = [k for k, v in TAX["tags"].items() if (v or {}).get("concern")]
# Tags that mean "uses AI" for questions like "which AI features...".
AI_TAG_LIST = ["genai-llm", "agents", "genie", "ai-assistant", "model-serving", "ai-search"]
assert all(x in TAX["tags"] for x in AI_TAG_LIST + CONCERN_TAGS)
AI_TAGS = "array(" + ", ".join(f"'{x}'" for x in AI_TAG_LIST) + ")"
EXAMPLE_TAGS = ", ".join(["genie", "unity-catalog", "agents", "lakeflow-jobs", "genai-llm", "iam"])
PREVIEW_STAGES = "('private_preview', 'beta', 'public_preview')"

# ----------------------------------------------------------------------------------------------
# Data sources and per-column context
# ----------------------------------------------------------------------------------------------
CATEGORICAL = {"enable_format_assistance": True, "enable_entity_matching": True}

SOURCES = {
    "app_features": {
        "feature_id": {"description": ["Stable feature id; joins to the other views."]},
        "feature_name": {"description": ["Feature name, e.g. 'ABAC on Views', 'Genie One API'. Match with ILIKE."],
                         "synonyms": ["feature", "capability", "product feature"]},
        "product_area": {**CATEGORICAL, "description": ["Main product, e.g. Genie, Unity Catalog, Databricks SQL, Lakeflow Jobs. For 'features in/for <product>' prefer the product tag in tags, which also covers secondary products."],
                         "synonyms": ["area", "product", "category"]},
        "current_stage": {"description": ["Stage code: private_preview, beta, public_preview, ga, deprecation, unstated."]},
        "current_stage_label": {**CATEGORICAL, "description": ["Current release stage: Private Preview, Beta, Public Preview, GA, Deprecated, Unstated."],
                                "synonyms": ["stage", "status", "release stage", "maturity"]},
        "last_stage_change_at": {"description": ["When the feature last reached a new stage (NULL if only baseline stages are known)."]},
        "tags": {"description": [f"Tag keys (array): products, topics and review tags, e.g. {EXAMPLE_TAGS}. Keys and labels are in app_tags."]},
        "concern_tags": {"description": [f"Review tags (subset of tags): {', '.join(CONCERN_TAGS)}."],
                         "synonyms": ["risks", "concerns", "flags"]},
        "has_concern": {"description": ["TRUE if the feature has any concern tag."]},
        "latest_url": {"description": ["Link to the most recent source about the feature. Always include when listing features."]},
        "latest_reason": {"description": ["AI-written one-line explanation of the stage and tags."]},
        "is_workspace_preview": {"description": ["TRUE if the feature is a preview listed for this workspace."]},
        "clouds": {"description": ["Clouds where release notes mention it: aws, azure, gcp."]},
    },
    "app_stage_changes": {
        "feature_name": {"description": ["Feature name."]},
        "stage_label": {**CATEGORICAL, "description": ["Stage reached: Private Preview, Beta, Public Preview, GA, Deprecated."],
                        "synonyms": ["stage", "moved to"]},
        "changed_at": {"description": ["When the stage was first seen."], "synonyms": ["date", "when"]},
        "is_baseline": {"description": ["TRUE = stage already in place when tracking started (real date unknown). Exclude for 'recently moved'."]},
        "source_type": {**CATEGORICAL, "description": ["Where the stage was seen: release_note, whats_coming, blog, preview."]},
        "source_url": {"description": ["Link to the source. Always include."]},
        "product_area": {**CATEGORICAL, "description": ["Product area."]},
    },
    "app_items": {
        "item_type": {**CATEGORICAL, "description": ["release_note, whats_coming (upcoming changes), blog (announcement), preview."],
                      "synonyms": ["source", "type"]},
        "cloud": {**CATEGORICAL, "description": ["aws, azure or gcp (NULL for blog posts and previews)."]},
        "title": {"description": ["Item title."]},
        "item_date": {"description": ["Publication date (release notes, blog) or first seen (What's coming, previews)."]},
        "stage_label": {**CATEGORICAL, "description": ["Stage this item states."]},
        "change_type": {**CATEGORICAL, "description": ["new_feature, enhancement, stage_change, default_change, breaking_change, deprecation, pricing, other."],
                        "synonyms": ["kind of change"]},
        "product_area": {**CATEGORICAL, "description": ["Product area."]},
        "url": {"description": ["Link to the item. Always include."]},
        "reason": {"description": ["AI-written explanation of the tags."]},
        "item_id": {"exclude": True},
    },
    "app_workspace_previews": {
        "display_name": {"description": ["Preview name as shown on the workspace Previews page."], "synonyms": ["preview"]},
        "stage_label": {**CATEGORICAL, "description": ["Preview stage."]},
        "is_enabled": {"description": ["TRUE if the preview is currently on in this workspace."], "synonyms": ["on", "enabled"]},
        "enabled_by_default": {"description": ["TRUE if it is on but nobody switched it on (on by default)."],
                               "synonyms": ["on by default", "auto-enabled"]},
        "in_previews_portal": {"description": ["TRUE if listed on the workspace Previews page."]},
        "docs_link": {"description": ["Documentation link."]},
        "workspace_id": {"description": ["Workspace the snapshot was taken in."]},
        "setting_name": {"description": ["Internal setting key; joins to app_preview_activity."]},
    },
    "app_preview_activity": {
        "event_time": {"description": ["When the preview was switched on or off."], "synonyms": ["when", "date"]},
        "preview_name": {**CATEGORICAL, "description": ["Preview or account setting display name."], "synonyms": ["preview", "feature", "setting"]},
        "action": {**CATEGORICAL, "description": ["Switched on, Switched off, or Changed."]},
        "enabled": {"description": ["TRUE = switched on, FALSE = switched off."], "synonyms": ["enabled", "turned on"]},
        "via": {**CATEGORICAL, "description": ["How: UI, CLI, Terraform, SDK, API, other."]},
        "scope": {**CATEGORICAL, "description": ["workspace = a workspace preview; account = an account-level setting or preview changed in the account console."]},
        "workspace_name": {**CATEGORICAL, "description": ["Workspace where it was changed ('Account' for account-level changes). Covers every workspace in the account."],
                           "synonyms": ["workspace", "my workspaces"]},
        "workspace_id": {"description": ["Workspace ID."]},
        "actor": {"description": ["Email of the user or service principal who made the change."], "synonyms": ["who", "by whom", "user", "admin"]},
        "actor_name": {"description": ["Display name of who made the change."]},
        "stage_label": {**CATEGORICAL, "description": ["Preview stage, if known."]},
        "setting_name": {"description": ["Internal setting key, e.g. enable_typesafe_ai_models."]},
        "is_preview": {"description": ["TRUE for previews (workspace previews, and account settings with a preview stage); FALSE for plain account settings."]},
        "description": {"description": ["What an account setting does (account scope only, from the account Settings API)."]},
        "concern_tags": {"description": ["Review tags, e.g. third-party-model, partner-powered-ai, external-connectivity. Labels are in app_tags."]},
    },
    "app_preview_state": {
        "preview_name": {**CATEGORICAL, "description": ["Preview or account setting."]},
        "workspace_name": {**CATEGORICAL, "description": ["Workspace ('Account' for account-level)."], "synonyms": ["workspace"]},
        "enabled": {"description": ["Current state per the latest audit log change: TRUE = on."], "synonyms": ["on", "currently enabled"]},
        "changed_at": {"description": ["When it was last switched."]},
        "changed_by": {"description": ["Who last switched it (email)."], "synonyms": ["who"]},
        "scope": {**CATEGORICAL, "description": ["workspace or account."]},
        "is_preview": {"description": ["TRUE for previews; FALSE for plain account settings."]},
    },
    "app_terms_events": {
        "event_time": {"description": ["When it happened."], "synonyms": ["when", "date"]},
        "kind_label": {**CATEGORICAL, "description": ["Terms of service, Partner-powered AI, or Serverless terms."],
                       "synonyms": ["ToS", "terms", "agreement", "consent", "legal"]},
        "kind": {**CATEGORICAL, "description": ["terms_of_service, partner_powered_ai, serverless_terms."]},
        "action": {**CATEGORICAL, "description": ["accepted, reminder_sent, enabled, disabled, reset to default, changed."]},
        "workspace_name": {**CATEGORICAL, "description": ["Workspace the terms apply to ('Account' = account-wide)."]},
        "actor": {"description": ["Who did it (email)."], "synonyms": ["who", "by whom", "admin"]},
        "detail": {"description": ["Raw audit service/action and value."]},
    },
    "genie_user_interests": {
        "user_email": {"description": ["User the interest belongs to; NULL = applies to everyone."]},
        "source": {**CATEGORICAL, "description": ["subscription (user set it), usage (workspace DBU usage), default (concern and AI tags)."]},
        "kind": {"description": ["tag or product_area."]},
        "value": {"description": ["The tag or product area."]},
        "reason": {"description": ["Why this is an interest, e.g. 'Lakeflow Jobs: 24% of this workspace's DBUs'."]},
    },
    "app_tags": {
        "tag": {"description": ["Tag key as stored in tags / concern_tags / genie_user_interests.value."]},
        "label": {"description": ["Display name for the tag. Use it in answers instead of the key."], "synonyms": ["tag name"]},
        "kind": {**CATEGORICAL, "description": ["product (a Databricks product), topic (cross-cutting theme) or review (may need review before enabling)."]},
        "description": {"description": ["What the tag means."]},
        "sort_order": {"exclude": True},
    },
    "app_recommendations": {
        "user_email": {"description": ["User the recommendation is for; NULL = everyone."]},
        "feature_name": {"description": ["Recommended feature."]},
        "current_stage_label": {**CATEGORICAL, "description": ["Current stage."]},
        "why": {"description": ["Why it is recommended (subscription, usage, or default interest). Always show."]},
        "best_priority": {"description": ["1 = matches a subscription, 2 = workspace usage, 3 = default interests. Sort ascending."]},
        "best_source": {**CATEGORICAL, "description": ["subscription, usage or default."]},
        "relevant_at": {"description": ["When it last changed stage or was last mentioned."]},
        "latest_url": {"description": ["Link. Always include."]},
    },
}

# Table-level descriptions come from the views' UC comments (set in src/09_publish_views.py).
# Kept here for reference only.
DESCRIPTIONS = {
    "app_features": "One row per Databricks feature, with current stage, tags and links.",
    "app_stage_changes": "One row per stage a feature reached, with date and source.",
    "app_items": "Every release note, What's coming entry, blog announcement and preview.",
    "app_workspace_previews": "Previews in this workspace: stage, on/off, on by default.",
    "app_preview_activity": "Preview and account setting on/off changes across all workspaces, with who and how.",
    "app_preview_state": "What's on where: latest on/off per preview and workspace.",
    "app_terms_events": "Terms of service acceptances and legal opt-ins.",
    "genie_user_interests": "What each user (or everyone) is interested in and why.",
    "app_recommendations": "Features matched to each user's interests, with why.",
    "app_tags": "Tag keys with display labels and kind (product, topic, review).",
}


def column_configs(cols: dict) -> list:
    out = []
    for name, cfg in cols.items():
        out.append({"column_name": name, **cfg})
    return sorted(out, key=lambda c: c["column_name"])


# ----------------------------------------------------------------------------------------------
# Joins, snippets, examples, instructions, sample questions, benchmarks
# ----------------------------------------------------------------------------------------------
def join(left: str, right: str, cond: str, rel: str) -> dict:
    return {"id": hid(f"join:{left}:{right}"),
            "left": {"identifier": t(left), "alias": left}, "right": {"identifier": t(right), "alias": right},
            "sql": [cond, f"--rt=FROM_RELATIONSHIP_TYPE_{rel}--"]}


JOINS = [
    join("app_features", "app_stage_changes", "`app_features`.`feature_id` = `app_stage_changes`.`feature_id`", "ONE_TO_MANY"),
    join("app_features", "app_items", "`app_features`.`feature_id` = `app_items`.`feature_id`", "ONE_TO_MANY"),
    join("app_features", "app_workspace_previews", "`app_features`.`feature_id` = `app_workspace_previews`.`feature_id`", "ONE_TO_MANY"),
    join("app_features", "app_recommendations", "`app_features`.`feature_id` = `app_recommendations`.`feature_id`", "ONE_TO_MANY"),
    join("app_workspace_previews", "app_preview_activity", "`app_workspace_previews`.`setting_name` = `app_preview_activity`.`setting_name`", "ONE_TO_MANY"),
]

FILTERS = [
    ("Recent stage moves", "NOT app_stage_changes.is_baseline AND app_stage_changes.changed_at >= current_date() - INTERVAL 30 DAYS",
     ["recently moved", "recent changes", "this month"]),
    ("In preview", f"app_features.current_stage IN {PREVIEW_STAGES}", ["previews", "not GA yet", "pre-GA"]),
    ("AI features", f"arrays_overlap(app_features.tags, {AI_TAGS})", ["AI", "GenAI", "LLM features", "agents"]),
    ("Has concerns", "app_features.has_concern", ["risky", "concerns", "needs review"]),
    ("On by default here", "app_workspace_previews.enabled_by_default", ["auto-enabled", "enabled by default"]),
    ("Upcoming changes", "app_items.item_type = 'whats_coming'", ["coming soon", "upcoming", "what's coming"]),
]
SNIPPETS = {"filters": sorted([{"id": hid(f"filter:{n}"), "display_name": n, "sql": [s], "synonyms": syn}
                               for n, s, syn in FILTERS], key=lambda x: x["id"])}

EXAMPLES = [
    ("What are the latest previews I might be interested in?",
     f"""SELECT app_recommendations.feature_name, app_recommendations.current_stage_label, app_recommendations.why,
       app_recommendations.relevant_at, app_recommendations.latest_url
FROM {t('app_recommendations')} AS app_recommendations
WHERE (app_recommendations.user_email = :user_email OR app_recommendations.user_email IS NULL)
  AND app_recommendations.current_stage IN {PREVIEW_STAGES}
ORDER BY app_recommendations.best_priority, app_recommendations.relevant_at DESC
LIMIT 20""",
     "Personalised questions ('for me', 'interested in', 'relevant'). user_email comes from the 'asked by:' line."),
    ("Which AI features went GA in the last 30 days?",
     f"""SELECT app_stage_changes.feature_name, app_stage_changes.changed_at, app_stage_changes.source_url
FROM {t('app_stage_changes')} AS app_stage_changes
WHERE app_stage_changes.stage = 'ga' AND NOT app_stage_changes.is_baseline
  AND app_stage_changes.changed_at >= current_date() - INTERVAL 30 DAYS
  AND arrays_overlap(app_stage_changes.tags, {AI_TAGS})
ORDER BY app_stage_changes.changed_at DESC""",
     "Stage moves in a time window, filtered by tag."),
    ("What's on by default in this workspace that nobody switched on?",
     f"""SELECT app_workspace_previews.display_name, app_workspace_previews.stage_label, app_workspace_previews.concern_tags,
       app_workspace_previews.docs_link
FROM {t('app_workspace_previews')} AS app_workspace_previews
WHERE app_workspace_previews.enabled_by_default
ORDER BY app_workspace_previews.has_concern DESC, app_workspace_previews.display_name""",
     "Workspace preview state."),
    ("What deprecations or breaking changes are coming up?",
     f"""SELECT app_items.title, app_items.change_type, app_items.cloud, app_items.item_date, app_items.url
FROM {t('app_items')} AS app_items
WHERE app_items.item_type = 'whats_coming' AND app_items.change_type IN ('deprecation', 'breaking_change')
ORDER BY app_items.item_date DESC""",
     "Upcoming changes from What's coming, by change type."),
    ("Which previews were switched on recently, and how?",
     f"""SELECT app_preview_activity.event_time, app_preview_activity.workspace_name, app_preview_activity.preview_name,
       app_preview_activity.actor, app_preview_activity.via
FROM {t('app_preview_activity')} AS app_preview_activity
WHERE app_preview_activity.enabled AND app_preview_activity.event_time >= current_date() - INTERVAL 30 DAYS
ORDER BY app_preview_activity.event_time DESC""",
     "Audit-log preview activity across all workspaces, including who made the change."),
    ("Which previews have been enabled in my workspaces recently and by whom?",
     f"""SELECT app_preview_activity.event_time, app_preview_activity.workspace_name, app_preview_activity.preview_name,
       app_preview_activity.actor, app_preview_activity.via
FROM {t('app_preview_activity')} AS app_preview_activity
WHERE app_preview_activity.enabled AND app_preview_activity.scope = 'workspace'
  AND app_preview_activity.event_time >= current_date() - INTERVAL 30 DAYS
ORDER BY app_preview_activity.event_time DESC""",
     "'My workspaces' means every workspace in the account; include actor (who) and workspace_name."),
    ("Has anyone accepted any change to ToS recently?",
     f"""SELECT app_terms_events.event_time, app_terms_events.kind_label, app_terms_events.action,
       app_terms_events.workspace_name, app_terms_events.actor
FROM {t('app_terms_events')} AS app_terms_events
WHERE app_terms_events.event_time >= current_date() - INTERVAL 90 DAYS
ORDER BY app_terms_events.event_time DESC""",
     "Terms of service and legal opt-ins. If nothing is returned, say no acceptances were logged in the window."),
    ("Show the stage history of ABAC on Views",
     f"""SELECT app_stage_changes.feature_name, app_stage_changes.stage_label, app_stage_changes.changed_at,
       app_stage_changes.is_baseline, app_stage_changes.source_url
FROM {t('app_stage_changes')} AS app_stage_changes
WHERE app_stage_changes.feature_name ILIKE '%abac on view%'
ORDER BY app_stage_changes.feature_name, app_stage_changes.changed_at""",
     "History of a named feature; match names with ILIKE."),
]

INSTRUCTIONS = """## PURPOSE
- Answer questions about Databricks features: new and upcoming releases, stage moves (Beta, Public Preview, GA), deprecations, and previews in this workspace.
- Users are Databricks platform, security and data teams.

## DISAMBIGUATION
- A message may end with a line "asked by: <email>". That is the signed-in user: use it as user_email in genie_user_interests and app_recommendations. Do not repeat the email in answers.
- "Interested in", "relevant to me", "for me", "should I look at": use app_recommendations for that user_email or user_email IS NULL, sorted by best_priority then relevant_at, and show the why column.
- "Recent" with no period means the last 30 days. "Preview" means Private Preview, Beta or Public Preview.
- "Concerns" or "risks" means has_concern; list concern_tags.
- "My workspaces", "our workspaces" or "any workspace" means every workspace in the account (app_preview_activity covers them all). "Enabled"/"turned on" means enabled = TRUE. Always include who (actor) and workspace_name for preview changes.
- "ToS", "terms", "agreements" or "consents" means app_terms_events (terms of service, partner-powered AI opt-in, serverless terms).
- "Is X on in workspace Y" or "where is X enabled": app_preview_state (latest change). Previews on by default without anyone switching them are only known for workspaces in app_workspace_previews.
- A product name ("Genie features", "anything for Lakebase") means the product tag (array_contains(tags, '<key>')); look up keys in app_tags by label. "AI features" means any of: __AI_TAGS__.

## DATA QUALITY NOTES
- current_stage_label 'Unstated' means no source states a stage.
- app_stage_changes rows with is_baseline = TRUE were already in that stage when tracking started; exclude them for "recently moved" questions.
- tags and concern_tags are arrays: use array_contains or arrays_overlap.

## Instructions you must follow when providing summaries
- Include the link (latest_url, source_url, url or docs_link) for every feature or item listed.
- State the time window used.
- Mention once that stages and tags are AI-classified from public Databricks docs and may be wrong.
- Refer to tags by their app_tags.label (e.g. "External connectivity", "On by default"), never the raw key; describe review tags neutrally."""
INSTRUCTIONS = INSTRUCTIONS.replace("__AI_TAGS__", ", ".join(AI_TAG_LIST))

SAMPLE_QUESTIONS = [
    "What are the latest previews I might be interested in?",
    "Which AI features went GA in the last 30 days?",
    "What's on by default in this workspace that nobody switched on?",
    "What deprecations or breaking changes are coming up?",
    "Which previews have been enabled in my workspaces recently and by whom?",
    "Has anyone accepted any change to ToS recently?",
]

BENCHMARKS = [
    ("How many features are currently in Public Preview?",
     f"SELECT count(*) AS features FROM {t('app_features')} WHERE current_stage = 'public_preview'"),
    ("Which features moved to GA in the last 7 days?",
     f"SELECT feature_name, changed_at FROM {t('app_stage_changes')} WHERE stage = 'ga' AND NOT is_baseline AND changed_at >= current_date() - INTERVAL 7 DAYS ORDER BY changed_at DESC"),
    ("List Beta features in Unity Catalog that have concerns",
     f"SELECT feature_name, concern_tags FROM {t('app_features')} WHERE current_stage = 'beta' AND product_area = 'Unity Catalog' AND has_concern ORDER BY feature_name"),
    ("How many previews are on by default in this workspace?",
     f"SELECT count(*) AS previews FROM {t('app_workspace_previews')} WHERE enabled_by_default"),
    ("Which features can send data outside Databricks?",
     f"SELECT feature_name, current_stage_label FROM {t('app_features')} WHERE array_contains(tags, 'external-connectivity') ORDER BY feature_name"),
    ("How many stage moves happened per month this year?",
     f"SELECT date_trunc('month', changed_at) AS month, count(*) AS moves FROM {t('app_stage_changes')} WHERE NOT is_baseline AND year(changed_at) = year(current_date()) GROUP BY 1 ORDER BY 1"),
    ("What upcoming changes are there for Azure?",
     f"SELECT title, change_type, url FROM {t('app_items')} WHERE item_type = 'whats_coming' AND cloud = 'azure' ORDER BY item_date DESC"),
    ("Which previews were switched on most often across the account?",
     f"SELECT preview_name, count(*) AS times_switched_on FROM {t('app_preview_activity')} WHERE enabled GROUP BY preview_name ORDER BY times_switched_on DESC LIMIT 10"),
    ("Which previews have been enabled in my workspaces recently and by whom?",
     f"SELECT event_time, workspace_name, preview_name, actor FROM {t('app_preview_activity')} WHERE enabled AND scope = 'workspace' AND event_time >= current_date() - INTERVAL 30 DAYS ORDER BY event_time DESC"),
    ("Has anyone accepted any change to ToS recently?",
     f"SELECT event_time, workspace_name, actor FROM {t('app_terms_events')} WHERE kind = 'terms_of_service' AND action = 'accepted' AND event_time >= current_date() - INTERVAL 30 DAYS ORDER BY event_time DESC"),
    ("Which workspaces have Genie One enabled right now?",
     f"SELECT workspace_name, changed_at, changed_by FROM {t('app_preview_state')} WHERE enabled AND preview_name ILIKE '%genie one%' ORDER BY workspace_name"),
    ("Which product areas does this workspace use most?",
     f"SELECT value AS product_area, reason FROM {t('genie_user_interests')} WHERE source = 'usage' ORDER BY value"),
    ("Which Genie features are in Public Preview?",
     f"SELECT feature_name, latest_url FROM {t('app_features')} WHERE array_contains(tags, 'genie') AND current_stage = 'public_preview' ORDER BY feature_name"),
    ("How many blog announcements were about Lakebase?",
     f"SELECT count(*) AS posts FROM {t('app_items')} WHERE item_type = 'blog' AND product_area = 'Lakebase'"),
]


def serialized_space() -> dict:
    return {
        "version": 2,
        "config": {"sample_questions": sorted([{"id": hid(f"sq:{q}"), "question": [q]} for q in SAMPLE_QUESTIONS],
                                              key=lambda x: x["id"])},
        "data_sources": {"tables": sorted([{"identifier": t(name), "column_configs": column_configs(cols)}
                                           for name, cols in SOURCES.items()], key=lambda x: x["identifier"])},
        "instructions": {
            "text_instructions": [{"id": hid("text:main"), "content": [INSTRUCTIONS]}],
            "example_question_sqls": sorted([
                {"id": hid(f"ex:{q}"), "question": [q], "sql": [s], "usage_guidance": [g],
                 **({"parameters": [{"name": "user_email", "type_hint": "STRING",
                                     "description": ["Signed-in user's email (from the 'asked by:' line)"],
                                     "default_value": {"values": ["nobody@example.com"]}}]} if ":user_email" in s else {})}
                for q, s, g in EXAMPLES], key=lambda x: x["id"]),
            "join_specs": sorted(JOINS, key=lambda x: x["id"]),
            "sql_snippets": SNIPPETS,
        },
        "benchmarks": {"questions": sorted([{"id": hid(f"bm:{q}"), "question": [q],
                                             "answer": [{"format": "SQL", "content": [s]}]} for q, s in BENCHMARKS],
                                           key=lambda x: x["id"])},
    }


def resource_yaml() -> str:
    # JSON is valid YAML: embed the serialized space as a JSON object so ${var.*} are interpolated by the bundle.
    body = json.dumps(serialized_space(), indent=2)
    indented = "\n".join("        " + line for line in body.splitlines())
    return f"""# Generated by genie/build_space.py: edit that script, not this file.
resources:
  genie_spaces:
    brickwatch:
      title: "Brickwatch: Databricks feature tracker"
      description: >-
        Ask about Databricks features: what's new or coming, which features moved to Beta, Public Preview or GA,
        deprecations and breaking changes, AI and other concern tags, previews in this workspace, and what's
        likely relevant to you based on your subscriptions and workspace usage.
      warehouse_id: ${{var.warehouse_id}}
      parent_path: ${{workspace.root_path}}
      serialized_space:
{indented}
"""


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--sql":
        ns = sys.argv[2]
        for q, s, *_ in EXAMPLES + BENCHMARKS:
            print(json.dumps({"q": q, "sql": s.replace(NS, ns).replace(":user_email", "'nobody@example.com'")}))
    else:
        out = ROOT / "resources" / "brickwatch.genie.yml"
        out.write_text(resource_yaml())
        print(f"wrote {out} ({len(INSTRUCTIONS)} chars of instructions)")
