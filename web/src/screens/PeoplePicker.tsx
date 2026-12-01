import { useEffect, useMemo, useRef, useState } from 'react';
import { type Session } from '../lib/session';
import { Avatar, Icon } from '../ui';
import { t, tx } from '../i18n';

const clean = (s: string) => s.trim().replace(/^@/, '').toLowerCase();

/**
 * Pick people from your contacts (search, tap to toggle), then from GitHub accounts matching
 * what is typed, or type a GitHub username and press Enter. Contacts always come first.
 * `value` holds the picked logins.
 * `exclude`: logins not offered (already in the group or invited).
 */
export function PeoplePicker({ session, id, label, value, onChange, query, onQuery, exclude = [], disabled }: {
  session: Session;
  id: string;
  label: string;
  value: string[];
  onChange: (logins: string[]) => void;
  query: string;
  onQuery: (q: string) => void;
  exclude?: string[];
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const v = session.getVersion();
  const skip = exclude.map((l) => l.toLowerCase()).sort().join(' ');
  const contacts = useMemo(() => {
    const out = new Set(skip.split(' '));
    return session.people().filter((p) => !p.blocked && !out.has(p.login.toLowerCase())).map((p) => p.login);
  }, [v, skip]);
  const excluded = (l: string) => skip.split(' ').includes(l);
  const q = clean(query);
  const has = (l: string) => value.some((x) => x.toLowerCase() === l.toLowerCase());
  const shown = contacts.filter((l) => !q || l.toLowerCase().includes(q));
  // GitHub accounts matching the text, asked a moment after typing stops.
  const [found, setFound] = useState<{ q: string; logins: string[] }>({ q: '', logins: [] });
  useEffect(() => {
    if (q.length < 2) return;
    let live = true;
    const timer = setTimeout(() => void session.searchUsers(q).then((logins) => live && setFound({ q, logins })), 300);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);
  const isContact = (l: string) => contacts.some((c) => c.toLowerCase() === l.toLowerCase());
  const onGitHub = found.q === q ? found.logins.filter((l) => !isContact(l) && !excluded(l.toLowerCase()) && l.toLowerCase() !== session.login) : [];
  // What was typed, when GitHub's answer doesn't list it (not back yet, or search missed it).
  const typed = q && /^[a-z0-9][a-z0-9-]{0,38}$/.test(q) && !isContact(q) && !onGitHub.some((l) => l.toLowerCase() === q) && !has(q) && !excluded(q) ? q : '';
  const toggle = (l: string) => {
    onChange(has(l) ? value.filter((x) => x.toLowerCase() !== l.toLowerCase()) : [...value, l]);
    onQuery('');
    input.current?.focus();
  };
  const commit = () => {
    if (!q) return false;
    const exact = contacts.find((l) => l.toLowerCase() === q);
    const pick = exact ?? (shown.length === 1 && !typed ? shown[0]! : q);
    if (!has(pick) && !excluded(pick.toLowerCase())) onChange([...value, pick]);
    onQuery('');
    return true;
  };
  return (
    <div className="picker">
      <div className="picker-box" onClick={() => input.current?.focus()}>
        {value.map((l) => (
          <span key={l} className="chip">
            <Avatar name={l} login={l} size="xs" />
            {l}
            <button type="button" className="chip-x" disabled={disabled} aria-label={t('Remove {name}', { name: l })} onClick={(e) => { e.stopPropagation(); toggle(l); }}>{Icon.close()}</button>
          </span>
        ))}
        <input
          ref={input}
          id={id}
          aria-label={label}
          disabled={disabled}
          value={query}
          onChange={(e) => {
            const val = e.target.value;
            if (/[\s,]$/.test(val) && clean(val)) {
              const parts = val.split(/[\s,]+/).map(clean).filter(Boolean);
              const add = parts.filter((p, i) => !has(p) && !excluded(p) && parts.indexOf(p) === i);
              if (add.length) onChange([...value, ...add]);
              onQuery('');
            } else onQuery(val.replace(/^[\s,]+/, ''));
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && commit()) e.preventDefault();
            else if (e.key === 'Backspace' && !query && value.length) onChange(value.slice(0, -1));
          }}
          placeholder={value.length ? '' : contacts.length ? t('Search contacts or type a username') : t('GitHub username')}
          autoComplete="off"
        />
      </div>
      {(shown.length > 0 || onGitHub.length > 0 || typed) && (
        <ul className="picker-list" role="listbox" aria-label={t('People')} aria-multiselectable="true">
          {[...shown, ...onGitHub].map((l, i) => {
            const on = has(l);
            return (
              <li key={l} role="option" aria-selected={on}>
                <button type="button" className={`picker-item${on ? ' on' : ''}`} disabled={disabled} onClick={() => toggle(l)}>
                  <Avatar name={l} login={l} size="sm" />
                  <span className="name">{l}</span>
                  {i >= shown.length && <span className="small muted">GitHub</span>}
                  <span className="picker-mark">{on && Icon.check(14)}</span>
                </button>
              </li>
            );
          })}
          {typed && (
            <li role="option" aria-selected={false}>
              <button type="button" className="picker-item" disabled={disabled} onClick={() => toggle(typed)}>
                <Avatar name={typed} login={typed} size="sm" />
                <span className="name">{tx('Add {name}', { name: <strong>{typed}</strong> })}</span>
                <span className="picker-mark">{Icon.plus()}</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
