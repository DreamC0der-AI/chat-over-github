// New-message alerts: what the app tells the notifier (notify.ts) when a message comes while
// nobody is looking at it, and the locked app's bare "something new".
import { afterEach, describe, expect, it } from 'vitest';
import { world, type Browser, type World } from './harness';
import type { Arrival } from '../src/lib/session';

let w: World;
afterEach(() => w?.stop());

/** Whether the person looks at this browser's tab, and what it was told. */
function watch(b: Browser, looking = false) {
  const seen: Arrival[] = [];
  const env = (b.s as unknown as { env: { looking?: () => boolean } }).env;
  const state = { looking, seen };
  env.looking = () => state.looking;
  b.s.onArrival = (a) => seen.push(a);
  return state;
}

async function pair() {
  w = await world();
  const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
  const code = await alice.setup();
  await bob.setup();
  await w.dm(alice, bob);
  return { alice, bob, code };
}

describe('new-message alerts', () => {
  it('tells of a message from someone else while away, not while looking, and not of our own', async () => {
    const { alice, bob, code } = await pair();
    const a = watch(alice, true);
    await bob.s.send(bob.chat('alice')!.live!, 'seen on screen');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('seen on screen'), 'alice got it');
    expect(a.seen).toEqual([]);

    a.looking = false;
    await bob.s.send(bob.chat('alice')!.live!, 'while away');
    await w.until(() => a.seen.length > 0, 'alice was told');
    expect(a.seen).toEqual([expect.objectContaining({ locked: false, title: '@bob', dm: true, from: 'bob', text: 'while away' })]);
    expect(alice.s.newCount).toBe(2);

    // Alice's own message from another browser is no news to her.
    const other = await w.browser('alice');
    await other.restore(code);
    await w.until(() => !!other.chat('bob')?.live, 'the other browser has the chat');
    await other.s.send(other.chat('bob')!.live!, 'from my phone');
    await w.until(async () => (await alice.texts(alice.chat('bob'))).includes('from my phone'), 'alice has it');
    expect(a.seen).toHaveLength(1);
  });

  it('the open chat counts what came while the tab was away, until the person looks again', async () => {
    const { alice, bob } = await pair();
    const a = watch(alice, false);
    alice.s.setActive(alice.chat('bob')!.key);
    await bob.s.send(bob.chat('alice')!.live!, 'one');
    await w.until(() => a.seen.length === 1, 'alice was told');
    expect(alice.chat('bob')!.unread).toBe(0);
    expect(alice.s.newCount).toBe(1);
    a.looking = true;
    alice.s.backInView();
    expect(alice.s.newCount).toBe(0);
  });

  it('what a reload catches up on is not news', async () => {
    const { alice, bob } = await pair();
    alice.s.stop();
    await bob.s.send(bob.chat('alice')!.live!, 'while closed');
    await w.rounds(1);
    const again = await w.reopen(alice);
    const a = watch(again, false);
    await w.until(async () => (await again.texts(again.chat('bob'))).includes('while closed'), 'caught up');
    expect(a.seen).toEqual([]);
  });

  it('opened with no connection: what it catches up on once back online is not news', async () => {
    const { alice, bob } = await pair();
    alice.s.stop();
    await bob.s.send(bob.chat('alice')!.live!, 'while closed');
    await w.rounds(1);
    // The app opens from its stored copy with the network down: the first sync steps fail.
    w.offline = true;
    const again = await w.reopen(alice);
    const a = watch(again, false);
    await w.rounds(2);
    w.offline = false;
    await w.until(async () => (await again.texts(again.chat('bob'))).includes('while closed'), 'caught up');
    expect(a.seen).toEqual([]);
    // From then on, new messages are news again.
    await bob.s.send(bob.chat('alice')!.live!, 'now');
    await w.until(() => a.seen.length > 0, 'alice was told');
    expect(a.seen).toEqual([expect.objectContaining({ text: 'now' })]);
  });

  it('locked: only "something new" for someone else’s message, nothing for our own', async () => {
    const { alice, bob, code } = await pair();
    const other = await w.browser('alice');
    await other.restore(code);
    await w.until(() => !!other.chat('bob')?.live, 'the other browser has the chat');
    await alice.s.setPinLock('1234');
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    expect(locked.s.phase).toBe('locked');
    const a = watch(locked, false);
    await w.rounds(2);
    expect(locked.s.lockedNew).toBe(false);

    await other.s.send(other.chat('bob')!.live!, 'from my phone');
    await w.rounds(2);
    expect(locked.s.lockedNew).toBe(false);
    expect(a.seen).toEqual([]);

    await bob.s.send(bob.chat('alice')!.live!, 'are you there?');
    await w.until(() => locked.s.lockedNew, 'the locked app noticed');
    expect(a.seen).toEqual([{ locked: true }]);

    await locked.s.unlockWithPin('1234');
    expect(locked.s.phase).toBe('ready');
    expect(locked.s.lockedNew).toBe(false);
  });
});
