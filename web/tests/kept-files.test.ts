// Pictures sent or opened on a browser are kept there: after a reload (a phone tab the system
// discarded) they show without downloading them again, even offline. Deleting the message or the
// chat forgets them too.
import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './harness';

let w: World;
afterEach(() => w?.stop());

const bytes = async (b: Blob) => [...new Uint8Array(await b.arrayBuffer())];
const settle = () => new Promise((r) => setTimeout(r, 50));

describe('kept pictures', () => {
  it('a picture sent or viewed shows after a reload with no download', async () => {
    w = await world();
    let [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);

    await alice.s.sendFiles(alice.chat('bob')!.live!, [new File([new Uint8Array([9, 8, 7])], 'cat.jpg', { type: 'image/jpeg' })], 'the cat');
    await w.until(async () => !!(await bob.msg(bob.chat('alice'), 'the cat')), 'bob got the picture');
    const mine = (await alice.msg(alice.chat('bob'), 'the cat'))!;
    const theirs = (await bob.msg(bob.chat('alice'), 'the cat'))!;
    expect(await bytes(await bob.s.fetchFile(bob.chat('alice')!.live!, theirs.file!))).toEqual([9, 8, 7]);
    await settle();
    // The sender's own copy is kept without ever downloading it.
    expect(await alice.s.hasKeptFile(mine.file!.ref)).toBe(true);
    expect(await bob.s.hasKeptFile(theirs.file!.ref)).toBe(true);

    alice = await w.reopen(alice);
    bob = await w.reopen(bob);
    const n = w.requests.length;
    w.offline = true;
    expect(await bytes(await alice.s.fetchFile(alice.chat('bob')!.live!, mine.file!))).toEqual([9, 8, 7]);
    expect(await bytes(await bob.s.fetchFile(bob.chat('alice')!.live!, theirs.file!))).toEqual([9, 8, 7]);
    expect(w.requests.slice(n).filter((r) => r.url.includes(theirs.file!.ref))).toEqual([]);
    w.offline = false;

    // Deleted for everyone: gone from both browsers' stores.
    await alice.s.deleteMessage(alice.chat('bob')!.live!, mine.id);
    await w.until(async () => (await bob.messages(bob.chat('alice'))).some((x) => x.id === theirs.id && x.deleted), 'bob saw the delete');
    await settle();
    expect(await alice.s.hasKeptFile(mine.file!.ref)).toBe(false);
    expect(await bob.s.hasKeptFile(theirs.file!.ref)).toBe(false);
  });

  it('Delete chat forgets the kept pictures of that chat', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await alice.s.sendFiles(alice.chat('bob')!.live!, [new File([new Uint8Array([1, 2])], 'a.png', { type: 'image/png' })], 'pic');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'pic')), 'sent');
    const m = (await alice.msg(alice.chat('bob'), 'pic'))!;
    await settle();
    expect(await alice.s.hasKeptFile(m.file!.ref)).toBe(true);
    await alice.s.deleteHistory(alice.chat('bob')!.key);
    await settle();
    expect(await alice.s.hasKeptFile(m.file!.ref)).toBe(false);
  });
});

describe('kept pictures with the passkey lock', () => {
  it('are stored encrypted as bytes, and move on and off the key', async () => {
    const { IDBFactory } = await import('fake-indexeddb');
    const { Db } = await import('../src/lib/idb');
    const idb = new IDBFactory();
    const db = await Db.open('t', idb);
    const pic = new Uint8Array(3000).map((_, i) => i % 251);
    await db.put('files', pic, 'r1');
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await db.rewriteAll(key);
    const raw = await db.db.transaction('files').objectStore('files').get('r1');
    await new Promise((r) => (raw.onsuccess = r));
    expect(raw.result.$e).toBeInstanceOf(Uint8Array);
    expect(raw.result.$e.length).toBe(3000 + 12 + 16);
    expect([...((await db.get<Uint8Array>('files', 'r1'))!)]).toEqual([...pic]);
    await db.put('files', pic, 'r2');
    db.setKey(undefined);
    await expect(db.get('files', 'r2')).rejects.toThrow('locked');
    db.setKey(key);
    await db.rewriteAll(undefined);
    expect([...((await db.get<Uint8Array>('files', 'r2'))!)]).toEqual([...pic]);
    db.close();
  });
});
