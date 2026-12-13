/**
 * 全局本地状态持久化与默认值（store.js）
 * 严格对齐 REA-DELTA.md 默认值，不修改任何服务端 API 契约。
 */

const KEYS = {
  seed: 'wk.seed',
  theme: 'wk.themeState',
  reader: 'wk.settings',
  haptics: 'wk.haptics',
  shelf: 'wk.shelfIds',
  history: 'wk.history',
  series: 'wk.series',
  bookmarks: 'wk.bookmarks',
  stats: 'wk.stats',
  anchors: 'wk.anchors',
  appPrefs: 'wk.appPrefs',
  collections: 'wk.collections',
  // P5：触摸指纹独立本机键（绝不进入备份 / 云同步），其余为统计与报告偏好。
  touchMap: 'wk.touchMap',
  statsRange: 'reading_statistics_range_v1',
  statsView: 'reading_statistics_view_v1',
  reportOptions: 'reading_report_options_v1',
  readingMoments: 'reading_moments_v1',
  quoteCard: 'reading_quote_card_v1',
  // P1-06：pages.js 启动时缓存真实书库，设置页 / 纪念账本在拿不到 books 时回读。
  libraryCache: 'wk.libraryCacheV1',
};

export const HAPTIC_CATEGORIES = [
  { id: 'controls', title: '控件与开关', desc: '按钮、滑块、选项分段与导航切换', sampleCue: 'selection' },
  { id: 'shelf', title: '立体书架', desc: '滑动 3D 书脊跨越书本时的轻微棘轮', sampleCue: 'shelfStep' },
  { id: 'pageTurn', title: '阅读翻页', desc: '点按或拖动翻动章节与书页', sampleCue: 'pageTurn' },
  { id: 'ticks', title: '刻度停顿', desc: '拖动滑块与目录定位经过刻度点', sampleCue: 'detent' },
  { id: 'longPress', title: '长按交互', desc: '长按文字选句与快捷操作菜单', sampleCue: 'longPress' },
  { id: 'boundary', title: '边界触及', desc: '滑到第一章或最后一页的边际提示', sampleCue: 'boundary' },
  { id: 'feedback', title: '操作结果', desc: '加入书架、保存备份与异常提醒', sampleCue: 'success' },
];

export const DEFAULT_HAPTIC_PREFS = {
  enabled: true,
  strength: 'standard', // 'off' | 'light' | 'standard' | 'strong'
  categories: {
    controls: { enabled: true, strength: 'follow' },
    shelf: { enabled: true, strength: 'follow' },
    pageTurn: { enabled: true, strength: 'follow' },
    ticks: { enabled: true, strength: 'follow' },
    longPress: { enabled: true, strength: 'follow' },
    boundary: { enabled: true, strength: 'follow' },
    feedback: { enabled: true, strength: 'follow' },
  },
};

export const DEFAULT_APP_PREFS = {
  usage: {
    directReading: false,
    directPages: ['discover', 'shelf', 'local'],
    startPage: 'discover', // 'discover' | 'shelf' | 'local'
    openRecentOnLaunch: false,
    combinedShelf: false,
    adaptWhenOffline: false,
    localReaderMode: false,
  },
  appearance: {
    themeMode: 'system', // 'system' | 'light' | 'dark'
    language: 'zh-CN',  // 'zh-CN' | 'zh-TW'
    appFont: 'system',  // 'system' | 'serif' | 'sans'
  },
  effects: {
    glassBlur: 8,
    glassOpacity: 0.87,
    reduceMotion: false,
    lowPerf: {
      enabled: false,
      keepGlass: false,
      keepBlur: false,
      keepEdgeBlur: false,
      keepMotion: false,
      keepIconMotion: false,
      keep3dShelf: false,
    },
  },
};

export const DEFAULT_COLLECTION_PREFS = {
  discover: {
    // 默认「立体书架 + 列表」：首屏同时有 3D 书脊与自然书目列表，不再只留一块 3D 空洞。
    // 支持 'shelf'|'shelfList'|'shelfGrid'|'list'|'grid'。
    mode: 'shelfList',
    gridDensity: 'auto', // 'auto' | 'compact' | 'comfortable' | 'spacious'
    shelfMin: 4,
    // 发现页 3D 书架默认展示上限 30（旧值 12 会让 15–25 本的库后半段上不了书架）。
    shelfMax: 30,
    repeatFill: true,
    rank: 'latest', // 'latest' | 'added' | 'mostRead' | 'title'
    tags: [],
    blockedTags: [],
  },
  shelf: {
    mode: 'shelfList',
    gridDensity: 'auto',
    shelfMin: 4,
    shelfMax: 12,
    repeatFill: true,
    shelfFollow: true,
    shelfCategory: 'all',
    shelfStatus: 'all', // 'all' | 'unread' | 'reading' | 'finished'
    shelfSort: 'recent', // 'recent' | 'added' | 'title'
    category: 'all',
    status: 'all',
    sort: 'recent',
  },
  local: {
    mode: 'shelfList',
    gridDensity: 'auto',
    shelfMin: 4,
    shelfMax: 12,
    repeatFill: true,
    shelfFollow: true,
    shelfCategory: 'all',
    shelfStatus: 'all',
    shelfSort: 'recent',
    category: 'all',
    status: 'all',
    sort: 'added',
  },
  categories: [],     // [{ id, name }]
  bookCategories: {}, // { bookId: catId }
};

export const DEFAULT_THEME_STATE = {
  source: 'custom', // 'original' | 'system' | 'custom'
  seed: '#547D98',  // discovery.png 实证「浅海」
  dark: false,
  iconMonet: true,
};

export const DEFAULT_READER_SETTINGS = {
  theme: 'system',          // 'system' | 'milk' | 'parchment' | 'sage' | 'night'
  font: 'serif',            // 默认书卷衬线（与 reader.png 一致），支持 'system' | 'serif' | 'sans'
  size: 19,                 // 10..27
  lh: 1.72,                 // 1.3..2.2
  ls: 0.1,                  // -0.5..3.0
  gap: 12,                  // 0..32
  margin: 26,               // 左右同步基准 0..80
  marginL: 26,
  marginR: 26,
  marginT: 8,
  marginB: 8,
  marginY: 8,
  indent: false,            // 默认无首行缩进
  justify: false,
  weight: 400,              // 400 | 500 | 600
  flow: 'paginated',        // 'paginated' | 'scrolled'
  writingMode: 'horizontal',// 'horizontal' | 'vertical'
  latinOrientation: 'sideways', // 'sideways' | 'upright'
  effect: 'slide',          // 'staggered' | 'slide' | 'cover' | 'paper' | 'fade' | 'none'
  speed: 1,                 // 1.35 | 1 | 0.7
  tapPaging: true,
  tapLayout: 'standard',    // 'standard' | 'rightHand' | 'leftHand'
  tapBothSidesNext: false,
  volumePaging: true,
  autoScrollSpeed: 24,      // 8..80 px/s，默认 24
  ttsRate: 1.0,             // 0.6..2.0
};

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return typeof fallback === 'function' ? fallback() : structuredClone(fallback);
    return JSON.parse(raw);
  } catch {
    return typeof fallback === 'function' ? fallback() : structuredClone(fallback);
  }
}

function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {}
}

/* ---------- 主题状态 ---------- */

export function getThemeState() {
  const base = readJson(KEYS.theme, DEFAULT_THEME_STATE);
  const legacySeed = localStorage.getItem(KEYS.seed);
  if (legacySeed !== null && !localStorage.getItem(KEYS.theme)) {
    if (!legacySeed) base.source = 'original';
    else {
      base.source = 'custom';
      base.seed = legacySeed;
    }
  }
  return { ...DEFAULT_THEME_STATE, ...base };
}

