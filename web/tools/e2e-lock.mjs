// End-to-end check of the app lock against the local mock backend: a passkey (Chrome's virtual
// authenticator, with PRF) locks and opens the app, a PIN does, the lock screen shows no chats,
// the app locks itself after 10 minutes without use (Playwright's clock, no real wait), and a
// passkey copy of the key adds a browser back without the recovery code.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = process.env.BASE ?? 'http://localhost:8787/app/';
const SHOTS = process.env.SHOTS ?? '/tmp/e2e';
const browser = await chromium.launch();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0;
const check = (c, m) => { if (!c) { failures++; log('FAIL', m); } else log('ok  ', m); };

async function person(login) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => { window.__autoConfirm = true; });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(login, 'PAGEERROR', e.message));
  await page.clock.install();
  await page.goto(BASE);
  await page.getByLabel('Test account').fill(login);
  await page.getByRole('button', { name: /Sign in/ }).click();
  await page.getByRole('button', { name: 'Create identity' }).click();
  const code = await page.locator('.code-box').innerText({ timeout: 30000 });
  await page.getByLabel(/Type the last block/).fill(code.split('-').pop());
  await page.getByRole('button', { name: 'Continue to chats' }).click();
  await page.getByRole('heading', { name: 'Chats', exact: true }).waitFor();
  return { ctx, page, login, code };
}

