import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CONFIG } from './config';
import type { Session } from './lib/session';
import { useNewVersion } from './lib/update-check';
import { reloadLatest } from './lib/offline';
import { groupPattern, safeAvatar } from './lib/group-avatar';
import { avatarFailed, useAvatar } from './lib/avatars';
import { dateLocale, t, tr } from './i18n';

export function useSession(s: Session) {
  useSyncExternalStore(s.subscribe, s.getVersion);
  return s;
}

export function useHash(): string {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const on = () => setH(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return h.replace(/^#/, '') || '/';
}
export const go = (path: string) => {
  location.hash = path;
};

/** Six avatar tints; the colours for each theme are --t0..--t5 in styles.css. */
const TINTS = 6;
function tint(key: string) {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const i = h % TINTS;
  return [`var(--t${i}-bg)`, `var(--t${i}-fg)`] as const;
}
export function initials(name: string) {
  const parts = name.replace(/^@/, '').split(/[\s_-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase();
}

export function Avatar({ name, login, square, size }: { name: string; login?: string; square?: boolean; size?: 'xs' | 'sm' | 'lg' | 'xl' }) {
  const [bg, fg] = tint(name);
  // A kept copy shows at once; a newer one replaces it only if the CDN says it changed.
  const a = useAvatar(login);
  return (
    <span className={`avatar${square ? ' square' : ''}${size ? ' ' + size : ''}`} style={{ background: bg, color: fg }} aria-hidden="true">
      {login && a && 'src' in a ? <img src={a.src} alt="" decoding="sync" onError={() => avatarFailed(login)} referrerPolicy="no-referrer" /> : a && 'failed' in a ? initials(name) : login ? null : initials(name)}
    </span>
  );
}

/** A group's picture: the one an admin set, else the pattern every member draws from the group id. */
export function GroupAvatar({ id, picture, size }: { id: string; picture?: string; size?: 'xs' | 'sm' | 'lg' | 'xl' }) {
  const src = safeAvatar(picture);
  const pat = src ? undefined : groupPattern(id);
  return (
    <span className={`avatar square group-avatar${size ? ' ' + size : ''}`} style={pat ? { background: `var(--t${pat.tint}-bg)`, color: `var(--t${pat.tint}-fg)` } : undefined} aria-hidden="true">
      {src ? <img src={src} alt="" /> : <svg viewBox="0 0 10 10" width="100%" height="100%"><path d={pat!.d} fill="currentColor" /></svg>}
    </span>
  );
}

const P = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
export const Icon = {
  logo: () => <img src="/logo.svg" alt="" />,
  lock: (s = 12) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} strokeWidth={2.4} aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
  ),
  unlock: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 7.8-1.2" /></svg>
  ),
  key: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="8" cy="15" r="4" /><path d="m10.8 12.2 9.2-9.2M16 7l3 3M14 9l2 2" /></svg>
  ),
  keypad: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">{[5, 12, 19].flatMap((y) => [5, 12, 19].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.9" />))}</svg>
  ),
  plus: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} strokeWidth={2.2} aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
  ),
  people: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14a6.5 6.5 0 0 1 3 6" /></svg>
  ),
  clip: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7" /></svg>
  ),
  more: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9" /><circle cx="12" cy="12" r="1.9" /><circle cx="19" cy="12" r="1.9" /></svg>
  ),
  send: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} strokeWidth={2.4} aria-hidden="true"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" /></svg>
  ),
  compose: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" /><path d="M18.4 2.6a2 2 0 0 1 2.9 2.9L12 14.7 8 16l1.3-4z" /></svg>
  ),
  search: (s = 14) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} strokeWidth={2.2} aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
  ),
  info: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5h.01" /></svg>
  ),
  copy: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></svg>
  ),
  reply: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>
  ),
  edit: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
  ),
  forward: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" /></svg>
  ),
  pin: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M12 17v5" /><path d="M9 3h6l-1 6 3.5 3.5V15h-11v-2.5L10 9z" /></svg>
  ),
  unpin: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M12 17v5" /><path d="M9 3h6l-1 6 3.5 3.5V15h-11v-2.5L10 9z" /><path d="m3 3 18 18" /></svg>
  ),
  link: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2" /></svg>
  ),
  trash: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" /></svg>
  ),
  exit: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10" /></svg>
  ),
  block: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m5.7 5.7 12.6 12.6" /></svg>
  ),
  back: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
  ),
  camera: (s = 12) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} strokeWidth={2.4} aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>
  ),
  close: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
  ),
  download: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" /></svg>
  ),
  file: (s = 20) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></svg>
  ),
  refresh: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} strokeWidth={2.4} aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v4.5h-4.5" /></svg>
  ),
  alert: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} strokeWidth={2.4} aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5M12 16h.01" /></svg>
  ),
  image: (s = 20) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="9" cy="10" r="1.8" /><path d="m21 16-5-5-9 9" /></svg>
  ),
  globe: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3" /></svg>
  ),
  help: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.8" /><circle cx="12" cy="17.2" r=".4" fill="currentColor" /></svg>
  ),
  palette: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" /></svg>
  ),
  devices: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><rect x="2" y="4" width="15" height="11" rx="2" /><path d="M6 19h7M9.5 15v4" /><rect x="16" y="9" width="6" height="11" rx="1.5" /></svg>
  ),
  bell: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9" /><path d="M10 20a2 2 0 0 0 4 0" /></svg>
  ),
  bellOff: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M8.6 3.9A6 6 0 0 1 18 9c0 2.6.5 4.4 1 5.6M17 16.5H3.5S6 15 6 9c0-.6.1-1.2.3-1.8" /><path d="M10 20a2 2 0 0 0 4 0" /><path d="m3 3 18 18" /></svg>
  ),
  privacy: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.4 8.3 8 9 4.6-.7 8-4 8-9V6z" /><path d="m9 12 2 2 4-4" /></svg>
  ),
  storage: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><ellipse cx="12" cy="5.5" rx="8" ry="2.5" /><path d="M4 5.5v13c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-13M4 12c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5" /></svg>
  ),
  person: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>
  ),
  chevron: (dir: 'right' | 'up' | 'down' = 'right') => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><path d={dir === 'up' ? 'm6 15 6-6 6 6' : dir === 'down' ? 'm6 9 6 6 6-6' : 'm9 18 6-6-6-6'} /></svg>
  ),
  check: (s = 16) => (
    <svg width={s} height={s} viewBox="0 0 24 24" {...P} strokeWidth={2.6} aria-hidden="true"><path d="M5 12.5 10 17l9-10" /></svg>
  ),
  gear: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" {...P} aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
  ),
};