export function saveThemeState(patch) {
  const next = { ...getThemeState(), ...patch };
  writeJson(KEYS.theme, next);
  try {
    localStorage.setItem(KEYS.seed, next.source === 'original' ? '' : (next.seed || DEFAULT_THEME_STATE.seed));
  } catch {}
  return next;
}

/* ---------- 阅读设置 ---------- */

const LEGACY_PAPER = { paper: 'system', cream: 'milk', sepia: 'parchment' };

export function getReaderSettings() {
  const saved = readJson(KEYS.reader, DEFAULT_READER_SETTINGS);
  const merged = { ...DEFAULT_READER_SETTINGS, ...saved };
  if (LEGACY_PAPER[merged.theme]) merged.theme = LEGACY_PAPER[merged.theme];
  if (merged.marginL == null) merged.marginL = merged.margin;
  if (merged.marginR == null) merged.marginR = merged.margin;
  if (merged.marginT == null) merged.marginT = merged.marginY ?? 8;
  if (merged.marginB == null) merged.marginB = merged.marginY ?? 8;
  return merged;
}

export function saveReaderSettings(patch) {
  const next = { ...getReaderSettings(), ...patch };
  writeJson(KEYS.reader, next);
  return next;
}

export function resetReaderSettings() {
  const next = { ...DEFAULT_READER_SETTINGS };
  writeJson(KEYS.reader, next);
  return next;
}

/* ---------- 书架收藏 ---------- */

/**
 * 书架默认空：没有 wk.shelfIds 记录时返回 []。
 * 历史实现把“无记录”当成“默认收录全书库”，导致新导入的书自动上架；
 * 现在只有用户在详情 / 套内显式点「加入书架」才收藏。
 * 参数 allBookIds 仅为兼容旧调用点保留，不再参与默认值计算。
 */
export function getShelfIds(allBookIds = null) {
  const saved = readJson(KEYS.shelf, null);
  if (Array.isArray(saved)) return saved;
  return [];
}

export function setShelfIds(ids) {
  writeJson(KEYS.shelf, [...new Set((ids || []).map((id) => String(id)))]);
}

export function isInShelf(bookId, allBookIds = null) {
  if (bookId === null || bookId === undefined) return false;
  const saved = readJson(KEYS.shelf, null);
  if (!Array.isArray(saved)) return false; // 默认不在书架
  return saved.includes(String(bookId)) || saved.includes(bookId);
}

/** 批量加入书架（「收藏整套」/ 系列批量操作）；返回最新收藏列表。 */
export function addShelfIds(ids = []) {
  const list = getShelfIds();
  const incoming = [...new Set((ids || []).map((id) => String(id)))].filter((id) => !list.includes(id));
  if (!incoming.length) return list;
  const next = [...incoming, ...list];
  setShelfIds(next);
  return next;
}

/** 批量移出书架（「取消整套」）；返回最新收藏列表。 */
export function removeShelfIds(ids = []) {
  const drop = new Set((ids || []).map((id) => String(id)));
  const list = getShelfIds().filter((id) => !drop.has(String(id)));
  setShelfIds(list);
  return list;
}

export function toggleShelfBook(bookId, allBookIds = []) {
  const list = getShelfIds(allBookIds);
  const key = String(bookId);
  const idx = list.findIndex((id) => String(id) === key);
  if (idx >= 0) list.splice(idx, 1);
  else list.unshift(key);
  setShelfIds(list);
  return idx < 0;
}

/* ---------- 阅读历史 ---------- */

export function getHistory() {
  const arr = readJson(KEYS.history, []);
  return Array.isArray(arr) ? arr : [];
}

/**
 * P1-06：缓存最近一次真实书库（服务端 /api/library 的记录，含 progress）。
 * 只保留渲染纪念账本需要的轻量字段，不复制正文/文件。
 */
export function cacheLibraryBooks(books = []) {
  if (typeof localStorage === 'undefined') return [];
  const list = (Array.isArray(books) ? books : [])
    .filter((book) => book && typeof book === 'object' && book.id)
    .map((book) => ({
      id: String(book.id),
      title: String(book.title || '未命名'),
      author: String(book.author || '佚名'),
      hasCover: !!book.hasCover,
      coverPath: typeof book.coverPath === 'string' ? book.coverPath : '',
      size: Number(book.size) || 0,
      addedAt: Number(book.addedAt) || 0,
      updatedAt: Number(book.updatedAt) || 0,
      category: String(book.category || ''),
      summary: String(book.summary || book.description || '').slice(0, 400),
      tags: Array.isArray(book.tags) ? book.tags.filter((tag) => typeof tag === 'string').slice(0, 30) : [],
      progress: book.progress && typeof book.progress === 'object' ? { percent: Number(book.progress.percent) || 0 } : null,
    }));
  writeJson(KEYS.libraryCache, { at: Date.now(), books: list });
  return list;
}

export function getCachedLibrary() {
  if (typeof localStorage === 'undefined') return [];
  const raw = readJson(KEYS.libraryCache, null);
  return raw && Array.isArray(raw.books) ? raw.books : [];
}

export function recordHistory(entry, { preserveVisitedAt = false } = {}) {
  if (!entry?.bookId) return [];
  const list = getHistory().filter((it) => it.bookId !== entry.bookId);
  const percent = Number(entry.percent || 0);
  const visitedAt =
    preserveVisitedAt && Number(entry.visitedAt) > 0 ? Number(entry.visitedAt) : Date.now();
  list.unshift({
    bookId: entry.bookId,
    title: entry.title || '未命名',
    author: entry.author || '佚名',
    chapterLabel: entry.chapterLabel || '',
    percent,
    visitedAt,
  });
  if (preserveVisitedAt) {
    list.sort((a, b) => (Number(b.visitedAt) || 0) - (Number(a.visitedAt) || 0));
  }
  const trimmed = list.slice(0, 60);
  writeJson(KEYS.history, trimmed);
  // 初见 / 合卷足迹：只在真实读到书尾（≥99.5%）时记完成，不做任何补造。
  recordBookMeta(entry.bookId, {
    firstOpenedAt: Number(entry.visitedAt || 0) || undefined,
    lastReadAt: Date.now(),
    maxProgress: percent,
    completedAt: percent >= 0.995 ? Date.now() : null,
  });
  return trimmed;
}

export function removeHistoryItem(bookId) {
  const list = getHistory().filter((it) => it.bookId !== bookId);
  writeJson(KEYS.history, list);
  return list;
}

/**
 * 删除一本书时，清掉所有与它绑定的本地数据。
 * 修复：删书后历史/书签/锚点/统计仍残留，历史页请求已删封面 404。
 */
export function pruneBookData(bookId) {
  if (!bookId) return;
  writeJson(
    KEYS.history,
    getHistory().filter((it) => it.bookId !== bookId)
  );
  writeJson(
    KEYS.bookmarks,
    getBookmarks().filter((b) => b.bookId !== bookId)
  );

  const anchors = readJson(KEYS.anchors, {});
  if (anchors && anchors[bookId]) {
    delete anchors[bookId];
    writeJson(KEYS.anchors, anchors);
  }

  const stats = getStats();
  if (pruneStatsBook(stats, bookId)) writeJson(KEYS.stats, stats);

  const rawShelf = readJson(KEYS.shelf, null);
  if (Array.isArray(rawShelf) && rawShelf.includes(bookId)) {
    writeJson(
      KEYS.shelf,
      rawShelf.filter((id) => id !== bookId)
    );
  }

  const series = getSeries()
    .map((s) => ({ ...s, bookIds: (s.bookIds || []).filter((id) => id !== bookId) }))
    .filter((s) => (s.bookIds || []).length >= 2);
  writeJson(KEYS.series, series);
}

/**
 * 渲染前按“当前书库”清理失效数据，兜底历史遗留（例如测试书被删但 localStorage 还留着）。
 */
