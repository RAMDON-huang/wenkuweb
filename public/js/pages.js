import { parseBookChapters, parseBookChaptersFromFile } from './pages/epub-toc.js';
import { bindStatsPagesState, buildStatsModel } from './pages/stats-charts.js';
import { createStatsPageModule } from './pages/stats-page.js';
import { createBookmarksPageModule } from './pages/bookmarks-page.js';
import { createColorPickerModule } from './pages/color-picker.js';

export { parseBookChapters, parseBookChaptersFromFile };

/**
 * 全站核心页面、路由栈与主壳调度引擎（pages.js）
 * 对照：Wenku8_Flutter v0.5.6 (lib/pages.dart / my_page.dart / local_library_page.dart)
 */
import { renderPaletteView, applySeed as applyThemeSeed, applyThemeState } from './theme.js';
import { extractPaletteFromImage, hsvToHex } from './monet.js';
import { haptics } from './haptics.js';
import { mountDetailDockBlur } from './glass.js';
import {
  easeOutCubic,
  runArchivePlaneTransition,
  cancelArchivePlaneTransition,
  playSubpageEnter,
  playSubpageExit,
  playSubpageSwap,
  runArchiveParts,
  runLoadedContentSequence,
  runCountUp,
  observeCoverArrival,
  runPaperCoverFlight,
  cancelActivePaperFlight,
  unlockFlightInput,
  createGlassMenuStretchController,
} from './motion.js';
import { hydrateArchiveIcons } from './archive-icons.js';
import { runStatsEntrance } from './stats-motion.js';
import {
  attachSheetPullDismiss,
  showJellySheet,
  showConfirmModal,
  openCollectionViewSheet,
  openRegionFilterSheet,
  openCategorySheet,
  openBookOrganizeSheet,
  openMergeSeriesDialog,
  openCoverActionsSheet,
  restoreBookCover,
  coverUrl,
  detectVolumeSiblings,
  filterCollectionRegionBooks,
  getCategoryLabel,
  gridColumnsClass,
} from './sheets.js';
import { groupBooks, compareBooksBySeriesTitle } from './series-groups.js';
import { mountLocalUI } from './local-ui.js';
import {
  renderSettingsHub,
  renderUsageSettings,
  renderReadingSettings,
  renderFontSettings,
  renderEffectsSettings,
  renderLowPerfSettings,
  renderHapticSettings,
  renderStorageSettings,
  renderBackupSettings,
} from './settings-pages.js';
import {
  getAppPrefs,
  getLocalAnchor,
  getCollectionPrefs,
  saveCollectionPrefs,
  getShelfIds,
  addShelfIds,
  removeShelfIds,
  isInShelf,
  toggleShelfBook,
  getHistory,
  removeHistoryItem,
  clearHistory,
  pruneBookData,
  pruneMissingBookData,
  getSeries,
  saveSeries,
  getBookmarks,
  removeBookmark,
  getStats,
  getStatsRange,
  saveStatsRange,
  getStatsView,
  saveStatsView,
  STATS_RANGE_PERIODS,
  libraryBookmarks,
  updateBookmark,
  getTouchMap,
  setTouchEnabled,
  clearTouchMap,
  getTouchSnapshot,
  getThemeState,
  recordHistory,
  saveLocalAnchor,
  cacheLibraryBooks,
  exportBackupPayload,
  getQuoteCardPrefs,
} from './store.js';
import { profileSync } from './profile-sync.js';

export { attachSheetPullDismiss };

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const wkCode = (id) => 'WK-' + String(id).replace(/-/g, '').slice(0, 5).toUpperCase();
const formatBytes = (b = 0) =>
  b > 1024 * 1024 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
