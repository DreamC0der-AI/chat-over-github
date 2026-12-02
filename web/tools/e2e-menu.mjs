// End-to-end check of the message menus against the local mock backend:
// the hover smiley + quick emoji row (desktop), right-click menu, long press (phone), links and
// @names in messages (new tab, Copy link, contact card), Reply and Edit from the menu, and that
// every button and popup stays beside its bubble and on screen for text, pictures and files.
import { createRequire } from 'node:module';
import { deflateSync, crc32 } from 'node:zlib';
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const BASE = process.env.BASE ?? 'http://localhost:8787/app/';
const SHOTS = process.env.SHOTS ?? '/tmp/e2e';
const browser = await chromium.launch();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0;
const check = (c, m) => { if (!c) { failures++; log('FAIL', m); } else log('ok  ', m); };

async function person(login, phone) {
  const ctx = await browser.newContext(phone ? devices['iPhone 13'] : { viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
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
  // The chat list is up (a phone shows no "Pick a chat" heading).
  await page.getByRole('button', { name: 'New chat' }).first().waitFor();
  return { ctx, page, login };
}
// (Not a reply that only quotes it.)
const msg = (p, text) => p.page.locator('.msg', { hasText: text }).filter({ hasNot: p.page.locator('.quote', { hasText: text }) }).last();
const imgMsg = (p) => p.page.locator('.msg', { has: p.page.locator('img[alt="photo.png"]') }).last();
const fileMsg = (p) => p.page.locator('.msg', { hasText: 'notes.pdf' }).last();
async function send(p, text) {
  await p.page.locator('#composer').fill(text);
  await p.page.locator('#composer').press('Enter');
}
const PNG = (() => {
  const w = 240, h = 160, rows = [];
  for (let y = 0; y < h; y++) { rows.push(0); for (let x = 0; x < w; x++) rows.push((x * 255 / w) | 0, (y * 255 / h) | 0, 200); }
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td) >>> 0); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from(rows))), chunk('IEND', Buffer.alloc(0))]);
})();
async function sendFile(p, name, mimeType, buffer) {
  await p.page.locator('input[type=file]').setInputFiles({ name, mimeType, buffer });
  await p.page.locator('#composer').press('Enter');
}

const box = (l) => l.boundingBox();
const onScreen = async (p, l) => {
  const b = await box(l);
  const v = p.page.viewportSize();
  return !!b && b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width + 0.5 && b.y + b.height <= v.height + 0.5;
};
const popup = (p) => p.page.locator('.msg-pop');

/** Hovering adds no buttons; right-click opens the menu at the pointer, on screen, emoji row on top. */
async function checkMenu(p, m, what, shot, at = [0.5, 0.5]) {
  await m.locator('.bubble').hover();
  await p.page.waitForTimeout(150);
  check((await m.locator('.bubble-line > button').count()) === 0, `${what}: hover adds no buttons`);
  const b = await box(m.locator('.bubble'));
  const x = b.x + b.width * at[0], y = b.y + b.height * at[1];
  await p.page.mouse.click(x, y, { button: 'right' });
  const pop = popup(p);
  await pop.waitFor();
  await p.page.waitForTimeout(200);
  const q = await box(pop);
  const nearPointer = (Math.abs(q.x - x) < 2 || Math.abs(q.x + q.width - x) < 2 || q.x <= 9 || q.x + q.width >= p.page.viewportSize().width - 9) && (Math.abs(q.y - y) < 2 || Math.abs(q.y + q.height - y) < 2 || q.y <= 9);
  check(nearPointer && (await onScreen(p, pop)) && (await pop.getByRole('menuitemcheckbox').count()) === 5, `${what}: right-click opens the menu at the pointer, on screen, with the emoji row`);
  if (shot) await p.page.screenshot({ path: `${SHOTS}/${shot}.png` });
  await p.page.keyboard.press('Escape');
  await pop.waitFor({ state: 'detached' });
}