export function pruneMissingBookData(validIds = []) {
  const valid = new Set(validIds || []);
  if (!valid.size) return;
  const keepId = (id) => {
    if (valid.has(id)) return true;
    const str = String(id || '');
    return str.startsWith('local:') || str.startsWith('series:') || /^lb[0-9a-f]{8,}$/i.test(str);
  };

  writeJson(
    KEYS.history,
    getHistory().filter((it) => keepId(it.bookId))
  );
  writeJson(
    KEYS.bookmarks,
    getBookmarks().filter((b) => keepId(b.bookId))
  );

  const anchors = readJson(KEYS.anchors, {});
  let anchorsChanged = false;
  Object.keys(anchors || {}).forEach((id) => {
    if (!keepId(id)) {
      delete anchors[id];
      anchorsChanged = true;
    }
  });
  if (anchorsChanged) writeJson(KEYS.anchors, anchors);

  const stats = getStats();
  let statsChanged = false;
  Object.keys(stats.bookSeconds || {}).forEach((id) => {
    if (!keepId(id)) {
      statsChanged = pruneStatsBook(stats, id) || statsChanged;
    }
  });
  if (statsChanged) writeJson(KEYS.stats, stats);

  // 书架：空数组是合法状态（默认空书架 / 用户取消全部收藏），只清理已删除书籍的失效 id。
  const rawShelf = readJson(KEYS.shelf, null);
  if (Array.isArray(rawShelf)) {
    const filtered = rawShelf.filter((id) => keepId(id));
    if (filtered.length !== rawShelf.length) writeJson(KEYS.shelf, filtered);
  }

  const series = getSeries()
    .map((s) => ({ ...s, bookIds: (s.bookIds || []).filter((id) => keepId(id)) }))
    .filter((s) => (s.bookIds || []).length >= 2);
  writeJson(KEYS.series, series);
}

export function clearHistory() {
  writeJson(KEYS.history, []);
  return [];
}

/* ---------- 本地系列合并 ---------- */

export function getSeries() {
  const arr = readJson(KEYS.series, []);
  return Array.isArray(arr) ? arr : [];
}

export function saveSeries(list) {
  writeJson(KEYS.series, list);
  return list;
}

/* ---------- 书签与划线批注 ---------- */

export function getBookmarks(bookId = null) {
  const arr = readJson(KEYS.bookmarks, []);
  if (!Array.isArray(arr)) return [];
  return bookId ? arr.filter((b) => b.bookId === bookId) : arr;
}

/**
 * 书签 / 摘录库（对齐 bookmark_library_page.dart + bookmark_categories.dart）：
 * - 合订本与源卷可能留下同一条摘录，按「书 + 章节 + 段落 + 文本偏移」去重，保留最新一条；
 * - 补 category（自定义分类，空串=未分类）与 createdOffsetMinutes（当地时间偏移）。
 */
export function libraryBookmarks(list = null) {
  const source = Array.isArray(list) ? list : getBookmarks();
  const seen = new Map();
  for (const item of source) {
    if (!item || item.bookId === undefined || item.bookId === null) continue;
    const key = [item.bookId, item.chapterIndex ?? 0, item.paragraphIndex ?? 0, item.textOffset ?? 0, item.quote || ''].join('|');
    const prev = seen.get(key);
    if (!prev || Number(item.createdAt || 0) >= Number(prev.createdAt || 0)) seen.set(key, item);
  }
  return [...seen.values()];
}

export function addBookmark(bm) {
  const arr = getBookmarks();
  const now = Date.now();
  const item = {
    id: 'bm_' + now + '_' + Math.random().toString(36).slice(2, 6),
    bookId: bm.bookId,
    bookTitle: bm.bookTitle || '',
    bookAuthor: bm.bookAuthor || '',
    chapterIndex: bm.chapterIndex ?? 0,
    chapterLabel: bm.chapterLabel || '',
    paragraphIndex: bm.paragraphIndex ?? 0,
    textOffset: bm.textOffset ?? 0,
    endOffset: bm.endOffset ?? 0,
    paragraphFraction: bm.paragraphFraction ?? 0,
    quote: (bm.quote || '').slice(0, 1400),
    note: (bm.note || '').slice(0, 400),
    style: bm.style || 'bookmark', // 'bookmark' | 'highlight' | 'note'
    category: String(bm.category || '').slice(0, 30),
    createdAt: now,
    createdOffsetMinutes: Number.isFinite(Number(bm.createdOffsetMinutes))
      ? Number(bm.createdOffsetMinutes)
      : new Date(now).getTimezoneOffset(),
    recordedAt: Number(bm.recordedAt) || now,
  };
  arr.unshift(item);
  writeJson(KEYS.bookmarks, arr.slice(0, 1000));
  return item;
}

/** 局部更新一条记号（长批注 / 划线颜色 / 分类）；只允许内容字段。 */
export function updateBookmark(id, patch = {}) {
  const arr = getBookmarks();
  const next = arr.map((item) => {
    if (item.id !== id) return item;
    const merged = { ...item };
    if (patch.note !== undefined) merged.note = String(patch.note || '').slice(0, 400);
    if (patch.quote !== undefined) merged.quote = String(patch.quote || '').slice(0, 1400);
    if (patch.style !== undefined && ['bookmark', 'highlight', 'note'].includes(patch.style)) merged.style = patch.style;
    if (patch.category !== undefined) merged.category = String(patch.category || '').trim().slice(0, 30);
    return merged;
  });
  writeJson(KEYS.bookmarks, next);
  return next.find((item) => item.id === id) || null;
}

export function removeBookmark(id) {
  const arr = getBookmarks().filter((b) => b.id !== id);
  writeJson(KEYS.bookmarks, arr);
  return arr;
}

/* ---------- 阅读统计（细粒度：按日 / 按书 / 会话 / 时段） ---------- */

const STATS_MAX_SESSIONS = 400;
const STATS_DAY_WINDOW = 800; // 天键保留窗口（约两年），防止 localStorage 无界增长

/** 触摸指纹固定网格（对齐 reading_touch_store.dart：竖屏 12×20、横屏 20×12，共 240 格）。 */
export const TOUCH_GRID = Object.freeze({
  portrait: { columns: 12, rows: 20 },
  landscape: { columns: 20, rows: 12 },
  cellCount: 240,
  maxCellCount: 0xffffffff,
});
const TOUCH_ORIENTATIONS = ['portrait', 'landscape'];

const emptyHourly = () => new Array(24).fill(0);
const emptyTouchGrid = () =>
  new Array(TOUCH_GRID.cellCount).fill(0).map((v) => v);

function statsDayKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 夜读区间：本地 22:00 – 次日 06:00。返回与之重叠的秒数（不伪造时间）。 */
function nightOverlapSeconds(startMs, endMs) {
  const start = Math.max(0, Math.min(Number(startMs) || 0, Number(endMs) || 0));
  const end = Math.max(0, Number(endMs) || 0);
  if (end <= start) return 0;
  const d = new Date(start);
  const firstDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  let totalMs = 0;
  for (let day = firstDay; day <= end; day += 86400000) {
    const nightStart = day + 22 * 3600000;
    const nightEnd = day + 30 * 3600000;
    totalMs += Math.max(0, Math.min(end, nightEnd) - Math.max(start, nightStart));
  }
  return Math.round(totalMs / 1000);
}

function pruneStatsDays(s) {
  const keep = new Set();
  const now = Date.now();
  for (let i = 0; i < STATS_DAY_WINDOW; i += 1) keep.add(statsDayKey(now - i * 86400000));
  for (const mapKey of ['daily', 'hourlyByDay']) {
    const map = s[mapKey];
    if (!map || typeof map !== 'object') continue;
    Object.keys(map).forEach((key) => {
      if (!keep.has(key)) delete map[key];
    });
  }
  if (Array.isArray(s.sessions) && s.sessions.length > STATS_MAX_SESSIONS) {
    s.sessions = s.sessions.slice(-STATS_MAX_SESSIONS);
  }
}