const formatDuration = (sec = 0) => {
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分钟`;
  return `${(m / 60).toFixed(1)} 小时`;
};

const TAB_ORDER = ['discover', 'shelf', 'local', 'me'];

/* ---------------- FIX-P0-02：封面飞行落点几何（.app 视差补偿 + `.bk-face` 局部尺寸） ---------------- */

/**
 * 读元素 computed transform 的平移量（CSS px）。
 * 二级页期间 `.app` 停在 Cupertino `-30%` 视差处（motion.js playSubpageEnter），
 * 此时 getBoundingClientRect() 含该位移；量返程落点必须减掉它才是复位后的真实坐标。
 */
function readTranslateOffset(el) {
  if (!el || !el.isConnected) return { tx: 0, ty: 0 };
  let raw = '';
  try {
    raw = getComputedStyle(el).transform || '';
  } catch {}
  if (!raw || raw === 'none') return { tx: 0, ty: 0 };
  try {
    const m = new DOMMatrixReadOnly(raw);
    return { tx: m.m41 || 0, ty: m.m42 || 0 };
  } catch {
    const hit = /matrix(?:3d)?\(([^)]+)\)/.exec(raw);
    if (!hit) return { tx: 0, ty: 0 };
    const parts = hit[1].split(',').map(Number);
    return parts.length === 16 ? { tx: parts[12] || 0, ty: parts[13] || 0 } : { tx: parts[4] || 0, ty: parts[5] || 0 };
  }
}

/**
 * 一次飞行的“封面卡”几何：
 * - 落在 3D 书架里时统一用整张 `.bk-face`（cover × bodyH，斜投影 matrix .66/-.3），
 *   这样飞行终点 bbox 与复原后的 `.bk.is-focus .bk-face` 完全重合（FIX-P0-02 断言 ≤2px）；
 * - 列表/宫格是 2D 矩形，保持元素自身矩形。
 * @returns {{el:Element, rect:{left,top,width,height}, local:number[]|null, anchor:number[]|null, slanted:boolean}|null}
 */
function coverFlightBox(el) {
  if (!el || !el.isConnected) return null;
  const bk = el.closest?.('.bk') || null;
  const artBox = bk?.querySelector?.('.bk-art-box') || null;
  const faceEl = bk?.querySelector?.('.bk-face') || null;
  const target = artBox || faceEl || el;
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  let local = null;
  let anchor = null;
  if (artBox) {
    const parsed = (artBox.dataset.artSize || bk?.dataset?.artSize || '').split(',').map(Number);
    local =
      parsed.length === 2 && parsed[0] > 0 && parsed[1] > 0
        ? parsed
        : [artBox.offsetWidth || rect.width, artBox.offsetHeight || rect.height];
    anchor = [Number(artBox.dataset.artLocalX) || 10, Number(artBox.dataset.artLocalY) || 25];
  } else if (faceEl) {
    local = [faceEl.offsetWidth || rect.width, faceEl.offsetHeight || rect.height];
    anchor = [0, 0];
  }
  return {
    el: target,
    rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    local,
    anchor,
    slanted: !!bk,
  };
}

const TAB_MASTHEAD = {
  discover: { title: '轻小说文库', code: 'WENKU8 / READING ARCHIVE', brand: true },
  shelf: { title: '书架', code: '02 / PERSONAL ARCHIVE', brand: false },
  local: { title: '本地', code: '03 / LOCAL ARCHIVE', brand: false },
  me: { title: '我的', code: '04 / PERSONAL ARCHIVE', brand: false },
};

const pagesState = {
  books: [],
  activeTab: 'discover',
  mergeMode: false,
  selectedForMerge: new Set(),
  statsTab: 'overview',
  // 统计页「区间」持久化在 store（reading_statistics_range_v1），这里仅缓存显示值。
  statsRangeDays: 30,
  statsModules: null, // 打开统计页时从 reading_statistics_view_v1 读取
  touchOrientation: 'portrait',
  currentSubroute: null,
  subrouteStack: [],
  tabScrollY: { discover: 0, shelf: 0, local: 0, me: 0 },
  // 集合视图重渲染时保留的聚焦书槽位（发现页由 shelf.js 自己维护）
  collectionFocus: { shelf: 0, local: 0 },
  // 每次 mountCollectionTab 的渲染代号：过期回调不得再改新 DOM
  collectionRenderSeq: { shelf: 0, local: 0 },
  lastTriggerCoverEl: null,
  lastFromSlanted: false,
  // FIX-P0-02：起飞封面的 `.bk-face` 局部尺寸 [w,h] 与平面原点偏移 [lx,ly]（列表/宫格为 null）
  lastTriggerLocal: null,
  lastTriggerAnchor: null,
  onImportFiles: null,
  onDeleteBook: null,
  onOpenReader: null,
  onFocusBook: null,
};

let localMenuCtrl = null;
/** P6-L：本地 Tab 的私有书库控制器（IndexedDB + 真合订本）。 */
let localUiController = null;
const tocCache = new Map();
/** 服务端 /toc 不可用时的手动解析缓存（只有用户显式点击才会下载整本 EPUB）。 */
const legacyTocCache = new Map();

/* ================= 前端管理员门控：window.__wkAdmin / refreshAdmin() =================
 * 启动时请求一次 GET /api/admin/session 并缓存；登录 / 退出后刷新。
 * 非管理员：导入 EPUB、详情页更换/恢复封面、整理抽屉「移除本地书籍」、分卷合订、
 * 字体上传/下载/删除等写操作入口不渲染（或 display:none），不留空行占位。
 * 管理员：loopback（本机）或 ADMIN_TOKEN 会话，全部写操作照常可见可用。
 */
const ADMIN_SESSION_CACHE = {
  ready: false,
  admin: false,
  via: null,
  tokenConfigured: null,
  checkedAt: 0,
  pending: null,
};

window.__wkAdmin = { admin: false, via: null, tokenConfigured: null, ready: false, checkedAt: 0 };

function isAdminSession() {
  return !!ADMIN_SESSION_CACHE.admin;
}

/** 把管理员状态同步到整棵 DOM：html 类 + [data-admin-only] + 字体页运行时重绘的按钮。 */
function applyAdminGate(root = document) {
  const admin = isAdminSession();
  const htmlEl = document.documentElement;
  if (htmlEl) {
    htmlEl.classList.toggle('wk-admin', admin);
    htmlEl.classList.toggle('wk-guest', !admin);
  }
  document.querySelectorAll('[data-admin-only]').forEach((el) => {
    el.hidden = !admin;
  });
  // 字体页由 settings-pages.js 渲染（不在本组可改范围）：整张「导入本地字体」卡与下载/删除动作一起隐藏。
  const fontUpload = document.getElementById('fontUploadBtn');
  if (fontUpload) {
    const card = fontUpload.closest('.settings-card');
    if (card) card.hidden = !admin;
  }
  document.querySelectorAll('[data-font-delete], [data-font-download]').forEach((el) => {
    el.hidden = !admin;
  });
  // 传入局部容器（如发现页空态重建）时，至少保证该容器内的管理入口即时生效。
  if (root && root !== document && typeof root.querySelectorAll === 'function') {
    root.querySelectorAll('[data-admin-only]').forEach((el) => {
      el.hidden = !admin;
    });
  }
  return admin;
}
window.applyAdminGate = applyAdminGate;

function rerenderAdminSensitiveRoute() {
  // 登录/退出管理员后，详情页的写操作区块需要重新按新状态渲染（其它页由 CSS/门控即时生效）。
  const route = pagesState.currentSubroute || '';
  if (!/^detail\//.test(route)) return;
  const host = document.getElementById('subpageHost');
  const old = host?.querySelector('.subpage');
  if (!host || !old) return;
  const stack = pagesState.subrouteStack.slice();
  old.remove();
  pagesState.currentSubroute = null;
  openSubroute(route, null, { replace: true });
  pagesState.subrouteStack = stack;
}

function publishAdminSession(session) {
  const nextAdmin = !!session?.admin;
  const prevAdmin = ADMIN_SESSION_CACHE.admin;
  const hadResult = ADMIN_SESSION_CACHE.ready;
  ADMIN_SESSION_CACHE.ready = true;
  ADMIN_SESSION_CACHE.admin = nextAdmin;
  ADMIN_SESSION_CACHE.via = session?.via || (nextAdmin ? 'loopback' : null);
  ADMIN_SESSION_CACHE.tokenConfigured =
    typeof session?.tokenConfigured === 'boolean' ? session.tokenConfigured : ADMIN_SESSION_CACHE.tokenConfigured;
  ADMIN_SESSION_CACHE.checkedAt = Date.now();
  window.__wkAdmin = {
    admin: nextAdmin,
    via: ADMIN_SESSION_CACHE.via,
    tokenConfigured: ADMIN_SESSION_CACHE.tokenConfigured,
    ready: true,
    checkedAt: ADMIN_SESSION_CACHE.checkedAt,
  };
  applyAdminGate(document);
  if (hadResult && prevAdmin !== nextAdmin) rerenderAdminSensitiveRoute();
  window.dispatchEvent(new CustomEvent('wk:admin-change', { detail: { ...window.__wkAdmin } }));
  return window.__wkAdmin;
}

/** 请求 /api/admin/session 并刷新缓存；并发调用共享同一个在途请求。 */
export async function refreshAdmin() {
  if (ADMIN_SESSION_CACHE.pending) return ADMIN_SESSION_CACHE.pending;
  const task = (async () => {
    try {
      const res = await fetch('/api/admin/session', { cache: 'no-store', credentials: 'same-origin' });
      let data = null;
      try {
        data = await res.json();
      } catch {}
      if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
      return publishAdminSession(data || { admin: false });
    } catch (error) {
      const snapshot = publishAdminSession({ admin: false });
      snapshot.error = error?.message || String(error);
      return snapshot;
    } finally {
      ADMIN_SESSION_CACHE.pending = null;
    }
  })();
  ADMIN_SESSION_CACHE.pending = task;
  return task;
}
window.refreshAdmin = refreshAdmin;

function openBookByUsage(bookId, scope, coverEl = null) {
  const usage = getAppPrefs().usage || {};
  if (usage.directReading && (usage.directPages || []).includes(scope)) {
    pagesState.onOpenReader?.(bookId);
  } else {
    openSubroute(`detail/${bookId}`, coverEl);
  }
}

export function getActiveTabElement() {
  const map = {
    discover: document.getElementById('tabDiscover'),
    shelf: document.getElementById('tabShelf'),
    local: document.getElementById('tabLocal'),
    me: document.getElementById('tabMe'),
  };
  return map[pagesState.activeTab] || map.discover;
}

export function scrollActiveTabToTop() {
  const startY = window.scrollY;
  if (startY <= 2) return;
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / 420);
    window.scrollTo(0, startY * (1 - easeOutCubic(p)));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------------- 顶栏右侧动作区同步 ---------------- */

function closeLocalMenu() {
  if (!localMenuCtrl) return;
  // 立即收尾（不走 320ms 退场）：顶栏即将 innerHTML 重建，延迟退场会把菜单留在 Overlay 上。
  localMenuCtrl.dispose?.();
  localMenuCtrl = null;
}

/**
 * FIX-P0-03：给「当前模式」菜单项标注选中态（`.is-selected` + aria-pressed/checked）。
 * 本地页菜单里只有「合订 / 管理分卷」是持久模式项；关闭菜单不清除标记，重新打开仍是选中态。
 */
function syncLocalMenuSelection(menuEl = document.querySelector('#topLocalMenu')) {
  if (!menuEl) return;
  const merging = !!(localUiController?.getState?.().mergeMode ?? pagesState.mergeMode);
  menuEl.querySelectorAll('[data-lact]').forEach((item) => {
    const selected = item.dataset.lact === 'batch-organize' && merging;
    item.classList.toggle('is-selected', selected);
    item.setAttribute('aria-pressed', selected ? 'true' : 'false');
    item.setAttribute('aria-checked', selected ? 'true' : 'false');
  });
}

function syncTopActions(tabName) {
  const host = document.getElementById('topActions');
  if (!host) return;
  const usage = getAppPrefs().usage || {};
  closeLocalMenu();
  localMenuCtrl = null;

  if (tabName === 'me') {
    host.innerHTML = '';
    return;
  }

  if (tabName === 'discover') {
    host.innerHTML = `
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" id="searchBtn" data-arch-icon="search" aria-label="搜索">
        <svg><use href="#i-search"/></svg>
      </button>
    `;
    hydrateArchiveIcons(host);
    return;
  }

  if (tabName === 'shelf') {
    host.innerHTML = `
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" id="topHistoryBtn" data-arch-icon="clock" aria-label="阅读历史">
        <svg></svg>
      </button>
      ${
        usage.combinedShelf
          ? `<button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" id="topCombineImportBtn" data-admin-only data-arch-icon="plus" aria-label="导入与管理">
               <svg></svg>
             </button>`
          : ''
      }
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" id="searchBtn" data-arch-icon="search" aria-label="搜索书架">
        <svg><use href="#i-search"/></svg>
      </button>
    `;
    hydrateArchiveIcons(host);
    host.querySelector('#topHistoryBtn')?.addEventListener('click', () => openSubroute('history'));
    host.querySelector('#topCombineImportBtn')?.addEventListener('click', () => window.wkOpenImport?.());
    return;
  }

  if (tabName === 'local') {
    host.innerHTML = `
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" id="topLocalMenuBtn" data-arch-icon="importFile" aria-label="导入书籍">
        <svg></svg>
      </button>
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" id="searchBtn" data-arch-icon="search" aria-label="搜索本地书籍">
        <svg><use href="#i-search"/></svg>
      </button>
    `;
    hydrateArchiveIcons(host);
    localMenuCtrl = null;
    const btn = host.querySelector('#topLocalMenuBtn');
    btn?.addEventListener('click', (e) => {
      e.stopPropagation();
      haptics.play('selection');
      if (localUiController?.openImport) localUiController.openImport();
      else window.wkOpenImport?.();
    });
  }
}

document.addEventListener('click', (e) => {
  // 菜单已 portal 到顶级 Overlay：只有菜单内部算“点里面”，其余位置一律收菜单。
  if (localMenuCtrl?.isOpen && !e.target.closest?.('.quick-menu, #menuOverlayHost')) {
    localMenuCtrl.close();
  }
});

/* ---------------- 通用集合区域组件：BookCollectionRegionToolbar + 列表/宫格 ---------------- */

function progressText(book) {
  const p = book.progress?.percent;
  if (typeof p === 'number' && p >= 0.99) return '已读完';
  if (typeof p === 'number' && p > 0) return `${Math.round(p * 100)}%`;
  return '未读';
}

/**
 * FIX-P0-12：全站唯一「无封面 accent 卡」渲染器。
 * 契约来自 P0-Visual 在 app.css 交付的 `.wk-accent-card`（主题 accent 底 + 底部左对齐
 * 3 行白字书名 + 1 行作者；尺寸只由 `--wk-accent-card-w` 驱动）：
 *   `<div class="wk-accent-card wk-accent-card--shelf|--row|--detail|--rail">`
 * 3D 书架 / 列表行 / 宫格 / 详情 Hero / 宽屏右栏全部调用这里，不再各自写 background:var(--wk-primary)。
 * @param {object} book 书目
 * @param {'shelf'|'row'|'detail'|'rail'|'tile'} variant 场景变体（tile 沿用 row 的排版，尺寸由外层决定）
 * @param {{className?:string, attrs?:string, title?:string, author?:string, width?:number|string}} [opts]
 */
export function renderNoCoverCard(book, variant = 'row', opts = {}) {
  const mod = variant === 'tile' ? 'row' : variant;
  const title = String(opts.title ?? book?.title ?? '');
  const author = String(opts.author ?? book?.author ?? '');
  const cls = ['wk-accent-card', `wk-accent-card--${mod}`, opts.className || ''].filter(Boolean).join(' ');
  const widthStyle =
    opts.width === undefined || opts.width === null || opts.width === ''
      ? ''
      : ` style="--wk-accent-card-w:${typeof opts.width === 'number' ? `${opts.width.toFixed(2)}px` : opts.width}"`;
  const attrs = [widthStyle.trim(), opts.attrs || ''].filter(Boolean).join(' ');
  return `<div class="${cls}" role="img" aria-label="${esc(title)}"${attrs ? ` ${attrs}` : ''}><strong class="wk-accent-card__title">${esc(
    title
  )}</strong>${author ? `<span class="wk-accent-card__author">${esc(author)}</span>` : ''}</div>`;
}

function renderNovelRow(book, idx, { selectable = false } = {}) {
  const selected = pagesState.selectedForMerge.has(book.id);
  const coverHtml = book.hasCover
    ? `<img class="novel-row__cover" src="${coverUrl(book, 240)}" alt="" loading="lazy">`
    : renderNoCoverCard(book, 'row', { className: 'novel-row__cover' });
  return `
    <article class="novel-row${selected ? ' is-selected' : ''}" data-book-id="${book.id}" data-idx="${idx}">
      ${coverHtml}
      <div class="novel-row__body">
        <span class="archive-code">${wkCode(book.id)}</span>
        <h3 class="novel-row__title">${esc(book.title)}</h3>
        <p class="novel-row__meta">${esc(book.author)} · ${formatBytes(book.size)}</p>
      </div>
      <div class="novel-row__right">
        ${
          selectable
            ? `<span class="grid-tile__check" style="position:static;">${selected ? '✓' : ''}</span>`
            : `<button class="novel-row__more" data-more-id="${book.id}" data-arch-icon="more" aria-label="书籍操作"><svg></svg></button>`
        }
        <span class="novel-row__pct">${progressText(book)}</span>
      </div>
    </article>`;
}

function renderGridTile(book, { selectable = false } = {}) {
  const selected = pagesState.selectedForMerge.has(book.id);
  const coverHtml = book.hasCover
    ? `<img class="grid-tile__img" src="${coverUrl(book, 480)}" alt="" loading="lazy">`
    : renderNoCoverCard(book, 'tile', { className: 'grid-tile__img' });
  return `
    <article class="grid-tile${selected ? ' is-selected' : ''}" data-book-id="${book.id}">
      <div class="grid-tile__cover">
        ${coverHtml}
        ${selectable ? `<span class="grid-tile__check">${selected ? '✓' : ''}</span>` : ''}
      </div>
      <div class="grid-tile__foot">
        <div class="grid-tile__foot-copy">
          <h4 class="grid-tile__title">${esc(book.title)}</h4>
          <p class="grid-tile__sub">${esc(book.author)} · ${progressText(book)}</p>
        </div>
        ${
          selectable
            ? ''
            : `<button class="grid-tile__more" data-more-id="${book.id}" data-arch-icon="more" aria-label="操作"><svg></svg></button>`
        }
      </div>
    </article>`;
}

/* ---------------- 套 → 卷：发现 / 书架 3D 书架共用“套卡”语义 ---------------- */

const SERIES_ROUTE_PREFIX = 'series/';

function seriesRouteFor(scope, key) {
  return `${SERIES_ROUTE_PREFIX}${scope}/${encodeURIComponent(String(key))}`;
}

function openSeriesView(scope, key) {
  if (key === null || key === undefined || key === '') return;
  haptics.play('selection');
  openSubroute(seriesRouteFor(scope, key));
}

/**
 * 把（已过滤的）分卷列表映射成 3D 书架套卡：第 1 卷封面 + 剥离卷号的系列名 + 卷数徽标。
 * 分组以全库 pagesState.books 为准，这样书架只收藏部分卷时仍知道整套总卷数 N；
 * 套卡顺序按“该套第一本在当前过滤结果里的位置”，让筛选 / 排序仍然作用于当前集合。
 */
function buildSeriesCards(books, { scope = 'discover', savedSet = null } = {}) {
  const orderIndex = new Map();
  books.forEach((book, i) => orderIndex.set(String(book.id), i));
  if (!orderIndex.size) return [];

  const groups = groupBooks(pagesState.books, getSeries()).groups;
  const cards = [];
  for (const group of groups) {
    const shown = group.books.filter((book) => orderIndex.has(String(book.id)));
    if (!shown.length) continue;
    const total = group.volumeCount;
    // 单本 = 1 卷的套：只有多卷套才走「套内页」；单本保持点卡直接进详情的旧交互。
    const isMulti = total > 1;
    const savedCount = savedSet ? shown.filter((book) => savedSet.has(String(book.id))).length : null;
    const badge =
      scope === 'shelf'
        ? savedCount < total
          ? `已收藏 ${savedCount}/${total}`
          : isMulti
            ? `共 ${total} 卷`
            : ''
        : isMulti
          ? `共 ${total} 卷`
          : '';
    const first = shown[0] || group.books[0];
    // FIX-P0-12 / P2-C：coverBookId 只是首选封面卷，必须该卷真的 hasCover 才渲染封面，避免 404。
    const coverBook = group.coverBookId
      ? pagesState.books.find((book) => String(book.id) === String(group.coverBookId))
      : null;
    cards.push({
      id: isMulti ? 'series:' + String(group.key) : first.id,
      isSeries: isMulti,
      seriesKey: group.key,
      seriesScope: scope,
      title: group.displayTitle || group.name,
      author: first?.author || '',
      hasCover: !!(coverBook && coverBook.hasCover),
      coverBookId: (coverBook && coverBook.id) || first?.id || null,
      volumeCount: total,
      savedCount,
      volBadge: badge,
      progress: first?.progress || null,
      __order: Math.min(...shown.map((book) => orderIndex.get(String(book.id)))),
    });
  }
  cards.sort((a, b) => a.__order - b.__order);
  return cards;
}

/** 套卡在焦点条 / 骨架图上的说明文案（分卷书保持原「作者 · 进度」） */
function collectionFocusMeta(book) {
  if (!book) return '';
  if (!book.isSeries) return `${book.author} · ${progressText(book)}`;
  const parts = [];
  if (book.savedCount !== null && book.savedCount !== undefined)
    parts.push(`已收藏 ${book.savedCount}/${book.volumeCount}`);
  else if (book.volumeCount > 1) parts.push(`共 ${book.volumeCount} 卷`);
  if (book.author) parts.push(book.author);
  return parts.join(' · ') || (book.volumeCount > 1 ? `共 ${book.volumeCount} 卷` : '独立书目');
}

/* ================= FIX-P2-02：四大 Tab 统一 Region 工具栏 / 筛选 / 宫格密度 / 全局标签屏蔽 =================
 * 对照 book_collection_region_toolbar.dart / book_shelf_preferences.dart / book_grid_density.dart：
 *  - 左：分类·榜单胶囊 + 数量；右：筛选 + 视图（+ 导入/更多）
 *  - shelf / collection 双区独立工具栏，target 决定打开哪个抽屉
 *  - 宫格四档：自动 / 小 92dp / 中 140dp / 大 196dp
 *  - shelfMin 真正生效：可用数 < minimumBooks 时隐藏 3D 并给出引导
 */

const REGION_RANK_LABELS = Object.freeze({
  latest: '最近更新',
  added: '最近入库',
  mostRead: '最多阅读',
  title: '书名排序',
});
const REGION_SORT_OPTIONS = Object.freeze([
  { id: 'recent', label: '最近阅读' },
  { id: 'added', label: '最近入库' },
  { id: 'title', label: '书名排序' },
  { id: 'original', label: '默认顺序' },
]);
const REGION_STATUS_OPTIONS = Object.freeze([
  { id: 'all', label: '全部状态' },
  { id: 'unread', label: '未读' },
  { id: 'reading', label: '阅读中' },
  { id: 'finished', label: '已读完' },
]);
const REGION_SOURCE_OPTIONS = Object.freeze([
  { id: 'all', label: '全部来源' },
  { id: 'local', label: '本地' },
  { id: 'cache', label: '已缓存' },
  { id: 'online', label: '在线' },
  { id: 'history', label: '历史' },
]);
const GRID_DENSITY_OPTIONS = Object.freeze([
  { id: 'auto', label: '自动', dp: 0, desc: '按容器宽度自适应列数' },
  { id: 'small', label: '小', dp: 92, desc: '92dp · 窄屏保底 3 列' },
  { id: 'medium', label: '中', dp: 140, desc: '140dp' },
  { id: 'large', label: '大', dp: 196, desc: '196dp' },
]);
const GRID_DENSITY_ALIAS = Object.freeze({ compact: 'small', comfortable: 'medium', spacious: 'large' });

export function normalizeGridDensity(value) {
  const id = String(value || 'auto');
  if (GRID_DENSITY_ALIAS[id]) return GRID_DENSITY_ALIAS[id];
  return ['auto', 'small', 'medium', 'large'].includes(id) ? id : 'auto';
}

/** 宫格密度 → CSS 类（新四档；旧 compact/comfortable/spacious 自动映射） */
export function gridDensityClassP2(value) {
  return `book-grid--${normalizeGridDensity(value)}`;
}

export function densityCoverWidth(value) {
  const id = normalizeGridDensity(value);
  return GRID_DENSITY_OPTIONS.find((item) => item.id === id)?.dp || 0;
}

export function regionRankLabel(rank) {
  return REGION_RANK_LABELS[String(rank || 'latest')] || REGION_RANK_LABELS.latest;
}

const BLOCKED_TAGS_KEY = 'wk.blockedTags';

/** OpenCC 繁简归一化（复用 i18n 词典；不可用时退回原文小写） */
export function normalizeTagKey(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const converted = window.wkI18n?.convertContent?.(raw, 'zh-CN', { direction: 't2s' });
    return String(converted ?? raw)
      .trim()
      .toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/** 全局屏蔽词：wk.blockedTags 为唯一真源，兼容旧 discover.blockedTags */
export function getBlockedTags() {
  let stored = [];
  try {
    const raw = JSON.parse(localStorage.getItem(BLOCKED_TAGS_KEY) || '[]');
    if (Array.isArray(raw)) stored = raw;
  } catch {
    stored = [];
  }
  let legacy = [];
  try {
    legacy = getCollectionPrefs().discover?.blockedTags || [];
  } catch {
    legacy = [];
  }
  return [...new Set([...stored, ...legacy].map((tag) => String(tag ?? '').trim()).filter(Boolean))];
}

export function saveBlockedTags(list) {
  const next = [...new Set((Array.isArray(list) ? list : []).map((tag) => String(tag ?? '').trim()).filter(Boolean))];
  try {
    localStorage.setItem(BLOCKED_TAGS_KEY, JSON.stringify(next));
  } catch {}
  try {
    saveCollectionPrefs({ discover: { blockedTags: next } });
  } catch {}
  return next;
}

function bookTagList(book) {
  const tags = [];
  if (Array.isArray(book?.tags)) {
    for (const tag of book.tags) if (tag) tags.push(String(tag));
  }
  if (book?.category) tags.push(String(book.category));
  return tags;
}

export function blockedTagKeySet() {
  return new Set(
    getBlockedTags()
      .map((tag) => normalizeTagKey(tag))
      .filter(Boolean)
  );
}

export function countBlockedHidden(books = [], keys = null) {
  const blocked = keys || blockedTagKeySet();
  if (!blocked.size) return 0;
  let hidden = 0;
  for (const book of books) {
    if (bookTagList(book).some((tag) => blocked.has(normalizeTagKey(tag)))) hidden += 1;
  }
  return hidden;
}

/** 统一筛选/排序：recent / original / source / _author: / _tag: + 全局屏蔽 */
export function filterRegionBooks(
  books = [],
  { category = 'all', status = 'all', sort = 'recent', source = 'all', rank = '' } = {}
) {
  const base = Array.isArray(books) ? books : [];
  const blocked = blockedTagKeySet();
  const bookCategories = getCollectionPrefs().bookCategories || {};
  let historyIds = new Set();
  try {
    historyIds = new Set((getHistory() || []).map((row) => String(row?.bookId || row?.id || '')));
  } catch {
    historyIds = new Set();
  }
  const cat = String(category || 'all');
  const list = base.filter((book) => {
    if (blocked.size && bookTagList(book).some((tag) => blocked.has(normalizeTagKey(tag)))) return false;
    if (cat.startsWith('_author:')) {
      if (String(book.author || '').trim() !== cat.slice('_author:'.length)) return false;
    } else if (cat.startsWith('_tag:')) {
      const want = normalizeTagKey(cat.slice('_tag:'.length));
      if (!bookTagList(book).some((tag) => normalizeTagKey(tag) === want)) return false;
    } else if (cat && cat !== 'all') {
      const assigned = bookCategories[book.id] || 'uncategorized';
      if (cat === 'uncategorized' ? assigned !== 'uncategorized' : assigned !== cat) return false;
    }
    const pct = book.progress?.percent || 0;
    if (status === 'unread' && pct > 0) return false;
    if (status === 'reading' && (pct <= 0 || pct >= 0.99)) return false;
    if (status === 'finished' && pct < 0.99) return false;
    if (source === 'local' && !(book.source === 'local' || book.isLocal)) return false;
    if (source === 'cache' && !book.__wkCached) return false;
    if (source === 'online' && book.__wkCached) return false;
    if (source === 'history' && !historyIds.has(String(book.id))) return false;
    return true;
  });
  const out = list.slice();
  const byTitle = (a, b) => compareBooksBySeriesTitle(a, b);
  if (rank && REGION_RANK_LABELS[rank]) {
    if (rank === 'title') out.sort(byTitle);
    else if (rank === 'mostRead') out.sort((a, b) => (b.progress?.percent || 0) - (a.progress?.percent || 0));
    else if (rank === 'added') out.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    else out.sort((a, b) => (b.progress?.updatedAt || b.addedAt || 0) - (a.progress?.updatedAt || a.addedAt || 0));
  } else if (sort === 'title') {
    out.sort(byTitle);
  } else if (sort === 'added') {
    out.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } else if (sort !== 'original') {
    out.sort((a, b) => (b.progress?.updatedAt || b.addedAt || 0) - (a.progress?.updatedAt || a.addedAt || 0));
  }
  return out;
}

/** 动态分类芯片：_author:作者 / _tag:标签 */
export function collectRegionDynamicChips(books = []) {
  const authors = new Map();
  const tags = new Map();
  for (const book of books) {
    const author = String(book.author || '').trim();
    if (author && author !== '佚名') authors.set(author, (authors.get(author) || 0) + 1);
    for (const tag of bookTagList(book)) {
      const key = String(tag || '').trim();
      if (key) tags.set(key, (tags.get(key) || 0) + 1);
    }
  }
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

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** 统一 Region 工具栏（发现 / 书架上下区 / 本地上下区共用） */
export function renderRegionToolbarHtml({
  region = 'list',
  title = '',
  categoryName = '全部书籍',
  count = 0,
  showLayoutBtn = false,
  activeFilters = 0,
  isGrid = false,
  target = 'collection',
  showImport = false,
  showMore = false,
  hiddenCount = 0,
  extraHtml = '',
} = {}) {
  return `
    <div class="wk-region-bar" data-region="${region}" data-target="${target}">
      <div class="wk-region-bar__head">
        <div class="wk-region-bar__sec">
          <div class="archive-section__top">
            <span class="archive-code">COLLECTION / REGION</span>
            <i class="archive-section__rule"></i>
            <b class="archive-section__dot"></b>
          </div>
          <h2 class="archive-section__title">${esc(title)}</h2>
        </div>
        ${showLayoutBtn ? `<button class="wk-glass-text-btn" data-act="layout">整体布局</button>` : ''}
      </div>
      <div class="wk-region-bar__tools">
        <button class="wk-glass-pill" data-act="category" data-region="${region}" data-target="${target}">
          <span data-arch-icon="folder" style="display:grid;place-items:center;"><svg></svg></span>
          <span>${esc(categoryName)}</span>
          <span data-arch-icon="down" style="display:grid;place-items:center;opacity:.5;"><svg></svg></span>
        </button>
        <span class="wk-region-bar__count">${count === null ? '读取中…' : `${count} 本`}</span>
        <span class="wk-region-bar__spacer"></span>
        <span class="wk-badge-dot-wrap">
          <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-act="filter" data-region="${region}" data-target="${target}" data-arch-icon="sliders" aria-label="筛选与排序">
            <svg></svg>
          </button>
          ${activeFilters > 0 ? '<i class="wk-badge-dot"></i>' : ''}
        </span>
        <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-act="view" data-region="${region}" data-target="${target}" data-arch-icon="${isGrid ? 'contents' : 'layout'}" aria-label="视图与布局">
          <svg></svg>
        </button>
        ${showImport ? `<button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-act="import" data-admin-only data-arch-icon="importFile" aria-label="导入书籍"><svg></svg></button>` : ''}
        ${showMore ? `<button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-act="more" data-arch-icon="more" aria-label="更多操作"><svg></svg></button>` : ''}
        ${extraHtml}
      </div>
      ${
        hiddenCount > 0
          ? `<button class="wk-blocked-chip" data-act="blocked">当前结果已被标签屏蔽 · 已隐藏 ${hiddenCount} 条</button>`
          : ''
      }
    </div>
  `;
}

/**
 * 轻量独立筛选胶囊：只在「书架跟随列表」被关闭时出现。
 * 此时 3D 书架用顶部 .wk-region-bar 的独立筛选，列表需要自己的一套轻控件，
 * 但不再重复整套带标题/档案码的工具栏（整页仍只有 1 个 .wk-region-bar）。
 */
function renderRegionFilterCapsuleHtml({ region, categoryName, count, activeFilters = 0, isGrid = false }) {
  return `
    <div class="wk-region-compact" data-region="${region}">
      <button class="wk-glass-pill" data-act="category" data-region="${region}">
        <span data-arch-icon="folder" style="display:grid;place-items:center;"><svg></svg></span>
        <span>${esc(categoryName)}</span>
      </button>
      <span class="wk-region-bar__count">${count === null ? '读取中…' : `${count} 本`}</span>
      <span class="wk-region-bar__spacer"></span>
      <span class="wk-badge-dot-wrap">
        <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-act="filter" data-region="${region}" data-arch-icon="filter" aria-label="筛选与排序">
          <svg></svg>
        </button>
        ${activeFilters > 0 ? '<i class="wk-badge-dot"></i>' : ''}
      </span>
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-act="view" data-region="${region}" data-arch-icon="${isGrid ? 'list' : 'grid'}" aria-label="切换视图">
        <svg></svg>
      </button>
    </div>
  `;
}

/** 统一 Region 工具栏事件绑定（shelf / collection 双区各自独立） */
export function bindRegionToolbarActions(root, { scope = 'shelf', books = [], onRerender, onImport, onMore } = {}) {
  if (!root) return;
  root.querySelectorAll('.wk-region-bar').forEach((bar) => {
    const region = bar.dataset.region || 'list';
    const target = bar.dataset.target || 'collection';
    bar.querySelector('[data-act="category"]')?.addEventListener('click', () => {
      haptics.play('selection');
      openRegionFilterSheetP2({
        scope,
        region,
        pane: scope === 'discover' ? 'filter' : 'category',
        books,
        onChange: onRerender,
      });
    });
    bar.querySelector('[data-act="filter"]')?.addEventListener('click', () => {
      haptics.play('selection');
      openRegionFilterSheetP2({ scope, region, pane: 'filter', books, onChange: onRerender });
    });
    bar.querySelector('[data-act="view"]')?.addEventListener('click', () => {
      haptics.play('selection');
      openCollectionViewSheetP2({ scope, target, onChange: onRerender });
    });
    bar.querySelector('[data-act="layout"]')?.addEventListener('click', () => {
      haptics.play('selection');
      openCollectionViewSheetP2({ scope, target: 'collection', onChange: onRerender });
    });
    bar.querySelector('[data-act="import"]')?.addEventListener('click', () => onImport?.());
    bar.querySelector('[data-act="more"]')?.addEventListener('click', () => onMore?.(bar));
    bar.querySelector('[data-act="blocked"]')?.addEventListener('click', () => {
      haptics.play('selection');
      openRegionFilterSheetP2({ scope, region, pane: 'blocked', books, onChange: onRerender });
    });
  });
}

const VIEW_MODE_OPTIONS = Object.freeze([
  { id: 'shelfList', label: '立体书架 + 列表' },
  { id: 'shelfGrid', label: '立体书架 + 宫格' },
  { id: 'list', label: '纯列表' },
  { id: 'grid', label: '纯宫格' },
  { id: 'shelf', label: '纯立体书架' },
]);

function sheetSwitchRow({ id, title, desc, checked }) {
  return `<div class="wk-sheet-toggle-row">
    <div class="wk-sheet-toggle-row__copy"><strong>${esc(title)}</strong><span>${esc(desc || '')}</span></div>
    <button type="button" class="wk-switch" id="${id}" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${esc(title)}">
      <span class="wk-switch__thumb"></span>
    </button>
  </div>`;
}

/**
 * 视图与布局抽屉（FIX-P2-02）：
 *  - target: 'shelf' 只开 3D 书架参数，底部「调整整体布局」直达 collection 抽屉；
 *  - target: 'collection' 开视图模式 + 宫格密度（自动 / 92 / 140 / 196dp）。
 */
export function openCollectionViewSheetP2({ scope = 'shelf', target = 'collection', onChange } = {}) {
  const shelfOnly = target === 'shelf';
  const currentMode = () => getCollectionPrefs()[scope]?.mode || 'shelfList';
  const closeAndChange = () => onChange?.();
  showJellySheet({
    code: shelfOnly ? 'COLLECTION / SHELF' : 'COLLECTION / VIEW',
    title: shelfOnly ? '立体书架' : '视图与布局',
    heightFactor: shelfOnly ? 0.62 : 0.74,
    renderBody(body, close) {
      const render = () => {
        const pref = getCollectionPrefs()[scope] || {};
        const mode = pref.mode || 'shelfList';
        const density = normalizeGridDensity(pref.gridDensity);
        const shelfMin = clampInt(pref.shelfMin, 1, 100, 1);
        const shelfMax = clampInt(pref.shelfMax, 1, 100, 10);
        body.innerHTML = shelfOnly
          ? `
          <p class="wk-sheet-hint">可用书籍少于「最少显示本数」时会隐藏 3D 书架，并提示当前范围内的书籍数量。</p>
          <div class="wk-sheet-field">
            <div class="wk-sheet-field__head"><span>最少显示本数</span><b id="shelfMinOut">${shelfMin} 本</b></div>
            <input type="range" class="wk-range" id="shelfMinRange" min="1" max="100" step="1" value="${shelfMin}" aria-label="最少显示本数">
          </div>
          <div class="wk-sheet-field">
            <div class="wk-sheet-field__head"><span>最多显示本数</span><b id="shelfMaxOut">${shelfMax} 本</b></div>
            <input type="range" class="wk-range" id="shelfMaxRange" min="1" max="100" step="1" value="${shelfMax}" aria-label="最多显示本数">
          </div>
          ${sheetSwitchRow({ id: 'shelfFollowSwitch', title: '书架跟随下方筛选', desc: '关闭后上区书架与下区列表各自筛选', checked: !!pref.shelfFollow })}
          ${sheetSwitchRow({ id: 'repeatFillSwitch', title: '重复填满书槽', desc: '书籍较少时循环补齐立体书架', checked: !!pref.repeatFill })}
          <button type="button" class="wk-sheet-action-btn" id="fullLayoutBtn">
            <strong>调整整体布局</strong><span>视图模式、宫格封面大小与三区共用布局</span>
          </button>`
          : `
          <p class="wk-sheet-subhead">视图模式</p>
          <div class="wk-choice-group" id="viewModeGroup">
            ${VIEW_MODE_OPTIONS.map(
              (item) =>
                `<button type="button" class="wk-choice-chip${mode === item.id ? ' is-on' : ''}" data-mode="${item.id}" aria-pressed="${mode === item.id ? 'true' : 'false'}">${item.label}</button>`
            ).join('')}
          </div>
          <div class="wk-sheet-divider"></div>
          <p class="wk-sheet-subhead">宫格封面大小</p>
          <div class="wk-choice-group" id="densityGroup">
            ${GRID_DENSITY_OPTIONS.map((item) => {
              const on = density === item.id;
              return `<button type="button" class="wk-choice-chip wk-choice-chip--density${on ? ' is-on' : ''}" data-density="${item.id}" aria-pressed="${on ? 'true' : 'false'}">
                <b>${item.label}</b><span>${item.desc}</span>
              </button>`;
            }).join('')}
          </div>
          <div class="wk-density-demo ${gridDensityClassP2(density)}" id="densityDemo" aria-hidden="true">
            ${Array.from({ length: 6 }, () => '<i></i>').join('')}
          </div>
          <p class="wk-sheet-hint" style="margin-top:8px;">封面按目标宽度自适应列数：390px 屏「小」保底 3 列，1280px 屏自动增列。</p>`;
        hydrateArchiveIcons(body);
        if (shelfOnly) {
          const minRange = body.querySelector('#shelfMinRange');
          const maxRange = body.querySelector('#shelfMaxRange');
          minRange?.addEventListener('input', () => {
            const val = clampInt(minRange.value, 1, 100, 1);
            body.querySelector('#shelfMinOut').textContent = `${val} 本`;
            const cur = getCollectionPrefs()[scope] || {};
            saveCollectionPrefs({ [scope]: { shelfMin: val, shelfMax: Math.max(val, Number(cur.shelfMax) || 10) } });
            onChange?.();
          });
          maxRange?.addEventListener('input', () => {
            const val = clampInt(maxRange.value, 1, 100, 10);
            body.querySelector('#shelfMaxOut').textContent = `${val} 本`;
            const cur = getCollectionPrefs()[scope] || {};
            saveCollectionPrefs({ [scope]: { shelfMax: val, shelfMin: Math.min(val, Number(cur.shelfMin) || 1) } });
            onChange?.();
          });
          body.querySelector('#shelfFollowSwitch')?.addEventListener('click', (e) => {
            const next = !getCollectionPrefs()[scope]?.shelfFollow;
            e.currentTarget.setAttribute('aria-checked', next ? 'true' : 'false');
            haptics.play('selection');
            saveCollectionPrefs({ [scope]: { shelfFollow: next } });
            render();
            onChange?.();
          });
          body.querySelector('#repeatFillSwitch')?.addEventListener('click', (e) => {
            const next = !getCollectionPrefs()[scope]?.repeatFill;
            e.currentTarget.setAttribute('aria-checked', next ? 'true' : 'false');
            haptics.play('selection');
            saveCollectionPrefs({ [scope]: { repeatFill: next } });
            onChange?.();
          });
          body.querySelector('#fullLayoutBtn')?.addEventListener('click', () => {
            haptics.play('selection');
            openCollectionViewSheetP2({ scope, target: 'collection', onChange });
          });
        } else {
          body.querySelectorAll('[data-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
              haptics.play('selection');
              saveCollectionPrefs({ [scope]: { mode: btn.dataset.mode } });
              render();
              closeAndChange();
              // N04：视图模式是单选，选完直接收起抽屉，让「纯宫格 / 纯列表」的变化当场可见
              // （窄屏上抽屉几乎盖住整页，不收起会看起来“点了没反应”）。
              close?.();
            });
          });
          body.querySelectorAll('[data-density]').forEach((btn) => {
            btn.addEventListener('click', () => {
              haptics.play('selection');
              saveCollectionPrefs({ [scope]: { gridDensity: normalizeGridDensity(btn.dataset.density) } });
              render();
              closeAndChange();
            });
          });
        }
      };
      render();
    },
  });
}

function chipsHtml(items, activeValue, { attr = 'data-value', closeLabel = '' } = {}) {
  return items
    .map((item) => {
      const value = typeof item === 'string' ? item : (item.value ?? item.id);
      const label = typeof item === 'string' ? item : item.label;
      const count = typeof item === 'string' ? null : item.count;
      const on = String(activeValue) === String(value);
      return `<button type="button" class="wk-choice-chip${on ? ' is-on' : ''}" ${attr}="${esc(value)}" aria-pressed="${on ? 'true' : 'false'}">
        ${closeLabel ? `${closeLabel} ` : ''}${esc(label)}${count == null ? '' : ` <span class="archive-code">${count}</span>`}
      </button>`;
    })
    .join('');
}

function regionCategoryItems(books, scope) {
  const categories = getCollectionPrefs().categories || [];
  const base = [
    { value: 'all', label: '全部书籍' },
    { value: 'uncategorized', label: '未分类' },
  ];
  for (const cat of categories) base.push({ value: cat.id, label: cat.name });
  const dynamic = collectRegionDynamicChips(books);
  return { base, dynamic };
}

/**
 * 筛选 / 分类 / 屏蔽词抽屉（FIX-P2-02：状态、排序 recent/original、来源 5 项、
 * _author:/_tag: 动态芯片、全局标签屏蔽批量输入 + OpenCC 归一化）。
 */
/* N06：抽屉顶栏「重置」按钮的委托处理（见 openRegionFilterSheetP2） */
const regionFilterResetCtx = { scope: null, onChange: null, render: null };
document.addEventListener(
  'click',
  (e) => {
    if (!e.target?.closest?.('#regionFilterReset')) return;
    const { scope, onChange, render } = regionFilterResetCtx;
    if (!scope) return;
    saveCollectionPrefs({
      [scope]: {
        category: 'all',
        status: 'all',
        sort: scope === 'local' ? 'added' : 'recent',
        source: 'all',
        ...(scope === 'discover' ? { rank: 'latest' } : {}),
        // 书架页实际消费的是这组扁平字段（shelfStatus/shelfCategory/shelfSort），
        // 只写 status 会出现「点了重置但列表没变」。N06。
        ...(scope === 'shelf' ? { shelfStatus: 'all', shelfCategory: 'all', shelfSort: 'recent' } : {}),
      },
    });
    onChange?.();
    render?.();
  },
  true
);
export function openRegionFilterSheetP2({
  scope = 'shelf',
  region = 'list',
  pane = 'filter',
  books = [],
  onChange,
} = {}) {
  let activePane = pane === 'category' ? 'category' : pane === 'blocked' ? 'blocked' : 'filter';
  const titleMap = { filter: '筛选与排序', category: '分类与标签', blocked: '屏蔽标签' };
  showJellySheet({
    code: 'COLLECTION / FILTERS',
    title: titleMap[activePane] || '筛选与排序',
    heightFactor: 0.82,
    headerExtraHtml: '<button class="wk-glass-text-btn" id="regionFilterReset">重置</button>',
    renderBody(body, close, root) {
      const render = () => {
        const pref = getCollectionPrefs()[scope] || {};
        const cat = String(pref.category || 'all');
        const status = String(pref.status || 'all');
        const sort = String(pref.sort || (scope === 'local' ? 'added' : 'recent'));
        const source = String(pref.source || 'all');
        const rank = String(pref.rank || 'latest');
        const blocked = getBlockedTags();
        const hidden = countBlockedHidden(books);
        const { base: categories, dynamic } = regionCategoryItems(books, scope);
        const categoryName = cat.startsWith('_author:')
          ? cat.slice('_author:'.length)
          : cat.startsWith('_tag:')
            ? cat.slice('_tag:'.length)
            : getCategoryLabel(cat === 'all' ? 'all' : cat);
        const panes = `
          <div class="wk-seg wk-seg--compact" id="regionFilterSeg" style="width:100%;margin-bottom:14px;">
            <button class="wk-seg__btn${activePane === 'filter' ? ' is-active' : ''}" data-pane="filter" style="flex:1;">筛选</button>
            <button class="wk-seg__btn${activePane === 'category' ? ' is-active' : ''}" data-pane="category" style="flex:1;">分类 (${categories.length - 2 + dynamic.authors.length + dynamic.tags.length})</button>
            <button class="wk-seg__btn${activePane === 'blocked' ? ' is-active' : ''}" data-pane="blocked" style="flex:1;">屏蔽 (${blocked.length})</button>
          </div>`;
        let paneHtml = '';
        if (activePane === 'filter') {
          paneHtml = `
            <p class="wk-sheet-subhead">阅读状态</p>
            <div class="wk-choice-group">${chipsHtml(REGION_STATUS_OPTIONS, status, { attr: 'data-status' })}</div>
            <div class="wk-sheet-divider"></div>
            <p class="wk-sheet-subhead">${scope === 'discover' ? '榜单顺序' : '排序'}</p>
            <div class="wk-choice-group">${
              scope === 'discover'
                ? chipsHtml(
                    Object.entries(REGION_RANK_LABELS).map(([value, label]) => ({ value, label })),
                    rank,
                    { attr: 'data-order' }
                  )
                : chipsHtml(REGION_SORT_OPTIONS, sort, { attr: 'data-order' })
            }</div>
            <div class="wk-sheet-divider"></div>
            <p class="wk-sheet-subhead">来源</p>
            <div class="wk-choice-group">${chipsHtml(REGION_SOURCE_OPTIONS, source, { attr: 'data-source' })}</div>
            <div class="wk-sheet-divider"></div>
            <div class="wk-sheet-field__head"><span class="wk-sheet-subhead" style="margin:0;">当前分类 · ${esc(categoryName)}</span>
              <button type="button" class="wk-glass-text-btn" id="jumpCategoryPane">选择分类</button></div>
            <p class="wk-sheet-hint" style="margin-top:8px;">支持按作者 / 标签动态筛选；屏蔽词全站生效（发现、搜索、作者与标签书单）。</p>
            ${
              hidden > 0
                ? `<button type="button" class="wk-blocked-chip" id="hiddenBlockedBtn">当前结果已被标签屏蔽 · 已隐藏 ${hidden} 条，点击管理</button>`
                : ''
            }`;
        } else if (activePane === 'category') {
          paneHtml = `
            <p class="wk-sheet-subhead">书架分类</p>
            <div class="wk-choice-group">${chipsHtml(categories, cat, { attr: 'data-cat' })}</div>
            <div class="wk-sheet-divider"></div>
            <p class="wk-sheet-subhead">按作者（动态）</p>
            <div class="wk-choice-group">${
              dynamic.authors.length
                ? chipsHtml(dynamic.authors, cat, { attr: 'data-cat' })
                : '<p class="wk-sheet-hint">暂无作者</p>'
            }</div>
            <div class="wk-sheet-divider"></div>
            <p class="wk-sheet-subhead">按标签（动态）</p>
            <div class="wk-choice-group">${
              dynamic.tags.length
                ? chipsHtml(dynamic.tags, cat, { attr: 'data-cat' })
                : '<p class="wk-sheet-hint">暂无标签</p>'
            }</div>
            <div class="wk-sheet-divider"></div>
            <button type="button" class="wk-sheet-action-btn" id="manageCategoryBtn">
              <strong>管理分类</strong><span>新建、重命名或删除自定义书架分类</span>
            </button>`;
        } else {
          paneHtml = `
            <p class="wk-sheet-hint">批量输入屏蔽词（空格或逗号分隔），繁简自动归一化匹配；命中屏蔽标签的书会在发现、搜索、作者与标签书单中隐藏。</p>
            <div class="wk-sheet-inline-input">
              <input type="text" id="blockedTagsInput" class="wk-sheet-search" placeholder="例如：轻小说, 科幻, 校园" autocomplete="off">
              <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" id="addBlockedTagsBtn">添加</button>
            </div>
            <div class="wk-choice-group" style="margin-top:12px;" id="blockedTagsList">
              ${
                blocked.length
                  ? blocked
                      .map(
                        (tag) =>
                          `<button type="button" class="wk-choice-chip is-on" data-unblock="${esc(tag)}">✕ ${esc(tag)}</button>`
                      )
                      .join('')
                  : '<p class="wk-sheet-hint">还没有屏蔽标签</p>'
              }
            </div>
            ${
              blocked.length
                ? '<button type="button" class="wk-sheet-action-btn" id="clearBlockedTagsBtn"><strong>解除全部屏蔽</strong><span>恢复显示被屏蔽的书籍</span></button>'
                : ''
            }
            <p class="wk-sheet-hint" style="margin-top:10px;">当前已隐藏 <b>${hidden}</b> 条结果。</p>`;
        }
        body.innerHTML = `<div class="wk-region-filter-sheet">${panes}${paneHtml}</div>`;
        hydrateArchiveIcons(body);

        body.querySelectorAll('[data-pane]').forEach((btn) => {
          btn.addEventListener('click', () => {
            activePane = btn.dataset.pane;
            render();
          });
        });
        const saveAndRender = (patch) => {
          saveCollectionPrefs({ [scope]: patch });
          onChange?.();
          render();
        };
        body.querySelectorAll('[data-status]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            saveAndRender({ status: btn.dataset.status });
          });
        });
        body.querySelectorAll('[data-source]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            saveAndRender({ source: btn.dataset.source });
          });
        });
        body.querySelectorAll('[data-order]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            saveAndRender({ [scope === 'discover' ? 'rank' : 'sort']: btn.dataset.order });
          });
        });
        body.querySelectorAll('[data-cat]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            saveAndRender({ category: btn.dataset.cat });
          });
        });
        body.querySelector('#jumpCategoryPane')?.addEventListener('click', () => {
          activePane = 'category';
          render();
        });
        body.querySelector('#hiddenBlockedBtn')?.addEventListener('click', () => {
          activePane = 'blocked';
          render();
        });
        body.querySelector('#manageCategoryBtn')?.addEventListener('click', () => {
          openCategorySheet({ scope, region, books, onChange });
        });
        body.querySelectorAll('[data-unblock]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            saveBlockedTags(getBlockedTags().filter((tag) => tag !== btn.dataset.unblock));
            onChange?.();
            render();
          });
        });
        const addBlocked = () => {
          const input = body.querySelector('#blockedTagsInput');
          const raw = String(input?.value || '').trim();
          if (!raw) return;
          const parts = raw
            .split(/[,，、\s]+/)
            .map((tag) => tag.trim())
            .filter(Boolean);
          if (!parts.length) return;
          saveBlockedTags([...getBlockedTags(), ...parts]);
          haptics.play('selection');
          onChange?.();
          render();
        };
        body.querySelector('#addBlockedTagsBtn')?.addEventListener('click', addBlocked);
        body.querySelector('#blockedTagsInput')?.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            addBlocked();
          }
        });
        body.querySelector('#clearBlockedTagsBtn')?.addEventListener('click', () => {
          saveBlockedTags([]);
          onChange?.();
          render();
        });
      };
      render();
      // N06：「重置」按钮挂在抽屉顶栏（headerExtraHtml），不在 body 里。
      // 原来 body.querySelector('#regionFilterReset') 恒为 null，点了没反应。
      // 这里把本次抽屉的 scope/onChange/render 记到模块级上下文，由文件末尾的
      // 委托监听统一处理（避开抽屉挂载时机与重复绑定的坑）。
      regionFilterResetCtx.scope = scope;
      regionFilterResetCtx.onChange = onChange;
      regionFilterResetCtx.render = render;
    },
  });
}

function mountCollectionTab({ host, scope, baseBooks, seriesList = [], onRerender }) {
  if (!host) return;
  // 渲染代号：关闭动画/旧 rAF 里的过期回调不得再写新 DOM（幂等状态机）
  const renderToken = ++pagesState.collectionRenderSeq[scope];
  const pref = getCollectionPrefs()[scope];
  const mode = pref.mode || 'shelfList';
  const showShelfRegion = ['shelfList', 'shelfGrid', 'shelf'].includes(mode);
  const isGrid = ['grid', 'shelfGrid'].includes(mode);

  const listBooks = filterRegionBooks(baseBooks, {
    category: pref.category,
    status: pref.status,
    sort: pref.sort,
    source: pref.source,
  });
  // FIX-P2-02：shelfMin/Max 范围 1–100（默认 1/10），并在渲染前真正判断 shelfMin。
  const shelfMin = clampInt(pref.shelfMin, 1, 100, 1);
  const shelfCap = clampInt(pref.shelfMax, 1, 100, 10);
  const shelfCategory = pref.shelfFollow ? pref.category : pref.shelfCategory;
  const shelfStatus = pref.shelfFollow ? pref.status : pref.shelfStatus;
  const shelfSort = pref.shelfFollow ? pref.sort : pref.shelfSort;
  const shelfSource = pref.shelfFollow ? pref.source : pref.shelfSource;
  const shelfFiltered = filterRegionBooks(baseBooks, {
    category: shelfCategory,
    status: shelfStatus,
    sort: shelfSort,
    source: shelfSource,
  });
  const shelfDisplayBooks = shelfFiltered.slice(0, shelfCap);
  const shelfAvailable = shelfFiltered.length;
  const shelfMeetsMin = shelfAvailable >= shelfMin;
  const hasStage = showShelfRegion && shelfMeetsMin && shelfDisplayBooks.length > 0 && !!window.wkMountShelfStage;
  // 书架 3D 与发现页一致按“套”分组：只显示已收藏的卷；部分收藏在套卡上标「已收藏 k/N」。
  // 列表 / 宫格区域仍用 baseBooks 的分卷平铺，不参与分组。
  const shelfStageCards =
    scope === 'shelf' && hasStage
      ? buildSeriesCards(shelfFiltered.slice(0, shelfCap), {
          scope: 'shelf',
          savedSet: new Set(shelfFiltered.map((book) => String(book.id))),
        })
      : null;
  const shelfStageBooks = hasStage ? (shelfStageCards || shelfDisplayBooks).slice(0, shelfCap) : [];
  // 视图切换会整段重建集合区域，聚焦槽位要在重建后恢复，否则回到书架会跳回第 1 本
  const restoredFocus = Math.max(
    0,
    Math.min(shelfStageBooks.length - 1, Math.round(Number(pagesState.collectionFocus[scope]) || 0))
  );
  const focusBook = shelfStageBooks[restoredFocus] || shelfStageBooks[0];

  const activeFilterCount = (value, baseline) => (String(value || 'all') !== baseline ? 1 : 0);
  const listActiveFilters =
    activeFilterCount(pref.category, 'all') +
    activeFilterCount(pref.status, 'all') +
    activeFilterCount(pref.source, 'all') +
    activeFilterCount(pref.sort, scope === 'local' ? 'added' : 'recent') +
    (countBlockedHidden(baseBooks) > 0 ? 1 : 0);
  const shelfActiveFilters =
    (!pref.shelfFollow ? 1 : 0) +
    activeFilterCount(shelfCategory, 'all') +
    activeFilterCount(shelfStatus, 'all') +
    activeFilterCount(shelfSource, 'all') +
    activeFilterCount(shelfSort, scope === 'local' ? 'added' : 'recent') +
    (countBlockedHidden(baseBooks) > 0 ? 1 : 0);

  const listTitle = scope === 'local' ? '本地书籍' : '图书列表';
  const shelfHiddenCount = countBlockedHidden(baseBooks);

  const categoryLabelFor = (value) => {
    const id = String(value || 'all');
    if (id.startsWith('_author:')) return `作者 · ${id.slice('_author:'.length)}`;
    if (id.startsWith('_tag:')) return `标签 · ${id.slice('_tag:'.length)}`;
    return getCategoryLabel(id);
  };

  const shelfHintLine = scope === 'local' && baseBooks.length === 0 ? '还没有本地书籍，点击右上角导入按钮添加。' : '';
  const shelfEmptyLine = !shelfMeetsMin
    ? `当前范围共 ${shelfAvailable} 本，达到 ${shelfMin} 本时显示立体书架`
    : '立体书架暂无符合条件的书籍';

  const shelfSectionHtml = showShelfRegion
    ? `
      <div class="page-pad">
        ${renderRegionToolbarHtml({
          region: 'shelf',
          title: '立体书架',
          categoryName: categoryLabelFor(shelfCategory),
          count: shelfAvailable,
          target: 'shelf',
          activeFilters: shelfActiveFilters,
          isGrid,
          hiddenCount: shelfHiddenCount,
        })}
      </div>
      ${
        hasStage
          ? `<div class="shelf-stage${scope === 'shelf' ? ' shelf-stage--series' : ''}" id="${scope}ShelfStage"></div>
      <div class="page-pad" style="padding-top:0;">
        <div class="shelf-focus-bar" id="${scope}FocusBar">
          <div class="shelf-focus-bar__copy">
            <strong id="${scope}FocusTitle">${esc(focusBook?.title || '')}</strong>
            <span id="${scope}FocusMeta">${esc(collectionFocusMeta(focusBook))}</span>
          </div>
          <div class="shelf-focus-bar__pager">
            <button class="page-btn" id="${scope}PrevBtn" data-arch-icon="chev-l" aria-label="上一本"><svg></svg></button>
            <span class="archive-code" id="${scope}PagerText">${String(restoredFocus + 1).padStart(2, '0')} / ${String(shelfStageBooks.length).padStart(2, '0')}</span>
            <button class="page-btn" id="${scope}NextBtn" data-arch-icon="chev-r" aria-label="下一本"><svg></svg></button>
          </div>
        </div>
      </div>`
          : (scope === 'shelf' && baseBooks.length === 0)
            ? ''
            : `<div class="page-pad"><div class="wk-region-empty-note">
               ${shelfHintLine ? `<p>${esc(shelfHintLine)}</p>` : ''}
               <p>${esc(shelfEmptyLine)}</p>
             </div></div>`
      }`
    : '';

  const mergeBannerHtml =
    scope === 'local' && pagesState.mergeMode
      ? `
      <div class="merge-bar">
        <span class="archive-code">已选择 ${pagesState.selectedForMerge.size} 本</span>
        <div style="display:flex;gap:8px;">
          <button class="wk-glass-text-btn" id="cancelMergeBtn">退出</button>
          <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="confirmMergeBtn">合并为系列</button>
        </div>
      </div>`
      : '';

  const seriesHtml =
    scope === 'local' && seriesList.length
      ? `
      <section class="local-series-wrap" style="margin-top:8px;margin-bottom:14px;">
        <div class="archive-section__top">
          <span class="archive-code">MERGED / SERIES</span>
          <i class="archive-section__rule"></i>
          <b class="archive-section__dot"></b>
        </div>
        ${seriesList
          .map((sr) => {
            const items = sr.bookIds.map((id) => pagesState.books.find((b) => b.id === id)).filter(Boolean);
            return `
              <div class="series-card archive-registration">
                <div class="series-card__head">
                  <div>
                    <span class="archive-code">SERIES · ${items.length} VOLUMES</span>
                    <h4>${esc(sr.name)}</h4>
                  </div>
                  <button class="wk-glass-text-btn" data-unmerge="${sr.id}">拆散</button>
                </div>
                <div class="novel-list">
                  ${items.map((b, i) => renderNovelRow(b, i)).join('')}
                </div>
              </div>`;
          })
          .join('')}
      </section>`
      : '';

  const emptyHtml =
    scope === 'shelf'
      ? `<div class="panel-empty wk-panel-empty-plain">
           <span class="wk-empty-shelf-icon" data-arch-icon="shelf"><svg></svg></span>
           <h3>书架还空着</h3>
           <p>在发现页收藏喜欢的书</p>
         </div>`
      : `<p class="wk-local-empty-line">下方暂无符合条件的书籍，换个分类或关键词试试。</p>`;

  const listContentHtml = !listBooks.length
    ? emptyHtml
    : isGrid
      ? `<div class="book-grid ${gridDensityClassP2(pref.gridDensity)}">${listBooks
          .map((b) => renderGridTile(b, { selectable: scope === 'local' && pagesState.mergeMode }))
          .join('')}</div>`
      : `<div class="novel-list">${listBooks
          .map((b, i) => renderNovelRow(b, i, { selectable: scope === 'local' && pagesState.mergeMode }))
          .join('')}</div>`;

  // N17：书架被清空后上区「立体书架」与下区「图书列表」会各画一套工具栏，空态出现两套重复栏。
  // 空书架只保留第一套（立体书架）工具栏 + 空状态卡，下区不再单独起标题栏。
  // 注意判据是「当前筛选后列表为空」（listBooks），不是整个书库 baseBooks——书架为空时后者仍有书。
  const shelfIsEmpty = scope === 'shelf' && listBooks.length === 0;
  const listRegionHtml = shelfIsEmpty
    ? emptyHtml
    : `${
        scope === 'shelf' && baseBooks.length > 0
          ? `<div class="archive-section__top" style="margin-top:18px;">
               <span class="archive-code">02 / ARCHIVE INDEX</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b>
             </div>
             <h2 class="archive-section__title">更多书籍</h2>`
          : renderRegionToolbarHtml({
              region: 'list',
              title: listTitle,
              categoryName: categoryLabelFor(pref.category),
              count: listBooks.length,
              target: 'collection',
              activeFilters: listActiveFilters,
              isGrid,
              hiddenCount: shelfHiddenCount,
            })
      }
      ${listContentHtml}`;

  host.innerHTML = `
    ${shelfSectionHtml}
    <div class="page-pad" style="${showShelfRegion && hasStage ? 'padding-top:2px;' : 'padding-top:8px;'}">
      ${mergeBannerHtml}
      ${seriesHtml}
      ${listRegionHtml}
    </div>
  `;

  hydrateArchiveIcons(host);

  if (hasStage) {
    const stageEl = host.querySelector(`#${scope}ShelfStage`);
    const titleEl = host.querySelector(`#${scope}FocusTitle`);
    const metaEl = host.querySelector(`#${scope}FocusMeta`);
    const pagerEl = host.querySelector(`#${scope}PagerText`);
    const dragCtrl = window.wkMountShelfStage(stageEl, shelfStageBooks, {
      // 2 本起按偏好循环填满书槽（原版行为）；仅在 1 本时不需要重复。
      repeatFill: !!pref.repeatFill && shelfStageBooks.length >= 6,
      initialFocus: restoredFocus,
      onOpenDetail: (id, coverEl, card) => {
        // 套卡 → 该套的 3D 书架子页；分卷 → 详情
        if (card?.isSeries) openSeriesView(scope, card.seriesKey);
        else openBookByUsage(id, scope, coverEl);
      },
      onFocusChange: (book, idx, total) => {
        // 重建后旧 stage 的动画/回调可能还在跑：只允许当前渲染代写入焦点与 pager
        if (pagesState.collectionRenderSeq[scope] !== renderToken) return;
        pagesState.collectionFocus[scope] = idx;
        if (titleEl) titleEl.textContent = book.title;
        if (metaEl) metaEl.textContent = collectionFocusMeta(book);
        if (pagerEl) pagerEl.textContent = `${String(idx + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
      },
    });
    // 恢复重建前的聚焦书槽位（0 延迟，不做延迟渲染）；pager/标题与 focus 同步
    if (restoredFocus > 0) dragCtrl?.animateTo?.(restoredFocus, 0);
    host.querySelector(`#${scope}PrevBtn`)?.addEventListener('click', () => {
      haptics.play('shelfStep');
      dragCtrl?.stepFocus?.(-1, 420);
    });
    host.querySelector(`#${scope}NextBtn`)?.addEventListener('click', () => {
      haptics.play('shelfStep');
      dragCtrl?.stepFocus?.(1, 420);
    });
  }

  // 上区 target:shelf / 下区 target:collection 各自只开自己的抽屉，不再共用同一个全量弹层。
  bindRegionToolbarActions(host, { scope, books: baseBooks, onRerender });

  host.querySelectorAll('[data-more-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      haptics.play('selection');
      const book = pagesState.books.find((b) => b.id === btn.dataset.moreId);
      openBookOrganizeSheet({
        book,
        scope,
        books: pagesState.books,
        suggestedVolumes: detectVolumeSiblings(pagesState.books, book),
        onChanged: () => {
          onRerender();
          if (scope === 'shelf') renderLocalTab();
          else renderShelfTab();
        },
        onStartMergeSelect: (bookId, suggestedIds) => {
          pagesState.mergeMode = true;
          const ids = [...new Set([...(Array.isArray(suggestedIds) ? suggestedIds : []), bookId])];
          pagesState.selectedForMerge = new Set(ids);
          renderLocalTab();
        },
        onDeleteBook: async (bookId) => {
          try {
            const res = await fetch(`/api/books/${bookId}`, { method: 'DELETE' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            // 删书后同步清除历史 / 书签 / 锚点 / 统计 / 书架 / 系列，避免历史页 404
            pruneBookData(bookId);
            window.wkToast?.('已移除本地书籍');
            await window.wkRefreshLibrary?.();
          } catch (err) {
            window.wkToast?.('移除失败：' + err.message);
          }
        },
      });
    });
  });

  if (scope === 'local') {
    host.querySelectorAll('[data-unmerge]').forEach((btn) => {
      btn.addEventListener('click', () => {
        saveSeries(getSeries().filter((s) => s.id !== btn.dataset.unmerge));
        window.wkToast?.('已拆散合并系列');
        renderLocalTab();
      });
    });
    host.querySelector('#cancelMergeBtn')?.addEventListener('click', () => {
      pagesState.mergeMode = false;
      pagesState.selectedForMerge.clear();
      renderLocalTab();
    });
    host.querySelector('#confirmMergeBtn')?.addEventListener('click', async () => {
      if (pagesState.selectedForMerge.size < 2) {
        window.wkToast?.('请至少选择 2 本书合并');
        return;
      }
      const name = await openMergeSeriesDialog([...pagesState.selectedForMerge], pagesState.books);
      if (name) {
        pagesState.mergeMode = false;
        pagesState.selectedForMerge.clear();
        window.wkToast?.(`已合并为《${name}》`);
        renderLocalTab();
      }
    });
  }

  host.querySelectorAll('[data-book-id]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-more-id]')) return;
      const id = card.dataset.bookId;
      if (scope === 'local' && pagesState.mergeMode) {
        if (pagesState.selectedForMerge.has(id)) pagesState.selectedForMerge.delete(id);
        else pagesState.selectedForMerge.add(id);
        renderLocalTab();
        return;
      }
      const coverEl = card.querySelector('.novel-row__cover, .grid-tile__img');
      openBookByUsage(id, scope, coverEl);
    });
  });
}

