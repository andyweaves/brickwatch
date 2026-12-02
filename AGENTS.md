# Brickwatch: Declarative Automation Bundles project

Tracks Databricks features through Beta → Public Preview → GA from public docs (release-note RSS feeds and What's coming pages for AWS, Azure and GCP), databricks.com/blog announcements, and workspace previews (Settings v2 + the undocumented Previews page API), then tags features and notifies subscribers.

## Layout
- `databricks.yml`: bundle and variables (catalog, schema, clouds, backfill_days, llm_endpoint, embedding_endpoint, warehouse_id)
- `resources/brickwatch.job.yml`: daily job (05:00 UTC; unpaused in dev too)
- `src/_common.py`: shared params, sources and helpers (`%run` by every notebook)
- `src/00_setup.py`: defines all raw/stateful tables (never dropped). Derived tables (`features`, `feature_stage_history`, `feature_item_map`) are rebuilt in full by `06_link_features.py`
- `src/01..04_*.py`: ingest notebooks (release notes, What's coming, previews, blog)
- `src/05_enrich.py`: `items` view + LLM tagging against `config/taxonomy.yml` → `items_enriched`; also extracts the expected timing of What's coming entries → `expected_timing`
- `src/06_link_features.py`: groups items into features (same name → embedding/docs-link candidates → LLM-verified, cached in `feature_link_judgments`) and builds the stage history
- `src/07_preview_audit.py`: from `system.access.audit`, across all workspaces: preview on/off changes (workspace previews, plus account-console settings as `scope = 'account'`) → `preview_toggle_events`; ToS acceptances and legal opt-ins (partner-powered AI, serverless terms) → `terms_events`; workspace names → `workspace_names`. Actor emails are shown in the app and Genie by design
- `src/08_usage_interest.py`: DBUs per product area from `system.billing.usage` (mapping: `usage_mapping` in taxonomy.yml) → `usage_by_area`, for this workspace and the whole account (`scope`); `usage_scope` picks which drives Genie and digests
- `src/10_account_settings.py` (optional): account Settings v2 metadata (display name, description, stage, docs link) + LLM review tags → `account_settings_metadata`, joined onto account activity by `09_publish_views`. Needs an account service principal's OAuth secret in the `brickwatch` secret scope (`resources/brickwatch.secrets.yml`); logs `SKIPPED` without it
- `src/09_publish_views.py`: the `app_*` / `genie_*` views. **The app and Genie read only these**; change them deliberately
- `src/11_publish_lakebase.py`: copies the app's page data (feed, stage history, items, tags, preview activity/state, terms, ingest status) from the UC views into Lakebase schema `${var.lakebase_data_schema}` (atomic swap each run) and grants the app SP read access. UC stays the system of record; Genie still reads UC (so Ask still needs the SQL warehouse)
- `genie/build_space.py`: generates `resources/brickwatch.genie.yml` (Genie agent). Edit the script, not the YAML
- `app/`: AppKit app (analytics + lakebase + genie) with tabs **What's new** (feed filtered by the user's followed tags), **Previews & activity**, **Ask Genie** and **Digests**. Each user has one Lakebase `subscriptions` row ("My tags", clouds) via `/api/me`; the My tags sheet opens from `?tags=edit` (What's new, Ask Genie). Digests: each user can have up to 10 destinations in Lakebase `digest_destinations` (Slack Block Kit or generic webhook; own schedule, time zone, lookback; My tags or custom tags), managed on `/digests` (`#<id>` deep-links one) via `/api/me/destinations*`, sent by the app itself (`app/server/routes/digest.ts`, checked every 5 min, sends claimed atomically, recorded in `digest_deliveries`). Every destination route is scoped to the caller's email. Page data comes from Lakebase through `/api/data/*` (`app/server/routes/data.ts`, no analytics plugin); profile and Ask routes are in `app/server/routes/brickwatch.ts`. Chat goes through `/api/ask` (service principal, adds `asked by:` server-side). Styling: DM Sans, oat/navy/lava palette in `client/src/index.css`
- `resources/brickwatch.app.yml`, `resources/brickwatch.lakebase_catalog.yml`: app + Lakebase-as-UC-catalog (`${var.app_catalog}`)
- `config/taxonomy.yml`: stages, change types, tags (product / topic / review; `concern: true` = review tags, `label` = display name), product areas (each with its product tag). Labels reach the app, Genie and digests via the `app_tags` table written by `09_publish_views`

## Deploy
- `databricks bundle deploy --profile <profile>` then `databricks bundle run brickwatch_app --profile <profile>` (deploy alone doesn't rebuild app source)
- App SP grants are applied by `09_publish_views` (`app_service_principal` param from the bundle)
- `brickwatch_app` catalog exposes `subscriptions.channel_url` (webhook secrets): keep access limited to its owner

## Conventions
- Bump `PROMPT_VERSION` in `05_enrich.py` when the prompt or taxonomy changes; older results are re-classified.
- Notebooks are `.py` source files, split into sections, each with a `%md` cell before it.
- The catalog/schema are always parameters; never hard-code them.
- The settings-preview API is undocumented. Anything depending on it must degrade gracefully.

## Prerequisites
Databricks CLI (>= v0.288.0): `brew tap databricks/tap && brew install databricks`

## For AI agents
Read the `databricks-core` skill for CLI basics, auth and deployment; `databricks-jobs` for jobs; `databricks-apps` for the app.
If skills are not available: `databricks aitools install`