try {
  const alice = await person('alice');
  const bob = await person('bob', true);
  await alice.page.getByRole('button', { name: 'New chat' }).first().click();
  // New chat suggests GitHub accounts while typing, and says so when GitHub search fails.
  const dm = alice.page.locator('.modal');
  await alice.page.route('**/search/users**', (r) => r.fulfill({ status: 503, body: '{}' }));
  await alice.page.getByLabel('GitHub username').fill('bo');
  await dm.getByText('GitHub search didn’t answer').waitFor({ timeout: 15000 });
  check(true, 'new chat: a failed GitHub search says so');
  await alice.page.unroute('**/search/users**');
  await dm.getByRole('button', { name: 'Try again' }).click();
  await dm.locator('.picker-item', { hasText: 'bob' }).waitFor({ timeout: 15000 });
  check(await dm.getByText('GitHub search didn’t answer').count() === 0, 'new chat: Try again searches again and shows bob');
  await dm.locator('.picker-item', { hasText: 'bob' }).click();
  check(await alice.page.getByLabel('GitHub username').inputValue() === 'bob', 'new chat: picking a suggestion fills the username');
  await dm.locator('.picker-list').waitFor({ state: 'detached' });
  await alice.page.getByRole('button', { name: 'Start chat' }).click();
  const row = bob.page.locator('div.row', { hasText: 'alice invited you' }).filter({ has: bob.page.getByRole('button', { name: 'Accept' }) }).first();
  await row.waitFor({ timeout: 45000 });
  await row.getByRole('button', { name: 'Accept' }).click();
  await bob.page.locator('.chat-item', { hasText: 'alice' }).waitFor({ timeout: 45000 });
  await bob.page.locator('.chat-item', { hasText: 'alice' }).click();
  await alice.page.locator('.chat-item', { hasText: 'bob' }).click();
  await alice.page.locator('#composer:not([disabled])').waitFor({ timeout: 45000 });
  await bob.page.locator('#composer:not([disabled])').waitFor({ timeout: 45000 });

  await send(bob, "Yes, let's go out and party!");
  await msg(alice, 'party').waitFor({ timeout: 30000 });
  await send(bob, 'Here is a longer message that wraps over a few lines so the bubble reaches its widest, to check the smiley still fits beside it and the emoji row stays on screen.');
  await msg(alice, 'longer message').waitFor({ timeout: 30000 });
  await sendFile(bob, 'photo.png', 'image/png', PNG);
  await imgMsg(alice).locator('img').waitFor({ timeout: 30000 });
  await sendFile(alice, 'notes.pdf', 'application/pdf', Buffer.from('%PDF-1.4 test'));
  await fileMsg(bob).waitFor({ timeout: 30000 });
  await send(alice, 'Sounds good 👍');
  await msg(bob, 'Sounds good').waitFor({ timeout: 30000 });
  await alice.page.locator('.msg-meta', { hasText: 'Sending…' }).waitFor({ state: 'detached', timeout: 20000 });
  await alice.page.waitForTimeout(800);

  // Desktop, their messages (left) and mine (right), text, a long text, a picture, a file.
  await checkMenu(alice, msg(alice, 'party'), 'their short text');
  await checkMenu(alice, msg(alice, 'longer message'), 'their long text', null, [0.95, 0.5]);
  await checkMenu(alice, imgMsg(alice), 'their picture', 'menu-picture');
  await checkMenu(alice, fileMsg(alice), 'my file', 'menu-file-mine');
  await checkMenu(alice, msg(alice, 'Sounds good'), 'my text');
  await msg(alice, 'party').locator('.bubble').hover();
  await alice.page.screenshot({ path: `${SHOTS}/menu-hover-on.png` });

  // Picking an emoji reacts (pending first) and closes the menu.
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitemcheckbox', { name: 'React 🎉' }).click();
  check(!(await popup(alice).count()), 'picking an emoji closes the menu');
  await msg(alice, 'party').locator('.reaction.me', { hasText: '🎉' }).waitFor({ timeout: 2000 });
  check(true, 'reaction shows at once');
  await msg(alice, 'party').locator('.reaction.me:not(.pending)').waitFor({ timeout: 15000 });
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  check((await alice.page.getByRole('menuitemcheckbox', { name: 'React 🎉' }).getAttribute('aria-checked')) === 'true', 'the menu marks emoji you already used');
  await alice.page.keyboard.press('Escape');
  // Tapping an existing reaction chip still toggles it.
  await msg(alice, 'party').locator('.reaction.me').click();
  await msg(alice, 'party').locator('.reaction').waitFor({ state: 'detached', timeout: 15000 });
  check(true, 'clicking your reaction chip takes it back');
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitemcheckbox', { name: 'React 🎉' }).click();
  await msg(alice, 'party').locator('.reaction.me:not(.pending)').waitFor({ timeout: 15000 });

  // Safari selects the word under the pointer as part of a right-button press, before the menu event. Act like that here: the app's menu must still open, with no leftover highlight.
  await alice.page.evaluate(() => {
    window.__safariSelect = (e) => {
      if (e.button !== 2) return;
      const r = document.createRange();
      r.selectNodeContents(e.target);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    };
    document.addEventListener('mousedown', window.__safariSelect);
  });
  await msg(alice, 'Sounds good').locator('.bubble').click({ button: 'right' });
  await popup(alice).waitFor({ timeout: 2000 });
  check(await alice.page.evaluate(() => getSelection().isCollapsed), 'Safari-style right-click (word selected by the press) opens the app menu, no highlight left');
  await alice.page.keyboard.press('Escape');
  // Text you selected yourself before right-clicking still gets the browser's own menu.
  await msg(alice, 'Sounds good').locator('.bubble').evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await msg(alice, 'Sounds good').locator('.bubble').click({ button: 'right' });
  check(!(await popup(alice).count()), 'Safari-style right-click on text you selected first keeps the browser menu');
  await alice.page.evaluate(() => {
    document.removeEventListener('mousedown', window.__safariSelect);
    getSelection().removeAllRanges();
  });

  // Right-click: full menu at the pointer, emoji row on top, actions below.
  const pb = await box(msg(alice, 'party').locator('.bubble'));
  await alice.page.mouse.click(pb.x + 20, pb.y + pb.height / 2, { button: 'right' });
  await popup(alice).waitFor();
  const items = await popup(alice).getByRole('menuitem').allInnerTexts();
  check((await popup(alice).getByRole('menuitemcheckbox').count()) === 5 && items.join('|') === 'Reply|Pin|Copy text|Forward', `right-click on their text: emoji row + Reply, Pin, Copy text, Forward (${items.join(', ')})`);
  await alice.page.waitForTimeout(200);
  const mb = await box(popup(alice));
  check(Math.abs(mb.x - (pb.x + 20)) < 2 && Math.abs(mb.y - (pb.y + pb.height / 2)) < 2, 'right-click menu opens at the pointer');
  await alice.page.screenshot({ path: `${SHOTS}/menu-right-click.png` });
  await alice.page.mouse.click(600, 20);
  await popup(alice).waitFor({ state: 'detached' });
  check(true, 'clicking elsewhere closes the menu');

  const mine = await box(msg(alice, 'Sounds good').locator('.bubble'));
  await alice.page.mouse.click(mine.x + mine.width - 4, mine.y + mine.height - 4, { button: 'right' });
  await popup(alice).waitFor();
  check((await popup(alice).getByRole('menuitem').allInnerTexts()).join('|') === 'Reply|Edit|Pin|Copy text|Forward|Delete for everyone', 'right-click on my text adds Edit and Delete for everyone');
  check(await onScreen(alice, popup(alice)), 'menu near the bottom-right edge flips to stay on screen');
  await alice.page.waitForTimeout(200);
  await alice.page.screenshot({ path: `${SHOTS}/menu-right-click-mine.png` });
  await alice.page.getByRole('menuitem', { name: 'Copy text' }).click();
  await alice.page.locator('.toast', { hasText: /Copied|Couldn.t copy/ }).waitFor({ timeout: 3000 });
  check(true, 'Copy text answers');

  await imgMsg(alice).locator('img').click({ button: 'right' });
  check((await popup(alice).getByRole('menuitem').allInnerTexts()).join('|') === 'Reply|Pin|Forward|Save picture', 'right-click on a picture offers Reply, Pin, Forward and Save picture (no Edit)');
  const [dl] = await Promise.all([alice.page.waitForEvent('download', { timeout: 15000 }), alice.page.getByRole('menuitem', { name: 'Save picture' }).click()]);
  check(dl.suggestedFilename() === 'photo.png', 'Save picture downloads it');
  await fileMsg(alice).locator('.bubble').click({ button: 'right', position: { x: 60, y: 20 } });
  check((await popup(alice).getByRole('menuitem').allInnerTexts()).join('|') === 'Reply|Pin|Forward|Download|Delete for everyone', 'right-click on my file: Reply, Pin, Forward, Download, Delete (no Edit)');
  await alice.page.keyboard.press('Escape');

  // A plain click on a bubble opens nothing; pictures still open.
  await msg(alice, 'party').locator('.bubble').click();
  check(!(await popup(alice).count()), 'clicking a bubble opens nothing');
  await imgMsg(alice).locator('.media').click();
  await alice.page.locator('.lightbox').waitFor({ timeout: 3000 });
  check(true, 'clicking a picture still opens it');
  await alice.page.keyboard.press('Escape');
  await alice.page.locator('.lightbox [aria-label=Close]').click({ timeout: 1000 }).catch(() => {}); // already closed by Esc

  // Delete still works through the menu, with its pending state.
  await alice.page.mouse.click(mine.x + 10, mine.y + 10, { button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Delete for everyone' }).click();
  await alice.page.locator('.bubble.deleted').waitFor({ timeout: 15000 });
  check(true, 'Delete for everyone from the menu deletes the message');

  // Reply: the quote shows above the box, the reply shows it on top, and clicking it shows the original.
  const composer = alice.page.locator('#composer');
  const bar = alice.page.locator('.compose-target');
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Reply' }).click();
  await bar.waitFor();
  const barText = await bar.innerText();
  check(barText.includes('Reply to @bob') && barText.includes('party'), `Reply shows the quote above the box (${barText.replace(/\n/g, ' / ')})`);
  check(await composer.evaluate((el) => el === document.activeElement), 'Reply puts the cursor in the box');
  await alice.page.screenshot({ path: `${SHOTS}/reply-composer.png` });
  await composer.press('Escape');
  await bar.waitFor({ state: 'detached' });
  check(true, 'Esc cancels the reply');
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Reply' }).click();
  await send(alice, 'Count me in');
  await bar.waitFor({ state: 'detached' });
  await msg(bob, 'Count me in').locator('.quote', { hasText: 'party' }).waitFor({ timeout: 30000 });
  check(true, 'the reply arrives with the quoted line');
  await msg(alice, 'Count me in').locator('.quote', { hasText: 'party' }).waitFor();
  await alice.page.screenshot({ path: `${SHOTS}/reply-sent.png` });
  await msg(alice, 'Count me in').locator('.quote').click();
  await alice.page.locator('.msg.flash-hl', { hasText: 'party' }).waitFor({ timeout: 3000 });
  check(true, 'clicking the quote highlights the original');

  // Edit: my text goes back in the box; saving replaces it for everyone, marked edited; the draft comes back.
  await composer.fill('half-typed draft');
  await msg(alice, 'Count me in').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Edit' }).click();
  await bar.waitFor();
  await alice.page.waitForFunction(() => document.querySelector('#composer')?.value === 'Count me in', null, { timeout: 2000 }).catch(() => {});
  check((await composer.inputValue()) === 'Count me in' && (await bar.innerText()).includes('Edit message'), `Edit puts the text back in the box (${await composer.inputValue()})`);
  await composer.fill('Count me in, see you at 9');
  await alice.page.screenshot({ path: `${SHOTS}/edit-composer.png` });
  await composer.press('Enter');
  await bar.waitFor({ state: 'detached' });
  await alice.page.waitForFunction(() => document.querySelector('#composer')?.value === 'half-typed draft', null, { timeout: 2000 }).catch(() => {});
  check((await composer.inputValue()) === 'half-typed draft', `after saving, the draft is back in the box (${await composer.inputValue()})`);
  await msg(alice, 'see you at 9').waitFor({ timeout: 3000 });
  check(true, 'the edit shows at once');
  await msg(bob, 'see you at 9').locator('.msg-meta', { hasText: 'edited' }).waitFor({ timeout: 30000 });
  check((await msg(bob, 'see you at 9').locator('.quote', { hasText: 'party' }).count()) === 1, 'the edit reaches the other side, marked edited, quote kept');
  await composer.fill('');

  // A reply whose original is deleted says so.
  await msg(alice, 'see you at 9').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Reply' }).click();
  await send(alice, 'p.s. bring snacks');
  await msg(bob, 'p.s. bring snacks').locator('.quote', { hasText: 'see you at 9' }).waitFor({ timeout: 30000 });
  await msg(alice, 'see you at 9').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Delete for everyone' }).click();
  await msg(bob, 'p.s. bring snacks').locator('.quote.gone', { hasText: 'Original message unavailable' }).waitFor({ timeout: 30000 });
  check(true, 'a reply to a deleted message shows "Original message unavailable"');

  // Links and @names. Links open in a new tab with no opener or referrer; right-click adds Copy link;
  // @bob (someone alice chats with) opens his card; @carol (a stranger) and emails stay text.
  await send(alice, 'Notes for @bob at https://example.com/docs?x=1. ask @carol or carol@example.com');
  const linkMsg = msg(alice, 'Notes for');
  await linkMsg.locator('.msg-meta', { hasText: 'Sending…' }).waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
  await msg(bob, 'Notes for').waitFor({ timeout: 30000 });
  const a = linkMsg.locator('.bubble a');
  check((await a.count()) === 1 && (await a.innerText()) === 'https://example.com/docs?x=1' && (await a.getAttribute('target')) === '_blank' && /noopener/.test(await a.getAttribute('rel')) && /noreferrer/.test(await a.getAttribute('rel')), 'a web address becomes one link, full stop left out, new tab, no opener or referrer');
  check((await linkMsg.locator('.mention').allInnerTexts()).join('|') === '@bob', '@bob is clickable, @carol and the email are not');
  await alice.ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
  // The quote jump above left the list scrolled up. Go back to the bottom first: otherwise the right-click's
  // scroll-into-view lands near the bottom, the list then pins itself there, and that scroll closes the menu.
  await alice.page.locator('.messages').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await a.click({ button: 'right' });
  await popup(alice).waitFor();
  const linkItems = (await popup(alice).getByRole('menuitem').allInnerTexts()).join('|');
  check(linkItems === 'Reply|Edit|Pin|Copy link|Copy text|Forward|Delete for everyone', `right-click on a link: Copy link first (${linkItems})`);
  await alice.page.waitForTimeout(150);
  await alice.page.screenshot({ path: `${SHOTS}/menu-link.png` });
  await alice.page.getByRole('menuitem', { name: 'Copy link' }).click();
  await alice.page.locator('.toast', { hasText: 'Copied' }).last().waitFor({ timeout: 3000 });
  check((await alice.page.evaluate(() => navigator.clipboard.readText())) === 'https://example.com/docs?x=1', 'Copy link copies the address');
  await linkMsg.locator('.bubble').click({ button: 'right', position: { x: 8, y: 8 } });
  check(!(await popup(alice).getByRole('menuitem', { name: 'Copy link' }).count()), 'right-click away from the link: no Copy link');
  await alice.page.keyboard.press('Escape');
  await alice.ctx.route('https://example.com/**', (r) => r.fulfill({ body: 'ok', contentType: 'text/plain' }));
  const [tab] = await Promise.all([alice.ctx.waitForEvent('page', { timeout: 5000 }), a.click()]);
  await tab.waitForLoadState();
  check(tab.url() === 'https://example.com/docs?x=1' && (await tab.evaluate(() => window.opener === null && document.referrer === '')), 'clicking a link opens it in a new tab that knows nothing of the app');
  await tab.close();
  await linkMsg.locator('.mention').click();
  const card = alice.page.getByRole('dialog', { name: 'bob' });
  await card.waitFor({ timeout: 3000 });
  check(await card.getByRole('button', { name: 'Open chat' }).isVisible(), 'clicking @bob opens his contact card');
  await alice.page.screenshot({ path: `${SHOTS}/mention-card.png` });
  await alice.page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached', timeout: 3000 });

  // Narrow desktop window.
  await alice.page.setViewportSize({ width: 560, height: 700 });
  await alice.page.waitForTimeout(300);
  await checkMenu(alice, msg(alice, 'longer message'), 'narrow window, their long text', 'menu-narrow', [0.95, 0.5]);
  await checkMenu(alice, fileMsg(alice), 'narrow window, my file', null, [0.9, 0.9]);

  // Phone: long press opens the full menu beside the bubble.
  const cdp = await bob.ctx.newCDPSession(bob.page);
  const longPress = async (l, dx = 0.5, dy = 0.5) => {
    const b = await box(l);
    const x = b.x + b.width * dx, y = b.y + b.height * dy;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await bob.page.waitForTimeout(700);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  for (const [l, what, shot] of [
    [msg(bob, 'party'), 'phone, my text', 'menu-phone-mine'],
    [bob.page.locator('.msg', { has: bob.page.locator('.bubble.deleted') }).last(), 'phone, their deleted text', null],
    [fileMsg(bob), 'phone, their file', 'menu-phone-file'],
    [imgMsg(bob), 'phone, my picture', 'menu-phone-picture'],
    [msg(bob, 'longer message'), 'phone, my long text', null],
  ]) {
    await l.scrollIntoViewIfNeeded();
    await longPress(l.locator('.bubble'));
    await bob.page.waitForTimeout(250);
    if (what.includes('deleted')) {
      check(!(await popup(bob).count()), `${what}: no menu on a deleted message`);
      continue;
    }
    await popup(bob).waitFor({ timeout: 2000 });
    check(await onScreen(bob, popup(bob)), `${what}: long press opens the menu on screen`);
    await bob.page.waitForTimeout(200);
    if (shot) await bob.page.screenshot({ path: `${SHOTS}/${shot}.png` });
    await bob.page.touchscreen.tap(195, 120);
    await popup(bob).waitFor({ state: 'detached', timeout: 2000 });
  }
  check(!(await bob.page.locator('.lightbox').count()), 'phone: long press on a picture does not also open it');
  const bobLink = msg(bob, 'Notes for').locator('.bubble a');
  await bobLink.scrollIntoViewIfNeeded();
  const pagesBefore = bob.ctx.pages().length;
  await longPress(bobLink);
  await popup(bob).waitFor({ timeout: 2000 });
  check((await popup(bob).getByRole('menuitem').allInnerTexts()).join('|') === 'Reply|Pin|Copy link|Copy text|Forward', 'phone: long press on a link offers Copy link');
  await bob.page.screenshot({ path: `${SHOTS}/menu-phone-link.png` });
  // (Esc, not a tap: after scrolling to the link, a tap at the top could land on a picture.)
  await bob.page.keyboard.press('Escape');
  await popup(bob).waitFor({ state: 'detached', timeout: 2000 });
  check(bob.ctx.pages().length === pagesBefore, 'phone: long press on a link does not also open it');
  await fileMsg(bob).scrollIntoViewIfNeeded();
  await longPress(fileMsg(bob).locator('.bubble'));
  await bob.page.getByRole('menuitemcheckbox', { name: 'React 👀' }).tap();
  await fileMsg(bob).locator('.reaction.me', { hasText: '👀' }).waitFor({ timeout: 3000 });
  check(true, 'phone: reacting from the long-press menu');

  // Pin: from the menu, for both people; the bar at the top shows it and jumps to it.
  await bob.page.keyboard.press('Escape').catch(() => {});
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await alice.page.locator('.pinned-bar', { hasText: 'party' }).waitFor({ timeout: 3000 });
  check(true, 'Pin shows the bar at once');
  await bob.page.locator('.pinned-bar', { hasText: 'party' }).waitFor({ timeout: 30000 });
  check(await bob.page.locator('.sys', { hasText: '@alice pinned a message' }).count() > 0, 'the other person sees the pin and a note');
  await msg(alice, 'longer message').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await alice.page.locator('.pinned-bar', { hasText: 'Pinned message 1 of 2' }).waitFor({ timeout: 15000 });
  const firstPin = await alice.page.locator('.pinned-preview').innerText();
  check(firstPin.includes('longer message'), `the newest pin shows first (${firstPin})`);
  await alice.page.screenshot({ path: `${SHOTS}/pin-bar-desktop.png` });
  await alice.page.locator('.pinned-main').click();
  await alice.page.locator('.pinned-bar', { hasText: 'Pinned message 2 of 2' }).waitFor({ timeout: 3000 });
  check(true, 'clicking the bar moves on to the next pin');
  await bob.page.locator('.pinned-bar', { hasText: '1 of 2' }).waitFor({ timeout: 30000 });
  await bob.page.screenshot({ path: `${SHOTS}/pin-bar-phone.png` });
  await alice.page.locator('.pinned-bar').getByRole('button', { name: 'Unpin' }).click();
  await alice.page.locator('.pinned-bar', { hasText: 'Pinned message' }).filter({ hasNotText: 'of 2' }).waitFor({ timeout: 15000 });
  check(true, 'Unpin on the bar takes that pin off');

  // Forward: pick chats, the copy arrives marked as forwarded.
  await msg(alice, 'party').locator('.bubble').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Forward' }).click();
  const fwd = alice.page.locator('.forward-modal');
  await fwd.waitFor();
  await fwd.locator('.picker-item', { hasText: 'bob' }).click();
  await alice.page.waitForTimeout(150);
  await alice.page.screenshot({ path: `${SHOTS}/forward-picker.png` });
  await fwd.getByRole('button', { name: 'Forward', exact: true }).click();
  await alice.page.locator('.toast', { hasText: 'Forwarded to bob' }).waitFor({ timeout: 5000 });
  await bob.page.locator('.msg', { has: bob.page.locator('.fwd-line') }).last().waitFor({ timeout: 30000 });
  check((await bob.page.locator('.msg', { has: bob.page.locator('.fwd-line') }).last().innerText()).includes('party'), 'the forwarded copy arrives marked as forwarded');
  await imgMsg(alice).locator('img').click({ button: 'right' });
  await alice.page.getByRole('menuitem', { name: 'Forward' }).click();
  await fwd.locator('.picker-item', { hasText: 'bob' }).click();
  await fwd.getByRole('button', { name: 'Forward', exact: true }).click();
  await bob.page.locator('.msg', { has: bob.page.locator('.fwd-line') }).filter({ has: bob.page.locator('img') }).last().locator('img').waitFor({ timeout: 30000 });
  check(true, 'a forwarded picture arrives and shows');
  await alice.page.locator('.msg', { has: alice.page.locator('.fwd-line') }).last().scrollIntoViewIfNeeded();
  await alice.page.waitForTimeout(300);
  await alice.page.screenshot({ path: `${SHOTS}/forwarded-desktop.png` });
  await bob.page.waitForTimeout(300);
  await bob.page.screenshot({ path: `${SHOTS}/forwarded-phone.png` });

  // Pin a chat from its "…" menu: it shows a pin in the list.
  await alice.page.locator('.convo-head').getByRole('button', { name: 'Chat options' }).click();
  await alice.page.getByRole('menuitem', { name: 'Pin chat' }).click();
  await alice.page.locator('.chat-item .row-pin').waitFor({ state: 'attached', timeout: 3000 });
  check(true, 'Pin chat marks the chat in the list');
  await alice.page.setViewportSize({ width: 1100, height: 760 });
  await alice.page.waitForTimeout(300);
  await alice.page.screenshot({ path: `${SHOTS}/pinned-chat.png` });
} catch (e) {
  failures++;
  log('FAIL (exception)', e.message);
}
await browser.close();
log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
