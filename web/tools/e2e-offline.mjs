// End-to-end check of offline opening (public/sw.js) against the local mock backend, which serves
// its own copy of the build (MOCK_ROOT, see e2e-run.mjs) so this check can put "new builds" on it:
// - the app opens with no connection, showing the chats and messages stored in the browser
// - a new build: the next start runs the stored (old) build at once, says "New version", and
//   Reload switches to the new one
// - a stored copy that is too old isn't trusted: the start waits for the server's build,
//   and still opens from the copy when offline
import { createRequire } from 'node:module';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = process.env.BASE ?? 'http://localhost:8787/';
const SHOTS = process.env.SHOTS ?? '/tmp/e2e';
const ROOT = process.env.MOCK_ROOT;
if (!ROOT) throw new Error('run through e2e-run.mjs (needs MOCK_ROOT)');
const browser = await chromium.launch();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0;
const check = (c, m) => { if (!c) { failures++; log('FAIL', m); } else log('ok  ', m); };

async function person(login) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(() => { window.__autoConfirm = true; try { localStorage.setItem('cog.sw', '1'); } catch {} });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(login, 'PAGEERROR', e.message));
  await page.goto(BASE);
  await page.getByLabel('Test account').fill(login);
  await page.getByRole('button', { name: /Sign in/ }).click();
  await page.getByRole('button', { name: 'Create identity' }).click();
  const code = await page.locator('.code-box').innerText({ timeout: 30000 });
  await page.getByLabel(/Type the last block/).fill(code.split('-').pop());
  await page.getByRole('button', { name: 'Continue to chats' }).click();
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  return { ctx, page, login };
}

/** The app bundle this page runs. */
const running = (page) => page.evaluate(() => [...document.scripts].map((s) => s.getAttribute('src') ?? '').find((s) => /\/assets\/index-/.test(s)));
/** Puts a "new build" on the server: the same code under a new bundle name. */
let builds = 0;
function newBuild() {
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  const cur = /\/assets\/(index-[\w-]+)\.js/.exec(html)[1];
  const next = `index-Next${++builds}x`;
  copyFileSync(join(ROOT, 'assets', `${cur}.js`), join(ROOT, 'assets', `${next}.js`));
  writeFileSync(join(ROOT, 'index.html'), html.replace(`/assets/${cur}.js`, `/assets/${next}.js`));
  return `/assets/${next}.js`;
}
/** Waits until the stored copy holds this bundle. */
const copyHas = (page, bundle) => page.waitForFunction(async (b) => {
  const c = await caches.open('cog-app-v1');
  const r = await c.match('/');
  return !!r && (await r.text()).includes(b);
}, bundle, { timeout: 15000 });

try {
  const alice = await person('alice');
  const bob = await person('bob');
  await alice.page.getByRole('button', { name: 'New chat' }).first().click();
  await alice.page.getByLabel('GitHub username').fill('bob');
  await alice.page.getByRole('button', { name: 'Start chat' }).click();
  const inv = bob.page.locator('div.row', { hasText: 'alice invited you' }).filter({ has: bob.page.getByRole('button', { name: 'Accept' }) }).first();
  await inv.waitFor({ timeout: 45000 });
  await inv.getByRole('button', { name: 'Accept' }).click();
  await bob.page.locator('.chat-item', { hasText: 'alice' }).click();
  await bob.page.locator('#composer').fill('Stored for offline');
  await bob.page.locator('#composer').press('Enter');
  const pg = alice.page;
  await pg.locator('.chat-item', { hasText: 'bob' }).click();
  await pg.locator('.bubble', { hasText: 'Stored for offline' }).waitFor({ timeout: 45000 });

  // ---- the worker is in place and keeps a copy
  await pg.evaluate(() => navigator.serviceWorker.ready);
  const first = await running(pg);
  await copyHas(pg, first);
  check(true, 'the app keeps a copy of itself after the first visit');

  // ---- offline start
  await pg.goto(BASE); // controlled from here on
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  check(await pg.evaluate(() => !!navigator.serviceWorker.controller), 'later starts go through the stored copy');
  await alice.ctx.setOffline(true);
  await pg.reload();
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor({ timeout: 15000 });
  await pg.locator('.chat-item', { hasText: 'bob' }).click();
  await pg.locator('.bubble', { hasText: 'Stored for offline' }).waitFor({ timeout: 15000 });
  check(true, 'offline: the app opens and shows the stored chat and messages');
  await pg.screenshot({ path: `${SHOTS}/offline-open.png` });
  await alice.ctx.setOffline(false);

  // ---- a new build reaches people: stored build first, then "New version", Reload switches
  await pg.goto(BASE);
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  const next = newBuild();
  await pg.reload();
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  check((await running(pg)) === first, 'with a new build on the server, a start runs the stored build at once');
  await copyHas(pg, next);
  check(true, 'the new build is stored in the background');
  await pg.getByRole('button', { name: 'Reload' }).click({ timeout: 15000 });
  await pg.waitForFunction((b) => [...document.scripts].some((s) => s.getAttribute('src') === b), next, { timeout: 15000 });
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  check(true, '"New version" shows, and Reload runs the new build');
  check((await pg.getByRole('button', { name: 'Reload' }).count()) === 0, 'and the notice is gone');

  // ---- a copy that is too old: not trusted while the server answers; still used offline
  const age = () => pg.evaluate(async () => {
    const c = await caches.open('cog-app-v1');
    const r = await c.match('/');
    const h = new Headers(r.headers);
    h.set('x-cog-stored', String(Date.now() - 4 * 24 * 3600 * 1000));
    await c.put('/', new Response(await r.text(), { headers: h }));
  });
  await age();
  const latest = newBuild();
  await pg.reload();
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  check((await running(pg)) === latest, 'a copy older than 3 days: the start loads the server\'s build');
  await copyHas(pg, latest);
  await age();
  await alice.ctx.setOffline(true);
  await pg.reload();
  await pg.getByRole('heading', { name: 'Chats', exact: true }).waitFor({ timeout: 15000 });
  check(true, 'and with no connection, an old copy still opens');
  await alice.ctx.setOffline(false);

  // ---- requests the worker leaves alone: the Worker API and GitHub still reach the server
  const passed = await pg.evaluate(async () => (await fetch('/no-such-api', { method: 'POST' })).status);
  check(passed === 404, 'other requests go to the server untouched');
} catch (e) {
  failures++;
  log('FAIL', e.stack ?? e);
}
await browser.close();
log(failures ? `${failures} failure(s)` : 'all passed');
process.exit(failures ? 1 : 0);
