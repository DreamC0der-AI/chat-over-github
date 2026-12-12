// Locking the app on a browser: a passkey (which also encrypts what the browser keeps) or a PIN
// (a screen lock only). While locked the app only asks GitHub whether something new arrived.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { world, type Browser, type World } from './harness';
import { RESUME_KEY, type PasskeyApi } from '../src/lib/lock';

let w: World;
afterEach(() => {
  delete (globalThis as { __passkeys?: PasskeyApi }).__passkeys;
  return w?.stop();
});

/** Passkeys as a password manager keeps them: each has its own secret, and PRF = H(secret, salt). */
function fakePasskeys(opts: { prf?: boolean } = {}) {
  const secrets = new Map<string, Uint8Array>();
  let n = 0;
  let pick: string | undefined;
  const prf = async (id: string, salt: Uint8Array) => {
    const s = secrets.get(id)!;
    const both = new Uint8Array(s.length + salt.length);
    both.set(s);
    both.set(salt, s.length);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', both));
  };
  const api: PasskeyApi & { pickOther(): void; calls: number; made: number } = {
    calls: 0,
    made: 0,
    available: () => true,
    async create({ salt }) {
      const id = `cred-${++n}`;
      api.made++;
      secrets.set(id, crypto.getRandomValues(new Uint8Array(32)));
      // Like Chrome with some password managers: the secret only comes when the passkey is used.
      return { credentialId: id };
      void salt;
    },
    async get({ credentialIds, salt }) {
      api.calls++;
      if (!secrets.size) throw new Error('The passkey request was cancelled or timed out.');
      let id = credentialIds[0] ?? [...secrets.keys()][0]!;
      if (pick) id = pick;
      return { credentialId: id, secret: opts.prf === false ? undefined : await prf(id, salt) };
    },
    /** The person picks another passkey than the one the lock was made with. */
    pickOther() {
      const id = `cred-${++n}`;
      secrets.set(id, crypto.getRandomValues(new Uint8Array(32)));
      pick = id;
    },
  };
  (globalThis as { __passkeys?: PasskeyApi }).__passkeys = api;
  return api;
}

/** Every value this browser's IndexedDB holds, as text, to look for plaintext. */
async function rawDump(b: Browser): Promise<string> {
  const name = b.s.db.name;
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = b.idb.open(name);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const out: string[] = [];
  for (const store of [...db.objectStoreNames]) {
    const all = await new Promise<unknown[]>((res, rej) => {
      const r = db.transaction(store).objectStore(store).getAll();
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    for (const v of all) out.push(JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? new TextDecoder().decode(x) : x)));
  }
  db.close();
  return out.join('\n');
}

async function chatWithMessage() {
  w = await world();
  const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
  const code = await alice.setup();
  await bob.setup();
  await w.dm(alice, bob);
  await bob.s.send(bob.chat('alice')!.live!, 'the secret plan');
  await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('the secret plan'), 'alice got it');
  return { alice, bob, code };
}

