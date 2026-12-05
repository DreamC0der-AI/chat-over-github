import { useEffect, useState, type ReactNode } from 'react';
import { loginFrom, type Convo, type Mute, type Session } from '../lib/session';
import { PicturePicker } from './GroupPicture';
import { PeoplePicker } from './PeoplePicker';
import { dateLocale, t, tr } from '../i18n';
import { openInChat } from './search-nav';
import { ask, Avatar, ErrorFlash, go, GroupAvatar, Hint, Icon, Menu, MenuItem, Modal, toast, useAction } from '../ui';

export const closeAsk = () => ({ title: t('Close this chat?'), body: t('It ends for everyone and its repo is deleted from GitHub. Everyone keeps the messages their app already has.'), confirm: t('Close chat'), danger: true });
export const deleteAsk = (peer?: string) => ({ title: t('Delete this chat?'), body: peer ? t('Your copy of the messages is deleted from your browsers. {name} keeps their copy.', { name: peer }) : t('Your copy of the messages is deleted from your browsers. The other members keep their copy.'), confirm: t('Delete chat'), danger: true });
const quitAsk = () => ({ title: t('Quit this chat?'), body: t('You stop receiving messages. Your copy of the history stays until you delete it.'), confirm: t('Quit chat'), danger: true });

/** The "…" button of a chat: info, delete, close or quit, block. Used in the chat list and the chat header. */
export function ChatMenu({ session, convo, className }: { session: Session; convo: Convo; className?: string }) {
  const [info, setInfo] = useState(false);
  const dm = convo.dm;
  const live = convo.live;
  const peer = convo.peer;
  const owner = !!live && session.isOwner(live);
  const blocked = !!peer && session.blocked.has(peer);
  const act = (fn: () => Promise<unknown>) => void fn().catch((e) => toast(tr(e instanceof Error ? e.message : String(e))));
  const busy = session.chatBusy.has(convo.key);
  const slow = (label: string, fn: () => Promise<unknown>) => session.chatAction(convo.key, label, fn);
  return (
    <>
      <Menu label={t('Chat options')} className={className}>
        {(close) => {
          const pick = (fn: () => void) => () => { close(); fn(); };
          return (
            <>
              <MenuItem icon={dm ? Icon.info() : Icon.people()} onClick={pick(() => setInfo(true))}>{dm ? t('Chat info') : t('Group info')}</MenuItem>
              <MenuItem icon={Icon.search(16)} onClick={pick(() => openInChat(convo.key, { q: '' }))}>{t('Search in this chat')}</MenuItem>
              <MenuItem icon={convo.pinned ? Icon.unpin() : Icon.pin()} onClick={pick(() => act(() => session.pinChat(convo.key, !convo.pinned)))}>{convo.pinned ? t('Unpin chat') : t('Pin chat')}</MenuItem>
              <div className="menu-sep" role="separator" />
              <MuteItems session={session} convo={convo} close={close} />
              <div className="menu-sep" role="separator" />
              <MenuItem icon={Icon.trash()} disabled={busy} onClick={pick(() => act(async () => {
                if (!(await ask(deleteAsk(dm ? convo.title : undefined)))) return;
                await slow(t('Deleting chat…'), () => session.deleteHistory(convo.key));
                if (!live) go('/');
              }))}>{t('Delete chat')}</MenuItem>
              {live && owner && (
                <MenuItem danger icon={Icon.close()} disabled={busy} onClick={pick(() => act(async () => { if (await ask(closeAsk())) await slow(t('Closing chat…'), () => session.closeChat(live)); }))}>{t('Close chat')}</MenuItem>
              )}
              {live && !owner && (
                <MenuItem danger icon={Icon.exit()} disabled={busy} onClick={pick(() => act(async () => { if (await ask(quitAsk())) await slow(t('Leaving chat…'), () => session.quitChat(live)); }))}>{t('Quit chat')}</MenuItem>
              )}
              {dm && peer && (blocked ? (
                <MenuItem icon={Icon.block()} disabled={busy} onClick={pick(() => act(() => session.unblock(peer)))}>{t('Unblock {name}', { name: convo.title })}</MenuItem>
              ) : (
                <MenuItem danger icon={Icon.block()} disabled={busy} onClick={pick(() => act(async () => {
                  const body = live ? (owner ? t('This chat is closed, and their invitations are turned down without asking you.') : t('You quit this chat, and their invitations are turned down without asking you.')) : t('Their invitations are turned down without asking you.');
                  const name = convo.title;
                  if (await ask({ title: t('Block {name}?', { name }), body, confirm: t('Block {name}', { name }), danger: true })) await slow(t('Blocking {name}…', { name }), () => session.block(peer));
                }))}>{t('Block {name}', { name: convo.title })}</MenuItem>
              ))}
            </>
          );
        }}
      </Menu>
      {info && <ChatInfo session={session} convo={convo} onClose={() => setInfo(false)} />}
    </>
  );
}