/* ---------------- Tab 2 / Tab 3 / Tab 4 渲染 ---------------- */

export function renderShelfTab() {
  const host = document.getElementById('tabShelf');
  if (!host) return;
  const allIds = pagesState.books.map((b) => b.id);
  const shelfSet = new Set(getShelfIds(allIds));
  const shelfBooks = pagesState.books.filter((b) => shelfSet.has(b.id));
  mountCollectionTab({
    host,
    scope: 'shelf',
    baseBooks: shelfBooks,
    onRerender: renderShelfTab,
  });
}

export function renderLocalTab(forceRemount = false) {
  const host = document.getElementById('tabLocal');
  if (!host) return;
  const publicBooks = pagesState.books.map((book) => ({
    id: book.id,
    title: book.title,
    author: book.author,
    hasCover: book.hasCover,
    // 无封面书不下发 coverUrl，避免本地书库/公共列表为它请求 /cover 产生 404。
    coverUrl: book.hasCover ? coverUrl(book, 480) : null,
    addedAt: book.addedAt,
    source: 'public',
  }));
  const pubSig = publicBooks.map((b) => `${b.id}:${b.title}:${b.hasCover ? 1 : 0}`).join('|');
  // 0.7.5：切换回「本地」时复用已有 DOM 与 3D 书架，不再每次销毁重建造成闪烁和延迟
  if (
    !forceRemount &&
    localUiController &&
    host.querySelector('[data-wk-local-ui]') &&
    host.dataset.wkPubSig === pubSig
  ) {
    window.wkLocalDual3d?.refresh?.(publicBooks);
    return;
  }
  // 旧控制器销毁（解绑事件 + revoke 封面 objectURL），再挂载私有书库。
  try {
    localUiController?.destroy?.();
  } catch {
    /* 忽略旧控制器清理失败 */
  }
  localUiController = null;
  host.dataset.wkPubSig = pubSig;
  localUiController = mountLocalUI(host, {
    publicBooks,
    toast: (text) => window.wkToast?.(String(text), 2600),
    onOpenBook: (payload, source) => {
      if (source === 'public' && payload?.id) {
        openBookByUsage(payload.id, 'local', payload.coverEl || null);
        return { ok: true, message: '已打开公共书籍' };
      }
      if (source === 'local' && payload?.book?.id) {
        const book = payload.book;
        const seriesId = book.seriesId || book.series || payload.series?.id || payload.seriesId;
        const targetId = seriesId || book.id;
        const targetTitle = (seriesId ? payload.series?.name || book.title : book.title) || '';
        if (targetTitle) {
          try {
            sessionStorage.setItem('wk.pendingBookTitle', JSON.stringify({ id: targetId, title: targetTitle }));
          } catch {}
        }
        const url = seriesId
          ? `/read.html?series=${encodeURIComponent(seriesId)}`
          : `/read.html?local=${encodeURIComponent(book.id)}`;
        location.href = url;
        return { ok: true, message: '正在打开本机书籍' };
      }
      return {
        ok: false,
        message: '本机书籍阅读入口已通过 window.wkLocalBooks.open() 暴露，等待阅读器接入',
      };
    },
  });
  // 供顶栏菜单 / 控制台 / 验收脚本访问当前控制器（每次重建都指向最新实例）。
  window.wkLocalController = localUiController;
  // 0.7.5：首帧同步挂载本地 3D 书架（与「书架」Tab 一致，零等待、零顶跳）
  window.wkLocalDual3d?.refresh?.(publicBooks);
}

export function renderMeTab() {
  const host = document.getElementById('tabMe');
  if (!host) return;
  const bmCount = getBookmarks().length;

  // 原版（wk5）：顶部同步码身份卡片 + 统计 / 书签 / 设置 / 关于 / 赞助与反馈 五张同款等高入口卡。
  // 「阅读同步」不再单独占一张入口卡（管理抽屉由身份卡与 设置 → 阅读同步 共用）。
  const entries = [
    { id: 'meStatsBtn', icon: 'chart', title: '统计', subtitle: '阅读记录、藏书与书签', route: 'stats' },
    {
      id: 'meBookmarksBtn',
      icon: 'bookmark',
      title: '书签',
      subtitle: bmCount === 0 ? '收藏喜欢的句子与阅读位置' : `${bmCount} 条书签与摘录`,
      route: 'bookmarks',
    },
    { id: 'meSettingsBtn', icon: 'settings', title: '设置', subtitle: '阅读、外观、性能与本地数据', route: 'settings' },
    { id: 'meAboutBtn', icon: 'info', title: '关于', subtitle: `版本 v${ADMIN_VERSION}`, route: 'about' },
  ];

  host.innerHTML = `
    <div class="me-container">
      <button class="wk-panel me-identity archive-registration" id="meIdentityCard" data-sync-state="${syncUi.ready ? (syncUi.bound ? 'bound' : 'unbound') : 'checking'}">
        <span class="me-identity__avatar-wrap" aria-hidden="true">
          <img class="me-identity__avatar" src="/branding/app-icon.png" alt="轻小说文库">
          <span class="me-identity__sheen"></span>
        </span>
        <div class="me-identity__copy">
          <span class="archive-code">SYNC / READING IDENTITY</span>
          <strong id="meIdentityTitle">${syncUi.bound ? esc(syncUi.profile?.nickname || '已绑定读者') : '云同步身份'}</strong>
          <span id="meIdentitySub">${esc(
            syncUi.bound
              ? `同步码身份 · ${syncEntryStatusText()} · 点击管理跨设备同步`
              : '绑定 6 位同步码 · 云书架与跨设备续读'
          )}</span>
        </div>
        <span class="me-identity__chev" data-arch-icon="chev-r"><svg></svg></span>
      </button>

      <div class="me-entries">
        ${entries
          .map(
            (entry) => `
        <button class="wk-panel feature-entry archive-registration" id="${entry.id}" data-me-route="${entry.route}">
          <span class="feature-entry__icon" data-arch-icon="${entry.icon}"><svg></svg></span>
          <div class="feature-entry__copy">
            <strong>${entry.title}</strong>
            <span>${esc(entry.subtitle)}</span>
          </div>
          <span class="feature-entry__arrow" data-arch-icon="chev-r"><svg></svg></span>
        </button>`
          )
          .join('')}

        <button class="wk-panel feature-entry archive-registration" id="meSupportBtn">
          <span class="feature-entry__icon" aria-hidden="true">
            <svg class="me-support-heart" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 20.4C8.3 17.3 4.6 14.1 4.6 10.2a3.9 3.9 0 0 1 7.4-1.9 3.9 3.9 0 0 1 7.4 1.9c0 3.9-3.7 7.1-7.4 10.2Z"/>
            </svg>
          </span>
          <div class="feature-entry__copy">
            <strong>赞助与反馈</strong>
            <span>自愿赞助 · 最新版本问题反馈</span>
          </div>
          <span class="feature-entry__arrow" data-arch-icon="chev-r"><svg></svg></span>
        </button>
      </div>
    </div>
  `;

  hydrateArchiveIcons(host);
  host.querySelectorAll('[data-me-route]').forEach((btn) => {
    btn.addEventListener('click', () => openSubroute(btn.dataset.meRoute));
  });
  host.querySelector('#meIdentityCard')?.addEventListener('click', () => {
    haptics.play('selection');
    openSyncEntry();
  });
  host.querySelector('#meSupportBtn')?.addEventListener('click', () => {
    haptics.play('selection');
    openSupportFeedbackModal();
  });
  // 身份卡与「设置 → 阅读同步」共用同一套状态预热。
  primeSyncState();
}

/** 我的页顶部同步码身份卡片：绑定态实时刷新（与设置里的入口共用同一份 syncUi）。 */
function paintMeIdentity() {
  const card = document.getElementById('meIdentityCard');
  if (!card) return;
  const title = card.querySelector('#meIdentityTitle');
  const sub = card.querySelector('#meIdentitySub');
  const state = !syncUi.ready ? 'checking' : syncUi.bound ? 'bound' : 'unbound';
  card.dataset.syncState = state;
  const conflict = syncUi.conflicts?.size > 0 || syncUi.status === 'conflict';
  card.classList.toggle('is-conflict', !!conflict);
  if (title) {
    title.textContent = syncUi.bound ? syncUi.profile?.nickname || '已绑定读者' : '云同步身份';
  }
  if (sub) {
    sub.textContent = syncUi.bound
      ? `同步码身份 · ${syncEntryStatusText()}${syncUi.codeHint ? ` · 尾号 ${syncUi.codeHint}` : ''} · 点击管理`
      : '绑定 6 位同步码 · 云书架与跨设备续读';
  }
}

/* ---------------- 赞助与反馈（真实反馈渠道，不放假按钮） ----------------
 * 部署者可注入以下任意一种配置：
 *   <meta name="wk-feedback-email" content="you@example.com">
 *   <meta name="wk-feedback-url" content="https://github.com/you/wenkuweb/issues">
 *   <meta name="wk-sponsor-url" content="https://...">
 * 或 window.__WK_FEEDBACK_EMAIL / __WK_FEEDBACK_URL / __WK_SPONSOR_URL。
 * 未配置邮箱时明确显示「请在部署仓库提交 issue」，不伪造发送按钮。
 */
function readSupportMeta(name) {
  try {
    return String(document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') || '').trim();
  } catch {
    return '';
  }
}

function supportFeedbackConfig() {
  const safeHttpUrl = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
      const url = new URL(raw, location.href);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch {
      return '';
    }
  };
  const emailRaw = String(window.__WK_FEEDBACK_EMAIL || readSupportMeta('wk-feedback-email') || '').trim();
  const email = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(emailRaw) ? emailRaw : '';
  return {
    email,
    repo: safeHttpUrl(window.__WK_FEEDBACK_URL || readSupportMeta('wk-feedback-url')),
    sponsor: safeHttpUrl(window.__WK_SPONSOR_URL || readSupportMeta('wk-sponsor-url')),
  };
}

