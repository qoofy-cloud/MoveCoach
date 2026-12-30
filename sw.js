// Keeps a copy of the site's own files, so it opens without internet and starts quickly.
//
// Online, pages, scripts and styles always come from the network first, so an update shows up right away.
// Only the big files that practically never change (engine, pieces, sounds) come from the copy first.
// Chess.com requests and the coach's voice files are not touched.

const CACHE = 'movecoach-site-v1';
const RARELY_CHANGES = /\/(vendor|assets)\//;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (ev) => {
  ev.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('movecoach-site-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

const keep = async (req, res) => {
  if (res.ok && res.status === 200) await (await caches.open(CACHE)).put(req, res);
};

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || !url.href.startsWith(self.registration.scope)) return;
  ev.respondWith((async () => {
    const saved = () => caches.match(req, { ignoreSearch: req.mode === 'navigate', cacheName: CACHE });
    if (RARELY_CHANGES.test(url.pathname)) {
      const hit = await saved();
      if (hit) {
        ev.waitUntil(fetch(req).then((res) => keep(req, res)).catch(() => {})); // ready for next time
        return hit;
      }
    }
    try {
      const res = await fetch(req);
      ev.waitUntil(keep(req, res.clone()).catch(() => {}));
      return res;
    } catch (e) {
      const hit = await saved();
      if (hit) return hit;
      throw e;
    }
  })());
});

// The first visit loads its files before this script runs: the page sends the list afterwards.
self.addEventListener('message', (ev) => {
  if (ev.data?.type !== 'keep') return;
  ev.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    for (const url of ev.data.urls) {
      if (new URL(url).origin === location.origin && !(await cache.match(url))) await cache.add(url).catch(() => {});
    }
  })());
});
