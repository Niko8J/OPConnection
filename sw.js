// Service worker de OPConnection: SOLO guarda en el dispositivo las fotos de /imagenes/.
// El resto (index.html, JSON, Firebase...) no se toca, así que las actualizaciones del juego
// siguen llegando igual que siempre.
const CACHE = "opconnection-imagenes-v2";
const MAX_ENTRADAS = 3000; // por encima del total de fotos del juego: solo es un tope de seguridad

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith("opconnection-imagenes-") && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function recortar(cache) {
  const keys = await cache.keys();
  if (keys.length > MAX_ENTRADAS) {
    await Promise.all(keys.slice(0, keys.length - MAX_ENTRADAS).map(k => cache.delete(k)));
  }
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!/\/imagenes\/.+\.(webp|png|jpe?g|gif|svg)$/i.test(url.pathname)) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res && res.ok && res.status === 200) {
      cache.put(req, res.clone()).then(() => recortar(cache)).catch(() => {});
    }
    return res;
  })());
});
