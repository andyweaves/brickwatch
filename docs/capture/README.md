# README images

Scripts that record the screenshots and GIFs in `docs/images/`, so they can be refreshed whenever the UI changes.

- `capture.ts`: drives a local Brickwatch with Playwright (using your installed Chrome) and turns the frames into GIFs
  with ImageMagick. Scenes: `tags`, `hero`, `timeline`, `activity`, `digests`, `ask`.
- `slack-mock.ts`: renders a real digest (built with the app's own `digest.ts`) as a Slack-style image.

**Privacy.** Everything the app loads passes through `mask()` in `capture.ts`: people, workspace names and workspace IDs
become stable fake ones, and private previews, undocumented previews and unsourced feed items are left out. Check
new images before committing them anyway.

## Run

Needs Node 22+, Google Chrome and ImageMagick (`brew install imagemagick`).

1. Start the app locally as the demo user, with digests switched off (from `app/`):

   ```bash
   BRICKWATCH_DEV_EMAIL=demo@example.com BRICKWATCH_DIGEST_SCHEDULER=off npm run dev
   ```

2. Record (from this folder):

   ```bash
   npm install
   npm run capture              # all scenes, or e.g. npm run capture -- tags hero
   ```

   The `digests` scene adds a destination with a placeholder URL and removes it again at the end.

3. Slack mock-up: set `PGHOST`, `PGUSER` and `PGPASSWORD` for your Lakebase endpoint
   (`databricks postgres get-endpoint` / `generate-database-credential`), then `npm run slack-mock`.
