// Message history backup: a new browser of the account (or the app on a new address) gets the
// chat's earlier messages from the encrypted backup in the home repo; deletes reach it too.
import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './harness';

let w: World;
afterEach(() => w?.stop());

describe('history backup', () => {
  it('a new browser gets the earlier messages, deleted ones stay deleted, and no "earlier messages elsewhere"', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    const code = await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    const room = bob.chat('alice')!.live!;
    await bob.s.send(room, 'one');
    await alice.s.send(alice.chat('bob')!.live!, 'two');
    await bob.s.send(room, 'three');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).length === 3, 'alice got all');
    const three = await bob.msg(bob.chat('alice'), 'three');
    await bob.s.deleteMessage(room, three!.id);
    await w.until(async () => (await alice.texts(alice.chat('bob'))).length === 2, 'alice saw the delete');
    await w.rounds(2);

    const alice2 = await w.browser('alice');
    await alice2.restore(code);
    await w.until(async () => !!alice2.chat('bob')?.live && (await alice2.texts(alice2.chat('bob'))).length === 2, 'alice2 has the history');
    expect(await alice2.texts(alice2.chat('bob'))).toEqual(['one', 'two']);
    expect((await alice2.msg(alice2.chat('bob'), 'two'))!.mine).toBe(true);
    expect(alice2.chat('bob')!.rooms[0]!.joinedAt).toBeUndefined();
    // New messages keep arriving the usual way.
    await bob.s.send(room, 'four');
    await w.until(async () => (await alice2.texts(alice2.chat('bob'))).includes('four'), 'alice2 gets new ones');
    // (No checkConverged: it would expect the deleted "three" everywhere.)
  });

  it('Delete chat clears the backup: a browser added later gets nothing from before', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    const code = await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'secret');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('secret'), 'alice got it');
    await w.rounds(2);
    await alice.s.deleteHistory(alice.chat('bob')!.key);
    alice.cleared.set(alice.chat('bob')!.key, Date.now());
    await w.rounds(2);

    const alice2 = await w.browser('alice');
    await alice2.restore(code);
    await w.until(() => !!alice2.chat('bob')?.live, 'alice2 joined');
    await w.rounds(2);
    expect(await alice2.texts(alice2.chat('bob'))).toEqual([]);
    // The first browser doesn't get it back either (a repeat delivered after the new browser joined).
    expect(await alice.texts(alice.chat('bob'))).toEqual([]);
    // And the backup no longer holds it (not just hidden by the delete mark).
    const alice3 = await w.browser('alice');
    await alice3.restore(code);
    await w.rounds(2);
    expect(JSON.stringify([...(alice3.s as unknown as { histHave: Map<string, Map<string, unknown>> }).histHave.values()].flatMap((m) => [...m.keys()]))).toBe("[]");
  });

  it("reloading doesn't write the backup again", async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'hello');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('hello'), 'alice got it');
    await w.rounds(3);
    const from = w.requests.length;
    await w.reopen(alice);
    await w.rounds(2);
    const puts = w.requests.slice(from).filter((r) => r.method === 'PUT' && r.url.includes('alice/chat-home/contents/items/'));
    expect(puts).toEqual([]);
  });

  it('a message reaches the backup once, not once per browser of the account', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    const code = await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    const alice2 = await w.browser('alice');
    await alice2.restore(code);
    await w.until(() => !!alice2.chat('bob')?.live, 'alice2 joined');
    await w.rounds(3);
    const from = w.requests.length;
    for (let i = 0; i < 6; i++) {
      await bob.s.send(bob.chat('alice')!.live!, `m${i}`);
      await w.rounds(1);
    }
    await w.rounds(3);
    for (const b of [alice, alice2]) expect(await b.texts(b.chat('bob'))).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    // Each round brings one message, and only one of alice's browsers writes it (the other has
    // read that write first). Before, both did: up to twice as many commits in the home repo.
    const puts = w.requests.slice(from).filter((r) => r.method === 'PUT' && r.url.includes('/alice/chat-home/contents/items/'));
    expect(puts.length).toBeLessThanOrEqual(6);
  });

  it('a received message waits a while before it is backed up; a deletion goes at once', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'hi');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('hi'), 'alice got it');
    type Q = Map<string, { due: number; m: unknown }>;
    const s = alice.s as unknown as { histQueue: Q; histAll: boolean; drainHistory(): Promise<void>; backupMsg(m: unknown): void };
    const msg = (await alice.msg(alice.chat('bob'), 'hi'))!;
    s.histAll = false; // as between the timed steps (syncNow writes everything at once)
    s.histQueue.clear();
    s.backupMsg({ ...msg, reactions: { '👍': [alice.s.address] } });
    const k = [...s.histQueue.keys()].find((x) => x.endsWith(msg.id));
    expect(s.histQueue.get(k!)!.due).toBeGreaterThan(Date.now() + 1000);
    await s.drainHistory();
    expect(s.histQueue.has(k!)).toBe(true); // not due yet: not written
    s.backupMsg({ ...msg, deleted: true, body: undefined });
    await s.drainHistory();
    expect(s.histQueue.has(k!)).toBe(false); // the delete went into the store's queue now
  });
});