function supportDiagnostics(email) {
  return [
    `轻小说文库 · WEB ${ADMIN_VERSION}`,
    `页面：${location.href}`,
    `浏览器：${navigator.userAgent}`,
    `时间：${new Date().toISOString()}`,
    email ? `反馈邮箱：${email}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function openSupportFeedbackModal() {
  const config = supportFeedbackConfig();
  const mailHref = config.email ? `mailto:${config.email}` : '';
  const mask = document.createElement('div');
  mask.className = 'wk-modal-backdrop';
  mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay me-support-modal" role="dialog" aria-modal="true" aria-label="赞助与反馈">
      <div class="archive-section__top"><span class="archive-code">SUPPORT / FEEDBACK</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">赞助与反馈</h3>
      <p class="wk-modal__msg">如果这个文库帮到你，欢迎赞助或反馈问题。</p>

      <section class="me-support-block" data-support-feedback>
        <span class="archive-code">FEEDBACK / 问题反馈</span>
        ${
          config.email
            ? `<p>反馈邮箱：<strong class="me-support-mail" data-support-email>${esc(config.email)}</strong></p>`
            : '<p data-support-fallback>当前部署未配置反馈邮箱，请在部署仓库提交 issue，并附上版本号与复现步骤。</p>'
        }
        ${
          config.repo
            ? `<p>部署仓库：<a class="me-support-link" data-support-repo href="${esc(config.repo)}" target="_blank" rel="noopener noreferrer">打开部署仓库反馈</a></p>`
            : ''
        }
        <div class="me-support-actions">
          ${
            config.email
              ? `<button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-support-copy-email>复制反馈邮箱</button>
                 <a class="me-support-link" href="${esc(mailHref)}">直接发邮件</a>`
              : ''
          }
          <button type="button" class="wk-glass-text-btn" data-support-copy-diagnostics>复制诊断信息</button>
        </div>
      </section>

      <section class="me-support-block" data-support-sponsor>
        <span class="archive-code">SPONSOR / 赞助</span>
        ${
          config.sponsor
            ? `<p>部署者提供了赞助入口。先确认用途与收款方，再决定是否支持。</p>
               <div class="me-support-actions"><a class="me-support-link" href="${esc(config.sponsor)}" target="_blank" rel="noopener noreferrer">打开赞助页</a></div>`
            : '<p>本应用完全免费、自托管，没有内置支付或打赏渠道。如果部署者提供了赞助方式，请以部署说明为准。</p>'
        }
      </section>

      <div class="wk-modal__foot">
        <button type="button" class="wk-glass-text-btn" data-act="close">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => mask.remove();
  mask.querySelector('[data-act="close"]')?.addEventListener('click', close);
  mask.addEventListener('click', (event) => {
    if (event.target === mask) close();
  });
  mask.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });
  mask.querySelector('[data-support-copy-email]')?.addEventListener('click', async () => {
    const ok = config.email ? await copyText(config.email) : false;
    window.wkToast?.(ok ? '反馈邮箱已复制' : `复制失败，请手动记录：${config.email}`, ok ? 2200 : 3600);
  });
  mask.querySelector('[data-support-copy-diagnostics]')?.addEventListener('click', async () => {
    const text = supportDiagnostics(config.email);
    const ok = await copyText(text);
    window.wkToast?.(ok ? '诊断信息已复制，可粘贴到 issue 中' : '复制失败，请手动记录页面信息', 3000);
  });
}

/* ================= E-2 阅读同步（我的页） ================= */

const syncUi = {
  ready: false,
  checking: false,
  bound: false,
  profile: null,
  status: 'idle',
  error: '',
  codeHint: '',
  lastSyncSummary: '',
  lastRefreshAt: 0,
  conflicts: new Map(),
};

// 版本号：以服务端 /api/health 为准，构建时这个值只是兜底。
// 之前写死 0.7.18，后端早已是 0.8.0，设置页「关于」里一直显示旧号。
let ADMIN_VERSION = '0.9.8';
fetch('/api/health', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((d) => {
    const v = d && d.version ? String(d.version) : '';
    if (!v || v === ADMIN_VERSION) return;
    ADMIN_VERSION = v;
    document.querySelectorAll('[data-admin-version]').forEach((el) => {
      el.textContent = `版本 ${ADMIN_VERSION}`;
      el.setAttribute('aria-label', `版本号 ${ADMIN_VERSION}`);
    });
  })
  .catch(() => {});

function syncStatusMeta(status) {
  switch (status) {
    case 'syncing':
      return { key: 'syncing', text: '同步中' };
    case 'offline':
      return { key: 'offline', text: '离线' };
    case 'conflict':
      return { key: 'conflict', text: '冲突' };
    case 'error':
      return { key: 'error', text: '同步失败' };
    case 'ok':
      return { key: 'ok', text: '已同步' };
    default:
      return { key: 'idle', text: '已绑定' };
  }
}

function nicknameLength(value) {
  return [...String(value ?? '').trim()].length;
}

function formatSyncTime(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const d = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function progressAnchorFromRecord(record) {
  const cfi = String(record?.cfi || '');
  let chapterIndex = Number(record?.chapterIndex);
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) chapterIndex = 0;
  let paragraphIndex = 0;
  let textOffset = 0;
  if (cfi.startsWith('wk:')) {
    const parts = cfi.slice(3).split(':');
    chapterIndex = Number(parts[0]) || 0;
    paragraphIndex = Number(parts[1]) || 0;
    textOffset = Number(parts[2]) || 0;
  }
  return { chapterIndex, paragraphIndex, textOffset };
}

function conflictBookTitle(bookId) {
  return pagesState.books.find((b) => b.id === bookId)?.title || '这本书';
}

/**
 * 详情 / 套内页的收藏变更后调用：绑定身份时把本地 wk.shelfIds 节流推送；
 * 未绑定保持纯本地（profile-sync 内部 no-op）。
 */
function queueShelfSync() {
  if (!profileSync.bound) return;
  profileSync.pushShelf().catch((error) => {
    try {
      window.__wkLastShelfSyncError = { at: Date.now(), error: error?.message || String(error) };
    } catch {}
  });
}

function syncEntryStatusText() {
  switch (syncUi.status) {
    case 'syncing':
      return '同步中';
    case 'offline':
      return '离线';
    case 'conflict':
      return '冲突';
    case 'error':
      return '同步失败';
    case 'ok':
      return '已同步';
    default:
      return '待同步';
  }
}

function syncEntrySubtitle() {
  if (!syncUi.ready) return '正在检查本机同步状态…';
  if (!syncUi.bound) {
    return syncUi.error ? `未绑定 · ${syncUi.error}` : '未绑定 · 点击创建或输入 6 位同步码';
  }
  const nickname = syncUi.profile?.nickname || '读者';
  return `已绑定：${nickname} · ${syncEntryStatusText()}`;
}

/** 设置 hub 的「阅读同步」副标题读取同一份实时状态。 */
window.wkSyncEntrySubtitle = syncEntrySubtitle;

/** 不渲染我的页同步卡也可以预热同步状态（设置 hub 入口用）。 */
function primeSyncState() {
  bindProfileSyncUi();
  const stale = Date.now() - syncUi.lastRefreshAt > 4000;
  if (!syncUi.checking && (stale || !syncUi.ready)) refreshSyncState();
}

let syncEntryOpening = false;
/**
 * 我的页同步卡移除后，唯一入口在 设置 → 阅读同步。
 * 未就绪时先等一次状态检查，再按绑定态打开管理/创建弹层。
 */
function openSyncEntry() {
  haptics.play('selection');
  const openNow = () => {
    if (syncUi.bound) openSyncManageModal();
    else openSyncCreateModal();
  };
  if (syncUi.ready) {
    primeSyncState();
    openNow();
    return;
  }
  if (syncEntryOpening) return;
  syncEntryOpening = true;
  primeSyncState();
  window.wkToast?.('正在检查本机同步状态…');
  const startedAt = Date.now();
  const waitReady = () => {
    if (syncUi.ready) {
      syncEntryOpening = false;
      openNow();
      return;
    }
    if (Date.now() - startedAt > 6000) {
      syncEntryOpening = false;
      window.wkToast?.('同步状态暂时不可用，请稍后重试', 3000);
      return;
    }
    setTimeout(waitReady, 120);
  };
  waitReady();
}

window.wkOpenSync = openSyncEntry;

/**
 * 我的页同步入口：与统计 / 书签 / 设置 / 关于完全同款 .feature-entry（同 padding / 图标 / 箭头），
 * 单行副标题保证等高；点击打开现有同步管理弹层（未绑定则打开绑定弹层，内含「创建同步身份」入口）。
 */
function syncCardHtml() {
  const conflict = syncUi.ready && syncUi.bound && (syncUi.status === 'conflict' || syncUi.conflicts.size > 0);
  const stateKey = !syncUi.ready ? 'checking' : !syncUi.bound ? 'unbound' : syncUi.status || 'idle';
  return `<button type="button" class="wk-panel feature-entry archive-registration me-sync-entry${conflict ? ' is-conflict' : ''}"
      id="meSyncCard" data-sync-state="${esc(stateKey)}"${!syncUi.ready ? ' aria-busy="true"' : ''}>
    <span class="feature-entry__icon" data-arch-icon="layers"><svg></svg></span>
    <div class="feature-entry__copy">
      <strong>阅读同步</strong>
      <span data-sync-subtitle>${esc(syncEntrySubtitle())}</span>
    </div>
    ${conflict ? '<span class="me-sync-entry__badge">冲突</span>' : ''}
    <span class="feature-entry__arrow" data-arch-icon="chev-r"><svg></svg></span>
  </button>`;
}

function syncConflictHtml(conflict) {
  const server = conflict.server || {};
  const percent = Math.max(0, Math.min(100, Math.round((Number(server.percent) || 0) * 100)));
  return `<div class="me-sync-conflict" data-conflict-book="${esc(conflict.bookId)}">
    <p><strong>另一台设备</strong>把《${esc(conflictBookTitle(conflict.bookId))}》更新到 <b>${percent}%</b>，本机进度更旧。要用哪一边？</p>
    <div class="me-sync-conflict__ops">
      <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-sync-act="use-remote" data-book-id="${esc(conflict.bookId)}">用它的</button>
      <button type="button" class="wk-glass-text-btn" data-sync-act="keep-local" data-book-id="${esc(conflict.bookId)}">保留本机</button>
    </div>
  </div>`;
}

function mountSyncCard(host) {
  if (!host) return;
  bindProfileSyncUi();
  paintSyncCard();
  const stale = Date.now() - syncUi.lastRefreshAt > 4000;
  if (!syncUi.checking && (stale || !syncUi.ready)) refreshSyncState();
}

function paintSyncCard() {
  // 我的页顶部身份卡与设置里的同步入口共用同一份状态，任何变化都同步重绘。
  try {
    paintMeIdentity();
  } catch {}
  const host = document.getElementById('meSyncHost');
  if (!host) return;
  host.innerHTML = syncCardHtml();
  hydrateArchiveIcons(host);
  bindSyncCardActions(host);
}

function bindSyncCardActions(host) {
  host.querySelector('#meSyncCard')?.addEventListener('click', () => {
    haptics.play('selection');
    if (!syncUi.ready) {
      window.wkToast?.('正在检查同步状态…');
      return;
    }
    if (syncUi.bound) openSyncManageModal();
    else openSyncCreateModal();
  });
}

/** 「立即同步」：同步卡入口已收敛为管理弹层按钮，逻辑复用于弹层。 */
async function runSyncNow(btn = null) {
  if (btn?.disabled) return syncUi.error;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '同步中…';
  }
  syncUi.error = '';
  try {
    const result = await profileSync.syncNow();
    if (result?.skipped) throw new Error('尚未绑定同步身份');
    syncUi.error = result?.mergeError ? `本机数据合并失败：${result.mergeError.message}（已拉取服务端数据）` : '';
    if (result?.libraryError) syncUi.error = result.libraryError.message || String(result.libraryError);
    const shelfCount = Number(result?.shelfIds?.length) || 0;
    const historyCount = Number(result?.history?.length) || 0;
    syncUi.lastSyncSummary = `收藏 ${shelfCount} 本 · 历史 ${historyCount} 条`;
    if (!syncUi.error && syncUi.status === 'syncing') syncUi.status = 'ok';
    window.wkToast?.(`同步完成：收藏 ${shelfCount} 本，历史 ${historyCount} 条`);
  } catch (error) {
    syncUi.error = error?.message || String(error);
    window.wkToast?.(`同步失败：${syncUi.error}`, 3200);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '立即同步';
    }
    paintSyncCard();
    // 同步刷新当前打开的云同步管理弹窗内状态胶囊，避免卡在“同步中”
    const modal = btn?.closest?.('.sync-manage-modal') || document.querySelector('.sync-manage-modal');
    if (modal) {
      const m = syncStatusMeta(syncUi.status);
      modal.querySelectorAll('.sync-state, .wk-sync-status, [data-sync-status], [data-sync-badge]').forEach((badge) => {
        badge.textContent = m.text;
        badge.dataset.syncStatus = m.key;
        badge.dataset.status = m.key;
        badge.className = `sync-state sync-state--${m.key}`;
      });
    }
  }
  return syncUi.error;
}

let syncUiGen = 0;
async function refreshSyncState() {
  if (syncUi.checking) return;
  const gen = syncUiGen;
  syncUi.checking = true;
  try {
    // 游客（本机没有 claim 痕迹）不请求 /api/profile/me：服务端必然 401，
    // 浏览器会把该 401 记为 console error，而「我的」页只应展示未绑定引导。
    if (!profileSync.hasCachedBinding()) {
      syncUi.bound = false;
      syncUi.profile = null;
      syncUi.codeHint = '';
      syncUi.error = '';
      return;
    }
    const state = await profileSync.me();
    if (gen !== syncUiGen) return;
    syncUi.bound = !!state.bound;
    syncUi.profile = state.profile || null;
    syncUi.codeHint = profileSync.codeHint;
    syncUi.error = '';
  } catch (error) {
    if (gen !== syncUiGen) return;
    syncUi.error = error?.message || String(error);
  } finally {
    syncUi.checking = false;
    if (gen === syncUiGen) {
      syncUi.ready = true;
      syncUi.lastRefreshAt = Date.now();
      syncUi.status = profileSync.status;
      paintSyncCard();
    }
  }
}

let profileSyncUiBound = false;
function bindProfileSyncUi() {
  if (profileSyncUiBound) return;
  profileSyncUiBound = true;
  profileSync.addEventListener('change', (event) => {
    const detail = event.detail || {};
    if (detail.type === 'auth' || detail.type === 'claim' || detail.type === 'create') {
      syncUi.bound = detail.bound === true;
      if (syncUi.bound) {
        syncUi.profile = detail.profile || syncUi.profile;
      } else {
        syncUi.profile = null;
        syncUi.codeHint = '';
        syncUi.lastSyncSummary = '';
        syncUi.conflicts.clear();
        syncUi.status = 'idle';
      }
    }
    if (detail.profile) syncUi.profile = detail.profile;
    if (profileSync.bound) {
      syncUi.bound = true;
      syncUi.profile = profileSync.profile || syncUi.profile;
      syncUi.codeHint = profileSync.codeHint || syncUi.codeHint;
    }
    if (detail.type === 'shelf' && profileSync.bound) {
      // 启动合并/服务端墓碑可能改变本地书架：书架页正在前台时立即重画。
      if (pagesState.activeTab === 'shelf' && !pagesState.currentSubroute) renderShelfTab();
    }
    syncUi.ready = true;
    if (profileSync.status !== 'conflict') syncUi.status = profileSync.status;
    paintSyncCard();
  });
  profileSync.addEventListener('status', (event) => {
    syncUi.status = event.detail?.status || profileSync.status;
    if (syncUi.status !== 'error' && syncUi.status !== 'offline') syncUi.error = '';
    paintSyncCard();
  });
  profileSync.addEventListener('conflict', (event) => {
    const detail = event.detail || {};
    if (!detail.bookId) return;
    syncUi.conflicts.set(detail.bookId, { ...detail, at: Date.now() });
    syncUi.status = 'conflict';
    paintSyncCard();
  });
  profileSync.addEventListener('error', (event) => {
    const detail = event.detail || {};
    syncUi.error = detail.error || '';
    paintSyncCard();
  });
  window.addEventListener('offline', () => {
    syncUi.status = 'offline';
    syncUi.error = '网络已离线，恢复后会自动重试';
    paintSyncCard();
  });
  window.addEventListener('online', () => {
    syncUi.status = profileSync.status === 'offline' ? 'idle' : profileSync.status;
    syncUi.error = '';
    paintSyncCard();
  });
}

async function resolveSyncConflict(action, bookId) {
  const conflict = syncUi.conflicts.get(bookId);
  if (!conflict) return;
  syncUi.status = 'syncing';
  try {
    if (action === 'use-remote') {
      const record = conflict.server;
      if (!record || !record.cfi) throw new Error('服务端没有可用的进度记录');
      const anchor = progressAnchorFromRecord(record);
      saveLocalAnchor(bookId, { ...anchor, cfi: record.cfi, updatedAt: Number(record.updatedAt) || Date.now() });
      const book = pagesState.books.find((b) => b.id === bookId);
      recordHistory({
        bookId,
        title: book?.title || '书籍',
        author: book?.author || '',
        chapterLabel: `第 ${anchor.chapterIndex + 1} 章`,
        percent: Number(record.percent) || 0,
      });
      syncUi.conflicts.delete(bookId);
      profileSync.acknowledgeConflict();
      window.wkToast?.('已采用另一台设备的位置');
    } else {
      const local = conflict.local || {};
      const retry = await profileSync.syncProgress(bookId, {
        cfi: local.cfi,
        percent: local.percent,
        chapterIndex: local.chapterIndex,
        updatedAt: Date.now(),
      });
      if (!retry.accepted) {
        syncUi.conflicts.set(bookId, { ...conflict, server: retry.progress || conflict.server });
        throw new Error('服务端仍拒绝本机进度，请稍后再试');
      }
      syncUi.conflicts.delete(bookId);
      profileSync.acknowledgeConflict();
      window.wkToast?.('已保留本机进度');
    }
    syncUi.error = '';
  } catch (error) {
    syncUi.error = error?.message || String(error);
    window.wkToast?.(`冲突处理失败：${syncUi.error}`, 3600);
  } finally {
    paintSyncCard();
  }
}

function openSyncBindModal(options = {}) {
  const mask = document.createElement('div');
  mask.className = 'wk-modal-backdrop';
  mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay sync-bind-modal" role="dialog" aria-modal="true" aria-label="${options.switchMode ? '换绑身份' : '绑定已有身份'}">
      <div class="archive-section__top"><span class="archive-code">SYNC / CLAIM</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">${options.switchMode ? '换绑另一个身份' : '绑定已有身份'}</h3>
      <p class="wk-modal__msg">输入创建身份时设置的昵称与 6 位同步码。昵称必须与服务端保存值完全一致（区分大小写），不一致会提示“昵称或同步码不匹配”。</p>
      <label class="sync-field"><span>昵称</span><input class="wk-modal__input" id="syncNickInput" maxlength="24" autocomplete="username" placeholder="创建身份时填写的昵称"></label>
      <label class="sync-field"><span>同步码</span><input class="wk-modal__input sync-code-input" id="syncCodeInput" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="6 位数字，例如 042517"></label>
      <label class="sync-merge-row"><input type="checkbox" id="syncMergeInput" ${options.mergeLocal === false ? '' : 'checked'}><span>把本机旧进度 / 书签 / 统计 / 书架 / 历史并入这个身份</span></label>
      <p class="sync-form-error" id="syncFormError" hidden></p>
      <div class="wk-modal__foot">
        <button type="button" class="wk-glass-text-btn" data-act="cancel">取消</button>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="submit">${options.switchMode ? '换绑' : '绑定'}</button>
      </div>
      ${options.switchMode ? '' : '<p class="sync-modal-switch">还没有同步身份？<button type="button" class="sync-link-btn" data-act="switch-create">创建同步身份</button></p>'}
    </div>`;
  document.body.appendChild(mask);
  const codeInput = mask.querySelector('#syncCodeInput');
  const nickInput = mask.querySelector('#syncNickInput');
  const mergeInput = mask.querySelector('#syncMergeInput');
  const errorEl = mask.querySelector('#syncFormError');
  const submitBtn = mask.querySelector('[data-act="submit"]');
  const close = () => mask.remove();
  const showError = (text) => {
    errorEl.hidden = false;
    errorEl.textContent = text;
  };
  setTimeout(() => nickInput?.focus(), 30);
  codeInput?.addEventListener('input', () => {
    codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
    errorEl.hidden = true;
  });
  nickInput?.addEventListener('input', () => {
    errorEl.hidden = true;
  });
  mask.querySelector('[data-act="cancel"]')?.addEventListener('click', close);
  mask.querySelector('[data-act="switch-create"]')?.addEventListener('click', () => {
    close();
    openSyncCreateModal();
  });
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  mask.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  const submit = async () => {
    const nickname = nickInput.value.trim();
    const code = codeInput.value.trim();
    if (nicknameLength(nickname) < 1 || nicknameLength(nickname) > 24) {
      showError('昵称需为 1–24 个字符');
      nickInput.focus();
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      showError('同步码必须是 6 位数字（允许前导 0）');
      codeInput.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '绑定中…';
    errorEl.hidden = true;
    try {
      const profile = await profileSync.claim(code, nickname, { mergeLocal: mergeInput.checked });
      syncUi.bound = true;
      syncUi.profile = profile;
      syncUi.codeHint = profileSync.codeHint;
      syncUi.status = 'ok';
      syncUi.ready = true;
      syncUi.error = '';
      syncUi.lastRefreshAt = Date.now();
      close();
      paintSyncCard();
      window.wkToast?.(`已绑定身份「${profile?.nickname || nickname}」`);
    } catch (error) {
      if (error?.stage === 'merge') {
        syncUi.bound = true;
        syncUi.profile = error.profile || profileSync.profile || syncUi.profile;
        syncUi.codeHint = profileSync.codeHint;
        syncUi.ready = true;
        showError(`${error.message}；绑定已生效，可稍后用「立即同步」重试。`);
        submitBtn.disabled = false;
        submitBtn.textContent = '重试合并';
        paintSyncCard();
      } else {
        const status = Number(error?.status) || 0;
        let text = error?.message || String(error);
        if (status === 401) text = '昵称或同步码不匹配，请检查昵称是否与创建时完全一致';
        else if (status === 410) text = '同步码已失效，请向管理员索取新的同步码';
        else if (status === 429) text = `尝试次数过多：${text}（5 分钟后重试）`;
        showError(text);
        submitBtn.disabled = false;
        submitBtn.textContent = options.switchMode ? '换绑' : '绑定';
      }
    }
  };
  submitBtn?.addEventListener('click', submit);
  mask.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
}

function openSyncCreateModal() {
  const mask = document.createElement('div');
  mask.className = 'wk-modal-backdrop';
  mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay sync-create-modal" role="dialog" aria-modal="true" aria-label="创建同步身份">
      <div class="archive-section__top"><span class="archive-code">SYNC / CREATE</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">创建同步身份</h3>
      <p class="wk-modal__msg">设置一个昵称，服务器会生成一次性 6 位同步码。同步码只显示一次，请立即保存；之后在其它设备用「昵称 + 同步码」绑定同一身份。昵称创建后不可修改。</p>
      <label class="sync-field"><span>昵称（1–24 字，创建后不可修改）</span><input class="wk-modal__input" id="syncCreateNickInput" maxlength="24" autocomplete="username" placeholder="例如：小明"></label>
      <label class="sync-merge-row"><input type="checkbox" id="syncCreateMergeInput" checked><span>把本机旧进度 / 书签 / 统计 / 书架 / 历史并入这个身份</span></label>
      <p class="sync-modal-switch">已有同步码？<button type="button" class="sync-link-btn" data-act="switch-claim">绑定已有身份</button></p>
      <p class="sync-form-error" id="syncCreateError" hidden></p>
      <div class="wk-modal__foot">
        <button type="button" class="wk-glass-text-btn" data-act="cancel">取消</button>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="submit">创建并生成同步码</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const nickInput = mask.querySelector('#syncCreateNickInput');
  const mergeInput = mask.querySelector('#syncCreateMergeInput');
  const errorEl = mask.querySelector('#syncCreateError');
  const submitBtn = mask.querySelector('[data-act="submit"]');
  const close = () => mask.remove();
  const showError = (text) => {
    errorEl.hidden = false;
    errorEl.textContent = text;
  };
  setTimeout(() => nickInput?.focus(), 30);
  nickInput?.addEventListener('input', () => {
    errorEl.hidden = true;
  });
  mask.querySelector('[data-act="cancel"]')?.addEventListener('click', close);
  mask.querySelector('[data-act="switch-claim"]')?.addEventListener('click', () => {
    close();
    openSyncBindModal();
  });
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  mask.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  const submit = async () => {
    const nickname = nickInput.value.trim();
    const length = nicknameLength(nickname);
    if (length < 1 || length > 24) {
      showError('昵称需为 1–24 个字符');
      nickInput.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '创建中…';
    errorEl.hidden = true;
    try {
      const result = await profileSync.create(nickname, { mergeLocal: mergeInput.checked });
      syncUi.bound = true;
      syncUi.profile = result.profile;
      syncUi.status = 'ok';
      syncUi.ready = true;
      syncUi.error = '';
      syncUi.lastRefreshAt = Date.now();
      close();
      paintSyncCard();
      openSyncCodeRevealModal(result.code, result.profile);
    } catch (error) {
      if (error?.stage === 'merge' && /^\d{6}$/.test(String(error.code || ''))) {
        // 身份已经创建成功；同步码仍必须展示一次，不能因为合并失败让用户丢掉码。
        syncUi.bound = true;
        syncUi.profile = error.profile || profileSync.profile || syncUi.profile;
        syncUi.ready = true;
        close();
        paintSyncCard();
        openSyncCodeRevealModal(error.code, error.profile || profileSync.profile, {
          notice: `${error.message}；可稍后用「立即同步」重试。`,
        });
      } else {
        const status = Number(error?.status) || 0;
        let text = error?.message || String(error);
        if (status === 409) text = '昵称已被使用，请换一个昵称';
        else if (status === 429) text = `创建过于频繁：${text}（每 IP 每分钟最多创建 3 次）`;
        showError(text);
        submitBtn.disabled = false;
        submitBtn.textContent = '创建并生成同步码';
      }
    }
  };
  submitBtn?.addEventListener('click', submit);
  mask.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
}

/**
 * 一次性同步码弹层：大号展示 + 复制 + 「我已保存」。
 * 不响应背景点击/Escape，避免用户没保存就误关（明文码只在本次响应出现一次）。
 */
function openSyncCodeRevealModal(code, profile, options = {}) {
  const mask = document.createElement('div');
  mask.className = 'wk-modal-backdrop sync-code-backdrop';
  mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay sync-code-modal" role="dialog" aria-modal="true" aria-label="一次性同步码">
      <div class="archive-section__top"><span class="archive-code">SYNC / SHOWN ONCE</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">身份「${esc(profile?.nickname || '读者')}」已创建</h3>
      <p class="wk-modal__msg">这是 6 位同步码，<strong>只显示这一次</strong>。请立即抄下或复制保存；关闭后服务器无法再次显示明文。</p>
      <div class="sync-code-reveal" data-sync-code>${esc(code)}</div>
      <p class="sync-code-reveal__hint">本机已自动绑定该身份。其它设备绑定需要：昵称「${esc(profile?.nickname || '读者')}」+ 上面的同步码。</p>
      ${options.notice ? `<p class="sync-inline-error">${esc(options.notice)}</p>` : ''}
      <p class="sync-code-copy-status" data-copy-status role="status" aria-live="polite"></p>
      <div class="wk-modal__foot">
        <button type="button" class="wk-glass-text-btn" data-act="copy">复制同步码</button>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="saved">我已保存</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const status = mask.querySelector('[data-copy-status]');
  mask.querySelector('[data-act="copy"]')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard?.writeText(code);
      if (status) status.textContent = '已复制到剪贴板';
    } catch {
      if (status) status.textContent = `复制失败，请手动记下：${code}`;
    }
  });
  mask.querySelector('[data-act="saved"]')?.addEventListener('click', () => {
    mask.remove();
    paintSyncCard();
    window.wkToast?.(`已保存「${profile?.nickname || '读者'}」的同步码`);
  });
}