/** Open dialogs, newest last: Escape closes only the one on top. */
const openModals: object[] = [];

/** An on/off switch. */
export function Switch({ id, on, disabled, onChange }: { id: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button id={id} type="button" role="switch" aria-checked={on} className={`switch${on ? ' on' : ''}`} disabled={disabled} onClick={() => onChange(!on)}>
      <span className="switch-knob" />
    </button>
  );
}

export function Modal({ title, onClose, children, className }: { title: string; onClose: () => void; children: ReactNode; className?: string }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const me = {};
    openModals.push(me);
    const k = (e: KeyboardEvent) => e.key === 'Escape' && openModals[openModals.length - 1] === me && close.current();
    addEventListener('keydown', k);
    return () => {
      openModals.splice(openModals.indexOf(me), 1);
      removeEventListener('keydown', k);
    };
  }, []);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${className ? ' ' + className : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="btn icon" onClick={onClose} aria-label={t('Close')}>{Icon.close()}</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

/**
 * The app's status notices, all in one place: above the message box in a chat, else floating at
 * the bottom. A newer build comes first; a sync problem (it retries by itself) next.
 */
let composers = 0;
const composerListeners = new Set<() => void>();
const composerCount = (n: number) => {
  composers += n;
  composerListeners.forEach((l) => l());
};

export function Notices({ sync }: { sync?: string }) {
  // Registers this message box's spot, so the floating copy (FloatingNotices) stands down.
  useEffect(() => {
    composerCount(1);
    return () => composerCount(-1);
  }, []);
  return <NoticeList sync={sync} />;
}

function NoticeList({ sync }: { sync?: string }) {
  const newer = useNewVersion();
  if (newer) {
    return (
      <div className="notice info" role="status">
        <span className="notice-icon">{Icon.refresh()}</span>
        <span className="notice-text">{t('New version available')}</span>
        <button className="btn primary small" onClick={() => void reloadLatest()}>{t('Reload')}</button>
      </div>
    );
  }
  if (!sync) return null;
  return (
    <div className="notice warn" role="status">
      <span className="notice-icon">{Icon.alert()}</span>
      <span className="notice-text">{tr(sync)}</span>
    </div>
  );
}

/** Notices where no chat's message box is on screen (chat list, settings, an ended chat). */
export function FloatingNotices() {
  const n = useSyncExternalStore(
    (l) => {
      composerListeners.add(l);
      return () => composerListeners.delete(l);
    },
    () => composers,
  );
  const newer = useNewVersion();
  if (n > 0 || !newer) return null;
  return <div className="notice-float"><NoticeList /></div>;
}

export function ErrorFlash({ error }: { error?: string }) {
  if (!error) return null;
  return <div className="flash error" role="alert">{tr(error)}</div>;
}

export function timeLabel(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(dateLocale(), { hour: 'numeric', minute: '2-digit' });
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return t('Yesterday');
  if (now.getTime() - ts < 6 * 86_400_000) return d.toLocaleDateString(dateLocale(), { weekday: 'short' });
  return d.toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' });
}

/** Run an async action with busy and error state. `doing` names the running action, for the button that shows a spinner. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [doing, setDoing] = useState<string>();
  const [error, setError] = useState<string>();
  const run = async <T,>(fn: () => Promise<T>, tag?: string): Promise<T | undefined> => {
    setBusy(true);
    setDoing(tag);
    setError(undefined);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setBusy(false);
      setDoing(undefined);
    }
  };
  return { busy, doing, error, setError, run };
}

/** Where to put a floating box (menu or hint) next to its trigger, kept inside the window. */
function place(trigger: HTMLElement, width: number, height: number, align: 'start' | 'end') {
  const r = trigger.getBoundingClientRect();
  const left = Math.max(8, Math.min(align === 'end' ? r.right - width : r.left + r.width / 2 - width / 2, innerWidth - width - 8));
  const below = r.bottom + 6 + height <= innerHeight - 8 || r.top < height + 14;
  return { left, top: below ? r.bottom + 6 : r.top - 6 - height };
}

/** True while `on`, and for at least `ms` once it turned on: a quick sync still shows one whole breath. */
function useHeld(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(on);
  const since = useRef(0);
  useEffect(() => {
    if (on) {
      if (!held) since.current = Date.now();
      setHeld(true);
      return;
    }
    const left = since.current + ms - Date.now();
    if (left <= 0) return setHeld(false);
    const t = setTimeout(() => setHeld(false), left);
    return () => clearTimeout(t);
  }, [on]);
  return on || held;
}

/** The account bar's dot (and the chat bar's, on a phone): green and still when up to date, breathing while catching up, amber on a problem. */
export function SyncDot({ session, className = '' }: { session: Session; className?: string }) {
  const err = session.lastPollError;
  const syncing = useHeld(session.syncing(), 1600);
  const label = err ? t('Sync problem') : syncing ? t('Syncing…') : t('Up to date');
  const text = `${err ? t('Sync problem: {error}', { error: tr(err) }) : label}${session.rateRemaining !== undefined ? t('. {n} GitHub requests left this hour.', { n: session.rateRemaining.toLocaleString(dateLocale()) }) : ''}`;
  return (
    <Hint className={`sync-dot${err ? ' warn' : ''}${syncing ? ' syncing' : ''} ${className}`.trim()} label={label} text={text}>
      <span />
    </Hint>
  );
}

/** A round "?" that shows a short explanation on hover, focus or tap. Keeps the screen itself quiet. */
export function Hint({ text, children, label, className }: { text: ReactNode; children?: ReactNode; label?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (open && btn.current && pop.current) setPos(place(btn.current, pop.current.offsetWidth, pop.current.offsetHeight, 'start'));
    else setPos(undefined);
  }, [open]);
  return (
    <span className="hint-wrap" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        ref={btn}
        type="button"
        className={className ?? 'hint'}
        aria-label={label ?? t('More information')}
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); }}
      >
        {children ?? '?'}
      </button>
      {open && <span ref={pop} role="tooltip" className="hint-pop" style={pos ? { ...pos, visibility: 'visible' } : undefined}>{text}</span>}
    </span>
  );
}