/** 删除一本书时同步清理细粒度统计里的分书条目（不动触摸指纹与其它书）。 */
function pruneStatsBook(stats, bookId) {
  if (!bookId) return false;
  const key = String(bookId);
  let changed = false;
  if (stats.bookSeconds && stats.bookSeconds[key] !== undefined) {
    delete stats.bookSeconds[key];
    changed = true;
  }
  Object.values(stats.daily || {}).forEach((bucket) => {
    if (bucket?.books && bucket.books[key] !== undefined) {
      delete bucket.books[key];
      changed = true;
    }
  });
  Object.values(stats.hourlyByDay || {}).forEach((hours) => {
    Object.values(hours || {}).forEach((bucket) => {
      if (bucket && bucket[key] !== undefined) {
        delete bucket[key];
        changed = true;
      }
    });
  });
  if (Array.isArray(stats.sessions)) {
    const next = stats.sessions.filter((session) => String(session?.bookId || '') !== key);
    if (next.length !== stats.sessions.length) {
      stats.sessions = next;
      changed = true;
    }
  }
  if (stats.bookMeta && stats.bookMeta[key] !== undefined) {
    delete stats.bookMeta[key];
    changed = true;
  }
  return changed;
}

/* ---------- 触摸指纹（独立本机键 wk.touchMap，绝不进入备份 / 云同步） ---------- */

function normalizeTouchMap(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const grid = (arr) => {
    const next = emptyTouchGrid();
    if (Array.isArray(arr)) {
      for (let i = 0; i < TOUCH_GRID.cellCount; i += 1) {
        const value = Number(arr[i]);
        if (Number.isFinite(value) && value > 0) next[i] = Math.min(TOUCH_GRID.maxCellCount, Math.floor(value));
      }
    }
    return next;
  };
  return {
    version: 1,
    enabled: src.enabled !== false,
    startedAt: Number(src.startedAt) > 0 ? Number(src.startedAt) : src.startedAt ? Date.parse(src.startedAt) || null : null,
    portrait: grid(src.portrait),
    landscape: grid(src.landscape),
  };
}

export function getTouchMap() {
  const raw = readJson(KEYS.touchMap, null);
  return normalizeTouchMap(raw);
}

function writeTouchMap(map) {
  try {
    localStorage.setItem(KEYS.touchMap, JSON.stringify(map));
  } catch {}
  return map;
}

export function touchEnabled() {
  return getTouchMap().enabled !== false;
}

export function setTouchEnabled(value) {
  const map = getTouchMap();
  map.enabled = !!value;
  writeTouchMap(map);
  return map;
}

export function clearTouchMap() {
  const map = getTouchMap();
  map.portrait = emptyTouchGrid();
  map.landscape = emptyTouchGrid();
  map.startedAt = null;
  writeTouchMap(map);
  return map;
}

/**
 * 记录一次正文触碰起点（归一化 x/y）。竖/横屏分开累加，无 300 点截断。
 * 关闭记录后停止新增，但保留现有矩阵。
 */
export function touchRecord(xRatio, yRatio, orientation = 'auto') {
  const x = Number(xRatio);
  const y = Number(yRatio);
  const map = getTouchMap();
  if (!map.enabled) return map;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= 1 || y < 0 || y >= 1) return map;
  let target = orientation;
  if (!TOUCH_ORIENTATIONS.includes(target)) {
    target =
      typeof window !== 'undefined' && window.innerWidth > window.innerHeight ? 'landscape' : 'portrait';
  }
  const { columns, rows } = TOUCH_GRID[target];
  const index = Math.floor(y * rows) * columns + Math.floor(x * columns);
  if (map[target][index] >= TOUCH_GRID.maxCellCount) return map;
  map[target][index] += 1;
  if (!map.startedAt) map.startedAt = Date.now();
  writeTouchMap(map);
  return map;
}

/** 方向快照：总数 / 峰值 / 覆盖格 / 左右半屏 / 九宫最热区（对齐 ReadingTouchGrid）。 */
export function getTouchSnapshot(orientation = 'portrait') {
  const target = TOUCH_ORIENTATIONS.includes(orientation) ? orientation : 'portrait';
  const map = getTouchMap();
  const { columns, rows } = TOUCH_GRID[target];
  const cells = map[target].slice();
  const total = cells.reduce((sum, value) => sum + value, 0);
  const peak = cells.reduce((max, value) => (value > max ? value : max), 0);
  const occupied = cells.filter((value) => value > 0).length;
  let left = 0;
  let middle = 0;
  let right = 0;
  const zones = new Array(9).fill(0);
  for (let i = 0; i < cells.length; i += 1) {
    const column = i % columns;
    const row = Math.floor(i / columns);
    const x = (column * 3) / columns;
    const y = (row * 3) / rows;
    zones[Math.min(2, Math.floor(y)) * 3 + Math.min(2, Math.floor(x))] += cells[i];
    // 三栏按 1/3 宽切成左 / 中 / 右，便于「左/中/右区触碰占比」洞察。
    const third = Math.min(2, Math.floor((column * 3) / columns));
    if (third === 0) left += cells[i];
    else if (third === 1) middle += cells[i];
    else right += cells[i];
  }
  let busiest = 0;
  for (let i = 1; i < zones.length; i += 1) if (zones[i] > zones[busiest]) busiest = i;
  const zoneNames = ['左上', '上方', '右上', '左侧', '中央', '右侧', '左下', '下方', '右下'];
  return {
    orientation: target,
    columns,
    rows,
    cells,
    total,
    peak,
    occupied,
    left,
    middle,
    right,
    zones,
    busiestZone: total > 0 ? zoneNames[busiest] : null,
    startedAt: map.startedAt,
    enabled: map.enabled !== false,
  };
}

/**
 * 隐私迁移：旧版本把触摸点存在 wk.stats.taps。
 * 此处一次性搬到独立本机键，并从统计对象里彻底删除（备份 / 云同步因此永不含现迹）。
 */
function migrateLegacyTouch(s) {
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(s, 'taps')) {
    if (Array.isArray(s.taps) && s.taps.length) {
      const map = getTouchMap();
      s.taps.forEach((tap) => {
        const x = Number(tap?.x);
        const y = Number(tap?.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= 1 || y < 0 || y >= 1) return;
        const { columns, rows } = TOUCH_GRID.portrait;
        const index = Math.floor(y * rows) * columns + Math.floor(x * columns);
        map.portrait[index] = Math.min(TOUCH_GRID.maxCellCount, map.portrait[index] + 1);
      });
      if (!map.startedAt) map.startedAt = Date.now();
      writeTouchMap(map);
    }
    delete s.taps;
    changed = true;
  }
  if (s.touchMap) {
    delete s.touchMap;
    changed = true;
  }
  return changed;
}

export function getStats() {
  const def = {
    totalSeconds: 0,
    totalTurns: 0,
    dailySeconds: {}, // 'YYYY-MM-DD': seconds
    hourlySeconds: emptyHourly(), // 24 小时累计
    bookSeconds: {}, // bookId: seconds
    daily: {}, // 'YYYY-MM-DD': { seconds, turns, books: { bookId: seconds }, firstAt, lastAt }
    hourlyByDay: {}, // 'YYYY-MM-DD': { hour: { bookId: seconds } }
    sessions: [], // 最近连续阅读会话
    bookMeta: {}, // bookId: { firstOpenedAt, completedAt, maxProgress, lastReadAt }
  };
  const s = readJson(KEYS.stats, def);
  if (!Array.isArray(s.hourlySeconds) || s.hourlySeconds.length !== 24) {
    s.hourlySeconds = emptyHourly();
  }
  if (!s.daily || typeof s.daily !== 'object') s.daily = {};
  if (!s.hourlyByDay || typeof s.hourlyByDay !== 'object') s.hourlyByDay = {};
  if (!Array.isArray(s.sessions)) s.sessions = [];
  if (!s.bookMeta || typeof s.bookMeta !== 'object') s.bookMeta = {};
  if (!s.dailySeconds || typeof s.dailySeconds !== 'object') s.dailySeconds = {};
  const migrated = migrateLegacyTouch(s);
  if (migrated) writeJson(KEYS.stats, s);
  const { taps, ...rest } = s;
  return { ...def, ...rest };
}

