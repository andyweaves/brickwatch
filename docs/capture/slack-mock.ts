// README image of a Slack digest: builds a real digest with the app's own code (digest.ts) from the Lakebase copy
// of Brickwatch's data (public docs content only), renders its Block Kit as a Slack-style message, and
// screenshots it to docs/images/slack-digest.png. Nothing is sent anywhere.
//
// Needs PGHOST / PGUSER / PGPASSWORD for the Lakebase endpoint (see README.md here).
import pg from 'pg';
import { chromium } from 'playwright-core';
import { digestItems, linksFor, renderDigest, type Dest } from '../../app/server/routes/digest.ts';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = new URL('../images/slack-digest.png', import.meta.url).pathname;

const client = new pg.Client({ database: process.env.PGDATABASE ?? 'databricks_postgres', ssl: { rejectUnauthorized: false } });
await client.connect();
const appkit = { lakebase: { query: (text: string, params?: unknown[]) => client.query(text, params) } };

const dest: Dest = {
  id: '00000000-0000-0000-0000-000000000000', user_email: 'demo@example.com', name: '#data-platform alerts',
  tags: ['unity-catalog', 'genie', 'agents', 'genai-llm', 'network-security', 'external-connectivity', 'breaking-change'],
  clouds: ['aws'], include_usage: false, use_my_tags: false, channel_type: 'slack', channel_url: '', digest_lookback: '7', last_digest_at: null,
  include_upcoming: true, upcoming_days: 90, include_buttons: true, activity: [],
};
const tagLabels = (await client.query('SELECT label FROM brickwatch_data.tags WHERE tag = ANY($1) ORDER BY sort_order', [dest.tags])).rows.map((r) => String(r.label));
const items = await digestItems(appkit, dest, new Date(Date.now() - 7 * 86_400_000));
await client.end();
const recent = items.filter((i) => i.section === 'recent').slice(0, 6);
const upcoming = items.filter((i) => i.section === 'upcoming').slice(0, 4);
const { blocks } = renderDigest([...recent, ...upcoming], dest, 'last 7 days', tagLabels, linksFor('https://brickwatch.example.com', dest), false);

// --- Block Kit → HTML (just the parts digests use) ---
const esc = (s: string) => s.replace(/&(?!amp;|lt;|gt;)/g, '&amp;').replace(/"/g, '&quot;');
const mrkdwn = (s: string) => esc(s)
  .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '<a href="$1">$2</a>')
  .replace(/\*([^*\n]+)\*/g, '<b>$1</b>')
  .replace(/(^|\s)_([^_\n]+)_/g, '$1<i>$2</i>')
  .replace(/\n/g, '<br>');
type B = { type: string; text?: { text: string }; elements?: { text: string | { text: string }; style?: string }[] };
const html = (blocks as B[]).map((b) => {
  switch (b.type) {
    case 'header': return `<div class="h">${esc(b.text!.text)}</div>`;
    case 'divider': return '<hr>';
    case 'context': return `<div class="ctx">${b.elements!.map((e) => mrkdwn(String(e.text))).join(' ')}</div>`;
    case 'actions': return `<div class="act">${b.elements!.map((e) => `<span class="btn ${e.style ?? ''}">${esc((e.text as { text: string }).text)}</span>`).join('')}</div>`;
    default: return `<div class="sec">${mrkdwn(b.text!.text)}</div>`;
  }
}).join('');

const page = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; background: #fff; font: 15px/1.47 -apple-system, "Segoe UI", Lato, sans-serif; color: #1d1c1d; }
  .msg { display: flex; gap: 10px; padding: 18px 22px; width: 820px; }
  .av { width: 36px; height: 36px; border-radius: 6px; background: #ff3621; color: #fff; display: grid; place-items: center; font-size: 20px; flex: none; }
  .who b { font-weight: 900; } .who span { color: #616061; font-size: 12px; margin-left: 6px; } .app { background: #e8e8e8; color: #616061; font-size: 10px; padding: 1px 3px; border-radius: 2px; font-weight: 700; margin-left: 4px; }
  .h { font-size: 18px; font-weight: 900; margin: 6px 0 2px; } .ctx { color: #616061; font-size: 13px; margin: 4px 0; }
  .sec { margin: 6px 0; } a { color: #1264a3; text-decoration: none; } hr { border: 0; border-top: 1px solid #ddd; margin: 10px 0; }
  .act { display: flex; gap: 8px; margin: 8px 0; } .btn { border: 1px solid #bbb; border-radius: 4px; padding: 3px 12px; font-weight: 700; font-size: 13px; }
  .btn.primary { background: #007a5a; border-color: #007a5a; color: #fff; }
</style><div class="msg"><div class="av">🧱</div><div><div class="who"><b>Brickwatch</b><span class="app">APP</span><span>9:00 AM</span></div>${html}</div></div>`;

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const p = await browser.newPage({ viewport: { width: 880, height: 400 }, deviceScaleFactor: 2 });
await p.setContent(page);
await p.locator('.msg').screenshot({ path: OUT });
await browser.close();
console.log(`wrote ${OUT} (${recent.length} recent, ${upcoming.length} upcoming)`);
