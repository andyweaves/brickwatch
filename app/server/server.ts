import { createApp, genie, lakebase, server } from '@databricks/appkit';
import { setupBrickwatchRoutes } from './routes/brickwatch';

createApp({
  plugins: [
    // Page data comes from Lakebase (server/routes/data.ts), so there's no analytics plugin: only Genie uses the
    // SQL warehouse.
    // Brickwatch's chat goes through /api/ask (service principal + server-side "asked by"),
    // using the plugin's exported sendMessage rather than its per-user routes.
    genie(),
    lakebase(),
    server(),
  ],
  async onPluginsReady(appkit) {
    await setupBrickwatchRoutes(appkit);
  },
}).catch(console.error);