export function recordReadingSeconds(bookId, seconds = 1) {
  const sec = Math.max(0, Math.round(seconds));
  if (!sec) return;
  const s = getStats();
  const now = Date.now();
  const day = statsDayKey(now);
  const hour = new Date(now).getHours();
  const key = bookId ? String(bookId) : '';

  s.totalSeconds += sec;
  s.dailySeconds[day] = (s.dailySeconds[day] || 0) + sec;
  s.hourlySeconds[hour] = (s.hourlySeconds[hour] || 0) + sec;
  if (key) s.bookSeconds[key] = (s.bookSeconds[key] || 0) + sec;

  const bucket =
    s.daily[day] && typeof s.daily[day] === 'object'
      ? s.daily[day]
      : (s.daily[day] = { seconds: 0, turns: 0, books: {}, firstAt: now, lastAt: now });
  bucket.seconds = (bucket.seconds || 0) + sec;
  bucket.lastAt = now;
  if (!bucket.firstAt) bucket.firstAt = now;
  if (!bucket.books || typeof bucket.books !== 'object') bucket.books = {};
  if (key) bucket.books[key] = (bucket.books[key] || 0) + sec;

  const hourDay =
    s.hourlyByDay[day] && typeof s.hourlyByDay[day] === 'object' ? s.hourlyByDay[day] : (s.hourlyByDay[day] = {});
  const hourBucket =
    hourDay[hour] && typeof hourDay[hour] === 'object' ? hourDay[hour] : (hourDay[hour] = {});
  const hourKey = key || '_';
  hourBucket[hourKey] = (hourBucket[hourKey] || 0) + sec;

  if (key) {
    const meta =
      s.bookMeta[key] && typeof s.bookMeta[key] === 'object'
        ? s.bookMeta[key]
        : (s.bookMeta[key] = { firstOpenedAt: now, completedAt: null, maxProgress: 0, lastReadAt: now });
    if (!meta.firstOpenedAt) meta.firstOpenedAt = now;
    meta.lastReadAt = now;
  }

  const nightMillis = nightOverlapSeconds(now - sec * 1000, now);
  const last = s.sessions[s.sessions.length - 1];
  const lastEnd = Number(last?.endAt ?? last?.endedAt ?? 0);
  if (last && (!key || !last.bookId || String(last.bookId) === key) && now >= lastEnd && now - lastEnd <= 300000) {
    last.endAt = now;
    last.endedAt = now;
    last.seconds = Number(last.seconds || 0) + sec;
    last.nightSeconds = Number(last.nightSeconds || 0) + nightMillis;
  } else {
    const startAt = now - sec * 1000;
    s.sessions.push({
      id: 's_' + now.toString(36) + Math.random().toString(36).slice(2, 5),
      bookId: key,
      startAt,
      startedAt: startAt,
      endAt: now,
      endedAt: now,
      seconds: sec,
      nightSeconds: nightMillis,
    });
    if (s.sessions.length > STATS_MAX_SESSIONS) s.sessions = s.sessions.slice(-STATS_MAX_SESSIONS);
  }
  pruneStatsDays(s);
  writeJson(KEYS.stats, s);
}

export function recordTurn(count = 1) {
  const n = Math.max(0, Math.round(Number(count) || 0));
  if (!n) return;
  const s = getStats();
  const now = Date.now();
  const day = statsDayKey(now);
  s.totalTurns += n;
  const bucket =
    s.daily[day] && typeof s.daily[day] === 'object'
      ? s.daily[day]
      : (s.daily[day] = { seconds: 0, turns: 0, books: {}, firstAt: now, lastAt: now });
  bucket.turns = (bucket.turns || 0) + n;
  bucket.lastAt = now;
  writeJson(KEYS.stats, s);
}

/** 正文触碰起点（reader.js 旧调用点保持兼容；内部改写到独立本机键）。 */
export function recordTap(xRatio, yRatio) {
  touchRecord(xRatio, yRatio, 'auto');
}

/** 阅读进度快照（初见 / 合卷），由历史记录与阅读器回调共同维护。 */
export function recordBookMeta(bookId, patch = {}) {
  if (!bookId) return null;
  const s = getStats();
  const key = String(bookId);
  const now = Date.now();
  const meta =
    s.bookMeta[key] && typeof s.bookMeta[key] === 'object'
      ? s.bookMeta[key]
      : (s.bookMeta[key] = { firstOpenedAt: now, completedAt: null, maxProgress: 0, lastReadAt: now });
  if (!meta.firstOpenedAt) meta.firstOpenedAt = Number(patch.firstOpenedAt) || now;
  if (patch.maxProgress !== undefined) {
    meta.maxProgress = Math.max(Number(meta.maxProgress) || 0, Math.min(1, Number(patch.maxProgress) || 0));
  }
  const firstCompletion = !!(patch.completedAt && !meta.completedAt);
  if (firstCompletion) meta.completedAt = Number(patch.completedAt);
  if (patch.lastReadAt) meta.lastReadAt = Number(patch.lastReadAt);
  s.bookMeta[key] = meta;
  writeJson(KEYS.stats, s);
  // P1-06：阅读器书尾（recordHistory percent>=99.5%）写入完成时间时广播，
  // 阅读器页的 pages.js 桥接立即揭幕纪念礼花，不用等回到主壳。
  if (firstCompletion && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(
        new CustomEvent('wk:book-completed', {
          detail: { bookId: key, completedAt: Number(meta.completedAt) || Date.now(), meta: { ...meta } },
        })
      );
    } catch {
      /* 忽略：事件只是即时揭幕的增强通道 */
    }
  }
  return meta;
}

// 模块加载即执行一次触摸隐私迁移：保证任何后续 profile-sync / 备份读取前，
// wk.stats 里都已不存在 taps。
(function eagerTouchPrivacyMigration() {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(KEYS.stats);
    if (!raw || raw.indexOf('"taps"') < 0) return;
    getStats();
  } catch {}
})();

/* ---------- 字符权重逻辑坐标四元组本地备份 ---------- */

export function getLocalAnchor(bookId) {
  const map = readJson(KEYS.anchors, {});
  return map[bookId] || null;
}

export function saveLocalAnchor(bookId, anchor) {
  if (!bookId || !anchor) return;
  const map = readJson(KEYS.anchors, {});
  map[bookId] = { ...anchor, updatedAt: Date.now() };
  writeJson(KEYS.anchors, map);
}

/* ---------- 触觉震动偏好（支持 7 大交互分类分级） ---------- */

export function getHapticPrefs() {
  const saved = readJson(KEYS.haptics, DEFAULT_HAPTIC_PREFS);
  const cats = {};
  for (const c of HAPTIC_CATEGORIES) {
    cats[c.id] = {
      ...DEFAULT_HAPTIC_PREFS.categories[c.id],
      ...(saved?.categories?.[c.id] || {}),
    };
  }
  return {
    ...DEFAULT_HAPTIC_PREFS,
    ...saved,
    categories: cats,
  };
}

export function saveHapticPrefs(patch) {
  const cur = getHapticPrefs();
  const next = {
    ...cur,
    ...patch,
    categories: patch?.categories ? { ...cur.categories, ...patch.categories } : cur.categories,
  };
  if (patch && patch.strength === 'off') next.enabled = false;
  else if (patch && patch.strength && patch.strength !== 'off' && patch.enabled === undefined) next.enabled = true;
  writeJson(KEYS.haptics, next);
  return next;
}

