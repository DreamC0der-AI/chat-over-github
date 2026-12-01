// Replies and edits: a reply carries the id of the message it answers (text or picture); only
// the author can change a message's text, every browser checks that, and an edit delivered
// again never brings back older text.
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContent } from 'keyhold/chat';
import { world, type World } from './harness';

let w: World;
const said = async (b: Awaited<ReturnType<World['browser']>>, c: string) => (await b.messages(b.chat(c))).filter((m) => m.kind !== 'system');
afterEach(() => w?.stop());

describe('reply and edit', () => {
  it('a reply (text or picture) arrives with the message it answers', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    await bob.s.send(bob.chat('alice')!.live!, 'lunch?');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'lunch?')), 'alice got it');
    const ref = (await alice.msg(alice.chat('bob'), 'lunch?'))!.id;
    const g = alice.chat('bob')!.live!;
    await alice.s.send(g, 'yes!', ref);
    await alice.s.sendFiles(g, [new File([new Uint8Array([1, 2, 3])], 'menu.png', { type: 'image/png' })], undefined, ref);
    await w.until(async () => (await said(bob, 'alice')).length === 3, 'bob got both replies');
    const [, text, pic] = await said(bob, 'alice');
    expect(text).toMatchObject({ body: 'yes!', reply: ref });
    expect(pic).toMatchObject({ kind: 'attachment', reply: ref });
    // Alice's own copies carry it too.
    expect((await alice.msg(alice.chat('bob'), 'yes!'))!.reply).toBe(ref);
    await w.checkConverged();
  });

  it('the author edits for everyone, also from another browser; the chat list shows the new text', async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    const code = await bob.setup();
    await w.dm(alice, bob);
    const bob2 = await w.browser('bob');
    await bob2.restore(code);
    await w.until(() => !!bob2.chat('alice')?.live, 'bob2 joined');
    await bob.s.send(bob.chat('alice')!.live!, 'see you at 5');
    await w.until(async () => !!(await alice.msg(alice.chat('bob'), 'see you at 5')) && !!(await bob2.msg(bob2.chat('alice'), 'see you at 5')), 'everyone has it');
    const ref = (await bob.msg(bob.chat('alice'), 'see you at 5'))!.id;

    await bob.s.editMessage(bob.chat('alice')!.live!, ref, 'see you at 6');
    expect(bob.s.editing.get(`${bob.chat('alice')!.live!.id}/${ref}`)?.body).toBe('see you at 6'); // shows at once
    for (const [b, c, who] of [[alice, 'bob', 'alice'], [bob, 'alice', 'bob'], [bob2, 'alice', 'bob2']] as const) {
      await w.until(async () => (await b.messages(b.chat(c))).find((m) => m.id === ref)?.body === 'see you at 6', `${who} sees the edit`);
      expect((await b.messages(b.chat(c))).find((m) => m.id === ref)!.edited).toBe(true);
    }
    await w.until(() => alice.chat('bob')!.lastText === 'see you at 6', "alice's chat list shows it");

    // From his other browser, again.
    await bob2.s.editMessage(bob2.chat('alice')!.live!, ref, 'see you at 7');
    await w.until(async () => (await alice.messages(alice.chat('bob'))).find((m) => m.id === ref)?.body === 'see you at 7', 'alice sees the second edit');
    // (No checkConverged: it looks for the text as first sent.)
  });

  it("nobody can edit someone else's message, a picture, or a deleted one; a repeated edit is ignored", async () => {
    w = await world();
    const [alice, bob] = [await w.browser('alice'), await w.browser('bob')];
    await alice.setup();
    await bob.setup();
    await w.dm(alice, bob);
    const gb = bob.chat('alice')!.live!;
    await bob.s.send(gb, 'original');
    await bob.s.sendFiles(gb, [new File([new Uint8Array([9])], 'p.png', { type: 'image/png' })], 'a caption');
    await bob.s.send(gb, 'to delete');
    await w.until(async () => (await said(alice, 'bob')).length === 3, 'alice got all');
    const [orig, pic, gone] = await said(alice, 'bob');
    await bob.s.deleteMessage(gb, gone!.id);
    await w.until(async () => !!(await alice.messages(alice.chat('bob'))).find((m) => m.id === gone!.id)?.deleted, 'alice sees the delete');

    // Alice sends edits of Bob's message: neither browser takes them.
    const ga = alice.chat('bob')!.live!;
    await ga.send({ t: 'edit', ref: orig!.id, body: 'forged' } as AppContent);
    // Bob edits his picture's caption and his deleted message: ignored too.
    await gb.send({ t: 'edit', ref: pic!.id, body: 'not a caption edit' } as AppContent);
    await gb.send({ t: 'edit', ref: gone!.id, body: 'back from the dead' } as AppContent);
    await w.rounds(3);
    for (const [b, c] of [[alice, 'bob'], [bob, 'alice']] as const) {
      const ms = await b.messages(b.chat(c));
      expect(ms.find((m) => m.id === orig!.id)).toMatchObject({ body: 'original' });
      expect(ms.find((m) => m.id === orig!.id)!.edited).toBeFalsy();
      expect(ms.find((m) => m.id === pic!.id)).toMatchObject({ caption: 'a caption' });
      expect(ms.find((m) => m.id === pic!.id)!.body).toBeUndefined();
      expect(ms.find((m) => m.id === gone!.id)).toMatchObject({ deleted: true });
      expect(ms.find((m) => m.id === gone!.id)!.body).toBeUndefined();
    }

    // Two edits in a row: the later one stays, even if the first is delivered again.
    await bob.s.editMessage(gb, orig!.id, 'first edit');
    await bob.s.editMessage(gb, orig!.id, 'second edit');
    await w.until(async () => (await alice.messages(alice.chat('bob'))).find((m) => m.id === orig!.id)?.body === 'second edit', 'alice sees the second edit');
    const rec = (await alice.messages(alice.chat('bob'))).find((m) => m.id === orig!.id)!;
    expect(rec.editIds).toHaveLength(2);
    const again = { v: 1, id: rec.editIds![0]!, ts: Date.now(), t: 'edit', ref: orig!.id, body: 'first edit' };
    await (alice.s as unknown as { onMessage: (g: unknown, m: unknown) => Promise<void> }).onMessage(ga, { message: again, from: { address: 'github:bob', fingerprint: orig!.fromFp, deviceId: orig!.fromDevice } });
    expect((await alice.messages(alice.chat('bob'))).find((m) => m.id === orig!.id)!.body).toBe('second edit');
  });
});
