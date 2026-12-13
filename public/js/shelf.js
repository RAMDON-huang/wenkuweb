import { esc, pad2, pad3, wkCode, clamp, mod, shelfCoverUrl } from './shelf/shared.js';
import {
  SHELF_GEOMETRY,
  geometry,
  archiveSpineRuns,
  fallbackCoverMarkup,
  createBookDom,
  syncBookGeom,
  fitSpineTitles,
  ensureFloorSvg,
  refreshFloorGradient,
  syncCoverArt,
  coverThrottle,
  layoutBooksInStage,
  populateStage,
} from './shelf/geometry.js';
import {
  SHELF_PHYSICS,
  SHELF_EASE,
  WHEEL_IDLE_MS,
  VELOCITY_WINDOW_MS,
  MIN_FLING_VEL,
  BOUND_RUBBER_SLOTS,
  rubberBand,
  computeReleaseVelocity,
  decayReleaseVelocity,
  createShelfSimulation,
} from './shelf/physics.js';
import { createInlineSearchModule } from './shelf/search.js';
import { createImporterModule } from './shelf/importer.js';

export {
  SHELF_GEOMETRY,
  geometry,
  archiveSpineRuns,
  refreshFloorGradient,
  SHELF_PHYSICS,
  rubberBand,
  computeReleaseVelocity,
  decayReleaseVelocity,
  createShelfSimulation,
};

import {
  initPages,
  switchMainTab,
  getActiveTabElement,
  enforceActiveTabVisibility,
  scrollActiveTabToTop,
  openSubroute,
  renderNoCoverCard,
  renderRegionToolbarHtml,
  bindRegionToolbarActions,
  filterRegionBooks,
  countBlockedHidden,
  regionRankLabel,
  gridDensityClassP2,
  getBlockedTags,
  openRegionFilterSheetP2,
  openCollectionViewSheetP2,
} from './pages.js';
import {
  attachSheetPullDismiss,
  openDiscoveryFilterSheet,
  openCollectionViewSheet,
  gridColumnsClass,
  coverUrl,
  getCategoryLabel,
  openTxtChapterSheet,
  TXT_DEFAULT_CHAPTER_RULE,
  TXT_DEFAULT_VOLUME_RULE,
} from './sheets.js';
import { getAppPrefs, getCollectionPrefs, getHistory, getSeries, getShelfIds } from './store.js';
import { groupBooks } from './series-groups.js';
import { haptics } from './haptics.js';
import {
  NovelMotion,
  easeOutCubic,
  cubicBezier,
  prefersReducedMotion,
  runArchivePlaneTransition,
  cancelArchivePlaneTransition,
  runArchiveParts,
  runLoadedContentSequence,
  observeCoverArrival,
  lockFlightInput,
  unlockFlightInput,
  createGlassMenuStretchController,
} from './motion.js';
import { hydrateArchiveIcons, playArchiveIcon } from './archive-icons.js';
import {
  SHELF_MOTION,
  archiveLoadingLift,
  inkProgressFor,
  createShelfEntrance,
  createFeedRefresh,
  installLoadingDebug,
  runLoadingHandoff,
} from './loading-motion.js';

const $ = (s) => document.querySelector(s);

const stage = $('#stage');
const discoverExtra = $('#discoverExtraList');
const discoverAlt = $('#discoverAltView');
const focusInfo = $('#focusInfo');
const endHint = $('#shelfEndHint');
const focusTitle = $('#focusTitle');
const focusMeta = $('#focusMeta');
const pagerText = $('#pagerText');
const fileInput = $('#fileInput');
const folderInput = $('#folderInput');
const drop = $('#drop');
const toastEl = $('#toast');

const state = {
  books: [],
  filteredBooks: [],
  // 3D 书架展示项：按“套”分组后的套卡（列表 / 宫格仍用 filteredBooks 分卷平铺）
  stageBooks: [],
  filterMode: 'all', // 'all' | 'reading' | 'unread'
  sortMode: 'recent', // 'recent' | 'title'
  // 默认「立体书架 + 下方自然书目列表」：首屏不再只有一块 3D 而下方空洞。
  discoverView: 'shelfList', // 'shelf' | 'shelfList' | 'shelfGrid' | 'list' | 'grid'
  focus: 0,
  animRaf: 0,
  dragging: false,
  moved: false,
  startX: 0,
  startFocus: 0,
  lastX: 0,
  lastT: 0,
  vel: 0,
  geom: null,
  toastTimer: 0,
  firstLoad: true,
  // 骨架波：首屏数据到达前铺等待书堆；真书到达后复用同一帧时钟做 520ms 油墨显形
  skeletonActive: false,
  skeletonBooks: [],
  entrancePending: true,
  // 3.2-4：发现页 repeatFill 偏好（默认开）；layout / drag / wheel / 骨架全部读同一份
  repeatFill: true,
  // 滚动状态：|focus-slot|<0.03 且非滚动时才允许直接打开
  isScrolling: false,
  // 翻页器 targetFocus 累加器（连点连续跳页，不依赖 Math.round(focus)）
  targetFocus: 0,
  shelfSim: null,
  lastSim: null,
};

const DISCOVER_SHELF_MAX_DEFAULT = 30;

function toast(msg, ms = 2200, opts = null) {
  if (!toastEl) return;
  const ctrl = (window.__wkToastCtrl = window.__wkToastCtrl || {
    timer: 0,
    remaining: 0,
    startedAt: 0,
    hovered: false,
    boundEl: null,
  });
  const hasAction = Boolean(opts && opts.actionLabel && typeof opts.onAction === 'function');
  const duration = hasAction ? Math.max(5000, Number(ms) || 5000) : Math.max(1200, Number(ms) || 2200);
  const hide = () => {
    clearTimeout(ctrl.timer);
    clearTimeout(state.toastTimer);
    ctrl.timer = 0;
    ctrl.remaining = 0;
    toastEl.classList.remove('is-on');
  };
  const schedule = (waitMs) => {
    clearTimeout(ctrl.timer);
    clearTimeout(state.toastTimer);
    ctrl.remaining = Math.max(0, waitMs);
    ctrl.startedAt = Date.now();
    ctrl.timer = setTimeout(hide, ctrl.remaining);
    state.toastTimer = ctrl.timer;
  };
  if (ctrl.boundEl !== toastEl) {
    ctrl.boundEl = toastEl;
    toastEl.addEventListener('mouseenter', () => {
      ctrl.hovered = true;
      if (ctrl.timer) {
        clearTimeout(ctrl.timer);
        ctrl.timer = 0;
        const elapsed = Date.now() - ctrl.startedAt;
        ctrl.remaining = Math.max(800, ctrl.remaining - elapsed);
      }
    });
    toastEl.addEventListener('mouseleave', () => {
      ctrl.hovered = false;
      if (toastEl.classList.contains('is-on') && ctrl.remaining > 0) {
        schedule(ctrl.remaining);
      }
    });
  }
  clearTimeout(ctrl.timer);
  clearTimeout(state.toastTimer);
  if (hasAction) {
    toastEl.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = String(msg ?? '');
    const btn = document.createElement('button');
    btn.className = 'toast__undo';
    btn.type = 'button';
    btn.textContent = String(opts.actionLabel || '撤销');
    btn.addEventListener('click', () => {
      hide();
      opts.onAction?.();
    });
    toastEl.append(span, btn);
  } else {
    toastEl.textContent = String(msg ?? '');
  }
  toastEl.classList.add('is-on');
  ctrl.remaining = duration;
  ctrl.startedAt = Date.now();
  if (!ctrl.hovered) {
    schedule(duration);
  }
}
window.wkToast = toast;

/** 前端管理员门控：window.__wkAdmin 由 pages.js 启动时请求 /api/admin/session 后缓存。 */
function isAdminMode() {
  return !!(window.__wkAdmin && window.__wkAdmin.admin);
}

function requireAdminForWrite(actionLabel = '此操作') {
  if (isAdminMode()) return true;
  toast(`${actionLabel}仅管理员可用（本机 loopback 或 ADMIN_TOKEN 登录）`, 3200);
  return false;
}

function openTargetFromDiscover(bookId, coverEl) {
  const usage = getAppPrefs().usage || {};
  if (usage.directReading && (usage.directPages || []).includes('discover')) {
    openBook(bookId);
  } else {
    window.wkOpenDetail?.(bookId, coverEl);
  }
}

/* ---------------- 套 → 卷：发现页 3D 书架套卡 ---------------- */

/** 封面 URL：套卡用第 1 卷（coverBookId），普通书用自己的 id，避免虚拟 series: id 请求 404。 */
// shelfCoverUrl imported from ./shelf/shared.js

/**
 * 发现页 3D 书架按“套”分组：每套一张卡（第 1 卷封面、剥离卷号的系列名、卷数徽标）。
 * 分组基于全库 state.books，渲染只取当前过滤结果里的卷；套卡数量与顺序按过滤后的卷计算。
 */
function buildDiscoverStageBooks(books) {
  const orderIndex = new Map();
  books.forEach((book, i) => orderIndex.set(String(book.id), i));
  if (!orderIndex.size) return [];
  const groups = groupBooks(state.books, getSeries()).groups;
  const cards = [];
  for (const group of groups) {
    const shown = group.books.filter((book) => orderIndex.has(String(book.id)));
    if (!shown.length) continue;
    const total = group.volumeCount;
    // 单本 = 1 卷的套：不进套内页，点卡直接进详情（与旧行为一致）。
    const isMulti = total > 1;
    const first = shown[0] || group.books[0];
    // FIX-P0-12：coverBookId 只是「首选封面卷」，不代表该卷真的有封面；
    // 旧写 `!!group.coverBookId` 会让无封面书也渲染 .bk-art（请求 404、无封面卡永不出现）。
    const coverBook = group.coverBookId ? state.books.find((b) => String(b.id) === String(group.coverBookId)) : null;
    cards.push({
      id: isMulti ? 'series:' + String(group.key) : first.id,
      isSeries: isMulti,
      seriesKey: group.key,
      seriesScope: 'discover',
      title: group.displayTitle || group.name,
      author: first?.author || '',
      hasCover: !!(coverBook && coverBook.hasCover),
      coverBookId: group.coverBookId || first?.id || null,
      volumeCount: total,
      savedCount: null,
      volBadge: isMulti ? `共 ${total} 卷` : '',
      seriesMeta: [isMulti ? `共 ${total} 卷` : '', first?.author || ''].filter(Boolean).join(' · '),
      progress: first?.progress || null,
      firstBook: first,
      __order: Math.min(...shown.map((book) => orderIndex.get(String(book.id)))),
    });
  }
  cards.sort((a, b) => a.__order - b.__order);
  return cards;
}

/**
 * 发现页唯一数据源：把「实际挂上 3D 书架的切片」写回 state.stageBooks。
 * populateStage、底部书名/作者/页码、顶部标题、拖拽边界、键盘/Enter、点击打开
 * 全部只读这一份数组，禁止再出现「舞台用 slice、文案/焦距用全量」的双数据源。
 */
/** 发现页唯一焦点索引：底部/宽屏详情/回车/点击打开全部读同一结果。 */
function currentDiscoverIndex() {
  const n = state.stageBooks.length;
  if (!n) return -1;
  return mod(Math.round(state.focus), n);
}

/** 文案/宽屏详情缓存键：索引相同但书名/封面/进度变了也必须刷新。 */
function stageBookKey(book) {
  if (!book) return '';
  return [
    book.id ?? '',
    book.title || '',
    book.author || '',
    book.hasCover ? 1 : 0,
    book.volumeCount || 1,
    book.volBadge || '',
    book.progress?.percent ?? '',
  ].join('|');
}

function syncDiscoverStageBooks() {
  const pref = getCollectionPrefs().discover || {};
  const shelfMin = clamp(Number(pref.shelfMin || 1), 1, 100);
  const randomWorks = getDiscoverRandomBatch(state.filteredBooks);
  const next = state.filteredBooks.length >= shelfMin ? randomWorks.slice(0, DISCOVER_RANDOM_COUNT) : [];
  const lengthChanged = next.length !== state.stageBooks.length;
  state.stageBooks = next;
  const maxFocus = Math.max(0, next.length - 1);
  const prevFocus = state.focus;
  if (!next.length) {
    state.focus = 0;
  } else if (state.repeatFill && next.length >= 2 && Number.isFinite(state.focus)) {
    // 循环模式 focus 可能为负数或超过长度（如 -1 / 23），绝不能 clamp，必须用 mod 保持同一本书
    state.focus = mod(Math.round(state.focus), next.length);
  } else {
    state.focus = clamp(Number.isFinite(state.focus) ? state.focus : 0, 0, maxFocus);
  }
  state.targetFocus = Math.round(state.focus);
  if (lengthChanged || state.focus !== prevFocus) {
    // 失效文案/宽屏详情缓存，DOM 与文案统一由 renderAll() 原子刷新。
    state.__infoIdx = -1;
    state.__infoCount = -1;
    state.__infoKey = '';
  }
  return state.stageBooks;
}

/** 3D 书架点击：套卡进入该套的 3D 书架子页，分卷进入详情（或按偏好直接阅读）。 */
function openStageCard(book, coverEl) {
  if (!book) return;
  if (book.isSeries) {
    haptics.play('action');
    openSubroute(`series/discover/${encodeURIComponent(String(book.seriesKey))}`);
    return;
  }
  openTargetFromDiscover(book.id, coverEl);
}

/** 当前聚焦的 3D 展示项（套卡或分卷）。 */
function focusedStageBook() {
  const idx = currentDiscoverIndex();
  return idx >= 0 ? state.stageBooks[idx] || null : null;
}

/* ---------------- 第 5 组：加载骨架波 + 真书油墨显形 ---------------- */

/** 入场调度：skeleton（1700ms 周期波浪，无限）→ ink（520ms 错峰油墨）。共用 performance.now 帧时钟，交接不重置相位。 */
const shelfEntrance = createShelfEntrance({
  layout: (p, now) => {
    if (!state.geom) return;
    state.__lastFrameMs = now;
    const repeat = state.skeletonActive ? true : state.repeatFill && state.stageBooks.length >= 2;
    const focus = state.skeletonActive ? 0 : state.focus;
    layoutBooksInStage(stage, focus, state.geom, repeat, p, now, state.skeletonActive);
  },
  onDone: () => finishInk(),
});

function finishInk() {
  if (!state.geom) return;
  stage.__wkHasInkMasks = false;
  const g = state.geom;
  const repeat = state.repeatFill && state.stageBooks.length >= 2;
  layoutBooksInStage(stage, state.focus, g, repeat);
  stage.__wkLaidKey = laidKey();
  updateInfo(true);
  updateWideInfo(true);
}

function shelfSkeletonBooks(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `wk-skeleton-${i + 1}`,
    title: '',
    author: '',
    hasCover: false,
    __skeleton: true,
  }));
}

/**
 * 首屏数据未到：先铺一层与真书架同构的等待书堆（源码 waiting bank），
 * 数据到达后真书接管，波浪相位不重置、油墨按 520ms 错峰显形。
 */
