/**
 * FolioPWA Service Worker
 * Strategy:
 *  - Static assets (CSS, JS, fonts) → Cache-first
 *  - HTML pages → Network-first with offline fallback
 *  - API/SSE requests → Network-only (real-time, never cache)
 */

const CACHE_NAME = 'folio-pwa-v1';
const STATIC_ASSETS = [
  '/static/css/style.css',
  '/static/js/app.js',
  '/static/icons/icon-192.png',
  '/static/icons/icon-512.png',
  '/static/manifest.json',
];

/* ─── Install ─────────────────────────────────────────────────────────────── */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS).catch((err) => {
        console.warn('[SW] Some static assets failed to cache', err);
      });
    })
  );
  self.skipWaiting();
});

/* ─── Activate ────────────────────────────────────────────────────────────── */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

/* ─── Fetch ───────────────────────────────────────────────────────────────── */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Never intercept SSE or API calls
  if (url.pathname.startsWith('/api/')) {
    return; // pass-through to network
  }

  // Static assets → cache-first
  if (url.pathname.startsWith('/static/')) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  // HTML (root "/") → network-first with offline fallback
  if (request.mode === 'navigate' || request.headers.get('Accept')?.includes('text/html')) {
    event.respondWith(
      fetch(request).catch(() => {
        return caches.match('/') || new Response(
          `<!DOCTYPE html><html><head><meta charset="utf-8"><title>FolioPWA — Offline</title>
          <style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0b0e14;color:#e2e8f0;text-align:center}
          h1{font-size:1.5rem;margin-bottom:1rem}p{color:#7b8a9e}</style></head>
          <body><div><h1>📶 You're offline</h1><p>FolioPWA needs a connection to fetch live prices.<br>Please reconnect and refresh.</p></div></body></html>`,
          { headers: { 'Content-Type': 'text/html' } }
        );
      })
    );
    return;
  }
});
