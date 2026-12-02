# Brickwatch

Track Databricks features as they move through **Beta → Public Preview → GA**, see what's coming, and know
which previews have been switched on in your workspaces (and by whom), all in a Databricks App that you
deploy into your own workspace.

> **Not an official Databricks product.** Brickwatch is a community project, provided as is, with no support
> or warranty. It reads public Databricks docs and your own account's system tables. Review the code and the
> permissions below before deploying.

<p align="center"><img src="docs/images/hero.png" alt="Brickwatch What's new feed, filtered to the user's tags" width="900"></p>

## What it does

| | |
|---|---|
| ✨ **What's new** | One feed of stage moves (e.g. *Feature X: Public Preview → GA*) and upcoming changes from the What's coming pages, with the expected timing where stated. Filter by the tags you follow and by cloud; cards or a timeline, plus each feature's full stage history and sources. |
| 🏷️ **Tags** | Products (Genie, Unity Catalog…), topics (Generative AI, network security…) and **review tags** that flag things worth a look before enabling: *External connectivity*, *Stores prompts & responses*, *Partner-powered AI*, *Breaking change*… Product tags show each product's share of your DBUs. |
| 🔎 **Previews & activity** | From the audit log, across every workspace in the account: who switched which preview or account setting on or off and when, what's on where, and Terms of Service acceptances and legal opt-ins. |
| 🔔 **Digests** | Recent changes and what's coming up for your tags, sent to one or more Slack channels or webhooks, hourly, daily or weekly in your time zone. Each destination follows your tags or has its own. |
| 💬 **Ask Genie** | A Genie agent over the same data: *"Which previews have been enabled in my workspaces recently and by whom?"*, *"Has anyone accepted any change to ToS recently?"* |

## Tour

<sub>Recorded with [`docs/capture`](docs/capture) against a demo user. People, workspace names and IDs are fake.</sub>

### Follow the tags you care about

Pick products, topics, review tags and clouds; What's new filters to them straight away. Open the tag sheet from any page with `?tags=edit`.

<img src="docs/images/tags.gif" alt="Picking tags in the My tags sheet, then the feed filtering to them" width="900">

### See a feature's journey

The timeline shows every stage each feature reached (solid) and expected moves from What's coming (dashed). Click a feature for its stage history and every source Brickwatch linked to it.

<img src="docs/images/timeline.gif" alt="Switching to the timeline view and opening a feature's stage history" width="900">

### Who switched what on, where

Recent preview changes across all workspaces, what's currently on where, and terms and consents, over 30 days, 90 days or 6 months.

<img src="docs/images/activity.gif" alt="Previews & activity: changing the period, recent changes, what's on where, terms and consents" width="900">

### Get a digest in Slack

Add as many destinations as you like on the **Digests** tab, each with its own schedule and (optionally) its own tags. Changes are saved when you click Save.

<img src="docs/images/digests.gif" alt="Adding a Slack digest destination with a daily schedule and custom tags" width="900">

<details>
<summary><b>What a digest looks like</b></summary>
<br>
<img src="docs/images/slack-digest.png" alt="A Brickwatch digest in Slack: recent stage moves and upcoming changes with emojis, match reasons and buttons" width="640">

Each item says why it's there (🏷️ your tags, 📈 heavily used here, 🔍 review tags). The buttons open Brickwatch, your tags, or this destination's schedule.
</details>

### Ask Genie

Ask in plain English. Genie knows your tags, so questions about "me" are personalised, and every answer shows the SQL it ran.

<img src="docs/images/ask.gif" alt="Asking Genie which latest previews might interest me, with the answer and generated SQL" width="900">

## How it works

```mermaid
flowchart LR
  subgraph sources [Sources]
    docs["Release notes & What's coming<br/>(AWS, Azure, GCP)"]
    blog[databricks.com/blog]
    prev["Workspace previews<br/>(Settings v2)"]
    sys["System tables<br/>audit · billing · workspaces"]
  end
  subgraph job ["Lakeflow job · daily"]
    ingest[Ingest] --> tag["LLM tagging<br/>(ai_query + taxonomy.yml)"] --> link["Link into features<br/>+ stage history"]
  end
  uc[("Unity Catalog<br/>app_* views")]
  lb[("Lakebase<br/>page data · tags · digests")]
  app["Databricks App<br/>(AppKit + React)"]
  genie[Genie agent]
  slack["Slack / webhooks"]
  docs & blog & prev & sys --> ingest
  link --> uc --> lb
  lb --> app
  uc --> genie --> app
  app -- digests --> slack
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
- Optional: an **account-admin service principal** (credentials in a secret scope) for friendly names of
  account-level settings. See [Optional: names for account-level settings](#optional-names-for-account-level-settings).

The job grants the app's service principal `USE CATALOG` on the catalog and `USE SCHEMA, SELECT` on the
Brickwatch schema. The app creates and owns its own Postgres schema (`brickwatch`) for user profiles.

### Optional: names for account-level settings

The audit log only records an account setting's internal key (e.g. `enable_typesafe_ai_models`). With an
**account service principal**, the job's `account_settings` step reads the public account Settings v2 API
(`/api/2.1/accounts/<id>/settings-metadata`) for each setting's display name, description, preview stage and
docs link, and tags it (e.g. *Third-party model*). Account activity then reads "TypeSafe AI Models (Beta)" in
the app, Genie and digests. Without it, the step logs `SKIPPED` and raw keys are shown.

Jobs run with a workspace token, which account APIs don't accept, hence the separate identity. Service
principals can't be created by a bundle, so this is a one-off, done by an account admin:

1. **Create an account service principal and an OAuth secret for it** (the secret is shown once):

   ```bash
   databricks account service-principals create --json '{"displayName": "brickwatch-account-reader", "active": true}' --profile <account-profile>
   databricks account service-principal-secrets create <service-principal-id> --profile <account-profile>
   ```

2. **Make it an account admin.** In the account console: **User management → Service principals →
   brickwatch-account-reader → Roles → Account admin**.

   > ⚠️ **Required.** The settings-metadata API is only available to account admins ("This API is disabled for
   > users without account admin status"); without the role the step logs `SKIPPED`. Brickwatch only *reads*
   > metadata with it, but the role allows much more, so treat the secret like an admin credential: keep it only
   > in the secret scope, and don't grant anyone else access to that scope.

3. **Store the credentials in the bundle's secret scope** (created by `bundle deploy`, default name `brickwatch`):

   ```bash
   databricks secrets put-secret brickwatch account_client_id --string-value <application-id> --profile <workspace-profile>
   databricks secrets put-secret brickwatch account_client_secret --profile <workspace-profile>   # paste the secret when prompted
   ```

4. Run the job. The `account_settings` task should log `OK` with the number of settings read.

To remove it later, delete the service principal in the account console (and the two secrets).

Set `account_host` for Azure (`https://accounts.azuredatabricks.net`) or GCP (`https://accounts.gcp.databricks.com`).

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
- **Account settings have few docs links.** The public account Settings v2 API includes a docs link for only a
  handful of settings. The account Previews page shows more, but its API only accepts browser sessions, so the
  job can't read them.
- Tags, feature linking and expected dates are produced by an LLM and can be wrong. Check the linked source
  before acting on anything.
- Blog posts and the What's coming pages don't always name a cloud, so the cloud filter can't apply to them.

## Development

- README images: `docs/capture` records them from a local run with fake people and workspaces (see its README).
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
