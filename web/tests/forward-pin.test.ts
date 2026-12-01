// Forward and pin: a forwarded copy is a new message in the other chat, marked as forwarded; a
// pinned message is pinned for everyone in the chat (both people in a DM, admins in a group); a
// pinned chat stays at the top of the list on all of the account's browsers.
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContent } from 'keyhold/chat';
import { world, type World } from './harness';

let w: World;
afterEach(() => w?.stop());

describe('forward', () => {
  it('a text or a picture forwarded to a DM and a group arrives there marked as forwarded', async () => {
    w = await world();
    const [alice, bob, carol] = [await w.browser('alice'), await w.browser('bob'), await w.browser('carol')];
    for (const b of [alice, bob, carol]) await b.setup();
    await w.dm(alice, bob);
    await w.dm(alice, carol);
    await alice.s.createGroup('Hikers', ['carol']);
    await w.until(() => !!carol.inviteFrom('alice'), 'carol is invited');
    await carol.s.acceptInvite(carol.inviteFrom('alice')!.key);
    await w.until(() => !!carol.chat('Hikers')?.live && !!alice.chat('Hikers')?.live, 'carol joined');

    await bob.s.send(bob.chat('alice')!.live!, 'trail opens at 7');
    await bob.s.sendFiles(bob.chat('alice')!.live!, [new File([new Uint8Array([1, 2, 3, 4])], 'map.png', { type: 'image/png' })], 'the map');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'the map')), 'alice got both');
    const text = (await alice.msg(alice.chat('bob'), 'trail opens at 7'))!;
    const pic = (await alice.msg(alice.chat('bob'), 'the map'))!;

    // Only chats she can write in now are offered: both DMs (carol joined) and the group.
    expect(alice.s.forwardTargets().map((c) => c.title).sort()).toEqual(['Hikers', 'bob', 'carol']);
    const to = [alice.chat('carol')!.live!, alice.chat('Hikers')!.live!];
    await alice.s.forward(text, alice.chat('bob')!.live, to);
    await alice.s.forward(pic, alice.chat('bob')!.live, to);

    for (const c of ['alice', 'Hikers']) {
      await w.until(async () => !!(await carol.msg(carol.chat(c), 'the map')), `carol got the picture in ${c}`);
      const t = (await carol.msg(carol.chat(c), 'trail opens at 7'))!;
      const p = (await carol.msg(carol.chat(c), 'the map'))!;
      // A new message from alice, marked as forwarded; who wrote the original isn't said.
      expect(t).toMatchObject({ from: 'github:alice', fwd: true, kind: 'text' });
      expect(p).toMatchObject({ from: 'github:alice', fwd: true, kind: 'attachment' });
      expect(p.file!.name).toBe('map.png');
      // The picture was uploaded again into this chat's repo, under its own key.
      expect(p.file!.ref).not.toBe(pic.file!.ref);
      const g = carol.chat(c)!.live!;
      expect([...new Uint8Array(await (await carol.s.fetchFile(g, p.file!)).arrayBuffer())]).toEqual([1, 2, 3, 4]);
    }
    // Alice's own copies carry the mark too, and the original stays as it was.
    expect((await alice.msg(alice.chat('carol'), 'trail opens at 7'))!.fwd).toBe(true);
    expect((await alice.msg(alice.chat('bob'), 'trail opens at 7'))!.fwd).toBeFalsy();
    await w.checkConverged();
  });
});

