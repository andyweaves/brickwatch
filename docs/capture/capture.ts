// Scripted README visuals: drives a locally running Brickwatch (see README.md here) with Playwright and Chrome, and
// writes a hero screenshot plus one GIF per task to docs/images/.
//
// Privacy: everything the app loads from /api/* passes through mask() first. People, workspace names and
// workspace IDs are swapped for stable fake ones, and private-preview rows are dropped, so no real account data
// reaches the images. Feature data (public docs) is left as is.
//
// Usage (from docs/capture): npm install && npm run capture [-- scene ...]   scenes: tags hero timeline activity digests ask
import { chromium, type Locator, type Page } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';

const BASE = process.env.BRICKWATCH_URL ?? 'http://localhost:8000';
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = new URL('../images/', import.meta.url).pathname;
const FRAMES = new URL('./frames/', import.meta.url).pathname;
const VIEW = { width: 1200, height: 760 };

// ------------------------------------------------------------------------------------------------
// Masking
// ------------------------------------------------------------------------------------------------
const PEOPLE = ['Alex Morgan', 'Sam Patel', 'Jordan Lee', 'Priya Shah', 'Chris Okafor', 'Maria Garcia', 'Li Wei', 'Tom Becker',
  'Nina Kowalski', 'Omar Haddad', 'Grace Kim', 'Diego Santos', 'Hannah Weber', 'Ravi Iyer', 'Emma Clarke', 'Yuki Tanaka'];
const WORKSPACES = ['analytics-prod', 'ml-platform', 'data-eng-dev', 'finance-bi', 'marketing-sandbox', 'genai-lab', 'risk-models',
  'ops-shared', 'customer-360', 'supply-chain', 'research-dev', 'platform-staging'];

const people = new Map<string, string>();
const workspaces = new Map<string, string>();
const wsIds = new Map<string, string>();
const pick = <T,>(map: Map<string, T>, key: string, make: (n: number) => T) => {
  if (!map.has(key)) map.set(key, make(map.size));
  return map.get(key)!;
};
const fakeName = (real: string) => pick(people, real.toLowerCase(), (n) => PEOPLE[n % PEOPLE.length] + (n >= PEOPLE.length ? ` ${Math.floor(n / PEOPLE.length) + 1}` : ''));
const fakeEmail = (real: string) => `${fakeName(real).toLowerCase().replace(/ /g, '.')}@example.com`;
const fakeWs = (real: string) => (real === 'Account' ? real : pick(workspaces, real, (n) => WORKSPACES[n % WORKSPACES.length] + (n >= WORKSPACES.length ? `-${n}` : '')));
const fakeWsId = (real: string) => pick(wsIds, real, (n) => String(1_000_000_000_000_000 + (n + 1) * 104_729_000_003));
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function maskValue(key: string, v: unknown): unknown {
  if (typeof v !== 'string' || !v) return v;
  if (key === 'actor' || key === 'by') return UUID.test(v) ? (UUID.lastIndex = 0, 'etl-service-principal') : fakeEmail(v);
  if (key === 'actor_name') return fakeName(v);
  if (key === 'workspace_name' || key === 'workspace') return fakeWs(v);
  if (key === 'workspace_id' && /^\d{6,}$/.test(v)) return fakeWsId(v);
  return v.replace(EMAIL, (e) => (e.endsWith('@example.com') ? e : fakeEmail(e)));
}

/** Rows to leave out of the images: private previews, and workspace previews without public docs. */
function hidden(x: unknown, url: string): boolean {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  if (r.stage_label === 'Private Preview') return true;
  if (/activity\/(changes|state)/.test(url) && 'preview_name' in r && !r.docs_link) return true;
  return /\/api\/data\/(feed|timeline)/.test(url) && 'kind' in r && !r.url; // feed items with no public source
}

function mask(v: unknown, key = '', url = ''): unknown {
  if (Array.isArray(v)) return v.filter((x) => !hidden(x, url)).map((x) => mask(x, key, url));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x, k, url)]));
  if (typeof v === 'number' && key === 'workspace_id') return Number(fakeWsId(String(v)));
  return maskValue(key, v);
}

/** Free text (Genie answers): emails, known workspace names and IDs. */
function maskText(s: string): string {
  let out = s.replace(EMAIL, (e) => (e.endsWith('@example.com') ? e : fakeEmail(e)));
  for (const [real, fake] of [...workspaces].sort((a, b) => b[0].length - a[0].length)) out = out.split(real).join(fake);
  for (const [real, fake] of wsIds) out = out.split(real).join(fake);
  return out;
}

async function installMasking(page: Page) {
  await page.route('**/api/**', async (route) => {
    const resp = await route.fetch({ timeout: 180_000 });
    const type = resp.headers()['content-type'] ?? '';
    const body = await resp.text();
    if (type.includes('application/json')) {
      try {
        return await route.fulfill({ response: resp, body: JSON.stringify(mask(JSON.parse(body), '', route.request().url())) });
      } catch { /* not JSON after all */ }
    }
    return route.fulfill({ response: resp, body: type.includes('event-stream') ? maskText(body) : body });
  });
}

