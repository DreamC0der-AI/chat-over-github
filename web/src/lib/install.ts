import { useSyncExternalStore } from 'react';

// Installing the web app: its own window and icon (manifest.webmanifest). There is no service
// worker, so the installed app loads the live build from the server on every start, like a tab.

/** Chrome and Edge's install offer (not in TypeScript's DOM types). */
interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/**
 * How this browser installs the app:
 * - 'app': running as the installed app
 * - 'installed': installed from this tab just now
 * - 'button': Chrome or Edge offers it, so the app's own button can install
 * - 'ios': iPhone or iPad, by hand (Share, then Add to Home Screen)
 * - 'mac-safari': Safari on a Mac, by hand (File, then Add to Dock)
 * - 'menu': a Chromium browser that isn't offering it now (already installed, or not yet)
 * - 'none': this browser can't install web apps (Firefox on a computer)
 */
export type InstallWay = 'app' | 'installed' | 'button' | 'ios' | 'mac-safari' | 'menu' | 'none';

let offer: InstallPrompt | undefined;
let installed = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Called once at start-up, before the browser's offer can arrive (it comes only once per page). */
export function initInstall() {
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // keep it for the Settings button
    offer = e as InstallPrompt;
    changed();
  });
  addEventListener('appinstalled', () => {
    offer = undefined;
    installed = true;
    changed();
  });
  matchMedia('(display-mode: standalone)').addEventListener('change', changed);
}

export function runningAsApp(): boolean {
  return matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

export function installWay(ua = navigator.userAgent, touch = navigator.maxTouchPoints): InstallWay {
  if (runningAsApp()) return 'app';
  if (installed) return 'installed';
  if (offer) return 'button';
  return wayFromBrowser(ua, touch);
}

/** The way when the browser makes no offer, from its user agent alone. */
export function wayFromBrowser(ua: string, touch: number): InstallWay {
  // iPadOS reports itself as a Mac; touch tells them apart.
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1)) return 'ios';
  if (/Chrome|Chromium|Edg\/|Android/.test(ua)) return 'menu';
  if (/Macintosh/.test(ua) && /Version\/(\d+)/.test(ua) && /Safari\//.test(ua)) return Number(/Version\/(\d+)/.exec(ua)![1]) >= 17 ? 'mac-safari' : 'none';
  return 'none';
}

/** Shows Chrome or Edge's install dialog. True if the person installed. */
export async function install(): Promise<boolean> {
  const o = offer;
  if (!o) return false;
  offer = undefined; // an offer can be shown only once
  changed();
  await o.prompt();
  const { outcome } = await o.userChoice;
  if (outcome === 'accepted') installed = true;
  changed();
  return outcome === 'accepted';
}

export function useInstallWay(): InstallWay {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => installWay(),
  );
}

/**
 * The unread count on the installed app's icon (computers: Chrome, Edge, Safari). Browsers that
 * don't badge, or a plain tab, ignore it.
 */
export function showBadge(n: number) {
  const nav = navigator as { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  try {
    const p = n > 0 ? nav.setAppBadge?.(n) : nav.clearAppBadge?.();
    p?.catch(() => undefined);
  } catch {
    /* not allowed here */
  }
}
