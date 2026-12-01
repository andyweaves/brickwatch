# Brickwatch app

The Databricks App (AppKit: Express server + React client) for Brickwatch. See the [top-level README](../README.md)
for what it does and how to deploy it with the bundle.

- `server/routes/data.ts`: page data from Lakebase (`/api/data/*`)
- `server/routes/brickwatch.ts`: user profile ("My tags", clouds, digest channel) and Ask (`/api/me*`, `/api/ask`)
- `server/routes/digest.ts`: scheduled and on-demand digests to Slack or a webhook
- `client/src/`: the React UI (What's new, Previews & activity, Ask)

## Local development

1. Deploy the bundle and start the app once (`databricks bundle run brickwatch_app`), so the app's service principal
   creates and owns its Lakebase schema.
2. `cp .env.example .env` and fill in your workspace profile, warehouse, Genie space and Lakebase endpoint.
3. `npm install && npm run dev`

Checks: `npm run typecheck`, `npm run lint`, `npm run build`.
