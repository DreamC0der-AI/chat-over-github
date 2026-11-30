// Key forks (audit B6): a member with a modified app splits the group's keys, or someone changes
// the group's history on GitHub. Admins are told and get one button; new browsers of an account
// join only on the branch its other browsers are on.
import { afterEach, describe, expect, it } from 'vitest';
import * as mls from 'ts-mls';
import { ciphersuite, parentExtension, type Group } from 'keyhold/chat';
import { world, type Browser, type World } from './harness';

let w: World;
afterEach(() => w?.stop());

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const hash = async (b: Uint8Array) => b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(b))));
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
type Inner = { state: mls.ClientState; meta: { head?: number; space: string } };

/**
 * What a modified app posts: a step built on `g`'s current one (or on `base`, carrying on its own
 * branch) that nobody can open, with a valid signed GroupInfo. Returns where it went and its state.
 */
async function brokenStep(g: Group, base?: { state: mls.ClientState; at: number }) {
  const cs = await ciphersuite();
  const inner = g as unknown as Inner;
  const raw = await g.chat.provider.orderedLog.read(inner.meta.space, 0);
  const at = base?.at ?? inner.meta.head!;
  const res = await mls.createCommit({ state: base?.state ?? inner.state, cipherSuite: cs }, { extraProposals: [], ratchetTreeExtension: true });
  if (res.commit.wireformat !== 'mls_private_message') throw new Error('expected a private commit');
  const ct = res.commit.privateMessage.ciphertext;
  ct[ct.length - 5]! ^= 0xff;
  const gi = await mls.createGroupInfoWithExternalPubAndRatchetTree(res.newState, [parentExtension({ i: at, h: await hash(raw[at]!) })], cs);
  const i = raw.length;
  const entry = {
    v: 1, i, prev: await hash(raw[i - 1]!), kind: 'commit', epoch: String(res.newState.groupContext.epoch),
    mls: b64(mls.encodeMlsMessage(res.commit)),
    gi: b64(mls.encodeMlsMessage({ wireformat: 'mls_group_info', version: 'mls10', groupInfo: gi })),
  };
  expect(await g.chat.provider.orderedLog.append(inner.meta.space, i, bytes(entry))).toBe('ok');
  return { at: i, state: res.newState };
}

async function hikers() {
  w = await world();
  const [alice, bob, carol] = [await w.browser('alice'), await w.browser('bob'), await w.browser('carol')];
  const code = await alice.setup();
  for (const b of [bob, carol]) await b.setup();
  await alice.s.createGroup('Hikers', ['bob', 'carol']);
  await w.until(() => !!bob.inviteFrom('alice') && !!carol.inviteFrom('alice'), 'both see the invitation');
  for (const b of [bob, carol]) await b.s.acceptInvite(b.inviteFrom('alice')!.key);
  await w.until(() => [alice, bob, carol].every((b) => b.chat('Hikers')?.live?.members().every((m) => !m.pending)), 'all joined');
  await w.rounds(2);
  return { alice, bob, carol, code };
}

const live = (b: Browser) => b.chat('Hikers')!.live!;

describe('key forks', () => {
  it('someone who keeps splitting the keys is named to the admin, who removes them in one go', async () => {
    const { alice, bob, carol } = await hikers();
    const first = await brokenStep(live(carol));
    for (const b of [bob, alice, bob]) await b.sync();
    // A one-off is settled without naming anyone.
    expect(alice.s.forkProblem(live(alice))).toBeUndefined();
    await brokenStep(live(carol), first); // carries on with her branch after alice settled it
    await w.until(() => alice.s.forkProblem(live(alice))?.kind === 'split', 'alice is told', 4);
    const p = alice.s.forkProblem(live(alice));
    expect(p?.kind === 'split' && p.who.address).toBe('github:carol');
    expect(bob.s.forkProblem(live(bob))).toBeUndefined(); // not an admin: nothing to act on
    expect(await alice.notes(alice.chat('Hikers'))).toContain('@carol split this group’s keys');

    await alice.s.removeMember(live(alice), p!.kind === 'split' ? p!.who.fingerprint : '', { ban: true });
    expect(alice.s.forkProblem(live(alice))).toBeUndefined();
    await w.until(() => !live(bob).members().some((m) => m.address === 'github:carol'), 'bob sees carol gone');
    await bob.s.send(live(bob), 'still safe');
    await w.until(async () => (await alice.texts(alice.chat('Hikers'))).includes('still safe'), 'alice reads it');
  });

  it('the step a browser is on syncs to the account, and its new browser joins there', async () => {
    const { alice, bob, code } = await hikers();
    await bob.s.send(live(bob), 'hello');
    await w.until(async () => (await alice.texts(alice.chat('Hikers'))).includes('hello'), 'alice reads it');
    const rec = (b: Browser) => (b.s as unknown as { records: Map<string, { head?: { i: number } }> }).records.get(live(b).id);
    expect(rec(alice)?.head?.i).toBe(live(alice).checkpoint()?.i);

    // alice's new browser joins at (or after) that step: the chat record carried it here.
    // The record went to chat-home with the step it was made at.
    const stored = await (alice.s as unknown as { personal: { get: (c: string, k: string, f: boolean) => Promise<{ head?: { i: number } } | undefined> } }).personal.get('chats', live(alice).id, true);
    expect(stored?.head?.i).toBeGreaterThanOrEqual(0);
    const alice2 = await w.browser('alice');
    await alice2.restore(code);
    await w.until(() => !!alice2.chat('Hikers')?.live, 'the new browser joined');
    expect(rec(alice2)?.head?.i).toBeGreaterThanOrEqual(rec(alice)!.head!.i);
    await bob.s.send(live(bob), 'to both browsers');
    await w.until(async () => (await alice2.texts(alice2.chat('Hikers'))).includes('to both browsers'), 'the new browser reads it');
    await w.checkConverged();
  });
});