function openSyncManageModal() {
  const mask = document.createElement('div');
  const conflict = [...syncUi.conflicts.values()][0] || null;
  const meta = syncStatusMeta(syncUi.status);
  const summary = syncUi.lastSyncSummary ? `<span>${esc(syncUi.lastSyncSummary)}</span>` : '';
  mask.className = 'wk-modal-backdrop';
  mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay sync-manage-modal" role="dialog" aria-modal="true" aria-label="同步管理">
      <div class="archive-section__top"><span class="archive-code">SYNC / MANAGE</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">同步身份</h3>
      <div class="me-sync-identity">
        <div class="me-sync-identity__main">
          <strong id="meSyncNickname" data-sync-nickname>${esc(syncUi.profile?.nickname || profileSync.profile?.nickname || '读者')}</strong>
          <span class="me-sync-identity__readonly">已绑定 · 昵称只读 · 绑定后不可修改</span>
        </div>
        <div class="me-sync-identity__meta">
          <span class="sync-state sync-state--${meta.key}" data-sync-status="${meta.key}">${meta.text}</span>
          ${summary}
          ${syncUi.error ? `<span class="sync-inline-error">${esc(syncUi.error)}</span>` : ''}
        </div>
      </div>
      ${conflict ? syncConflictHtml(conflict) : ''}
      <p class="wk-modal__msg">进度、书签、书架与最近 10 条阅读历史按服务端状态同步；昵称创建后不可修改，也不提供改名入口。</p>
      <div class="sync-manage-actions">
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="sync-now">立即同步</button>
        <button type="button" class="wk-glass-text-btn" data-act="switch">换绑另一个身份</button>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--danger" data-act="unbind">解绑本机</button>
      </div>
      <p class="wk-modal__msg" style="margin-top:10px;">解绑只清除本机绑定，服务器上的进度、书签、书架、历史与统计会保留，之后可用原昵称 + 原同步码重新绑定。</p>
      <div class="wk-modal__foot"><button type="button" class="wk-glass-text-btn" data-act="close">关闭</button></div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => mask.remove();
  mask.querySelector('[data-act="close"]')?.addEventListener('click', close);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  mask.querySelector('[data-act="sync-now"]')?.addEventListener('click', async (event) => {
    await runSyncNow(event.currentTarget);
    if (!mask.isConnected) return;
    // 同步可能改变了冲突 / 状态：重开弹层呈现最新信息
    const hasConflict = [...syncUi.conflicts.values()].length > 0;
    if (hasConflict) {
      close();
      openSyncManageModal();
    }
  });
  mask.querySelectorAll('[data-sync-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await resolveSyncConflict(btn.dataset.syncAct, btn.dataset.bookId);
      if (!mask.isConnected) return;
      close();
      if ([...syncUi.conflicts.values()].length) openSyncManageModal();
    });
  });
  mask.querySelector('[data-act="switch"]')?.addEventListener('click', () => {
    close();
    openSyncBindModal({ switchMode: true });
  });
  mask.querySelector('[data-act="unbind"]')?.addEventListener('click', async () => {
    const ok = await showConfirmModal({
      code: 'SYNC / UNBIND',
      title: '解绑本机同步身份？',
      message: '只清除本机绑定，服务器上的进度、书签、书架、历史与统计不会删除；本机阅读数据保留。',
      confirmLabel: '解绑',
      danger: true,
    });
    if (!ok) return;
    syncUiGen += 1;
    syncUi.bound = false;
    syncUi.profile = null;
    syncUi.codeHint = '';
    syncUi.lastSyncSummary = '';
    syncUi.conflicts.clear();
    syncUi.status = 'idle';
    syncUi.ready = true;
    syncUi.lastRefreshAt = Date.now();
    close();
    paintSyncCard();
    if (pagesState.activeTab === 'me') renderMeTab();
    try {
      await profileSync.logout();
      syncUiGen += 1;
      syncUi.bound = false;
      syncUi.profile = null;
      syncUi.codeHint = '';
      syncUi.lastSyncSummary = '';
      syncUi.conflicts.clear();
      syncUi.status = 'idle';
      syncUi.ready = true;
      syncUi.lastRefreshAt = Date.now();
      paintSyncCard();
      if (pagesState.activeTab === 'me') renderMeTab();
      window.wkToast?.('已解绑本机同步身份');
    } catch (error) {
      window.wkToast?.(`解绑失败：${error?.message || error}`, 3200);
    }
  });
}

/* ================= E-2 管理员入口 / 面板 ================= */

const adminUi = { session: null, books: [], profiles: [], notice: '' };