// ------------------------------------------------------------------------------------------------
// Frames, cursor and GIFs
// ------------------------------------------------------------------------------------------------
const CURSOR_JS = `
  addEventListener('DOMContentLoaded', () => {
    const c = document.createElement('div');
    c.id = '__cursor';
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2l16 9-7 2-3 7z" fill="#1b3139" stroke="white" stroke-width="1.5"/></svg>';
    Object.assign(c.style, { position: 'fixed', left: '0', top: '0', zIndex: 2147483647, pointerEvents: 'none', transition: 'none', transform: 'translate(600px, 380px)' });
    document.body.appendChild(c);
  });`;

class Recorder {
  private frames: { file: string; delay: number }[] = [];
  private pos = { x: 600, y: 380 };
  constructor(private page: Page, private name: string) {
    rmSync(`${FRAMES}${name}`, { recursive: true, force: true });
    mkdirSync(`${FRAMES}${name}`, { recursive: true });
  }
  /** Capture a frame shown for `seconds`. */
  async shot(seconds = 0.08) {
    const file = `${FRAMES}${this.name}/${String(this.frames.length).padStart(4, '0')}.png`;
    await this.page.screenshot({ path: file });
    this.frames.push({ file, delay: Math.round(seconds * 100) });
  }
  hold(seconds: number) { return this.shot(seconds); }
  private async moveTo(x: number, y: number, steps = 6) {
    const from = { ...this.pos };
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      await this.setCursor(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
      await this.shot(0.04);
    }
  }
  private async setCursor(x: number, y: number) {
    this.pos = { x, y };
    await this.page.evaluate(([cx, cy]) => {
      const c = document.getElementById('__cursor');
      if (c) c.style.transform = `translate(${cx}px, ${cy}px)`;
    }, [x, y]);
  }
  /** Move the visible cursor to an element, click it, and capture the result. */
  async click(target: Locator, after = 0.6) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error(`not visible: ${target.toString()}`);
    await this.moveTo(box.x + Math.min(box.width / 2, 40), box.y + box.height / 2);
    await target.click();
    await this.page.waitForTimeout(350);
    await this.shot(after);
  }
  async type(target: Locator, text: string) {
    await this.click(target, 0.1);
    for (const chunk of text.match(/.{1,7}/g) ?? []) {
      await target.pressSequentially(chunk);
      await this.shot(0.06);
    }
  }
  /** Assemble the frames into an optimised GIF. */
  save(width = 1000) {
    const args = this.frames.flatMap((f) => ['-delay', String(f.delay), f.file]);
    const out = `${OUT}${this.name}.gif`;
    execFileSync('magick', [...args, '-loop', '0', '-resize', `${width}x`, '-dither', 'None', '-colors', '128', '-layers', 'Optimize', out]);
    console.log(`wrote ${out} (${this.frames.length} frames)`);
  }
}

const settle = (page: Page) => page.waitForLoadState('networkidle').then(() => page.waitForTimeout(500));

