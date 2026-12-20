// Kanpan service worker.
//  * Caches only the public application shell (listed below, versioned).
//  * Never caches API responses, contact links or anything with a token:
//    those requests bypass the cache entirely. config.js (public: API address
//    and public push key) is network-first with an offline fallback.
//  * Shows Web Push alerts. The payload carries a title, body and shift id,
//    never a token; a click opens Kanpan, which finds the stored link.
const VERSION = 'kanpan-shell-fe4f158a7aed';
const SHELL = [
  './', './index.html', './manifest.webmanifest',
  './styles/tokens.css', './styles/base.css', './styles/site.css', './styles/app.css', './styles/lab.css', './styles/platform.css',
  './motion.js', './knock.js', './knock-sim.js', './checkin.js', './storage.js', './live-model.js', './demo-store.js', './chart.js',
  './site.js', './checkin-ui.js', './lab.js', './live-ui.js', './dsp.js', './sensor.js', './motion-sim.js',
  './lib/evidence.js', './lib/weather.js', './lib/environment.js', './lib/assessment.js', './lib/advisory.js', './lib/waypoints.js',
  './i18n.js', './prefs.js', './shift-ui.js', './supervisor-ui.js', './evidence-ui.js', './pwa.js', './app.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png', './icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)));
  // No skipWaiting here: the page asks the user before switching versions.
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('kanpan-shell-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', e => { if (e.data === 'skip-waiting') self.skipWaiting(); });

function isShell(url) {
  if (url.origin !== self.location.origin) return false;
  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return false;
  const rel = './' + url.pathname.slice(scope.pathname.length);
  return SHELL.includes(rel === './' ? './' : rel);
}

function isConfig(url) {
  const scope = new URL(self.registration.scope);
  return url.origin === self.location.origin && url.pathname === scope.pathname + 'config.js';
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;            // check-ins etc.: straight to the network
  const url = new URL(req.url);
  if (isConfig(url)) {
    // Public settings (API address, public push key): network first, so a
    // change applies at once; the cached copy only lets an offline restart
    // find the server again and send the saved check-in.
    e.respondWith(caches.open(VERSION).then(cache => fetch(req).then(res => { if (res.ok) cache.put('./config.js', res.clone()); return res; }).catch(() => cache.match('./config.js').then(hit => hit || Response.error()))));
    return;
  }
  if (!isShell(url)) return;                    // API calls and anything unknown: never cached
  // Stale-while-revalidate for the public shell.
  e.respondWith(caches.open(VERSION).then(async cache => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then(res => { if (res.ok && res.type === 'basic') cache.put(req, res.clone()); return res; }).catch(() => null);
    return hit || (await net) || (url.pathname.endsWith('/') ? cache.match('./index.html') : Response.error());
  }));
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Kanpan', body: e.data ? e.data.text() : '' }; }
  const title = typeof d.title === 'string' ? d.title.slice(0, 120) : 'Kanpan';
  const body = typeof d.body === 'string' ? d.body.slice(0, 400) : '';
  e.waitUntil(self.registration.showNotification(title, {
    body, tag: d.tag || 'kanpan', renotify: true, requireInteraction: true,
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
    data: { sid: typeof d.sid === 'string' ? d.sid : null }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const sid = e.notification.data && e.notification.data.sid;
  const target = new URL('./?from=alert' + (sid ? '&sid=' + encodeURIComponent(sid) : '') + '#/alert', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.startsWith(self.registration.scope) && 'navigate' in c) return c.navigate(target).then(w => w && w.focus());
    return self.clients.openWindow(target);
  }));
});

// Background Sync (progressive enhancement): wake any open Kanpan page so it
// retries its outbox. The outbox itself lives in the page's storage, which
// owns the token; the worker never handles tokens.
self.addEventListener('sync', e => {
  if (e.tag !== 'kanpan-outbox') return;
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(list => list.forEach(c => c.postMessage({ type: 'kanpan:flush' }))));
});