function showShelfSkeleton() {
  if (state.skeletonActive || state.books.length) return false;
  const pref = getCollectionPrefs().discover || {};
  const mode = pref.mode || 'shelfList';
  const tab = document.getElementById('tabDiscover');
  if (!tab || tab.hidden) return false;
  if (!['shelf', 'shelfList', 'shelfGrid'].includes(mode)) {
    // 纯列表 / 宫格冷启动：先铺轻量骨架占位，避免等待 /api/library 返回前整屏空白
    if (discoverAlt && !discoverAlt.querySelector('[data-wk-feed-skel]')) {
      discoverAlt.hidden = false;
      const isGrid = mode === 'grid';
      const skel = document.createElement('div');
      skel.dataset.wkFeedSkel = '1';
      skel.className = `wk-feed-skel ${isGrid ? 'wk-feed-skel--grid' : 'wk-feed-skel--list'}`;
      skel.setAttribute('aria-label', '正在加载书库');
      skel.setAttribute('role', 'status');
      skel.innerHTML = isGrid
        ? Array.from(
            { length: 6 },
            () =>
              '<div class="wk-feed-skel__card"><div class="wk-feed-skel__cover"></div><div class="detail-skel-line" style="width:78%"></div><div class="detail-skel-line" style="width:52%;height:11px"></div></div>'
          ).join('')
        : Array.from(
            { length: 5 },
            () =>
              '<div class="wk-feed-skel__row"><div class="wk-feed-skel__thumb"></div><div class="wk-feed-skel__copy"><div class="detail-skel-line" style="width:64%"></div><div class="detail-skel-line" style="width:42%;height:11px"></div></div></div>'
          ).join('');
      discoverAlt.appendChild(skel);
      expandBox(discoverAlt);
    }
    return false;
  }
  if (document.documentElement.classList.contains('wk-flat-shelf')) return false;
  if (stage.hidden) return false;

  // 首屏骨架只铺 8 本：原来按 shelfMax（最多 100）铺，数据到达前是 64 本无封面的白纸片。
  const cap = Math.min(8, clamp(Number(pref.shelfMax || DISCOVER_SHELF_MAX_DEFAULT), 1, 100));
  const repeatFill = !!pref.repeatFill && cap >= 2;
  state.repeatFill = !!pref.repeatFill;
  // 先置 skeletonActive 再 applyWideLayout：宽屏布局要用它判断「骨架期也算有内容」，
  // 否则首帧按 1040 铺满、数据到达才收成 520，舞台会左跳。
  state.skeletonActive = true;
  applyWideLayout();
  stage.dataset.bookCount = String(cap);
  state.geom = populateStage(stage, shelfSkeletonBooks(cap), null, { repeatFill });
  state.skeletonBooks = stage.__wkEls || [];
  stage.__wkHasInkMasks = true;
  focusInfo.hidden = true;
  if (endHint) endHint.hidden = true;
  const reduced = prefersReducedMotion();
  // 动效关闭/低性能：单帧静态骨架，不跑 rAF
  stage.__wkSkeletonStatic = reduced;
  // 先同步落一帧，避免“书盒未定位”在首屏闪一下（rAF 首帧会再覆盖）
  layoutBooksInStage(stage, 0, state.geom, repeatFill, 0, performance.now(), true);
  // 骨架铺好后再同步一次宽屏包裹几何：否则左右偏移要等数据到达才算出来，
  // 骨架期的舞台会先居中、数据到了再左移（视觉上"左跳"）。
  try {
    applyWideLayout();
  } catch {}
  if (!reduced) shelfEntrance.skeleton();
  // 骨架期就把工具区渲染出来（计数走「读取中…」），否则首屏只剩一片白书脊，看着像页面坏了。
  try {
    renderDiscoverRegionBar();
  } catch (err) {
    console.warn('[shelf] skeleton toolbar render failed:', err);
  }
  return true;
}

/** 供「个人书架 / 本地」复用的斜投影 3D 书架挂载器（支持低性能平面降级与聚焦联动） */
export function mountShelfStage(
  stageEl,
  books,
  { onOpenDetail, onFocusChange, repeatFill = true, playEntrance = false, initialFocus = 0 } = {}
) {
  if (!stageEl || !books.length) return null;
  let focus = clamp(Math.round(Number(initialFocus) || 0), 0, Math.max(0, books.length - 1));

  if (document.documentElement.classList.contains('wk-flat-shelf')) {
    stageEl.style.height = 'auto';
    stageEl.innerHTML = `<div class="flat-shelf-strip">${books
      .map(
        (b, i) => `
        <button class="flat-shelf-card${i === 0 ? ' is-focus' : ''}" data-flat-idx="${i}" data-book-id="${b.id}">
          ${
            b.hasCover
              ? `<img class="flat-shelf-card__cover" src="${shelfCoverUrl(b)}" alt="" loading="lazy">`
              : `<div class="flat-shelf-card__cover" style="display:grid;place-items:center;padding:8px;font-size:12px;font-weight:700;">${esc(b.title)}</div>`
          }
          ${b.volBadge ? `<span class="flat-shelf-card__badge">${esc(b.volBadge)}</span>` : ''}
          <span class="flat-shelf-card__title">${esc(b.title)}</span>
        </button>`
      )
      .join('')}</div>`;
    const cards = [...stageEl.querySelectorAll('.flat-shelf-card')];
    const syncFocus = (idx) => {
      focus = mod(idx, books.length);
      cards.forEach((c, i) => c.classList.toggle('is-focus', i === focus));
      onFocusChange?.(books[focus], focus, books.length);
    };
    cards.forEach((c, i) => {
      c.addEventListener('click', () => {
        if (i !== focus) syncFocus(i);
        else onOpenDetail?.(books[i].id, c.querySelector('.flat-shelf-card__cover'), books[i]);
      });
    });
    syncFocus(focus);
    return {
      animateTo(target) {
        syncFocus(Math.round(target));
      },
      stepFocus(delta) {
        syncFocus(focus + delta);
      },
      destroy() {},
      getFocus: () => focus,
    };
  }

  const wrap = repeatFill && books.length >= 2;
  const g = populateStage(
    stageEl,
    books,
    (el, book, _bookIdx, slot, lane) => {
      el.addEventListener('pointerdown', () => pressDown(el));
      el.addEventListener('pointerup', () => pressUp(el));
      el.addEventListener('pointercancel', () => pressUp(el));
      el.addEventListener('pointerleave', () => pressUp(el));
      el.addEventListener('click', () => {
        if (drag.suppressClick) return;
        const count = books.length;
        const center = wrap ? g.edgeSlots + mod(Math.round(focus), count) : clamp(Math.round(focus), 0, count - 1);
        const settled = slot === center && Math.abs(focus - Math.round(focus)) < 0.18 && !drag.isScrolling;
        if (!settled) {
          const curFocus = Math.round(focus);
          const base = Math.floor(curFocus / count) * count + lane;
          const diff = base - curFocus;
          const target = Math.abs(diff) > count / 2 ? base - Math.sign(diff) * count : base;
          drag.animateTo(target, 420);
        } else {
          const art = el.querySelector('.bk-art-box') || el.querySelector('.bk-face');
          onOpenDetail?.(book.id, art, book);
        }
      });
    },
    { repeatFill: wrap }
  );
  let lastIdx = -1;
  const emitFocus = () => {
    const idx = mod(Math.round(focus), books.length);
    if (idx !== lastIdx) {
      lastIdx = idx;
      onFocusChange?.(books[idx], idx, books.length);
    }
  };
  let stageSettleTimer = 0;
  const drag = attachShelfDrag(stageEl, {
    getFocus: () => focus,
    setFocus: (v) => {
      focus = v;
      layoutBooksInStage(stageEl, focus, g, wrap);
      emitFocus();
      clearTimeout(stageSettleTimer);
      stageSettleTimer = setTimeout(() => {
        if (!stageEl.isConnected) return;
        layoutBooksInStage(stageEl, focus, g, wrap, 1, 0, false, true);
      }, 140);
    },
    count: () => books.length,
    getGeom: () => g,
    repeatFill: wrap,
  });
  // 首次挂载强制 immediateCovers=true，不受发现页全局 coverWorkPaused 影响，彻底杜绝首次进入黑封面
  layoutBooksInStage(stageEl, focus, g, wrap, 1, 0, false, true);
  emitFocus();
  // FIX-3：套内 3D 书柜延迟挂载后，由中心向外轻微放大 + 上浮淡入；
  // 动效只作用于 stage 容器，不覆盖每本书的 translate3d 定位，拖拽坐标不受影响。
  if (playEntrance && !prefersReducedMotion()) {
    stageEl.style.transformOrigin = '50% 68%';
    const anim = stageEl.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 14px, 0) scale(0.985)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ],
      { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' }
    );
    anim.finished.then(() => anim.cancel()).catch(() => {});
  }
  return {
    animateTo(target, duration = 420) {
      drag.animateTo(target, duration);
    },
    stepFocus(delta, duration = 420) {
      drag.stepFocus(delta, duration);
    },
    destroy() {
      clearTimeout(stageSettleTimer);
      drag.destroy?.();
    },
    getFocus: () => focus,
  };
}
window.wkMountShelfStage = mountShelfStage;

/* ---------------- 数据 & 筛选 ---------------- */

/** FIX-P0-03：给「当前命中」的菜单项标选中态（反色 onSurface@0.9 + 右侧勾选，见 app.css）。 */
function markMenuSelection(menuEl, act, selected) {
  const item = menuEl?.querySelector(`[data-act="${act}"]`);
  if (!item) return;
  item.classList.toggle('is-selected', !!selected);
  item.setAttribute('aria-pressed', selected ? 'true' : 'false');
  item.setAttribute('aria-checked', selected ? 'true' : 'false');
}

/* ---------------- 发现页统一 Region 工具栏（FIX-P2-02：删除旧 #filterMenu 下拉） ---------------- */

function installDiscoverRegionBar() {
  const tab = document.getElementById('tabDiscover');
  if (!tab) return null;
  let host = document.getElementById('discoverRegionBar');
  if (!host) {
    // index.html 旧发现页头（含 #filterMenuBtn / #filterMenu 孤立下拉）整体移除，
    // 改成与书架/本地一致的 BookCollectionRegionToolbar。
    tab.querySelector(':scope > .section')?.remove();
    host = document.createElement('div');
    host.className = 'page-pad';
    host.id = 'discoverRegionBar';
    tab.insertBefore(host, tab.firstChild);
  }
  return host;
}

function ensureDiscoverShelfNote() {
  let note = document.getElementById('discoverShelfNote');
  if (note) return note;
  note = document.createElement('p');
  note.id = 'discoverShelfNote';
  note.className = 'wk-region-empty-note';
  note.hidden = true;
  stage?.insertAdjacentElement('afterend', note);
  return note;
}

function discoverCategoryLabel() {
  const pref = getCollectionPrefs().discover || {};
  const cat = String(pref.category || 'all');
  if (cat.startsWith('_author:')) return `作者 · ${cat.slice('_author:'.length)}`;
  if (cat.startsWith('_tag:')) return `标签 · ${cat.slice('_tag:'.length)}`;
  if (cat && cat !== 'all') return getCategoryLabel(cat);
  return regionRankLabel(pref.rank || 'latest');
}

function discoverActiveFilterCount() {
  const pref = getCollectionPrefs().discover || {};
  let count = 0;
  if (String(pref.status || 'all') !== 'all') count += 1;
  if (String(pref.category || 'all') !== 'all') count += 1;
  if (String(pref.source || 'all') !== 'all') count += 1;
  if (String(pref.sort || 'recent') !== 'recent') count += 1;
  if (String(pref.rank || 'latest') !== 'latest') count += 1;
  if (document.documentElement.classList.contains('wk-has-blocked-tags')) count += 1;
  return count;
}

function renderDiscoverRegionBar() {
  const host = installDiscoverRegionBar();
  if (!host) return;
  const pref = getCollectionPrefs().discover || {};
  const blockedHidden = countBlockedHidden(state.books);
  document.documentElement.classList.toggle('wk-has-blocked-tags', blockedHidden > 0);
  host.innerHTML = renderRegionToolbarHtml({
    region: 'discover',
    title: '发现',
    categoryName: discoverCategoryLabel(),
    // 首屏数据未到时不显示「0 本」，改为「读取中…」（count === null 由渲染函数处理）
    count: state.books.length ? state.filteredBooks.length : null,
    target: 'collection',
    activeFilters: discoverActiveFilterCount(),
    isGrid: pref.mode === 'grid' || pref.mode === 'shelfGrid',
    showImport: false,
    hiddenCount: blockedHidden,
  });
  hydrateArchiveIcons(host);
  bindRegionToolbarActions(host, {
    scope: 'discover',
    books: state.books,
    onRerender: () => {
      applyDiscoverFilter();
      state.focus =
        state.repeatFill && state.stageBooks.length >= 2 && Number.isFinite(state.focus)
          ? mod(Math.round(state.focus), state.stageBooks.length)
          : clamp(state.focus, 0, Math.max(0, state.stageBooks.length - 1));
      renderAll();
    },
    onImport: () => {
      if (!requireAdminForWrite('导入')) return;
      fileInput?.click();
    },
  });
  window.applyAdminGate?.(host);
}

function applyDiscoverFilter() {
  const pref = getCollectionPrefs().discover;
  state.discoverView = pref.mode || 'shelfList';
  // 3.2-4：repeatFill 由偏好透传（此前发现页硬编码 true / length>=2）
  state.repeatFill = !!pref.repeatFill;
  // FIX-P2-02：recent/original/source/_author:/_tag: + 全局屏蔽标签（wk.blockedTags）
  state.filteredBooks = filterRegionBooks(state.books, {
    category: pref.category,
    status: pref.status,
    sort: pref.sort,
    source: pref.source,
    rank: pref.rank,
  });
  // 3D 书架按套分组；列表 / 宫格仍按分卷。
  // 唯一真相：stageBooks 就是真正挂上 3D 舞台的切片（shelfMin/shelfMax 已生效）。
  syncDiscoverStageBooks();
  renderDiscoverRegionBar();
}

