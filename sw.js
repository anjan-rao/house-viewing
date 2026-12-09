// Offline start: keep the app's own files, plus the Google sign-in script and fonts once seen.
const CACHE = 'hv-v1';
const SHELL = ['./', './index.html', './app.js', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png'];
const RUNTIME_HOSTS = ['accounts.google.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  // Add files one by one so a missing icon never blocks offline start
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // Never cache data or sign-in calls
  if (url.hostname.endsWith('googleapis.com') && !url.hostname.startsWith('fonts')) return;
  const own = url.origin === self.location.origin;
  const gsiScript = url.hostname === 'accounts.google.com' && url.pathname.startsWith('/gsi/client');
  if (!own && !gsiScript && !RUNTIME_HOSTS.slice(1).includes(url.hostname)) return;
  // Network first for the app's own files (so updates arrive), cache as fallback offline
  e.respondWith(
    fetch(e.request).then(res => {
      if (res && (res.ok || res.type === 'opaque')) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match(e.request, {ignoreSearch: own}).then(r => r || (own ? caches.match('./index.html') : undefined)))
  );
});
