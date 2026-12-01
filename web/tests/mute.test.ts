// Muting a chat: no alerts, sound or tab count for it (the chat list still counts), on every
// browser of the account, also while locked; in a group, @mentions of me can still get through.
import { afterEach, describe, expect, it } from 'vitest';
import { world, type Browser, type World } from './harness';
import { mentionsLogin, type Arrival } from '../src/lib/session';

let w: World;
afterEach(() => w?.stop());

function watch(b: Browser) {
  const seen: Arrival[] = [];
  (b.s as unknown as { env: { looking?: () => boolean } }).env.looking = () => false;
  b.s.onArrival = (a) => seen.push(a);
  return seen;
}

async function pair() {
  w = await world();
  const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
  const code = await alice.setup();
  await bob.setup();
  await w.dm(alice, bob);
  return { alice, bob, code };
}

const has = (b: Browser, chat: string, text: string) => async () => (await b.texts(b.chat(chat))).includes(text);

describe('mute', () => {
  it('a muted DM counts in the chat list only, and unmuting brings alerts back', async () => {
    const { alice, bob } = await pair();
    const seen = watch(alice);
    const key = alice.chat('bob')!.key;
    await alice.s.setMute(key, { until: 0, mentions: false });
    expect(alice.chat('bob')!.muted).toEqual({ until: 0, mentions: false });

    await bob.s.send(bob.chat('alice')!.live!, 'quiet one');
    await w.until(has(alice, 'bob', 'quiet one'), 'alice got it');
    expect(seen).toEqual([]);
    expect(alice.chat('bob')!.unread).toBe(1);
    expect(alice.s.newCount).toBe(0);

    await alice.s.setMute(key, undefined);
    expect(alice.chat('bob')!.muted).toBeUndefined();
    expect(alice.s.newCount).toBe(1);
    await bob.s.send(bob.chat('alice')!.live!, 'loud one');
    await w.until(() => seen.length === 1, 'alice was told');
    expect(seen[0]).toMatchObject({ text: 'loud one' });
  });

  it('a timed mute ends by itself', async () => {
    const { alice, bob } = await pair();
    const seen = watch(alice);
    const key = alice.chat('bob')!.key;
    await alice.s.setMute(key, { until: Date.now() + 60_000, mentions: false });
    expect(alice.chat('bob')!.muted).toBeTruthy();
    await alice.s.setMute(key, { until: Date.now() - 1, mentions: false });
    expect(alice.chat('bob')!.muted).toBeUndefined();
    await bob.s.send(bob.chat('alice')!.live!, 'after the mute');
    await w.until(() => seen.length === 1, 'alice was told');
  });

  it('in a muted group, an @mention of me still notifies and counts', async () => {
    w = await world();
    const [alice, bob, carol] = [await w.browser('alice'), await w.browser('bob'), await w.browser('carol')];
    for (const b of [alice, bob, carol]) await b.setup();
    await alice.s.createGroup('Busy group', ['bob', 'carol']);
    await w.until(() => !!bob.inviteFrom('alice') && !!carol.inviteFrom('alice'), 'invited');
    for (const b of [bob, carol]) await b.s.acceptInvite(b.inviteFrom('alice')!.key);
    await w.until(() => !!bob.chat('Busy group')?.live && !!carol.chat('Busy group')?.live, 'joined');
    const seen = watch(alice);
    await alice.s.setMute(alice.chat('Busy group')!.key, { until: 0, mentions: true });

    await bob.s.send(bob.chat('Busy group')!.live!, 'chatter');
    await w.until(has(alice, 'Busy group', 'chatter'), 'alice got the chatter');
    expect(seen).toEqual([]);
    expect(alice.s.newCount).toBe(0);
    expect(alice.chat('Busy group')!.mentions).toBeUndefined();

    await carol.s.send(carol.chat('Busy group')!.live!, '@Alice can you look?');
    await w.until(() => seen.length === 1, 'the mention got through');
    expect(seen[0]).toMatchObject({ from: 'carol', text: '@Alice can you look?' });
    expect(alice.chat('Busy group')!.unread).toBe(2);
    expect(alice.chat('Busy group')!.mentions).toBe(1);
    expect(alice.s.newCount).toBe(1);

    // Reading the chat clears it.
    alice.s.setActive(alice.chat('Busy group')!.key);
    await w.until(() => alice.chat('Busy group')!.unread === 0, 'read');
    expect(alice.chat('Busy group')!.mentions).toBeUndefined();
    expect(alice.s.newCount).toBe(0);
    // Let the read mark's write finish: one still on its way after stop() would land in the next
    // test's mock GitHub (fetch is global) and break alice's synced store there.
    await w.rounds(3);
  });

  it('syncs to the account’s other browsers', async () => {
    const { alice, code } = await pair();
    const other = await w.browser('alice');
    await other.restore(code);
    await w.until(() => !!other.chat('bob'), 'the other browser has the chat');
    await alice.s.setMute(alice.chat('bob')!.key, { until: 0, mentions: false });
    await w.until(() => !!other.chat('bob')?.muted, 'muted there too');
    await other.s.setMute(other.chat('bob')!.key, undefined);
    await w.until(() => !alice.chat('bob')?.muted, 'unmuted here too');
  });

  it('locked: a muted chat doesn’t raise "something new"', async () => {
    const { alice, bob } = await pair();
    await alice.s.setMute(alice.chat('bob')!.key, { until: 0, mentions: false });
    await alice.s.setPinLock('1234');
    await alice.s.lockNow();
    const locked = await w.reopen(alice);
    expect(locked.s.phase).toBe('locked');
    await w.rounds(2);
    await bob.s.send(bob.chat('alice')!.live!, 'shh');
    await w.rounds(4);
    expect(locked.s.lockedNew).toBe(false);
  });

  it('finds @mentions the way the chat shows @names', () => {
    expect(mentionsLogin('hi @alice', 'alice')).toBe(true);
    expect(mentionsLogin('@ALICE, look', 'alice')).toBe(true);
    expect(mentionsLogin('@alice-b here', 'alice')).toBe(false);
    expect(mentionsLogin('mail alice@alice.com', 'alice')).toBe(false);
    expect(mentionsLogin('hi alice', 'alice')).toBe(false);
  });
});
