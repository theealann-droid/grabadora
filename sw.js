// Service worker de la Grabadora: modo sin conexión.
// Red primero (con límite de ~3 s) y caída a caché, para que las actualizaciones lleguen solas.
// Al cambiar cualquier archivo de la app, sube VERSION para renovar la precaché.
const VERSION = 'v1';
const CACHE = `grabadora-${VERSION}`;
const ARCHIVOS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './storage.js',
  './recorder.js',
  './recorder-worklet.js',
  './waveview.js',
  './player.js',
  './edl.js',
  './dsp.js',
  './wav.js',
  './engine-worker.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-256.png',
  './icon-512.png',
  './apple-touch-icon.png',
];
const ESPERA_RED_MS = 3000;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ARCHIVOS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(claves => Promise.all(claves
        .filter(k => k.startsWith('grabadora-') && k !== CACHE)
        .map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function redConLimite(req, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req).then(r => { clearTimeout(t); resolve(r); }, err => { clearTimeout(t); reject(err); });
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const navegacion = req.mode === 'navigate';
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const r = await redConLimite(req, ESPERA_RED_MS);
      if (r && r.ok && r.type === 'basic') {
        const copia = r.clone();
        cache.put(navegacion ? './index.html' : req, copia).catch(() => {});
      }
      return r;
    } catch (err) {
      const guardada = await cache.match(req, { ignoreSearch: true })
        || (navegacion ? (await cache.match('./index.html')) || (await cache.match('./')) : null);
      if (guardada) return guardada;
      throw err;
    }
  })());
});
