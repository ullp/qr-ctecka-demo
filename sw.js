/* QR-Čtečka – service worker: offline balíček aplikace (FR-39)
   ---------------------------------------------------------------------------
   Kapitola 11.7: terén může být bez signálu. Service worker přednačte
   „obal“ aplikace (HTML, CSS, JS a knihovny z CDN), takže se aplikace
   otevře i bez sítě; skeny se ukládají do fronty (app/lib/offline.js)
   a doposílají po obnovení připojení.

   Strategie:
     • obal aplikace (same-origin GET)      → network-first, offline z cache
     • knihovny z CDN (jsdelivr)            → stale-while-revalidate
     • volání API (Supabase, funkce)        → vždy síť (nikdy necachovat data)

   POZOR: service worker vyžaduje HTTPS nebo localhost. */
'use strict';

const VERSION = 'qr-ctecka-v29';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'config.js',
  'app.js',
  'lib/ico.js',
  'lib/ares.js',
  'lib/import.js',
  'lib/labels.js',
  'lib/printing.js',
  'lib/field.js',
  'lib/pdffont.js',
  'lib/protokol.js',
  'lib/exportlib.js',
  'lib/prehled.js',
  'lib/offline.js',
  'lib/entity.js',
  'lib/seznam.js',
  'lib/inventarizace.js',
  'lib/stitky.js',
  'lib/teren.js',
  'lib/registrace.js',
  'lib/platforma.js',
  'lib/cenik.js',
  'lib/tym.js',
  'lib/archiv.js',
  'lib/majetek.js',
  'lib/podpis.js',
  'lib/predavaci-protokol.js',
  'lib/zapujcky.js',
  'lib/revize.js'
];

const CDN = [
  'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js',
  'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(SHELL);
    /* Knihovny z CDN jsou „best effort“ – když jedna selže, instalace
       service workeru nesmí spadnout. */
    await Promise.all(CDN.map((url) => cache.add(url).catch(() => null)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

function isApiRequest(url) {
  return url.pathname.startsWith('/rest/')
    || url.pathname.startsWith('/auth/')
    || url.pathname.startsWith('/functions/')
    || url.pathname.startsWith('/storage/');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  /* Data firem se nikdy necachují – offline režim řeší fronta skenů. */
  if (isApiRequest(url)) return;

  if (url.origin !== self.location.origin) {
    /* CDN: nejdřív z cache, na pozadí obnovit (stale-while-revalidate). */
    event.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(request);
      const network = fetch(request).then((response) => {
        if (response && response.ok) cache.put(request, response.clone());
        return response;
      }).catch(() => null);

      return cached || (await network) || Response.error();
    })());
    return;
  }

  /* Obal aplikace: nejdřív ze sítě (aby uživatel vždy dostal aktuální
     verzi), offline se použije cache. */
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const response = await fetch(request, { cache: 'reload' });
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    } catch (error) {
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      const fallback = await cache.match('index.html');
      return fallback || Response.error();
    }
  })());
});