describe('locking the app', () => {
  it('a passkey encrypts this browser, opens it again, and nothing syncs while locked', async () => {
    const keys = fakePasskeys();
    const { alice, bob } = await chatWithMessage();
    expect(await rawDump(alice)).toContain('the secret plan');

    expect(await alice.s.setPasskeyLock()).toBe(true);
    expect(alice.s.lockEncrypts).toBe(true);
    expect(await rawDump(alice)).not.toContain('the secret plan');
    // Still works while open: new messages are written encrypted.
    await bob.s.send(bob.chat('alice')!.live!, 'second plan');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('second plan'), 'alice got the second');
    expect(await rawDump(alice)).not.toContain('second plan');

    // A reload (or the idle lock, which reloads): locked. The locked app only asks GitHub whether
    // something changed: reads, and no message files.
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    expect(locked.s.phase).toBe('locked');
    w.requests.length = 0;
    await w.rounds(3);
    const asked = w.requests.filter((r) => r.login === 'alice');
    expect(asked.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(asked.filter((r) => /contents|mail|\/log|worker/i.test(r.url))).toEqual([]);

    await locked.s.unlockWithPasskey();
    expect(locked.s.phase).toBe('ready');
    expect(await locked.texts(locked.chat('bob'))).toEqual(['the secret plan', 'second plan']);
    await bob.s.send(bob.chat('alice')!.live!, 'after the lock');
    await w.until(async () => (await locked.texts(locked.chat('bob'))).includes('after the lock'), 'syncing again after unlock');
    expect(keys.calls).toBeGreaterThan(0);
  });

  it('another passkey does not open it; the recovery code does', async () => {
    const keys = fakePasskeys();
    const { alice, code } = await chatWithMessage();
    await alice.s.setPasskeyLock();
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    keys.pickOther();
    await expect(locked.s.unlockWithPasskey()).rejects.toThrow(/doesn’t open/);
    expect(locked.s.phase).toBe('locked');
    await expect(locked.s.unlockWithCode('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG')).rejects.toThrow();
    expect(locked.s.phase).toBe('locked');
    await locked.s.unlockWithCode(code);
    expect(locked.s.phase).toBe('ready');
    expect(await locked.texts(locked.chat('bob'))).toEqual(['the secret plan']);
  });

  it('a passkey without PRF and a PIN only hide the app', async () => {
    fakePasskeys({ prf: false });
    const { alice } = await chatWithMessage();
    expect(await alice.s.setPasskeyLock()).toBe(false);
    expect(alice.s.lockEncrypts).toBe(false);
    expect(await rawDump(alice)).toContain('the secret plan');

    await alice.s.setPinLock('4821');
    expect(alice.s.lock?.kind).toBe('pin');
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    expect(locked.s.phase).toBe('locked');
    await expect(locked.s.unlockWithPin('1111')).rejects.toThrow(/Wrong PIN/);
    expect(locked.s.phase).toBe('locked');
    await locked.s.unlockWithPin('4821');
    expect(locked.s.phase).toBe('ready');
    expect(await locked.texts(locked.chat('bob'))).toEqual(['the secret plan']);
  });

  it('turning the lock off decrypts everything, and the app opens straight away again', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    await alice.s.setPasskeyLock();
    expect(await rawDump(alice)).not.toContain('the secret plan');
    await alice.s.removeLock();
    expect(alice.s.lock).toBeUndefined();
    expect(await rawDump(alice)).toContain('the secret plan');
    const again = await w.reopen(alice);
    expect(again.s.phase).toBe('ready');
    expect(await again.texts(again.chat('bob'))).toEqual(['the secret plan']);
  });

  it('switching from a passkey to a PIN moves the data off the passkey key', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    await alice.s.setPasskeyLock();
    await alice.s.setPinLock('987654');
    expect(alice.s.lockEncrypts).toBe(false);
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    await locked.s.unlockWithPin('987654');
    expect(locked.s.phase).toBe('ready');
    expect(await locked.texts(locked.chat('bob'))).toEqual(['the secret plan']);
  });

  it('a change cut off half way (the tab closed) is finished at the next unlock', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    await alice.s.setPasskeyLock();
    // As if the tab closed while the lock was being turned off: the lock is marked, records mixed.
    const db = alice.s.db;
    const cur = alice.s.lock!;
    await db.put('kv', { ...cur, removing: true }, 'lock');
    const someKey = (await db.keys('kv', 'chat:'))[0]!;
    const rec = await db.get('kv', someKey);
    db.setKey(undefined);
    await db.put('kv', rec, someKey); // this one already plain
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    expect(locked.s.phase).toBe('locked');
    await locked.s.unlockWithPasskey();
    expect(locked.s.phase).toBe('ready');
    expect(locked.s.lock).toBeUndefined();
    expect(await rawDump(locked)).toContain('the secret plan');
    expect(await locked.texts(locked.chat('bob'))).toEqual(['the secret plan']);
  });
});

describe('a new browser with a passkey instead of the recovery code', () => {
  it('a passkey copy of the key adds a browser that joins the chats', async () => {
    const keys = fakePasskeys();
    const { alice, bob, code } = await chatWithMessage();
    // The lock's passkey also holds the key: no second passkey.
    await alice.s.setPasskeyLock();
    await alice.s.addPasskeyBackup(code);
    expect(alice.s.passkeyBackup).toBe(true);
    expect(keys.made).toBe(1);

    const alice2 = await w.browser('alice');
    expect(alice2.s.phase).toBe('restore');
    await alice2.s.restoreWithPasskey();
    alice2.since = Date.now();
    expect(alice2.s.phase).toBe('ready');
    expect(alice2.s.identity?.fingerprint).toBe(alice.s.identity?.fingerprint); // the same key: nobody sees a change
    await bob.s.send(bob.chat('alice')!.live!, 'hello both browsers');
    await w.until(async () => (await alice2.texts(alice2.chat('bob'))).includes('hello both browsers'), 'the new browser reads the chat');
    expect(await bob.notes(bob.chat('alice'))).not.toContain('@alice has a new encryption key (not confirmed)');
  });

  it('another passkey, or none saved, says so and adds nothing', async () => {
    const keys = fakePasskeys();
    const { alice, code } = await chatWithMessage();
    const fresh = await w.browser('alice');
    // A passkey that only locks the other browser doesn't hold the key.
    await alice.s.setPasskeyLock();
    await expect(fresh.s.restoreWithPasskey()).rejects.toThrow(/isn’t saved with a passkey/);
    await alice.s.addPasskeyBackup(code);
    keys.pickOther();
    await expect(fresh.s.restoreWithPasskey()).rejects.toThrow(/doesn’t open your backup/);
    expect(fresh.s.phase).toBe('restore');
    expect(fresh.s.identity).toBeUndefined();
  });
});

