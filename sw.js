/* Stock PWA — 서비스 워커
 * 앱 셸(index/app/seed/manifest/icons)은 미리 캐시해서 오프라인에서도 열리고,
 * 같은 출처의 API(/api/*)는 네트워크 우선, 나머지 정적 파일은 stale-while-revalidate.
 * 외부(야후 파이낸스·CORS 프록시) 요청은 건드리지 않고 브라우저에 그대로 넘긴다.
 */
'use strict';

var VERSION = 'stock-pwa-v1.0.0';
var SHELL = [
  './',
  './index.html',
  './app.js',
  './config.js',
  './seed-data.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon-180.png'
];

var FALLBACK_INDEX = './index.html';

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(VERSION).then(function (cache) {
      // 하나가 실패해도 설치는 계속되도록 개별 처리
      return Promise.all(
        SHELL.map(function (url) {
          return cache.add(new Request(url, { cache: 'reload' })).catch(function () {
            return null;
          });
        })
      );
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (key) {
          if (key !== VERSION) return caches.delete(key);
          return null;
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

function isApi(url) {
  return url.pathname.indexOf('/api/') !== -1;
}

function isAsset(url) {
  return /\.(css|js|json|png|jpg|jpeg|svg|webp|ico|woff2?|txt)$/i.test(url.pathname);
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return; // POST(업데이트/추가/삭제)는 그대로 네트워크로

  var url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }
  if (url.origin !== self.location.origin) return; // 야후·프록시 등 외부 요청은 간섭하지 않음

  // 1) API — 네트워크 우선, 실패하면 캐시(마지막 성공 응답)
  if (isApi(url)) {
    event.respondWith(
      fetch(req)
        .then(function (res) {
          if (res && res.ok) {
            var copy = res.clone();
            caches.open(VERSION).then(function (cache) { cache.put(req, copy); });
          }
          return res;
        })
        .catch(function () {
          return caches.match(req).then(function (hit) {
            if (hit) return hit;
            return new Response(
              JSON.stringify({ error: 'offline', offline: true }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          });
        })
    );
    return;
  }

  // 2) 페이지 이동 — 네트워크 우선(새 버전 반영), 실패 시 캐시된 셸
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(function (res) {
          var copy = res.clone();
          caches.open(VERSION).then(function (cache) { cache.put(FALLBACK_INDEX, copy); });
          return res;
        })
        .catch(function () {
          return caches.match(req).then(function (hit) {
            return hit || caches.match(FALLBACK_INDEX) || caches.match('./');
          });
        })
    );
    return;
  }

  // 3) 정적 자산 — 캐시 우선 + 백그라운드 갱신
  if (isAsset(url)) {
    event.respondWith(
      caches.match(req).then(function (hit) {
        var network = fetch(req)
          .then(function (res) {
            if (res && res.ok) {
              var copy = res.clone();
              caches.open(VERSION).then(function (cache) { cache.put(req, copy); });
            }
            return res;
          })
          .catch(function () { return hit; });
        return hit || network;
      })
    );
  }
});

self.addEventListener('message', function (event) {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