function formatAdminDate(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const d = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function adminFetch(path, options = {}) {
  const init = { credentials: 'same-origin', cache: 'no-store', ...options };
  if (init.body !== undefined && typeof init.body !== 'string') {
    init.headers = { 'content-type': 'application/json', ...(init.headers || {}) };
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应按 HTTP 状态处理 */
  }
  if (!res.ok) {
    const error = new Error((data && typeof data === 'object' && data.error) || `HTTP ${res.status}`);
    error.status = res.status;
    error.body = data;
    throw error;
  }
  return data;
}

function attachAdminVersionFoot(host) {
  if (!host || host.querySelector('.admin-version-foot')) return;
  const foot = document.createElement('div');
  foot.className = 'admin-version-foot archive-registration';
  foot.innerHTML = `
    <span class="archive-code">WENKU8 / WEB</span>
    <button type="button" class="admin-version-btn" data-admin-version aria-label="版本号 ${ADMIN_VERSION}">版本 ${ADMIN_VERSION}</button>
    <span class="admin-version-foot__hint">SELF-HOSTED ARCHIVE</span>`;
  host.appendChild(foot);
  const btn = foot.querySelector('[data-admin-version]');
  let count = 0;
  let lastAt = 0;
  let timer = 0;
  btn?.addEventListener('click', () => {
    const now = Date.now();
    if (now - lastAt > 1200) count = 0;
    lastAt = now;
    count += 1;
    clearTimeout(timer);
    timer = setTimeout(() => {
      count = 0;
    }, 1600);
    if (count >= 5) {
      count = 0;
      clearTimeout(timer);
      openAdminGate().catch((error) => window.wkToast?.(`管理员入口不可用：${error?.message || error}`, 3600));
    }
  });
}

async function openAdminGate() {
  const session = await adminFetch('/api/admin/session');
  adminUi.session = session;
  publishAdminSession(session);
  if (session?.admin) {
    haptics.play('success');
    openSubroute('admin');
    return;
  }
  openAdminLoginModal({ tokenConfigured: session?.tokenConfigured });
}

function openAdminLoginModal({ tokenConfigured = true, onSuccess } = {}) {
  const mask = document.createElement('div');
  mask.className = 'wk-modal-backdrop';
  mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay" role="dialog" aria-modal="true" aria-label="管理员登录">
      <div class="archive-section__top"><span class="archive-code">ADMIN / LOGIN</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">管理员登录</h3>
      <p class="wk-modal__msg">${
        tokenConfigured
          ? '输入服务端启动时设置的 ADMIN_TOKEN。'
          : '服务端未设置 ADMIN_TOKEN：只有服务器本机（loopback）可以直接执行管理操作，远程设备无法登录。请在启动服务时设置 ADMIN_TOKEN 并重启。'
      }</p>
      ${tokenConfigured ? '<input class="wk-modal__input" id="adminTokenInput" type="password" autocomplete="off" placeholder="ADMIN_TOKEN">' : ''}
      <p class="sync-form-error" id="adminLoginError" hidden></p>
      <div class="wk-modal__foot">
        <button type="button" class="wk-glass-text-btn" data-act="cancel">取消</button>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="submit"${tokenConfigured ? '' : ' disabled'}>登录</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const input = mask.querySelector('#adminTokenInput');
  const errorEl = mask.querySelector('#adminLoginError');
  const submitBtn = mask.querySelector('[data-act="submit"]');
  const close = () => mask.remove();
  const showError = (text) => {
    errorEl.hidden = false;
    errorEl.textContent = text;
  };
  setTimeout(() => input?.focus(), 30);
  mask.querySelector('[data-act="cancel"]')?.addEventListener('click', close);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  mask.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  const submit = async () => {
    if (!input) {
      showError('服务端未配置 ADMIN_TOKEN，无法登录');
      return;
    }
    const token = input.value.trim();
    if (!token) {
      showError('请输入管理员令牌');
      input.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '登录中…';
    errorEl.hidden = true;
    try {
      await adminFetch('/api/admin/login', { method: 'POST', body: { token } });
      close();
      // 登录后立刻刷新前端门控：详情页/导入/封面/字体等写操作入口恢复
      await refreshAdmin();
      haptics.play('success');
      window.wkToast?.('管理员已登录');
      if (typeof onSuccess === 'function') onSuccess();
      else openSubroute('admin');
    } catch (error) {
      showError(error?.message || String(error));
      submitBtn.disabled = false;
      submitBtn.textContent = '登录';
      if (error?.status === 429) input.select();
    }
  };
  submitBtn?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
}

function adminBookRow(book) {
  const cover = book.hasCover
    ? `<img class="admin-book-row__cover" src="${coverUrl(book, 240)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
    : `<div class="admin-book-row__cover admin-book-row__cover--empty">${esc(String(book.title || '').slice(0, 2))}</div>`;
  return `<article class="admin-book-row" data-book-id="${esc(book.id)}">
    ${cover}
    <div class="admin-book-row__copy">
      <strong>${esc(book.title || '未命名')}</strong>
      <span>${esc(book.author || '佚名')} · ${formatBytes(book.size || 0)} · ${book.addedAt ? formatAdminDate(book.addedAt) : '—'}</span>
      <span class="archive-code">${wkCode(book.id)}</span>
    </div>
    <div class="admin-book-row__ops">
      <button type="button" class="wk-glass-text-btn" data-admin-cover="${esc(book.id)}">换封面</button>
      <button type="button" class="wk-glass-text-btn wk-glass-text-btn--danger" data-admin-delete="${esc(book.id)}">删书</button>
    </div>
  </article>`;
}

function adminProfileRow(profile) {
  const hint = typeof profile.codeHint === 'string' && profile.codeHint ? profile.codeHint : '—';
  const shelfCount = Number(profile.shelfCount) || 0;
  const progressCount = Number(profile.progressCount) || 0;
  const bookmarkCount = Number(profile.bookmarkCount) || 0;
  return `<article class="admin-profile-row" data-profile-id="${esc(profile.id)}">
    <div class="admin-profile-row__identity">
      <strong>${esc(profile.nickname || '读者')}</strong>
      <span class="archive-code admin-profile-row__hint" title="服务端只保存 sha256(码+pepper) 的前 8 位，无法还原明文">码指纹 ${esc(hint)}</span>
    </div>
    <div class="admin-profile-row__meta">
      <span>创建 ${formatAdminDate(profile.createdAt)}</span>
      <span>最后活跃 ${formatAdminDate(profile.lastSeen)}</span>
      <span class="admin-profile-row__stats">书架 ${shelfCount} · 进度 ${progressCount} · 书签 ${bookmarkCount}</span>
    </div>
    <div class="admin-profile-row__ops">
      <button type="button" class="wk-glass-text-btn" data-admin-rotate="${esc(profile.id)}">重置同步码</button>
      <button type="button" class="wk-glass-text-btn wk-glass-text-btn--danger" data-admin-delete-profile="${esc(profile.id)}">删除用户</button>
    </div>
  </article>`;
}

function adminGateHtml(session) {
  if (session?.tokenConfigured === false) {
    return `<div class="admin-gate__card wk-panel archive-registration">
      <span class="archive-code">ADMIN / TOKEN MISSING</span>
      <h3>服务端未配置 ADMIN_TOKEN</h3>
      <p>未设置令牌时只有服务器本机（loopback）可以直接执行写操作；当前设备无法登录管理员。</p>
      <p class="admin-gate__error">请在启动服务时设置 <code>ADMIN_TOKEN=&lt;令牌&gt;</code> 并重启。</p>
      <div class="admin-gate__actions"><button type="button" class="wk-glass-text-btn" data-act="back">返回</button></div>
    </div>`;
  }
  return `<div class="admin-gate__card wk-panel archive-registration">
    <span class="archive-code">ADMIN / LOGIN REQUIRED</span>
    <h3>需要管理员登录</h3>
    <p>在服务器启动时设置 ADMIN_TOKEN，登录后即可导入书籍、管理同步身份与导出备份。</p>
    <div class="admin-gate__actions">
      <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="login">输入 ADMIN_TOKEN 登录</button>
      <button type="button" class="wk-glass-text-btn" data-act="back">返回</button>
    </div>
  </div>`;
}

function bindAdminGate(gate, refresh) {
  gate
    .querySelector('[data-act="login"]')
    ?.addEventListener('click', () => openAdminLoginModal({ tokenConfigured: true, onSuccess: () => refresh() }));
  gate.querySelector('[data-act="back"]')?.addEventListener('click', () => closeSubroute());
}

async function buildAdminPage(page) {
  buildSubpageHeader(page, '管理员', 'ADMIN / CONSOLE');
  const body = document.createElement('div');
  body.className = 'subpage-body admin-page';
  body.innerHTML = `<div class="admin-gate" id="adminGate"><p class="admin-gate__hint">正在验证管理员会话…</p></div><div id="adminPanel" hidden></div>`;
  page.appendChild(body);
  const refresh = () => refreshAdminPanel(body);
  await refresh();
}

async function refreshAdminPanel(container) {
  const gate = container.querySelector('#adminGate');
  const panel = container.querySelector('#adminPanel');
  if (!gate || !panel) return;
  try {
    const session = await adminFetch('/api/admin/session');
    adminUi.session = session;
    publishAdminSession(session);
    if (!session?.admin) {
      panel.hidden = true;
      gate.hidden = false;
      gate.innerHTML = adminGateHtml(session);
      bindAdminGate(gate, () => refreshAdminPanel(container));
      return;
    }
    const library = await fetch('/api/library', { cache: 'no-store' })
      .then((res) => res.json())
      .catch(() => ({ books: [] }));
    let profiles = [];
    let profilesError = '';
    try {
      const data = await adminFetch('/api/admin/profiles');
      profiles = Array.isArray(data?.profiles) ? data.profiles : [];
    } catch (error) {
      profilesError = error?.message || String(error);
    }
    adminUi.books = Array.isArray(library?.books) ? library.books : [];
    adminUi.profiles = profiles;
    gate.hidden = true;
    panel.hidden = false;
    renderAdminPanel(panel, { profilesError, refresh: () => refreshAdminPanel(container) });
  } catch (error) {
    panel.hidden = true;
    gate.hidden = false;
    gate.innerHTML = `<div class="admin-error-banner">管理员数据加载失败：${esc(error?.message || error)}</div>
      <div class="admin-gate__actions"><button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="retry">重试</button></div>`;
    gate.querySelector('[data-act="retry"]')?.addEventListener('click', () => refreshAdminPanel(container));
  }
}

function renderAdminPanel(panel, { profilesError = '', refresh = () => {} } = {}) {
  const books = adminUi.books;
  const profiles = adminUi.profiles;
  const via = adminUi.session?.via === 'loopback' ? '本机直连（未设置令牌）' : '令牌会话';
  panel.innerHTML = `
    <div class="admin-status-banner">
      <span class="archive-code">ADMIN / ${adminUi.session?.via === 'loopback' ? 'LOOPBACK' : 'SESSION'}</span>
      <span>${via} · 已登录</span>
      <span class="admin-status-banner__spacer"></span>
      <span>书库 ${books.length} 本 · 同步身份 ${profiles.length} 个</span>
    </div>
    ${adminUi.notice ? `<p class="admin-hint admin-hint--ok">${esc(adminUi.notice)}</p>` : ''}

    <section class="wk-panel settings-card archive-registration admin-section" id="adminLibrarySection">
      <div class="admin-section__head">
        <div><span class="archive-code">01 / LIBRARY</span><h3>书库管理</h3></div>
        <span class="admin-count">${books.length} 本</span>
      </div>
      <div class="admin-toolbar">
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" id="adminImportBtn">导入书籍（EPUB / TXT / MD / HTML / ZIP / PDF / DOCX）</button>
        <button type="button" class="wk-glass-text-btn" id="adminRefreshBooksBtn">刷新书库</button>
      </div>
      <p class="admin-hint" id="adminImportHint" hidden></p>
      <div class="admin-book-list">${books.length ? books.map(adminBookRow).join('') : '<p class="admin-empty">书库为空。点「导入书籍」上传第一本。</p>'}</div>
    </section>

    <section class="wk-panel settings-card archive-registration admin-section" id="adminProfileSection">
      <div class="admin-section__head">
        <div><span class="archive-code">02 / SYNC PROFILES</span><h3>同步身份</h3></div>
        <div class="admin-section__ops">
          <span class="admin-count">${profiles.length} 个</span>
          <button type="button" class="wk-glass-text-btn" id="adminRefreshProfilesBtn">刷新</button>
        </div>
      </div>
      <p class="admin-hint">列表只读：昵称不可修改，也不显示明文同步码。「码指纹」是服务端 sha256(码+pepper) 的前 8 位 hex，只用于区分身份；重置后新码只显示一次。</p>
      ${profilesError ? `<p class="admin-hint admin-hint--error">${esc(profilesError)}</p>` : ''}
      <div id="adminCodeRevealHost"></div>
      <div class="admin-profile-list">${
        profiles.length
          ? profiles.map(adminProfileRow).join('')
          : '<p class="admin-empty">尚无同步身份。用户在「我的 → 阅读同步」绑定同步码后会出现在这里。</p>'
      }</div>
    </section>

    <section class="wk-panel settings-card archive-registration admin-section" id="adminBackupSection">
      <div class="admin-section__head"><div><span class="archive-code">03 / BACKUP</span><h3>备份导出</h3></div></div>
      <p class="admin-hint">复用「设置 → 备份与恢复」的导出逻辑，并在同一份 JSON 里附带服务器书目与同步身份清单（不含书籍文件本体）。</p>
      <div class="admin-toolbar">
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" id="adminBackupBtn">导出管理员备份 JSON</button>
      </div>
      <p class="admin-hint" id="adminBackupStatus" role="status" aria-live="polite"></p>
    </section>

    <div class="admin-footer-actions">
      <button type="button" class="wk-glass-text-btn wk-glass-text-btn--danger" id="adminLogoutBtn">退出管理员</button>
    </div>
  `;
  adminUi.notice = '';

  panel.querySelector('#adminRefreshBooksBtn')?.addEventListener('click', () => refresh());
  panel.querySelector('#adminRefreshProfilesBtn')?.addEventListener('click', () => refresh());
  panel.querySelector('#adminImportBtn')?.addEventListener('click', () => {
    const hint = panel.querySelector('#adminImportHint');
    if (typeof window.wkOpenImport !== 'function') {
      if (hint) {
        hint.hidden = false;
        hint.className = 'admin-hint admin-hint--error';
        hint.textContent = '导入入口不可用：未找到导入组件，请刷新页面后重试。';
      }
      return;
    }
    window.wkOpenImport();
    if (hint) {
      hint.hidden = false;
      hint.className = 'admin-hint';
      hint.textContent = '导入队列已打开；完成后书库列表会自动刷新。';
    }
    watchForImportedBook(panel, books.length, refresh);
  });

  panel.querySelectorAll('[data-admin-cover]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const book = adminUi.books.find((b) => b.id === btn.dataset.adminCover);
      if (!book) return;
      openCoverActionsSheet({
        book,
        onChanged: async () => {
          await window.wkRefreshLibrary?.();
          await refresh();
          window.wkToast?.('封面已更新');
        },
      });
    });
  });

  panel.querySelectorAll('[data-admin-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const book = adminUi.books.find((b) => b.id === btn.dataset.adminDelete);
      if (!book) return;
      const ok = await showConfirmModal({
        code: 'ADMIN / DELETE',
        title: `删除《${book.title}》？`,
        message: '会同时移除 EPUB 与封面文件，且不可恢复。',
        confirmLabel: '删除书籍',
        danger: true,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await adminFetch(`/api/books/${encodeURIComponent(book.id)}`, { method: 'DELETE' });
        pruneBookData(book.id);
        await window.wkRefreshLibrary?.();
        adminUi.notice = `已删除《${book.title}》`;
        window.wkToast?.(`已删除《${book.title}》`);
        await refresh();
      } catch (error) {
        window.wkToast?.(`删除失败：${error?.message || error}`, 3600);
        btn.disabled = false;
      }
    });
  });

  panel.querySelectorAll('[data-admin-rotate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const profile = adminUi.profiles.find((p) => p.id === btn.dataset.adminRotate);
      if (!profile) return;
      const hint = typeof profile.codeHint === 'string' && profile.codeHint ? profile.codeHint : '—';
      const ok = await showConfirmModal({
        code: 'ADMIN / ROTATE CODE',
        title: `重置「${profile.nickname}」的同步码？`,
        message: `身份「${profile.nickname}」 · 码指纹 ${hint} · 创建于 ${formatAdminDate(profile.createdAt)}。旧同步码立即失效（旧码 claim 返回 410），新码只显示一次；请确认对方在线后再操作。`,
        confirmLabel: '重置同步码',
        danger: true,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const result = await adminFetch(`/api/admin/profiles/${encodeURIComponent(profile.id)}/rotate-code`, {
          method: 'POST',
        });
        if (!result?.code || !/^\d{6}$/.test(result.code)) throw new Error('服务端未返回新的 6 位同步码');
        adminUi.notice = `已重置「${profile.nickname}」的同步码（新码只显示一次）`;
        await refresh();
        showAdminCodeReveal(panel, profile, result.code);
      } catch (error) {
        window.wkToast?.(`重置同步码失败：${error?.message || error}`, 3600);
        btn.disabled = false;
      }
    });
  });

  panel.querySelectorAll('[data-admin-delete-profile]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const profile = adminUi.profiles.find((p) => p.id === btn.dataset.adminDeleteProfile);
      if (!profile) return;
      const hint = typeof profile.codeHint === 'string' && profile.codeHint ? profile.codeHint : '—';
      const shelfCount = Number(profile.shelfCount) || 0;
      const progressCount = Number(profile.progressCount) || 0;
      const bookmarkCount = Number(profile.bookmarkCount) || 0;
      const first = await showConfirmModal({
        code: 'ADMIN / DELETE PROFILE',
        title: `删除身份「${profile.nickname}」？`,
        message: `码指纹 ${hint} · 创建于 ${formatAdminDate(profile.createdAt)} · 书架 ${shelfCount} / 进度 ${progressCount} / 书签 ${bookmarkCount}。删除后该身份的所有同步码失效，昵称会被释放，服务器数据不可恢复。`,
        confirmLabel: '继续',
        danger: true,
      });
      if (!first) return;
      const second = await showConfirmModal({
        code: 'ADMIN / DELETE PROFILE / CONFIRM',
        title: '再次确认删除',
        message: `真的要永久删除「${profile.nickname}」吗？此操作不可撤销，已绑定的设备会失去该身份（本机阅读数据不受影响）。`,
        confirmLabel: '永久删除',
        danger: true,
      });
      if (!second) return;
      btn.disabled = true;
      try {
        await adminFetch(`/api/admin/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
        adminUi.notice = `已删除身份「${profile.nickname}」`;
        window.wkToast?.(`已删除身份「${profile.nickname}」`);
        await refresh();
      } catch (error) {
        window.wkToast?.(`删除用户失败：${error?.message || error}`, 3600);
        btn.disabled = false;
      }
    });
  });

  panel.querySelector('#adminBackupBtn')?.addEventListener('click', () => {
    const status = panel.querySelector('#adminBackupStatus');
    try {
      const payload = exportBackupPayload();
      payload.server = {
        exportedAt: new Date().toISOString(),
        library: adminUi.books,
        profiles: adminUi.profiles,
      };
      const text = JSON.stringify(payload, null, 2);
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `wenkuweb-admin-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      if (status)
        status.textContent = `已导出：本机档案 + ${adminUi.books.length} 本书目 + ${adminUi.profiles.length} 个同步身份`;
      window.wkToast?.('管理员备份已导出');
    } catch (error) {
      if (status) status.textContent = `导出失败：${error?.message || error}`;
    }
  });

  panel.querySelector('#adminLogoutBtn')?.addEventListener('click', () => logoutAdmin());
}

function showAdminCodeReveal(panel, profile, code) {
  const hostEl = panel.querySelector('#adminCodeRevealHost');
  if (!hostEl) return;
  hostEl.innerHTML = `<div class="admin-code-reveal" role="alert">
    <div class="archive-section__top"><span class="archive-code">NEW CODE / SHOWN ONCE</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
    <h4>${esc(profile?.nickname || '读者')} 的新同步码</h4>
    <div class="admin-code-reveal__code">${esc(code)}</div>
    <p>只显示一次，请立即抄下并发给对方。关闭后服务器无法再显示明文。</p>
    <div class="admin-code-reveal__ops">
      <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="copy">复制新码</button>
      <button type="button" class="wk-glass-text-btn" data-act="close">我已抄下</button>
    </div>
    <p class="admin-hint" data-copy-status role="status"></p>
  </div>`;
  hostEl.querySelector('[data-act="close"]')?.addEventListener('click', () => {
    hostEl.innerHTML = '';
  });
  hostEl.querySelector('[data-act="copy"]')?.addEventListener('click', async () => {
    const status = hostEl.querySelector('[data-copy-status]');
    try {
      await navigator.clipboard?.writeText(code);
      if (status) status.textContent = '已复制到剪贴板';
    } catch {
      if (status) status.textContent = `复制失败，请手动记下：${code}`;
    }
  });
  // 新码只显示一次：确保长书库列表下用户立刻看到它，而不是还要往下滚。
  requestAnimationFrame(() => hostEl.scrollIntoView({ block: 'center' }));
}

function watchForImportedBook(panel, beforeCount, refresh) {
  if (!panel || panel.__importWatch) return;
  panel.__importWatch = true;
  const startedAt = Date.now();
  const tick = async () => {
    if (!panel.isConnected) {
      panel.__importWatch = false;
      return;
    }
    try {
      const data = await fetch('/api/library', { cache: 'no-store' }).then((res) => res.json());
      const count = Array.isArray(data?.books) ? data.books.length : 0;
      if (count !== beforeCount) {
        panel.__importWatch = false;
        adminUi.notice = `导入完成：书库从 ${beforeCount} 本变为 ${count} 本`;
        await window.wkRefreshLibrary?.();
        await refresh();
        return;
      }
    } catch {
      /* 导入过程中轮询失败不提示 */
    }
    if (Date.now() - startedAt > 120000) {
      panel.__importWatch = false;
      return;
    }
    setTimeout(tick, 1000);
  };
  setTimeout(tick, 1200);
}

async function logoutAdmin() {
  try {
    await adminFetch('/api/admin/logout', { method: 'POST' });
  } catch {
    /* 会话可能已过期，照样退出面板 */
  }
  adminUi.session = null;
  adminUi.profiles = [];
  adminUi.notice = '';
  // 退出后刷新前端门控：普通读者视图重新隐藏所有写操作入口
  await refreshAdmin();
  window.wkToast?.('已退出管理员');
  closeSubroute();
}

/* ---------------- 详情页 & 作者作品页 ---------------- */

function openCoverLightbox(src, title) {
  const viewer = document.createElement('div');
  viewer.className = 'wk-cover-viewer';
  viewer.innerHTML = `<img src="${src}" alt="${esc(title)}">`;
  viewer.addEventListener('click', () => viewer.remove());
  document.body.appendChild(viewer);
}

/**
 * FIX-P1-04：管理员编辑公共书元数据（书名 / 作者 / 简介 / 标签 / 分类 / 封面）。
 * 提交 PATCH /api/books/:id（服务端字段白名单 title/author/summary/tags/category/cover），
 * 成功后刷新书库并回填详情。非管理员入口不渲染，函数内再兜底一次。
 */
function ensureBookMetaEditorStyle() {
  if (typeof document === 'undefined' || document.getElementById('wk-book-meta-style')) return;
  const style = document.createElement('style');
  style.id = 'wk-book-meta-style';
  style.textContent = `
.wk-meta-form{display:flex;flex-direction:column;gap:11px;padding:2px 0 10px}
.wk-meta-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.wk-meta-field>span{font:600 10.5px/1.4 var(--wk-app-font,sans-serif);letter-spacing:.06em;color:var(--wk-on-surface-variant)}
.wk-meta-input,.wk-meta-textarea{width:100%;box-sizing:border-box;border:.7px solid var(--wk-outline-variant);border-radius:5px;background:var(--wk-surface);color:var(--wk-on-surface);font:inherit;font-size:13.5px;padding:9px 10px;outline:none}
.wk-meta-input:focus,.wk-meta-textarea:focus{border-color:var(--wk-primary)}
.wk-meta-textarea{min-height:94px;resize:vertical;line-height:1.6}
.wk-meta-cover{display:flex;align-items:center;gap:12px}
.wk-meta-cover__thumb{width:56px;height:80px;border-radius:4px;object-fit:cover;background:color-mix(in srgb,var(--wk-on-surface) 8%,transparent);flex:0 0 auto}
.wk-meta-status{min-height:18px;font-size:12px;line-height:1.5;color:var(--wk-on-surface-variant)}
.wk-meta-status.is-error{color:#b8322f}
.wk-meta-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:2px}
.wk-meta-btn{height:34px;padding:0 14px;border-radius:17px;border:.7px solid var(--wk-outline-variant);background:transparent;color:inherit;font:600 12px/1 var(--wk-app-font,sans-serif);cursor:pointer}
.wk-meta-btn--primary{background:var(--wk-primary);border-color:var(--wk-primary);color:var(--wk-on-primary)}
.wk-meta-btn:disabled{opacity:.55;cursor:default}
`;
  document.head.appendChild(style);
}

function splitMetaTags(value) {
  return [
    ...new Set(
      String(value || '')
        .split(/[,，、;；\s]+/)
        .map((tag) => tag.trim())
        .filter(Boolean)
    ),
  ].slice(0, 20);
}

/**
 * sheets.js 的 attachSheetPullDismiss 在 pointerdown 时对整块 panel 做 setPointerCapture，
 * 浏览器随后把 pointerup 重定向到 panel，合成的 click 目标也变成 panel——
 * 抽屉内按钮的冒泡 click 会丢失。这里在 pointerup 捕获阶段按坐标找回真实按钮，
 * 让「真实鼠标/触摸点击」仍能触发抽屉内的编辑动作（不修改 sheets.js 的共享代码）。
 */
function installMetaPointerBridge() {
  if (typeof document === 'undefined' || window.__wkMetaPointerBridge) return;
  window.__wkMetaPointerBridge = true;
  document.addEventListener(
    'pointerup',
    (event) => {
      const hit = document
        .elementFromPoint(Number(event.clientX) || 0, Number(event.clientY) || 0)
        ?.closest?.('[data-meta]');
      if (!hit || !hit.isConnected || !hit.closest('.wk-meta-form')) return;
      const last = Number(hit.__wkMetaPointerAt) || 0;
      if (Date.now() - last < 400) return;
      hit.__wkMetaPointerAt = Date.now();
      try {
        hit.click();
      } catch {}
    },
    true
  );
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function openBookMetaEditor(book, { onSaved } = {}) {
  if (!book || !isAdminSession()) return null;
  ensureBookMetaEditorStyle();
  installMetaPointerBridge();
  const initial = {
    title: String(book.title || ''),
    author: String(book.author || ''),
    summary: String(book.summary || book.description || ''),
    category: String(book.category || ''),
    tags: Array.isArray(book.tags) ? splitMetaTags(book.tags.join(',')) : [],
  };
  let pendingCover = '';
  const sheet = showJellySheet({
    code: 'DETAIL / EDIT META',
    title: `编辑《${initial.title || '未命名'}》`,
    heightFactor: 0.88,
    renderBody(body, close) {
      body.innerHTML = `
        <form class="wk-meta-form" autocomplete="off" novalidate>
          <p class="wk-sheet-hint">管理员可修改公共书库元数据；保存会发出 <code>PATCH /api/books/${esc(book.id)}</code> 并刷新书架与详情。</p>
          <div class="wk-meta-cover">
            <img class="wk-meta-cover__thumb" id="wkMetaCover" src="${book.hasCover ? coverUrl(book, 240) : ''}" alt="">
            <div style="display:flex;flex-direction:column;gap:6px;">
              <button class="wk-meta-btn" type="button" id="wkMetaPickCover">更换封面图片</button>
              <span class="wk-sheet-hint" style="font-size:10.5px;">JPG / PNG / WebP，≤ 8 MiB；不选则保留当前封面。</span>
            </div>
            <input type="file" id="wkMetaCoverFile" accept="image/png,image/jpeg,image/webp" hidden>
          </div>
          <label class="wk-meta-field"><span>书名</span><input class="wk-meta-input" id="wkMetaTitle" maxlength="120" value="${esc(initial.title)}"></label>
          <label class="wk-meta-field"><span>作者</span><input class="wk-meta-input" id="wkMetaAuthor" maxlength="80" value="${esc(initial.author)}"></label>
          <div style="display:flex;gap:10px;">
            <label class="wk-meta-field" style="flex:1;"><span>分类</span><input class="wk-meta-input" id="wkMetaCategory" maxlength="60" value="${esc(initial.category)}" placeholder="如：轻小说 / 古典"></label>
            <label class="wk-meta-field" style="flex:1.4;"><span>标签（逗号分隔）</span><input class="wk-meta-input" id="wkMetaTags" value="${esc(initial.tags.join('，'))}" placeholder="奇幻，校园"></label>
          </div>
          <label class="wk-meta-field"><span>简介</span><textarea class="wk-meta-textarea" id="wkMetaSummary" maxlength="4000">${esc(initial.summary)}</textarea></label>
          <div class="wk-meta-status" id="wkMetaStatus" role="status" aria-live="polite"></div>
          <div class="wk-meta-actions">
            <button class="wk-meta-btn" type="button" data-meta="cancel">取消</button>
            <button class="wk-meta-btn wk-meta-btn--primary" type="button" data-meta="save">保存修改</button>
          </div>
        </form>`;
      const status = body.querySelector('#wkMetaStatus');
      const setStatus = (text, kind = '') => {
        if (!status) return;
        status.textContent = text || '';
        status.classList.toggle('is-error', kind === 'error');
      };
      const coverImg = body.querySelector('#wkMetaCover');
      const coverInput = body.querySelector('#wkMetaCoverFile');
      body.querySelector('#wkMetaPickCover')?.addEventListener('click', () => coverInput?.click());
      coverInput?.addEventListener('change', async () => {
        const file = coverInput.files?.[0];
        coverInput.value = '';
        if (!file) return;
        if (file.size > 8 * 1024 * 1024) {
          setStatus('封面图片不能超过 8 MiB', 'error');
          return;
        }
        try {
          pendingCover = await readFileAsDataUrl(file);
          if (coverImg) coverImg.src = pendingCover;
          setStatus('已选择新封面，保存后生效');
        } catch (error) {
          setStatus(error?.message || '读取封面失败', 'error');
        }
      });
      const closeSheet = () => {
        try {
          close?.();
        } catch {}
      };
      body.querySelector('[data-meta="cancel"]')?.addEventListener('click', closeSheet);
      body.querySelector('[data-meta="save"]')?.addEventListener('click', async (event) => {
        const button = event.currentTarget;
        if (button.disabled) return;
        const title = String(body.querySelector('#wkMetaTitle')?.value || '').trim();
        const author = String(body.querySelector('#wkMetaAuthor')?.value || '').trim();
        const summary = String(body.querySelector('#wkMetaSummary')?.value || '').trim();
        const category = String(body.querySelector('#wkMetaCategory')?.value || '').trim();
        const tags = splitMetaTags(body.querySelector('#wkMetaTags')?.value || '');
        if (!title) {
          setStatus('书名不能为空', 'error');
          return;
        }
        const payload = {};
        if (title !== initial.title) payload.title = title;
        if (author !== initial.author) payload.author = author;
        if (summary !== initial.summary) payload.summary = summary;
        if (category !== initial.category) payload.category = category;
        if (tags.join('\u0001') !== initial.tags.join('\u0001')) payload.tags = tags;
        if (pendingCover) payload.cover = pendingCover;
        if (!Object.keys(payload).length) {
          setStatus('没有需要保存的修改');
          return;
        }
        button.disabled = true;
        setStatus('正在保存…');
        haptics.play('action');
        try {
          const response = await fetch(`/api/books/${encodeURIComponent(book.id)}`, {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
          window.__wkLastBookPatch = {
            bookId: String(book.id),
            status: response.status,
            fields: Object.keys(payload),
            book: data?.book || null,
            at: Date.now(),
          };
          setStatus('已保存，正在刷新…');
          haptics.play('success');
          window.wkToast?.('书籍信息已保存');
          closeSheet();
          try {
            await window.wkRefreshLibrary?.();
          } catch {}
          await onSaved?.(data?.book || null);
        } catch (error) {
          haptics.play('error');
          setStatus(`保存失败：${error?.message || error}`, 'error');
          window.wkToast?.(`保存失败：${error?.message || error}`, 3200);
          button.disabled = false;
        }
      });
    },
  });
  return sheet;
}

/* ---------------- FIX-P2-02：公共书离线缓存状态 / 一键缓存整本 / 清除缓存 ---------------- */
const OFFLINE_BOOK_CACHE = 'wk-offline-books-v1';

function offlineCacheSupported() {
  return typeof window !== 'undefined' && 'caches' in window && typeof caches.open === 'function';
}

function bookOfflineUrls(book) {
  const urls = [`/api/books/${book.id}/file`];
  if (book.hasCover) urls.push(coverUrl(book));
  return urls;
}

async function readBookOfflineState(book) {
  if (!offlineCacheSupported()) return { supported: false, cached: false };
  try {
    const cache = await caches.open(OFFLINE_BOOK_CACHE);
    const hit = await cache.match(`/api/books/${book.id}/file`);
    book.__wkCached = !!hit;
    return { supported: true, cached: !!hit };
  } catch {
    return { supported: false, cached: false };
  }
}

async function cacheBookOffline(book, onProgress) {
  if (!offlineCacheSupported()) throw new Error('当前浏览器不支持离线缓存');
  const cache = await caches.open(OFFLINE_BOOK_CACHE);
  const urls = bookOfflineUrls(book);
  for (let i = 0; i < urls.length; i += 1) {
    onProgress?.(`正在缓存 ${i + 1}/${urls.length}…`);
    const res = await fetch(urls[i], { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await cache.put(urls[i], res.clone());
  }
  book.__wkCached = true;
  return urls.length;
}

async function clearBookOfflineCache(book) {
  if (!offlineCacheSupported()) return 0;
  const cache = await caches.open(OFFLINE_BOOK_CACHE);
  let removed = 0;
  for (const url of bookOfflineUrls(book)) {
    if (await cache.delete(url)) removed += 1;
  }
  book.__wkCached = false;
  return removed;
}

function buildDetailPage(
  page,
  bookId,
  triggerCoverEl,
  triggerRect = null,
  triggerPreview = null,
  fromSlanted = false,
  fromLocal = null,
  fromAnchor = null
) {
  const book = pagesState.books.find((b) => b.id === bookId);
  if (!book) {
    buildSubpageHeader(page, '未找到书籍', 'DETAIL / 404');
    return;
  }
  // 普通读者详情结构：封面 Hero → 续读卡 → 简介 → 目录 → 底部双玻璃胶囊。
  // 管理写操作（换封面 / 恢复自动封面 / 分卷合订）只在管理员会话下渲染，避免空行/错位。
  const adminMode = isAdminSession();
  const allIds = pagesState.books.map((b) => b.id);
  let inShelf = isInShelf(bookId, allIds);
  const resolveFreshPctNum = () => {
    const hist = getHistory().find((h) => h && (h.bookId === bookId || h.id === bookId));
    const serverPct = typeof book.progress?.percent === 'number' ? book.progress.percent : 0;
    const serverAt = Number(book.progress?.updatedAt) || 0;
    const histPct = typeof hist?.percent === 'number' ? hist.percent : null;
    const histAt = Number(hist?.visitedAt || hist?.updatedAt) || 0;
    const chosen = histPct !== null && histAt >= serverAt ? histPct : serverPct;
    if (histPct !== null && histAt >= serverAt) {
      book.progress = { ...(book.progress || {}), percent: histPct, updatedAt: histAt };
    }
    return chosen > 0 ? Math.min(100, Math.round(chosen * 100)) : 0;
  };
  const pctNum = resolveFreshPctNum();
  const dateStr = book.addedAt ? new Date(book.addedAt).toISOString().slice(0, 10) : '—';
  const detailTags = Array.isArray(book.tags)
    ? book.tags.filter((tag) => typeof tag === 'string' && tag.trim()).slice(0, 8)
    : [];
  const detailCategory = String(book.category || '').trim();
  const detailIssues = Array.isArray(book.issues) ? book.issues.filter((item) => item && item.message) : [];
  const issueBanner = detailIssues.length
    ? `<section class="detail-issue-banner archive-registration" role="status">
        <span class="archive-code">IMPORT / NOTICES · ${detailIssues.length}</span>
        <p>导入时记录了 ${detailIssues.length} 条问题，可能影响插图或排版：</p>
        <ul>${detailIssues
          .slice(0, 4)
          .map((item) => `<li>${esc(item.message)}</li>`)
          .join('')}</ul>
      </section>`
    : '';

  buildSubpageHeader(page, '图书详情', `DETAIL / ${wkCode(book.id)}`);

  page.classList.add('has-detail-dock');
  const body = document.createElement('div');
  body.className = 'subpage-body detail-page';
  body.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover-wrap">
        ${
          book.hasCover
            ? `<button class="detail-cover-btn" id="detailCoverBtn" aria-label="查看大图"><img class="detail-cover" id="detailHeroCover" src="${esc(triggerPreview?.imgSrc || coverUrl(book, 480))}" decoding="async" alt="${esc(book.title)}"></button>`
            : renderNoCoverCard(book, 'detail', { className: 'detail-cover', attrs: 'id="detailHeroCover"' })
        }
      </div>
      <div class="detail-meta">
        <span class="wk-badge">${wkCode(book.id)}</span>
        <h2 class="detail-title" id="detailTitle">${esc(book.title)}</h2>
        <button class="detail-author-btn" id="detailAuthorBtn">
          <span id="detailAuthorName">${esc(book.author)}</span>
          <span data-arch-icon="chev-r" style="display:grid;place-items:center;"><svg></svg></span>
        </button>
        <p class="detail-sub" id="detailSubMeta">${pctNum > 0 ? `已读 ${pctNum}%` : '尚未开始'} · ${formatBytes(book.size)} · ${dateStr}</p>
        <div class="detail-tags" id="detailTags">
          ${detailTags.map((tag) => `<span class="detail-tag" data-detail-tag="${esc(tag)}">${esc(tag)}</span>`).join('')}
          ${detailCategory ? `<span class="detail-tag">${esc(detailCategory)}</span>` : '<span class="detail-tag">EPUB 档案</span><span class="detail-tag">本地自托管</span>'}
          <span class="detail-tag" id="detailStatusTag">${pctNum >= 99 ? '已读完' : pctNum > 0 ? '阅读中' : '新入库'}</span>
        </div>
      </div>
    </div>

    ${issueBanner}

    ${
      adminMode
        ? `<div class="detail-cover-actions" data-admin-only>
      <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="detailEditMetaBtn" type="button">编辑书籍信息</button>
      <button class="wk-glass-text-btn" id="detailChangeCoverBtn" type="button">更换封面</button>
      <button class="wk-glass-text-btn" id="detailRestoreCoverBtn" type="button">恢复自动封面</button>
      <span class="detail-cover-status" id="detailCoverStatus" role="status" aria-live="polite"></span>
    </div>`
        : ''
    }

    <div class="detail-cache-bar" id="detailCacheBar">
      <div class="detail-cache-bar__copy">
        <span class="archive-code">OFFLINE / CACHE</span>
        <p id="detailCacheStatus">正在检查离线缓存…</p>
      </div>
      <button class="wk-glass-text-btn" id="detailCacheBtn" type="button">缓存整本</button>
    </div>

    <div class="detail-resume archive-registration" id="detailResumeCard">
      <div>
        <span class="archive-code">ARCHIVE / PROGRESS</span>
        <p class="detail-resume__text" id="detailResumeText">${pctNum > 0 ? `当前已阅读 ${pctNum}%，点击继续上次位置` : '点击开始阅读正文'}</p>
      </div>
      <span class="archive-code" id="detailResumePct">${pctNum}% →</span>
    </div>

    <section class="detail-synopsis">
      <div class="archive-section__top">
        <span class="archive-code">01 / SYNOPSIS</span>
        <i class="archive-section__rule"></i>
        <b class="archive-section__dot"></b>
      </div>
      <h3 class="archive-section__title">作品简介</h3>
      <p class="detail-synopsis__body is-collapsed" id="synopsisText">
        ${esc(
          book.summary ||
            book.description ||
            `暂无作品简介（${book.author ? `${book.author} 著 · ` : ''}${formatBytes(book.size)}）。`
        )}
      </p>
      <button class="tool-text detail-synopsis__toggle" id="synopsisToggle">
        <span>展开全部</span>
        <svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>
      </button>
    </section>

    <section class="detail-toc-sec">
      <div class="archive-section__top">
        <span class="archive-code">02 / CONTENTS</span>
        <i class="archive-section__rule"></i>
        <b class="archive-section__dot"></b>
      </div>
      <div class="detail-toc-head">
        <h3 class="archive-section__title" style="margin:0;">章节目录 <span class="archive-code" id="detailTocCount"></span> <span class="archive-code" id="detailTocVolumes"></span></h3>
        <button class="wk-glass-text-btn" id="detailTocOrderBtn">正序</button>
      </div>
      <div class="detail-toc-list" id="detailTocList">
        <div class="detail-skel-stack" aria-label="正在加载章节目录" role="status">
          <div class="detail-skel-row"><span class="detail-skel-line" style="width:68%"></span><span class="detail-skel-code"></span></div>
          <div class="detail-skel-row"><span class="detail-skel-line" style="width:54%"></span><span class="detail-skel-code"></span></div>
          <div class="detail-skel-row"><span class="detail-skel-line" style="width:74%"></span><span class="detail-skel-code"></span></div>
          <div class="detail-skel-row"><span class="detail-skel-line" style="width:60%"></span><span class="detail-skel-code"></span></div>
          <div class="detail-skel-row"><span class="detail-skel-line" style="width:66%"></span><span class="detail-skel-code"></span></div>
          <div class="detail-skel-row"><span class="detail-skel-line" style="width:48%"></span><span class="detail-skel-code"></span></div>
        </div>
      </div>
    </section>



    <div class="detail-actions-spacer" aria-hidden="true"></div>
  `;

  const dockUnderlay = document.createElement('div');
  dockUnderlay.className = 'wk-dock-underlay wk-dock-underlay--detail';
  dockUnderlay.innerHTML = `
    <div class="detail-glass-bar">
      <button class="detail-glass-pill detail-glass-pill--secondary wenku-glass wenku-glass--pill" id="detailShelfBtn">
        <span data-arch-icon="bookmark" style="display:grid;place-items:center;"><svg></svg></span>
        <span>${inShelf ? '移出书架' : '加入书架'}</span>
      </button>
      <button class="detail-glass-pill detail-glass-pill--primary wenku-glass wenku-glass--pill" id="detailReadBtn">
        <span data-arch-icon="play" style="display:grid;place-items:center;"><svg></svg></span>
        <span>${pctNum > 0 ? '继续阅读' : '开始阅读'}</span>
      </button>
    </div>
  `;

  page.appendChild(body);
  mountDetailDockBlur(page);
  page.appendChild(dockUnderlay);
  hydrateArchiveIcons(page);

  // FIX-P2-02：真实可点标签 → 标签书单二级页（与作者页共用 tagSearch 双模）。
  body.querySelectorAll('[data-detail-tag]').forEach((tagEl) => {
    tagEl.addEventListener('click', () => {
      haptics.play('selection');
      const tag = tagEl.dataset.detailTag;
      if (tag) openSubroute(`tag/${encodeURIComponent(tag)}`);
    });
  });

  /* ---- 离线缓存控制：状态 / 一键缓存整本 / 清除缓存 ---- */
  const cacheBar = body.querySelector('#detailCacheBar');
  const cacheStatusEl = body.querySelector('#detailCacheStatus');
  const cacheBtn = body.querySelector('#detailCacheBtn');
  if (cacheBar && cacheStatusEl && cacheBtn) {
    const paintCacheState = (state) => {
      if (!state.supported) {
        cacheStatusEl.textContent = '当前浏览器不支持离线缓存，仍可在线阅读。';
        cacheBtn.hidden = true;
        return;
      }
      cacheStatusEl.textContent = state.cached ? '已缓存整本 · 可离线阅读' : '未缓存 · 阅读需要联网';
      cacheBtn.textContent = state.cached ? '清除缓存' : '缓存整本';
      cacheBtn.dataset.cached = state.cached ? '1' : '0';
    };
    const refreshCacheState = async () => {
      const state = await readBookOfflineState(book);
      paintCacheState(state);
      return state;
    };
    refreshCacheState();
    cacheBtn.addEventListener('click', async () => {
      if (cacheBtn.disabled) return;
      const cached = cacheBtn.dataset.cached === '1';
      cacheBtn.disabled = true;
      haptics.play('selection');
      try {
        if (cached) {
          const removed = await clearBookOfflineCache(book);
          window.wkToast?.(removed ? '已释放离线缓存' : '没有可清除的缓存');
        } else {
          await cacheBookOffline(book, (text) => {
            cacheStatusEl.textContent = text;
          });
          window.wkToast?.('已缓存整本，可离线阅读');
        }
      } catch (err) {
        window.wkToast?.('离线缓存失败：' + (err?.message || err), 3200);
      } finally {
        cacheBtn.disabled = false;
        refreshCacheState();
      }
    });
  }

  if (triggerCoverEl && triggerRect) {
    requestAnimationFrame(() => {
      const dstCover = body.querySelector('#detailHeroCover');
      // 详情页入场动画（wk-route-push）会带 28px/6px 位移，
      // 直接量 bbox 会把落点算偏；这里减掉当前 transform 位移，得到最终落点。
      let toRect = null;
      if (dstCover) {
        const r = dstCover.getBoundingClientRect();
        let tx = 0;
        let ty = 0;
        try {
          const t = getComputedStyle(page).transform;
          if (t && t !== 'none') {
            const m = new DOMMatrixReadOnly(t);
            tx = m.m41 || 0;
            ty = m.m42 || 0;
          }
        } catch {}
        toRect = { left: r.left - tx, top: r.top - ty, width: r.width, height: r.height };
      }
      runPaperCoverFlight({
        fromEl: triggerCoverEl,
        toEl: dstCover,
        fromRect: triggerRect,
        toRect,
        fromLocal,
        fromAnchor,
        previewData: triggerPreview,
        reverse: false,
        fromSlanted,
      });
    });
  }

  if (book.hasCover) {
    const heroImg = body.querySelector('#detailHeroCover');
    const hiSrc = coverUrl(book, 640);
    if (heroImg && heroImg.getAttribute('src') !== hiSrc) {
      const pre = new Image();
      pre.decoding = 'async';
      pre.src = hiSrc;
      const swapHi = () => {
        if (heroImg.isConnected && pre.naturalWidth > 0) heroImg.src = hiSrc;
      };
      if (typeof pre.decode === 'function') pre.decode().then(swapHi, () => {});
      else pre.addEventListener('load', swapHi, { once: true });
    }
  }

  body.querySelector('#detailCoverBtn')?.addEventListener('click', () => {
    openCoverLightbox(coverUrl(book), book.title);
  });

  /* ---- 详情页静默预热：后台提前拉取目录结构与首章进浏览器缓存，点阅读秒开 ---- */
  if (book && book.id && !book.local) {
    const warmId = encodeURIComponent(book.id);
    const localAnc = typeof getLocalAnchor === 'function' ? getLocalAnchor(book.id) : null;
    const warmCh =
      localAnc && Number.isInteger(localAnc.chapterIndex) && localAnc.chapterIndex >= 0 ? localAnc.chapterIndex : 0;
    setTimeout(() => {
      if (!body.isConnected) return;
      fetch(`/api/books/${warmId}/structure`, { cache: 'default', priority: 'low' })
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (!st || !Array.isArray(st.chapters) || !st.chapters.length) return;
          let targetCh = warmCh;
          if (!localAnc && st.chapters.length > 1) {
            const label0 = String(st.chapters[0]?.label || '').trim();
            if (/^(封面|扉页|书名页|cover|title\s*page)$/i.test(label0)) targetCh = 1;
          }
          const warmSha = typeof st.source?.sha256 === 'string' ? st.source.sha256.trim().slice(0, 12) : '';
          const warmAt = Number(st.parsedAt) || 0;
          const warmVer = [Number(st.v) || 1, warmSha, warmAt > 0 ? warmAt : ''].filter(Boolean).join('-');
          fetch(`/api/books/${warmId}/ch/${targetCh}?v=${encodeURIComponent(warmVer)}`, {
            cache: 'default',
            priority: 'low',
          }).catch(() => {});
        })
        .catch(() => {});
    }, 180);
  }

  /* ---- 封面更换 / 恢复自动封面：详情页入口（与整理弹层共用同一套上传逻辑） ---- */
  const refreshDetailCover = () => {
    const fresh = pagesState.books.find((b) => b.id === book.id) || book;
    const wrap = body.querySelector('.detail-cover-wrap');
    if (!wrap) return;
    if (!fresh.hasCover) {
      wrap.innerHTML = renderNoCoverCard(fresh, 'detail', {
        className: 'detail-cover',
        attrs: 'id="detailHeroCover"',
      });
      return;
    }
    const img = wrap.querySelector('#detailHeroCover');
    if (img && img.tagName === 'IMG') {
      const nextSrc = coverUrl(fresh, 640);
      if (img.getAttribute('src') !== nextSrc) {
        const loader = new Image();
        loader.onload = () => {
          if (img.isConnected) img.src = nextSrc;
        };
        loader.src = nextSrc;
      }
      return;
    }
    wrap.innerHTML = `<button class="detail-cover-btn" id="detailCoverBtn" aria-label="查看大图"><img class="detail-cover" id="detailHeroCover" src="${coverUrl(
      fresh,
      640
    )}" alt="${esc(fresh.title)}"></button>`;
    wrap
      .querySelector('#detailCoverBtn')
      ?.addEventListener('click', () => openCoverLightbox(coverUrl(fresh), fresh.title));
  };
  const setCoverStatus = (text, kind = '') => {
    const el = body.querySelector('#detailCoverStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'detail-cover-status' + (kind ? ` is-${kind}` : '');
  };
  const afterCoverChanged = async (evt) => {
    try {
      await window.wkRefreshLibrary?.();
    } catch {}
    const fresh = pagesState.books.find((b) => b.id === book.id) || book;
    refreshDetailCover();
    if (evt?.type === 'cover-restored') {
      const hasCover = typeof evt.hasCover === 'boolean' ? evt.hasCover : fresh.hasCover;
      setCoverStatus(hasCover ? '已恢复自动封面' : '自定义封面已移除（原书无封面）', hasCover ? 'ok' : '');
    } else {
      setCoverStatus('封面已更新', 'ok');
    }
    if (pagesState.activeTab === 'local') renderLocalTab();
    if (pagesState.activeTab === 'shelf') renderShelfTab();
    return fresh;
  };
  body.querySelector('#detailChangeCoverBtn')?.addEventListener('click', () => {
    haptics.play('selection');
    openCoverActionsSheet({ book, onChanged: afterCoverChanged });
  });
  body.querySelector('#detailRestoreCoverBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    setCoverStatus('正在恢复自动封面…');
    haptics.play('action');
    try {
      await restoreBookCover(book.id);
      const fresh = await afterCoverChanged({ type: 'cover-restored' });
      window.wkToast?.(fresh?.hasCover ? '已恢复自动封面' : '自定义封面已移除（原书无封面）');
    } catch (err) {
      const msg = err?.message || '恢复封面失败，请重试';
      setCoverStatus(msg, 'error');
      window.wkToast?.(`恢复封面失败：${msg}`);
      haptics.play('error');
    } finally {
      btn.disabled = false;
    }
  });

  /* ---- FIX-P1-04：详情页管理员编辑公共书元数据（PATCH /api/books/:id） ---- */
  const applyMetaToDetail = (fresh) => {
    if (!fresh) return;
    const titleEl = body.querySelector('#detailTitle');
    if (titleEl) titleEl.textContent = fresh.title || '';
    const authorEl = body.querySelector('#detailAuthorName');
    if (authorEl) authorEl.textContent = fresh.author || '';
    const synopsis = body.querySelector('#synopsisText');
    if (synopsis) {
      const text =
        fresh.summary ||
        fresh.description ||
        `《${fresh.title || '未命名'}》已收录于本地书库，阅读进度与批注均实时保存在本机浏览器与服务端记录中。`;
      synopsis.textContent = text;
      synopsis.classList.add('is-collapsed');
    }
    const tagsEl = body.querySelector('#detailTags');
    if (tagsEl) {
      const tags = (Array.isArray(fresh.tags) ? fresh.tags : [])
        .filter((tag) => typeof tag === 'string' && tag.trim())
        .slice(0, 8);
      const category = String(fresh.category || '').trim();
      tagsEl.innerHTML = `
        ${tags.map((tag) => `<span class="detail-tag" data-detail-tag="${esc(tag)}">${esc(tag)}</span>`).join('')}
        ${category ? `<span class="detail-tag">${esc(category)}</span>` : '<span class="detail-tag">EPUB 档案</span><span class="detail-tag">本地自托管</span>'}
        <span class="detail-tag">${pctNum >= 99 ? '已读完' : pctNum > 0 ? '阅读中' : '新入库'}</span>`;
    }
    refreshDetailCover();
  };
  body.querySelector('#detailEditMetaBtn')?.addEventListener('click', () => {
    if (!isAdminSession()) {
      window.wkToast?.('编辑公共书信息仅管理员可用');
      return;
    }
    haptics.play('selection');
    openBookMetaEditor(book, {
      onSaved: async (fresh) => {
        try {
          await window.wkRefreshLibrary?.();
        } catch {}
        applyMetaToDetail(pagesState.books.find((item) => item.id === book.id) || fresh);
        setCoverStatus('书籍信息已保存', 'ok');
        if (pagesState.activeTab === 'local') renderLocalTab();
        if (pagesState.activeTab === 'shelf') renderShelfTab();
        window.__wkLastBookPatch = { ...(window.__wkLastBookPatch || {}), detailRefreshed: true };
      },
    });
  });

  /* ---- 分卷合订：检测「第X卷 / 部」标题，复用现有系列合并 / 拆散能力 ---- */
  const seriesSecEl = body.querySelector('#detailSeriesSec');
  const seriesBodyEl = body.querySelector('#detailSeriesBody');
  const seriesCountEl = body.querySelector('#detailSeriesCount');
  const currentSeries = () => getSeries().find((s) => Array.isArray(s.bookIds) && s.bookIds.includes(book.id));
  const renderDetailSeries = () => {
    if (!seriesSecEl || !seriesBodyEl) return;
    const series = currentSeries();
    const siblings = detectVolumeSiblings(pagesState.books, book);
    const others = siblings.filter((b) => b.id !== book.id);
    if (!series && others.length < 1) {
      seriesSecEl.hidden = true;
      return;
    }
    seriesSecEl.hidden = false;
    if (series) {
      const volumes = series.bookIds.map((id) => pagesState.books.find((b) => b.id === id)).filter(Boolean);
      if (seriesCountEl) seriesCountEl.textContent = `合订本 · ${volumes.length} 卷`;
      seriesBodyEl.innerHTML = `
        <p class="detail-series__note">《${esc(series.name)}》合订本，共 ${volumes.length} 卷。拆散后各卷恢复独立书目，阅读进度与书签按原章节保留。</p>
        <div class="detail-series__list">
          ${volumes
            .map(
              (v) =>
                `<button class="detail-series__row${v.id === book.id ? ' is-current' : ''}" data-series-id="${v.id}" type="button"><span>${esc(
                  v.title
                )}</span><span class="archive-code">${wkCode(v.id)}</span></button>`
            )
            .join('')}
        </div>
        <button class="wk-glass-text-btn wk-glass-text-btn--danger" id="detailSeriesSplitBtn" type="button">拆散合订本</button>`;
    } else {
      const all = siblings.length ? siblings : [book, ...others];
      if (seriesCountEl) seriesCountEl.textContent = `检测到 ${all.length} 卷`;
      seriesBodyEl.innerHTML = `
        <p class="detail-series__note">按书名里的「第X卷 / 部」标题检测到同系列分卷，可合并为合订本；合并结果在「本地」列表与本页同步显示。</p>
        <div class="detail-series__list">
          ${all
            .map(
              (v) =>
                `<button class="detail-series__row${v.id === book.id ? ' is-current' : ''}" data-series-id="${v.id}" type="button"><span>${esc(
                  v.title
                )}</span><span class="archive-code">${wkCode(v.id)}</span></button>`
            )
            .join('')}
        </div>
        <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="detailSeriesMergeBtn" type="button">合并为合订本</button>`;
    }
    seriesBodyEl.querySelectorAll('[data-series-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.seriesId === book.id) return;
        haptics.play('selection');
        openSubroute(`detail/${btn.dataset.seriesId}`);
      });
    });
    seriesBodyEl.querySelector('#detailSeriesMergeBtn')?.addEventListener('click', async () => {
      const all = detectVolumeSiblings(pagesState.books, book);
      if (all.length < 2) return;
      haptics.play('action');
      const name = await openMergeSeriesDialog(
        all.map((b) => b.id),
        pagesState.books
      );
      if (!name) return;
      haptics.play('success');
      window.wkToast?.(`已合并为《${name}》`);
      renderDetailSeries();
      if (pagesState.activeTab === 'local') renderLocalTab();
      if (pagesState.activeTab === 'shelf') renderShelfTab();
    });
    seriesBodyEl.querySelector('#detailSeriesSplitBtn')?.addEventListener('click', () => {
      const series = currentSeries();
      if (!series) return;
      haptics.play('action');
      saveSeries(getSeries().filter((s) => s.id !== series.id));
      window.wkToast?.('已拆散合订本，各卷恢复独立书目');
      renderDetailSeries();
      if (pagesState.activeTab === 'local') renderLocalTab();
      if (pagesState.activeTab === 'shelf') renderShelfTab();
    });
  };
  renderDetailSeries();

  const syncDetailProgressDom = () => {
    if (!body.isConnected) return;
    const latest = resolveFreshPctNum();
    const subEl = body.querySelector('#detailSubMeta');
    if (subEl)
      subEl.textContent = `${latest > 0 ? `已读 ${latest}%` : '尚未开始'} · ${formatBytes(book.size)} · ${dateStr}`;
    const tagEl = body.querySelector('#detailStatusTag');
    if (tagEl) tagEl.textContent = latest >= 99 ? '已读完' : latest > 0 ? '阅读中' : '新入库';
    const resumeTextEl = body.querySelector('#detailResumeText');
    if (resumeTextEl)
      resumeTextEl.textContent = latest > 0 ? `当前已阅读 ${latest}%，点击继续上次位置` : '点击开始阅读正文';
    const resumePctEl = body.querySelector('#detailResumePct');
    if (resumePctEl) resumePctEl.textContent = `${latest}% →`;
    const readBtnLabel = page.querySelector('#detailReadBtn span:last-child');
    if (readBtnLabel) readBtnLabel.textContent = latest > 0 ? '继续阅读' : '开始阅读';
  };
  const onDetailReturn = () => {
    if (!body.isConnected) {
      window.removeEventListener('pageshow', onDetailReturn);
      document.removeEventListener('visibilitychange', onDetailVisibility);
      return;
    }
    syncDetailProgressDom();
  };
  const onDetailVisibility = () => {
    if (document.visibilityState === 'visible') onDetailReturn();
  };
  window.addEventListener('pageshow', onDetailReturn);
  document.addEventListener('visibilitychange', onDetailVisibility);

  body.querySelector('#detailAuthorBtn')?.addEventListener('click', () => {
    openSubroute(`author/${encodeURIComponent(book.author || '佚名')}`);
  });

  body.querySelector('#synopsisToggle')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const p = body.querySelector('#synopsisText');
    if (!p) return;
    haptics.play('selection');
    const wasCollapsed = p.classList.contains('is-collapsed');
    const from = p.getBoundingClientRect().height;

    // 先量展开态完整高度，再量收起态高度，用 max-height 过渡替代瞬间切换
    p.classList.remove('is-collapsed');
    const fullH = p.scrollHeight;
    p.classList.add('is-collapsed');
    const collapsedH = p.getBoundingClientRect().height;
    if (!wasCollapsed) p.classList.remove('is-collapsed');

    const to = wasCollapsed ? fullH : collapsedH;
    p.style.overflow = 'hidden';
    p.style.maxHeight = `${from}px`;
    if (wasCollapsed) p.classList.remove('is-collapsed');
    else p.classList.add('is-collapsed');
    btn.classList.toggle('is-open', wasCollapsed);
    btn.querySelector('span').textContent = wasCollapsed ? '收起' : '展开全部';

    const anim = p.animate([{ maxHeight: `${from}px` }, { maxHeight: `${Math.max(0, to)}px` }], {
      duration: 320,
      easing: 'cubic-bezier(0.18, 0.72, 0.18, 1)',
    });
    anim.onfinish = () => {
      p.style.maxHeight = '';
      p.style.overflow = '';
    };
  });

  // 简介不足 3 行时不应该出现「展开全部」
  requestAnimationFrame(() => {
    const p = body.querySelector('#synopsisText');
    const btn = body.querySelector('#synopsisToggle');
    if (!p || !btn) return;
    const collapsedH = p.getBoundingClientRect().height;
    p.classList.remove('is-collapsed');
    const expandedH = p.getBoundingClientRect().height;
    p.classList.add('is-collapsed');
    if (expandedH <= collapsedH + 1) {
      btn.hidden = true;
      p.classList.remove('is-collapsed');
    }
  });

  let tocChapters = [];
  let tocReverse = false;
  // 目录里的「第X卷 / 部」标记：用于详情页展示分卷数量（不影响章节切分）
  const DETAIL_VOLUME_RE = /^\s*(第[0-9０-９零〇一二三四五六七八九十百千万萬两兩]+[卷部]|vol(?:ume)?\.?\s*\d+)/i;
  const renderToc = () => {
    const listEl = body.querySelector('#detailTocList');
    const countEl = body.querySelector('#detailTocCount');
    const volEl = body.querySelector('#detailTocVolumes');
    if (countEl) countEl.textContent = tocChapters.length ? `${tocChapters.length} 章` : '';
    if (volEl) {
      const volumes = tocChapters.filter((ch) => DETAIL_VOLUME_RE.test(String(ch.label || ''))).length;
      volEl.textContent = volumes ? `${volumes} 卷` : '';
    }
    if (!listEl) return;
    if (!tocChapters.length) {
      listEl.innerHTML = `<div class="detail-toc-item" style="color:var(--wk-on-surface-variant);">未检出目录清单，点击右下「开始阅读」直接进入正文</div>`;
      return;
    }
    const items = tocReverse ? [...tocChapters].reverse() : tocChapters;
    listEl.innerHTML = items
      .map(
        (ch) => `
        <button class="detail-toc-item" data-ch-idx="${ch.index}" data-ch-href="${esc(ch.href || '')}" data-ch-title="${esc(ch.label || '')}">
          <span>${esc(ch.label)}</span>
          <span class="archive-code">CH.${String(ch.index + 1).padStart(2, '0')}</span>
        </button>`
      )
      .join('');
    listEl.querySelectorAll('[data-ch-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptics.play('action');
        try {
          sessionStorage.setItem('wk.pendingBookTitle', JSON.stringify({ id: book.id, title: book.title || '' }));
        } catch {}
        const hrefPart = btn.dataset.chHref ? `&href=${encodeURIComponent(btn.dataset.chHref)}` : '';
        const titlePart = btn.dataset.chTitle ? `&title=${encodeURIComponent(btn.dataset.chTitle)}` : '';
        location.href = `/read.html?id=${encodeURIComponent(book.id)}&ch=${btn.dataset.chIdx}${hrefPart}${titlePart}`;
      });
    });
  };

  // 目录：只调 GET /api/books/:id/toc（S 组契约）。失败不给“进详情就下载整本 EPUB”，
  // 而是给一个显式「手动解析目录」按钮，由用户自己决定是否回退旧 ZIP 解析。
  const setTocNotice = (html) => {
    const listEl = body.querySelector('#detailTocList');
    if (listEl) listEl.innerHTML = html;
  };
  const renderTocFallback = (message = '') => {
    setTocNotice(`<div class="detail-toc-fallback" role="status">
      <p class="detail-toc-fallback__msg">${esc(message || '目录服务暂不可用（GET /api/books/:id/toc）')}</p>
      <button type="button" class="wk-glass-text-btn" id="detailTocLegacyBtn">手动解析目录</button>
      <p class="detail-toc-fallback__hint">手动解析会下载并解包整本 EPUB，仅在目录服务不可用时使用。</p>
    </div>`);
    body.querySelector('#detailTocLegacyBtn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      haptics.play('selection');
      btn.disabled = true;
      btn.textContent = '正在下载并解析…';
      try {
        tocChapters = await parseBookChaptersFromFile(book.id);
        renderToc();
      } catch (error) {
        btn.disabled = false;
        btn.textContent = '重试手动解析';
        const msg = body.querySelector('.detail-toc-fallback__msg');
        if (msg) msg.textContent = `手动解析失败：${error?.message || String(error)}`;
      }
    });
  };

  parseBookChapters(book.id)
    .then((chapters) => {
      tocChapters = chapters;
      renderToc();
    })
    .catch((error) => {
      renderTocFallback(`${error?.message ? `目录加载失败（${error.message}）` : '目录服务暂不可用'}，可手动解析`);
    });

  body.querySelector('#detailTocOrderBtn')?.addEventListener('click', (e) => {
    haptics.play('selection');
    tocReverse = !tocReverse;
    e.currentTarget.textContent = tocReverse ? '倒序' : '正序';
    renderToc();
  });

  body.querySelector('#detailResumeCard')?.addEventListener('click', () => pagesState.onOpenReader?.(book.id));
  page.querySelector('#detailReadBtn')?.addEventListener('click', () => pagesState.onOpenReader?.(book.id));
  page.querySelector('#detailShelfBtn')?.addEventListener('click', (e) => {
    inShelf = toggleShelfBook(book.id, allIds);
    e.currentTarget.querySelector('span:last-child').textContent = inShelf ? '移出书架' : '加入书架';
    haptics.play('success');
    window.wkToast?.(inShelf ? '已加入个人书架' : '已移出个人书架');
    queueShelfSync();
    if (pagesState.activeTab === 'shelf') renderShelfTab();
  });
}

