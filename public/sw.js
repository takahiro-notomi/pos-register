// オフラインでもレジ画面を開けるようにする Service Worker。
// レジ画面（HTML・CSS・JS）だけをキャッシュする。API（会計データ）はキャッシュしない。
// いつもはネットワークを優先し、つながらないときだけキャッシュを使う（更新がすぐ反映されるように）。

const CACHE_NAME = 'rental-pos-v1.1.0';
const APP_SHELL = [
  '/register',
  '/css/tokens.css',
  '/css/base.css',
  '/css/register.css',
  '/css/order-ui.css',
  '/js/register.js',
  '/js/checkout.js',
  '/js/order-ui.js',
  '/js/order-editor.js',
  '/js/offline.js',
  '/js/mode.js',
  '/js/device.js',
  '/js/api.js',
  '/js/toast.js',
  '/js/escape.js',
];
const SHELL_PATHS = new Set(APP_SHELL);

// ログイン画面へのリダイレクトなど、レジ画面そのものでない応答はキャッシュしない
function isCacheable(response) {
  return response && response.ok && !response.redirected && response.type === 'basic';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        APP_SHELL.map(async (path) => {
          try {
            const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
            if (isCacheable(res)) await cache.put(path, res);
          } catch {
            // オフラインでインストールされた場合は、次に開いたときに入れる
          }
        })
      );
      await self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('rental-pos-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !SHELL_PATHS.has(url.pathname)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const res = await fetch(req);
        if (isCacheable(res)) cache.put(url.pathname, res.clone());
        return res;
      } catch {
        const cached = await cache.match(url.pathname);
        if (cached) return cached;
        throw new Error('offline and not cached');
      }
    })()
  );
});