/** A button that opens a small floating menu. `children` gets a `close` function. */
export function Menu({ label, className = 'btn icon ghost', icon, keepOnResize, children }: { label: string; className?: string; icon?: ReactNode; /** For buttons beside a text box: a phone keyboard closing resizes the window, which must not shut the menu. */ keepOnResize?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open && btn.current && pop.current) setPos(place(btn.current, pop.current.offsetWidth, pop.current.offsetHeight, 'end'));
    else setPos(undefined);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    const shut = () => {
      if (!keepOnResize) setOpen(false);
      else if (btn.current && pop.current) setPos(place(btn.current, pop.current.offsetWidth, pop.current.offsetHeight, 'end'));
    };
    addEventListener('mousedown', away);
    addEventListener('keydown', away);
    addEventListener('resize', shut);
    return () => {
      removeEventListener('mousedown', away);
      removeEventListener('keydown', away);
      removeEventListener('resize', shut);
    };
  }, [open]);
  return (
    <>
      <button ref={btn} type="button" className={`${className}${open ? ' open' : ''}`} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
        {icon ?? Icon.more()}
      </button>
      {open && (
        <div ref={pop} className="menu" role="menu" aria-label={label} style={pos ? { ...pos, visibility: 'visible' } : undefined}>
          {children(() => setOpen(false))}
        </div>
      )}
    </>
  );
}