describe('pin', () => {
  it('in a DM either person pins and unpins a message for both; the newest change wins', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'address: 5 Elm St');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'address: 5 Elm St')), 'alice got it');
    const ref = (await alice.msg(alice.chat('bob'), 'address: 5 Elm St'))!.id;

    await alice.s.pinMessage(alice.chat('bob')!.live!, ref, true);
    expect(alice.s.pinning.get(`${alice.chat('bob')!.live!.id}/${ref}`)).toBe(true); // shows at once
    for (const [b, c] of [[alice, 'bob'], [bob, 'alice']] as const) {
      await w.until(async () => !!(await b.messages(b.chat(c))).find((m) => m.id === ref)?.pinned, `${b.login} sees it pinned`);
      expect((await b.messages(b.chat(c))).find((m) => m.id === ref)!.pinned!.by).toBe('github:alice');
    }
    expect(await bob.notes(bob.chat('alice'))).toContain('@alice pinned a message');
    expect(await alice.notes(alice.chat('bob'))).toContain('You pinned a message');

    // Bob takes it off.
    await bob.s.pinMessage(bob.chat('alice')!.live!, ref, false);
    await w.until(async () => !(await alice.messages(alice.chat('bob'))).find((m) => m.id === ref)?.pinned, 'alice sees it unpinned');

    // An older pin delivered again doesn't bring it back.
    const cur = (await alice.messages(alice.chat('bob'))).find((m) => m.id === ref)!;
    const old = { v: 1, id: 'old-pin', ts: cur.pinAt! - 1000, t: 'pin', ref, on: true };
    await (alice.s as unknown as { onMessage: (g: unknown, m: unknown) => Promise<void> }).onMessage(alice.chat('bob')!.live!, { message: old, from: { address: 'github:bob', fingerprint: cur.fromFp, deviceId: cur.fromDevice } });
    expect((await alice.messages(alice.chat('bob'))).find((m) => m.id === ref)!.pinned).toBeUndefined();
  });

  it('in a group only admins pin; a deleted message drops out', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await alice.s.createGroup('Club', ['bob']);
    await w.until(() => !!bob.inviteFrom('alice'), 'bob is invited');
    await bob.s.acceptInvite(bob.inviteFrom('alice')!.key);
    await w.until(() => !!bob.chat('Club')?.live && !!alice.chat('Club')?.live, 'bob joined');
    await w.until(() => alice.chat('Club')!.live!.members().filter((m) => !m.pending).length === 2, 'alice sees bob');

    const gb = bob.chat('Club')!.live!;
    await bob.s.send(gb, 'meeting on friday');
    await w.until(async () => !!(await alice.msg(alice.chat('Club'), 'meeting on friday')), 'alice got it');
    const ref = (await alice.msg(alice.chat('Club'), 'meeting on friday'))!.id;
    expect(alice.s.canPin(alice.chat('Club')!.live)).toBe(true);
    expect(bob.s.canPin(gb)).toBe(false);

    // Bob (not an admin) sends a pin anyway: nobody takes it.
    await gb.send({ t: 'pin', ref, on: true } as AppContent);
    await w.rounds(3);
    for (const [b, c] of [[alice, 'Club'], [bob, 'Club']] as const) expect((await b.messages(b.chat(c))).find((m) => m.id === ref)!.pinned).toBeUndefined();

    // Alice (the admin) can.
    await alice.s.pinMessage(alice.chat('Club')!.live!, ref, true);
    await w.until(async () => !!(await bob.messages(bob.chat('Club'))).find((m) => m.id === ref)?.pinned, 'bob sees it pinned');

    // Bob deletes his message: it isn't pinned any more anywhere it matters (deleted messages aren't shown).
    await bob.s.deleteMessage(gb, ref);
    await w.until(async () => !!(await alice.messages(alice.chat('Club'))).find((m) => m.id === ref)?.deleted, 'alice sees the delete');
    await alice.s.pinMessage(alice.chat('Club')!.live!, ref, true).catch(() => undefined);
    await w.rounds(2);
    expect((await alice.messages(alice.chat('Club'))).find((m) => m.id === ref)!.body).toBeUndefined();
  });
});

describe('pinned chats', () => {
  it('a pinned chat goes to the top of the list, on the account’s other browsers too', async () => {
    w = await world();
    const [alice, bob, carol] = [await w.browser('alice'), await w.browser('bob'), await w.browser('carol')];
    const code = await alice.setup();
    await bob.setup();
    await carol.setup();
    await w.dm(alice, bob);
    await w.dm(alice, carol);
    const alice2 = await w.browser('alice');
    await alice2.restore(code);
    await w.until(() => !!alice2.chat('bob')?.live && !!alice2.chat('carol')?.live, 'alice2 has both chats');

    // Carol wrote last, so she is on top, until alice pins bob.
    await carol.s.send(carol.chat('alice')!.live!, 'hi');
    await w.until(() => alice.chats()[0]?.title === 'carol', 'carol on top');
    await alice.s.pinChat(alice.chat('bob')!.key, true);
    expect(alice.chats().map((c) => [c.title, !!c.pinned])).toEqual([['bob', true], ['carol', false]]);
    await w.until(() => alice2.chats()[0]?.title === 'bob' && !!alice2.chat('bob')!.pinned, 'pinned on her other browser');

    // Unpinned on the other browser: both follow, and a reload keeps it.
    await alice2.s.pinChat(alice2.chat('bob')!.key, false);
    await w.until(() => !alice.chat('bob')!.pinned, 'unpinned on the first browser');
    await w.until(async () => !!(await carol.msg(carol.chat('alice'), 'hi')), 'settled');
    const again = await w.reopen(alice);
    await w.until(() => !!again.chat('bob'), 'reopened');
    expect(again.chat('bob')!.pinned).toBeFalsy();
  });
});
