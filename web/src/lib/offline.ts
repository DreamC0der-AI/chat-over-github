import { CONFIG } from '../config';

// Offline opening: public/sw.js keeps a copy of the app on this device. See that file for how the
// copy is updated and when it isn't trusted.

/** Starts the service worker (production; in the mock build only when a test asks for it). */
export function initOffline() {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  let wanted = !CONFIG.mock;
  try {
    if (CONFIG.mock) wanted = localStorage.getItem('cog.sw') === '1';
  } catch {
    /* storage blocked */
  }
  if (!wanted) return;
  addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => undefined);
  });
}

/** True when this page came from the stored copy's worker (so it may be one build behind). */
export function fromStoredCopy(): boolean {
  return 'serviceWorker' in navigator && !!navigator.serviceWorker.controller;
}

/**
 * Reloads into the newest build. The stored copy is brought up to date first; if that fails,
 * the worker is removed so the reload comes from the server (the next start adds it again).
 */
export async function reloadLatest() {
  const sw = 'serviceWorker' in navigator ? navigator.serviceWorker.controller : null;
  if (sw) {
    const ok = await new Promise<boolean>((done) => {
      const ch = new MessageChannel();
      const t = setTimeout(() => done(false), 15_000);
      ch.port1.onmessage = (e) => {
        clearTimeout(t);
        done(!!(e.data as { ok?: boolean })?.ok);
      };
      sw.postMessage({ type: 'refresh' }, [ch.port2]);
    });
    if (!ok) {
      const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
      await Promise.all(regs.map((r) => r.unregister()));
    }
  }
  location.reload();
}