export function MenuItem({ icon, danger, disabled, onClick, children }: { icon?: ReactNode; danger?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitem" className={`menu-item${danger ? ' danger' : ''}`} disabled={disabled} onClick={onClick}>
      <span className="menu-icon">{icon}</span>
      <span>{children}</span>
    </button>
  );
}

/* Confirmations and short notices, drawn by the app instead of the browser. */
export interface AskOptions { title: string; body?: string; confirm: string; danger?: boolean }
let askImpl: (o: AskOptions) => Promise<boolean> = (o) => Promise.resolve(window.confirm(o.body ? `${o.title}\n\n${o.body}` : o.title));
let toastImpl: (text: string) => void = (text) => console.warn(text);
/** Ask before doing something that can't be undone. Resolves true when the person confirms. */
export const ask = (o: AskOptions): Promise<boolean> =>
  // The local end-to-end test (mock build only) answers yes without the dialog.
  CONFIG.mock && (window as { __autoConfirm?: boolean }).__autoConfirm ? Promise.resolve(true) : askImpl(o);
export const toast = (text: string) => toastImpl(tr(text));

export function Overlays() {
  const [req, setReq] = useState<{ o: AskOptions; done: (ok: boolean) => void }>();
  const [note, setNote] = useState<string>();
  useEffect(() => {
    askImpl = (o) => new Promise((done) => setReq({ o, done }));
    let t: ReturnType<typeof setTimeout>;
    toastImpl = (text) => {
      setNote(text);
      clearTimeout(t);
      t = setTimeout(() => setNote(undefined), 6000);
    };
    return () => clearTimeout(t);
  }, []);
  const answer = (ok: boolean) => {
    req?.done(ok);
    setReq(undefined);
  };
  return (
    <>
      {req && (
        <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && answer(false)}>
          <div className="modal confirm" role="alertdialog" aria-modal="true" aria-label={req.o.title}>
            <div className="modal-body">
              <h3>{req.o.title}</h3>
              {req.o.body && <p className="muted">{req.o.body}</p>}
              <div className="confirm-actions">
                <button className="btn" autoFocus onClick={() => answer(false)}>{t('Cancel')}</button>
                <button className={`btn ${req.o.danger ? 'danger solid' : 'primary'}`} onClick={() => answer(true)}>{req.o.confirm}</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {note && <div className="toast" role="status" onClick={() => setNote(undefined)}>{note}</div>}
    </>
  );
}
