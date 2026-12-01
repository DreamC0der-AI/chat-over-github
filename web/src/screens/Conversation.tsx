import { Fragment, type ChangeEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Group } from 'keyhold/chat';
import { describeError, loginFrom, previewText, type Convo, type MsgRecord, type PeerInfo, type Session } from '../lib/session';
import { EARLIER_ELSEWHERE, endedText } from './Home';
import { ask, Avatar, ErrorFlash, GroupAvatar, go, Hint, Icon, Menu, MenuItem, Notices, SyncDot, timeLabel, toast, useAction } from '../ui';
import { ChatMenu, closeAsk, deleteAsk, mutedLabel } from './ChatMenu';
import { AttachmentView, DraftTray, isImage, Lightbox, PendingAttachment, saveBlob, toDrafts, type Draft, type Viewing } from './Attachments';
import { EmojiRow, MsgPopup, useLongPress, type Anchor } from './MessageMenu';
import { stepLine } from './Progress';
import { PeopleContext, RichText } from './RichText';
import { ContactModal } from './Contacts';
import { dateLocale, t, tPreview, tr, tx, useLang } from '../i18n';
import { ChatSearch } from './Search';
import { ForwardModal } from './Forward';
import { onNav, takeNav, type ChatNav } from './search-nav';

/** Android's chooser for a plain file box offers camera, camcorder and files but no photo gallery, so the clip
 * opens our own Camera / Photos / Files menu there. iPhone and desktop already show a good native choice. */
const ANDROID = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