/* ---------------- 套内页：单套 3D 书架 + 加入/移出 + 收藏整套 ---------------- */

function seriesVolumeRow(book, owned, index) {
  const coverHtml = book.hasCover
    ? `<img class="novel-row__cover" src="${coverUrl(book, 240)}" alt="" loading="lazy">`
    : renderNoCoverCard(book, 'row', { className: 'novel-row__cover' });
  return `
    <article class="novel-row series-vol-row" data-vol-id="${book.id}" data-vol-idx="${index}">
      ${coverHtml}
      <div class="novel-row__body">
        <span class="archive-code">VOL ${String(index + 1).padStart(2, '0')} · ${wkCode(book.id)}</span>
        <h3 class="novel-row__title">${esc(book.title)}</h3>
        <p class="novel-row__meta">${esc(book.author)} · ${progressText(book)}</p>
      </div>
      <div class="series-vol-row__action">
        <button class="wk-glass-text-btn" type="button" data-vol-toggle="${book.id}">${owned ? '移出书架' : '加入书架'}</button>
      </div>
    </article>`;
}

function buildSeriesPage(page, scope, seriesKey) {
  const findGroup = () => {
    const groups = groupBooks(pagesState.books, getSeries()).groups;
    return groups.find((group) => String(group.key) === String(seriesKey)) || null;
  };
  const group = findGroup();
  if (!group) {
    buildSubpageHeader(page, '未找到系列', 'SERIES / 404');
    return;
  }

  buildSubpageHeader(page, group.displayTitle || group.name, `SERIES / ${group.volumeCount} VOLUMES`);
  const body = document.createElement('div');
  body.className = 'subpage-body series-detail-page';
  page.appendChild(body);

  let renderToken = 0;
  const ownedIds = () => new Set(getShelfIds().map((id) => String(id)));

  const syncCollections = () => {
    // 书架页 3D 的套卡 / k/N 与列表都基于 localStorage，立即重建背景页
    if (pagesState.activeTab === 'shelf') renderShelfTab();
  };

  const renderBody = () => {
    const token = ++renderToken;
    const fresh = findGroup() || group;
    const all = Array.isArray(fresh.books) ? fresh.books : [];
    const total = all.length || fresh.volumeCount;
    const ownedSet = ownedIds();
    const owned = all.filter((book) => ownedSet.has(String(book.id)));
    const shown = scope === 'shelf' ? owned : all;
    const allOwned = total > 0 && owned.length >= total;
    const firstBook = shown[0] || all[0] || null;

    body.innerHTML = `
      <section class="series-hero archive-registration">
        <div class="series-hero__copy">
          <span class="archive-code">SERIES / ${total} VOLUMES</span>
          <h2 class="series-hero__title">${esc(fresh.displayTitle || fresh.name)}</h2>
          <p class="series-hero__meta">已收藏 ${owned.length}/${total}${firstBook?.author ? ` · ${esc(firstBook.author)}` : ''}</p>
        </div>
        <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="seriesShelfAllBtn" type="button">${allOwned ? '取消整套' : '收藏整套'}</button>
      </section>
      ${
        shown.length
          ? `<div class="shelf-stage shelf-stage--series" id="seriesStage"></div>
             <div class="shelf-focus-bar" id="seriesFocusBar">
               <div class="shelf-focus-bar__copy">
                 <strong id="seriesFocusTitle">${esc(shown[0].title)}</strong>
                 <span id="seriesFocusMeta">${esc(shown[0].author)} · ${progressText(shown[0])}</span>
               </div>
               <div class="shelf-focus-bar__pager">
                 <button class="page-btn" id="seriesPrevBtn" data-arch-icon="chev-l" aria-label="上一本"><svg></svg></button>
                 <span class="archive-code" id="seriesPagerText">01 / ${String(shown.length).padStart(2, '0')}</span>
                 <button class="page-btn" id="seriesNextBtn" data-arch-icon="chev-r" aria-label="下一本"><svg></svg></button>
               </div>
             </div>`
          : `<div class="panel-empty archive-registration" style="margin-top:10px;">
               <p class="archive-code">SERIES / EMPTY</p>
               <h3>这套书还没有加入书架</h3>
               <p>点上方「收藏整套」把 ${total} 卷一起收进书架，或回到发现页逐本加入。</p>
             </div>`
      }
      <section class="series-vol-sec">
        <div class="archive-section__top">
          <span class="archive-code">VOLUMES / ${scope === 'shelf' ? 'ON SHELF' : 'ALL'}</span>
          <i class="archive-section__rule"></i>
          <b class="archive-section__dot"></b>
        </div>
        <h3 class="archive-section__title">分卷 · ${shown.length}/${total}</h3>
        <div class="novel-list" id="seriesVolList">
          ${
            shown.length
              ? shown
                  .map((book) => seriesVolumeRow(book, ownedSet.has(String(book.id)), Math.max(0, all.indexOf(book))))
                  .join('')
              : ''
          }
        </div>
      </section>
    `;
    hydrateArchiveIcons(body);

    // 收藏整套 / 取消整套
    body.querySelector('#seriesShelfAllBtn')?.addEventListener('click', () => {
      const ids = all.map((book) => String(book.id));
      if (allOwned) removeShelfIds(ids);
      else addShelfIds(ids);
      haptics.play('success');
      queueShelfSync();
      if (pagesState.activeTab === 'shelf') renderShelfTab();
      renderBody();
    });

    // 逐卷加入 / 移出
    body.querySelectorAll('[data-vol-toggle]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        haptics.play('success');
        toggleShelfBook(btn.dataset.volToggle);
        queueShelfSync();
        syncCollections();
        renderBody();
      });
    });

    // 卷行点击 → 详情
    body.querySelectorAll('[data-vol-id]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-vol-toggle]')) return;
        openSubroute(`detail/${row.dataset.volId}`, row.querySelector('.novel-row__cover'));
      });
    });

    // 套内 3D 书架：拖拽 / 翻页器 / 点击卷 → 详情。
    // 子页此刻还没挂进 document（openSubroute 先 build 再 append），
    // 等到下一帧 body 有真实宽度后再挂载，避免几何按 0 宽兜底、1280 下书架偏左。
    requestAnimationFrame(() => {
      if (token !== renderToken) return;
      const stageEl = body.querySelector('#seriesStage');
      if (!stageEl || !shown.length || !window.wkMountShelfStage) return;
      const titleEl = body.querySelector('#seriesFocusTitle');
      const metaEl = body.querySelector('#seriesFocusMeta');
      const pagerEl = body.querySelector('#seriesPagerText');
      const dragCtrl = window.wkMountShelfStage(stageEl, shown, {
        repeatFill: !!(getCollectionPrefs()[scope]?.repeatFill ?? true) && shown.length >= 6,
        onOpenDetail: (id, coverEl) => openSubroute(`detail/${id}`, coverEl),
        onFocusChange: (book, idx, count) => {
          if (token !== renderToken) return;
          if (titleEl) titleEl.textContent = book.title;
          if (metaEl) metaEl.textContent = `${book.author} · ${progressText(book)}`;
          if (pagerEl) pagerEl.textContent = `${String(idx + 1).padStart(2, '0')} / ${String(count).padStart(2, '0')}`;
        },
      });
      body.querySelector('#seriesPrevBtn')?.addEventListener('click', () => {
        haptics.play('shelfStep');
        dragCtrl?.stepFocus?.(-1, 420);
      });
      body.querySelector('#seriesNextBtn')?.addEventListener('click', () => {
        haptics.play('shelfStep');
        dragCtrl?.stepFocus?.(1, 420);
      });
    });
  };

  renderBody();
}

function buildAuthorPage(page, keyword, { mode = 'author' } = {}) {
  const isTag = mode === 'tag';
  buildSubpageHeader(page, keyword, isTag ? 'TAG / WORKS' : 'AUTHOR / WORKS');
  const body = document.createElement('div');
  body.className = 'subpage-body';
  page.appendChild(body);

  const render = () => {
    const blocked = blockedTagKeySet();
    const norm = (value) => normalizeTagKey(value);
    const matched = pagesState.books.filter((book) =>
      isTag ? bookTagList(book).some((tag) => norm(tag) === norm(keyword)) : String(book.author || '佚名') === keyword
    );
    const visible = matched.filter((book) => !bookTagList(book).some((tag) => blocked.has(norm(tag))));
    const hidden = matched.length - visible.length;
    body.innerHTML = `
      <div class="wk-author-works">
        <div class="wk-author-count">
          <span class="archive-code">${isTag ? 'TAG / BOOKS' : 'AUTHOR / BOOKS'}</span>
          <b>共 ${visible.length} 部作品</b>
        </div>
        ${
          hidden > 0
            ? `<button type="button" class="wk-blocked-chip" data-tag-blocked>当前书单已被标签屏蔽 · 已隐藏 ${hidden} 条</button>`
            : ''
        }
        ${
          visible.length
            ? `<div class="novel-list">${visible.map((book, index) => renderNovelRow(book, index)).join('')}</div>`
            : `<div class="panel-empty wk-panel-empty-plain">
                 <span class="wk-empty-shelf-icon" data-arch-icon="${isTag ? 'bookmark' : 'profile'}"><svg></svg></span>
                 <h3>${isTag ? '暂无该标签的作品' : '暂无该作者的其他藏书'}</h3>
               </div>`
        }
      </div>`;
    hydrateArchiveIcons(body);
    body.querySelector('[data-tag-blocked]')?.addEventListener('click', () => {
      haptics.play('selection');
      openRegionFilterSheetP2({
        scope: 'discover',
        region: 'discover',
        pane: 'blocked',
        books: pagesState.books,
        onChange: render,
      });
    });
    body.querySelectorAll('[data-book-id]').forEach((card) => {
      card.addEventListener('click', () => {
        openSubroute(`detail/${card.dataset.bookId}`, card.querySelector('.novel-row__cover'));
      });
    });
  };
  render();
}

bindStatsPagesState(pagesState);
const { buildStatsPage, openMomentsView } = createStatsPageModule({
  pagesState,
  buildSubpageHeader: (...args) => buildSubpageHeader(...args),
  formatDuration,
  openSubroute: (...args) => openSubroute(...args),
});
const { buildBookmarksPage, buildHistoryPage, buildAboutPage } = createBookmarksPageModule({
  pagesState,
  getAdminVersion: () => ADMIN_VERSION,
  attachAdminVersionFoot: (...args) => attachAdminVersionFoot(...args),
  buildSubpageHeader: (...args) => buildSubpageHeader(...args),
  wkCode,
  openSubroute: (...args) => openSubroute(...args),
});

/* ---------------- 多级子路由栈管理（Push / Pop 支持深层子页精准返回） ---------------- */

function saveNavState() {
  try {
    sessionStorage.setItem(
      'wk.navState',
      JSON.stringify({
        activeTab: pagesState.activeTab || 'discover',
        subrouteStack: Array.isArray(pagesState.subrouteStack) ? pagesState.subrouteStack.slice(-10) : [],
      })
    );
  } catch {}
}

function loadNavState() {
  try {
    const raw = sessionStorage.getItem('wk.navState');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      activeTab: ['discover', 'shelf', 'local', 'me'].includes(parsed.activeTab) ? parsed.activeTab : 'discover',
      subrouteStack: Array.isArray(parsed.subrouteStack)
        ? parsed.subrouteStack.filter((s) => typeof s === 'string' && s)
        : [],
    };
  } catch {
    return null;
  }
}

function restoreSubpageCoverVisibility(el) {
  if (!el) return;
  el.querySelectorAll('.bk-face, .bk-art-box, .bk-art, #detailHeroCover, img').forEach((node) => {
    if (node.style && node.style.visibility === 'hidden') node.style.visibility = '';
  });
}

function popSubroute(explicitCurPage = null, { syncHash = true } = {}) {
  cancelActivePaperFlight();
  unlockFlightInput();
  const host = document.getElementById('subpageHost');
  const allPages = host ? [...host.querySelectorAll('.subpage:not(.is-leaving):not(.is-closing)')] : [];
  const curPage =
    (explicitCurPage && explicitCurPage.isConnected && !explicitCurPage.classList.contains('is-closing')
      ? explicitCurPage
      : allPages[allPages.length - 1]) || null;

  if (pagesState.subrouteStack.length > 1) {
    pagesState.subrouteStack.pop();
    const prevRoute = pagesState.subrouteStack[pagesState.subrouteStack.length - 1];
    const prevEl = allPages.length >= 2 ? allPages[allPages.length - 2] : null;
    if (prevRoute && prevEl && prevEl !== curPage) {
      prevEl.hidden = false;
      restoreSubpageCoverVisibility(prevEl);
      pagesState.currentSubroute = prevRoute;
      pagesState.lastTriggerCoverEl = null;
      pagesState.lastFromSlanted = false;
      pagesState.lastTriggerLocal = null;
      pagesState.lastTriggerAnchor = null;
      saveNavState();
      if (syncHash) {
        try {
          history.replaceState(null, '', '#' + prevRoute);
        } catch {}
      }
      if (curPage) {
        curPage.classList.add('is-closing');
        playSubpageExit(curPage, { onDone: () => curPage.remove() });
      }
      return;
    }
    if (prevRoute) {
      pagesState.subrouteStack.pop();
      saveNavState();
      openSubroute(prevRoute, null, { replace: true });
      return;
    }
  }
  if (pagesState.currentSubroute?.startsWith('series/shelf/')) {
    pagesState.activeTab = 'shelf';
  }
  if (syncHash && location.hash && location.hash !== '#' + pagesState.activeTab) {
    try {
      history.replaceState(null, '', '#' + pagesState.activeTab);
    } catch {}
  }
  closeSubroute();
}

function buildSubpageHeader(page, title, codeText, rightHtml = '') {
  const header = document.createElement('header');
  header.className = 'archive-header-bar';
  header.innerHTML = `
    <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-back data-arch-icon="chev-l" aria-label="返回">
      <svg><use href="#i-chev-l"/></svg>
    </button>
    <div class="archive-header-bar__copy">
      <h1 class="archive-route-title">${esc(title)}</h1>
      <span class="archive-code">${esc(codeText)}</span>
    </div>
    <div style="min-width:40px;display:flex;justify-content:flex-end;">${rightHtml}</div>
  `;
  header.querySelector('[data-back]').addEventListener('click', () => {
    haptics.play('action');
    popSubroute(page);
  });
  page.appendChild(header);
}