describe('lock time', () => {
  it('defaults to 10 minutes, keeps the pick across a reload and a new PIN, and can be never', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    await alice.s.setPasskeyLock();
    expect(alice.s.lockIdleMs).toBe(10 * 60_000);
    await alice.s.setLockIdle(60 * 60_000);
    await alice.s.setPinLock('1234');
    expect(alice.s.lockIdleMs).toBe(60 * 60_000);
    await alice.s.lockNow();
    const again = await w.reopen(alice);
    await again.s.unlockWithPin('1234');
    expect(again.s.lockIdleMs).toBe(60 * 60_000);
    await again.s.setLockIdle(0);
    expect(again.s.lockIdleMs).toBe(0);
    expect(again.s.lock?.kind).toBe('pin'); // still locks on Lock now, just never by itself
  });

  it('a passkey that encrypts asks again after any reload: no key is kept on disk', async () => {
    const keys = fakePasskeys();
    const { alice } = await chatWithMessage();
    expect(await alice.s.setPasskeyLock()).toBe(true);
    await alice.s.noteUse(Date.now() + 1);
    // Nothing that could open the data stays on disk while the app is open.
    expect(await alice.s.db.get('kv', RESUME_KEY)).toBeUndefined();
    // Switch apps and back: the phone reloaded the page. Locked, and the passkey opens it.
    const back = await w.reopen(alice);
    expect(back.s.phase).toBe('locked');
    const asked = keys.calls;
    await back.s.unlockWithPasskey();
    expect(keys.calls).toBeGreaterThan(asked);
    expect(await back.texts(back.chat('bob'))).toEqual(['the secret plan']);
    expect(await rawDump(back)).not.toContain('the secret plan');
    expect(await back.s.db.get('kv', RESUME_KEY)).toBeUndefined();
  });

  it('an old record with the data key in it is deleted, not used', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    expect(await alice.s.setPasskeyLock()).toBe(true);
    // As apps before 2026-12-12 kept it.
    await alice.s.db.put('kv', { v: 1, last: Date.now(), key: alice.s.db.currentKey }, RESUME_KEY);
    const back = await w.reopen(alice);
    expect(back.s.phase).toBe('locked');
    expect(await back.s.db.get('kv', RESUME_KEY)).toBeUndefined();
  });

  it('with a PIN, a reload within the lock time opens as it was, counted from the last use', async () => {
    fakePasskeys();
    const { alice, bob } = await chatWithMessage();
    await alice.s.setPinLock('1234');
    const back = await w.reopen(alice);
    expect(back.s.phase).toBe('ready');
    expect(await back.texts(back.chat('bob'))).toEqual(['the secret plan']);
    await bob.s.send(bob.chat('alice')!.live!, 'while away');
    await w.until(async () => (await back.texts(back.chat('bob'))).includes('while away'), 'syncs after the reload');
    expect(((await back.s.db.get('kv', RESUME_KEY)) as { key?: unknown }).key).toBeUndefined();

    // Used again 8 minutes later, then reloaded at 17: still within 10 minutes of that use.
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(t0 + 8 * 60_000);
      await back.s.noteUse(Date.now());
      now.mockReturnValue(t0 + 17 * 60_000);
      const later = await w.reopen(back);
      expect(later.s.phase).toBe('ready');
      // A reload counts from the last use, not from the reload.
      expect(later.s.lastUse).toBe(t0 + 8 * 60_000);

      // Past the lock time: locked, and what was kept for reopening is gone.
      now.mockReturnValue(t0 + 19 * 60_000);
      const late = await w.reopen(later);
      expect(late.s.phase).toBe('locked');
      now.mockReturnValue(t0 + 8 * 60_000);
      expect((await w.reopen(late)).s.phase).toBe('locked');
    } finally {
      now.mockRestore();
    }
  });

  it('back after the lock time (phone tab in the background): locks first, nothing syncs', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    await alice.s.setPinLock('1234');
    const back = await w.reopen(alice);
    expect(back.s.phase).toBe('ready');
    const s = back.s as unknown as { onWake: () => void; tick: () => Promise<void>; catchingUp: boolean };
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now');
    try {
      // Back within the lock time: catches up as before, no lock.
      now.mockReturnValue(t0 + 5 * 60_000);
      s.onWake();
      expect(back.s.idleLocking).toBe(false);
      expect(s.catchingUp).toBe(true);
      await back.s.syncNow();

      // Back after it: the tab's timers were frozen, so the wake is the first to notice.
      const ticks = vi.spyOn(s, 'tick');
      now.mockReturnValue(t0 + 11 * 60_000);
      s.catchingUp = false;
      s.onWake();
      expect(back.s.idleLocking).toBe(true);
      expect(s.catchingUp).toBe(false); // no catching up started
      await w.until(async () => (await w.reopen(back)).s.phase === 'locked', 'opens locked');
      expect(ticks).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('with a PIN too: Lock now still locks on reload, and Never opens days later', async () => {
    fakePasskeys();
    const { alice } = await chatWithMessage();
    await alice.s.setPinLock('1234');
    const back = await w.reopen(alice);
    expect(back.s.phase).toBe('ready');
    await back.s.lockNow();
    const locked = await w.reopen(back);
    expect(locked.s.phase).toBe('locked');
    await locked.s.unlockWithPin('1234');
    const open = await w.reopen(locked);
    expect(open.s.phase).toBe('ready');

    // Never locks by itself: a reload days later still opens.
    await open.s.setLockIdle(0);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 86_400_000);
    try {
      expect((await w.reopen(open)).s.phase).toBe('ready');
    } finally {
      now.mockRestore();
    }
  });
});
