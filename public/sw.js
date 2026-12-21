const CACHE_VERSION = 'v5';
const SHELL_CACHE = `flyover-shell-${CACHE_VERSION}`;
const CDN_CACHE = `flyover-cdn-${CACHE_VERSION}`;
const API_CACHE = `flyover-api-${CACHE_VERSION}`;
const VALID_CACHES = new Set([SHELL_CACHE, CDN_CACHE, API_CACHE]);

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css?v=10',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/js/app.mjs?v=13',
  '/js/pwa.mjs',
  '/js/gdrive-ui.mjs',
  '/js/runlab-handoff.mjs',
  '/js/studio-state.mjs',
  '/js/dom-bindings.mjs',
  '/js/tcx-parser.mjs',
  '/js/flyover-math.mjs',
  '/js/map-scene.mjs',
  '/js/route-renderer.mjs',
  '/js/hud-renderer.mjs',
  '/js/canvas-utils.mjs',
  '/js/exporter.mjs',
  '/samples/marin-headlands-trail-run.tcx',
  '/samples/alpe-dhuez-climb.tcx',
  '/samples/central-park-tempo.tcx'
];

const CDN_ASSETS = [
  'https://cdn.jsdelivr.net/npm/maplibre-gl@5.10.0/dist/maplibre-gl.css',
  'https://cdn.jsdelivr.net/npm/maplibre-gl@5.10.0/dist/maplibre-gl.js',
  'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.4/build/mp4-muxer.mjs'
];

const ALLOWED_CDN_HOSTS = new Set(['cdn.jsdelivr.net']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shellCache = await caches.open(SHELL_CACHE);
      await shellCache.addAll(SHELL_ASSETS);

      const cdnCache = await caches.open(CDN_CACHE);
      await Promise.allSettled(
        CDN_ASSETS.map(async (url) => {
          const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
          if (res.ok) {
            await cdnCache.put(url, res);
          }
        })
      );
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !VALID_CACHES.has(k)).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

async function handleNavigation(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put('/index.html', response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached =
      (await caches.match('/index.html')) ||
      (await caches.match('/')) ||
      (await caches.match(request, { ignoreSearch: true }));
    if (cached) return cached;
    return new Response('Flyover Studio is offline and the app shell is not cached yet.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

async function handleGdriveApi(request) {
  const cache = await caches.open(API_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await cache.match(request, { ignoreSearch: false });
    if (cached) return cached;
    return new Response(JSON.stringify({ ok: false, error: 'Offline — Google Drive cache unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
}

async function handleStaleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = (await cache.match(request)) || (await cache.match(request, { ignoreSearch: true }));
  const networkPromise = fetch(request)
    .then((response) => {
      if (response.ok) {
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    return cached;
  }
  const networkResponse = await networkPromise;
  if (networkResponse) return networkResponse;
  return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

async function handleCdnAsset(request) {
  const cache = await caches.open(CDN_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Version-pinned CDN libraries (MapLibre GL JS + mp4-muxer)
  if (url.origin !== self.location.origin) {
    if (ALLOWED_CDN_HOSTS.has(url.hostname)) {
      event.respondWith(handleCdnAsset(request));
    }
    // External map tiles / DEM tiles pass straight through untouched
    return;
  }

  // Never cache live encoder or health endpoints
  if (url.pathname === '/api/health' || url.pathname.startsWith('/api/encode/')) {
    return;
  }

  // Network-first with offline fallback for Google Drive endpoints
  if (url.pathname.startsWith('/api/gdrive/')) {
    event.respondWith(handleGdriveApi(request));
    return;
  }

  // Skip other API paths
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // Keep headless render entrypoint fresh on network
  if (url.pathname === '/render.html') {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }

  event.respondWith(handleStaleWhileRevalidate(request));
});
