import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomic.js';

/**
 * 匿名阅读进度存储（每个 wk_reader 对应一个 JSON 文件）。
 * @param {{ progressDir: string }} options
 */
export function createProgressStore({ progressDir }) {
  // One chain per reader: debounced reader saves and sendBeacon/multi-tab writes
  // are serialized so a read-modify-write cannot drop a newer position.
  const progressChains = new Map();

  /** @param {string} readerId */
  async function loadProgress(readerId) {
    try {
      return JSON.parse(await fsp.readFile(path.join(progressDir, `${readerId}.json`), 'utf8'));
    } catch {
      return {};
    }
  }

  /**
   * @param {string} readerId
   * @param {string} bookId
   * @param {string} cfi
   * @param {number} percent
   * @param {{ knownUpdatedAt?: number, force?: boolean }} [options]
   */
  function saveProgress(readerId, bookId, cfi, percent, { knownUpdatedAt = 0, force = false } = {}) {
    const previous = progressChains.get(readerId) || Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        const all = await loadProgress(readerId);
        const prev = all[bookId];
        if (!force && knownUpdatedAt > 0 && prev && Number(prev.updatedAt || 0) > knownUpdatedAt) {
          return { stale: true, progress: prev };
        }
        const saved = { cfi, percent, updatedAt: Date.now() };
        all[bookId] = saved;
        await atomicWrite(path.join(progressDir, `${readerId}.json`), JSON.stringify(all), 'utf8');
        return { stale: false, progress: saved };
      });
    progressChains.set(readerId, next);
    const cleanup = () => {
      if (progressChains.get(readerId) === next) progressChains.delete(readerId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  /**
   * @param {Array<Record<string, any>>} books
   * @param {Record<string, any>} progress
   */
  function withProgress(books, progress) {
    return books.map((b) => ({
      ...b,
      progress: progress[b.id] || null,
    }));
  }

  async function exportAnonymousProgress() {
    /** @type {Record<string, any>} */
    const out = {};
    let names = [];
    try {
      names = (await fsp.readdir(progressDir)).filter((n) => n.endsWith('.json'));
    } catch {
      return out;
    }
    for (const name of names) {
      try {
        const id = name.replace(/\.json$/, '');
        out[id] = JSON.parse(await fsp.readFile(path.join(progressDir, name), 'utf8'));
      } catch {}
    }
    return out;
  }

  /** @param {Record<string, any>} map */
  async function restoreAnonymousProgress(map) {
    if (!map || typeof map !== 'object') return 0;
    let count = 0;
    for (const [id, data] of Object.entries(map)) {
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) continue;
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      await atomicWrite(path.join(progressDir, `${id}.json`), JSON.stringify(data), 'utf8');
      count += 1;
    }
    return count;
  }

  /**
   * 删书级联：从每个 progress/<reader>.json 中删掉该 bookId，只重写有命中的
   * 文件（原子写），其余文件保持原样，避免留下孤儿进度。
   * @param {string} bookId
   */
  async function purgeProgressForBook(bookId) {
    // 先等已排队的阅读进度写入落盘，防止并发 PUT 把刚删掉的键又写回来。
    await Promise.allSettled([...progressChains.values()]);
    let names = [];
    try {
      names = (await fsp.readdir(progressDir)).filter((name) => name.endsWith('.json'));
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return 0;
      throw error;
    }
    let cleaned = 0;
    for (const name of names) {
      const file = path.join(progressDir, name);
      let data;
      try {
        data = JSON.parse(await fsp.readFile(file, 'utf8'));
      } catch {
        continue; // 损坏或非对象进度文件：跳过，绝不误删其它书
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      if (!Object.hasOwn(data, bookId)) continue;
      delete data[bookId];
      await atomicWrite(file, JSON.stringify(data), 'utf8');
      cleaned += 1;
    }
    return cleaned;
  }

  return {
    loadProgress,
    saveProgress,
    withProgress,
    exportAnonymousProgress,
    restoreAnonymousProgress,
    purgeProgressForBook,
  };
}
