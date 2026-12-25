// Keeps the page itself on the device, so it opens without internet. Items are not cached here.
// VERSION is set by `npm run stamp`; a test fails when it is out of date.
const VERSION = '8e4fe98775aa';
const FILES = ['/', '/style.css', '/app.js', '/lock.js', '/check.js', '/store.js', '/manifest.json', '/icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== VERSION) await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => { if (e.data === 'use-new') self.skipWaiting(); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const key = e.request.mode === 'navigate' ? '/' : url.pathname;
  if (!FILES.includes(key)) return;
  e.respondWith(caches.open(VERSION).then((c) => c.match(key)).then((hit) => hit ?? fetch(e.request)));
});