async function fetchLibraryJsonWithRetry() {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
    try {
      const res = await fetch('/api/library', { cache: 'no-store', signal: ctrl?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.text();
      if (!raw || !raw.trim()) throw new Error('接口返回空内容');
      return JSON.parse(raw);
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('书库加载失败');
}

async function load(opts) {
  const mode = opts && opts.mode === 'refresh' ? 'refresh' : 'initial';
  try {
    document.getElementById('shelfLoadErrorCard')?.remove();
    // 首屏加载：数据未到先铺等待书堆（下拉刷新按源码 FeedRefresh 语义不退回占位）
    if (mode === 'initial' && !state.books.length) showShelfSkeleton();
    const data = await fetchLibraryJsonWithRetry();
    state.books = Array.isArray(data.books) ? data.books : [];
    applyDiscoverFilter();
    if (state.firstLoad) {
      state.focus = 0;
      state.firstLoad = false;
    }
    if (state.stageBooks.length < 2) state.focus = 0;
    renderAll();
    initPages({ books: state.books, onOpenReader: openBook });
    return true;
  } catch (err) {
    // 失败时停在静态骨架，并提供明确重试按钮避免页面永久卡死
    if (state.skeletonActive) {
      shelfEntrance.stop();
      state.skeletonActive = false;
      stage.__wkHasInkMasks = false;
      const g = state.geom;
      if (g) layoutBooksInStage(stage, 0, g, true, 0, performance.now(), true);
    }
    if (!state.books.length && !document.getElementById('shelfLoadErrorCard')) {
      const host = document.getElementById('discoverGrid') || document.getElementById('tabDiscover');
      if (host) {
        const card = document.createElement('div');
        card.id = 'shelfLoadErrorCard';
        card.className = 'shelf-load-error';
        card.innerHTML = `<p>书库加载失败（${esc(err?.message || '网络异常')}）</p><button type="button" id="shelfRetryBtn">重新加载</button>`;
        card.querySelector('#shelfRetryBtn')?.addEventListener('click', () => load({ mode: 'initial' }));
        host.prepend(card);
      }
    }
    toast('书架加载失败：' + (err?.message || '网络异常'));
    return false;
  }
}

/* ---------------- 发现页渲染 ---------------- */

function discoverCardCoverBook(b) {
  if (!b) return b;
  const coverId = b.coverBookId || b.id;
  return coverId === b.id ? b : { ...b, id: coverId };
}

function renderDiscoverCollectionMarkup(books, { grid = false, density = 'auto' } = {}) {
  if (!books.length) {
    return `<div class="panel-empty archive-registration"><p class="archive-code">FILTER / EMPTY</p><h3>没有匹配的书籍</h3></div>`;
  }
  if (grid) {
    return `<div class="book-grid ${gridDensityClassP2(density)}">${books
      .map((b) => {
        const isSeries = Boolean(b.isSeries && b.seriesKey);
        const seriesAttr = isSeries ? ` data-series-key="${esc(String(b.seriesKey))}"` : '';
        const coverTarget = discoverCardCoverBook(b);
        const badge = b.volBadge ? `<span class="grid-tile__badge">${esc(b.volBadge)}</span>` : '';
        const subText = isSeries ? [b.volBadge, b.author].filter(Boolean).join(' · ') : b.author || '';
        return `
        <article class="grid-tile" data-detail-id="${esc(String(b.id))}"${seriesAttr}>
          <div class="grid-tile__cover">
            ${
              b.hasCover
                ? `<img class="grid-tile__img" src="${coverUrl(coverTarget, 480)}" alt="" loading="lazy">`
                : renderNoCoverCard(coverTarget, 'tile', { className: 'grid-tile__img' })
            }
            ${badge}
          </div>
          <h4 class="grid-tile__title">${esc(b.title)}</h4>
          <p class="grid-tile__sub">${esc(subText)}</p>
        </article>`;
      })
      .join('')}</div>`;
  }
  return `<div class="novel-list">${books
    .map((b) => {
      const isSeries = Boolean(b.isSeries && b.seriesKey);
      const seriesAttr = isSeries ? ` data-series-key="${esc(String(b.seriesKey))}"` : '';
      const coverTarget = discoverCardCoverBook(b);
      const codeText = isSeries ? `SERIES · ${b.volumeCount || 1}V` : wkCode(b.id);
      const metaText = isSeries ? [b.volBadge, b.author].filter(Boolean).join(' · ') : b.author || '';
      const actionBtn = isSeries
        ? `<button class="novel-row__read novel-row__read--pill" data-series-open="${esc(String(b.seriesKey))}" aria-label="查看分卷">阅读</button>`
        : `<button class="novel-row__read novel-row__read--pill" data-read-id="${esc(String(b.id))}" aria-label="继续阅读">阅读</button>`;
      return `
      <article class="novel-row" data-detail-id="${esc(String(b.id))}"${seriesAttr}>
        ${
          b.hasCover
            ? `<img class="novel-row__cover" src="${coverUrl(coverTarget, 240)}" alt="" loading="lazy">`
            : renderNoCoverCard(coverTarget, 'row', { className: 'novel-row__cover' })
        }
        <div class="novel-row__body">
          <span class="archive-code">${esc(codeText)}</span>
          <h3 class="novel-row__title">${esc(b.title)}</h3>
          <p class="novel-row__meta">${esc(metaText)}</p>
        </div>
        ${actionBtn}
      </article>`;
    })
    .join('')}</div>`;
}

function bindDiscoverCardClicks(container) {
  container.querySelectorAll('[data-series-open]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      haptics.play('action');
      openSubroute(`series/discover/${encodeURIComponent(String(btn.dataset.seriesOpen))}`);
    });
  });
  container.querySelectorAll('[data-read-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openBook(btn.dataset.readId);
    });
  });
  container.querySelectorAll('[data-detail-id]').forEach((card) => {
    card.addEventListener('click', () => {
      if (card.dataset.seriesKey) {
        haptics.play('action');
        openSubroute(`series/discover/${encodeURIComponent(String(card.dataset.seriesKey))}`);
        return;
      }
      const img = card.querySelector('img, .grid-tile__cover');
      openTargetFromDiscover(card.dataset.detailId, img);
    });
  });
}

/* ---------------- 发现页容器复用（PERF） ----------------
 * 视图切换原来每次都 innerHTML 重建：3D 舞台 44 本书（每本 10+ 节点、7 段书脊 run 与
 * 斜投影/封面层）重建一次在软渲染环境要 ~80-120ms，列表/宫格也各重建一遍。
 * 现在的策略：
 *  1) 舞台收起用 height:0 + overflow:hidden（保留 hidden 语义标记），不再 display:none，
 *     保住 44 本书的布局与合成层缓存；切回来只恢复高度，不重排整棵子树。
 *  2) 舞台 / 列表 / 宫格 / 更多书籍都按内容签名复用 DOM，只有数据、模式、密度真的变化才重建。
 * 终态渲染结果与旧实现一致（截图比对口径：稳定后像素一致）。
 */
const stageCollapse = {
  active: false,
  height: '',
};

// tokens.css 里 `[hidden]{display:none !important}` 会丢掉 3D 舞台子树的布局缓存。
// 列表/宫格模式下 #stage 仍需保持 hidden（语义/验收都依赖它），但这里用更高优先级的
// 作者样式把「折叠态」的显示方式改成 height:0 的可见盒，从而保留 44 本书的布局缓存。
function installStageCollapseStyle() {
  if (document.getElementById('wk-stage-collapse-style')) return;
  const style = document.createElement('style');
  style.id = 'wk-stage-collapse-style';
  style.textContent = '#stage[data-collapsed]{display:block !important;}';
  document.head?.appendChild(style);
}

function collapseDiscoverStage() {
  if (stageCollapse.active) return;
  installStageCollapseStyle();
  stageCollapse.active = true;
  stageCollapse.height = stage.style.height;
  // 注意：不能靠 hidden 属性直接收起舞台（display:none 会丢布局缓存），
  // 也不要动 pointer-events / visibility 这类可继承属性：会让 44 本书整棵子树样式重算。
  stage.hidden = true;
  stage.setAttribute('data-collapsed', '1');
  stage.style.height = '0px';
  stage.style.marginTop = '0px';
}

function expandDiscoverStage() {
  if (!stageCollapse.active) return;
  stageCollapse.active = false;
  stage.hidden = false;
  stage.removeAttribute('data-collapsed');
  stage.style.height = stageCollapse.height;
  stage.style.marginTop = '';
}

/** 书库指纹：封面代次 / 徽标 / 套书卷数 / 书名都参与，任何一项变化都触发重建。 */
function booksFingerprint(books) {
  let sig = '';
  for (let i = 0; i < books.length; i += 1) {
    const b = books[i];
    sig +=
      b.id +
      ':' +
      (b.hasCover ? shelfCoverUrl(b) : '') +
      ':' +
      (b.volBadge || '') +
      ':' +
      (b.isSeries ? b.volumeCount : 0) +
      ':' +
      (b.title || '') +
      ':' +
      (b.author || '') +
      '|';
  }
  return sig;
}

/** 调试用分段计时（默认零开销；window.__wkPerf=true 时才打点）。 */
function perfTag(tag) {
  if (!window.__wkPerf) return;
  const log = (window.__wkPerfLog = window.__wkPerfLog || []);
  log.push([tag, performance.now()]);
  if (log.length > 200) log.splice(0, log.length - 200);
}

function collectionMarkupFor(books, grid, density) {
  return renderDiscoverCollectionMarkup(books, { grid, density });
}

/* 列表/宫格各用独立容器常驻（不互相 innerHTML 覆盖）：
 * 切模式只切 hidden，避免每次重建 12 行 DOM 并重新创建 12 个封面到场动画（WAAPI 创建 +
 * 随之而来的分配/GC 在软渲染环境要 ~20ms）。两个容器都按内容签名增量更新。 */
/** 折叠一个块容器但不丢子树布局：height:0 + overflow:hidden（垂直 padding 归零）。
 *  与 display:none 的区别：子节点的布局/绘制缓存保留，来回切换不再整块重排。 */
function collapseBox(el) {
  if (!el || el.__wkBoxCollapsed) return;
  el.__wkBoxState = { h: el.style.height, pt: el.style.paddingTop, pb: el.style.paddingBottom };
  el.__wkBoxCollapsed = true;
  el.style.overflow = 'hidden';
  el.style.height = '0px';
  el.style.paddingTop = '0px';
  el.style.paddingBottom = '0px';
}

function expandBox(el) {
  if (!el || !el.__wkBoxCollapsed) return;
  const st = el.__wkBoxState || {};
  el.__wkBoxCollapsed = false;
  el.style.overflow = '';
  el.style.height = st.h || '';
  el.style.paddingTop = st.pt || '';
  el.style.paddingBottom = st.pb || '';
}

const discoverViewSlots = { list: null, grid: null, sig: { list: '', grid: '' } };

function ensureDiscoverViewSlot(kind) {
  let box = discoverViewSlots[kind];
  if (box && box.isConnected) return box;
  box = document.createElement('div');
  box.className = 'wk-discover-slot';
  box.setAttribute('data-view', kind);
  discoverViewSlots[kind] = box;
  discoverViewSlots.sig[kind] = '';
  discoverAlt.appendChild(box);
  collapseBox(box);
  return box;
}

/** 与 motion.runLoadedContentSequence 同参数/同曲线的列表错峰揭示（420ms / 前 8 项），
 *  额外支持「切走即停」：避免已经隐藏的列表在后台继续逐帧写 clip-path，拖慢下一次切换的帧。 */
function stopDiscoverReveal(box) {
  if (!box || !box.__wkRevealRaf) return;
  cancelAnimationFrame(box.__wkRevealRaf);
  box.__wkRevealRaf = 0;
  const items = box.__wkRevealItems || [];
  for (let i = 0; i < items.length; i += 1) {
    const el = items[i];
    el.style.clipPath = '';
    el.style.webkitClipPath = '';
    el.style.transform = '';
    el.style.willChange = '';
  }
  box.__wkRevealItems = null;
  if (box.__wkRevealLocked) {
    box.__wkRevealLocked = false;
    unlockFlightInput();
  }
}

function playDiscoverReveal(box) {
  if (!box || prefersReducedMotion()) return;
  stopDiscoverReveal(box);
  const items = [...box.querySelectorAll('.novel-row, .grid-tile')].slice(0, 8);
  if (!items.length) return;
  const duration = 200;
  const t0 = performance.now();
  box.__wkRevealItems = items;
  box.__wkRevealLocked = true;
  lockFlightInput(duration + 40);
  items.forEach((el) => {
    el.style.willChange = 'clip-path, transform';
  });
  const step = (now) => {
    if (box.__wkBoxCollapsed || !box.isConnected) {
      stopDiscoverReveal(box);
      return;
    }
    const raw = clamp((now - t0) / duration, 0, 1);
    for (let i = 0; i < items.length; i += 1) {
      const start = i * 0.055;
      const end = Math.min(1, start + 0.52);
      const local = clamp((raw - start) / (end - start), 0, 1);
      const p = easeOutCubic(local);
      const botPct = ((1 - p) * 100).toFixed(2);
      const clip = `inset(0 0 ${botPct}% 0)`;
      items[i].style.clipPath = clip;
      items[i].style.webkitClipPath = clip;
      items[i].style.transform = `translate3d(${(-8 * (1 - p)).toFixed(2)}px, ${(-6 * (1 - p)).toFixed(2)}px, 0)`;
    }
    if (raw < 1) box.__wkRevealRaf = requestAnimationFrame(step);
    else stopDiscoverReveal(box);
  };
  box.__wkRevealRaf = requestAnimationFrame(step);
}

