// Set by scripts/stamp-version.mjs from the contents of the files below. CI fails if it is stale.
const version = '0c15db5f77b0';
const cachePrefix = 'folio-shell:' + self.registration.scope + ':';
const cacheName = cachePrefix + version;
// The app page is stored as './' only: hosts such as Cloudflare Pages redirect index.html to it.
const assets = ['./', './app.js', './ledger.js', './config.js', './store.js', './vault.js', './fingerprint.js', './styles.css', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const scopePath = new URL(self.registration.scope).pathname;

self.addEventListener('install', event => {
  // Bypass the HTTP cache so a new version never stores an older copy of a file.
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets.map(asset => new Request(asset, { cache: 'reload' })))));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(cachePrefix) && name !== cacheName).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});
// The page asks for this when the user selects Reload on the update notice.
self.addEventListener('message', event => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;
  const navigation = event.request.mode === 'navigate';
  // Other pages, such as the privacy policy, load from the network.
  if (navigation && url.pathname !== scopePath && url.pathname !== scopePath + 'index.html') return;
  if (!navigation && !assets.some(asset => new URL(asset, self.registration.scope).href === url.href)) return;
  event.respondWith(caches.open(cacheName).then(async cache => {
    const cached = await cache.match(navigation ? './' : event.request);
    if (!cached) return fetch(event.request);
    // A browser refuses to open a page from a redirected response, so serve a plain copy.
    return cached.redirected ? new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: cached.headers }) : cached;
  }));
});
