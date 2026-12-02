# Brickwatch

Track Databricks features as they move through **Beta → Public Preview → GA**, see what's coming, and know
which previews have been switched on in your workspaces (and by whom), all in a Databricks App that you
deploy into your own workspace.

> **Not an official Databricks product.** Brickwatch is a community project, provided as is, with no support
> or warranty. It reads public Databricks docs and your own account's system tables. Review the code and the
> permissions below before deploying.

## What it does

- **What's new:** one feed of stage moves (e.g. *Feature X: Public Preview → GA*) and upcoming changes from
  the What's coming pages, with the expected timing where stated. Filter by the tags you follow
  (products such as Genie or Unity Catalog, topics such as Generative AI, and review tags such as
  *External connectivity*, *Stores prompts or content* or *Partner-powered AI*) and by cloud. Cards or a
  timeline view, plus each feature's full stage history and sources.
- **Previews & activity:** from the audit log, across every workspace in the account: who switched which
  workspace preview or account setting on or off, and when; what's currently on where; and Terms of Service
  acceptances and legal opt-ins (e.g. partner-powered AI features).
- **Ask:** a Genie agent over the same data, e.g. *"Which previews have been enabled in my workspaces
  recently and by whom?"* or *"Has anyone accepted any change to ToS recently?"*.
- **Digests (optional):** each user can send their tags' recent changes and what's coming up to one or more
  Slack channels or webhooks, hourly, daily or weekly in their own time zone. Each destination follows the
  user's tags or has its own (e.g. a team channel for security review tags).
- **Usage hints:** product tags show each product's share of DBUs (this workspace or the whole account), from
  `system.billing.usage`.

## How it works

```
docs.databricks.com / learn.microsoft.com   release-note RSS feeds + What's coming pages (AWS, Azure, GCP)
databricks.com/blog                         announcements
Workspace Settings v2 (+ Previews page API) this workspace's previews
system.access.audit / system.billing.usage  preview toggles, ToS acceptances, usage
                │
                ▼
  Lakeflow Job "brickwatch-refresh" (daily, serverless notebooks in src/)
    ingest → LLM tagging (ai_query, config/taxonomy.yml) → link entries into features
    → stage history → app_* views in Unity Catalog → copy page data to Lakebase
                │
                ▼
  Databricks App (app/, AppKit + React)
    pages read Lakebase · Ask uses the Genie agent (SQL warehouse) · per-user tags and digests in Lakebase
```

| Path | What |
|---|---|
| `databricks.yml` | Bundle, variables and targets |
| `resources/` | Job, app, Genie agent and Lakebase-as-UC-catalog resources |
| `src/` | Job notebooks (Python source, one per step) |
| `config/taxonomy.yml` | Stages, change types, tags and product areas used for classification |
| `genie/build_space.py` | Generates `resources/brickwatch.genie.yml` (edit the script, not the YAML) |
| `app/` | The AppKit app (Express server + React client) |

## Prerequisites

- A Unity Catalog-enabled workspace with **serverless** jobs and a SQL warehouse (the default is the
  *Serverless Starter Warehouse*; set `warehouse_id` to use another).
- **Databricks Apps**, **Genie** and **Lakebase** (Postgres autoscaling) enabled.
- Foundation Model APIs: a pay-per-token chat endpoint (default `databricks-claude-sonnet-5-5`) and
  `databricks-gte-large-en` for embeddings. Change `llm_endpoint` / `embedding_endpoint` if needed.
- Databricks CLI v0.288.0 or later, authenticated to the workspace (`databricks auth login`).
- Outbound internet access from serverless compute to `docs.databricks.com`, `learn.microsoft.com` and
  `www.databricks.com` (if you use serverless egress controls, allow these).

### Permissions for the identity that runs the job

- `USE CATALOG` + `CREATE SCHEMA` on the target catalog (or an existing schema you own).
- `SELECT` on `system.access.audit`, `system.access.workspaces_latest` and `system.billing.usage` for the
  Previews & activity page and usage hints. Without these, those steps log `SKIPPED` and the rest still works.
- Workspace admin, to read every preview's state through the Settings API.
- Access to the Lakebase project: the job creates the `brickwatch_data` Postgres schema and grants the app's
  service principal read access to it.