const clock = (ts: number) => new Date(ts).toLocaleTimeString(dateLocale(), { hour: 'numeric', minute: '2-digit' });
const msgTime = (ts: number) => (timeLabel(ts) === clock(ts) ? clock(ts) : `${timeLabel(ts)} ${clock(ts)}`);
const RUN_GAP = 5 * 60_000;
const dayKey = (ts: number) => new Date(ts).toDateString();
function dayLabel(ts: number) {
  const now = new Date();
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  const k = dayKey(ts);
  if (k === now.toDateString()) return t('Today');
  if (k === y.toDateString()) return t('Yesterday');
  const d = new Date(ts);
  return d.toLocaleDateString(dateLocale(), { weekday: 'long', month: 'long', day: 'numeric', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
/** Two messages read as one run: same sender, a few minutes apart, same day. */
function sameRun(a: Item | undefined, b: Item | undefined) {
  if (a?.kind !== 'msg' || b?.kind !== 'msg') return false;
  if (a.m.kind === 'system' || b.m.kind === 'system') return false;
  return a.m.from === b.m.from && a.m.mine === b.m.mine && Math.abs(b.m.ts - a.m.ts) < RUN_GAP && dayKey(a.m.ts) === dayKey(b.m.ts);
}

type Item = { kind: 'msg'; m: MsgRecord; group?: Group } | { kind: 'divider'; id: string; text: string };
/** What the composer is doing to a message: answering it, or changing my own text. */
export type Target = { mode: 'reply' | 'edit'; m: MsgRecord };
/** A reply's quote: who wrote the original and its first line, or null when it isn't here (deleted, or not on this browser). */
type Quote = { id: string; who: string; text: string } | null;
type MsgItem = Extract<Item, { kind: 'msg' }>;
type Run = { kind: 'run'; msgs: MsgItem[]; newDay: boolean } | Extract<Item, { kind: 'divider' }>;

/** Groups consecutive messages into runs; a new day always starts a new run. */
function runs(items: Item[]): Run[] {
  const out: Run[] = [];
  let prevMsg: MsgItem | undefined;
  items.forEach((it, i) => {
    if (it.kind === 'divider') {
      out.push(it);
      return;
    }
    const cur = out[out.length - 1];
    if (cur?.kind === 'run' && sameRun(items[i - 1], it)) cur.msgs.push(it);
    else out.push({ kind: 'run', msgs: [it], newDay: !prevMsg || dayKey(prevMsg.m.ts) !== dayKey(it.m.ts) });
    prevMsg = it;
  });
  return out;
}

export function Conversation({ session, convo }: { session: Session; convo: Convo }) {
  const [items, setItems] = useState<Item[]>([]);
  const [peer, setPeer] = useState<PeerInfo>();
  const [viewing, setViewing] = useState<Viewing>();
  const innerRef = useRef<HTMLDivElement>(null);
  const v = session.getVersion();
  const language = useLang();
  const dm = convo.dm;
  const live = convo.live;
  const group = live ?? convo.current;
  const peerAddr = convo.peer;
  // The key the other person's leaf carries here, compared with the one this account trusts for them.
  const peerKey = dm ? group?.members().find((m) => m.address === peerAddr && !m.pending) : undefined;
  const forged = !!peerKey && session.keyMismatch(peerKey);
  const title = convo.title;
  const listRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const roomIds = convo.rooms.map((r) => r.groupId).join(',');
  const { busy, doing, error, run } = useAction();
  const [target, setTarget] = useState<Target>();
  // @names in messages open the card of people you chat with (anyone on the Contacts screen).
  const [card, setCard] = useState<string>();
  const people = useMemo(() => session.people(), [v]);
  const peopleCtx = useMemo(() => {
    const by = new Map(people.map((p) => [p.login.toLowerCase(), p.address]));
    return { nameOf: (login: string) => by.get(login), open: setCard };
  }, [people]);
  const cardPerson = card ? people.find((p) => p.address === card) : undefined;

  useEffect(() => {
    let alive = true;
    void Promise.all(convo.rooms.map((r) => session.messages(r.groupId))).then((lists) => {
      if (!alive) return;
      const out: Item[] = [];
      convo.rooms.forEach((r, i) => {
        const g = session.group(r.groupId);
        if (r.joinedAt && !((r.clearedAt ?? 0) >= r.joinedAt)) out.push({ kind: 'divider', id: `joined-${r.groupId}`, text: t(EARLIER_ELSEWHERE) });
        for (const m of lists[i]!) out.push({ kind: 'msg', m, group: g });
        const later = i < convo.rooms.length - 1;
        if (r.ended) {
          const when = new Date(r.ended.at).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' });
          const text = t('{what} on {when}', { what: endedText(session, r.ended, dm), when });
          out.push({ kind: 'divider', id: `end-${r.groupId}`, text: later ? t('{what} · new chat started', { what: text }) : text });
        } else if (later) out.push({ kind: 'divider', id: `end-${r.groupId}`, text: t('New chat started') });
      });
      setItems(out);
    });
    return () => {
      alive = false;
    };
  }, [v, roomIds, language]);

  // Someone shown as invited may have declined without the chat saying so: ask GitHub once.
  useEffect(() => {
    if (live) void session.checkInvited(live).catch(() => undefined);
  }, [live?.id]);

  useEffect(() => {
    if (!peerAddr) return;
    let alive = true;
    void session.peer(peerAddr).then((p) => alive && setPeer(p));
    return () => {
      alive = false;
    };
  }, [peerAddr, v]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [items.length, live && session.sending.get(live.id)?.length]);

  // Pictures load after the text: keep the newest message in view while they do.
  useEffect(() => {
    const el = listRef.current;
    const inner = innerRef.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  // Messages by id, for quotes. A copy moved in from a retired room answers to the original's id too.
  const byId = useMemo(() => {
    const out = new Map<string, MsgRecord>();
    for (const it of items) if (it.kind === 'msg') out.set(it.m.id, it.m);
    for (const it of items) if (it.kind === 'msg' && it.m.movedFrom && !out.has(it.m.movedFrom)) out.set(it.m.movedFrom, it.m);
    return out;
  }, [items]);
  const quoteOf = (id: string | undefined): Quote | undefined => {
    if (!id) return undefined;
    const o = byId.get(id);
    if (!o || o.deleted || o.kind === 'system') return null;
    return { id: o.id, who: o.mine ? t('You') : `@${loginFrom(o.from)}`, text: tPreview(previewText(o)) };
  };
  const jump = (id: string, smooth = true) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(id)}"]`);
    if (!el) return false;
    // Stay on it while pictures below load, instead of being pulled back to the newest message.
    atBottom.current = false;
    el.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    // Mark it once the scroll has stopped, so the whole highlight is seen.
    const list = listRef.current!;
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      list.removeEventListener('scrollend', start);
      flash(el);
    };
    if (smooth) {
      list.addEventListener('scrollend', start);
      setTimeout(start, 700);
    } else start();
    return true;
  };

  // Opened from search: show one message, or open this chat's search bar.
  const [nav, setNav] = useState<ChatNav | undefined>(() => takeNav(convo.key));
  const [search, setSearch] = useState<{ q: string; n: number }>();
  useEffect(() => onNav(() => {
    const n = takeNav(convo.key);
    if (n) setNav(n);
  }), [convo.key]);
  useEffect(() => {
    if (nav?.q !== undefined) {
      setSearch({ q: nav.q, n: nav.n });
      setNav((x) => (x?.id ? { ...x, q: undefined } : undefined));
    }
  }, [nav]);
  useLayoutEffect(() => {
    if (nav?.id && nav.q === undefined && items.length && jump(nav.id, false)) setNav(undefined);
  }, [nav, items]);
  // A new chat, or the message going away (deleted), ends a reply or edit.
  useEffect(() => setTarget(undefined), [roomIds]);
  useEffect(() => {
    if (target && byId.get(target.m.id)?.deleted) setTarget(undefined);
  }, [byId, target]);
  const pick = (mode: Target['mode']) => (m: MsgRecord) => setTarget({ mode, m });
  const [forwarding, setForwarding] = useState<{ m: MsgRecord; group?: Group }>();
  // Pinned messages, newest pin first. Pins and unpins on their way out show at once.
  const pins = useMemo(() => {
    const out: { m: MsgRecord; group?: Group; at: number }[] = [];
    for (const it of items) {
      if (it.kind !== 'msg' || it.m.kind === 'system' || it.m.deleted) continue;
      const going = session.pinning.get(`${it.m.groupId}/${it.m.id}`);
      const on = going ?? !!it.m.pinned;
      // One being pinned right now (not stored yet) is the newest: its time is the chat's clock, not known yet.
      if (on) out.push({ m: it.m, group: it.group, at: it.m.pinned ? it.m.pinned.at : Number.MAX_SAFE_INTEGER });
    }
    return out.sort((a, b) => b.at - a.at);
  }, [items, v]);

  const liveRec = live ? session.records.get(live.id) : undefined;
  const pending = live ? session.pending(live) : [];
  // A sent message keeps its bubble until the chat shows the stored copy, so nothing blinks.
  const shownIds = new Set(items.map((it) => (it.kind === 'msg' ? it.m.id : '')));
  const sending = (live ? session.sending.get(live.id) ?? [] : []).filter((p) => !p.sentId || !shownIds.has(p.sentId));
  const busyLabel = session.chatBusy.get(convo.key);
  const act = session.activities.forKey(convo.key);
  const step = act && !act.ended ? stepLine(act) : undefined;
  const err = group ? session.chatWarning(group.id) : undefined;
  const joined = !!live && live.members().length > 1;
  // A group can be written in alone: people invited later join from then on. A DM waits for the other person.
  const canWrite = !!live && (!dm || joined);
  // People who reset their key and haven't been invited back. In a DM the chat waits for that.
  const resets = session.resetPeople(convo);
  // (Once they are in the live room again, with their new key, it's over.) Their directory showing
  // another key than the one this account trusts is the same thing, seen before the chat's own check.
  const peerReset = dm && !!peerAddr && !forged && (peer?.status === 'key-changed' || (!joined && (resets.includes(peerAddr) || last0(convo)?.ended?.how === 'reset')));
  const amAdmin = !!live && live.policy.admins.includes(session.identity?.fingerprint ?? '');
  const groupResets = !dm && live && amAdmin ? resets.filter((a) => !live.members().some((m) => m.address === a && !session.keyMismatch(m))) : [];
  const peerLeft = !!live && dm && !!liveRec?.peerLeft && !joined && !peerReset;
  // They turned the invitation down (or it ran out): nothing is waiting, the one who asked can ask again.
  const notJoined = !!live && dm && !!peerAddr && !joined && !peerReset && !peerLeft && session.notJoined(live).includes(peerAddr);
  // Each button says what it is doing itself: the others only wait (disabled).
  const inviteBack = (a: string) => run(async () => go(`/c/${encodeURIComponent(await session.inviteBack(convo, a))}`), `back:${a}`);
  const last = convo.rooms[convo.rooms.length - 1]!;
  const space = group?.space ?? last.space;
  const startNew = () => run(async () => go(`/c/${encodeURIComponent(await session.startDm(loginFrom(peerAddr!)))}`), 'new');

  return (
    <PeopleContext.Provider value={peopleCtx}>
      <div className="convo-head">
        <a href="#/" className="btn icon ghost mobile-only" aria-label={t('Back to chats')}>{Icon.back()}</a>
        {dm ? <Avatar name={title} login={peerAddr ? loginFrom(peerAddr) : undefined} size="lg" /> : <GroupAvatar id={convo.key} picture={convo.avatar} size="lg" />}
        <div className="who-text">
          <span className="convo-title-row">
            <strong className="convo-title">{title}</strong>
            {convo.muted && <span className="muted-mark" title={mutedLabel(convo.muted)} aria-label={mutedLabel(convo.muted)}>{Icon.bellOff(13)}</span>}
            <Hint className="hint lock" label={t('End-to-end encrypted')} text={space ? tx('End-to-end encrypted. Messages are encrypted in this browser before they’re saved to GitHub, in {repo}.', { repo: <span className="mono">{space.split('/')[1]}</span> }) : t('End-to-end encrypted. Messages are encrypted in this browser before they’re saved to GitHub.')}>{Icon.lock(12)}</Hint>
          </span>
          {busyLabel || step ? (
            <span className="convo-sub busy" role="status"><span className="spinner" />{tr(step ?? busyLabel)}</span>
          ) : !dm && group && <span className="convo-sub">{session.joinedMembers(group).length === 1 ? t('1 member') : t('{n} members', { n: session.joinedMembers(group).length })}</span>}
        </div>
        <div className="convo-actions">
          <span className="mobile-only"><SyncDot session={session} /></span>
          <ChatMenu session={session} convo={convo} />
        </div>
      </div>
      {pins.length > 0 && <PinnedBar session={session} pins={pins} live={live} onJump={jump} />}
      {search && <ChatSearch key={search.n} session={session} convo={convo} initial={search.q} onJump={(id) => jump(id)} onClose={() => setSearch(undefined)} />}
      {forged && (
        <div className="flash warn banner">
          <span><strong>{t('The key {name} uses in this chat is not the one you trust for them.', { name: title })}</strong> <Hint text={t('Their messages here may not be from them.')} /></span>
        </div>
      )}
      {peerReset && (
        <div className="flash warn banner">
          <span><strong>{t('{from} has a new encryption key (not confirmed).', { from: title })}</strong> <Hint text={t('It wasn’t brought back with their passkey or recovery code, so it may not be them. Invite {name} again only if you’re sure: their app asks them to accept, and your earlier messages stay here.', { name: title })} /></span>
          {!session.blocked.has(peerAddr!) && <button className="btn primary" disabled={busy} onClick={() => inviteBack(peerAddr!)}>{doing === `back:${peerAddr}` ? <><span className="spinner" /> {t('Inviting…')}</> : t('Invite again')}</button>}
        </div>
      )}
      {groupResets.map((a) => (
        <div key={a} className="flash warn banner">
          <span><strong>{t('{from} has a new encryption key (not confirmed).', { from: '@' + loginFrom(a) })}</strong> <Hint text={t('It wasn’t brought back with their passkey or recovery code, so it may not be them. Their old key stays in the group until you invite them again, which swaps the new key in. They won’t see earlier messages.')} /></span>
          <button className="btn" disabled={busy} onClick={() => inviteBack(a)}>{doing === `back:${a}` ? <><span className="spinner" /> {t('Inviting…')}</> : t('Invite again')}</button>
        </div>
      ))}
      {notJoined && (
        <div className="flash warn banner">
          <span><strong>{t('{name} didn’t join.', { name: title })}</strong> <Hint text={t('They declined your invitation, or it ran out. Your messages stay here.')} /></span>
          {session.isOwner(live!) && !session.blocked.has(peerAddr!) && <button className="btn primary" disabled={busy} onClick={() => run(() => session.invite(live!, [loginFrom(peerAddr!)]), 'again')}>{doing === 'again' ? <><span className="spinner" /> {t('Inviting…')}</> : t('Invite again')}</button>}
        </div>
      )}
      {peerLeft && (
        <div className="flash warn banner">
          <span><strong>{t('{name} left this chat.', { name: title })}</strong></span>
          {session.isOwner(live!) && <button className="btn danger" disabled={busy || !!busyLabel} onClick={() => run(async () => { if (await ask(closeAsk())) await session.chatAction(convo.key, t('Closing chat…'), () => session.closeChat(live!)); })}>{busyLabel ? <><span className="spinner" /> {t('Closing…')}</> : t('Close chat')}</button>}
        </div>
      )}
      {!live && !peerReset && (
        <div className="flash banner">
          <span>
            <strong>{convo.unreachable ? t('Can’t reach this chat. Retrying…') : group ? t('This chat is no longer available.') : (last.ended ? endedText(session, last.ended, dm) : t('This chat has ended'))}</strong>{' '}
            <Hint text={group ? t('GitHub doesn’t let you open it right now. If access comes back, it carries on.') : t('Your copy of the messages stays here until you delete it.')} />
          </span>
          <span className="row">
            {dm && peerAddr && !session.blocked.has(peerAddr) && <button className="btn primary" disabled={busy} onClick={startNew}>{doing === 'new' ? <><span className="spinner" /> {t('Starting…')}</> : t('Start a new chat with {name}', { name: title })}</button>}
            <button className="btn" disabled={busy} onClick={() => run(async () => { if (await ask(deleteAsk(dm ? title : undefined))) { await session.deleteHistory(convo.key); go('/'); } })}>{t('Delete chat')}</button>
          </span>
        </div>
      )}
      <ErrorFlash error={error} />
      <div
        className="messages"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        <div className="messages-inner" ref={innerRef}>
          {runs(items).map((run) => {
            if (run.kind === 'divider') return <div key={run.id} className="sys divider">{run.text}</div>;
            const head = run.msgs[0]!;
            const who = loginFrom(head.m.from);
            if (head.m.kind === 'system') return <Message key={`${head.m.groupId}/${head.m.id}`} m={head.m} session={session} group={head.group} showAuthor={false} onOpen={setViewing} onJump={jump} />;
            // A run is keyed by its first message, so when a new message joins it the
            // run (and its one avatar) stays mounted instead of moving to a new element.
            return (
              <Fragment key={`${head.m.groupId}/${head.m.id}`}>
                {run.newDay && <div className="day-divider" role="separator"><span>{dayLabel(head.m.ts)}</span></div>}
                <div className={`run${head.m.mine ? ' mine' : ''}${dm ? '' : ' named'}`}>
                  {!head.m.mine && <span className="msg-avatar"><Avatar name={who} login={who} size="sm" /></span>}
                  <div className="run-msgs">
                    {run.msgs.map((it, j) => (
                      <Message key={it.m.id} m={it.m} session={session} group={it.group} showAuthor={!dm} first={j === 0} last={j === run.msgs.length - 1} onOpen={setViewing}
                        quote={quoteOf(it.m.reply)} onJump={jump} onReply={it.group === live ? pick('reply') : undefined} onEdit={it.group === live ? pick('edit') : undefined} targeted={target?.m.id === it.m.id}
                        onForward={(m) => setForwarding({ m, group: it.group })} canPin={it.group === live && session.canPin(live)} />
                    ))}
                  </div>
                </div>
              </Fragment>
            );
          })}
          {sending.map((p) => {
            const q = quoteOf(p.reply);
            return (
            <div key={p.id} className="msg mine">
              <div className="bubble-line">
                {p.file ? <div className={`bubble attachment${p.preview ? ' has-media' : ''}${p.caption ? ' has-caption' : ''}${q !== undefined || p.fwd ? ' has-quote' : ''}`}>{p.fwd && <FwdLine />}<QuoteLine q={q} onJump={jump} /><PendingAttachment p={p} /></div> : <div className="bubble pending">{p.fwd && <FwdLine />}<QuoteLine q={q} onJump={jump} /><RichText text={p.body ?? ''} /></div>}
              </div>
              {p.failed ? (
                <span className="msg-meta failed" role="alert">
                  {Icon.alert(12)} {t('Not sent')}
                  <button className="meta-btn" onClick={() => void session.retrySend(live!, p.id)}>{t('Retry')}</button>
                  <button className="meta-btn" onClick={() => session.discardSend(live!.id, p.id)}>{t('Remove')}</button>
                </span>
              ) : (
                <span className="msg-meta" role="status">{p.sentId ? null : <><span className="spinner" /> {p.file ? t('Uploading…') : t('Sending…')}</>}</span>
              )}
            </div>
            );
          })}
          {/* Only in a DM: in a group, who hasn't accepted yet is shown in the chat's info, not in the conversation. */}
          {live && dm && !peerLeft && pending.length > 0 && (
            <div className="sys">{t('Waiting for {names} to accept', { names: pending.map((a) => '@' + loginFrom(a)).join(', ') })}</div>
          )}
        </div>
      </div>
      {live ? (
        <Composer session={session} group={live} target={target} quote={target ? quoteOf(target.m.id) ?? null : undefined} onTargetDone={() => setTarget(undefined)} disabledReason={tr(busyLabel) ?? (peerReset ? t('Paused until {name} is invited again', { name: title }) : peerLeft ? t('{name} left this chat', { name: title }) : notJoined ? t('{name} didn’t join', { name: title }) : !canWrite ? t('Waiting for the other person to join…') : undefined)} error={err} />
      ) : (
        <div className="composer ended">{t('This chat has ended')}</div>
      )}
      {viewing && <Lightbox v={viewing} onClose={() => setViewing(undefined)} />}
      {cardPerson && <ContactModal session={session} p={cardPerson} onClose={() => setCard(undefined)} />}
      {forwarding && <ForwardModal session={session} m={forwarding.m} from={forwarding.group} onClose={() => setForwarding(undefined)} />}
    </PeopleContext.Provider>
  );
}

/** How long a message that was jumped to (from search or a quote) stays marked. */
export const FLASH_MS = 4000;
const flashTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function flash(el: HTMLElement) {
  clearTimeout(flashTimers.get(el));
  el.classList.remove('flash-hl');
  void el.offsetWidth;
  el.classList.add('flash-hl');
  flashTimers.set(el, setTimeout(() => el.classList.remove('flash-hl'), FLASH_MS));
}

/** The newest room of a conversation. */
function last0(c: Convo) {
  return c.rooms[c.rooms.length - 1];
}

/** The quoted line at the top of a reply. Clicking it shows the original. */
function QuoteLine({ q, onJump }: { q: Quote | undefined; onJump: (id: string) => void }) {
  if (q === undefined) return null;
  if (q === null) return <span className="quote gone">{t('Original message unavailable')}</span>;
  return (
    <button type="button" className="quote" onClick={(e) => { e.stopPropagation(); onJump(q.id); }} title={t('Show the original message')}>
      <span className="quote-who">{q.who}</span>
      <span className="quote-text">{q.text}</span>
    </button>
  );
}

/** The small "Forwarded" line at the top of a forwarded copy. */
function FwdLine() {
  return <span className="fwd-line">{Icon.forward(12)} {t('Forwarded')}</span>;
}

/**
 * The pinned messages, at the top of the chat. It shows one at a time, newest pin first; clicking
 * it shows that message in the chat and moves on to the next pin. Who may pin can unpin here too.
 */
function PinnedBar({ session, pins, live, onJump }: { session: Session; pins: { m: MsgRecord; group?: Group }[]; live?: Group; onJump: (id: string) => void }) {
  const [i, setI] = useState(0);
  const n = pins.length;
  const at = Math.min(i, n - 1);
  const p = pins[at]!;
  const mayUnpin = !!live && p.group === live && session.canPin(live);
  const who = p.m.mine ? t('You') : `@${loginFrom(p.m.from)}`;
  return (
    <div className="pinned-bar">
      <button type="button" className="pinned-main" title={t('Show in chat')} onClick={() => { onJump(p.m.id); setI((at + 1) % n); }}>
        {n > 1 ? (
          <span className="pinned-dots" aria-hidden="true">{pins.map((x, j) => <span key={x.m.id} className={j === at ? 'on' : ''} />)}</span>
        ) : <span className="pinned-icon">{Icon.pin(14)}</span>}
        <span className="pinned-text">
          <span className="pinned-title">{n > 1 ? t('Pinned message {i} of {n}', { i: at + 1, n }) : t('Pinned message')}</span>
          <span className="pinned-preview"><span className="pinned-who">{who}:</span> {tPreview(previewText(p.m))}</span>
        </span>
      </button>
      {mayUnpin && (
        <button type="button" className="btn icon ghost small" aria-label={t('Unpin')} title={t('Unpin')} disabled={session.pinning.has(`${p.m.groupId}/${p.m.id}`)}
          onClick={() => void session.pinMessage(live!, p.m.id, false).catch((e) => toast(describeError(e)))}>{Icon.close()}</button>
      )}
    </div>
  );
}

function Message({ m, session, group, showAuthor, first = true, last = true, onOpen, quote, onJump, onReply, onEdit, targeted, onForward, canPin }: {
  m: MsgRecord; session: Session; group?: Group; showAuthor: boolean; first?: boolean; last?: boolean; onOpen: (v: Viewing) => void;
  quote?: Quote; onJump: (id: string) => void; onReply?: (m: MsgRecord) => void; onEdit?: (m: MsgRecord) => void; targeted?: boolean;
  onForward?: (m: MsgRecord) => void; canPin?: boolean;
}) {
  const [popup, setPopup] = useState<Anchor>();
  // The link the menu was opened on, for Copy link.
  const [link, setLink] = useState<string>();
  const bubbleRef = useRef<HTMLDivElement>(null);
  const hadSelection = useRef<boolean>();
  const linkAt = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLAnchorElement>('a[href]')?.href : undefined);
  const long = useLongPress((el, target) => openMenu({ rect: el.getBoundingClientRect(), mine: !!m.mine, prefer: 'below' }, linkAt(target)));
  if (m.kind === 'system') return <div className="sys" title={m.body}>{tr((m.body ?? '').replace(/\. .*$/, '').replace(/\.$/, ''))}</div>;
  const who = loginFrom(m.from);
  const reactions = session.shownReactions(m);
  const act = (fn: () => Promise<unknown>) => fn().catch((e) => toast(describeError(e)));
  const deleting = !m.deleted && session.deleting.has(`${m.groupId}/${m.id}`);
  // My edit on its way out shows at once.
  const savingEdit = m.deleted ? undefined : session.editing.get(`${m.groupId}/${m.id}`)?.body;
  const body = savingEdit ?? m.body;
  const canAct = !m.deleted && !deleting && !!group?.active;
  const canEdit = canAct && !!onEdit && m.mine && m.kind === 'text' && savingEdit === undefined;
  const react = (emoji: string) => {
    if (!group) return;
    const mineNow = !!reactions.find((r) => r.emoji === emoji)?.who.includes(session.address);
    act(() => session.react(group, m.id, emoji, !mineNow));
  };
  const mineOf = (emoji: string) => {
    const r = reactions.find((x) => x.emoji === emoji);
    if (!r?.who.includes(session.address)) return 'no' as const;
    return r.pending ? ('pending' as const) : ('yes' as const);
  };
  const attach = !m.deleted && m.kind === 'attachment' && !!m.file;
  const text = m.deleted ? undefined : attach ? m.caption : body;
  const canDownload = attach && !!group;
  const canForward = !!onForward && !m.deleted && !deleting && (m.kind === 'text' ? body !== undefined : canDownload);
  const pinGoing = session.pinning.get(`${m.groupId}/${m.id}`);
  const pinnedNow = pinGoing ?? !!m.pinned;
  const hasMenu = canAct || !!text || canDownload || canForward;
  const close = () => setPopup(undefined);
  function openMenu(anchor: Anchor, href?: string) {
    if (!hasMenu) return;
    setLink(href);
    setPopup(anchor);
  }
  const besideBubble = (prefer: 'above' | 'below'): Anchor | undefined => {
    const r = bubbleRef.current?.getBoundingClientRect();
    return r && { rect: r, mine: !!m.mine, prefer };
  };
  const pick = (e: string) => {
    close();
    react(e);
  };
  const del = () => {
    close();
    act(async () => { if (await ask({ title: t('Delete this message for everyone?'), confirm: t('Delete'), danger: true })) await session.deleteMessage(group!, m.id); });
  };
  const reply = () => {
    close();
    onReply?.(m);
  };
  const edit = () => {
    close();
    onEdit?.(m);
  };
  const forward = () => {
    close();
    onForward?.(m);
  };
  const pin = () => {
    close();
    act(() => session.pinMessage(group!, m.id, !pinnedNow));
  };
  const copy = (s: string) => {
    close();
    navigator.clipboard.writeText(s).then(() => toast(t('Copied')), () => toast(t('Couldn’t copy')));
  };
  const download = () => {
    close();
    const f = m.file!;
    act(async () => {
      const url = URL.createObjectURL(await session.fetchFile(group!, f));
      saveBlob(url, f.name ?? 'file');
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    });
  };
  return (
    <div data-mid={m.id} className={`msg${m.mine ? ' mine' : ''}${first ? '' : ' cont'}${popup || targeted ? ' popup-open' : ''}`}>
      {showAuthor && !m.mine && first && <span className="msg-author">{who}</span>}
      <div className="bubble-line">
        <div
          ref={bubbleRef}
          className={`bubble${m.deleted ? ' deleted' : ''}${deleting || savingEdit !== undefined ? ' pending' : ''}${attach ? ` attachment${group && isImage(m.file!.mime) ? ' has-media' : ''}${m.caption ? ' has-caption' : ''}${quote !== undefined || m.fwd ? ' has-quote' : ''}` : ''}`}
          title={new Date(m.ts).toLocaleString(dateLocale())}
          {...(hasMenu ? long.handlers : {})}
          onMouseDown={(e) => {
            // Safari (and Mac ctrl-click) selects the word under the pointer before the menu event,
            // which would look like text you selected yourself. Note what was selected before the press.
            if (!hasMenu || e.shiftKey || !(e.button === 2 || (e.button === 0 && e.ctrlKey))) return;
            hadSelection.current = selectionIn(bubbleRef.current);
          }}
          onContextMenu={(e) => {
            if (!hasMenu || e.shiftKey) return;
            // Keep the browser's own menu for text you've selected (and with Shift, above).
            const selected = hadSelection.current ?? selectionIn(bubbleRef.current);
            hadSelection.current = undefined;
            if (!long.fired.current && selected) return;
            e.preventDefault();
            // Drop a word selection the right-click itself made (Safari), so it isn't left highlighted.
            if (selectionIn(bubbleRef.current)) getSelection()?.removeAllRanges();
            if (popup) return;
            // A long press, or the keyboard's menu key (no pointer position), opens beside the bubble.
            const keyboard = e.clientX === 0 && e.clientY === 0;
            if (long.fired.current) return; // the long press already opened it, with its link
            openMenu(keyboard ? besideBubble('below')! : { x: e.clientX, y: e.clientY }, keyboard ? undefined : linkAt(e.target));
          }}
        >
          {!m.deleted && m.fwd && <FwdLine />}
          {!m.deleted && <QuoteLine q={quote} onJump={onJump} />}
          {m.deleted ? t('Message deleted') : attach ? (group ? <AttachmentView session={session} group={group} file={m.file!} caption={m.caption} onOpen={onOpen} /> : <span className="muted">📎 {t('{name} (no longer available)', { name: m.file!.name ?? t('file') })}</span>) : <RichText text={body ?? ''} />}
        </div>
      </div>
      {popup && (
        <MsgPopup anchor={popup} label={t('Message actions')} onClose={close} className="full">
          {canAct && <EmojiRow mineOf={mineOf} onPick={pick} />}
          {canAct && (onReply || text || canDownload || canForward || m.mine) && <div className="menu-sep" />}
          {canAct && onReply && <MenuItem icon={Icon.reply()} onClick={reply}>{t('Reply')}</MenuItem>}
          {canEdit && <MenuItem icon={Icon.edit()} onClick={edit}>{t('Edit')}</MenuItem>}
          {canAct && canPin && <MenuItem icon={pinnedNow ? Icon.unpin() : Icon.pin()} disabled={pinGoing !== undefined} onClick={pin}>{pinnedNow ? t('Unpin') : t('Pin')}</MenuItem>}
          {link && <MenuItem icon={Icon.link()} onClick={() => copy(link)}>{t('Copy link')}</MenuItem>}
          {text && <MenuItem icon={Icon.copy()} onClick={() => copy(text)}>{attach ? t('Copy caption') : t('Copy text')}</MenuItem>}
          {canForward && <MenuItem icon={Icon.forward()} onClick={forward}>{t('Forward')}</MenuItem>}
          {canDownload && <MenuItem icon={Icon.download()} onClick={download}>{isImage(m.file!.mime) ? t('Save picture') : t('Download')}</MenuItem>}
          {canAct && m.mine && <MenuItem icon={Icon.trash()} danger onClick={del}>{t('Delete for everyone')}</MenuItem>}
        </MsgPopup>
      )}
      {reactions.length > 0 && (
        <div className="reactions">
          {reactions.map(({ emoji, who, pending }) => (
            <button key={emoji} className={`reaction${who.includes(session.address) ? ' me' : ''}${pending ? ' pending' : ''}`} title={pending ? t('Sending…') : who.map(loginFrom).join(', ')} aria-busy={pending || undefined} disabled={!group?.active || deleting} onClick={() => !pending && react(emoji)}>
              {emoji} <span>{who.length}</span>
            </button>
          ))}
        </div>
      )}
      {deleting || savingEdit !== undefined ? (
        <span className="msg-meta" role="status"><span className="spinner" /> {deleting ? t('Deleting…') : t('Saving…')}</span>
      ) : (last || (m.edited && !m.deleted)) && (
        <span className="msg-meta">
          {last && pinnedNow && !m.deleted && <span className="msg-pin" title={t('Pinned')}>{Icon.pin(11)}</span>}
          {last && msgTime(m.ts)}
          {m.edited && !m.deleted && (last ? ` · ${t('edited')}` : t('Edited'))}
        </span>
      )}
    </div>
  );
}

/** Whether some text inside `el` is selected. */
function selectionIn(el: HTMLElement | null): boolean {
  const sel = getSelection();
  return !!el && !!sel && !sel.isCollapsed && el.contains(sel.anchorNode);
}

/** For admins: someone split the group's keys (Remove them), or changed its history (Repair). */
function ForkNotice({ session, group }: { session: Session; group: Group }) {
  const { busy, error, run } = useAction();
  const p = session.forkProblem(group);
  if (!p) return null;
  const name = p.kind === 'split' ? `@${loginFrom(p.who.address)}` : '';
  return (
    <>
      <div className="notice warn" role="status">
        <span className="notice-icon">{Icon.alert()}</span>
        <span className="notice-text">
          {p.kind === 'split' ? t('{name} split this group’s keys', { name }) : t('Someone changed this group’s history')}{' '}
          <Hint text={p.kind === 'split'
            ? t('{name} made two versions of the group’s encryption keys, which can hide messages from some people. Removing them also blocks their devices from coming back.', { name })
            : t('Steps were removed from or changed in the group’s log on GitHub. Repair puts them back from this browser’s copy. If that fails, start a new group.')} />
        </span>
        <button className="btn primary small" disabled={busy} onClick={() => void run(() => (p.kind === 'split' ? session.removeMember(group, p.who.fingerprint, { ban: true }) : session.repairHistory(group)))}>
          {busy ? <span className="spinner" /> : p.kind === 'split' ? t('Remove {name}', { name }) : t('Repair')}
        </button>
      </div>
      <ErrorFlash error={error} />
    </>
  );
}

function Composer({ session, group, disabledReason, error, target, quote, onTargetDone }: {
  session: Session; group: Group; disabledReason?: string; error?: string;
  target?: Target; quote?: Quote; onTargetDone: () => void;
}) {
  const draftKey = `kh.draft.${group.id}`;
  const [text, setText] = useState(() => sessionStorage.getItem(draftKey) ?? '');
  // While editing, the box holds the message's text; what was being typed waits here.
  const stash = useRef<string>();
  const editing = target?.mode === 'edit' ? target.m : undefined;
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [dragging, setDragging] = useState(false);
  const { error: sendError, run } = useAction();
  const fileRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  useEffect(() => {
    if (stash.current === undefined) sessionStorage.setItem(draftKey, text);
    const ta = taRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
    }
  }, [text]);
  useEffect(() => () => draftsRef.current.forEach((d) => d.url && URL.revokeObjectURL(d.url)), []);
  // Starting an edit puts the message's text in the box; ending it (or switching to a reply) brings the draft back.
  useEffect(() => {
    if (editing) {
      if (stash.current === undefined) stash.current = text;
      setText(editing.body ?? '');
    } else if (stash.current !== undefined) {
      setText(stash.current);
      stash.current = undefined;
    }
    if (target) {
      const ta = taRef.current;
      ta?.focus({ preventScroll: true });
      if (ta && editing) requestAnimationFrame(() => ta.setSelectionRange(ta.value.length, ta.value.length));
    }
  }, [target]);
  const add = (files: File[]) => {
    if (disabledReason || editing || !files.length) return;
    const next = toDrafts(files, (f) => toast(t('{name} is too big to send.', { name: f.name })));
    if (next.length) setDrafts((d) => [...d, ...next].slice(0, 10));
    taRef.current?.focus();
  };
  const remove = (id: string) => setDrafts((ds) => {
    const d = ds.find((x) => x.id === id);
    if (d?.url) URL.revokeObjectURL(d.url);
    return ds.filter((x) => x.id !== id);
  });

  // Drop files anywhere on the page to attach them.
  useEffect(() => {
    if (disabledReason) return;
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    const enter = (e: DragEvent) => { if (hasFiles(e)) { depth++; setDragging(true); } };
    const leave = (e: DragEvent) => { if (hasFiles(e) && --depth <= 0) { depth = 0; setDragging(false); } };
    const over = (e: DragEvent) => { if (hasFiles(e)) e.preventDefault(); };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      add(Array.from(e.dataTransfer!.files));
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [disabledReason, !!editing]);

  const send = () => {
    const body = text.trim();
    if (disabledReason) return;
    if (editing) {
      if (!body) return;
      onTargetDone();
      if (body !== (editing.body ?? '').trim()) void run(() => session.editMessage(group, editing.id, body));
      return;
    }
    if (!body && !drafts.length) return;
    const reply = target?.mode === 'reply' ? target.m.id : undefined;
    setText('');
    if (reply) onTargetDone();
    if (drafts.length) {
      const files = drafts.map((d) => d.file);
      drafts.forEach((d) => d.url && URL.revokeObjectURL(d.url));
      setDrafts([]);
      void run(() => session.sendFiles(group, files, body || undefined, reply));
      return;
    }
    void run(() => session.send(group, body, reply));
  };
  const pickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const fs = Array.from(e.target.files ?? []);
    e.target.value = '';
    add(fs);
  };
  const canSend = !disabledReason && (!!text.trim() || (!editing && drafts.length > 0));
  return (
    <div className="composer">
      <ForkNotice session={session} group={group} />
      {sendError ? <ErrorFlash error={sendError} /> : <Notices sync={tr(error)} />}
      <div className={`composer-box${drafts.length || target ? ' with-tray' : ''}`}>
        {target && !disabledReason && (
          <div className="compose-target">
            <span className="compose-target-icon">{target.mode === 'edit' ? Icon.edit(14) : Icon.reply(14)}</span>
            <span className="compose-target-text">
              <span className="compose-target-title">{target.mode === 'edit' ? t('Edit message') : quote ? (quote.who === t('You') ? t('Reply to yourself') : t('Reply to {name}', { name: quote.who })) : t('Reply')}</span>
              <span className="compose-target-quote">{quote ? quote.text : t('Original message unavailable')}</span>
            </span>
            <button type="button" className="btn icon ghost small" aria-label={target.mode === 'edit' ? t('Cancel edit') : t('Cancel reply')} title={t('Cancel (Esc)')} onClick={onTargetDone}>{Icon.close()}</button>
          </div>
        )}
        {drafts.length > 0 && <DraftTray drafts={drafts} onRemove={remove} />}
        <div className="composer-row">
          {ANDROID && !disabledReason && !editing ? (
            <Menu label={t('Attach files')} icon={Icon.clip()} keepOnResize>
              {(close) => (
                <>
                  <MenuItem icon={Icon.camera(16)} onClick={() => { close(); cameraRef.current?.click(); }}>{t('Camera')}</MenuItem>
                  <MenuItem icon={Icon.image(16)} onClick={() => { close(); photoRef.current?.click(); }}>{t('Photos')}</MenuItem>
                  <MenuItem icon={Icon.file(16)} onClick={() => { close(); fileRef.current?.click(); }}>{t('Files')}</MenuItem>
                </>
              )}
            </Menu>
          ) : (
            <button className="btn icon ghost" aria-label={t('Attach files')} title={t('Attach files')} disabled={!!disabledReason || !!editing} onClick={() => fileRef.current?.click()}>{Icon.clip()}</button>
          )}
          {/* On Android, accept="application/octet-stream" makes Chrome open the Files app straight away, still with every file
              type (Chrome treats that type as "any file"); a box with no accept shows the camera/camcorder chooser instead. */}
          <input ref={fileRef} type="file" accept={ANDROID ? 'application/octet-stream' : undefined} multiple hidden onChange={pickFiles} />
          {ANDROID && <input ref={photoRef} type="file" accept="image/*" multiple hidden onChange={pickFiles} />}
          {ANDROID && <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden onChange={pickFiles} />}
          <label htmlFor="composer" className="sr">{t('Message')}</label>
          <textarea
            id="composer"
            ref={taRef}
            rows={1}
            value={text}
            placeholder={disabledReason ?? (drafts.length ? t('Add a caption') : t('Message {name}', { name: session.title(group) }))}
            disabled={!!disabledReason}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const fs = Array.from(e.clipboardData.files);
              if (fs.length) {
                e.preventDefault();
                add(fs);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && target) {
                e.preventDefault();
                onTargetDone();
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="send" onClick={send} disabled={!canSend} aria-label={editing ? t('Save') : t('Send')} title={editing ? t('Save (Enter). Shift+Enter for a new line.') : t('Send (Enter). Shift+Enter for a new line.')}>{editing ? Icon.check() : Icon.send()}</button>
        </div>
      </div>
      {dragging && <div className="drop-zone" aria-hidden="true"><span>{Icon.image(28)} {t('Drop to attach')}</span></div>}
    </div>
  );
}