export function saveHapticCategory(catId, patch) {
  const cur = getHapticPrefs();
  const nextCats = {
    ...cur.categories,
    [catId]: { ...(cur.categories[catId] || { enabled: true, strength: 'follow' }), ...patch },
  };
  return saveHapticPrefs({ categories: nextCats });
}

export function setAllHapticStrength(strength) {
  const cur = getHapticPrefs();
  const nextCats = {};
  for (const c of HAPTIC_CATEGORIES) {
    nextCats[c.id] = { ...(cur.categories[c.id] || { enabled: true }), strength };
  }
  return saveHapticPrefs({
    enabled: strength !== 'off',
    strength: strength === 'off' ? 'off' : strength,
    categories: nextCats,
  });
}

/* ---------- 全局使用 / 外观 / 性能与玻璃效果偏好 ---------- */

export function getAppPrefs() {
  const saved = readJson(KEYS.appPrefs, DEFAULT_APP_PREFS);
  return {
    usage: {
      ...DEFAULT_APP_PREFS.usage,
      ...(saved?.usage || {}),
      directPages: Array.isArray(saved?.usage?.directPages)
        ? saved.usage.directPages
        : [...DEFAULT_APP_PREFS.usage.directPages],
    },
    appearance: {
      ...DEFAULT_APP_PREFS.appearance,
      ...(saved?.appearance || {}),
    },
    effects: {
      ...DEFAULT_APP_PREFS.effects,
      ...(saved?.effects || {}),
      lowPerf: {
        ...DEFAULT_APP_PREFS.effects.lowPerf,
        ...(saved?.effects?.lowPerf || {}),
      },
    },
  };
}

export function saveAppPrefs(patch = {}) {
  const cur = getAppPrefs();
  const next = {
    usage: patch.usage ? { ...cur.usage, ...patch.usage } : cur.usage,
    appearance: patch.appearance ? { ...cur.appearance, ...patch.appearance } : cur.appearance,
    effects: patch.effects
      ? {
          ...cur.effects,
          ...patch.effects,
          lowPerf: patch.effects.lowPerf
            ? { ...cur.effects.lowPerf, ...patch.effects.lowPerf }
            : cur.effects.lowPerf,
        }
      : cur.effects,
  };
  writeJson(KEYS.appPrefs, next);
  return next;
}

export function resetEffectsPrefs() {
  return saveAppPrefs({
    effects: {
      glassBlur: DEFAULT_APP_PREFS.effects.glassBlur,
      glassOpacity: DEFAULT_APP_PREFS.effects.glassOpacity,
    },
  });
}

/* ---------- 发现 / 书架 / 本地 视图与共享分类体系 ---------- */

export function getCollectionPrefs() {
  const saved = readJson(KEYS.collections, DEFAULT_COLLECTION_PREFS);
  const discover = { ...DEFAULT_COLLECTION_PREFS.discover, ...(saved?.discover || {}) };
  // 旧版本默认 mode='shelf'（只有 3D、首屏空洞）。老缓存里没有 userPickedMode 标记时
  // 一次性迁移到新默认 'shelfList'；用户主动选过 'shelf' 的（saveCollectionPrefs 打标）保持不动。
  if (discover.mode === 'shelf' && discover.userPickedMode !== true) {
    discover.mode = 'shelfList';
  }
  return {
    discover,
    shelf: { ...DEFAULT_COLLECTION_PREFS.shelf, ...(saved?.shelf || {}) },
    local: { ...DEFAULT_COLLECTION_PREFS.local, ...(saved?.local || {}) },
    categories: Array.isArray(saved?.categories) ? saved.categories : [],
    bookCategories: saved?.bookCategories && typeof saved.bookCategories === 'object' ? { ...saved.bookCategories } : {},
  };
}

export function saveCollectionPrefs(patch = {}) {
  const cur = getCollectionPrefs();
  const next = {
    discover: patch.discover ? { ...cur.discover, ...patch.discover } : cur.discover,
    shelf: patch.shelf ? { ...cur.shelf, ...patch.shelf } : cur.shelf,
    local: patch.local ? { ...cur.local, ...patch.local } : cur.local,
    categories: Array.isArray(patch.categories) ? patch.categories : cur.categories,
    bookCategories: patch.bookCategories ? { ...patch.bookCategories } : cur.bookCategories,
  };
  // 记录“用户主动改过发现页视图”：之后不再被旧默认迁移覆盖，'shelf' 也能长期保留。
  if (patch.discover && patch.discover.mode !== undefined && next.discover.mode !== cur.discover.mode) {
    next.discover.userPickedMode = true;
  }
  writeJson(KEYS.collections, next);
  return next;
}

export function getCategories() {
  return getCollectionPrefs().categories;
}