// ------------------------------------------------------------------------------------------------
// Scenes
// ------------------------------------------------------------------------------------------------
const SCENES: Record<string, (page: Page) => Promise<void>> = {
  // Follow some tags and watch What's new filter to them.
  async tags(page) {
    await page.request.put(`${BASE}/api/me/tags`, { data: { tags: [], clouds: [], include_usage: false } });
    await page.goto(`${BASE}/`);
    await settle(page);
    const r = new Recorder(page, 'tags');
    await r.hold(1.2);
    await r.click(page.getByRole('button', { name: 'Pick tags' }).first(), 0.8);
    const sheet = page.getByRole('dialog');
    for (const label of ['Genie', 'Unity Catalog', 'Agents', 'Generative AI']) await r.click(sheet.getByRole('button', { name: label, exact: false }).filter({ hasText: new RegExp(`^${label}`) }).first(), 0.35);
    await r.click(sheet.getByRole('button', { name: /^AWS$/ }), 0.6);
    await r.hold(0.8);
    await page.keyboard.press('Escape');
    await settle(page);
    await r.hold(1.5);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(400);
    await r.hold(2);
    r.save();
  },

  // Static hero image (2x) of What's new with the demo user's tags.
  async hero(page) {
    await page.goto(`${BASE}/`);
    await settle(page);
    await page.evaluate(() => document.getElementById('__cursor')?.remove());
    await page.screenshot({ path: `${OUT}hero.png` });
    console.log(`wrote ${OUT}hero.png`);
  },

  // Timeline view, then a feature's stage history.
  async timeline(page) {
    await page.goto(`${BASE}/`);
    await settle(page);
    const r = new Recorder(page, 'timeline');
    await r.hold(0.8);
    await r.click(page.getByRole('radio', { name: 'Timeline' }), 0.2);
    await settle(page);
    await r.hold(2.2);
    await r.click(page.locator('li button').filter({ has: page.locator('.truncate') }).nth(1), 0.3);
    await settle(page);
    await r.hold(2.5);
    await page.mouse.wheel(0, 300);
    await r.hold(1.5);
    r.save();
  },

  // Previews & activity: period, recent changes, what's on where.
  async activity(page) {
    await page.goto(`${BASE}/activity`);
    await settle(page);
    const r = new Recorder(page, 'activity');
    await r.hold(1.8);
    await r.click(page.getByRole('radio', { name: '90 days' }), 0.2);
    await settle(page);
    await r.hold(1.6);
    await page.mouse.wheel(0, 350);
    await page.waitForTimeout(300);
    await r.hold(1.4);
    await page.mouse.wheel(0, -350);
    await r.click(page.getByRole('tab', { name: 'What’s on where' }), 0.2);
    await settle(page);
    await r.hold(2.5);
    await r.click(page.getByRole('tab', { name: 'Terms & consents' }), 0.2);
    await settle(page);
    await r.hold(2);
    r.save();
  },

  // Add a digest destination with its own schedule and tags. (Uses a placeholder URL; removed afterwards.)
  async digests(page) {
    await removeDemoDestinations(page);
    await page.goto(`${BASE}/digests`);
    await settle(page);
    const r = new Recorder(page, 'digests');
    await r.hold(1.2);
    const name = page.getByRole('textbox', { name: 'Destination name' });
    await name.fill('');
    await r.type(name, '#data-platform alerts');
    await r.type(page.getByLabel('Slack incoming-webhook URL'), 'https://hooks.slack.com/services/T000/B000/demo');
    await r.click(page.getByRole('combobox', { name: 'Schedule' }), 0.4);
    await r.click(page.getByRole('option', { name: 'Daily' }), 0.4);
    await r.click(page.getByRole('radio', { name: 'Custom tags' }), 0.6);
    const picker = page.locator('fieldset');
    await r.click(picker.getByRole('button', { name: /^Agents$/ }), 0.3);
    for (const label of ['Network security', 'External connectivity', 'Breaking change']) await r.click(picker.getByRole('button', { name: new RegExp(`^${label}`) }), 0.35);
    await r.hold(0.8);
    // What to include: a shorter Coming up window, plus workspace preview activity.
    await r.click(page.getByRole('combobox', { name: 'Coming up window' }), 0.4);
    await r.click(page.getByRole('option', { name: '30 days' }), 0.4);
    await r.click(page.getByRole('checkbox', { name: /Workspace previews/ }), 0.8);
    await r.hold(1);
    await r.click(page.getByRole('button', { name: 'Add destination' }), 0.2);
    await settle(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(800);
    await r.hold(1.5);
    await page.evaluate(() => window.scrollTo(0, 420));
    await page.waitForTimeout(500);
    await r.hold(2.5);
    r.save();
    await removeDemoDestinations(page);
  },

  // Ask Genie a sample question (the wait is shortened in the GIF).
  async ask(page) {
    // Prime the masking maps with real workspace names / IDs before Genie mentions any.
    for (const scope of ['workspace', 'account']) await page.request.get(`${BASE}/api/data/activity/state?scope=${scope}`).then(async (x) => mask(await x.json()));
    await page.goto(`${BASE}/ask`);
    await settle(page);
    const r = new Recorder(page, 'ask');
    await r.hold(1.5);
    await r.click(page.getByRole('button', { name: 'What are the latest previews I might be interested in?' }), 0.8);
    await r.hold(0.8);
    await page.getByText('AI-generated by Genie').waitFor({ timeout: 180_000 });
    await page.waitForTimeout(600);
    await r.hold(2.5);
    const sql = page.getByText(/^Generated SQL/).first();
    if (await sql.isVisible()) await r.click(sql, 2.5);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(300);
    await r.hold(2.5);
    r.save();
  },
};

async function removeDemoDestinations(page: Page) {
  const list = (await (await page.request.get(`${BASE}/api/me/destinations`)).json()) as { id: string }[];
  for (const d of list) await page.request.delete(`${BASE}/api/me/destinations/${d.id}`);
}

// ------------------------------------------------------------------------------------------------
const who = (await (await fetch(`${BASE}/api/whoami`)).json()) as { email: string };
if (who.email !== 'demo@example.com') {
  throw new Error(`Brickwatch at ${BASE} is signed in as ${who.email}. Start it with BRICKWATCH_DEV_EMAIL=demo@example.com (see README.md).`);
}
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const scenes = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENES);
try {
  for (const s of scenes) {
    // The hero is a sharp 2x still; GIFs are 1x to keep them small.
    const ctx = await browser.newContext({
      viewport: s === 'hero' ? { width: 1280, height: 820 } : VIEW, deviceScaleFactor: s === 'hero' ? 2 : 1,
      colorScheme: 'light', locale: 'en-GB', timezoneId: 'Europe/London',
    });
    const page = await ctx.newPage();
    await page.addInitScript(CURSOR_JS);
    await installMasking(page);
    console.log(`scene: ${s}`);
    await SCENES[s](page);
    await ctx.close();
  }
} finally {
  await browser.close();
}
