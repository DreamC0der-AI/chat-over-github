// Offline opening: keeps a copy of the app (app/index.html and the files it loads) on this device,
// so the app opens at once, and with no connection, from that copy.
//
// - The app lives at /app/; the public front page is at "/". The front page comes from the
//   network, with a stored copy for when there is none (the installed app starts at "/" on
//   phones that added it before the move, and front-route.js sends it on to /app/).
// - Opening the app ("/app/") answers from the copy, then fetches the live page in the background.
//   When the live page loads a newer build, its files are stored first and the page last, so the
//   copy never points at files it doesn't have. The next start runs the new build; an open tab
//   sees the "New version" notice (lib/update-check.ts) and its Reload asks this worker to finish
//   the update first (message "refresh").
// - Safety: a copy older than MAX_AGE is not trusted on its own. The app then waits for the live
//   page as before and uses the copy only when the network fails. So a broken update can never
//   keep anyone on an old build for long; and deploying a changed sw.js replaces this worker.
// - Only the app's own page and static files are handled. GitHub, the Worker's API (/oauth,
//   /invites, /closures, /inbox) and everything else go to the network untouched.
//
// Plain script (not bundled), served with Cache-Control: no-cache (public/_headers).

const CACHE = 'cog-app-v2';
const PAGE = '/app/';
const FRONT = '/';
const MAX_AGE = 3 * 24 * 3600 * 1000; // copy older than this: network first
const KEEP_ASSETS = 14 * 24 * 3600 * 1000; // old builds' files kept this long, for open tabs
const STATIC = ['/theme-init.js', '/front-route.js', '/favicon.svg', '/favicon-32.png', '/logo.svg', '/manifest.webmanifest', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png'];
const STORED = 'x-cog-stored';

self.addEventListener('install', (e) => {
  e.waitUntil(refresh().catch(() => undefined).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('cog-app-') && k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (e) => {
  if (e.data?.type !== 'refresh') return;
  const port = e.ports[0];
  e.waitUntil(
    refresh()
      .then((bundle) => port?.postMessage({ ok: true, bundle }))
      .catch((err) => port?.postMessage({ ok: false, error: String(err) })),
  );
});

// A new-message notification (lib/notify.ts shows them through this worker where it runs) was
// clicked: bring the app's window forward and open that chat, or open the app if none is open.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const h = e.notification.data?.hash;
  const hash = typeof h === 'string' && h.startsWith('#/c/') ? h : '';
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const win = wins.find((c) => { const u = new URL(c.url); return u.origin === self.location.origin && u.pathname.startsWith(PAGE); });
      if (win) {
        await win.focus().catch(() => undefined);
        if (hash) win.postMessage({ type: 'open-chat', hash });
        return;
      }
      await self.clients.openWindow(PAGE + hash);
    })(),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate' && (url.pathname === PAGE || url.pathname === PAGE + 'index.html')) {
    e.respondWith(openApp(e));
  } else if (req.mode === 'navigate' && (url.pathname === FRONT || url.pathname === '/index.html')) {
    e.respondWith(openFront(e));
  } else if (url.pathname.startsWith('/assets/') || STATIC.includes(url.pathname)) {
    e.respondWith(file(req, url.pathname.startsWith('/assets/')));
  }
});

/** The app's page: the stored copy at once (fresh enough), else the network with the copy as fallback. */
async function openApp(e) {
  const cache = await caches.open(CACHE);
  const copy = await cache.match(PAGE);
  const age = copy ? Date.now() - Number(copy.headers.get(STORED) || 0) : Infinity;
  if (copy && age < MAX_AGE) {
    e.waitUntil(refresh().catch(() => undefined));
    return copy;
  }
  try {
    const res = await fetch(e.request, { cache: 'no-store' });
    if (res.ok) e.waitUntil(refresh().catch(() => undefined));
    return res;
  } catch (err) {
    if (copy) return copy;
    throw err;
  }
}

/** The front page: the network, else the stored copy (offline). */
async function openFront(e) {
  try {
    return await fetch(e.request, { cache: 'no-store' });
  } catch (err) {
    const copy = await (await caches.open(CACHE)).match(FRONT);
    if (copy) return copy;
    throw err;
  }
}

/** A static file: stored copy first; else the network, storing build files (they never change). */
async function file(req, immutable) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req.url);
  if (hit && immutable) return hit;
  try {
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') await cache.put(req.url, stamp(res.clone()));
    return res;
  } catch (err) {
    if (hit) return hit;
    throw err;
  }
}

let running;
/**
 * Fetches the live app page; if it loads a build not stored yet, stores that build's files, then
 * the page. The front page and its files are stored too, best effort.
 */
function refresh() {
  running ??= (async () => {
    const res = await fetch(PAGE, { cache: 'no-store' });
    if (!res.ok) throw new Error(`page: HTTP ${res.status}`);
    const html = await res.text();
    const cache = await caches.open(CACHE);
    const refs = (h) => [...h.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    const front = await fetch(FRONT, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : undefined)).catch(() => undefined);
    const files = [...new Set(refs(html))];
    const frontFiles = front ? [...new Set(refs(front))].filter((f) => !files.includes(f)) : [];
    for (const f of frontFiles) {
      if (await cache.match(f)) continue;
      try {
        const r = await fetch(f);
        if (r.ok) await cache.put(f, stamp(r));
      } catch {
        /* the front page's copy is a nicety */
      }
    }
    for (const f of files) {
      if (await cache.match(f)) continue;
      const r = await fetch(f);
      if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
      await cache.put(f, stamp(r));
    }
    await Promise.all(
      STATIC.map(async (f) => {
        try {
          const r = await fetch(f, { cache: 'no-cache' });
          if (r.ok) await cache.put(f, stamp(r));
        } catch {
          /* keep the old one */
        }
      }),
    );
    await cache.put(PAGE, stamp(new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), res.headers));
    if (front) await cache.put(FRONT, stamp(new Response(front, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
    await prune(cache, new Set([...files, ...frontFiles]));
    return /\/assets\/(index-[\w-]+\.js)/.exec(html)?.[1];
  })().finally(() => {
    running = undefined;
  });
  return running;
}

/** Drops earlier builds' files once they are old (an open tab may still load their chunks). */
async function prune(cache, current) {
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/assets/') || current.has(path)) continue;
    const r = await cache.match(req);
    if (Date.now() - Number(r?.headers.get(STORED) || 0) > KEEP_ASSETS) await cache.delete(req);
  }
}

/** The response with the time it was stored (and, for the page, the live page's own headers). */
function stamp(res, from = res.headers) {
  const headers = new Headers(from);
  // The body is stored decoded: drop headers that describe the wire form.
  for (const h of ['content-encoding', 'content-length', 'transfer-encoding']) headers.delete(h);
  headers.set(STORED, String(Date.now()));
  if (res.headers.get('Content-Type')) headers.set('Content-Type', res.headers.get('Content-Type'));
  return new Response(res.body, { status: 200, statusText: 'OK', headers });
}
