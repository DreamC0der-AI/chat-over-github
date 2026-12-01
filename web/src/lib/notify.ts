// New-message alerts while the app is open in a tab but not in front: a system notification, a
// count on the tab title and icon, and a sound. No server: the app's own sync finds the messages
// (Session.onArrival), and this only shows them. Choices are per browser (localStorage).
import type { Arrival, Session } from './session';
import { t, tPreview } from '../i18n';

const NOTIFY_KEY = 'cog.notify';
const SOUND_KEY = 'cog.notifySound';
const APP = 'Chat over GitHub';

function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* private mode: for this visit only */ }
}
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
export function onNotifyPrefs(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}

/** What this browser allows: 'unsupported', or the permission ('default' = not asked yet). */
export function notifyPermission(): 'unsupported' | NotificationPermission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}
/** Notifications on: chosen here and allowed by the browser. */
export function notifyOn() {
  return read(NOTIFY_KEY) === 'on' && notifyPermission() === 'granted';
}
/** Turn notifications on (asks the browser, so call it from a click) or off. Returns whether they are on. */
export async function setNotify(on: boolean): Promise<boolean> {
  if (on && notifyPermission() === 'default') await Notification.requestPermission().catch(() => undefined);
  write(NOTIFY_KEY, on ? 'on' : 'off');
  changed();
  return notifyOn();
}
export function soundOn() {
  return read(SOUND_KEY) === 'on';
}
export function setSound(on: boolean) {
  write(SOUND_KEY, on ? 'on' : 'off');
  if (on) void beep();
  changed();
}

// ---- sound: a short two-note chime, made here (no file to load) ----

let audio: AudioContext | undefined;
/** Browsers let a page play sound only after a click: the first one in this tab gets it ready. */
function readyAudio() {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
  } catch {
    /* no Web Audio */
  }
}
async function beep() {
  readyAudio();
  if (!audio) return;
  const t = audio.currentTime + 0.01;
  for (const [i, f] of [880, 1320].entries()) {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    const s = t + i * 0.12;
    g.gain.setValueAtTime(0, s);
    g.gain.linearRampToValueAtTime(0.15, s + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, s + 0.25);
    o.connect(g).connect(audio.destination);
    o.start(s);
    o.stop(s + 0.3);
  }
}

// ---- the tab icon with a count ----

