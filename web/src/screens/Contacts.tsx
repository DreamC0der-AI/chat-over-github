import { useMemo, useState } from 'react';
import { type Convo, type Person, type Session } from '../lib/session';
import { dateLocale, t, tr } from '../i18n';
import { ask, Avatar, ErrorFlash, GroupAvatar, go, Icon, Modal, toast, useAction, useSession } from '../ui';

/**
 * Contacts: everyone you have a DM with or share a group with, and your groups. The key this
 * account trusts for each person syncs across your browsers.
 */
export function Contacts({ session, onNewGroup }: { session: Session; onNewGroup: () => void }) {
  useSession(session);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string>();
  const v = session.getVersion();
  const people = useMemo(() => session.people(), [v]);
  const groups = useMemo(() => session.conversations().filter((c) => !c.dm).sort((a, b) => a.title.localeCompare(b.title)), [v]);
  const match = (s: string) => !q || s.toLowerCase().includes(q.trim().toLowerCase());
  const shownPeople = people.filter((p) => match(p.login));
  const shownGroups = groups.filter((g) => match(g.title));
  const person = open ? people.find((p) => p.address === open) : undefined;
  return (
    <>
      <div className="convo-head">
        <a href="#/" className="btn icon ghost mobile-only" aria-label={t('Back to chats')}>{Icon.back()}</a>
        <div className="who-text"><strong className="convo-title">{t('Contacts')}</strong></div>
        <div className="convo-actions">
          <button className="btn" onClick={onNewGroup}>{Icon.people()} {t('New group')}</button>
        </div>
      </div>
      <div className="contacts">
        <div className="search">
          {Icon.search()}
          <label className="sr" htmlFor="cq">{t('Search contacts')}</label>
          <input id="cq" type="search" placeholder={t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <section aria-labelledby="c-people">
          <h2 id="c-people" className="contacts-h">{t('People')} <span className="count">{people.length}</span></h2>
          {!shownPeople.length ? <p className="muted small contacts-none">{people.length ? t('No match') : t('People you chat with show up here')}</p> : (
            <ul className="contact-list">
              {shownPeople.map((p) => (
                <li key={p.address}>
                  <button className="contact-item" onClick={() => setOpen(p.address)}>
                    <Avatar name={p.login} login={p.login} size="lg" />
                    <span className="meta">
                      <span className="name">{p.login}{p.blocked && <span className="label">{t('Blocked')}</span>}</span>
                      <span className="preview">{sharedText(p)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="c-groups">
          <h2 id="c-groups" className="contacts-h">{t('Groups')} <span className="count">{groups.length}</span></h2>
          {!shownGroups.length ? <p className="muted small contacts-none">{groups.length ? t('No match') : t('No groups yet')}</p> : (
            <ul className="contact-list">
              {shownGroups.map((c) => {
                const g = c.live ?? c.current;
                const n = g?.members().length;
                return (
                  <li key={c.key}>
                    <button className="contact-item" onClick={() => go(`/c/${encodeURIComponent(c.key)}`)}>
                      <GroupAvatar id={c.key} picture={c.avatar} size="lg" />
                      <span className="meta">
                        <span className="name">{c.title}{!c.live && <span className="label">{c.unreachable ? t('Can’t reach') : t('Ended')}</span>}</span>
                        <span className="preview">{n ? (n === 1 ? t('1 member') : t('{n} members', { n })) : t('Not available')}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
      {person && <ContactModal session={session} p={person} onClose={() => setOpen(undefined)} />}
    </>
  );
}

function sharedText(p: Person) {
  const parts: string[] = [];
  if (p.dm) parts.push(p.dm.live ? t('Direct chat') : t('Direct chat ended'));
  if (p.groups.length === 1) parts.push(p.groups[0]!.title);
  else if (p.groups.length > 1) parts.push(t('{n} groups', { n: p.groups.length }));
  return parts.join(' · ') || t('No chats now');
}

/** A person's card: open or start the chat, block, and groups you share. */
export function ContactModal({ session, p, onClose }: { session: Session; p: Person; onClose: () => void }) {
  const { busy, error, run } = useAction();
  const open = (c: Convo) => { onClose(); go(`/c/${encodeURIComponent(c.key)}`); };
  const message = () => run(async () => {
    const key = p.dm?.live ? p.dm.key : await session.startDm(p.login);
    onClose();
    go(`/c/${encodeURIComponent(key)}`);
  });
  return (
    <Modal title={p.login} onClose={onClose}>
      <div className="contact-head">
        <Avatar name={p.login} login={p.login} size="xl" />
        <div className="member-text">
          <div className="member-name"><strong>{p.login}</strong>{p.blocked && <span className="label">{t('Blocked')}</span>}</div>
          {p.firstSeen && <div className="small muted">{t('Known since {date}', { date: new Date(p.firstSeen).toLocaleDateString(dateLocale(), { year: 'numeric', month: 'short', day: 'numeric' }) })}</div>}
        </div>
      </div>
      <ErrorFlash error={error} />
      <div className="row">
        {!p.blocked && <button className="btn primary" disabled={busy} onClick={message}>{busy ? <><span className="spinner" /> {t('Opening…')}</> : p.dm?.live ? t('Open chat') : t('Message')}</button>}
        {p.blocked ? (
          <button className="btn" onClick={() => void session.unblock(p.address).catch((e) => toast(tr(String(e))))}>{t('Unblock')}</button>
        ) : (
          <button className="btn danger" onClick={() => void (async () => {
            if (await ask({ title: t('Block {name}?', { name: p.login }), body: t('Their invitations are turned down without asking you, and your chat with them closes.'), confirm: t('Block {name}', { name: p.login }), danger: true })) await session.block(p.address);
          })().catch((e) => toast(tr(String(e))))}>{t('Block')}</button>
        )}
      </div>
      {p.groups.length > 0 && (
        <div className="contact-groups">
          <div className="small muted">{t('Groups you share')}</div>
          {p.groups.map((g) => (
            <button key={g.key} className="btn link" onClick={() => open(g)}>{g.title}</button>
          ))}
        </div>
      )}
    </Modal>
  );
}
