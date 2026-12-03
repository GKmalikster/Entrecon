// Entrecon service worker: the app shell works offline (passes and QR codes stay on the phone).
// The API is always fetched live.
const V = 'entrecon-v1';
const SHELL = ['./', './index.html', './door.html', './manifest.webmanifest', './icons/icon-192.png', './vendor/jsQR.js'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate' || /\.html$|\/config\.js$/.test(u.pathname)) {
    // pages: network first, fall back to the cached copy when offline
    e.respondWith(fetch(e.request).then((r) => { const c = r.clone(); caches.open(V).then((x) => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request).then((r) => r || caches.match('./index.html'))));
    return;
  }
  if (/\/(img|logos|icons|vendor)\//.test(u.pathname)) {
    // images and scripts: cache first
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request).then((n) => { const c = n.clone(); caches.open(V).then((x) => x.put(e.request, c)); return n; })));
  }
});
