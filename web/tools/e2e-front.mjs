// End-to-end check of the public front page (/) against the local mock backend:
// - it shows at / with "Enter app", which opens the app at /app/
// - signed in, / still shows the front page (it never jumps into the app)
// - what belongs to the app goes on to /app/: GitHub's sign-in answer (?code=…), old app links
//   (#/…), and the installed app, which starts at / on phones that added it before the move
// - it is in English unless Chinese was chosen (here or in the app); its button switches both
// - GitHub links open in a new tab
// - a phone has no sideways scrolling
import { createRequire } from 'node:module';
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const BASE = process.env.BASE ?? 'http://localhost:8787/app/';
const ORIGIN = new URL(BASE).origin;
const FRONT = `${ORIGIN}/`;
const SHOTS = process.env.SHOTS ?? '/tmp/e2e';
const browser = await chromium.launch();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0;
const check = (c, m) => { if (!c) { failures++; log('FAIL', m); } else log('ok  ', m); };

async function context(opts = {}) {
  const ctx = await browser.newContext(opts.phone ? { ...devices['iPhone 13'], locale: opts.locale ?? 'en-US' } : { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: opts.scheme ?? 'light', locale: opts.locale ?? 'en-US' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { failures++; log('PAGEERROR', e.message); });
  return { ctx, page };
}
const heading = (page) => page.getByRole('heading', { level: 1 });

try {
  // ---- the page, and the way in
  const { ctx, page } = await context();
  await page.goto(FRONT);
  check((await heading(page).innerText()).includes('Private chat'), 'the front page shows at /');
  const enter = page.getByRole('link', { name: 'Enter app' });
  check((await enter.count()) === 1, 'one "Enter app", in the top bar');
  await page.screenshot({ path: `${SHOTS}/front-desktop-light.png` });
  await page.screenshot({ path: `${SHOTS}/front-desktop-light-full.png`, fullPage: true });
  await enter.first().click();
  await page.waitForURL(`${ORIGIN}/app/`);
  await page.getByLabel('Test account').waitFor();
  check(true, '"Enter app" opens the app at /app/');

  // ---- signed in: / is still the front page
  await page.getByLabel('Test account').fill('alice');
  await page.getByRole('button', { name: /Sign in/ }).click();
  await page.getByRole('button', { name: 'Create identity' }).waitFor();
  await page.goto(FRONT);
  await heading(page).waitFor();
  check(new URL(page.url()).pathname === '/', 'signed in, / still shows the front page');
  await page.getByRole('link', { name: 'Enter app' }).first().click();
  await page.getByRole('button', { name: 'Create identity' }).waitFor();
  check(true, 'and "Enter app" goes back into the signed-in app');

  // ---- what belongs to the app goes on to /app/
  await page.goto(`${FRONT}#/settings`);
  await page.waitForURL(`${ORIGIN}/app/#/settings`);
  check(true, 'an old app link (/#/…) opens in the app');
  await ctx.close();

  const fresh = await context();
  await fresh.page.goto(`${FRONT}?code=abc&state=xyz`);
  await fresh.page.waitForURL((u) => u.pathname === '/app/');
  await fresh.page.getByText('Sign-in was interrupted').waitFor();
  check(true, "GitHub's sign-in answer at / is handed to the app (which finishes or refuses it)");
  check(!new URL(fresh.page.url()).search, 'and the code is taken off the address');
  await fresh.ctx.close();

  const installed = await context();
  await installed.page.emulateMedia({ media: 'screen' });
  await installed.ctx.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (q) => (q.includes('display-mode: standalone') ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q));
  });
  await installed.page.goto(FRONT);
  await installed.page.waitForURL(`${ORIGIN}/app/`);
  check(true, 'the installed app starting at / opens the app');
  await installed.ctx.close();

  // ---- language: English by default, Chinese only when chosen
  const zh = await context({ locale: 'zh-CN', scheme: 'dark' });
  await zh.page.goto(FRONT);
  check((await heading(zh.page).innerText()).includes('Private chat'), 'a Chinese browser still gets English by default');
  const ext = await zh.page.locator('a[href^="https://github.com"]').evaluateAll((as) => as.every((a) => a.target === '_blank' && a.rel.includes('noopener')));
  check(ext, 'GitHub links open in a new tab');
  await zh.page.getByRole('button', { name: '中文' }).click();
  check((await heading(zh.page).innerText()).includes('私密聊天'), 'the language button switches to Chinese');
  check((await zh.page.getByRole('link', { name: '进入应用' }).count()) === 1, 'and "Enter app" in Chinese');
  await zh.page.reload();
  check((await heading(zh.page).innerText()).includes('私密聊天'), 'and the choice is kept');
  await zh.page.screenshot({ path: `${SHOTS}/front-desktop-zh-dark.png` });
  await zh.page.getByRole('button', { name: 'English' }).click();
  check((await heading(zh.page).innerText()).includes('Private chat'), 'the language button switches back to English');
  await zh.page.goto(BASE);
  await zh.page.getByLabel('Test account').waitFor();
  check((await zh.page.getByRole('button', { name: /Sign in/ }).innerText()).includes('Sign in'), 'and the app follows it');
  await zh.ctx.close();

  // ---- phone
  const ph = await context({ phone: true });
  await ph.page.goto(FRONT);
  await heading(ph.page).waitFor();
  const wide = await ph.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(wide <= 0, 'no sideways scrolling on a phone');
  await ph.page.screenshot({ path: `${SHOTS}/front-phone.png` });
  await ph.page.screenshot({ path: `${SHOTS}/front-phone-full.png`, fullPage: true });
  await ph.ctx.close();
} catch (e) {
  failures++;
  log('ERROR', e.message);
}
await browser.close();
log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