try {
  const alice = await person('alice');
  const pg = alice.page;
  const cdp = await alice.ctx.newCDPSession(pg);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true },
  });

  // ---- passkey: Settings > Privacy > Use a passkey
  await pg.goto(BASE + '#/settings/privacy');
  await pg.getByRole('radio', { name: /^Passkey/ }).click();
  await pg.getByText('This browser’s keys and messages are encrypted.').waitFor({ timeout: 15000 });
  check(true, 'a passkey with PRF turns on the lock and encrypts this browser');
  await pg.screenshot({ path: `${SHOTS}/lock-settings-passkey.png` });

  // A passkey that encrypts asks again after a reload, even within the lock time: its key is never kept on disk.
  await pg.reload();
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  check(true, 'with an encrypting passkey a reload asks for the passkey again');
  await pg.getByRole('button', { name: /Unlock with passkey/ }).click();
  await pg.locator('.app').waitFor({ timeout: 15000 });
  await pg.goto(BASE + '#/settings/privacy');
  await pg.getByRole('button', { name: 'Lock now' }).click();
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  await pg.reload();
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  check((await pg.locator('.chat-item, .app').count()) === 0, 'after Lock now a reload stays locked, showing no chats');
  await pg.getByRole('button', { name: /Unlock with passkey/ }).click();
  await pg.locator('.app').waitFor({ timeout: 15000 });
  check(true, 'the passkey opens it');

  check((await pg.getByRole('radiogroup', { name: 'Lock after' }).getByRole('radio', { name: '10 min' }).getAttribute('aria-checked')) === 'true', 'the lock time starts at 10 minutes');
  // ---- idle: 10 minutes without use locks it (the clock moves, nothing really waits)
  await pg.clock.fastForward('09:00');
  await pg.clock.runFor(20_000);
  check((await pg.getByRole('heading', { name: 'Locked', exact: true }).count()) === 0, 'still open after 9 minutes');
  await pg.clock.fastForward('01:30');
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  check(true, '10 minutes without use locks the app');
  check((await pg.locator('.chat-item, .app').count()) === 0, 'the lock screen shows no chats');
  await pg.getByRole('button', { name: /Unlock with passkey/ }).click();
  await pg.locator('.app').waitFor({ timeout: 15000 });

  // ---- PIN instead
  await pg.goto(BASE + '#/settings/privacy');
  await pg.getByRole('radio', { name: /^PIN/ }).click();
  await pg.getByLabel('New PIN', { exact: true }).fill('2468');
  await pg.getByLabel('New PIN again').fill('2468');
  await pg.getByRole('button', { name: 'Set PIN' }).click();
  await pg.getByText('A PIN only hides the app. It doesn’t encrypt this browser’s data.').waitFor({ timeout: 15000 });
  check(true, 'a PIN replaces the passkey and says it only hides the app');
  await pg.getByRole('button', { name: 'Lock now' }).click();
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  await pg.getByLabel('PIN').fill('1357');
  await pg.getByRole('button', { name: 'Unlock' }).click();
  await pg.getByText('Wrong PIN.').waitFor({ timeout: 15000 });
  check(true, 'a wrong PIN is refused');
  await pg.getByLabel('PIN').fill('2468');
  await pg.getByRole('button', { name: 'Unlock' }).click();
  await pg.locator('.app').waitFor({ timeout: 15000 });
  check(true, 'the right PIN opens it');
  await pg.goto(BASE + '#/settings/privacy');
  await pg.getByRole('radiogroup', { name: 'Lock after' }).getByRole('radio', { name: '30 min' }).click();
  await pg.getByRole('radio', { name: '30 min', checked: true }).waitFor({ timeout: 15000 });
  await pg.clock.fastForward('20:00');
  await pg.clock.runFor(20_000);
  check((await pg.getByRole('heading', { name: 'Locked', exact: true }).count()) === 0, 'set to 30 minutes: still open after 20');
  await pg.clock.fastForward('11:00');
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  check(true, 'set to 30 minutes: locks after 30');
  await pg.getByLabel('PIN').fill('2468');
  await pg.getByRole('button', { name: 'Unlock' }).click();
  await pg.locator('.app').waitFor({ timeout: 15000 });

  // ---- forgot the PIN: the recovery code opens it
  await pg.goto(BASE + '#/settings/privacy');
  await pg.getByRole('button', { name: 'Lock now' }).click();
  await pg.getByRole('heading', { name: 'Locked', exact: true }).waitFor({ timeout: 15000 });
  await pg.getByRole('button', { name: 'Forgot your PIN?' }).click();
  await pg.getByLabel('Recovery code').fill(alice.code);
  await pg.getByRole('button', { name: 'Unlock' }).click();
  await pg.locator('.app').waitFor({ timeout: 30000 });
  check(true, 'the recovery code opens it when the PIN is forgotten');

  // ---- off
  await pg.goto(BASE + '#/settings/privacy');
  await pg.getByRole('radio', { name: /^Off/ }).click();
  await pg.getByRole('radio', { name: /^Off/, checked: true }).waitFor({ timeout: 15000 });
  await pg.reload();
  await pg.getByRole('heading', { name: /^(Privacy|Locked)$/ }).waitFor({ timeout: 15000 });
  check((await pg.getByRole('heading', { name: 'Locked', exact: true }).count()) === 0, 'turned off: a reload opens the app straight away');

  // ---- the key saved with a passkey: a fresh browser gets it back without the recovery code
  await pg.goto(BASE + '#/settings/devices');
  const box = pg.locator('.box', { hasText: 'Add browsers with a passkey' });
  await box.getByRole('button', { name: 'Set up' }).click();
  await pg.getByLabel('Recovery code for the passkey copy').fill(alice.code);
  await box.getByRole('button', { name: 'Save with a passkey' }).click();
  await box.locator('.label', { hasText: 'On' }).waitFor({ timeout: 30000 });
  check(true, 'the key is saved with a passkey');
  await pg.goto(BASE + '#/settings/account');
  await pg.getByRole('button', { name: 'Forget' }).click();
  await pg.getByLabel('Test account').waitFor({ timeout: 15000 });
  await pg.getByLabel('Test account').fill('alice');
  await pg.getByRole('button', { name: /Sign in/ }).click();
  await pg.getByRole('button', { name: /Use a passkey instead/ }).click();
  await pg.locator('.app').waitFor({ timeout: 30000 });
  check(true, 'after forgetting this browser, the passkey alone adds it back');
} catch (e) {
  failures++;
  log('FAIL', e.stack ?? e);
}
await browser.close();
log(failures ? `${failures} failure(s)` : 'all passed');
process.exit(failures ? 1 : 0);
