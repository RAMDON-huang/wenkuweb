/**
 * public/js/chapter-cache.js — 已读章节 IndexedDB 缓存 + 图片资产 Cache Storage 缓存（LRU）
 *
 * - 章节键：`${bookId}:${v}:${chIndex}`，二次打开同一章 0 网络请求
 * - 体积上限：默认 200 MB，可通过 localStorage['wk.chapterCacheMaxMB'] 配置
 * - 图片资产：独立 Cache Storage `wk-chapter-assets-v1`，与设置页「数据与存储」清理入口联动
 */

const DB_NAME = 'wk_chapter_cache_v1';
const DB_VERSION = 1;
const STORE_CHAPTERS = 'chapters';
export const ASSET_CACHE_NAME = 'wk-chapter-assets-v1';
const DEFAULT_MAX_MB = 200;

let dbPromise = null;

export function getMaxCacheBytes() {
  try {
    const raw = Number(localStorage.getItem('wk.chapterCacheMaxMB'));
    if (Number.isFinite(raw) && raw >= 10 && raw <= 2048) return Math.floor(raw * 1024 * 1024);
  } catch {}
  return DEFAULT_MAX_MB * 1024 * 1024;
}

export function setMaxCacheMB(mb) {
  const v = Math.max(10, Math.min(2048, Math.round(Number(mb) || DEFAULT_MAX_MB)));
  try {
    localStorage.setItem('wk.chapterCacheMaxMB', String(v));
  } catch {}
  return v;
}

function openDb() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_CHAPTERS)) {
          const store = db.createObjectStore(STORE_CHAPTERS, { keyPath: 'key' });
          store.createIndex('at', 'at', { unique: false });
          store.createIndex('bookId', 'bookId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export function buildChapterVersionToken(structure) {
  const schemaV = Number(structure?.v) || 1;
  const sha = typeof structure?.source?.sha256 === 'string' ? structure.source.sha256.trim().slice(0, 12) : '';
  const parsedAt = Number(structure?.parsedAt) || 0;
  if (sha && parsedAt > 0) return `${schemaV}-${sha}-${parsedAt}`;
  if (sha) return `${schemaV}-${sha}`;
  if (parsedAt > 0) return `${schemaV}-${parsedAt}`;
  return String(schemaV);
}

function makeKey(bookId, v, chIndex) {
  const ver = v === undefined || v === null || v === '' ? '1' : String(v);
  return `${String(bookId)}:${ver}:${Number(chIndex) || 0}`;
}

export async function getCachedChapter(bookId, v, chIndex) {
  const db = await openDb();
  if (!db) return null;
  const key = makeKey(bookId, v, chIndex);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite');
      const store = tx.objectStore(STORE_CHAPTERS);
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec || !rec.data) return resolve(null);
        // 刷新 LRU 时间戳
        rec.at = Date.now();
        try {
          store.put(rec);
        } catch {}
        resolve(rec.data);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function pruneIfNeeded(db) {
  const maxBytes = getMaxCacheBytes();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite');
      const store = tx.objectStore(STORE_CHAPTERS);
      const idx = store.index('at');
      const all = [];
      let total = 0;
      const curReq = idx.openCursor();
      curReq.onsuccess = () => {
        const cur = curReq.result;
        if (cur) {
          const v = cur.value;
          const b = Number(v.bytes) || 0;
          total += b;
          all.push({ key: v.key, bytes: b });
          cur.continue();
          return;
        }
        if (total > maxBytes) {
          const target = Math.floor(maxBytes * 0.85);
          for (const item of all) {
            if (total <= target) break;
            store.delete(item.key);
            total -= item.bytes;
          }
        }
        resolve();
      };
      curReq.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function putCachedChapter(bookId, v, chIndex, data) {
  const db = await openDb();
  if (!db || !data) return false;
  const key = makeKey(bookId, v, chIndex);
  let bytes = 0;
  try {
    bytes = JSON.stringify(data).length * 2;
  } catch {
    bytes = 16384;
  }
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite');
      tx.objectStore(STORE_CHAPTERS).put({
        key,
        bookId: String(bookId),
        v: Number(v) || 1,
        chIndex: Number(chIndex) || 0,
        bytes,
        at: Date.now(),
        data,
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  pruneIfNeeded(db).catch(() => {});
  return true;
}

export async function getChapterCacheStats() {
  const db = await openDb();
  let chapters = 0;
  let chapterBytes = 0;
  if (db) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_CHAPTERS, 'readonly');
        const req = tx.objectStore(STORE_CHAPTERS).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (cur) {
            chapters += 1;
            chapterBytes += Number(cur.value?.bytes) || 0;
            cur.continue();
          } else {
            resolve();
          }
        };
        req.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  let assetCount = 0;
  try {
    if (typeof caches !== 'undefined') {
      const cache = await caches.open(ASSET_CACHE_NAME);
      const keys = await cache.keys();
      assetCount = keys.length;
    }
  } catch {}
  return {
    chapters,
    chapterBytes,
    assetCount,
    maxBytes: getMaxCacheBytes(),
  };
}

export async function clearChapterCache() {
  const db = await openDb();
  if (db) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_CHAPTERS, 'readwrite');
        tx.objectStore(STORE_CHAPTERS).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  await clearAssetCache();
}

export async function clearAssetCache() {
  try {
    if (typeof caches !== 'undefined') {
      await caches.delete(ASSET_CACHE_NAME);
    }
  } catch {}
}

/**
 * 懒加载图片资产：优先读 Cache Storage（0 网络），未命中时拉取并写入缓存（超限自动淘汰最早条目）。
 * 返回可直接赋给 img.src 的 blob URL（或降级返回原 url）。
 */
export async function fetchCachedAssetUrl(url) {
  if (!url) return '';
  if (typeof caches === 'undefined') return url;
  try {
    const cache = await caches.open(ASSET_CACHE_NAME);
    let res = await cache.match(url);
    if (!res) {
      res = await fetch(url);
      if (!res.ok) return url;
      try {
        await cache.put(url, res.clone());
        // 简单数量上限兜底（约 200 MB / 400 KB ≈ 500 张）
        const keys = await cache.keys();
        if (keys.length > 500) {
          const over = keys.length - 420;
          for (let i = 0; i < over; i++) await cache.delete(keys[i]);
        }
      } catch {}
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch {
    return url;
  }
}
