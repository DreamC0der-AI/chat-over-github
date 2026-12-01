// Message search: it reads only the messages this browser stored (sending nothing anywhere),
// matches any part of the text so Chinese works, follows edits and deletes, works with the
// passkey lock's encrypted storage, and finds nothing while the app is locked.
import { afterEach, describe, expect, it } from 'vitest';
import { findAll, fold, foldQuery, marked, snippet } from '../src/lib/search';
import type { PasskeyApi } from '../src/lib/lock';
import { world, type World } from './harness';

let w: World;
afterEach(() => {
  delete (globalThis as { __passkeys?: PasskeyApi }).__passkeys;
  return w?.stop();
});

const texts = (s: string, q: string) => findAll(s, foldQuery(q)).map(([a, b]) => s.slice(a, b));

describe('matching', () => {
  it('finds any part of the text, Chinese included, ignoring case and width', () => {
    expect(texts('我们明天去北京吃烤鸭', '北京')).toEqual(['北京']);
    expect(texts('Lunch at NOON, lunch again', 'lunch')).toEqual(['Lunch', 'lunch']);
    expect(texts('ＧｉｔＨｕｂ　リポジトリ', 'github')).toEqual(['ＧｉｔＨｕｂ']);
    expect(texts('ﾃｽﾄ です', 'テスト')).toEqual(['ﾃｽﾄ']);
    expect(texts('see you\nat 5', 'you at')).toEqual(['you\nat']);
    expect(texts('emoji 👍🏽 ok', 'ok')).toEqual(['ok']);
    expect(texts('anything', '   ')).toEqual([]);
  });

  it('keeps offsets in the original text when folding changes lengths', () => {
    const s = 'İstanbul ﬁle';
    expect(fold(s).map.length).toBe(fold(s).text.length + 1);
    expect(texts(s, 'file')).toEqual(['ﬁle']);
    expect(texts(s, 'stanbul')).toEqual(['stanbul']);
  });

  it('shows a one-line excerpt around the first match', () => {
    const s = 'This is a long message that talks about many things before it gets to the dinner plan\nfor Friday';
    const pieces = snippet(s, findAll(s, foldQuery('dinner')));
    expect(pieces[0]!.text).toBe('…');
    expect(pieces.find((p) => p.hit)!.text).toBe('dinner');
    expect(pieces.map((p) => p.text).join('')).not.toContain('\n');
    expect(marked('Weekend hikers', foldQuery('HIK'))).toEqual([{ text: 'Weekend ' }, { text: 'hik', hit: true }, { text: 'ers' }]);
  });
});

/** Passkeys with PRF, enough to turn on the lock that encrypts this browser. */
function fakePasskeys() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const api: PasskeyApi = {
    available: () => true,
    async create() { return { credentialId: 'cred-1' }; },
    async get({ salt }) {
      const both = new Uint8Array([...secret, ...salt]);
      return { credentialId: 'cred-1', secret: new Uint8Array(await crypto.subtle.digest('SHA-256', both)) };
    },
  };
  (globalThis as { __passkeys?: PasskeyApi }).__passkeys = api;
}

describe('searching messages', () => {
  it('finds messages on this browser only, by chat, newest first, and follows edits and deletes', async () => {
    w = await world();
    const [alice, bob, carol] = [await w.browser('alice'), await w.browser('bob'), await w.browser('carol')];
    await alice.setup();
    await bob.setup();
    await carol.setup();
    await w.dm(alice, bob);
    await w.dm(alice, carol);
    const ab = () => bob.chat('alice')!.live!;
    await bob.s.send(ab(), '明天在北京见');
    await bob.s.send(ab(), 'Dinner on Friday?');
    await carol.s.send(carol.chat('alice')!.live!, 'dinner was great');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).length === 2 && (await alice.texts(alice.chat('carol'))).length === 1, 'alice has them');

    w.requests.length = 0;
    const r = await alice.s.searchMessages('DINNER');
    expect(w.requests).toEqual([]); // nothing asked of GitHub or the Worker
    expect(r.map((x) => x.convo.title)).toEqual(['carol', 'bob']);
    expect(r.map((x) => x.hits.map((h) => h.text))).toEqual([['dinner was great'], ['Dinner on Friday?']]);
    expect((await alice.s.searchMessages('北京'))[0]!.hits[0]!.text).toBe('明天在北京见');
    expect(await alice.s.searchMessages('北京', alice.chat('carol')!.key)).toEqual([]);
    expect(await alice.s.searchMessages('  ')).toEqual([]);

    // The author edits: the old words aren't found any more, the new ones are.
    const id = (await bob.msg(bob.chat('alice'), 'Dinner on Friday?'))!.id;
    await bob.s.editMessage(ab(), id, 'Lunch on Saturday?');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('Lunch on Saturday?'), 'alice has the edit');
    expect((await alice.s.searchMessages('dinner')).map((x) => x.convo.title)).toEqual(['carol']);
    expect((await alice.s.searchMessages('saturday'))[0]!.hits[0]!.m.id).toBe(id);
    // Deleted for everyone: gone from search.
    await bob.s.deleteMessage(ab(), id);
    await w.until(async () => !(await alice.texts(alice.chat('bob'))).includes('Lunch on Saturday?'), 'alice has the delete');
    expect(await alice.s.searchMessages('saturday')).toEqual([]);
    // A new message is found without starting a new search.
    await bob.s.send(ab(), 'saturday works');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('saturday works'), 'alice got it');
    expect((await alice.s.searchMessages('saturday'))[0]!.hits.map((h) => h.text)).toEqual(['saturday works']);
  });

  it('works on the passkey-encrypted browser, and finds nothing while locked', async () => {
    fakePasskeys();
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'the secret plan');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('the secret plan'), 'alice got it');
    expect(await alice.s.setPasskeyLock()).toBe(true);
    expect(alice.s.lockEncrypts).toBe(true);
    expect((await alice.s.searchMessages('secret'))[0]!.hits[0]!.text).toBe('the secret plan');

    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    expect(locked.s.phase).toBe('locked');
    w.requests.length = 0;
    expect(await locked.s.searchMessages('secret')).toEqual([]);
    expect(w.requests).toEqual([]);
    await locked.s.unlockWithPasskey();
    expect((await locked.s.searchMessages('secret'))[0]!.hits[0]!.text).toBe('the secret plan');
  });
});
