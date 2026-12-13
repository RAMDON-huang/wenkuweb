// 构建号驱动的 shell 缓存名：每次部署 buildId 变化 → 新 SW 自动换缓存，
// 不再依赖手动 bump 版本号。取不到时回落到日期，避免缓存名漂移成永久同一份。
let CACHE_NAME = 'wenkuweb-shell-__BUILD_ID__';
async function resolveCacheName() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const data = await res.json();
    const id = data && data.buildId ? String(data.buildId) : '';
    if (id) CACHE_NAME = 'wenkuweb-shell-' + id.replace(/[^A-Za-z0-9._-]/g, '');
  } catch {}
  return CACHE_NAME;
}
const STATIC_PREFIXES = ['/css/', '/js/', '/branding/', '/fonts/', '/vendor/', '/assets/'];
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/read.html',
  '/manifest.webmanifest',
  '/branding/app-icon.png',
  '/css/tokens.css',
  '/css/app.css',
  '/css/reader.css',
  '/css/stats.css',
  '/vendor/jszip.min.js',
  '/vendor/epub.min.js',
  '/js/archive-icons.js',
  '/js/cloud-sync.js',
  '/js/cloud-ui.js',
  '/js/dictionary.js',
  '/js/fonts.js',
  '/js/glass.js',
  '/js/halftone.js',
  '/js/haptics.js',
  '/js/i18n-dict.js',
  '/js/i18n.js',
  '/js/loading-motion.js',
  '/js/local-db.js',
  '/js/local-ui.js',
  '/js/monet.js',
  '/js/motion.js',
  '/js/pages.js',
  '/js/profile-sync-helpers.js',
  '/js/profile-sync.js',
  '/js/reader-chrome.js',
  '/js/reader-engine.js',
  '/js/chapter-cache.js',
  '/js/reader-epub.js',
  '/js/reader-layout.js',
  '/js/reader-marks.js',
  '/js/reader-turn.js',
  '/js/reader.js',
  '/js/reading-moment.js',
  '/js/report-cards.js',
  '/js/series-groups.js',
  '/js/settings-helpers.js',
  '/js/settings-pages.js',
  '/js/share-card.js',
  '/js/sheets.js',
  '/js/shelf.js',
  '/js/spread.js',
  '/js/stats-motion.js',
  '/js/store.js',
  '/js/theme.js',
  '/js/tts.js',
  '/js/pages/bookmarks-page.js',
  '/js/pages/color-picker.js',
  '/js/pages/epub-toc.js',
  '/js/pages/formatters.js',
  '/js/pages/stats-charts.js',
  '/js/pages/stats-page.js',
  '/js/reader/dictionary-ui.js',
  '/js/reader/frame-rate.js',
  '/js/reader/illustrations.js',
  '/js/reader/image-viewer.js',
  '/js/reader/note-modal.js',
  '/js/reader/post-render.js',
  '/js/reader/tap-zones.js',
  '/js/shelf/geometry.js',
  '/js/shelf/importer.js',
  '/js/shelf/physics.js',
  '/js/shelf/search.js',
  '/js/shelf/shared.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      await resolveCacheName();
      const cache = await caches.open(CACHE_NAME);
      try {
        // FIX：cache.addAll 会复用浏览器 HTTP 缓存（CSS/JS 默认 max-age=3600），
        // 新版本 SW 可能把旧 CSS/JS 再次装进新缓存，导致升版本后仍显示旧样式。
        // 逐个 fetch({cache:'reload'}) 强制回源，保证预缓存内容与本次部署一致。
        await Promise.all(
          PRECACHE_URLS.map(async (url) => {
            const req = new Request(url, { cache: 'reload', credentials: 'same-origin' });
            const res = await fetch(req);
            if (!res.ok) throw new Error(`precache ${url} -> HTTP ${res.status}`);
            await cache.put(url, res);
          })
        );
        await self.skipWaiting();
      } catch (err) {
        console.error('[sw] precache refresh failed, keeping existing cache:', err);
        await caches.delete(CACHE_NAME).catch(() => {});
        throw err;
      }
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await resolveCacheName();
      const keys = await caches.keys();
      const oldShells = keys.filter((k) => k.startsWith('wenkuweb-shell-') && k !== CACHE_NAME);
      await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      await self.clients.claim();
      if (!oldShells.length) return;
      // 版本升级时自动刷新非阅读器窗口；阅读器下次刷新也会因 Network-First 立即拿到新版。
      const clients = await self.clients.matchAll({ type: 'window' });
      await Promise.all(
        clients.map(async (client) => {
          try {
            if (new URL(client.url).pathname === '/read.html') return;
            await client.navigate(client.url);
          } catch {}
        })
      );
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return;

  // 页面导航（/、/index.html、/read.html）：网络优先，离线回退缓存。
  // 彻底避免升级部署后首次打开 read.html / index.html 继续命中旧版壳的问题。
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const shellPath = url.pathname === '/read.html' ? '/read.html' : '/';
        try {
          const res = await fetch(req, { cache: 'no-cache' });
          if (res && res.ok && res.type === 'basic') {
            cache.put(shellPath, res.clone()).catch(() => {});
          }
          return res;
        } catch {
          const cached =
            (await cache.match(shellPath)) || (shellPath === '/' ? await cache.match('/index.html') : null);
          return (
            cached || new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } })
          );
        }
      })()
    );
    return;
  }

  const isStatic = url.pathname === '/manifest.webmanifest' || STATIC_PREFIXES.some((p) => url.pathname.startsWith(p));
  if (!isStatic) return;

  // 应用代码与样式（/js/*、/css/*）：网络优先、离线回退缓存，确保每次升级后立刻生效，不再卡旧版 JS/CSS。
  if (url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
          const res = await fetch(req, { cache: 'no-cache' });
          if (res && res.ok && res.type === 'basic') {
            cache.put(url.pathname, res.clone()).catch(() => {});
          }
          return res;
        } catch {
          return (await cache.match(req)) || (await cache.match(url.pathname)) || new Response('', { status: 503 });
        }
      })()
    );
    return;
  }

  // 重资源（vendor / fonts / branding / assets / manifest）：缓存优先，后台按 CACHE_NAME 轮换。
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (res && res.ok && res.type === 'basic') {
          cache.put(req, res.clone()).catch(() => {});
        }
        return res;
      } catch {
        return (await cache.match(url.pathname)) || new Response('', { status: 503 });
      }
    })()
  );
});
