// End-to-end check of message search against the local mock backend: the chat list's search box
// (chats by name and people, then messages grouped by chat with the matches marked), opening a
// chat at a result, "Search in this chat" from the "…" menu with its result list and arrows,
// Chinese text, and the phone layout. (That search asks nothing of GitHub is checked in
// web/tests/search.test.ts, where background syncing can be told apart.)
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
  const carol = await person('carol');
  await dm(bob, alice);
  await dm(carol, alice);

  await send(bob, 'Dinner on Friday at the noodle place?');
  for (let i = 0; i < 30; i++) await send(bob, `filler message ${i}`);
  await send(bob, '我们明天在北京见面吧');
  await send(bob, 'Or dinner on Saturday');
  await alice.page.locator('.chat-item', { hasText: 'bob' }).locator('.preview', { hasText: 'Saturday' }).waitFor({ timeout: 45000 });
  await send(carol, 'The dinner was great, thanks!');
  await alice.page.locator('.chat-item', { hasText: 'carol' }).locator('.preview', { hasText: 'dinner was great' }).waitFor({ timeout: 45000 });

  const q = alice.page.getByRole('searchbox', { name: 'Search chats' });
  await q.fill('DINNER');
  const hits = alice.page.locator('.search-hit');
  await hits.first().waitFor({ timeout: 5000 });
  const groups = await alice.page.locator('.search-chat-name').allInnerTexts();
  check(groups.join('|') === 'carol|bob', `messages are grouped by chat, newest first (${groups.join('|')})`);
  check((await alice.page.locator('.search-group', { hasText: 'bob' }).locator('.search-hit').count()) === 2, 'both of bob\'s matches are listed');
  check((await alice.page.locator('.search-hit mark.hl').first().innerText()).toLowerCase() === 'dinner', 'the match is marked');
  await alice.page.screenshot({ path: `${SHOTS}/search-list.png` });

  // Opening a result shows that message in the chat, not the newest one.
  await alice.page.locator('.search-group', { hasText: 'bob' }).locator('.search-hit', { hasText: 'Friday' }).click();
  const friday = msg(alice, 'noodle place');
  await friday.waitFor();
  await alice.page.locator('.msg.flash-hl', { hasText: 'noodle place' }).waitFor({ timeout: 3000 });
  await alice.page.screenshot({ path: `${SHOTS}/search-landed.png` });
  await alice.page.waitForTimeout(2500);
  check(await alice.page.locator('.msg.flash-hl', { hasText: 'noodle place' }).count() === 1, 'the found message stays marked for a few seconds');
  await alice.page.waitForTimeout(300);
  check(await inView(alice, friday), 'opening a result scrolls the chat to it');
  check(!(await inView(alice, msg(alice, 'Or dinner on Saturday'))), '…away from the newest message');

  // Chats by name and by the people in them.
  await q.fill('car');
  await alice.page.locator('.list-heading', { hasText: 'Chats' }).waitFor();
  check((await alice.page.locator('.chat-item mark.hl').innerText()) === 'car', 'chat names are matched and marked');
  await q.fill('北京');
  await alice.page.locator('.search-hit', { hasText: '北京' }).waitFor({ timeout: 5000 });
  check((await alice.page.locator('.search-hit mark.hl').innerText()) === '北京', 'Chinese text is found');
  await q.fill('zzzz nothing');
  await alice.page.locator('.search-empty').waitFor();
  check(true, 'no results says so');
  await q.press('Escape');
  check((await q.inputValue()) === '' && (await alice.page.locator('.chat-item').count()) === 2, 'Esc clears the search and shows every chat');

  // In one chat: from the "…" menu.
  await alice.page.locator('.convo-head').getByRole('button', { name: 'Chat options' }).click();
  await alice.page.getByRole('menuitem', { name: 'Search in this chat' }).click();
  const cq = alice.page.getByRole('combobox', { name: 'Search in this chat' });
  await cq.waitFor();
  check(await cq.evaluate((el) => el === document.activeElement), 'Search in this chat opens a focused search bar');
  await cq.fill('filler');
  await alice.page.locator('.chat-hits .search-hit').first().waitFor({ timeout: 5000 });
  check((await alice.page.locator('.chat-hits .search-hit').count()) === 30, 'the chat\'s matches are listed');
  check((await alice.page.locator('.chat-search-count').innerText()) === '30 results', 'with a count');
  await alice.page.screenshot({ path: `${SHOTS}/search-chat-list.png` });
  await cq.press('ArrowDown');
  await cq.press('ArrowDown');
  await cq.press('Enter');
  await alice.page.locator('.chat-hits').waitFor({ state: 'detached' });
  await alice.page.waitForTimeout(600);
  check((await alice.page.locator('.chat-search-count').innerText()) === '2 of 30', 'Enter shows the picked match: 2 of 30');
  check(await inView(alice, msg(alice, 'filler message 28')), 'the picked match is in view');
  await alice.page.getByRole('button', { name: 'Older match' }).click();
  await alice.page.waitForTimeout(600);
  check((await alice.page.locator('.chat-search-count').innerText()) === '3 of 30' && (await inView(alice, msg(alice, 'filler message 27'))), 'the arrow steps to the next older match');
  check(await alice.page.locator('.msg.flash-hl', { hasText: 'filler message 27' }).waitFor({ timeout: 2000 }).then(() => true, () => false), 'the match stepped to is marked once the scroll stops');
  await alice.page.screenshot({ path: `${SHOTS}/search-chat-step.png` });
  await alice.page.getByRole('button', { name: 'Close search' }).click();
  check(!(await alice.page.locator('.chat-search').count()), 'the search bar closes');

  // Phone: results fill the list, a result opens the chat.
  const bobPhone = bob;
  await bobPhone.page.setViewportSize({ width: 390, height: 760 });
  await bobPhone.page.goto(`${BASE}#/`);
  const bq = bobPhone.page.getByRole('searchbox', { name: 'Search chats' });
  await bq.fill('saturday');
  await bobPhone.page.locator('.search-hit').first().waitFor({ timeout: 10000 });
  await bobPhone.page.screenshot({ path: `${SHOTS}/search-phone.png` });
  await bobPhone.page.locator('.search-hit').first().click();
  await msg(bobPhone, 'Or dinner on Saturday').waitFor();
  check(true, 'phone: a result opens the chat');
} catch (e) {
  failures++;
  log('FAIL (exception)', e.message);
}
await browser.close();
log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
