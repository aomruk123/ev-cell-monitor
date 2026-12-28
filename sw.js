// เปิดใช้ในรถได้แม้ไม่มีเน็ต: ใช้ไฟล์ใหม่ก่อน ถ้าไม่มีเน็ตค่อยใช้ที่เก็บไว้
const CACHE = 'evcell-3';
const FILES = ['./', 'index.html', 'styles.css', 'js/elm.js', 'js/profiles.js', 'js/sim.js', 'js/diag.js', 'js/app.js', 'manifest.webmanifest', 'icon.svg'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('evcell-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