The job grants the app's service principal `USE CATALOG` on the catalog and `USE SCHEMA, SELECT` on the
Brickwatch schema. The app creates and owns its own Postgres schema (`brickwatch`) for user profiles.

## Deploy

1. **Create a Lakebase project** called `brickwatch` (or pass your own branch, database and endpoint paths
   through the `lakebase_*` variables):

   ```bash
   databricks postgres create-project brickwatch --json '{"spec": {"display_name": "Brickwatch"}}' --profile <profile>
   ```

2. **Pick a catalog.** The default is `main`. To use another, pass `--var catalog=<name>` or put
   `{"catalog": "<name>"}` in `.databricks/bundle/<target>/variable-overrides.json`.

3. **Deploy and run the job:**

   ```bash
   databricks bundle deploy --profile <profile>
   databricks bundle run brickwatch_refresh --profile <profile>   # first run backfills a year: allow up to an hour or two
   ```

   On a brand-new workspace, the first `deploy` can fail on the Genie agent, because the views it points at
   don't exist yet. If it does, run the job (above), then deploy again.

4. **Start the app** (a deploy alone doesn't rebuild the app's source):

   ```bash
   databricks bundle deploy --profile <profile>
   databricks bundle run brickwatch_app --profile <profile>
   ```

5. Grant users `CAN_USE` on the app. The job then refreshes daily at 05:00 UTC.

`dev` (the default target) deploys under your user, in development mode with the schedule left running;
`prod` deploys to `/Workspace/Shared`.

### Main variables

| Variable | Default | |
|---|---|---|
| `catalog` / `schema` | `main` / `brickwatch` | Where the tables and views go |
| `clouds` | `aws,azure,gcp` | Which clouds' release notes to track |
| `backfill_days` | `365` | History loaded on each run |
| `usage_scope` | `workspace` | Whether usage hints for Genie come from this workspace or the whole account |
| `llm_endpoint` / `embedding_endpoint` | see `databricks.yml` | Model endpoints used for tagging and linking |
| `warehouse_id` | Serverless Starter Warehouse | Used by the Genie agent |

## Privacy and data handling

- **Actor emails are visible.** The Previews & activity page and the Genie agent show who changed previews,
  account settings and terms, across all workspaces in the account, to **everyone who can use the app**.
  Restrict the app's `CAN_USE` permission accordingly.
- **The app runs as its service principal**, not as the signed-in user, so every user sees the same data.
- **Digest webhook URLs are secrets.** They're stored in the app's Lakebase schema (`digest_destinations`) and
  never shown in full in the UI. Users only ever see their own destinations. The Lakebase database is also registered in Unity Catalog as `brickwatch_app`
  (to let Genie see users' tags). Keep that catalog's access limited to its owner.
- Feature text is sent to the Foundation Model endpoint you configure for tagging. Nothing is sent outside
  your Databricks account except digests, to the Slack or webhook URLs that users enter.

## Caveats

- **The Previews page API is undocumented.** `src/03_ingest_previews.py` uses the public Settings v2 API and,
  optionally, `/api/2.0/settings-preview/list/workspace/<id>` (what the workspace Previews page calls), which
  adds whether a preview was switched on by a user. It can change or disappear at any time. If it fails,
  the job carries on with Settings v2 only.
- Tags, feature linking and expected dates are produced by an LLM and can be wrong. Check the linked source
  before acting on anything.
- Blog posts and the What's coming pages don't always name a cloud, so the cloud filter can't apply to them.

## Development

- App: see `app/README.md`. `cd app && npm install && npm run dev` runs it locally against your workspace
  (copy `app/.env.example` to `app/.env`). Deploy the app once before running it locally, so its service
  principal creates and owns the app's Lakebase schema.
- Change the classification by editing `config/taxonomy.yml` and bumping `PROMPT_VERSION` in
  `src/05_enrich.py`, so stored items are re-tagged.
- `app/vendor/` contains a copy of the `marked` npm package (MIT), as a workaround for an npm proxy that
  couldn't serve it during Databricks Apps builds. You can switch back to the registry version in
  `app/package.json`.

## Licence

[Apache 2.0](LICENSE). DM Sans and DM Mono fonts are under the SIL Open Font License (see
`app/client/public/fonts/`).
