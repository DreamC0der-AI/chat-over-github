import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { clampSide, saveSideWidth, SIDE_DEFAULT, SIDE_MAX, SIDE_MIN, sideWidth } from '../lib/prefs';
import { loginFrom, UNSAFE_JOIN, type Convo, type PendingInvite, type Session } from '../lib/session';
import { Avatar, ErrorFlash, GroupAvatar, go, Hint, Icon, Modal, SyncDot, timeLabel, useAction, useSession } from '../ui';
import { ChatMenu, mutedLabel } from './ChatMenu';
import { Contacts } from './Contacts';
import { Conversation } from './Conversation';
import { PeoplePicker, PersonSuggest } from './PeoplePicker';
import { stepLine } from './Progress';
import { PicturePicker } from './GroupPicture';
import { t, tPreview, tr, tx } from '../i18n';
import { findAll, foldQuery, marked } from '../lib/search';
import { Marked, MessageResults, useSearch } from './Search';

export function Home({ session, route }: { session: Session; route: string }) {
  useSession(session);
  const chatId = route.startsWith('/c/') ? decodeURIComponent(route.slice(3)) : undefined;
  const convo = chatId ? session.convo(chatId) : undefined;
  const contacts = route === '/contacts';
  const [modal, setModal] = useState<'dm' | 'group'>();
  const [q, setQ] = useState('');
  const [sideW, setSideW] = useState(() => clampSide(sideWidth()));
  useEffect(() => {
    const fit = () => setSideW(clampSide(sideWidth()));
    addEventListener('resize', fit);
    return () => removeEventListener('resize', fit);
  }, []);

  useEffect(() => {
    session.setActive(convo?.key);
    return () => session.setActive(undefined);
  }, [convo?.key]);

  const convos = session.conversations();

  // Search: chats by name or by the people in them, then the text of messages on this browser.
  const fq = foldQuery(q);
  const shown = useMemo(
    () => (fq ? convos.map((c) => ({ c, people: matchPeople(c, fq) })).filter((x) => findAll(x.c.title, fq).length || x.people.length) : convos.map((c) => ({ c, people: [] }))),
    [convos, fq, session.getVersion()],
  );
  const found = useSearch(session, q);
  const searching = !!fq;

  return (
    <div className="app">
      <div className={`main${convo || contacts ? ' has-chat' : ''}`} style={{ '--side-w': `${sideW}px` } as CSSProperties}>
        <nav className="sidebar" aria-label={t('Chats')}>
          <div className="sidebar-head">
            <a href="/" className="side-home" aria-label={t('Front page')} title={t('Front page')}><img src="/logo.svg" alt="" width="28" height="28" /></a>
            <h1 className="side-title">{t('Chats')}</h1>
            <a href="#/contacts" className={`btn icon ghost${contacts ? ' selected' : ''}`} aria-label={t('Contacts')} title={t('Contacts')} aria-current={contacts ? 'page' : undefined}>{Icon.people()}</a>
            <button className="btn icon primary" aria-label={t('New chat')} title={t('New chat')} onClick={() => setModal('dm')}>{Icon.compose()}</button>
          </div>
          <div className="search">
            {Icon.search()}
            <label className="sr" htmlFor="q">{t('Search chats')}</label>
            <input id="q" type="search" placeholder={t('Search')} value={q} autoComplete="off" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && q) { e.preventDefault(); setQ(''); } }} />
            {q && <button type="button" className="search-clear" aria-label={t('Clear search')} title={t('Clear search')} onClick={() => setQ('')}>{Icon.close()}</button>}
          </div>
          <ListProgress session={session} empty={!convos.length} />
          <ul className="chat-list">
            {!searching && <Invites session={session} />}
            {searching && shown.length > 0 && <li className="list-heading">{t('Chats')}</li>}
            {shown.map(({ c, people }) => <ChatRow key={c.key} session={session} c={c} active={c.key === convo?.key} q={fq} people={people} />)}
            {searching && found.results.length > 0 && <li className="list-heading">{t('Messages')}</li>}
            {searching && <MessageResults session={session} results={found.results} q={q} />}
            {searching && found.searched && !shown.length && !found.results.length && (
              <li className="empty search-empty"><p>{t('No results')} <Hint text={t('Search looks through the messages on this browser, on this device only. Messages from before this browser joined a chat aren’t here.')} /></p></li>
            )}
            {!searching && !convos.length && !session.pendingInvites().length && !session.loadingChats() && (
              <li className="empty">
                <p>{t('No chats yet')}</p>
                <button className="btn primary" onClick={() => setModal('dm')}>{t('Start a chat')}</button>
              </li>
            )}
          </ul>
          <Me session={session} />
          <SideResizer width={sideW} onChange={setSideW} />
        </nav>
        <main className="content">
          {contacts ? (
            <Contacts session={session} onNewGroup={() => setModal('group')} />
          ) : convo ? (
            <Conversation key={convo.key} session={session} convo={convo} />
          ) : chatId ? (
            <div className="empty"><p>{t('This chat isn’t on this browser.')}</p><a href="#/">{t('Back to chats')}</a></div>
          ) : (
            <div className="empty">
              <span className="empty-icon">{Icon.lock(24)}</span>
              <h3>{t('Pick a chat or start a new one')}</h3>
              {!convos.length && !session.pendingInvites().length && !session.loadingChats() && (
                <div className="empty-actions">
                  <a href="#/settings/help" className="btn">{t('How it works')}</a>
                </div>
              )}
            </div>
          )}
        </main>
      </div>
      {modal === 'dm' && <NewDm session={session} onClose={() => setModal(undefined)} onGroup={() => setModal('group')} />}
      {modal === 'group' && <NewGroup session={session} onClose={() => setModal(undefined)} />}
    </div>
  );
}

