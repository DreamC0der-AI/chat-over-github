// End-to-end check of muting a chat against the local mock backend: the mute times in the "…" menu,
// the muted marks, the grey count in the chat list with no count on the tab, and Unmute.
// (Who gets alerted, @mentions, sync and the lock screen are in web/tests/mute.test.ts.)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = process.env.BASE ?? 'http://localhost:8787/app/';
const SHOTS = process.env.SHOTS ?? '/tmp/e2e';
const browser = await chromium.launch();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0;
const check = (c, m) => { if (!c) { failures++; log('FAIL', m); } else log('ok  ', m); };

async function person(login) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => { window.__autoConfirm = true; });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(login, 'PAGEERROR', e.message));
  await page.goto(BASE);
  await page.getByLabel('Test account').fill(login);
  await page.getByRole('button', { name: /Sign in/ }).click();
  await page.getByRole('button', { name: 'Create identity' }).click();
  const code = await page.locator('.code-box').innerText({ timeout: 30000 });
  await page.getByLabel(/Type the last block/).fill(code.split('-').pop());
  await page.getByRole('button', { name: 'Continue to chats' }).click();
  await page.getByRole('button', { name: 'New chat' }).first().waitFor();
  return { ctx, page, login };
}
const msg = (p, text) => p.page.locator('.msg', { hasText: text }).last();
async function send(p, text) {
  await p.page.locator('#composer').fill(text);
  await p.page.locator('#composer').press('Enter');
}
async function dm(a, b) {
  await a.page.getByRole('button', { name: 'New chat' }).first().click();
  await a.page.getByLabel('GitHub username').fill(b.login);
  await a.page.getByRole('button', { name: 'Start chat' }).click();
  const row = b.page.locator('div.row', { hasText: `${a.login} invited you` }).filter({ has: b.page.getByRole('button', { name: 'Accept' }) }).first();
  await row.waitFor({ timeout: 45000 });
  await row.getByRole('button', { name: 'Accept' }).click();
  await b.page.locator('.chat-item', { hasText: a.login }).click({ timeout: 45000 });
  await b.page.locator('#composer:not([disabled])').waitFor({ timeout: 45000 });
}
const inView = async (p, l) => {
  const b = await l.boundingBox();
  const list = await p.page.locator('.messages').boundingBox();
  return !!b && !!list && b.y >= list.y - 1 && b.y + b.height <= list.y + list.height + 1;
};

try {
  const alice = await person('alice');
  const bob = await person('bob');
  await dm(bob, alice);
  await send(bob, 'hello');
  await msg(alice, 'hello').waitFor({ timeout: 45000 });

  // Mute from the chat's "…" menu: the times are right in the menu.
  await alice.page.locator('.convo-head').getByRole('button', { name: 'Chat options' }).click();
  const times = await alice.page.locator('.menu-mute-times button').allInnerTexts();
  check(times.join('|') === '1 hour|8 hours|1 week|Always', `the menu lists the mute times (${times.join('|')})`);
  check(!(await alice.page.getByRole('menuitemcheckbox').count()), 'a DM has no @mention choice');
  await alice.page.locator('.menu-mute-times button', { hasText: '8 hours' }).hover();
  await alice.page.screenshot({ path: `${SHOTS}/mute-menu.png` });
  await alice.page.getByRole('menuitem', { name: 'Always' }).click();
  await alice.page.locator('.menu').waitFor({ state: 'detached' });
  await alice.page.locator('.convo-head .muted-mark').waitFor();
  check(true, 'the chat header shows it is muted');
  check(await alice.page.locator('.chat-item', { hasText: 'bob' }).locator('.muted-mark').count() === 1, 'so does the chat list');

  // A message to a muted chat: counted in the list (grey), not on the tab.
  await alice.page.goto(`${BASE}#/`);
  await send(bob, 'while muted');
  const counter = alice.page.locator('.chat-item', { hasText: 'bob' }).locator('.counter');
  await counter.waitFor({ timeout: 45000 });
  check(await counter.evaluate((el) => el.classList.contains('quiet')), 'the muted chat\'s count is grey');
  check((await alice.page.title()) === 'Chat over GitHub', `no count on the tab (${await alice.page.title()})`);
  await alice.page.screenshot({ path: `${SHOTS}/mute-list.png` });

  // Unmute: the count is back on the tab.
  await alice.page.locator('.chat-row', { hasText: 'bob' }).getByRole('button', { name: 'Chat options' }).click();
  await alice.page.screenshot({ path: `${SHOTS}/mute-menu-muted.png` });
  await alice.page.getByRole('menuitem', { name: /Unmute/ }).click();
  await alice.page.waitForFunction(() => document.title === '(1) Chat over GitHub', null, { timeout: 5000 });
  check(!(await counter.evaluate((el) => el.classList.contains('quiet'))), 'unmuted: the count is blue again and on the tab');
  check(!(await alice.page.locator('.chat-item', { hasText: 'bob' }).locator('.muted-mark').count()), 'and the muted mark is gone');
} catch (e) {
  failures++;
  log('FAIL (exception)', e.message);
}
await browser.close();
log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