export function openSubroute(route, triggerCoverEl = null, { replace = false } = {}) {
  const host = document.getElementById('subpageHost');
  if (!host) return;

  let triggerRect = null;
  let triggerLocal = null;
  let triggerAnchor = null;
  let triggerPreview = null;
  let triggerSlanted = false;
  if (route.startsWith('detail/') && triggerCoverEl) {
    // FIX-P0-02：起飞/返程统一按整张 `.bk-face` 计几何（bbox 与复原后的聚焦封面严格一致）。
    const box = coverFlightBox(triggerCoverEl);
    if (box) {
      triggerRect = box.rect;
      triggerLocal = box.local;
      triggerAnchor = box.anchor;
      const artEl = triggerCoverEl.querySelector?.('.bk-art') || box.el.querySelector?.('.bk-art') || null;
      const imgEl =
        (triggerCoverEl.tagName === 'IMG' ? triggerCoverEl : null) ||
        triggerCoverEl.querySelector?.('img') ||
        box.el.querySelector?.('img') ||
        null;
      const cardEl = triggerCoverEl.closest?.('.grid-tile, .novel-row, .bk') || null;
      const rawBg = artEl?.style?.backgroundImage || triggerCoverEl.style?.backgroundImage || '';
      const bgUrlMatch = rawBg.match(/url\(["']?([^"')]+)["']?\)/);
      triggerPreview = {
        bg: rawBg,
        imgSrc:
          imgEl?.currentSrc ||
          imgEl?.getAttribute?.('src') ||
          triggerCoverEl.getAttribute?.('src') ||
          artEl?.dataset?.coverUrl ||
          artEl?.getAttribute?.('src') ||
          bgUrlMatch?.[1] ||
          '',
        imgEl: imgEl && imgEl.complete && imgEl.naturalWidth > 0 ? imgEl : null,
        title:
          triggerCoverEl.querySelector?.('.bk-art-fallback strong')?.textContent ||
          box.el.querySelector?.('.wk-accent-card__title')?.textContent ||
          triggerCoverEl.querySelector?.('.bk-face-title')?.textContent ||
          cardEl?.querySelector?.('.grid-tile__title, .novel-row__title, .bk-title')?.textContent ||
          '',
      };
      triggerSlanted = box.slanted;
    }
  }

  if (!pagesState.subrouteStack.length) {
    const savedNav = loadNavState();
    if (savedNav && savedNav.subrouteStack.length) {
      const idx = savedNav.subrouteStack.lastIndexOf(route);
      if (idx >= 0) {
        pagesState.activeTab = savedNav.activeTab;
        pagesState.subrouteStack = savedNav.subrouteStack.slice(0, idx + 1);
      }
    }
  }
  pagesState.currentSubroute = route;
  if (replace) {
    if (pagesState.subrouteStack[pagesState.subrouteStack.length - 1] !== route) {
      pagesState.subrouteStack.push(route);
    }
    history.replaceState(null, '', '#' + route);
  } else {
    if (pagesState.subrouteStack[pagesState.subrouteStack.length - 1] !== route) {
      pagesState.subrouteStack.push(route);
    }
    if (location.hash !== '#' + route) history.pushState(null, '', '#' + route);
  }
  saveNavState();

  const page = document.createElement('section');
  page.className = 'subpage archive-atmosphere';
  page.dataset.route = route;
  page.innerHTML = `
    <div class="archive-backdrop" aria-hidden="true">
      <span class="archive-cross archive-cross--l"></span>
      <span class="archive-cross archive-cross--r"></span>
    </div>`;

  const pushNext = (nextRoute) => openSubroute(nextRoute);

  const makeSettingsBody = (title, code, renderer) => {
    buildSubpageHeader(page, title, code);
    const body = document.createElement('div');
    body.className = 'subpage-body';
    renderer(body);
    page.appendChild(body);
  };

  if (route === 'palette') {
    makeSettingsBody('主题配色', 'APPEARANCE / MONET', (b) => {
      renderPaletteView(b);
      enhancePaletteView(b);
    });
  } else if (route === 'settings') {
    makeSettingsBody('设置', 'SYSTEM / PREFERENCES', (b) => {
      renderSettingsHub(b, { pushRoute: pushNext });
    });
  } else if (route === 'settings/usage') {
    makeSettingsBody('使用方式', 'SYSTEM / USAGE', (b) => renderUsageSettings(b));
  } else if (route === 'settings/reading') {
    makeSettingsBody('阅读与外观', 'SYSTEM / READING', (b) => renderReadingSettings(b, { pushRoute: pushNext }));
  } else if (route === 'settings/fonts') {
    makeSettingsBody('字体设置', 'SYSTEM / FONTS', (b) => renderFontSettings(b));
  } else if (route === 'settings/effects') {
    makeSettingsBody('性能与动效', 'SYSTEM / EFFECTS', (b) => renderEffectsSettings(b, { pushRoute: pushNext }));
  } else if (route === 'settings/low-perf') {
    makeSettingsBody('低性能设备模式', 'SYSTEM / PERFORMANCE', (b) => renderLowPerfSettings(b));
  } else if (route === 'settings/haptics') {
    makeSettingsBody('触感反馈', 'SYSTEM / HAPTICS', (b) => renderHapticSettings(b));
  } else if (route === 'settings/storage') {
    makeSettingsBody('数据与存储', 'SYSTEM / STORAGE', (b) => renderStorageSettings(b, { pushRoute: pushNext }));
  } else if (route === 'settings/backup') {
    makeSettingsBody('备份与恢复', 'SYSTEM / BACKUP', (b) =>
      renderBackupSettings(b, {
        onRestored: () => {
          renderShelfTab();
          renderLocalTab();
          renderMeTab();
        },
      })
    );
  } else if (route.startsWith('series/')) {
    const rest = route.slice('series/'.length);
    const slash = rest.indexOf('/');
    const scope = slash >= 0 ? rest.slice(0, slash) : 'discover';
    let seriesKey = slash >= 0 ? rest.slice(slash + 1) : rest;
    try {
      seriesKey = decodeURIComponent(seriesKey);
    } catch {}
    pagesState.lastTriggerCoverEl = null;
    pagesState.lastFromSlanted = false;
    buildSeriesPage(page, scope === 'shelf' ? 'shelf' : 'discover', seriesKey);
  } else if (route.startsWith('detail/')) {
    const id = route.slice('detail/'.length);
    pagesState.lastTriggerCoverEl = triggerCoverEl || null;
    pagesState.lastFromSlanted = triggerSlanted;
    pagesState.lastTriggerLocal = triggerLocal;
    pagesState.lastTriggerAnchor = triggerAnchor;
    buildDetailPage(page, id, triggerCoverEl, triggerRect, triggerPreview, triggerSlanted, triggerLocal, triggerAnchor);
  } else if (route.startsWith('author/')) {
    const name = decodeURIComponent(route.slice('author/'.length));
    pagesState.lastTriggerCoverEl = null;
    buildAuthorPage(page, name);
  } else if (route.startsWith('tag/')) {
    // FIX-P2-02：详情页真实标签 → 标签书单（作者页 tagSearch: true 双模复用）
    const tag = decodeURIComponent(route.slice('tag/'.length));
    pagesState.lastTriggerCoverEl = null;
    buildAuthorPage(page, tag, { mode: 'tag' });
  } else if (route === 'stats') {
    pagesState.lastTriggerCoverEl = null;
    buildStatsPage(page);
  } else if (route === 'bookmarks') {
    pagesState.lastTriggerCoverEl = null;
    buildBookmarksPage(page);
  } else if (route === 'moments') {
    // 阅读纪念是弹层而非整页：不创建子页，保留主壳可见。
    pagesState.lastTriggerCoverEl = null;
    openMomentsView('auto');
    if (location.hash === '#moments') history.replaceState(null, '', '#me');
    return;
  } else if (route === 'history') {
    pagesState.lastTriggerCoverEl = null;
    buildHistoryPage(page);
  } else if (route === 'about') {
    pagesState.lastTriggerCoverEl = null;
    buildAboutPage(page);
  } else if (route === 'admin') {
    pagesState.lastTriggerCoverEl = null;
    buildAdminPage(page);
  } else {
    return;
  }

  document.querySelector('.app')?.setAttribute('hidden', '');
  if (!route.startsWith('detail/')) {
    pagesState.lastTriggerLocal = null;
    pagesState.lastTriggerAnchor = null;
  }
  const prevPages = [...host.querySelectorAll('.subpage')];
  const prevPage = prevPages[prevPages.length - 1] || null;
  if (!prevPage) host.innerHTML = '';
  else if (!replace)
    prevPages.forEach((p) => {
      p.hidden = true;
    });
  host.appendChild(page);
  hydrateArchiveIcons(page);
  applyAdminGate(page);
  runArchiveParts(page);
  runLoadedContentSequence(page);
  observeCoverArrival(page);
  // 压栈进入子页时保留底层页面（与云同步一致），直接滑入新子页；replace 模式才替换旧页
  if (prevPage && replace) playSubpageSwap(prevPage, page);
  else playSubpageEnter(page);
  requestAnimationFrame(() => window.wkSyncSegs?.(page));
}

/** 回到主壳 / 详情页时不再自动全屏弹「阅读纪念」；只在阅读器真实书尾由 bridge 揭幕，主壳保持不打断。 */
const momentCheckAt = 0;
const momentCheckInFlight = false;
function maybeCheckReadingMoment(reason = '') {
  // 保留函数以兼容旧调用点；自动 pending 弹层已停用，避免启动/回主壳被全屏遮挡。
  return;
}

export function closeSubroute() {
  cancelActivePaperFlight();
  unlockFlightInput();
  const host = document.getElementById('subpageHost');
  const all = host ? [...host.querySelectorAll('.subpage:not(.is-closing)')] : [];
  const cur = all.length ? all[all.length - 1] : null;
  if (all.length > 1) {
    all.slice(0, -1).forEach((stale) => stale.remove());
  }
  if (!cur && host) {
    // 兜底：若只剩遗留的 is-closing 节点（例如转场被快速返回打断），强制清空避免卡死遮屏
    host.querySelectorAll('.subpage').forEach((stale) => stale.remove());
  }
  const wasDetail = pagesState.currentSubroute?.startsWith('detail/');
  const triggerEl = pagesState.lastTriggerCoverEl;
  const fromSlanted = pagesState.lastFromSlanted;
  const triggerLocal = pagesState.lastTriggerLocal;
  const triggerAnchor = pagesState.lastTriggerAnchor;

  let heroCover = null;
  let heroRect = null;
  let heroPreview = null;
  if (wasDetail && cur) {
    heroCover = cur.querySelector('#detailHeroCover');
    const hr = heroCover?.getBoundingClientRect();
    if (hr?.width) {
      heroRect = { left: hr.left, top: hr.top, width: hr.width, height: hr.height };
      heroPreview = {
        bg: heroCover.style?.backgroundImage || '',
        imgSrc: heroCover.getAttribute?.('src') || '',
      };
    }
  }

  pagesState.currentSubroute = null;
  pagesState.subrouteStack = [];
  saveNavState();
  document.querySelector('.app')?.removeAttribute('hidden');
  enforceActiveTabVisibility();
  window.wkDock?.setActive?.(pagesState.activeTab, { animate: false });
  if (!cur) {
    if (pagesState.activeTab === 'discover') requestAnimationFrame(() => window.wkRelayoutDiscover?.());
    return;
  }

  const refreshActiveTabAfterClose = () => {
    if (pagesState.activeTab === 'me') renderMeTab();
    else if (pagesState.activeTab === 'shelf') renderShelfTab();
    else if (pagesState.activeTab === 'local') renderLocalTab();
    else if (pagesState.activeTab === 'discover') requestAnimationFrame(() => window.wkRelayoutDiscover?.());
  };
  let startedReturnFlight = false;
  if (wasDetail && heroRect && triggerEl?.isConnected) {
    const box = coverFlightBox(triggerEl);
    if (box) {
      const { tx, ty } = readTranslateOffset(document.querySelector('.app'));
      const toRect = {
        left: box.rect.left - tx,
        top: box.rect.top - ty,
        width: box.rect.width,
        height: box.rect.height,
      };
      const ctrl = runPaperCoverFlight({
        fromEl: heroCover,
        toEl: box.el,
        fromRect: heroRect,
        toRect,
        toLocal: box.local || triggerLocal,
        toAnchor: box.anchor || triggerAnchor,
        previewData: heroPreview,
        reverse: true,
        fromSlanted,
        onDone: refreshActiveTabAfterClose,
      });
      startedReturnFlight = !!ctrl;
    }
  }
  pagesState.lastTriggerCoverEl = null;
  pagesState.lastFromSlanted = false;
  pagesState.lastTriggerLocal = null;
  pagesState.lastTriggerAnchor = null;

  // 退场：整页右移 (10,-4)，不淡出；结束后移除
  cur.classList.add('is-closing');
  playSubpageExit(cur, { onDone: () => cur.remove() });

  if (!startedReturnFlight) refreshActiveTabAfterClose();
  // 离开阅读器 / 详情回到主壳：检测是否有新的阅读纪念待揭幕。
  maybeCheckReadingMoment('close-subroute');
}

let entryRefreshBound = false;
let entryBootAt = 0;
let entryLastRefreshAt = 0;
/** 从阅读器/详情返回时（含 bfcache 恢复）刷新书库进度、书架、统计与当前子页 */
async function maybeRefreshAfterReader(reason = '') {
  if (Date.now() - entryLastRefreshAt < 800) return; // 节流：pageshow + visibilitychange 可能同时触发
  let exitAt = 0;
  try {
    exitAt = JSON.parse(localStorage.getItem('wk.lastReaderExit') || '{}').at || 0;
  } catch {}
  if (!exitAt || exitAt <= Math.max(entryBootAt, entryLastRefreshAt)) return;
  entryLastRefreshAt = Date.now();
  try {
    const pending = window.wkRefreshLibrary?.();
    if (pending && typeof pending.then === 'function') await pending;
  } catch {}
  try {
    if (localUiController && typeof localUiController.refresh === 'function') {
      await localUiController.refresh();
    }
    if (pagesState.activeTab === 'local') {
      window.wkLocalDual3d?.refresh?.();
    }
  } catch {}
  // bfcache 恢复时当前详情/统计/书签子页仍是旧 DOM：保留子页栈，仅原地刷新顶层子页
  const route = pagesState.currentSubroute;
  if (route && /^(detail\/|series\/|stats$|bookmarks$|history$|author\/)/.test(route)) {
    const prevStack = pagesState.subrouteStack.slice();
    const host = document.getElementById('subpageHost');
    const pages = host ? [...host.querySelectorAll('.subpage:not(.is-closing)')] : [];
    const topEl = pages.length ? pages[pages.length - 1] : null;
    if (topEl) topEl.remove();
    pagesState.currentSubroute = null;
    pagesState.subrouteStack = prevStack.length ? prevStack.slice(0, -1) : [];
    openSubroute(route, null, { replace: true });
    if (prevStack.length) {
      pagesState.subrouteStack = prevStack;
      saveNavState();
    }
  }
  maybeCheckReadingMoment('reader-return');
}
function bindEntryRefresh() {
  if (entryRefreshBound) return;
  entryRefreshBound = true;
  entryBootAt = Date.now();
  window.addEventListener('pageshow', (e) => {
    // bfcache 恢复时内存里的 books.progress / 统计 / 书签都是旧值，需要重新拉书库
    maybeRefreshAfterReader(e.persisted ? 'bfcache' : 'pageshow');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') maybeRefreshAfterReader('visible');
  });
}

const { enhancePaletteView } = createColorPickerModule({
  toast: (msg) => window.wkToast?.(msg),
});

export function initPages({ books, onOpenReader }) {
  // FIX-P2-02 一次性迁移：shelfMin/Max 旧默认 4/12 → 新默认 1/10（范围 1–100）。
  try {
    if (!localStorage.getItem('wk.p2c.iaV1')) {
      const cp = getCollectionPrefs();
      const legacy = (pref) => Number(pref?.shelfMin) === 4 && Number(pref?.shelfMax) === 12;
      const patch = {};
      for (const scope of ['discover', 'shelf', 'local']) {
        if (legacy(cp[scope])) patch[scope] = { shelfMin: 1, shelfMax: 10 };
      }
      if (Object.keys(patch).length) saveCollectionPrefs(patch);
      localStorage.setItem('wk.p2c.iaV1', '1');
    }
  } catch {}
  pagesState.books = books || [];
  // FIX-P1-06：缓存真实书库（含 progress），设置页 / 纪念账本传入 books: [] 时回读。
  try {
    cacheLibraryBooks(pagesState.books);
  } catch {}
  // P5 验收 / 调试钩子（只读真实 store，供隐私红线与图表数据核对）。
  window.__wkP5 = {
    exportBackupPayload,
    getStats,
    getStatsRange,
    getStatsView,
    getTouchMap,
    getTouchSnapshot,
    libraryBookmarks,
    buildStatsModel,
    isStatsRoute: () => pagesState.currentSubroute === 'stats',
  };
  // 启动时先把已缓存的管理员状态套到静态入口（导入菜单等），会话请求返回后再刷新。
  applyAdminGate(document);
  // 每次进站按当前书库清理失效的本地数据（历史/书签/锚点/统计/系列）
  try {
    pruneMissingBookData(pagesState.books.map((b) => b.id));
  } catch {}
  bindEntryRefresh();
  bindProfileSyncUi();
  // 已绑定设备：启动即拉取服务端书架/历史并与本地合并（失败静默，由同步卡状态反馈）。
  if (profileSync.hasCachedBinding()) {
    profileSync.syncShelfAndHistory().catch(() => {});
  }
  if (onOpenReader) pagesState.onOpenReader = onOpenReader;
  syncTopActions(pagesState.activeTab);
  if (pagesState.activeTab === 'shelf') renderShelfTab();
  if (pagesState.activeTab === 'local') renderLocalTab();
  if (pagesState.activeTab === 'me') renderMeTab();
  setTimeout(() => maybeCheckReadingMoment('boot'), 1600);
}

export function enforceActiveTabVisibility() {
  const map = {
    discover: document.getElementById('tabDiscover'),
    shelf: document.getElementById('tabShelf'),
    local: document.getElementById('tabLocal'),
    me: document.getElementById('tabMe'),
  };
  const searchOpen = !!window.wkInlineSearch?.isOpen;
  for (const [name, el] of Object.entries(map)) {
    if (!el) continue;
    el.hidden = searchOpen || name !== pagesState.activeTab;
  }
}

function closeAllOpenOverlays() {
  document.querySelectorAll('.wk-modal-backdrop, .wk-sheet-backdrop, .wk-p2-sheet-backdrop').forEach((n) => n.remove());
  document.body.classList.remove('wk-modal-open');
}

export function switchMainTab(tabName, { animate = true } = {}) {
  closeAllOpenOverlays();
  const stageContainer = document.getElementById('tabStage');
  cancelArchivePlaneTransition(stageContainer);

  const prevTab = pagesState.activeTab;
  const oldScrollY = window.scrollY || 0;
  if (prevTab && prevTab !== tabName) {
    pagesState.tabScrollY[prevTab] = oldScrollY;
  }
  pagesState.activeTab = tabName;
  if (pagesState.currentSubroute) closeSubroute();
  saveNavState();

  const tabMap = {
    discover: document.getElementById('tabDiscover'),
    shelf: document.getElementById('tabShelf'),
    local: document.getElementById('tabLocal'),
    me: document.getElementById('tabMe'),
  };
  const prevEl = tabMap[prevTab];
  const nextEl = tabMap[tabName];

  const mh = TAB_MASTHEAD[tabName] || TAB_MASTHEAD.discover;
  const mhTitle = document.getElementById('mastheadTitle');
  const mhCode = document.getElementById('mastheadCode');
  const themeBtn = document.getElementById('themeBtn');
  if (mhTitle) mhTitle.textContent = mh.title;
  if (mhCode) mhCode.textContent = mh.code;
  if (themeBtn) themeBtn.hidden = !mh.brand;
  const mastheadEl = document.getElementById('topbarMasthead');
  if (mastheadEl && animate && prevTab !== tabName) {
    mastheadEl.classList.remove('is-animating');
    void mastheadEl.offsetWidth;
    mastheadEl.classList.add('is-animating');
  }
  syncTopActions(tabName);

  // 可靠性优先：切 Tab 立即隐藏旧页，不做“旧页留场”转场。
  // 旧实现 keepPrevDuringAnim 在快速连点/转场异常时会把旧 Tab 留在 DOM 下方，造成两页重叠。
  const keepPrevDuringAnim = false;
  for (const [, el] of Object.entries(tabMap)) {
    if (!el) continue;
    if (el === nextEl) el.hidden = false;
    else if (keepPrevDuringAnim && el === prevEl) el.hidden = false;
    else el.hidden = true;
  }

  // 先让 nextEl 可见，再渲染和计算宽度（修复 clientWidth=0 与滑块宽度=0 Bug）
  if (tabName === 'shelf') renderShelfTab();
  else if (tabName === 'local') renderLocalTab();
  else if (tabName === 'me') renderMeTab();
  else window.wkRelayoutDiscover?.();

  const targetScrollY = pagesState.tabScrollY[tabName] || 0;
  if (oldScrollY !== targetScrollY) {
    window.scrollTo(0, targetScrollY);
  }

  window.wkDock?.setActive(tabName, { animate });

  const direction = TAB_ORDER.indexOf(tabName) >= TAB_ORDER.indexOf(prevTab) ? 1 : -1;
  if (keepPrevDuringAnim) {
    runArchivePlaneTransition({
      container: stageContainer,
      incoming: nextEl,
      outgoing: prevEl,
      direction,
      outgoingOffsetY: targetScrollY - oldScrollY,
      onComplete: enforceActiveTabVisibility,
    });
  } else {
    enforceActiveTabVisibility();
  }

  if (nextEl) {
    hydrateArchiveIcons(nextEl);
    observeCoverArrival(nextEl);
    window.wkSyncSegs?.(nextEl);
    if (animate) {
      const reduced =
        document.documentElement.classList.contains('wk-reduce-motion') ||
        !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (!reduced && prevTab !== tabName && typeof nextEl.animate === 'function') {
        nextEl.__wkTabAnim?.cancel?.();
        const anim = nextEl.animate(
          [
            { opacity: 0, transform: `translate3d(${direction * 18}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: 280, easing: 'cubic-bezier(0.18, 0.72, 0.18, 1)', fill: 'none' }
        );
        nextEl.__wkTabAnim = anim;
        anim.finished
          .catch(() => {})
          .finally(() => {
            if (nextEl.__wkTabAnim === anim) nextEl.__wkTabAnim = null;
          });
      }
      runArchiveParts(nextEl);
      if (tabName === 'me') {
        runLoadedContentSequence(nextEl, '.me-identity, .feature-entry');
      } else if (tabName !== 'discover') {
        runLoadedContentSequence(nextEl);
      }
    }
  }
}

window.addEventListener('wk:prefs-change', () => {
  syncTopActions(pagesState.activeTab);
  if (pagesState.activeTab === 'shelf') renderShelfTab();
  else if (pagesState.activeTab === 'local') renderLocalTab();
  else if (pagesState.activeTab === 'me') renderMeTab();
  refreshSettingsHubIfMounted();
});

function refreshSettingsHubIfMounted() {
  const settingsPage = document.querySelector('#subpageHost .subpage[data-route="settings"] .subpage-body');
  if (settingsPage) {
    settingsPage.innerHTML = '';
    renderSettingsHub(settingsPage, { pushRoute: (nextRoute) => openSubroute(nextRoute) });
    hydrateArchiveIcons(settingsPage);
  }
}
window.addEventListener('wk:theme-change', refreshSettingsHubIfMounted);

window.addEventListener('hashchange', () => {
  closeAllOpenOverlays();
  const h = location.hash.replace(/^#/, '');
  if (!h || h === 'discover' || h === 'shelf' || h === 'local' || h === 'me') {
    const hasSubpage = Boolean(pagesState.currentSubroute || document.querySelector('#subpageHost .subpage'));
    if (hasSubpage) closeSubroute();
    if (h && ['discover', 'shelf', 'local', 'me'].includes(h)) switchMainTab(h);
    return;
  }
  if (h === pagesState.currentSubroute) return;
  const stackIdx = pagesState.subrouteStack.lastIndexOf(h);
  if (stackIdx >= 0 && stackIdx < pagesState.subrouteStack.length - 1) {
    // 系统返回键回退到栈中已有子页：逐级弹出而非重复压栈
    while (pagesState.subrouteStack.length - 1 > stackIdx) {
      popSubroute(null, { syncHash: false });
    }
    return;
  }
  openSubroute(h);
});

window.wkNavigate = (target) => {
  if (['discover', 'shelf', 'local', 'me'].includes(target)) {
    history.replaceState(null, '', '#' + target);
    switchMainTab(target);
  } else {
    openSubroute(target);
  }
};
window.wkOpenDetail = (bookId, coverEl) => openSubroute(`detail/${bookId}`, coverEl);

// 启动请求一次管理员会话：缓存 window.__wkAdmin，后续登录 / 退出再 refreshAdmin()。
// 游客（远程无 ADMIN_TOKEN）返回 {admin:false}，不产生 console 错误。
refreshAdmin().catch(() => {});

/* ================================================================== */
/* FIX-P1-06：阅读器页内的书尾纪念桥                                    */
/*                                                                     */
/* reader.js 静态 import 本模块的 attachSheetPullDismiss，所以 pages.js  */
/* 在 read.html 里同样会执行。这里监听 store.js 在合卷瞬间（recordHistory */
/* percent ≥ 99.5% → bookMeta.completedAt）派发的 wk:book-completed，   */
/* 立即在阅读器页揭幕 Canvas2D 纪念礼花，而不是等用户回到主壳。          */
/* ================================================================== */
function installReaderCompletionBridge() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (!/\/read\.html$/i.test(location.pathname)) return null;
  if (window.__wkReaderCompletionBridgeInstalled) return window.wkReaderMomentBridge || null;
  window.__wkReaderCompletionBridgeInstalled = true;
  let lastBookId = '';
  let lastAt = 0;
  const currentBookId = () => {
    try {
      const params = new URLSearchParams(location.search);
      return String(params.get('id') || '').trim();
    } catch {
      return '';
    }
  };
  const resolveBook = async (bookId) => {
    const history = getHistory().find((item) => String(item.bookId) === bookId);
    const isPrivate = /^(local|series)[:-]/i.test(bookId);
    const fallback = {
      id: bookId,
      title: history?.title || '这本书',
      author: history?.author || '佚名',
      hasCover: !isPrivate && /^[0-9a-f-]{8,64}$/i.test(bookId),
      progress: { percent: 1 },
    };
    if (isPrivate) return fallback;
    try {
      const response = await fetch(`/api/books/${encodeURIComponent(bookId)}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (response.ok) {
        const data = await response.json();
        if (data && data.id) return { ...fallback, ...data, progress: { percent: 1 } };
      }
    } catch {
      /* 离线/失败时用历史记录里的书名作者兜底 */
    }
    return fallback;
  };
  const trigger = async ({ bookId = '', source = 'event' } = {}) => {
    const id = String(bookId || currentBookId());
    if (!id) return null;
    if (id === lastBookId && Date.now() - lastAt < 1200) return null;
    lastBookId = id;
    lastAt = Date.now();
    try {
      const book = await resolveBook(id);
      const mod = await import('./reading-moment.js');
      const moment = await mod.showCompletionMoment({ book });
      window.__wkReaderMoment = {
        bookId: id,
        source,
        shown: !!moment,
        momentId: moment?.id || null,
        at: Date.now(),
      };
      return moment;
    } catch (error) {
      window.__wkReaderMoment = {
        bookId: id,
        source,
        shown: false,
        error: String(error?.message || error),
        at: Date.now(),
      };
      return null;
    }
  };
  const boot = () => {
    window.addEventListener('wk:book-completed', (event) => {
      trigger({ bookId: event?.detail?.bookId || '', source: 'book-end' }).catch(() => {});
    });
    // 不再在进入阅读器时补弹：旧书已读完的纪念弹层会遮住插图查看器/翻页手势。
    // 仅在本次真实发生书尾完成事件时揭幕。
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
  const api = { trigger, currentBookId, installedAt: Date.now() };
  window.wkReaderMomentBridge = api;
  return api;
}
installReaderCompletionBridge();
