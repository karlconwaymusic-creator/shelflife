// LPQ service worker — network-first for app shell, network-only for external images
const CACHE = 'lpq-v104';
const COVERS = 'lpq-covers'; // free covers: kept across versions
const SHELL = [
  './',
  './index.html',
  './privacy.html',
  './styles.css?v=104',
  './logic.js?v=104',
  './app.js?v=104',
  './manifest.json',
  './icon.svg',
  './spotify-logo-white.svg',
  './icon-maskable.svg',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE && k !== COVERS).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
      .then(() => {
        // Tell every open window to reload via postMessage — more reliable than
        // client.navigate() on iOS Safari. The listener is inlined in index.html.
        return self.clients.matchAll({ type: 'window', includeUncontrolled: true })
          .then(clients => clients.forEach(c => c.postMessage({ type: 'SW_RELOAD' })));
      })
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Free covers — kept on the device after the first load (the archive's servers are slow).
  // Fetched with CORS because a copy of an unreadable cross-site response would count as several MB.
  if (e.request.method === 'GET' && url.origin === 'https://coverartarchive.org') {
    e.respondWith(
      caches.open(COVERS).then(async c => {
        const kept = await c.match(url.href);
        if (kept) return kept;
        const res = await fetch(url.href, { mode: 'cors', credentials: 'omit' });
        if (res.ok) await c.put(url.href, res.clone()).catch(() => {});
        return res;
      }).catch(() => new Response('', { status: 408 }))
    );
    return;
  }

  // Other external resources (Spotify album art) — network only
  if (url.origin !== self.location.origin) {
    e.respondWith(
      fetch(e.request).catch(() => new Response('', { status: 408 }))
    );
    return;
  }

  // App shell — network first, fall back to cache when offline
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (e.request.method === 'GET' && res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then(cached => cached || caches.match('./index.html')))
  );
});