const MUTE_FOR = [
  { label: '1 hour', ms: 3_600_000 },
  { label: '8 hours', ms: 8 * 3_600_000 },
  { label: '1 week', ms: 7 * 86_400_000 },
  { label: 'Always', ms: 0 },
];

/** "Muted", "Muted until 14:30", "Muted until Mon 09:00". */
export function mutedLabel(m: Mute) {
  if (!m.until) return t('Muted');
  const d = new Date(m.until);
  const today = d.toDateString() === new Date().toDateString();
  const when = d.toLocaleString(dateLocale(), today ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return t('Muted until {time}', { time: when });
}

/**
 * Mute in the "…" menu itself: a row of times to pick from, or Unmute. In a group, @mentions of
 * me get through unless turned off here (on by default).
 */
function MuteItems({ session, convo, close }: { session: Session; convo: Convo; close: () => void }) {
  const m = convo.muted;
  const act = (fn: () => Promise<unknown>) => void fn().catch((e) => toast(tr(e instanceof Error ? e.message : String(e))));
  if (!m) {
    return (
      <div className="menu-mute" role="group" aria-label={t('Mute')}>
        <span className="menu-mute-head"><span className="menu-icon">{Icon.bellOff()}</span>{t('Mute')}</span>
        <span className="menu-mute-times">
          {MUTE_FOR.map((c) => (
            <button key={c.ms} type="button" role="menuitem" onClick={() => { close(); act(() => session.setMute(convo.key, { until: c.ms ? Date.now() + c.ms : 0, mentions: !convo.dm })); }}>{tr(c.label)}</button>
          ))}
        </span>
      </div>
    );
  }
  return (
    <>
      <button type="button" role="menuitem" className="menu-item two-line" onClick={() => { close(); act(() => session.setMute(convo.key, undefined)); }}>
        <span className="menu-icon">{Icon.bell()}</span>
        <span>{t('Unmute')}{!!m.until && <span className="menu-sub">{mutedLabel(m)}</span>}</span>
      </button>
      {!convo.dm && (
        <button type="button" role="menuitemcheckbox" aria-checked={m.mentions} className="menu-item" onClick={() => act(() => session.setMute(convo.key, { ...m, mentions: !m.mentions }))}>
          <span className="menu-icon">{m.mentions ? Icon.check(16) : null}</span>
          <span>{t('Notify me when I’m @mentioned')}</span>
        </button>
      )}
    </>
  );
}

/** Opens the person's GitHub profile in a new tab. The avatar and the name each get one; the avatar link is hidden from screen readers so the name is read once. */
function Profile({ login, avatar, children }: { login: string; avatar?: boolean; children: ReactNode }) {
  return (
    <a className="profile-link" href={`https://github.com/${encodeURIComponent(login)}`} target="_blank" rel="noreferrer"
      title={t('Open {name} on GitHub', { name: login })} {...(avatar ? { tabIndex: -1, 'aria-hidden': true } : {})}>{children}</a>
  );
}

/** Who is in the chat and where it is stored. Admins of a group rename, change the picture, invite and remove here. */
function ChatInfo({ session, convo, onClose }: { session: Session; convo: Convo; onClose: () => void }) {
  const dm = convo.dm;
  const live = convo.live;
  const group = live ?? convo.current;
  const members = (group?.members() ?? []).filter((m) => !m.pending);
  const iAmAdmin = !!group && group.policy.admins.includes(session.identity!.fingerprint);
  const pending = live ? session.pending(live) : [];
  const notJoined = live ? session.notJoined(live) : [];
  const [invite, setInvite] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const inGroup = [...members.map((m) => loginFrom(m.address)), ...pending.map(loginFrom)];
  const [name, setName] = useState(group?.name ?? '');
  const { busy, doing, error, run } = useAction();
  return (
    <Modal title={dm ? t('Chat info') : t('Group info')} onClose={onClose}>
      <ErrorFlash error={error} />
      {!dm && (
        <div className="group-head">
          {iAmAdmin && live
            ? <PicturePicker groupId={convo.key} picture={convo.avatar} busy={doing === 'picture'} disabled={busy} onChange={(pic) => run(() => session.setAvatar(live, pic), 'picture')} />
            : <GroupAvatar id={convo.key} picture={convo.avatar} size="xl" />}
          {iAmAdmin && live ? (
            <form className="inline-form" onSubmit={(e) => { e.preventDefault(); void run(() => session.rename(live, name.trim()), 'rename'); }}>
              <label className="sr" htmlFor="group-name">{t('Group name')}</label>
              <input id="group-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
              <button className="btn" disabled={busy || !name.trim() || name.trim() === live.name}>{doing === 'rename' ? <><span className="spinner" /> {t('Renaming…')}</> : t('Rename')}</button>
            </form>
          ) : <span className="group-name">{convo.title}</span>}
        </div>
      )}
      <div className="members">
        {members.map((m) => {
          const login = loginFrom(m.address);
          const me = m.address === session.address;
          return (
            <div className="member" key={m.fingerprint}>
              <Profile login={login} avatar><Avatar name={login} login={login} /></Profile>
              <div className="member-text">
                <div className="member-name">
                  <Profile login={login}><strong>{login}</strong></Profile>{me && <span className="muted">{t('you')}</span>}
                  {m.admin && !dm && <span className="label blue">{t('Admin')}</span>}
                  {m.admin && !dm && members.filter((x) => x.admin).length === 1 && members.length > 1 && <Hint text={t('The only admin. If this admin loses their key (no passkey or recovery code), nobody can manage the group.')} />}
                  {session.keyMismatch(m) && <span className="label red" title={t('The key this member uses here is not the one you trust for them. Their messages may not be from them.')}>{t('Key doesn’t match')}</span>}
                </div>
                <div className="small muted">{m.devices.length === 1 ? t('1 device') : t('{n} devices', { n: m.devices.length })}</div>
              </div>
              {!me && !dm && iAmAdmin && live && (
                <button className="btn danger" disabled={busy} onClick={() => run(async () => {
                  if (await ask({ title: t('Remove {name}?', { name: login }), body: t('Keys rotate right away, so they can’t read new messages.'), confirm: t('Remove'), danger: true })) await session.removeMember(live, m.fingerprint);
                }, `remove:${m.fingerprint}`)}>{doing === `remove:${m.fingerprint}` ? <><span className="spinner" /> {t('Removing…')}</> : t('Remove')}</button>
              )}
            </div>
          );
        })}
        {pending.map((a) => (
          <div className="member" key={a}>
            <Profile login={loginFrom(a)} avatar><Avatar name={loginFrom(a)} login={loginFrom(a)} /></Profile>
            <div className="member-text"><Profile login={loginFrom(a)}><strong>{loginFrom(a)}</strong></Profile><div className="small muted">{t('Invited')}</div></div>
            {live && (dm ? session.isOwner(live) : iAmAdmin) && (
              <button className="btn" disabled={busy} onClick={() => run(() => session.invite(live, [loginFrom(a)]), `resend:${a}`)}>
                {doing === `resend:${a}` ? <><span className="spinner" /> {t('Sending…')}</> : t('Resend')}
              </button>
            )}
          </div>
        ))}
        {notJoined.map((a) => (
          <div className="member" key={a}>
            <Profile login={loginFrom(a)} avatar><Avatar name={loginFrom(a)} login={loginFrom(a)} /></Profile>
            <div className="member-text"><Profile login={loginFrom(a)}><strong>{loginFrom(a)}</strong></Profile><div className="small muted">{t('Didn’t join')}</div></div>
            {live && (dm ? session.isOwner(live) : iAmAdmin) && !session.blocked.has(a) && (
              <button className="btn" disabled={busy} onClick={() => run(() => session.invite(live, [loginFrom(a)]), `again:${a}`)}>
                {doing === `again:${a}` ? <><span className="spinner" /> {t('Inviting…')}</> : t('Invite again')}
              </button>
            )}
          </div>
        ))}
      </div>
      {!dm && iAmAdmin && live && (
        <form className="invite-form" onSubmit={(e) => {
          e.preventDefault();
          const who = [...invite, ...query.split(/[\s,]+/)].filter(Boolean);
          void run(async () => { await session.invite(live, who); setInvite([]); setQuery(''); }, 'invite');
        }}>
          <PeoplePicker session={session} id="invite-login" label={t('Invite people')} value={invite} onChange={setInvite} query={query} onQuery={setQuery} exclude={inGroup} disabled={busy} />
          <button className="btn primary" disabled={busy || (!invite.length && !query.trim())}>{doing === 'invite' ? <><span className="spinner" /> {t('Inviting…')}</> : invite.length > 1 ? t('Invite {n}', { n: invite.length }) : t('Invite')}</button>
        </form>
      )}
      {group && (
        <dl className="facts">
          <div>
            <dt>{t('Stored in')}</dt>
            <dd><a href={`https://github.com/${group.space}`} target="_blank" rel="noreferrer" className="mono">{group.space}</a> <Hint text={t('A private GitHub repo. The files in it are ciphertext.')} /></dd>
          </div>
          <div>
            <dt>{t('Key epoch')}</dt>
            <dd>{String(group.epoch)} <Hint text={t('Keys rotate every 7 days or 100 messages, and whenever someone leaves.')} /></dd>
          </div>
        </dl>
      )}
    </Modal>
  );
}