let iconImg: HTMLImageElement | undefined;
const originals = new Map<HTMLLinkElement, { href: string; type: string }>();
function iconLinks() {
  return [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
}
function setIcon(badge: string | undefined) {
  const links = iconLinks();
  for (const l of links) if (!originals.has(l)) originals.set(l, { href: l.href, type: l.type });
  if (!badge) {
    for (const [l, o] of originals) {
      l.href = o.href;
      l.type = o.type;
    }
    return;
  }
  const draw = () => {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const x = c.getContext('2d');
    if (!x || !iconImg) return;
    x.drawImage(iconImg, 0, 0, 64, 64);
    x.fillStyle = '#cf222e';
    x.beginPath();
    x.arc(44, 20, 19, 0, Math.PI * 2);
    x.fill();
    x.fillStyle = '#fff';
    x.font = `bold ${badge.length > 1 ? 22 : 28}px -apple-system, "Segoe UI", sans-serif`;
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText(badge, 44, 21);
    const url = c.toDataURL('image/png');
    for (const l of links) {
      l.type = 'image/png';
      l.href = url;
    }
  };
  if (iconImg?.complete) return draw();
  iconImg = new Image();
  iconImg.onload = draw;
  iconImg.src = originals.values().next().value?.href ?? '/favicon.svg';
}

// ---- through the service worker (public/sw.js) ----

// Phones show notifications only through a service worker (the installed app has one): there
// `new Notification()` throws. Where the worker runs, it shows them on computers too, so they can
// still be closed (the app locks) and clicked after the page reloads.
type Reg = ServiceWorkerRegistration;
async function registration(): Promise<Reg | undefined> {
  try {
    if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return undefined;
    return (await navigator.serviceWorker.getRegistration()) ?? undefined;
  } catch {
    return undefined;
  }
}
/** Close the worker's notifications: one tag, or every chat's (not the locked notice). */
async function closeWorkerNotes(tag?: string) {
  const reg = await registration();
  if (!reg) return;
  for (const n of await reg.getNotifications(tag ? { tag } : undefined).catch(() => [])) {
    if (tag || (n.tag.startsWith('cog-') && n.tag !== 'cog-locked')) n.close();
  }
}

// ---- wiring ----

/** Start showing alerts for this session. Returns the stop. */
export function startNotifier(session: Session): () => void {
  const shown = new Map<string, { n: number; note?: Notification }>();
  let lastSound = 0;
  const close = (tag: string) => {
    shown.get(tag)?.note?.close();
    shown.delete(tag);
    void closeWorkerNotes(tag);
  };

  const show = (a: Arrival) => {
    if (soundOn() && Date.now() - lastSound > 3000) {
      lastSound = Date.now();
      void beep();
    }
    if (!notifyOn()) return;
    const tag = a.locked ? 'cog-locked' : `cog-${a.convo}`;
    const was = shown.get(tag);
    const n = (was?.n ?? 0) + 1;
    // One notification per chat, replaced as more come; locked, no names and no text.
    const title = a.locked ? APP : n > 1 ? `${a.title} (${n})` : a.title;
    const body = a.locked ? t('Something new') : a.dm ? tPreview(a.text) : `@${a.from}: ${tPreview(a.text)}`;
    const hash = a.locked ? '' : `#/c/${encodeURIComponent(a.convo)}`;
    const opts = { body, tag, icon: '/apple-touch-icon.png', silent: true, data: { hash } };
    shown.set(tag, { n });
    void registration().then(async (reg) => {
      if (reg) {
        // Same tag: it replaces the one before.
        await reg.showNotification(title, opts);
        return;
      }
      was?.note?.close();
      const note = new Notification(title, opts);
      note.onclick = () => {
        window.focus();
        if (hash) location.hash = hash;
        note.close();
      };
      if (shown.get(tag)?.n === n) shown.set(tag, { n, note });
    }).catch(() => {
      // A phone browser tab (not the installed app) can't show them: the count and sound still work.
    });
  };
  session.onArrival = show;
  // Locking puts the messages away: their text doesn't stay on screen in notifications either.
  session.onLocking = () => {
    for (const tag of [...shown.keys()]) if (tag !== 'cog-locked') shown.get(tag)?.note?.close();
    for (const tag of [...shown.keys()]) if (tag !== 'cog-locked') shown.delete(tag);
    return closeWorkerNotes();
  };
  // Opened locked (after a lock, or a reload): any chat's notification left from before goes.
  if (session.phase === 'locked') void closeWorkerNotes();
  // A notification clicked through the service worker: it asks this tab to open the chat.
  const onWorkerMessage = (e: MessageEvent) => {
    const d = e.data as { type?: string; hash?: string } | undefined;
    if (d?.type === 'open-chat' && typeof d.hash === 'string' && d.hash.startsWith('#/c/')) location.hash = d.hash;
  };
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', onWorkerMessage);

  let title = '';
  let badge: string | undefined;
  const update = () => {
    const n = session.newCount;
    const locked = session.phase === 'locked' && session.lockedNew;
    const t = n ? `(${n}) ${APP}` : locked ? `(•) ${APP}` : APP;
    if (t !== title) document.title = title = t;
    const b = n ? (n > 9 ? '9+' : String(n)) : locked ? '•' : undefined;
    if (b !== badge) {
      badge = b;
      setIcon(b);
      const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
      if (b) void nav.setAppBadge?.(n || undefined).catch(() => undefined);
      else void nav.clearAppBadge?.().catch(() => undefined);
    }
  };
  const back = () => {
    if (!session.looking()) return;
    session.backInView();
    for (const tag of [...shown.keys()]) {
      // Locked, the notice stays until the app opens: the lock screen still has news.
      if (tag === 'cog-locked' && session.phase === 'locked') continue;
      close(tag);
    }
    update();
  };
  const unsub = session.subscribe(() => {
    update();
    if (session.phase !== 'locked' && shown.has('cog-locked')) close('cog-locked');
  });
  const onClick = () => readyAudio();
  addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  addEventListener('pointerdown', onClick, { once: true });
  addEventListener('keydown', onClick, { once: true });
  update();
  return () => {
    session.onArrival = undefined;
    session.onLocking = undefined;
    if ('serviceWorker' in navigator) navigator.serviceWorker.removeEventListener('message', onWorkerMessage);
    unsub();
    removeEventListener('focus', back);
    document.removeEventListener('visibilitychange', back);
    removeEventListener('pointerdown', onClick);
    removeEventListener('keydown', onClick);
  };
}
