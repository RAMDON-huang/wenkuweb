/**
 * pages/formatters.js — 主站视图的纯格式化、密度映射与动态芯片聚合工具。
 * 无 DOM 依赖，可直接在 Node 单元测试与 TypeScript checkJs 中检验。
 */

/** @param {unknown} [s] */
export function esc(s = '') {
  /** @type {Record<string, string>} */
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(s).replace(/[&<>"']/g, (c) => map[c]);
}

/** @param {unknown} id */
export function wkCode(id) {
  return `WK-${String(id).replace(/-/g, '').slice(0, 5).toUpperCase()}`;
}

/** @param {number} [b] */
export function formatBytes(b = 0) {
  return b > 1024 * 1024 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
}

/** @param {number} [sec] */
export function formatDuration(sec = 0) {
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分钟`;
  return `${(m / 60).toFixed(1)} 小时`;
}

export const GRID_DENSITY_OPTIONS = Object.freeze([
  { id: 'auto', label: '自动', dp: 0, desc: '按容器宽度自适应列数' },
  { id: 'small', label: '小', dp: 92, desc: '92dp · 窄屏保底 3 列' },
  { id: 'medium', label: '中', dp: 140, desc: '140dp' },
  { id: 'large', label: '大', dp: 196, desc: '196dp' },
]);

/** @type {Readonly<Record<string, string>>} */
export const GRID_DENSITY_ALIAS = Object.freeze({ compact: 'small', comfortable: 'medium', spacious: 'large' });

/** @param {unknown} value */
export function normalizeGridDensity(value) {
  const id = String(value || 'auto');
  if (GRID_DENSITY_ALIAS[id]) return GRID_DENSITY_ALIAS[id];
  return ['auto', 'small', 'medium', 'large'].includes(id) ? id : 'auto';
}

/**
 * 宫格密度 → CSS 类（新四档；旧 compact/comfortable/spacious 自动映射）
 * @param {unknown} value
 */
export function gridDensityClassP2(value) {
  return `book-grid--${normalizeGridDensity(value)}`;
}

/** @param {unknown} value */
export function densityCoverWidth(value) {
  const id = normalizeGridDensity(value);
  return GRID_DENSITY_OPTIONS.find((item) => item.id === id)?.dp || 0;
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 */
export function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** @param {Record<string, any> | null | undefined} book */
export function bookTagList(book) {
  const tags = [];
  if (Array.isArray(book?.tags)) {
    for (const tag of book.tags) if (tag) tags.push(String(tag));
  }
  if (book?.category) tags.push(String(book.category));
  return tags;
}

/**
 * 动态分类芯片：_author:作者 / _tag:标签
 * @param {Array<Record<string, any>>} [books]
 */
export function collectRegionDynamicChips(books = []) {
  /** @type {Map<string, number>} */
  const authors = new Map();
  /** @type {Map<string, number>} */
  const tags = new Map();
  for (const book of books) {
    const author = String(book.author || '').trim();
    if (author && author !== '佚名') authors.set(author, (authors.get(author) || 0) + 1);
    for (const tag of bookTagList(book)) {
      const key = String(tag || '').trim();
      if (key) tags.set(key, (tags.get(key) || 0) + 1);
    }
  }
  /** @param {[string, number]} a @param {[string, number]} b */
  const rank = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN');
  return {
    authors: [...authors.entries()]
      .sort(rank)
      .slice(0, 8)
      .map(([label, count]) => ({ value: `_author:${label}`, label, count })),
    tags: [...tags.entries()]
      .sort(rank)
      .slice(0, 12)
      .map(([label, count]) => ({ value: `_tag:${label}`, label, count })),
  };
}