function renderDiscoverViewSlot(kind, books, density) {
  const box = ensureDiscoverViewSlot(kind);
  const sig = `${density || 'auto'}|${discoverRandomSeed}|${booksFingerprint(books)}`;
  if (discoverViewSlots.sig[kind] === sig) return box;
  if (window.__wkStats) window.__wkStats.altBuild = (window.__wkStats.altBuild || 0) + 1;
  box.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin:4px 0 10px;">
      <span class="archive-code">随机精选 · ${books.length} 本</span>
      <button type="button" class="wk-pill-btn" data-act="discover-reshuffle" style="min-height:32px;padding:0 12px;font-size:12px;">换一批</button>
    </div>
    ${collectionMarkupFor(books, kind === 'grid', density)}
  `;
  discoverViewSlots.sig[kind] = sig;
  box.querySelector('[data-act="discover-reshuffle"]')?.addEventListener('click', () => reshuffleDiscoverBatch());
  bindDiscoverCardClicks(box);
  // 只在真正重建时播放封面到场动画（切换模式不重播，稳定后画面一致）
  observeCoverArrival(box);
  return box;
}

let altPrewarmToken = 0;
let altPrewarmQueued = false;
let altPrewarmSig = '';
function scheduleDiscoverViewPrewarm(books, density) {
  const sig = `${density || 'auto'}|${booksFingerprint(books)}`;
  if (altPrewarmSig === sig || altPrewarmQueued) return;
  altPrewarmQueued = true;
  const token = ++altPrewarmToken;
  const run = () => {
    altPrewarmQueued = false;
    if (token !== altPrewarmToken) return;
    altPrewarmSig = sig;
    // 首屏空闲时把两种列表视图都建好（隐藏状态），首次切换不再付建 DOM/动画的成本
    renderDiscoverViewSlot('list', books, density);
    renderDiscoverViewSlot('grid', books, density);
  };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 1200 });
  else setTimeout(run, 200);
}

/** 发现页随机 20 本精选（3D 书架与宫格/列表共用同一批，换一批联动刷新） */
const DISCOVER_RANDOM_COUNT = 20;
let discoverRandomSeed = Math.floor(Math.random() * 100000) + 1;
function pickRandomArchiveBooks(list, seed, limit = DISCOVER_RANDOM_COUNT) {
  const arr = (list || []).slice();
  let s = (Number(seed) || 1) >>> 0;
  for (let i = arr.length - 1; i > 0; i -= 1) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr.slice(0, Math.min(limit, arr.length));
}

function getDiscoverRandomBatch(list = state.filteredBooks) {
  // 方案 A：先按「作品/系列」合并，再等权随机抽取 20 部（无论 1 卷还是 20 卷，每部作品仅占 1 票），
  // 3D 书架与下方「随机精选」共用同一份作品卡数组，数量与顺序 1:1 对齐。
  const workCards = buildDiscoverStageBooks(list || []);
  return pickRandomArchiveBooks(workCards, discoverRandomSeed, DISCOVER_RANDOM_COUNT);
}

function reshuffleDiscoverBatch() {
  discoverRandomSeed = ((discoverRandomSeed + 1 + Math.floor(Math.random() * 97)) % 100000) + 1;
  haptics.play('selection');
  syncDiscoverStageBooks();
  stage.__wkBuildSig = '';
  stage.__wkLaidKey = '';
  discoverViewSlots.sig.list = '';
  discoverViewSlots.sig.grid = '';
  if (discoverExtra) discoverExtra.__wkBuildSig = '';
  renderAll();
}

function renderDiscoverExtraSection(pref, books, viewMode) {
  if (!discoverExtra) return;
  const sourceBooks = Array.isArray(books) && books.length ? books : state.books;
  if (sourceBooks.length) {
    const sig = `archive|${viewMode}|${pref.gridDensity || 'auto'}|${discoverRandomSeed}|${booksFingerprint(sourceBooks)}`;
    if (discoverExtra.__wkBuildSig !== sig) {
      const randomBooks = getDiscoverRandomBatch(sourceBooks);
      discoverExtra.innerHTML = `
        <div class="archive-section__top" style="margin-top:12px;">
          <span class="archive-code">02 / RANDOM PICK · ${randomBooks.length}</span>
          <i class="archive-section__rule"></i>
          <b class="archive-section__dot"></b>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
          <h3 class="archive-section__title" style="margin:0;">随机精选</h3>
          <button type="button" class="wk-pill-btn" id="discoverReshuffleBtn" style="min-height:32px;padding:0 12px;font-size:12px;">换一批</button>
        </div>
        ${renderDiscoverCollectionMarkup(randomBooks, {
          grid: viewMode === 'shelfGrid' || viewMode === 'grid',
          density: pref.gridDensity,
        })}
      `;
      discoverExtra.__wkBuildSig = sig;
      discoverExtra.querySelector('#discoverReshuffleBtn')?.addEventListener('click', () => {
        reshuffleDiscoverBatch();
      });
      bindDiscoverCardClicks(discoverExtra);
      observeCoverArrival(discoverExtra);
    }
    expandBox(discoverExtra);
  } else {
    collapseBox(discoverExtra);
    if (discoverExtra.__wkBuildSig) {
      discoverExtra.innerHTML = '';
      discoverExtra.__wkBuildSig = '';
    }
  }
}

function renderAll() {
  perfTag('start');
  if (window.__wkStats) window.__wkStats.render = (window.__wkStats.render || 0) + 1;
  const pref = getCollectionPrefs().discover;
  const viewMode = pref.mode || 'shelfList';
  state.discoverView = viewMode;
  const books = state.filteredBooks;
  const stageBooks = state.stageBooks;
  const listMode = viewMode === 'list' || viewMode === 'grid';
  state.__infoIdx = -1;
  state.__infoCount = -1;
  state.__infoKey = '';
  wideState.key = '';
  // 列表/宫格/更多书籍容器改用「height:0 折叠 + 内容常驻布局」的方案（见 collapseBox），
  // 需要先摘掉 index.html 上的 hidden 属性，否则 UA 的 display:none 仍会丢掉布局缓存。
  if (discoverAlt.hidden) discoverAlt.hidden = false;
  discoverAlt.querySelector('[data-wk-feed-skel]')?.remove();
  if (discoverExtra && discoverExtra.hidden) discoverExtra.hidden = false;
  applyWideLayout();
  perfTag('wide');

  // 骨架波只在 3D 书架视图里存在；切到纯列表/宫格或空库时必须先停掉 rAF，避免继续驱动已摘除的节点
  if (state.skeletonActive && (listMode || !books.length)) {
    shelfEntrance.stop();
    state.skeletonActive = false;
    stage.__wkHasInkMasks = false;
  }

  if (listMode) {
    applyWideLayout();
    collapseDiscoverStage();
    ensureDiscoverShelfNote().hidden = true;
    perfTag('collapse');
    focusInfo.hidden = true;
    if (endHint) endHint.hidden = true;
    const kind = viewMode === 'grid' ? 'grid' : 'list';
    const otherKind = kind === 'grid' ? 'list' : 'grid';
    if (discoverViewSlots[otherKind]) collapseBox(discoverViewSlots[otherKind]);
    if (discoverExtra) collapseBox(discoverExtra);
    renderDiscoverViewSlot(kind, getDiscoverRandomBatch(books), pref.gridDensity);
    perfTag('render');
    expandBox(discoverAlt);
    expandBox(discoverViewSlots[kind]);
    perfTag('alt');
    // 连续快速切模式时不叠加新循环：切走即停的揭示动画自己会取消上一轮
    playDiscoverReveal(discoverViewSlots[kind]);
    perfTag('list');
    return;
  }

  expandDiscoverStage();
  // 从列表/宫格切回 3D 时，前面 applyWideLayout 可能读到 stage.hidden=true；
  // 展开后必须再算一次，确保宽屏 520px 舞台先就位再算签名/几何。
  applyWideLayout();
  perfTag('expand');
  collapseBox(discoverAlt);
  // 切回 3D 书架：列表的揭示动画立即停（隐藏后不再逐帧写样式）
  stopDiscoverReveal(discoverViewSlots.list);
  stopDiscoverReveal(discoverViewSlots.grid);
  perfTag('alt-hide');

  if (!books.length) {
    if (stage.__wkBuildSig !== 'empty') {
      stage.dataset.bookCount = '0';
      stage.style.height = '240px';
      stage.innerHTML = `<div class="shelf-empty archive-registration">
      <p class="archive-code">LIBRARY / EMPTY</p>
      <h3>书架还是空的。</h3>
      <p>把 EPUB / TXT / PDF 等拖进来，或者点右上筛选菜单导入。</p>
      <button class="primary-btn" id="emptyImport" data-admin-only>导入第一本</button>
    </div>`;
      stage.__wkEls = [];
      stage.__wkFloorLayer = null;
      stage.__wkBuildSig = 'empty';
      document.getElementById('emptyImport')?.addEventListener('click', () => {
        if (!requireAdminForWrite('导入')) return;
        fileInput.click();
      });
      window.applyAdminGate?.(stage);
    }
    focusInfo.hidden = true;
    if (discoverExtra) collapseBox(discoverExtra);
    pagerText.textContent = '00 / 00';
    return;
  }

  // FIX-P2-02：shelfMin 真正生效——筛选后可用数 < shelfMin 时隐藏 3D 书架并给出引导。
  const discoverShelfMin = clamp(Number(pref.shelfMin || 1), 1, 100);
  const discoverShelfNote = ensureDiscoverShelfNote();
  if (books.length < discoverShelfMin) {
    collapseDiscoverStage();
    focusInfo.hidden = true;
    if (endHint) endHint.hidden = true;
    pagerText.textContent = '00 / 00';
    if (discoverShelfNote) {
      discoverShelfNote.hidden = false;
      discoverShelfNote.textContent = `当前范围共 ${books.length} 本，达到 ${discoverShelfMin} 本时显示立体书架`;
    }
    renderDiscoverExtraSection(pref, books, viewMode);
    return;
  }
  if (discoverShelfNote) discoverShelfNote.hidden = true;

  // stageBooks 已在 applyDiscoverFilter() 中按 shelfMin/shelfMax 截断并 clamp 焦距；
  // 这里禁止再 slice，否则会重新制造「舞台 N 本、文案/页码全量」的错位。
  const shelfSlice = stageBooks;
  const lowPerfFlat = document.documentElement.classList.contains('wk-flat-shelf');
  const repeatFill = state.repeatFill && shelfSlice.length >= 2;
  const expectedEdgeSlots = repeatFill ? geometry(stage.clientWidth || (wideModeEnabled() ? 520 : 342)).edgeSlots : 0;
  const shelfSig = `shelf|${shelfSlice.length}|${repeatFill ? 1 : 0}|${expectedEdgeSlots}|${booksFingerprint(shelfSlice)}`;
  perfTag('sig');

  focusInfo.hidden = false;
  if (lowPerfFlat) {
    // 低性能平面降级：保持原实现（每次重建，列表很短）
    stage.style.height = 'auto';
    stage.innerHTML = `<div class="flat-shelf-strip">${shelfSlice
      .map(
        (b, i) => `
        <button class="flat-shelf-card${i === mod(Math.round(state.focus), shelfSlice.length) ? ' is-focus' : ''}" data-flat-id="${b.id}" data-flat-idx="${i}">
          ${
            b.hasCover
              ? `<img class="flat-shelf-card__cover" src="${shelfCoverUrl(b)}" alt="" loading="lazy">`
              : `<div class="flat-shelf-card__cover" style="display:grid;place-items:center;padding:8px;font-size:12px;font-weight:700;">${esc(b.title)}</div>`
          }
          ${b.volBadge ? `<span class="flat-shelf-card__badge">${esc(b.volBadge)}</span>` : ''}
          <span class="flat-shelf-card__title">${esc(b.title)}</span>
        </button>`
      )
      .join('')}</div>`;
    stage.querySelectorAll('.flat-shelf-card').forEach((card, i) => {
      card.addEventListener('click', () => {
        if (i !== mod(Math.round(state.focus), shelfSlice.length)) {
          state.focus = i;
          renderAll();
        } else {
          openStageCard(shelfSlice[i], card.querySelector('.flat-shelf-card__cover'));
        }
      });
    });
    stage.__wkEls = [];
    stage.__wkFloorLayer = null;
    stage.__wkBuildSig = 'flat';
    stage.dataset.bookCount = String(shelfSlice.length);
    updateInfo(true);
    updateWideInfo(true);
  } else if (stage.__wkBuildSig !== shelfSig) {
    if (window.__wkStats) window.__wkStats.rebuild = (window.__wkStats.rebuild || 0) + 1;
    // 宽屏：先切双栏（stage 固定 520），再建场，保证 geometry 读到 520
    applyWideLayout();
    state.geom = populateStage(
      stage,
      shelfSlice,
      (el, book, _bookIdx, slot, lane) => {
        el.addEventListener('pointerdown', () => pressDown(el));
        el.addEventListener('pointerup', () => pressUp(el));
        el.addEventListener('pointercancel', () => pressUp(el));
        el.addEventListener('pointerleave', () => pressUp(el));
        el.addEventListener('click', () => {
          if (discoverDrag.suppressClick) return;
          // 3.1.2-5：|focus-slot|<0.03 且非滚动时才直接打开，否则先归中
          if (!canOpenSlot(el)) {
            haptics.play('shelfStep');
            centerOnSlot(el, lane);
            return;
          }
          haptics.play('action');
          const faceArt = el.querySelector('.bk-art-box') || el.querySelector('.bk-face');
          openStageCard(book, faceArt);
        });
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (!canOpenSlot(el)) {
              haptics.play('shelfStep');
              centerOnSlot(el, lane);
              return;
            }
            haptics.play('action');
            if (book.isSeries) openStageCard(book, el.querySelector('.bk-art-box') || el.querySelector('.bk-face'));
            else openBook(book.id);
          }
        });
      },
      { repeatFill }
    );
    stage.__wkBuildSig = shelfSig;

    const reduced = prefersReducedMotion();
    const fromSkeleton = state.skeletonActive;
    state.skeletonActive = false;
    state.skeletonBooks = [];
    stage.__wkSkeletonStatic = false;
    // 只有「等待书堆 → 真书」或首屏首次手动重建时才播油墨显形；
    // 下拉刷新、筛选、改偏好都直接呈现终态（源码 FeedRefresh 不回退占位）。
    const playInk = !reduced && (fromSkeleton || state.entrancePending);
    state.entrancePending = false;
    if (playInk) {
      stage.__wkHasInkMasks = true;
      shelfEntrance.ink(SHELF_MOTION.INK_DURATION_MS);
      // 3.4-1 LoadingHandoff：骨架期单层骨片 + clip-path(evenodd) 镂空已揭示区域
      if (!reduced) {
        try {
          const g2 = state.geom;
          const boxes = (stage.__wkEls || [])
            .map((el) => {
              const x = Number(el.dataset.x);
              const y = Number(el.dataset.y);
              if (!Number.isFinite(x) || !Number.isFinite(y) || !g2) return null;
              return { left: x, top: y, width: g2.spine + g2.cover * 0.66, height: g2.bodyH };
            })
            .filter(Boolean);
          if (boxes.length) runLoadingHandoff({ stage, boxes });
        } catch (err) {
          // Handoff 只是视觉增强，失败绝不能挡住真书
          console.warn?.('[shelf] loading handoff skipped:', err?.message || err);
        }
      }
      updateInfo(true);
      updateWideInfo(true);
    } else {
      stage.__wkHasInkMasks = false;
      layout();
    }
  } else {
    // 复用：DOM/封面挂载都还在，只需按当前 focus 重算几何与可见性（模式切换不再整屏重建）
    perfTag('reuse-begin');
    if (window.__wkStats) window.__wkStats.reuse = (window.__wkStats.reuse || 0) + 1;
    // 底下的 DOM 在收起前已经按同一 focus/几何排好（transform/层叠都没动过）。
    // 软渲染下重写 44 本书的 transform 会触发整棵子树样式重算（~20ms），这里相同就跳过。
    if (stage.__wkLaidKey === laidKey()) {
      stage.__wkHasInkMasks = false;
      updateInfo(true);
      updateWideInfo(true);
    } else {
      stage.__wkFocusSlot = -1;
      stage.__wkHasInkMasks = false;
      layout();
    }
    perfTag('reuse-layout');
  }

  perfTag('layout');
  renderDiscoverExtraSection(pref, books, viewMode);

  if (endHint) endHint.hidden = viewMode !== 'shelf';
  scheduleDiscoverViewPrewarm(getDiscoverRandomBatch(books), pref.gridDensity || 'auto');
  perfTag('end');
}

function laidKey() {
  const g = state.geom;
  return g
    ? `${state.focus}|${state.repeatFill ? 1 : 0}|${g.w},${g.rowH}|${stage.dataset.bookCount || 0}|${stage.__wkBuildSig || ''}`
    : '';
}

function layout(immediateCovers = false) {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (!immediateCovers && now - coverThrottle.lastLayoutAt < 120) coverThrottle.paused = true;
  coverThrottle.lastLayoutAt = now;
  if (coverThrottle.paused) {
    clearTimeout(coverThrottle.resumeTimer);
    coverThrottle.resumeTimer = setTimeout(() => {
      if (!coverThrottle.paused) return;
      coverThrottle.paused = false;
      layout(true);
    }, 140);
  }
  const g = state.geom || geometry(stage.clientWidth || (wideModeEnabled() ? 520 : 342));
  layoutBooksInStage(stage, state.focus, g, state.repeatFill, 1, 0, false, immediateCovers);
  stage.__wkLaidKey = laidKey();
  updateInfo();
  updateWideInfo();
}

function updateInfo(force = false) {
  const books = state.stageBooks;
  if (!books.length) return;
  const idx = currentDiscoverIndex();
  const book = books[idx];
  if (!book) return;
  const infoKey = `${idx}|${books.length}|${stageBookKey(book)}`;
  // 拖拽时每帧都会调用：索引、总数、书内容都没变才跳过
  if (!force && state.__infoKey === infoKey) return;
  const changed = state.__infoIdx !== -1 && state.__infoIdx !== idx;
  state.__infoIdx = idx;
  state.__infoCount = books.length;
  state.__infoKey = infoKey;
  focusTitle.textContent = book.title;
  const pct = book.progress?.percent;
  const status = typeof pct === 'number' && pct > 0 ? `已读 ${Math.min(100, Math.round(pct * 100))}%` : '未开始';
  const meta = book.isSeries && book.seriesMeta ? book.seriesMeta : `${book.author} · ${status}`;
  focusMeta.textContent = meta;
  pagerText.textContent = `${pad2(idx + 1)} / ${pad2(books.length)}`;
  // PERF：横扫时书名不变就不要重写 document.title（会触发浏览器标题更新）
  if (state.__lastBookTitle !== book.title) {
    state.__lastBookTitle = book.title;
    document.title = `${book.title} · 轻小说文库`;
  }
  if (changed) {
    const copy = focusInfo?.querySelector('.shelf-focus-bar__copy, .focus-copy');
    if (copy) {
      copy.classList.remove('is-switching');
      requestAnimationFrame(() => copy.classList.add('is-switching'));
    }
  }
}

/* ---------------- ≥880 宽屏双栏：左 520 3D 书架 + 48px 间距 + 右侧信息切换栏 ----------------
 * 对照 archive_wave.dart:248-255 / 445-458：wide = showChrome && width >= 880 && landscape；
 * 容器 max-width 1040 居中；右侧 AnimatedSwitcher 420ms 进 / 320ms 出 + translateY(4%)。
 * 390 保持满宽（w = min(stage 宽, 520)，stage 仍 342）。
 */

const wideState = {
  enabled: false,
  wrap: null,
  shelfBox: null,
  info: null,
  cardA: null,
  cardB: null,
  front: 0,
  idx: -1,
  count: -1,
  key: '',
  inAnim: null,
  outAnim: null,
  rafId: 0,
  pendingIdx: -1,
  lastSwitch: null,
};

export function wideModeEnabled() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.documentElement.classList.contains('wk-flat-shelf')) return false;
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  return vw >= 880 && vw >= vh;
}

function ensureWideChrome() {
  if (wideState.wrap) return;
  const wrap = document.createElement('div');
  wrap.className = 'shelf-wide';
  const shelfBox = document.createElement('div');
  shelfBox.className = 'shelf-wide__shelf';
  const info = document.createElement('aside');
  info.className = 'shelf-wide__info';
  info.setAttribute('aria-label', '档案信息');
  info.innerHTML =
    '<div class="shelf-wide__card" data-wide-card="a" hidden></div><div class="shelf-wide__card" data-wide-card="b" hidden></div>';
  wrap.append(shelfBox, info);
  stage.parentNode.insertBefore(wrap, stage);
  shelfBox.appendChild(stage);
  wideState.wrap = wrap;
  wideState.shelfBox = shelfBox;
  wideState.info = info;
  wideState.cardA = info.querySelector('[data-wide-card="a"]');
  wideState.cardB = info.querySelector('[data-wide-card="b"]');
  info.addEventListener('click', (e) => {
    const act = e.target.closest('[data-wide-act]')?.dataset.wideAct;
    const book = focusedStageBook();
    if (!act || !book) return;
    if (act === 'detail') {
      const cur = currentCenterEl();
      openStageCard(book, cur?.querySelector('.bk-art-box') || cur?.querySelector('.bk-face'));
    } else if (act === 'read') {
      haptics.play('action');
      if (book.isSeries) openStageCard(book, currentCenterEl()?.querySelector('.bk-art-box'));
      else openBook(book.id);
    }
  });
}

function teardownWideChrome() {
  if (!wideState.wrap) return;
  if (stage.parentNode === wideState.shelfBox && wideState.wrap.parentNode) {
    wideState.wrap.parentNode.insertBefore(stage, wideState.wrap);
  }
  wideState.wrap.remove();
  wideState.wrap = null;
  wideState.shelfBox = null;
  wideState.info = null;
  wideState.cardA = null;
  wideState.cardB = null;
  wideState.idx = -1;
  wideState.count = -1;
  wideState.key = '';
  wideState.lastSwitch = null;
}

/** 宽屏态开/关：开关时重排 stage 的父容器（<880 立即还原成单列满宽）。 */
export function applyWideLayout() {
  if (!stage) return;
  const want =
    wideModeEnabled() &&
    !stage.hidden &&
    // 骨架期也算"有内容"：否则宽屏外壳要等数据到达才建，舞台会先居中、再左移。
    (state.stageBooks.length > 0 || state.skeletonActive) &&
    state.discoverView !== 'list' &&
    state.discoverView !== 'grid';
  const syncWideWrapGeometry = () => {
    if (!wideState.wrap) return;
    const V = window.innerWidth || 1280;
    const desired = Math.min(1040, Math.max(880, V - 48));
    // 用 clientWidth 而非 getBoundingClientRect().left 计算居中偏移，
    // 彻底免疫父级 .app 在连续返回/子页视差动画期间的 translate3d(-30%) 干扰。
    const parentW = wideState.wrap.parentElement?.clientWidth || desired;
    const offset = (parentW - desired) / 2;
    wideState.wrap.style.width = `${desired}px`;
    wideState.wrap.style.maxWidth = `${desired}px`;
    wideState.wrap.style.marginLeft = `${offset.toFixed(2)}px`;
    wideState.wrap.style.marginRight = '0px';
  };
  if (want === wideState.enabled) {
    if (want && wideState.wrap) {
      syncWideWrapGeometry();
      updateWideInfo(true);
    }
    return;
  }
  if (want) {
    ensureWideChrome();
    wideState.enabled = true;
    wideState.key = '';
    stage.style.width = '520px';
    stage.style.maxWidth = '520px';
    stage.style.margin = '4px 0 0';
    syncWideWrapGeometry();
    updateWideInfo(true);
  } else {
    wideState.enabled = false;
    stage.style.width = '';
    stage.style.maxWidth = '';
    stage.style.margin = '';
    if (wideState.wrap) {
      wideState.wrap.style.width = '';
      wideState.wrap.style.maxWidth = '';
      wideState.wrap.style.marginLeft = '';
      wideState.wrap.style.marginRight = '';
    }
    teardownWideChrome();
  }
}

function wideBookMarkup(book) {
  const cover = book.hasCover
    ? `<div class="shelf-wide__cover" role="img" aria-label="${esc(book.title)}" style="background-image:url('${shelfCoverUrl(book)}')"></div>`
    : renderNoCoverCard(book, 'rail', { className: 'shelf-wide__cover' });
  const pct = book.progress?.percent;
  const status = typeof pct === 'number' && pct > 0 ? `已读 ${Math.min(100, Math.round(pct * 100))}%` : '未开始';
  const rawDesc =
    book.description || book.desc || book.summary || book.firstBook?.description || book.firstBook?.summary || '';
  const desc =
    String(rawDesc)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || '这本书还没有简介。打开详情可以查看目录与阅读进度。';
  return `${cover}
    <div class="shelf-wide__body">
      <span class="archive-code">${book.isSeries ? `SERIES · ${book.volumeCount}V` : wkCode(book.id)}</span>
      <h3 class="shelf-wide__title">${esc(book.title)}</h3>
      <p class="shelf-wide__author">${esc(book.author || '佚名')}</p>
      <p class="shelf-wide__desc">${esc(desc)}</p>
      <div class="shelf-wide__meta">
        <span>${book.isSeries ? `共 ${book.volumeCount} 卷` : '单行本'}</span>
        <i></i>
        <span>${status}</span>
      </div>
      <div class="shelf-wide__actions">
        <button class="wk-glass-text-btn" data-wide-act="detail" type="button">打开详情</button>
        <button class="shelf-wide__read" data-wide-act="read" type="button">立即阅读</button>
      </div>
    </div>`;
}

/** AnimatedSwitcher：420ms 进 / 320ms 出 + translateY(4%) 交叉切换。 */
export function updateWideInfo(force = false) {
  if (!wideState.enabled || !wideState.info) return;
  const books = state.stageBooks;
  if (!books.length) return;
  const idx = currentDiscoverIndex();
  const book = books[idx];
  if (!book) return;
  const key = `${idx}|${books.length}|${stageBookKey(book)}`;
  if (!force && wideState.key === key && !wideState.rafId) return;

  const applySwitch = (isForce) => {
    if (!wideState.enabled || !wideState.info) return;
    const curBooks = state.stageBooks;
    if (!curBooks.length) return;
    const curIdx = currentDiscoverIndex();
    const curBook = curBooks[curIdx];
    if (!curBook) return;
    const curKey = `${curIdx}|${curBooks.length}|${stageBookKey(curBook)}`;
    if (!isForce && wideState.key === curKey) return;
    const changed = wideState.idx !== -1 && wideState.idx !== curIdx;
    wideState.idx = curIdx;
    wideState.count = curBooks.length;
    wideState.key = curKey;
    const gen = (wideState.switchGen = (wideState.switchGen || 0) + 1);
    const incoming = wideState.front === 0 ? wideState.cardB : wideState.cardA;
    const outgoing = wideState.front === 0 ? wideState.cardA : wideState.cardB;
    wideState.front = wideState.front === 0 ? 1 : 0;
    // PERF：改用保存的 Animation 引用取消上一轮交叉动画。
    // 原实现用 getAnimations()，横扫时每步都会强制浏览器重算动画/样式（实测占 profile 的 5.1%）。
    if (wideState.inAnim) {
      wideState.inAnim.cancel();
      wideState.inAnim = null;
    }
    if (wideState.outAnim) {
      wideState.outAnim.cancel();
      wideState.outAnim = null;
    }
    // 待结构确认后改为增量更新（当前仍整卡重建，但已合并到每帧一次）
    incoming.innerHTML = wideBookMarkup(curBook);
    incoming.hidden = false;
    incoming.style.opacity = '1';
    incoming.style.transform = '';
    incoming.style.zIndex = '2';
    outgoing.style.zIndex = '1';
    const reduced = prefersReducedMotion();
    if (!changed || reduced || isForce) {
      incoming.getAnimations?.().forEach((a) => a.cancel());
      outgoing.getAnimations?.().forEach((a) => a.cancel());
      incoming.style.opacity = '1';
      incoming.style.transform = 'none';
      outgoing.hidden = true;
      outgoing.style.opacity = '';
      outgoing.style.transform = '';
      wideState.lastSwitch = { reduced, initial: !changed, forced: !!isForce, at: performance.now() };
      return;
    }
    const inAnim = incoming.animate(
      [
        { opacity: 0, transform: 'translateY(4%)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 420, easing: 'cubic-bezier(0.18, 0.72, 0.18, 1)', fill: 'none' }
    );
    wideState.inAnim = inAnim || null;
    inAnim?.finished
      ?.then(() => {
        inAnim.cancel();
        if (wideState.inAnim === inAnim) wideState.inAnim = null;
      })
      .catch(() => {
        if (wideState.inAnim === inAnim) wideState.inAnim = null;
      });
    const outAnim = outgoing.animate(
      [
        { opacity: 1, transform: 'translateY(0)' },
        { opacity: 0, transform: 'translateY(-4%)' },
      ],
      { duration: 320, easing: 'cubic-bezier(0.18, 0.72, 0.18, 1)', fill: 'none' }
    );
    wideState.outAnim = outAnim || null;
    outAnim?.finished
      ?.then(() => {
        outAnim.cancel();
        if (wideState.switchGen !== gen) return;
        outgoing.hidden = true;
        outgoing.style.opacity = '';
        outgoing.style.transform = '';
        if (wideState.outAnim === outAnim) wideState.outAnim = null;
      })
      .catch(() => {
        if (wideState.outAnim === outAnim) wideState.outAnim = null;
      });
    wideState.lastSwitch = {
      reduced: false,
      inMs: 420,
      outMs: 320,
      outgoing: outgoing.dataset.wideCard,
      incoming: incoming.dataset.wideCard,
      at: performance.now(),
    };
  };

  // PERF：横扫时一帧内可能触发多次，合并成每帧最多切换一次
  if (force || wideState.idx === -1) {
    if (wideState.rafId) {
      cancelAnimationFrame(wideState.rafId);
      wideState.rafId = 0;
    }
    wideState.pendingIdx = -1;
    applySwitch(force);
    return;
  }

  wideState.pendingIdx = idx;
  if (wideState.rafId) return;
  wideState.rafId = requestAnimationFrame(() => {
    wideState.rafId = 0;
    wideState.pendingIdx = -1;
    applySwitch(false);
  });
}

function currentCenterEl() {
  if (!state.geom) return null;
  const els = stage.__wkEls || [];
  const count = state.stageBooks.length;
  const idx = currentDiscoverIndex();
  if (!count || idx < 0) return null;
  const wrapping = state.repeatFill && count >= 2;
  const center = wrapping ? state.geom.edgeSlots + idx : clamp(idx, 0, count - 1);
  return els[center] || null;
}

/** 3.1.2-5：点击打开必须 |focus-slot|<0.03 且不在滚动中，否则先归中。 */
export function canOpenSlot(el) {
  if (!el || !state.geom) return false;
  const count = state.stageBooks.length;
  const idx = currentDiscoverIndex();
  if (!count || idx < 0) return false;
  const wrapping = state.repeatFill && count >= 2;
  const center = wrapping ? state.geom.edgeSlots + idx : clamp(idx, 0, count - 1);
  return (
    Number(el.dataset.slot) === center &&
    Math.abs(state.focus - Math.round(state.focus)) < 0.18 &&
    !discoverDrag.isScrolling
  );
}

/** 把任意槽位归中（lane 是去掉 wrap 偏移的卷序号）。 */
function centerOnSlot(el, lane) {
  const count = state.stageBooks.length;
  if (!count) return;
  const focus = state.focus;
  const base = Math.floor(focus / count) * count + lane;
  const diff = base - focus;
  const target = Math.abs(diff) > count / 2 ? base - Math.sign(diff) * count : base;
  animateFocusTo(target, 420);
}

/* ---------------- 按压反馈：ContentPanel scale(.975) 120ms 进 / 420ms settle 出 ---------------- */

function pressDown(el) {
  const panel = el?.querySelector('.bk-face-panel');
  if (!panel) return;
  panel.style.transition = 'transform 120ms cubic-bezier(0.18, 0.72, 0.18, 1)';
  panel.style.transform = 'scale(0.975)';
}

function pressUp(el) {
  const panel = el?.querySelector('.bk-face-panel');
  if (!panel) return;
  panel.style.transition = 'transform 420ms cubic-bezier(0.2, 1.08, 0.34, 1)';
  panel.style.transform = 'none';
}

function stopShelfAnim() {
  if (state.animRaf) cancelAnimationFrame(state.animRaf);
  state.animRaf = 0;
}

function animateFocus(fromVal, toVal, durationMs, setFocus, onDone) {
  const from = fromVal;
  const to = toVal;
  if (Math.abs(to - from) < 1e-4 || durationMs <= 0) {
    setFocus(to);
    onDone?.();
    return () => {};
  }
  const start = performance.now();
  let raf = 0;
  let cancelled = false;
  const step = (now) => {
    if (cancelled) return;
    const t = Math.min(1, (now - start) / durationMs);
    setFocus(from + (to - from) * SHELF_EASE(t));
    if (cancelled) return;
    if (t < 1) {
      raf = requestAnimationFrame(step);
    } else {
      raf = 0;
      setFocus(to);
      onDone?.();
    }
  };
  raf = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
}

function animateFocusTo(targetIndex, durationMs = 420) {
  stopShelfAnim();
  const count = state.stageBooks.length;
  const to = count >= 2 ? targetIndex : 0;
  state.targetFocus = to;
  state.isScrolling = true;
  const from = state.focus;
  let raf = 0;
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / durationMs);
    state.focus = from + (to - from) * SHELF_EASE(t);
    layout();
    if (t < 1) {
      raf = requestAnimationFrame(step);
      state.animRaf = raf;
    } else {
      state.animRaf = 0;
      state.focus = to;
      layout();
      state.isScrolling = false;
    }
  };
  raf = requestAnimationFrame(step);
  state.animRaf = raf;
}

/** 翻页器/键盘的 targetFocus 累加器：连续快速点击按目标索引累加，而不是 Math.round(当前)。 */
function stepFocus(delta, durationMs = 420) {
  const count = state.stageBooks.length;
  if (!count) return;
  const base = Number.isFinite(state.targetFocus) ? state.targetFocus : Math.round(state.focus);
  let target = base + delta;
  if (!(state.repeatFill && count >= 2)) target = clamp(target, 0, Math.max(0, count - 1));
  animateFocusTo(target, durationMs);
}

/**
 * 1:1 复刻 lib/archive_scroll_simulation.dart（3.2 六处缺陷全部按原版模型修正）：
 *  - 高速：指数摩擦 coast → 有限时间三次落位（C¹ 连续，终点速度/加速度双零，零回弹）；
 *  - 低速：ω=12 临界阻尼弹簧（收敛 0.01px / 0.1px/s，不再 0.75s 硬截断）；
 *  - 非循环边界：目标被 [minPx, maxPx] 截断且与交接速度异号/同向距离不足时，
 *    绝不把负号代进 landingDuration，改走带初速的临界阻尼弹簧停在边界。
 */

function attachShelfDrag(el, { getFocus, setFocus, count, getGeom, repeatFill = true }) {
  let dragging = false;
  let axisLocked = '';
  let moved = false;
  let suppressClick = false;
  let localScrolling = false;
  let downBookEl = null;
  let startX = 0;
  let startY = 0;
  let startFocus = 0;
  let lastMoveT = 0;
  let samples = [];
  let moveRaf = 0;
  let animRaf = 0;
  let animCancel = null;
  let localTargetFocus = null;
  let pending = null;
  let lastDetent = null;
  let pointerId = null;
  let captured = false;
  let wheelPx = 0;
  let wheelSetFocus = 0;
  let wheelIdleTimer = 0;
  let wheelRaf = 0;
  let animEndTimer = 0;
  const wheelSamples = [];

  el.style.touchAction = el.style.touchAction || 'pan-y';
  el.style.userSelect = 'none';
  el.style.webkitUserSelect = 'none';

  const wrapping = () => (typeof repeatFill === 'function' ? !!repeatFill() : !!repeatFill);
  const maxIndex = () => Math.max(0, count() - 1);
  const clampFocus = (v) => (wrapping() && count() >= 2 ? v : clamp(v, 0, maxIndex()));

  /** 越界橡胶：非循环模式拖过首/尾时轻阻尼拉扯（3.2-5）。 */
  const withRubber = (v) => {
    if (wrapping() && count() >= 2) return v;
    const max = maxIndex();
    if (v < 0) return -rubberBand(-v);
    if (v > max) return max + rubberBand(v - max);
    return v;
  };
  const withHardClamp = (v) => (wrapping() && count() >= 2 ? v : clamp(v, 0, maxIndex()));

  const stopAnim = () => {
    if (animCancel) {
      animCancel();
      animCancel = null;
    }
    if (animRaf) cancelAnimationFrame(animRaf);
    animRaf = 0;
    if (animEndTimer) clearTimeout(animEndTimer);
    animEndTimer = 0;
  };
  const setScrolling = (v) => {
    localScrolling = !!v;
    if (el === stage) state.isScrolling = localScrolling;
  };

  const checkCrossingHaptic = (focusVal) => {
    if (count() < 2) return;
    if (lastDetent === null) {
      lastDetent = Math.round(focusVal);
      return;
    }
    const crossed =
      focusVal > lastDetent
        ? Math.floor(focusVal + 0.12)
        : focusVal < lastDetent
          ? Math.ceil(focusVal - 0.12)
          : lastDetent;
    if (crossed !== lastDetent) {
      lastDetent = crossed;
      haptics.play('shelfStep');
    }
  };

  const settleCoversNow = () => {
    if (!el.isConnected) return;
    el.__wkPinnedFocus = null;
    const g = getGeom();
    if (g && count() > 0) {
      layoutBooksInStage(el, getFocus(), g, wrapping(), 1, 0, false, true);
    }
  };

  const animateTo = (target, durationMs = 420) => {
    stopAnim();
    if (!el.isConnected || !count()) return;
    setScrolling(true);
    const from = getFocus();
    const to = clampFocus(Math.round(target));
    localTargetFocus = to;
    el.__wkPinnedFocus = [Math.round(from), Math.round(to)];
    if (el === stage) state.targetFocus = to;
    lastDetent = Math.round(from);
    const finish = () => {
      if (animEndTimer) {
        clearTimeout(animEndTimer);
        animEndTimer = 0;
      }
      animCancel = null;
      if (!el.isConnected) {
        setScrolling(false);
        return;
      }
      setFocus(to);
      setScrolling(false);
      settleCoversNow();
    };
    animCancel = animateFocus(
      from,
      to,
      durationMs,
      (v) => {
        if (!el.isConnected) {
          stopAnim();
          return;
        }
        setFocus(v);
        checkCrossingHaptic(v);
      },
      finish
    );
    if (durationMs > 0) {
      animEndTimer = setTimeout(() => {
        animEndTimer = 0;
        if (animCancel) {
          animCancel();
          animCancel = null;
        }
        finish();
      }, durationMs + 48);
    }
  };

  const stepFocusLocal = (delta, durationMs = 420) => {
    if (!el.isConnected || !count()) return;
    const base = localScrolling && Number.isFinite(localTargetFocus) ? localTargetFocus : Math.round(getFocus());
    const next = clampFocus(base + delta);
    animateTo(next, durationMs);
  };

  const runSimulation = (curFocus, releaseVelPx) => {
    stopAnim();
    if (!el.isConnected || !count()) return;
    const pitch = getGeom().pitch || 26;
    const sim = createShelfSimulation({
      position: curFocus,
      velocity: releaseVelPx,
      pitch,
      count: count(),
      repeatFill: wrapping(),
    });
    localTargetFocus = sim.targetFocus;
    if (el === stage) {
      state.shelfSim = sim;
      state.lastSim = {
        position: curFocus,
        velocity: releaseVelPx,
        pitch,
        repeatFill: wrapping(),
        targetFocus: sim.targetFocus,
        landingDuration: sim.landingDuration,
        coastDuration: sim.coastDuration,
        boundaryFallback: sim.boundaryFallback,
      };
    }
    el.__wkPinnedFocus = [Math.round(curFocus), Math.round(sim.targetFocus)];
    lastDetent = Math.round(curFocus);
    setScrolling(true);
    const step = (now) => {
      if (!el.isConnected) {
        animRaf = 0;
        setScrolling(false);
        return;
      }
      const { focus, done } = sim.evalAt(now);
      setFocus(focus);
      checkCrossingHaptic(focus);
      if (!done) {
        animRaf = requestAnimationFrame(step);
      } else {
        animRaf = 0;
        setFocus(sim.targetFocus);
        setScrolling(false);
        localTargetFocus = sim.targetFocus;
        if (el === stage) state.targetFocus = sim.targetFocus;
        settleCoversNow();
      }
    };
    animRaf = requestAnimationFrame(step);
  };

  el.addEventListener('pointerdown', (e) => {
    if (!count()) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stopAnim();
    setScrolling(false);
    dragging = true;
    axisLocked = '';
    moved = false;
    downBookEl = e.target?.closest?.('.bk') || null;
    pointerId = e.pointerId;
    captured = false;
    startX = e.clientX;
    startY = e.clientY;
    lastMoveT = performance.now();
    samples = [{ x: e.clientX, t: lastMoveT }];
    startFocus = getFocus();
    lastDetent = Math.round(startFocus);
    localTargetFocus = Math.round(startFocus);
    if (el === stage) state.targetFocus = localTargetFocus;
    // 注意：pointerdown 时不能立刻 setPointerCapture —— 捕获会让后续 click 的 target
    // 变成捕获元素（stage），书盒就永远收不到 click。等到横向锁定（确定是拖拽）再捕获，
    // 此时 click 已被 suppressClick 抑制，且 pointerleave 误断已移除（3.2-6）。
  });

  el.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== pointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!axisLocked && Math.hypot(dx, dy) > 12) {
      if (Math.abs(dy) > Math.abs(dx) * 1.15) {
        dragging = false;
        axisLocked = 'y';
        if (captured) {
          try {
            el.releasePointerCapture(e.pointerId);
          } catch {}
          captured = false;
        }
        return;
      }
      axisLocked = 'x';
      moved = true;
      setScrolling(true);
      el.classList.add('is-dragging');
      try {
        el.setPointerCapture(e.pointerId);
        captured = true;
      } catch {}
    }
    if (axisLocked !== 'x') return;

    const now = performance.now();
    lastMoveT = now;
    samples.push({ x: e.clientX, t: now });
    // 只保留最近 140ms 的样本（速度窗口 100ms + 余量）
    while (samples.length > 2 && now - samples[0].t > 140) samples.shift();

    const pitch = getGeom().pitch || 26;
    pending = withRubber(startFocus - dx / pitch);
    if (!moveRaf) {
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        if (pending != null) {
          setFocus(pending);
          checkCrossingHaptic(pending);
          pending = null;
        }
      });
    }
  });

  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('is-dragging');
    if (moveRaf) {
      cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
    if (pending != null) {
      setFocus(pending);
      checkCrossingHaptic(pending);
      pending = null;
    }
    if (captured && pointerId != null) {
      try {
        el.releasePointerCapture(pointerId);
      } catch {}
      captured = false;
    }
    const wasX = axisLocked === 'x';
    const tappedBook = downBookEl;
    downBookEl = null;
    pointerId = null;
    axisLocked = '';
    if (wasX) {
      const now = performance.now();
      const pauseMs = now - lastMoveT;
      // 3.2-3：最近 100ms 加权回归 + 停顿 >80ms 渐进清零
      const pointerVel = decayReleaseVelocity(computeReleaseVelocity(samples, now), pauseMs);
      const focusVel = -pointerVel; // 指针向右滑(+) → 书架索引左移(-)
      runSimulation(getFocus(), focusVel);
    } else {
      setScrolling(false);
      // 若 pointerdown 打断了弹簧收尾帧（肉眼已居中但差几像素），松手时立即归整，避免吞掉紧随其后的 click
      const cur = getFocus();
      const nearest = clampFocus(Math.round(cur));
      const delta = Math.abs(cur - nearest);
      if (delta > 1e-4 && delta < 0.25) {
        setFocus(nearest);
      } else if (delta >= 0.25) {
        runSimulation(cur, 0);
      }
      // 若按下在封面边缘，按压缩放或微移导致 pointerup 落出 .bk 之外使浏览器未派发 click，补发一次点击
      if (
        !moved &&
        tappedBook &&
        e?.type === 'pointerup' &&
        Math.hypot((e.clientX ?? startX) - startX, (e.clientY ?? startY) - startY) <= 12 &&
        e.target?.closest?.('.bk') !== tappedBook
      ) {
        queueMicrotask(() => {
          if (!suppressClick && tappedBook.isConnected) tappedBook.click();
        });
      }
    }
    if (moved) {
      suppressClick = true;
      setTimeout(() => {
        suppressClick = false;
      }, 90);
    }
    moved = false;
  };

  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', (e) => {
    if (!dragging) return;
    samples = [];
    end(e);
  });
  // 指针移出书架后又松开（无 capture 的情况）也要结束手势，避免 dragging 卡死。
  const onWinPointerUp = (e) => {
    if (dragging && el.isConnected) end(e);
  };
  const onWinPointerCancel = () => {
    if (dragging && el.isConnected) end();
  };
  window.addEventListener('pointerup', onWinPointerUp);
  window.addEventListener('pointercancel', onWinPointerCancel);
  // 不再监听 pointerleave：捕获后指针脱离视口仍可继续拖动（3.2-6）。

  /* ---- 触控板 / 滚轮：直接累加位置 + 100ms 闲置防抖后交给同一套仿真收敛（3.2-6） ---- */

  const flushWheel = (now) => {
    wheelRaf = 0;
    const pitch = getGeom().pitch || 26;
    const next = withRubber(wheelSetFocus + wheelPx / pitch);
    wheelSetFocus = next;
    setFocus(next);
    checkCrossingHaptic(next);
    const consumed = wheelPx;
    wheelPx = 0;
    wheelSamples.push({ delta: consumed, t: now });
    while (wheelSamples.length > 2 && now - wheelSamples[0].t > 140) wheelSamples.shift();
    if (wheelIdleTimer) clearTimeout(wheelIdleTimer);
    wheelIdleTimer = setTimeout(() => {
      wheelIdleTimer = 0;
      settleWheel();
    }, WHEEL_IDLE_MS);
  };

  const settleWheel = () => {
    const now = performance.now();
    let total = 0;
    let span = 0;
    for (const s of wheelSamples) {
      const age = now - s.t;
      if (age > VELOCITY_WINDOW_MS) continue;
      total += s.delta;
      span = Math.max(span, age);
    }
    const pitch = getGeom().pitch || 26;
    const wheelVel = span > 0 ? (total / span) * 1000 : 0; // px/s → focus px/s
    wheelSamples.length = 0;
    const cur = getFocus();
    if (Math.abs(cur - Math.round(cur)) < 1e-3 && Math.abs(wheelVel) < MIN_FLING_VEL) {
      setScrolling(false);
      return;
    }
    // wheel px/s 与 focus 空间 px/s 同量纲：滚轮累计位移 / 时间
    runSimulation(cur, wheelVel);
  };

  el.addEventListener(
    'wheel',
    (e) => {
      if (!count()) return;
      const isHorizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) >= 1;
      const isShiftWheel = e.shiftKey && Math.abs(e.deltaY) >= 1;
      if (!isHorizontal && !isShiftWheel) return;
      const delta = isHorizontal ? e.deltaX : e.deltaY;
      if (Math.abs(delta) < 1) return;
      e.preventDefault();
      stopAnim();
      setScrolling(true);
      if (!wheelRaf) {
        wheelSetFocus = getFocus();
        if (wheelIdleTimer) {
          clearTimeout(wheelIdleTimer);
          wheelIdleTimer = 0;
        }
        wheelRaf = requestAnimationFrame(flushWheel);
      }
      // delta>0（向右/向下滚）→ 下一本
      wheelPx += delta;
    },
    { passive: false }
  );

  return {
    get suppressClick() {
      return suppressClick;
    },
    animateTo,
    stepFocus: stepFocusLocal,
    destroy() {
      stopAnim();
      if (moveRaf) {
        cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      if (wheelRaf) {
        cancelAnimationFrame(wheelRaf);
        wheelRaf = 0;
      }
      if (wheelIdleTimer) {
        clearTimeout(wheelIdleTimer);
        wheelIdleTimer = 0;
      }
      window.removeEventListener('pointerup', onWinPointerUp);
      window.removeEventListener('pointercancel', onWinPointerCancel);
    },
    get dragging() {
      return dragging;
    },
    get isScrolling() {
      return localScrolling;
    },
    /** 测试/调试：直接跑一次物理仿真（focus-space 速度 px/s）。 */
    fling(focusVelPx) {
      runSimulation(getFocus(), focusVelPx);
    },
    wheelBy(deltaPx) {
      stopAnim();
      const pitch = getGeom().pitch || 26;
      const target = withHardClamp(getFocus() + deltaPx / pitch);
      animateTo(target, 0);
      return target;
    },
  };
}

function openBook(id) {
  const targetBook = state.books.find((b) => String(b.id) === String(id));
  if (targetBook?.title) {
    try {
      sessionStorage.setItem('wk.pendingBookTitle', JSON.stringify({ id, title: targetBook.title }));
    } catch {}
  }
  location.href = `/read.html?id=${encodeURIComponent(id)}`;
}

/* ---------------- 拖拽 / 滚轮 / 键盘 ---------------- */

const discoverDrag = attachShelfDrag(stage, {
  getFocus: () => state.focus,
  setFocus: (v) => {
    state.focus = v;
    layout();
  },
  count: () => state.stageBooks.length,
  getGeom: () => state.geom || geometry(stage.clientWidth || (wideModeEnabled() ? 520 : 342)),
  // 3.2-4：repeatFill 由偏好透传（不再在发现页硬编码 true / length>=2）。
  repeatFill: () => state.repeatFill,
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && inlineSearch.isOpen) {
    inlineSearch.close();
    return;
  }
  if (document.querySelector('.subpage') || inlineSearch.isOpen || !$('#themeSheet').hidden) return;
  if (e.key === 'ArrowRight') stepFocus(1, 420);
  if (e.key === 'ArrowLeft') stepFocus(-1, 420);
  if (e.key === 'Enter' && state.stageBooks.length) {
    const b = focusedStageBook();
    if (b) openStageCard(b, null);
  }
});

let resizeTimer = 0;
window.addEventListener('resize', () => {
  if (!state.stageBooks.length) return;
  const prevEdgeSlots = state.geom?.edgeSlots;
  applyWideLayout();
  const g = geometry(stage.clientWidth || (wideModeEnabled() ? 520 : 342));
  const wrapping = state.repeatFill && state.stageBooks.length >= 2;
  // FIX：宽屏<->手机切换会改变 edgeSlots，旧书池的“槽位->书”映射随之失效，
  // 只改 transform 会让舞台中心书与底部/右侧详情错位。必须重建书池（含左右重复槽）。
  if (wrapping && prevEdgeSlots != null && g.edgeSlots !== prevEdgeSlots && !stageCollapse.active) {
    stage.__wkBuildSig = '';
    stage.__wkLaidKey = '';
    renderAll();
    if (wideState.enabled) updateWideInfo(true);
    return;
  }
  state.geom = g;
  // 列表/宫格模式下舞台是「height:0 折叠」状态：只更新待恢复高度，别把书架撑出来
  if (stageCollapse.active) stageCollapse.height = `${g.rowH}px`;
  else stage.style.height = `${g.rowH}px`;
  stage.dataset.geom = JSON.stringify({
    w: g.w,
    offsetX: g.offsetX,
    spine: g.spine,
    cover: g.cover,
    bodyH: g.bodyH,
    depth: g.depth,
    pitch: g.pitch,
    baseY: g.baseY,
    start: g.start,
    edgeSlots: g.edgeSlots,
    footprint: g.footprint,
    faceMatrix: g.faceMatrix,
    spineMatrix: g.spineMatrix,
  });
  const els = stage.__wkEls || [...stage.querySelectorAll('.bk')];
  els.forEach((el) => syncBookGeom(el, g));
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    resizeTimer = 0;
    fitSpineTitles(stage);
  }, 60);
  layout();
  if (wideState.enabled) updateWideInfo(true);
});

/* ---------------- 主题/配色切换：重建地面渐变纹理 ---------------- */

function refreshAllFloorGradients() {
  document.querySelectorAll('.shelf-stage').forEach((el) => refreshFloorGradient(el));
  if (wideState.enabled && state.stageBooks.length) updateWideInfo(true);
}
window.addEventListener('wk:prefs-change', refreshAllFloorGradients);
try {
  const mo = new MutationObserver(() => refreshAllFloorGradients());
  mo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme', 'data-monet'],
  });
} catch {}
try {
  window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', refreshAllFloorGradients);
} catch {}

/* ---------------- 原版内联搜索展开 / GlassMenuStretch / FeedRefresh ---------------- */

const SEARCH_FIELD_HINTS = {
  all: '搜索书名 / 作者 / 标签…',
  title: '搜索书名…',
  author: '搜索作者…',
  tags: '搜索标签（阅读中 / 未开始 / 作者）…',
  id: '搜索档案编号（如 WK-…）…',
};

const { createInlineSearchController } = createInlineSearchModule({
  state,
  openBook: (...args) => openBook(...args),
  openTargetFromDiscover: (...args) => openTargetFromDiscover(...args),
});
const inlineSearch = createInlineSearchController();

installDiscoverRegionBar();
// wkRelayoutDiscover 统一由底部主入口定义，避免重复调用 applyDiscoverFilter()

/* ---------------- FeedRefresh：发现页顶部下拉刷新 ---------------- */

// 源码 lib/pages.dart FeedRefresh：RefreshIndicator.noSpinner（无 spinner，只出细进度线）+
// 已有书不回退加载占位。这里补上跟手阻尼、松手回弹与真实重新拉取；
// 手势物理/回弹曲线在 loading-motion.js 内，发现页只需提供元素与刷新回调。
const feedRefresh = createFeedRefresh({
  root: document.getElementById('tabDiscover'),
  content: document.getElementById('tabDiscover'),
  bar: document.getElementById('feedRefreshBar'),
  canStart: () =>
    !inlineSearch.isOpen && !document.querySelector('.subpage') && !document.querySelector('.app[hidden]'),
  onRefresh: async () => {
    const ok = await load({ mode: 'refresh' });
    haptics.play(ok ? 'success' : 'error');
  },
});
feedRefresh?.setOnArm(() => haptics.play('selection'));
installLoadingDebug({ feedRefresh, entrance: shelfEntrance });
window.wkFeedRefresh = feedRefresh;

$('#openBtn')?.addEventListener('click', () => {
  if (!state.stageBooks.length) return;
  haptics.play('action');
  const b = focusedStageBook();
  if (!b) return;
  if (b.isSeries) openSubroute(`series/discover/${encodeURIComponent(String(b.seriesKey))}`);
  else openBook(b.id);
});

$('#prevBtn')?.addEventListener('click', () => {
  haptics.play('shelfStep');
  stepFocus(-1, 420);
});
$('#nextBtn')?.addEventListener('click', () => {
  haptics.play('shelfStep');
  stepFocus(1, 420);
});

const { importFiles, epubReleaseLog } = createImporterModule({
  state,
  toast,
  isAdminMode,
  requireAdminForWrite,
  load: (...args) => load(...args),
  openBook: (...args) => openBook(...args),
});

/** 发现页 3D 书架不变量快照：只读，供 E2E/Console 验收；不影响产品逻辑。 */
function buildShelfSyncSnapshot(reason = '') {
  const count = state.stageBooks.length;
  const idx = currentDiscoverIndex();
  const book = idx >= 0 ? state.stageBooks[idx] || null : null;
  const els = stage.__wkEls || [];
  const focusEl = els.find((e) => e.classList.contains('is-focus')) || null;
  const wideCards = [...document.querySelectorAll('.shelf-wide__card')].filter((c) => !c.hidden);
  wideCards.sort((a, b) => Number(b.style.zIndex || 0) - Number(a.style.zIndex || 0));
  const wideCard = wideCards[0] || null;
  const expectedPager = count ? `${pad2(idx + 1)} / ${pad2(count)}` : '00 / 00';
  const stageBookCount = stage?.dataset.bookCount ?? '';
  const domBookId = focusEl?.dataset.bookId || focusEl?.dataset.id || '';
  const wideTitle = wideCard?.querySelector('.shelf-wide__title')?.textContent ?? null;
  const active3d =
    count > 0 &&
    !stageCollapse.active &&
    !stage.hidden &&
    !state.skeletonActive &&
    !['list', 'grid'].includes(state.discoverView);
  const lowPerfFlat = document.documentElement.classList.contains('wk-flat-shelf');
  const ok =
    !active3d ||
    (stageBookCount === String(count) &&
      (lowPerfFlat || els.length >= count) &&
      (lowPerfFlat || !focusEl || domBookId === String(book?.id ?? '')) &&
      pagerText?.textContent === expectedPager &&
      focusTitle?.textContent === (book?.title || '') &&
      (!wideState.enabled || !wideCard || wideTitle === (book?.title || '')));
  return {
    reason,
    at: Date.now(),
    discoverView: state.discoverView,
    count,
    stageBookCount,
    stageEls: els.length,
    focus: state.focus,
    targetFocus: state.targetFocus,
    idx,
    focusSlot: stage?.__wkFocusSlot ?? -1,
    bookId: book?.id ?? null,
    bookTitle: book?.title ?? null,
    domBookId,
    pager: pagerText?.textContent || '',
    expectedPager,
    focusTitle: focusTitle?.textContent || '',
    wideEnabled: wideState.enabled,
    wideTitle,
    ok,
  };
}

window.wkShelfDebug = {
  getFocus: () => state.focus,
  syncSnapshot: (reason = 'debug') => buildShelfSyncSnapshot(reason),
  // 发现页视图模式 / 3D 舞台尺寸（L 组验收：默认 shelfList、390 满宽、1280 场景 ≤760）
  discoverView: () => state.discoverView,
  stageWidth: () => stage.getBoundingClientRect().width,
  stageHeight: () => stage.getBoundingClientRect().height,
  isAdmin: () => isAdminMode(),
  // 发现页 3D 书架当前套卡（只读调试/验收用）
  cards: () =>
    state.stageBooks.map((b) => ({
      id: b.id,
      title: b.title,
      author: b.author || '',
      isSeries: !!b.isSeries,
      volumeCount: b.volumeCount || 1,
      coverBookId: b.coverBookId || null,
      badge: b.volBadge || '',
      seriesKey: b.seriesKey || null,
    })),
  filteredCount: () => state.filteredBooks.length,
  epubReleases: () => epubReleaseLog.slice(),
  setFocus: (v) => {
    state.focus = v;
    state.targetFocus = Math.round(v);
    layout();
  },
  // ---- P2 物理验收钩子（只读/数值，不参与产品逻辑） ----
  physics: () => ({ ...SHELF_PHYSICS }),
  geometryOf: (width) => geometry(width),
  geometryConstants: () => ({ ...SHELF_GEOMETRY }),
  /** 3.1.2-3 书脊竖排 runs（与 archive_spine_title.dart 同语义的纯函数，验收用） */
  spineRuns: (title) => archiveSpineRuns(title),
  repeatFill: () => state.repeatFill,
  isScrolling: () => state.isScrolling,
  targetFocus: () => state.targetFocus,
  lastSim: () => state.lastSim,
  /** 纯数值：按 {position,velocity,pitch,count,repeatFill,timesMs} 跑一遍仿真并采样。 */
  simulate: ({ position = 0, velocity = 0, pitch = 25.706, count = 8, repeatFill = true, timesMs = [] } = {}) => {
    const sim = createShelfSimulation({ position, velocity, pitch, count, repeatFill });
    return {
      targetFocus: sim.targetFocus,
      coastDuration: sim.coastDuration,
      landingDuration: sim.landingDuration,
      handoffPos: sim.handoffPos,
      handoffVel: sim.handoffVel,
      boundaryFallback: sim.boundaryFallback,
      constrained: sim.constrained,
      isSpring: sim.isSpring,
      startMs: sim.startMs,
      endTime: sim.endTime(),
      samples: sim.sample(timesMs),
    };
  },
  computeReleaseVelocity,
  decayReleaseVelocity,
  rubberBand,
  /** 真实拖拽/滚轮控制器（供 CDP 手势测试后读状态）。 */
  drag: () => discoverDrag,
  wide: () => ({
    enabled: wideState.enabled,
    viewport: [window.innerWidth, window.innerHeight],
    wrapWidth: wideState.wrap ? wideState.wrap.getBoundingClientRect().width : 0,
    shelfWidth: wideState.shelfBox ? wideState.shelfBox.getBoundingClientRect().width : 0,
    infoWidth: wideState.info ? wideState.info.getBoundingClientRect().width : 0,
    gap: wideState.wrap
      ? wideState.wrap.getBoundingClientRect().width -
        (wideState.shelfBox?.getBoundingClientRect().width || 0) -
        (wideState.info?.getBoundingClientRect().width || 0)
      : 0,
    idx: wideState.idx,
    lastSwitch: wideState.lastSwitch,
  }),
  settleSpineTitles: () => fitSpineTitles(stage),
  fling: (velPxPerSec) => {
    const pitch = state.geom?.pitch || 25.7;
    const count = state.stageBooks.length;
    const sim = createShelfSimulation({
      position: state.focus,
      velocity: velPxPerSec,
      pitch,
      count,
      repeatFill: state.repeatFill,
    });
    stopShelfAnim();
    let prev = Math.round(state.focus);
    return new Promise((resolve) => {
      const step = (now) => {
        const { focus, done } = sim.evalAt(now);
        state.focus = focus;
        layout();
        const crossed = focus > prev ? Math.floor(focus + 0.12) : focus < prev ? Math.ceil(focus - 0.12) : prev;
        if (crossed !== prev) {
          prev = crossed;
          haptics.play('shelfStep');
        }
        if (!done) {
          state.animRaf = requestAnimationFrame(step);
        } else {
          state.animRaf = 0;
          state.focus = sim.targetFocus;
          layout();
          resolve({ targetFocus: sim.targetFocus, landedMod: mod(Math.round(state.focus), Math.max(1, count)) });
        }
      };
      state.animRaf = requestAnimationFrame(step);
    });
  },
  // ---- 第 5 组验证钩子（只读；不参与产品逻辑） ----
  skeletonActive: () => state.skeletonActive,
  entranceStats: () => shelfEntrance.stats(),
  entranceHistory: () => shelfEntrance.history(),
  entranceMode: () => shelfEntrance.mode,
  lastFrameMs: () => state.__lastFrameMs || 0,
  geometry: () => state.geom,
  skeletonStatic: () => !!stage.__wkSkeletonStatic,
  /** 每个槽位的 y 位移 / 墨迹不透明度 / NO.WK 文字层不透明度（取聚焦槽位附近一段，避免漏掉中心） */
  slots: () => {
    const els = stage.__wkEls || [];
    const focusSlot = Number(stage.__wkFocusSlot);
    const center = Number.isFinite(focusSlot) && focusSlot >= 0 ? focusSlot : Math.floor(els.length / 2);
    const from = Math.max(0, center - 4);
    const to = Math.min(els.length, from + 24);
    return els.slice(from, to).map((el) => {
      const m = /translate3d\(([^,]+),\s*([^,]+)/.exec(el.style.transform || '');
      const mask = el.querySelector('.bk-ink-mask');
      const faceNo = el.querySelector('.bk-face-no');
      const faceWk = el.querySelector('.bk-face-wk');
      return {
        slot: Number(el.dataset.slot),
        skeleton: el.dataset.skeleton === '1',
        x: m ? +parseFloat(m[1]).toFixed(2) : null,
        y: m ? +parseFloat(m[2]).toFixed(2) : null,
        maskOpacity: mask ? Number(mask.style.opacity || '0') : null,
        maskDisplay: mask ? mask.style.display || '' : null,
        faceNo: faceNo ? faceNo.textContent : '',
        faceWk: faceWk ? faceWk.textContent : '',
        copyInFace: !!(el.querySelector('.bk-face .bk-face-no') && !el.querySelector('.bk-copy')),
        inkLoading: el.classList.contains('is-ink-loading'),
      };
    });
  },
  masks: () => {
    const all = [...stage.querySelectorAll('.bk-ink-mask')];
    return {
      total: all.length,
      shown: all.filter((m) => getComputedStyle(m).display !== 'none').length,
      opacity: all.length ? Number(all[0].style.opacity || '0') : null,
    };
  },
  // ---- A-3 导入验收钩子（真实走 importFiles 管线） ----
  importFile: (file) => importFiles([file]),
  importRows: () =>
    [...document.querySelectorAll('.wk-import-row')].map((el) => ({
      file: el.dataset.file || '',
      state: el.dataset.state || '',
      text: el.querySelector('[data-role="state"]')?.textContent || '',
      detail: el.querySelector('[data-role="detail"]')?.textContent || '',
      retryVisible: !(el.querySelector('[data-role="retry"]')?.hidden ?? true),
    })),
};

fileInput.addEventListener('change', () => {
  if (fileInput.files?.length) importFiles(fileInput.files);
  fileInput.value = '';
});
folderInput?.addEventListener('change', () => {
  if (folderInput.files?.length) importFiles(folderInput.files);
  folderInput.value = '';
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!isAdminMode()) return; // 游客不出现导入落点
  e.preventDefault();
  dragDepth += 1;
  drop.classList.add('is-on');
  drop.inert = false;
  drop.setAttribute('aria-hidden', 'false');
});
window.addEventListener('dragover', (e) => {
  if (isAdminMode()) e.preventDefault();
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) {
    drop.classList.remove('is-on');
    drop.inert = true;
    drop.setAttribute('aria-hidden', 'true');
  }
});
window.addEventListener('drop', (e) => {
  if (!isAdminMode()) return;
  e.preventDefault();
  dragDepth = 0;
  drop.classList.remove('is-on');
  drop.inert = true;
  drop.setAttribute('aria-hidden', 'true');
  if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files);
});

const bindDockHandlers = () => {
  window.wkDock?.setHandlers({
    onSelect: (tabName) => {
      if (inlineSearch.isOpen) inlineSearch.close({ immediate: true });
      window.wkNavigate?.(tabName);
    },
    onReselect: () => scrollActiveTabToTop(),
  });
};
bindDockHandlers();

window.wkRelayoutDiscover = ({ filter = false } = {}) => {
  applyWideLayout();
  const realW = stage ? stage.clientWidth || (wideModeEnabled() ? 520 : 342) : 342;
  const g = geometry(realW);
  const geomChanged =
    !state.geom || Math.abs((state.geom.w || 0) - (g.w || 0)) > 1 || state.geom.edgeSlots !== g.edgeSlots;
  if (filter || !state.stageBooks.length) {
    applyDiscoverFilter();
  }
  if (stage && (geomChanged || filter || !stage.__wkBuildSig)) {
    if (geomChanged) {
      stage.__wkBuildSig = '';
      stage.__wkLaidKey = '';
    }
    renderAll();
  } else {
    updateInfo(true);
    updateWideInfo(true);
  }
  requestAnimationFrame(() => {
    applyWideLayout();
    const afterW = stage ? stage.clientWidth : 0;
    if (stage && afterW > 0 && state.geom && Math.abs((state.geom.w || 0) - Math.min(afterW, 520)) > 1) {
      stage.__wkBuildSig = '';
      stage.__wkLaidKey = '';
      renderAll();
    }
  });
};
window.wkRefreshLibrary = () => load();
window.wkOpenImport = () => {
  if (!requireAdminForWrite('导入')) return;
  fileInput.click();
};
window.wkOpenFolderImport = () => {
  if (!requireAdminForWrite('导入')) return;
  folderInput?.click();
};

window.addEventListener('wk:prefs-change', () => {
  applyDiscoverFilter();
  renderAll();
});

(async function boot() {
  window.wkApplyVisualPrefs?.();
  const initialHash = location.hash.replace(/^#/, '');
  const usage = getAppPrefs().usage || {};
  const visTabs = window.wkDock?.getState?.().visibleTabs || ['discover', 'shelf', 'local', 'me'];

  if (initialHash) {
    if (['discover', 'shelf', 'local', 'me'].includes(initialHash)) {
      const safeTab = visTabs.includes(initialHash) ? initialHash : visTabs[0] || 'discover';
      switchMainTab(safeTab, { animate: false });
    } else {
      document.querySelector('.app')?.setAttribute('hidden', '');
    }
  } else {
    const preferredStart = visTabs.includes(usage.startPage) ? usage.startPage : visTabs[0] || 'discover';
    if (preferredStart !== 'discover') {
      switchMainTab(preferredStart, { animate: false });
    } else {
      runArchiveParts(document.getElementById('tabDiscover'));
    }
  }
  await load();
  bindDockHandlers();
  if (initialHash && !['discover', 'shelf', 'local', 'me'].includes(initialHash)) {
    window.wkNavigate?.(initialHash);
  } else if (!initialHash && !location.search && usage.openRecentOnLaunch) {
    const recent = getHistory()[0];
    if (recent?.bookId) {
      openBook(recent.bookId);
    }
  }
})();

/* ---------------- 本地 Tab 双区 3D 书架（SYNC / P2-03） ----------------
 * 本地 Tab 由 local-ui.js 渲染「本机 + 公共」平铺列表（不在本文件写域）。
 * 这里在不改 pages/local-ui 的前提下，为其增加上区 3D 书架 + 下区原列表的双区版式：
 * 读取 #tabLocal 列表行的真实数据（data-id / data-source / 标题 / 封面），
 * 复用 mountShelfStage 渲染立体书架；设置入口在 设置 → 使用方式。 */
const LOCAL_DUAL3D_KEY = 'wk.localDual3d';

function localDual3dEnabled() {
  try {
    const raw = window.localStorage.getItem(LOCAL_DUAL3D_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
    const prefs = JSON.parse(window.localStorage.getItem('wk.appPrefs') || '{}');
    return prefs?.usage?.localDual3d !== false;
  } catch {
    return true;
  }
}

function localDual3dCollapsed() {
  try {
    return window.localStorage.getItem('wk.localDual3dCollapsed') === '1';
  } catch {
    return false;
  }
}

function collectLocalDualBooks(root) {
  const rows = [...root.querySelectorAll('.wkl-row[data-id], .wkl-tile[data-id]')];
  const books = [];
  for (const row of rows) {
    const id = row.dataset.id;
    if (!id) continue;
    const source = row.dataset.source === 'public' ? 'public' : 'local';
    const title =
      row.querySelector('.wkl-row__title strong')?.textContent?.trim() ||
      row.querySelector('.wkl-tile__title')?.textContent?.trim() ||
      '未命名';
    const rowAuthor = row.querySelector('.wkl-row__meta span:first-child')?.textContent?.trim() || '';
    const meta = row.querySelector('.wkl-row__meta')?.textContent?.trim() || '';
    const tileAuthor = row.querySelector('.wkl-tile__meta span:last-child')?.textContent?.trim() || '';
    const author = rowAuthor || (meta ? meta.split('·')[0]?.trim() : '') || tileAuthor || '';
    const img = row.querySelector('img');
    const imgSrc = img?.getAttribute('src') || '';
    books.push({
      id,
      title,
      author,
      source,
      row,
      hasCover: Boolean(imgSrc),
      coverBookId: source === 'public' ? id : undefined,
      customCoverUrl: source === 'local' && imgSrc ? imgSrc : undefined,
      volBadge: source === 'local' ? '本机' : '',
    });
  }
  return books;
}

function renderLocalDual3dZone(host, root, books) {
  const enabled = localDual3dEnabled();
  let zone = host.querySelector('.wk-local-dual');
  if (!enabled) {
    zone?.remove();
    return;
  }
  if (host.hidden || host.clientWidth === 0) return;
  const activeFilter =
    root.querySelector('.wkl-seg [data-act="filter"].is-on')?.dataset.value === 'public' ? 'public' : 'local';
  const filterLabel = activeFilter === 'public' ? '公共书库' : '本机书籍';
  const collapsed = localDual3dCollapsed();
  const stageW = Math.round(host.clientWidth);
  const signature = collapsed
    ? `c|${activeFilter}|${books.length}`
    : `${stageW}|${activeFilter}|` +
      books
        .map(
          (book) =>
            `${book.source}:${book.id}:${book.title}:${book.author}:${book.hasCover ? 1 : 0}:${book.customCoverUrl || ''}`
        )
        .join('|');
  if (!zone) {
    zone = document.createElement('section');
    zone.className = 'wk-local-dual';
    host.insertBefore(zone, root);
  }
  if (zone.dataset.sig === signature) return;
  zone.dataset.sig = signature;
  zone.__wkCtrl?.destroy?.();
  zone.__wkCtrl = null;
  zone.innerHTML = `
    <div class="page-pad" style="padding-bottom:0;">
    <div class="wk-region-bar" data-region="local-shelf" data-target="shelf">
      <div class="wk-region-bar__head">
        <div class="wk-region-bar__sec">
          <div class="archive-section__top">
            <span class="archive-code">COLLECTION / REGION</span>
            <i class="archive-section__rule"></i>
            <b class="archive-section__dot"></b>
          </div>
          <h2 class="archive-section__title">立体书架</h2>
        </div>
      </div>
      <div class="wk-region-bar__tools">
        <button class="wk-glass-pill wk-region-bar__cat" data-local-dual="cycle-filter" title="切换来源分类">
          <span class="wk-region-bar__cat-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></span>
          <span>${filterLabel}</span>
          <!-- N16：原来是裸字符「⌄」，部分系统字体缺字形会变成 □；改成内联 SVG 折角。 -->
          <span class="wk-region-bar__chev" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span>
        </button>
        <span class="wk-region-bar__count">${books.length} 本</span>
        <span class="wk-region-bar__spacer"></span>
        <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-local-dual="toggle" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${collapsed ? '展开 3D 书架' : '收起 3D 书架'}" title="${collapsed ? '展开 3D 书架' : '收起 3D 书架'}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${collapsed ? 'm6 9 6 6 6-6' : 'm18 15-6-6-6 6'}"/></svg>
        </button>
        <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-local-dual="layout" aria-label="整体布局" title="整体布局">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.4"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.4"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.4"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.4"/></svg>
        </button>
      </div>
    </div>
    </div>
    ${
      collapsed
        ? ''
        : books.length
          ? `<div class="shelf-stage" id="localDualStage"></div>
             <div class="shelf-focus-bar" id="localDualFocusBar">
               <div class="shelf-focus-bar__copy">
                 <strong id="localDualFocusTitle">${esc(books[0].title)}</strong>
                 <span id="localDualFocusMeta">${esc(books[0].author || (books[0].source === 'local' ? '本机书籍' : '公共书库'))}</span>
               </div>
               <div class="shelf-focus-bar__pager">
                 <!-- N16：‹ › ↗ 也是易缺字形的裸字符，统一换成内联 SVG。 -->
                 <button class="page-btn" data-local-dual="prev" aria-label="上一本" title="上一本"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg></button>
                 <span class="archive-code" id="localDualPager">01 / ${String(books.length).padStart(2, '0')}</span>
                 <button class="page-btn" data-local-dual="next" aria-label="下一本" title="下一本"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m10 6 6 6-6 6"/></svg></button>
                 <button class="page-btn" data-local-dual="open-focus" aria-label="查看详情" title="查看详情"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M9 7h8v8"/></svg></button>
               </div>
             </div>`
          : `<div class="page-pad"><div class="wk-region-empty-note"><p>${
              activeFilter === 'local'
                ? '本机书库暂无书籍，点右上角导入图标添加本地书籍后会在这里显示立体书架。'
                : activeFilter === 'public'
                  ? '公共书库暂无书籍。'
                  : '本机与公共书库暂无书籍，点右上角导入图标添加书籍后会在这里显示立体书架。'
            }</p></div></div>`
    }`;
  zone.querySelector('[data-local-dual="cycle-filter"]')?.addEventListener('click', () => {
    const next = activeFilter === 'public' ? 'local' : 'public';
    const btn = root.querySelector(`.wkl-seg [data-act="filter"][data-value="${next}"]`);
    if (btn && !btn.disabled) btn.click();
    else root.querySelector('.wkl-seg [data-act="filter"][data-value="local"]')?.click();
  });
  zone.querySelector('[data-local-dual="layout"]')?.addEventListener('click', () => {
    openCollectionViewSheetP2({
      scope: 'local',
      target: 'shelf',
      onChange: () => {
        zone.dataset.sig = '';
        refreshLocalDual3d();
      },
    });
  });
  zone.querySelector('[data-local-dual="toggle"]')?.addEventListener('click', () => {
    const nextCollapsed = !localDual3dCollapsed();
    try {
      window.localStorage.setItem('wk.localDual3dCollapsed', nextCollapsed ? '1' : '0');
    } catch {}
    zone.dataset.sig = '';
    refreshLocalDual3d();
  });
  if (collapsed || !books.length || !window.wkMountShelfStage) return;
  const stage = zone.querySelector('#localDualStage');
  const titleEl = zone.querySelector('#localDualFocusTitle');
  const metaEl = zone.querySelector('#localDualFocusMeta');
  const pagerEl = zone.querySelector('#localDualPager');
  const savedById = zone.__wkFocusId ? books.findIndex((book) => String(book.id) === String(zone.__wkFocusId)) : -1;
  const savedLocalFocus = savedById >= 0 ? savedById : 0;
  const ctrl = window.wkMountShelfStage(
    stage,
    books.map((book) => ({ ...book, row: undefined })),
    {
      repeatFill: books.length >= 2,
      initialFocus: savedLocalFocus,
      onFocusChange: (book, idx, count) => {
        zone.__wkFocusIdx = idx;
        zone.__wkFocusId = book?.id || '';
        if (titleEl) titleEl.textContent = book.title;
        if (metaEl) metaEl.textContent = book.author || (book.source === 'local' ? '本机书籍' : '公共书库');
        if (pagerEl) pagerEl.textContent = `${String(idx + 1).padStart(2, '0')} / ${String(count).padStart(2, '0')}`;
      },
      onOpenDetail: (id, coverEl) => {
        const target = books.find((book) => String(book.id) === String(id));
        if (target && target.source === 'public') {
          const usage = getAppPrefs().usage || {};
          if (usage.directReading && (usage.directPages || []).includes('local')) {
            openBook(target.id);
          } else {
            window.wkOpenDetail?.(target.id, coverEl || null);
          }
          return;
        }
        if (target?.row?.isConnected) {
          target.row.click();
          return;
        }
        const sel = `.wkl-row[data-id="${CSS.escape(String(id))}"], .wkl-tile[data-id="${CSS.escape(String(id))}"]`;
        const liveRow = root.querySelector(sel);
        if (liveRow) {
          liveRow.click();
        }
      },
    }
  );
  zone.__wkCtrl = ctrl;
  zone.querySelector('[data-local-dual="prev"]')?.addEventListener('click', () => ctrl?.stepFocus?.(-1, 420));
  zone.querySelector('[data-local-dual="next"]')?.addEventListener('click', () => ctrl?.stepFocus?.(1, 420));
  zone.querySelector('[data-local-dual="open-focus"]')?.addEventListener('click', () => {
    const idx = mod(Math.round(Number(ctrl?.getFocus?.() || 0)), books.length);
    const target = books[idx];
    if (!target) return;
    if (target.source === 'public') {
      const focusCover =
        stage?.querySelector('.bk.is-focus .bk-art-box') || stage?.querySelector('.bk.is-focus .bk-face') || null;
      const usage = getAppPrefs().usage || {};
      if (usage.directReading && (usage.directPages || []).includes('local')) {
        openBook(target.id);
      } else {
        window.wkOpenDetail?.(target.id, focusCover);
      }
      return;
    }
    const sel = `.wkl-row[data-id="${CSS.escape(String(target.id))}"], .wkl-tile[data-id="${CSS.escape(String(target.id))}"]`;
    const liveRow = root.querySelector(sel);
    if (liveRow) liveRow.click();
  });
}

function normalizeLocalSeedBooks(seedList) {
  if (!Array.isArray(seedList) || !seedList.length) return [];
  return seedList.map((book) => ({
    id: book.id,
    title: book.title || '未命名',
    author: book.author || '',
    source: book.source === 'local' ? 'local' : 'public',
    row: null,
    hasCover: Boolean(book.hasCover),
    coverBookId: book.source === 'local' ? undefined : book.id,
    volBadge: book.source === 'local' ? '本机' : '',
  }));
}

function refreshLocalDual3d() {
  const host = document.getElementById('tabLocal');
  if (!host) return;
  const root = host.querySelector('[data-wk-local-ui]');
  if (!root) return;
  const books = collectLocalDualBooks(root);
  renderLocalDual3dZone(host, root, books);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.wkLocalDual3d = { refresh: refreshLocalDual3d, enabled: localDual3dEnabled };
  window.addEventListener('wk:local-dual-change', () => refreshLocalDual3d());
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', () => refreshLocalDual3d(), { once: true });
  else setTimeout(() => refreshLocalDual3d(), 0);
}