/** The chat list's right edge: drag to resize, double-click to reset, arrow keys when focused. */
function SideResizer({ width, onChange }: { width: number; onChange: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number }>();
  const [dragging, setDragging] = useState(false);
  const set = (w: number) => {
    const c = clampSide(w);
    onChange(c);
    saveSideWidth(c);
  };
  return (
    <div
      className={`side-resizer${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('Resize chat list')}
      aria-valuemin={SIDE_MIN}
      aria-valuemax={SIDE_MAX}
      aria-valuenow={width}
      tabIndex={0}
      title={t('Drag to resize. Double-click to reset.')}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: width };
        setDragging(true);
        document.body.classList.add('resizing');
      }}
      onPointerMove={(e) => {
        if (drag.current) onChange(clampSide(drag.current.w + e.clientX - drag.current.x));
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        set(drag.current.w + e.clientX - drag.current.x);
        drag.current = undefined;
        setDragging(false);
        document.body.classList.remove('resizing');
      }}
      onLostPointerCapture={() => {
        drag.current = undefined;
        setDragging(false);
        document.body.classList.remove('resizing');
      }}
      onDoubleClick={() => set(SIDE_DEFAULT)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 16;
        if (e.key === 'ArrowLeft') set(width - step);
        else if (e.key === 'ArrowRight') set(width + step);
        else if (e.key === 'Home') set(SIDE_MIN);
        else if (e.key === 'End') set(SIDE_MAX);
        else return;
        e.preventDefault();
      }}
    />
  );
}

/** Logins of the people in a group (or the DM's other person) that contain the search. */
function matchPeople(c: Convo, fq: string): string[] {
  const g = c.live ?? c.current;
  const logins = new Set<string>();
  if (c.peer) logins.add(loginFrom(c.peer));
  for (const m of g?.members() ?? []) if (!m.pending) logins.add(loginFrom(m.address));
  return [...logins].filter((l) => l.toLowerCase() !== c.title.toLowerCase() && findAll(l, fq).length);
}

function ChatRow({ session, c, active, q = '', people = [] }: { session: Session; c: Convo; active: boolean; q?: string; people?: string[] }) {
  const g = c.live ?? c.current;
  const act = session.activities.forKey(c.key);
  const busyLabel = (act && !act.ended ? stepLine(act) : undefined) ?? session.chatBusy.get(c.key);
  const last = c.rooms[c.rooms.length - 1]!;
  const pending = c.live ? session.pending(c.live) : [];
  const waiting = c.dm && pending.length > 0;
  const preview = tPreview(c.lastText)
    ?? (!c.live ? (c.unreachable ? t('Can’t reach this chat. Retrying…') : last.ended ? endedText(session, last.ended, c.dm) : t('No longer available'))
      : waiting ? t('Invitation sent') : c.rooms.some((r) => r.joinedAt && !((r.clearedAt ?? 0) >= r.joinedAt)) ? t(EARLIER_ELSEWHERE) : t('No messages yet'));
  return (
    <li className={`chat-row${active ? ' active' : ''}`}>
      <button className={`chat-item${active ? ' active' : ''}${c.unread ? ' unread' : ''}`} onClick={() => go(`/c/${encodeURIComponent(c.key)}`)}>
        {c.dm ? <Avatar name={c.title} login={c.peer ? loginFrom(c.peer) : undefined} size="lg" /> : <GroupAvatar id={c.key} picture={c.avatar} size="lg" />}
        <span className="meta">
          <span className="name">
            <span>{q ? <Marked pieces={marked(c.title, q)} /> : c.title}</span>
            {!c.dm && g && <span className="count">{session.joinedMembers(g).length}</span>}
            {c.muted && <span className="muted-mark" title={mutedLabel(c.muted)} aria-label={mutedLabel(c.muted)}>{Icon.bellOff(13)}</span>}
            {!c.live && <span className="label">{c.unreachable ? t('Can’t reach') : t('Ended')}</span>}
          </span>
          <span className="preview">{people.length ? people.map((l, i) => <span key={l}>{i ? ', ' : ''}@<Marked pieces={marked(l, q)} /></span>) : tr(busyLabel) ?? preview}</span>
        </span>
        <span className="right">
          {busyLabel ? <span className="time"><span className="spinner" /></span> : <span className="time">{c.pinned && <span className="row-pin" title={t('Pinned')}>{Icon.pin(12)}</span>}{timeLabel(c.lastTs)}</span>}
          {!!c.unread && (c.mentions
            ? <span className="counter mention" title={t('You were @mentioned')}>@</span>
            : <span className={`counter${c.muted ? ' quiet' : ''}`}>{c.unread}</span>)}
        </span>
      </button>
      <ChatMenu session={session} convo={c} className="chat-more" />
    </li>
  );
}

/** A chat this browser joined after the account was already in it: history stays in each browser. */
export const EARLIER_ELSEWHERE = 'Earlier messages aren\u2019t on this browser';

/** One line on how a room ended, for the chat list and the divider in the timeline. */
export function endedText(session: Session, e: NonNullable<import('../lib/session').ChatRecord['ended']>, dm: boolean) {
  const me = e.by === session.address;
  const who = e.by ? `@${loginFrom(e.by)}` : t('Someone');
  switch (e.how) {
    case 'closed': return me ? (dm ? t('You closed this chat') : t('You closed this group')) : (dm ? t('{who} closed this chat', { who }) : t('{who} closed this group', { who }));
    case 'moved': return t('Continued in a newer chat');
    case 'quit': return dm ? t('You left this chat') : t('You left this group');
    case 'removed': return e.by ? t('{who} removed you', { who }) : dm ? t('You were removed from this chat') : t('You were removed from this group');
    case 'reset': return dm ? t('{who} reset their encryption key', { who }) : e.by ? t('Ended: the admin {who} reset their key', { who }) : t('Ended: the admin reset their key');
  }
}

/** Start-up and new-browser progress, above the chat list: reading the chat list, then adding chats. */
function ListProgress({ session, empty }: { session: Session; empty: boolean }) {
  // A reload shows the chats from this browser at once, so "Loading" is only for an empty list.
  const loading = empty && session.loadingChats();
  const p = session.catchUpProgress();
  if (!loading && !p) return null;
  const label = p ? t('Adding chats to this browser · {done} of {total}', { done: p.done, total: p.total }) : t('Loading your chats…');
  return (
    <div className="list-progress" role="status">
      <div className="small muted">{label}</div>
      <div className="bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={p?.total} aria-valuenow={p?.done}>
        <span className={p ? undefined : 'indeterminate'} style={p ? { width: `${Math.max(4, (p.done / p.total) * 100)}%` } : undefined} />
      </div>
    </div>
  );
}

function Invites({ session }: { session: Session }) {
  const list = session.pendingInvites();
  if (!list.length) return null;
  return (
    <li className="invites">
      {list.map((inv) => (inv.mine && inv.status !== 'invited'
        ? <CatchUpRow key={inv.key} session={session} inv={inv} />
        : <InviteRow key={inv.key} session={session} inv={inv} />))}
    </li>
  );
}

/** A chat the account is already in, being added to this browser. Nobody invited anyone. */
function CatchUpRow({ session, inv }: { session: Session; inv: PendingInvite }) {
  const r = inv.space ? session.chatBySpace(inv.space) : undefined;
  const dm = r?.kind !== 'group';
  const peer = dm && r?.peer ? loginFrom(r.peer) : undefined;
  const title = peer ?? r?.lastName ?? (r?.kind === 'group' ? t('Untitled group') : t('Chat from another browser'));
  // A few chats are added at once; the rest wait their turn without a spinner each.
  const queued = inv.status === 'joining' && !inv.busy;
  const text =
    queued ? t('Waiting its turn')
    : inv.status === 'joining' ? t('Adding to this browser…')
    : inv.status === 'waiting' ? t('Waiting for another member')
    : inv.status === 'unsafe' ? tr(UNSAFE_JOIN)
    : t('Could not add it yet');
  return (
    <div className="row invite-row catch-up" aria-busy={inv.status === 'joining' || inv.status === 'waiting'}>
      {r && !dm ? <GroupAvatar id={r.groupId} picture={r.avatar} size="lg" /> : <Avatar name={title} login={peer} square={!dm} size="lg" />}
      <div className="invite-text">
        <div className="invite-title">
          <span><strong>{title}</strong></span>
          {inv.status === 'waiting' && <Hint text={t('Another member’s app has to let this browser in. That happens as soon as one of them has Chat over GitHub open.')} />}
          {inv.status === 'unsafe' && <Hint text={t(UNSAFE_HINT)} />}
        </div>
        <div className="small muted" title={inv.error}>
          {inv.status !== 'error' && inv.status !== 'unsafe' && !queued && <span className="spinner" style={{ width: 10, height: 10, marginRight: 4 }} />}
          {text}{inv.error ? `. ${tr(inv.error)}` : ''}
        </div>
        {(inv.status === 'waiting' || inv.status === 'error' || inv.status === 'unsafe') && (
          <div className="row invite-actions">
            <button className="btn" onClick={() => session.retryInvite(inv.key)}>{inv.status === 'unsafe' ? t('Try again later') : t('Try again')}</button>
            <button className="btn link small" onClick={() => session.dismissInvite(inv.key)}>{t('Dismiss')}</button>
          </div>
        )}
      </div>
    </div>
  );
}

const UNSAFE_HINT = 'Someone split this group’s encryption keys, so the app can’t tell which keys are real. An admin’s app fixes this by itself the next time it’s open; this keeps trying.';

function InviteRow({ session, inv }: { session: Session; inv: PendingInvite }) {
  const { busy, error, run } = useAction();
  const [doing, setDoing] = useState<'accept' | 'decline'>();
  const answer = (what: 'accept' | 'decline') => {
    setDoing(what);
    void run(() => (what === 'accept' ? session.acceptInvite(inv.key) : session.declineInvite(inv.key))).finally(() => setDoing(undefined));
  };
  const from = loginFrom(inv.from);
  const d = inv.details;
  const act = session.activities.forKey(inv.key);
  const joining = act && !act.ended ? act : undefined;
  const text =
    joining ? undefined
    : inv.status === 'invited' ? undefined
    : inv.status === 'joining' ? t('Joining…')
    : inv.status === 'waiting' ? t('Waiting for {from}', { from })
    : inv.status === 'unsafe' ? tr(UNSAFE_JOIN)
    : t('Could not join yet');
  const why =
    inv.status === 'invited' ? t('Accept opens the chat. Decline also turns the invitation down on GitHub.')
    : inv.status === 'waiting' ? t('{from}’s app has to confirm your identity. That happens as soon as they have Chat over GitHub open.', { from })
    : inv.status === 'unsafe' ? t(UNSAFE_HINT)
    : undefined;
  return (
    <div className="row invite-row">
      <Avatar name={from} login={from} size="lg" />
      <div className="invite-text">
        <div className="invite-title">
          <span>
            {d?.kind === 'group' ? tx('{from} invited you to {group}', { from: <strong>{from}</strong>, group: <strong>{d.name ?? t('a group')}</strong> })
              : d?.kind === 'dm' ? tx('{from} invited you to chat', { from: <strong>{from}</strong> })
              : tx('{from} invited you', { from: <strong>{from}</strong> })}
          </span>
          {why && <Hint text={why} />}
        </div>
        {inv.keyReset && (
          <div className="small invite-reset" role="note">
            {Icon.alert(12)} {t('{from} has a new encryption key (not confirmed).', { from })} <Hint text={t('Accepting trusts {from}’s new key. If you didn’t expect this, check with them first some other way.', { from })} />
          </div>
        )}
        {d?.afterReset && !inv.keyReset && <div className="small muted">{t('Invited back after your key reset')}</div>}
        <div className="invite-kind small muted">
          {d?.kind === 'group' ? <><span className="kind-badge">{Icon.people()} {t('Group')}</span>{d.people && d.people > 1 ? <span>{t('{n} people', { n: d.people })}</span> : null}</>
            : d?.kind === 'dm' ? <span className="kind-badge">{Icon.person()} {t('Direct chat')}</span>
            : <span className="kind-badge">{t('Chat invitation')}</span>}
        </div>
        {text && (
          <div className="small muted" title={inv.error}>
            {inv.status === 'joining' || inv.status === 'waiting' ? <span className="spinner" style={{ width: 10, height: 10, marginRight: 4 }} /> : null}
            {text}{inv.error ? `. ${tr(inv.error)}` : ''}
          </div>
        )}
        <ErrorFlash error={error} />
        {inv.status === 'invited' && (
          <div className="row invite-actions">
            <button className="btn primary" disabled={busy} onClick={() => answer('accept')}>{doing === 'accept' ? <><span className="spinner" /> {t('Accepting…')}</> : t('Accept')}</button>
            <button className="btn" disabled={busy} onClick={() => answer('decline')}>{doing === 'decline' ? <><span className="spinner" /> {t('Declining…')}</> : t('Decline')}</button>
          </div>
        )}
        {inv.status === 'unsafe' && (
          <div className="row invite-actions">
            <button className="btn" onClick={() => session.retryInvite(inv.key)}>{t('Try again later')}</button>
            <button className="btn" disabled={busy} onClick={() => answer('decline')}>{doing === 'decline' ? <><span className="spinner" /> {t('Declining…')}</> : t('Decline')}</button>
          </div>
        )}
        {(inv.status === 'waiting' || inv.status === 'error') && (
          <div className="row invite-actions">
            <button className="btn" onClick={() => session.retryInvite(inv.key)}>{t('Try again')}</button>
            <button className="btn link small" onClick={() => session.dismissInvite(inv.key)}>{t('Dismiss')}</button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Bottom of the sidebar: who is signed in, a sync dot, and the way to settings. */
function Me({ session }: { session: Session }) {
  return (
    <div className="me status-bar">
      <a href="#/settings" className="me-link" aria-label={t('Account and devices')} title={t('Account and devices')}>
        <Avatar name={session.login} login={session.login} />
        <span className="me-name">{session.login}</span>
      </a>
      {!session.syncOn && <a href="#/settings/devices" className="small">{t('Turn on sync')}</a>}
      <SyncDot session={session} />
      <a href="#/settings" className="btn icon ghost" aria-label={t('Settings')} title={t('Settings')}>{Icon.gear()}</a>
    </div>
  );
}

/** Filled in on New chat, so anyone can say hello to the maker with one tap. */
const MAKER = 'dreamc0der-ai';

function NewDm({ session, onClose, onGroup }: { session: Session; onClose: () => void; onGroup: () => void }) {
  const [login, setLogin] = useState(session.login === MAKER ? '' : MAKER);
  const { busy, error, run } = useAction();
  const theirs = login.trim() ? session.inviteFrom(login) : undefined;
  return (
    <Modal title={t('New chat')} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const key = await session.startDm(login);
            onClose();
            go(`/c/${encodeURIComponent(key)}`);
          });
        }}
      >
        <div className="field">
          <span className="field-label"><label htmlFor="dm-login">{t('GitHub username')}</label><Hint text={t('They get a GitHub repo invitation, and the chat opens when they accept it here. Not on Chat over GitHub yet? Send them this page’s address. Starting a chat creates a private repo with a random name on your account.')} /></span>
          <input id="dm-login" className="input" value={login} onChange={(e) => setLogin(e.target.value)} onFocus={(e) => e.currentTarget.select()} placeholder="octocat" autoFocus autoComplete="off" />
          <PersonSuggest session={session} query={login} onPick={setLogin} disabled={busy} />
        </div>
        {theirs && (
          <div className="flash split">
            <span>{tx('{from} already invited you.', { from: <strong>{loginFrom(theirs.from)}</strong> })}</span>
            <button type="button" className="btn primary" disabled={busy} onClick={() => run(async () => { await session.acceptInvite(theirs.key); onClose(); })}>{t('Accept their invitation')}</button>
          </div>
        )}
        <ErrorFlash error={error} />
        <div className="modal-actions">
          <button type="button" className="btn link" onClick={onGroup}>{t('New group instead')}</button>
          <button className="btn primary" disabled={busy || !login.trim()}>{busy ? <><span className="spinner" /> {t('Creating…')}</> : t('Start chat')}</button>
        </div>
      </form>
    </Modal>
  );
}

function NewGroup({ session, onClose }: { session: Session; onClose: () => void }) {
  const [name, setName] = useState('');
  const [picture, setPicture] = useState('');
  const [people, setPeople] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const { busy, error, run, setError } = useAction();
  return (
    <Modal title={t('New group')} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const { group, failed } = await session.createGroup(name, [...people, ...query.split(/[\s,]+/)], undefined, picture || undefined);
            if (failed.length) setError(t('Group created, but some invites failed: {list}', { list: failed.map((f) => tr(f)).join('; ') }));
            else onClose();
            go(`/c/${encodeURIComponent(group.id)}`);
          });
        }}
      >
        <div className="group-head">
          <PicturePicker picture={picture || undefined} onChange={setPicture} disabled={busy} />
          <div className="field">
            <span className="field-label"><label htmlFor="g-name">{t('Group name')}</label><Hint text={t('The name and picture are encrypted. Only members see them, not GitHub.')} /></span>
            <input id="g-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Weekend hikers')} autoFocus />
          </div>
        </div>
        <div className="field">
          <span className="field-label"><label htmlFor="g-people">{t('Invite people')}</label><Hint text={t('Pick from your contacts, or type anyone’s GitHub username and press Enter. You can add more later.')} /></span>
          <PeoplePicker session={session} id="g-people" label={t('Invite people')} value={people} onChange={setPeople} query={query} onQuery={setQuery} />
        </div>
        <ErrorFlash error={error} />
        <div className="modal-actions end">
          <button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn primary" disabled={busy || !name.trim()}>{busy ? <><span className="spinner" /> {t('Creating…')}</> : t('Create group')}</button>
        </div>
      </form>
    </Modal>
  );
}