export function createCategory(name) {
  const clean = String(name || '').trim().slice(0, 24);
  if (!clean) return null;
  const cur = getCollectionPrefs();
  if (cur.categories.some((c) => c.name === clean)) return cur.categories.find((c) => c.name === clean);
  const cat = { id: 'cat_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5), name: clean };
  saveCollectionPrefs({ categories: [...cur.categories, cat] });
  return cat;
}

export function renameCategory(catId, newName) {
  const clean = String(newName || '').trim().slice(0, 24);
  if (!clean) return false;
  const cur = getCollectionPrefs();
  const next = cur.categories.map((c) => (c.id === catId ? { ...c, name: clean } : c));
  saveCollectionPrefs({ categories: next });
  return true;
}

export function deleteCategory(catId) {
  const cur = getCollectionPrefs();
  const nextCats = cur.categories.filter((c) => c.id !== catId);
  const nextMap = { ...cur.bookCategories };
  for (const [bid, cid] of Object.entries(nextMap)) {
    if (cid === catId) delete nextMap[bid];
  }
  const patch = { categories: nextCats, bookCategories: nextMap };
  if (cur.shelf.category === catId) patch.shelf = { category: 'all' };
  if (cur.shelf.shelfCategory === catId) patch.shelf = { ...(patch.shelf || {}), shelfCategory: 'all' };
  if (cur.local.category === catId) patch.local = { category: 'all' };
  if (cur.local.shelfCategory === catId) patch.local = { ...(patch.local || {}), shelfCategory: 'all' };
  saveCollectionPrefs(patch);
}

export function getBookCategory(bookId) {
  return getCollectionPrefs().bookCategories[bookId] || 'uncategorized';
}

export function setBookCategory(bookId, catId) {
  const cur = getCollectionPrefs();
  const nextMap = { ...cur.bookCategories };
  if (!catId || catId === 'uncategorized' || catId === 'all') delete nextMap[bookId];
  else nextMap[bookId] = catId;
  saveCollectionPrefs({ bookCategories: nextMap });
}

export function autoCategorizeByAuthor(books = []) {
  const cur = getCollectionPrefs();
  const nextCats = [...cur.categories];
  const nextMap = { ...cur.bookCategories };
  let added = 0;
  for (const b of books) {
    const author = String(b.author || '').trim();
    if (!author || author === '佚名') continue;
    let cat = nextCats.find((c) => c.name === author);
    if (!cat) {
      cat = { id: 'cat_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5), name: author.slice(0, 24) };
      nextCats.push(cat);
      added += 1;
    }
    nextMap[b.id] = cat.id;
  }
  saveCollectionPrefs({ categories: nextCats, bookCategories: nextMap });
  return added;
}

/* ---------- 统计区间 / 视图 / 报告 / 摘录卡 / 阅读纪念偏好 ---------- */

export const STATS_RANGE_PERIODS = Object.freeze([7, 30, 90, 365]);
export const STATS_VIEW_MODULES = Object.freeze([
  'rhythm', // 阅读节律
  'calendar', // 阅读日历
  'breadth', // 阅读广度与相伴书单
  'progress', // 阅读进度
  'collection', // 藏书构成
  'excerpts', // 摘录与书签
  'insight', // M2：最投入的一天
  'library', // M2：当前文库
]);

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function dayKeyValid(value) {
  if (typeof value !== 'string' || !DAY_KEY_RE.test(value)) return false;
  return !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** 统计日期区间：近 7 / 30 / 90 / 365 天，或自定义起止（持久化 reading_statistics_range_v1）。 */
export function getStatsRange() {
  const raw = readJson(KEYS.statsRange, {}) || {};
  const period = STATS_RANGE_PERIODS.includes(Number(raw.period)) ? Number(raw.period) : 30;
  const from = dayKeyValid(raw.from) ? raw.from : null;
  const until = dayKeyValid(raw.until) ? raw.until : null;
  const custom = !!(from && until && from <= until);
  return { period, from: custom ? from : null, until: custom ? until : null };
}

export function saveStatsRange(patch = {}) {
  const cur = getStatsRange();
  const next = {
    period: patch.period !== undefined && STATS_RANGE_PERIODS.includes(Number(patch.period)) ? Number(patch.period) : cur.period,
    from: patch.from !== undefined ? (dayKeyValid(patch.from) ? patch.from : null) : cur.from,
    until: patch.until !== undefined ? (dayKeyValid(patch.until) ? patch.until : null) : cur.until,
  };
  if (!next.from || !next.until || next.from > next.until) {
    next.from = null;
    next.until = null;
  }
  writeJson(KEYS.statsRange, next);
  return getStatsRange();
}

/** 统计视图 6 大模块（另保留 M2 的两个总览开关）持久化。 */
export function getStatsView() {
  const raw = readJson(KEYS.statsView, {}) || {};
  const view = {};
  STATS_VIEW_MODULES.forEach((key) => {
    view[key] = raw[key] !== false;
  });
  return view;
}

export function saveStatsView(patch = {}) {
  const cur = getStatsView();
  const next = { ...cur };
  STATS_VIEW_MODULES.forEach((key) => {
    if (patch[key] !== undefined) next[key] = !!patch[key];
  });
  writeJson(KEYS.statsView, next);
  return next;
}

export const REPORT_MODULES = Object.freeze(['rhythm', 'days', 'calendar', 'books', 'progress', 'collection', 'excerpts']);
export const REPORT_PALETTES = Object.freeze(['pine', 'vermilion', 'blue', 'plum']);
export const REPORT_BOOK_LIMITS = Object.freeze([3, 5, 10, 20]);
export const REPORT_TEMPLATES = Object.freeze([
  'archive',
  'shelf',
  'editorial',
  'constellation',
  'signal',
  'score',
  'ink',
  'festival',
]);

const textLimit = (value, fallback, max) => {
  if (typeof value !== 'string') return fallback;
  return [...value].slice(0, max).join('');
};

export const DEFAULT_REPORT_OPTIONS = Object.freeze({
  contentsVersion: 2,
  template: 'archive',
  palette: 'pine',
  period: 30,
  from: null,
  until: null,
  title: '阅读报告',
  nickname: '',
  note: '把时间留给书页。',
  modules: [...REPORT_MODULES],
  bookLimit: 5,
  hideBookTitles: false,
  hideAuthorNames: false,
  signature: true,
  includeNotes: false,
});

/** 8 套报告全量定制（对齐 reading_report_options.dart，键 reading_report_options_v1）。 */
export function getReportOptions() {
  const raw = readJson(KEYS.reportOptions, {}) || {};
  const defaults = DEFAULT_REPORT_OPTIONS;
  const from = dayKeyValid(raw.from) ? raw.from : null;
  const until = dayKeyValid(raw.until) ? raw.until : null;
  const datesValid = !!(from && until && from <= until);
  const modules = Array.isArray(raw.modules)
    ? REPORT_MODULES.filter((key) => raw.modules.includes(key))
    : [...defaults.modules];
  return {
    contentsVersion: 2,
    template: REPORT_TEMPLATES.includes(raw.template) ? raw.template : defaults.template,
    palette: REPORT_PALETTES.includes(raw.palette) ? raw.palette : defaults.palette,
    period: STATS_RANGE_PERIODS.includes(Number(raw.period)) ? Number(raw.period) : defaults.period,
    from: datesValid ? from : null,
    until: datesValid ? until : null,
    title: textLimit(raw.title, defaults.title, 36),
    nickname: textLimit(raw.nickname, defaults.nickname, 24),
    note: textLimit(raw.note, defaults.note, 80),
    modules,
    bookLimit: REPORT_BOOK_LIMITS.includes(Number(raw.bookLimit)) ? Number(raw.bookLimit) : defaults.bookLimit,
    hideBookTitles: raw.hideBookTitles === true,
    hideAuthorNames: raw.hideAuthorNames === true,
    signature: raw.signature !== false,
    includeNotes: raw.includeNotes === true,
  };
}

export function saveReportOptions(patch = {}) {
  const cur = getReportOptions();
  const next = { ...cur };
  if (patch.template !== undefined && REPORT_TEMPLATES.includes(patch.template)) next.template = patch.template;
  if (patch.palette !== undefined && REPORT_PALETTES.includes(patch.palette)) next.palette = patch.palette;
  if (patch.period !== undefined && STATS_RANGE_PERIODS.includes(Number(patch.period))) next.period = Number(patch.period);
  if (patch.from !== undefined) next.from = dayKeyValid(patch.from) ? patch.from : null;
  if (patch.until !== undefined) next.until = dayKeyValid(patch.until) ? patch.until : null;
  if (patch.clearDates) {
    next.from = null;
    next.until = null;
  }
  if (!next.from || !next.until || next.from > next.until) {
    next.from = null;
    next.until = null;
  }
  if (patch.title !== undefined) next.title = textLimit(patch.title, cur.title, 36);
  if (patch.nickname !== undefined) next.nickname = textLimit(patch.nickname, cur.nickname, 24);
  if (patch.note !== undefined) next.note = textLimit(patch.note, cur.note, 80);
  if (Array.isArray(patch.modules)) next.modules = REPORT_MODULES.filter((key) => patch.modules.includes(key));
  if (patch.bookLimit !== undefined && REPORT_BOOK_LIMITS.includes(Number(patch.bookLimit))) {
    next.bookLimit = Number(patch.bookLimit);
  }
  ['hideBookTitles', 'hideAuthorNames', 'signature', 'includeNotes'].forEach((key) => {
    if (patch[key] !== undefined) next[key] = !!patch[key];
  });
  writeJson(KEYS.reportOptions, next);
  return getReportOptions();
}

/** 摘录卡：上次主题 / 水印 / 包含批注（持久化 reading_quote_card_v1）。 */
export function getQuoteCardPrefs() {
  const raw = readJson(KEYS.quoteCard, {}) || {};
  return {
    theme: REPORT_TEMPLATES.includes(raw.theme) ? raw.theme : 'archive',
    watermark: raw.watermark !== false,
    includeNotes: raw.includeNotes === true,
  };
}

export function saveQuoteCardPrefs(patch = {}) {
  const cur = getQuoteCardPrefs();
  const next = {
    theme: REPORT_TEMPLATES.includes(patch.theme) ? patch.theme : cur.theme,
    watermark: patch.watermark !== undefined ? !!patch.watermark : cur.watermark,
    includeNotes: patch.includeNotes !== undefined ? !!patch.includeNotes : cur.includeNotes,
  };
  writeJson(KEYS.quoteCard, next);
  return next;
}

/* ---------- 阅读纪念（可信账本 + 里程碑 + 偏好） ---------- */

export const MOMENT_STREAK_MILESTONES = Object.freeze([3, 7, 14, 30, 100, 365]);
export const MOMENT_HOUR_MILESTONES = Object.freeze([1, 10, 50, 100, 500]);
export const MOMENT_QUALIFYING_SECONDS = 300;

export const DEFAULT_MOMENT_PREFS = Object.freeze({
  enabled: true,
  milestones: true,
  completions: true,
  confetti: true,
  themeId: 'archive',
});

export function getReadingMoments() {
  const raw = readJson(KEYS.readingMoments, {}) || {};
  const prefs = raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {};
  const moments = {};
  if (raw.moments && typeof raw.moments === 'object') {
    Object.keys(raw.moments).forEach((id) => {
      const item = raw.moments[id];
      if (!item || typeof item !== 'object') return;
      moments[id] = {
        id,
        kind: String(item.kind || ''),
        value: Number(item.value) || 0,
        earnedAt: Number(item.earnedAt) || Date.now(),
        ...(item.completion && typeof item.completion === 'object' ? { completion: item.completion } : {}),
      };
    });
  }
  return {
    version: 1,
    startedAt: Number(raw.startedAt) > 0 ? Number(raw.startedAt) : null,
    moments,
    presented: Array.isArray(raw.presented) ? raw.presented.filter((id) => typeof id === 'string') : [],
    prefs: {
      enabled: prefs.enabled !== false,
      milestones: prefs.milestones !== false,
      completions: prefs.completions !== false,
      confetti: prefs.confetti !== false,
      themeId: REPORT_TEMPLATES.includes(prefs.themeId) ? prefs.themeId : 'archive',
    },
  };
}

export function saveReadingMoments(state) {
  const cur = getReadingMoments();
  const next = {
    version: 1,
    startedAt: Number(state?.startedAt) > 0 ? Number(state.startedAt) : cur.startedAt,
    moments: state?.moments && typeof state.moments === 'object' ? state.moments : cur.moments,
    presented: Array.isArray(state?.presented) ? [...new Set(state.presented.filter((id) => typeof id === 'string'))] : cur.presented,
    prefs: { ...cur.prefs, ...(state?.prefs || {}) },
  };
  writeJson(KEYS.readingMoments, next);
  return getReadingMoments();
}

export function saveMomentPrefs(patch = {}) {
  const cur = getReadingMoments();
  const prefs = { ...cur.prefs };
  ['enabled', 'milestones', 'completions', 'confetti'].forEach((key) => {
    if (patch[key] !== undefined) prefs[key] = !!patch[key];
  });
  if (patch.themeId !== undefined && REPORT_TEMPLATES.includes(patch.themeId)) prefs.themeId = patch.themeId;
  writeJson(KEYS.readingMoments, { ...cur, prefs });
  return getReadingMoments().prefs;
}

/* ---------- JSON 备份导出 / 校验 / 合并恢复（lib/backup_page.dart） ---------- */

/**
 * 备份负载（隐私红线）：
 * - 触摸指纹存放在独立本机键 wk.touchMap，永不导出；
 * - 统计对象在 getStats() 内已彻底剥离 taps / touchMap，备份 JSON 不可能包含触摸点。
 */
export function exportBackupPayload() {
  const stats = getStats();
  delete stats.taps;
  delete stats.touchMap;
  return {
    app: 'wenkuweb',
    version: '0.9.4',
    exportedAt: new Date().toISOString(),
    shelfIds: readJson(KEYS.shelf, null),
    collections: getCollectionPrefs(),
    series: getSeries(),
    bookmarks: getBookmarks(),
    history: getHistory(),
    stats,
    anchors: readJson(KEYS.anchors, {}),
    prefs: {
      theme: getThemeState(),
      reader: getReaderSettings(),
      appPrefs: getAppPrefs(),
      haptics: getHapticPrefs(),
      statsRange: getStatsRange(),
      statsView: getStatsView(),
      reportOptions: getReportOptions(),
    },
  };
}

export function parseBackupJson(rawText) {
  if (!rawText || typeof rawText !== 'string') throw new Error('备份内容为空');
  const data = JSON.parse(rawText);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('备份 JSON 根结构无效');
  }
  if (!('shelfIds' in data) && !('bookmarks' in data) && !('prefs' in data) && !('collections' in data)) {
    throw new Error('未识别的文库备份格式');
  }
  return {
    data,
    summary: {
      exportedAt: data.exportedAt || '未知时间',
      shelfCount: Array.isArray(data.shelfIds) ? data.shelfIds.length : 0,
      categoryCount: Array.isArray(data.collections?.categories) ? data.collections.categories.length : 0,
      bookmarkCount: Array.isArray(data.bookmarks) ? data.bookmarks.length : 0,
      historyCount: Array.isArray(data.history) ? data.history.length : 0,
      totalSeconds: Number(data.stats?.totalSeconds || 0),
      hasPrefs: Boolean(data.prefs),
    },
  };
}

export function applyBackupPayload(payload, { restorePrefs = true } = {}) {
  const data = payload?.data || payload;
  if (!data || typeof data !== 'object') throw new Error('无效备份数据');

  if (Array.isArray(data.shelfIds)) {
    const cur = readJson(KEYS.shelf, null);
    if (Array.isArray(cur)) setShelfIds([...data.shelfIds, ...cur]);
    else setShelfIds(data.shelfIds);
  }
  if (data.collections && typeof data.collections === 'object') {
    const cur = getCollectionPrefs();
    const cats = [...cur.categories];
    for (const c of data.collections.categories || []) {
      if (c?.id && c?.name && !cats.some((x) => x.id === c.id || x.name === c.name)) cats.push(c);
    }
    saveCollectionPrefs({
      categories: cats,
      bookCategories: { ...(data.collections.bookCategories || {}), ...cur.bookCategories },
      ...(restorePrefs
        ? {
            discover: data.collections.discover || cur.discover,
            shelf: data.collections.shelf || cur.shelf,
            local: data.collections.local || cur.local,
          }
        : {}),
    });
  }
  if (Array.isArray(data.series)) {
    const curS = getSeries();
    const mergedS = [...curS];
    for (const s of data.series) {
      if (s?.id && !mergedS.some((x) => x.id === s.id)) mergedS.push(s);
    }
    saveSeries(mergedS);
  }
  if (Array.isArray(data.bookmarks)) {
    const curB = getBookmarks();
    const seen = new Set(curB.map((b) => b.id));
    const mergedB = [...curB];
    for (const b of data.bookmarks) {
      if (b?.id && !seen.has(b.id)) {
        mergedB.push(b);
        seen.add(b.id);
      }
    }
    writeJson(KEYS.bookmarks, mergedB.slice(0, 1000));
  }
  if (Array.isArray(data.history)) {
    const curH = getHistory();
    const mapH = new Map();
    for (const h of [...data.history, ...curH]) {
      if (!h?.bookId) continue;
      const old = mapH.get(h.bookId);
      if (!old || (h.visitedAt || 0) >= (old.visitedAt || 0)) mapH.set(h.bookId, h);
    }
    const mergedH = [...mapH.values()].sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0)).slice(0, 60);
    writeJson(KEYS.history, mergedH);
  }
  if (data.anchors && typeof data.anchors === 'object') {
    const curA = readJson(KEYS.anchors, {});
    writeJson(KEYS.anchors, { ...data.anchors, ...curA });
  }
  if (data.stats && typeof data.stats === 'object') {
    const curSt = getStats();
    // 隐私红线：任何来源的备份都不许把触摸数据写回统计（旧备份的 taps 直接丢弃）。
    const incomingSt = { ...data.stats };
    delete incomingSt.taps;
    delete incomingSt.touchMap;
    if ((incomingSt.totalSeconds || 0) > (curSt.totalSeconds || 0)) {
      writeJson(KEYS.stats, { ...curSt, ...incomingSt });
    }
  }
  if (restorePrefs && data.prefs) {
    if (data.prefs.theme) saveThemeState(data.prefs.theme);
    if (data.prefs.reader) saveReaderSettings(data.prefs.reader);
    if (data.prefs.appPrefs) saveAppPrefs(data.prefs.appPrefs);
    if (data.prefs.haptics) saveHapticPrefs(data.prefs.haptics);
  }
}
