// Mute, forward and pin together, and with what came before them (reloads, new browsers, the lock,
// a DM that moves to a new room).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { world, type Browser, type World } from './harness';
import type { Arrival } from '../src/lib/session';

let w: World;
afterEach(() => w?.stop());

function watch(b: Browser) {
  const seen: Arrival[] = [];
  (b.s as unknown as { env: { looking?: () => boolean } }).env.looking = () => false;
  b.s.onArrival = (a) => seen.push(a);
  return seen;
}

describe('mute with what came before', () => {
  it('a muted group’s @mention count stays after a reload', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await alice.s.createGroup('Busy', ['bob']);
    await w.until(() => !!bob.inviteFrom('alice'), 'invited');
    await bob.s.acceptInvite(bob.inviteFrom('alice')!.key);
    await w.until(() => !!bob.chat('Busy')?.live && !!alice.chat('Busy')?.live, 'joined');
    await alice.s.setMute(alice.chat('Busy')!.key, { until: 0, mentions: true });
    await bob.s.send(bob.chat('Busy')!.live!, 'chatter');
    await bob.s.send(bob.chat('Busy')!.live!, '@alice look');
    await w.until(() => alice.chat('Busy')!.unread === 2, 'alice got both');
    expect(alice.chat('Busy')!.mentions).toBe(1);
    expect(alice.s.newCount).toBe(1);
    await w.rounds(3);

    const again = await w.reopen(alice);
    await w.until(() => !!again.chat('Busy'), 'reopened');
    expect(again.chat('Busy')!.unread).toBe(2);
    expect(again.chat('Busy')!.mentions).toBe(1);
    expect(again.s.newCount).toBe(1);
  });

  it('a muted DM that moves to a new room stays quiet on the lock screen, after a plain reload too', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    const key = alice.chat('bob')!.key;
    await alice.s.setMute(key, { until: 0, mentions: false });
    await alice.s.setPinLock('1234');
    // Alice closes the chat and bob starts a new one: same conversation, new room.
    const old = alice.chat('bob')!.live!;
    await alice.s.closeChat(old);
    await w.until(() => !bob.chat('alice')?.live && !alice.chat('bob')?.live, 'closed for both');
    await bob.s.startDm('alice');
    await w.until(() => !!alice.inviteFrom('bob'), 'alice is invited again');
    await alice.s.acceptInvite(alice.inviteFrom('bob')!.key);
    await w.until(() => !!alice.chat('bob')?.live && !!bob.chat('alice')?.live && bob.chat('alice')!.live!.id !== old.id, 'new room');
    expect(alice.chat('bob')!.key).toBe(key);
    expect(alice.chat('bob')!.muted).toBeTruthy();
    await w.rounds(3);
    // The tab is closed without locking first (a phone drops it) and opened again past the lock
    // time: it opens locked.
    const real = Date.now.bind(Date);
    const later = vi.spyOn(Date, 'now').mockImplementation(() => real() + 11 * 60_000);
    try {
      const locked = await w.reopen(alice);
      expect(locked.s.phase).toBe('locked');
      await w.rounds(2);
      await bob.s.send(bob.chat('alice')!.live!, 'shh');
      await w.rounds(4);
      expect(locked.s.lockedNew).toBe(false);
    } finally {
      later.mockRestore();
    }
  });
});

describe('pin with what came before', () => {
  it('a pinned message stays pinned after a reload and on a new browser', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    const code = await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'door code 4411');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'door code 4411')), 'alice got it');
    const ref = (await alice.msg(alice.chat('bob'), 'door code 4411'))!.id;
    await alice.s.pinMessage(alice.chat('bob')!.live!, ref, true);
    await w.until(async () => !!(await bob.messages(bob.chat('alice'))).find((m) => m.id === ref)?.pinned, 'pinned for bob');
    await w.rounds(3);

    const again = await w.reopen(alice);
    await w.until(() => !!again.chat('bob'), 'reopened');
    expect((await again.messages(again.chat('bob'))).find((m) => m.id === ref)?.pinned).toBeTruthy();

    const other = await w.browser('alice');
    await other.restore(code);
    await w.until(async () => !!(await other.messages(other.chat('bob'))).find((m) => m.id === ref)?.pinned, 'pinned on a new browser');
    await w.rounds(3);
  });

  it('an edited pinned message shows its new text; search finds forwarded copies; Delete chat drops pins', async () => {
    w = await world();
    const [alice, bob, carol] = [await w.browser('alice'), await w.browser('bob'), await w.browser('carol')];
    for (const b of [alice, bob, carol]) await b.setup();
    await w.dm(alice, bob);
    await w.dm(alice, carol);
    const gb = bob.chat('alice')!.live!;
    await bob.s.send(gb, 'meet at noon');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'meet at noon')), 'alice got it');
    const ref = (await alice.msg(alice.chat('bob'), 'meet at noon'))!.id;
    await alice.s.pinMessage(alice.chat('bob')!.live!, ref, true);
    await w.until(async () => !!(await bob.messages(bob.chat('alice'))).find((m) => m.id === ref)?.pinned, 'pinned for bob');
    await bob.s.editMessage(gb, ref, 'meet at one');
    await w.until(async () => (await alice.messages(alice.chat('bob'))).find((m) => m.id === ref)?.body === 'meet at one', 'edit arrived');
    expect((await alice.messages(alice.chat('bob'))).find((m) => m.id === ref)!.pinned).toBeTruthy();

    // Forwarded to carol: search finds the copy there.
    const m = (await alice.messages(alice.chat('bob'))).find((x) => x.id === ref)!;
    await alice.s.forward(m, alice.chat('bob')!.live, [alice.chat('carol')!.live!]);
    await w.until(async () => !!(await carol.msg(carol.chat('alice'), 'meet at one')), 'carol got the copy');
    const hits = await carol.s.searchMessages('meet at');
    expect(hits.some((h) => h.convo.key === carol.chat('alice')!.key)).toBe(true);

    // Alice deletes the chat with bob (her own history): no pin left there.
    await alice.s.deleteHistory(alice.chat('bob')!.key);
    await w.until(async () => !(await alice.messages(alice.chat('bob'))).some((x) => x.pinned), 'pins gone with the history');
    await w.rounds(3);
  });
});

describe('a bad pin from a member', () => {
  it('a pin, edit, delete or reaction with a strange ref doesn’t stop the chat', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    const gb = bob.chat('alice')!.live!;
    for (const t of ['pin', 'edit', 'delete', 'react']) await gb.send({ t, ref: { x: 1 }, on: true, body: 'x', emoji: '👍' } as never);
    await bob.s.send(gb, 'still here');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('still here'), 'alice still gets messages');
  });
});
