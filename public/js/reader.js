import { createImageViewerModule } from './reader/image-viewer.js';
import { createDictionaryUiModule } from './reader/dictionary-ui.js';
import { createIllustrationsModule } from './reader/illustrations.js';
import { createPostRenderModule } from './reader/post-render.js';

/**
 * 阅读器主控逻辑（reader.js）
 * 集成：ReaderEngine (横竖排+分页滚动+字符锚点)、ReaderTurnAnimator (真双层4特效)、
 * 6栏底栏、286.67px 500格滑块、目录0.64vh抽屉、AA 104px网格、自动滚动、音量键160ms、
 * 长按选句工具栏、书签批注、TTS听书
 */
import { buildChapterVersionToken, getCachedChapter, putCachedChapter } from './chapter-cache.js';
import { ReaderEngine } from './reader-engine.js';
import { ReaderTurnAnimator } from './reader-turn.js';
import {
  createNoteDrawer,
  createStatusBand,
  debounce,
  highlightLanding,
  readerBgGallery,
  renderToc,
  resolveNumberJump,
  searchInBook,
  searchInChapter,
} from './reader-chrome.js';
import { applyKinsoku } from './reader-layout.js';
import { attachSheetPullDismiss } from './pages.js';
import { haptics } from './haptics.js';
import { closeQuoteCard, downloadBlob, isQuoteCardOpen, openQuoteCardPreview } from './share-card.js';
import {
  FOLLOW_APP,
  deleteFont,
  ensureFontFaceForChoice,
  fontChoiceLabel,
  fontOptions,
  getCatalogSync,
  installAppFontRuntime,
  loadFontCatalog,
  readerFontChoice,
  readerFontLabel,
  uploadFontFile,
} from './fonts.js';
import {
  getReaderSettings,
  saveReaderSettings,
  resetReaderSettings,
  getAppPrefs,
  getBookmarks,
  addBookmark,
  removeBookmark,
  recordHistory,
  recordReadingSeconds,
  recordTurn,
  recordTap,
  getLocalAnchor,
  saveLocalAnchor,
  getHapticPrefs,
  saveHapticPrefs,
  getSeries,
  updateBookmark,
} from './store.js';
import { profileSync } from './profile-sync.js';

// 阅读页同样需要 App 字体（顶栏/抽屉）与正文动态字体：
// 安装运行时后 --wk-app-font 会跟随 appPrefs，正文由 reader-engine 读取同一解析器。
installAppFontRuntime();

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const params = new URLSearchParams(location.search);
const serverBookId = params.get('id');
const localBookId = params.get('local');
const seriesBookId = params.get('series');
if (!serverBookId && !localBookId && !seriesBookId) location.replace('/');
/* 三种入口：
 *  - server：read.html?id=<uuid>（原有服务端书库路径，行为保持不变）
 *  - local：read.html?local=<local-db id>（P6-L 私有书库单书）
 *  - series：read.html?series=<wk.series id>（P6-L 真合订本，跨卷连续章节）
 */
const readerMode = serverBookId ? 'server' : localBookId ? 'local' : 'series';
const isServerBook = readerMode === 'server';
// 服务端书沿用 UUID；本机书/合订本用带前缀的稳定 key 存进度、锚点、书签与历史。
const bookId = isServerBook ? serverBookId : readerMode === 'local' ? `local:${localBookId}` : `series:${seriesBookId}`;

const TONES = {
  system: { bg: '#F7F7F2', fg: '#30352F', name: '纸白' },
  milk: { bg: '#F6F5EF', fg: '#30352F', name: '奶白' },
  parchment: { bg: '#EDE2CA', fg: '#30352F', name: '羊皮纸' },
  sage: { bg: '#E4EBDD', fg: '#30352F', name: '浅苔' },
  night: { bg: '#191919', fg: '#CBCBCB', name: '夜读' },
};

let settings = getReaderSettings();
// v0.5.6 ReaderPreferences 默认 chapterEntrance=false；旧设置记录没有该键，
// 这里补一个本地默认值，不写回 store.js（不在本路改动范围）。
if (typeof settings.chapterEntrance !== 'boolean') settings.chapterEntrance = false;
/* P3 新增偏好（store.js 不在本路改动范围，统一放在 reader.js 的本地增量层里） */
const P3_DEFAULTS = {
  respectBookSpacing: false, // 尊重原书段距/恢复原书段距
  inkStrength: 0.82, // 夜读文字亮度 0.35..1.0
  independentStyle: false, // 排版范围「本书独立」
  spreadAuto: false, // 原版 ≥720 自动双页（默认关，保持 D-2 legacy880 基线）
  verticalSpread: false, // FIX-P2-07（Batch C 收口）：竖排 RTL 双页，opt-in；默认关以保 P3/D-2 竖排单页基线
  edgeBrightness: false, // 左边缘滑动调亮度（默认关）
  showStatusBand: false, // 顶部时间/电量薄信息层
  infoFontSize: 10.5,
  statusOffsetY: 0,
  statusMarginX: 18,
  bgImageId: '',
  bgMode: 'color', // color | image
  bgOpacity: 0.35,
  bgFit: 'cover',
  autoPageSeconds: 8,
  chapterTitleMarquee: true,
  findTab: 'chapter',
  focusMode: false,
  keepScreenOn: false, // P0-08：与 navigator.wakeLock 实际状态一致
  brightnessFollowSystem: true, // P0-13：亮度跟随系统
  readingBrightness: 1, // P0-13：阅读亮度 0.3..1（非跟随系统时生效）
  marginMode: 'both', // P0-13：页边距联动 左右/左/右/上/下
};
for (const [key, value] of Object.entries(P3_DEFAULTS)) {
  if (settings[key] === undefined || settings[key] === null) settings[key] = value;
}

/* ==========================================================================
   P1-08：帧率偏好 → 真实 rAF 调速器（省电 30fps 每个回调链 >= 33ms）
   阅读页不加载 settings-pages.js，这里安装同样实现；设置页改动通过
   localStorage + storage 事件 / wk:frame-rate-change 事件在本页生效。
   ========================================================================== */
const READER_FRAME_RATE_KEY = 'wk.frameRatePref';
const READER_FRAME_RATE_CAPS = { auto: 0, high: 120, eco: 30 };

function readReaderFrameRateMode() {
  try {
    const raw = JSON.parse(localStorage.getItem(READER_FRAME_RATE_KEY) || 'null');
    return ['auto', 'high', 'eco'].includes(raw?.mode) ? raw.mode : 'auto';
  } catch {
    return 'auto';
  }
}

function installReaderFrameRateGovernor() {
  if (window.__wkFrameRateGovernorInstalled) return window.wkFrameRate;
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  let mode = readReaderFrameRateMode();
  let cap = READER_FRAME_RATE_CAPS[mode] || 0;
  let overrideCap = 0;
  const intervals = [];
  const state = { calls: 0, callbacks: 0, throttled: 0 };
  const effectiveCap = () => overrideCap || cap;
  const refresh = () => {
    mode = readReaderFrameRateMode();
    cap = READER_FRAME_RATE_CAPS[mode] || 0;
    document.documentElement.dataset.frameRate = mode;
    return effectiveCap();
  };
  refresh();
  document.documentElement.dataset.frameRate = mode;
  window.addEventListener('wk:frame-rate-change', refresh);
  window.addEventListener('storage', (event) => {
    if (event && event.key === READER_FRAME_RATE_KEY) refresh();
  });

  // 队列式调度：同一时钟统一派发，回调内部再次 rAF 排到下一拍（避免逐帧重置 last 击穿节流）。
  const pending = new Map();
  let nextHandle = 1;
  let loopHandle = 0;
  let lastDispatchTs = 0;
  function scheduleLoop() {
    if (loopHandle) return;
    loopHandle = nativeRaf(dispatchLoop);
  }
  function dispatchLoop(ts) {
    loopHandle = 0;
    const limit = effectiveCap();
    if (!limit) {
      const batch = [...pending.entries()];
      pending.clear();
      for (const [, callback] of batch) {
        try {
          nativeRaf(callback);
        } catch (error) {
          setTimeout(() => {
            throw error;
          }, 0);
        }
      }
      lastDispatchTs = 0;
      return;
    }
    const minDelta = 1000 / limit - 1;
    if (lastDispatchTs && ts - lastDispatchTs < minDelta) {
      scheduleLoop();
      return;
    }
    const delta = lastDispatchTs ? ts - lastDispatchTs : 0;
    lastDispatchTs = ts;
    if (delta > 0) {
      intervals.push(delta);
      if (intervals.length > 600) intervals.shift();
    }
    const batch = [...pending.entries()];
    pending.clear();
    for (const [, callback] of batch) {
      state.callbacks += 1;
      try {
        callback(ts);
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
    if (pending.size) scheduleLoop();
  }

  window.requestAnimationFrame = function readerFrameRateRaf(callback) {
    if (typeof callback !== 'function') return nativeRaf(callback);
    state.calls += 1;
    if (!effectiveCap()) {
      state.callbacks += 1;
      return nativeRaf(callback);
    }
    const handle = nextHandle++;
    pending.set(handle, callback);
    scheduleLoop();
    return handle;
  };
  window.cancelAnimationFrame = function readerFrameRateCancel(handle) {
    if (pending.has(handle)) {
      pending.delete(handle);
      return;
    }
    nativeCancel(handle);
  };

  function measure(durationMs = 800) {
    return new Promise((resolve) => {
      const stamps = [];
      const started = performance.now();
      const step = (now) => {
        stamps.push(now);
        if (now - started >= durationMs) {
          const deltas = stamps
            .slice(1)
            .map((value, index) => value - stamps[index])
            .filter((value) => value > 0);
          const total = deltas.reduce((sum, value) => sum + value, 0);
          const sorted = deltas.slice().sort((a, b) => a - b);
          resolve({
            mode,
            cap: effectiveCap(),
            effectiveCap: effectiveCap(),
            frames: stamps.length,
            avgIntervalMs: deltas.length ? Math.round((total / deltas.length) * 10) / 10 : 0,
            medianMs: sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10 : 0,
            maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
            avgFps: total > 0 ? Math.round((1000 * deltas.length) / total) : 0,
            overrideCap,
          });
          return;
        }
        window.requestAnimationFrame(step);
      };
      window.requestAnimationFrame(step);
    });
  }

  const api = {
    installed: true,
    get mode() {
      return mode;
    },
    get cap() {
      return effectiveCap();
    },
    get overrideCap() {
      return overrideCap;
    },
    setOverride(value) {
      overrideCap = Math.max(0, Number(value) || 0);
      return effectiveCap();
    },
    refresh,
    measure,
    stats() {
      return {
        mode,
        cap,
        overrideCap,
        calls: state.calls,
        callbacks: state.callbacks,
        throttled: state.throttled,
        avgIntervalMs: intervals.length
          ? Math.round((intervals.reduce((sum, value) => sum + value, 0) / intervals.length) * 10) / 10
          : 0,
      };
    },
  };
  window.__wkFrameRateGovernorInstalled = true;
  window.wkFrameRate = api;
  return api;
}

installReaderFrameRateGovernor();

/* ---------------- P1-08：adaptWhenOffline → 低性能 + 恢复 ---------------- */
function applyReaderOfflineAdaptation() {
  const enabled = getAppPrefs().usage?.adaptWhenOffline === true;
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const current = window.__wkOfflineAdapt || null;
  if (enabled && offline && !current?.active) {
    const before = {
      reduceMotion: document.documentElement.classList.contains('wk-reduce-motion'),
      frameRateOverride: window.wkFrameRate?.overrideCap || 0,
    };
    document.documentElement.dataset.wkOffline = '1';
    document.documentElement.classList.add('wk-reduce-motion');
    document.body?.classList.add('r-offline-adapted');
    const cap = window.wkFrameRate?.setOverride(30) || 30;
    window.__wkOfflineAdapt = { active: true, lowPerf: true, before, cap, at: Date.now() };
    window.dispatchEvent(new CustomEvent('wk:offline-adapt', { detail: window.__wkOfflineAdapt }));
    return window.__wkOfflineAdapt;
  }
  if (current?.active && (!offline || !enabled)) {
    const before = current.before || {};
    delete document.documentElement.dataset.wkOffline;
    if (!before.reduceMotion) document.documentElement.classList.remove('wk-reduce-motion');
    document.body?.classList.remove('r-offline-adapted');
    window.wkFrameRate?.setOverride(before.frameRateOverride || 0);
    window.__wkOfflineAdapt = { active: false, restored: true, before, at: Date.now() };
    window.dispatchEvent(new CustomEvent('wk:offline-adapt', { detail: window.__wkOfflineAdapt }));
    return window.__wkOfflineAdapt;
  }
  return current;
}

window.addEventListener('online', applyReaderOfflineAdaptation);
window.addEventListener('offline', applyReaderOfflineAdaptation);
setTimeout(applyReaderOfflineAdaptation, 0);

// 本书独立排版：localStorage['wk.reader.book.<id>'] 覆盖全局排版（主题仍走全局）
const independentKey = `wk.reader.book.${bookId}`;
function readIndependentSettings() {
  try {
    return JSON.parse(localStorage.getItem(independentKey) || 'null');
  } catch {
    return null;
  }
}
function loadIndependentSettings() {
  const per = readIndependentSettings();
  if (!per || per.independentStyle !== true) return;
  settings = { ...settings, ...per };
}
function persistReaderSettings(patch) {
  settings = { ...settings, ...patch };
  if (settings.independentStyle === true) {
    const prev = readIndependentSettings() || {};
    try {
      localStorage.setItem(independentKey, JSON.stringify({ ...prev, ...patch, independentStyle: true }));
    } catch {}
    // 主题/夜读等全局观感仍写回全局，避免离开本书后行为突变
    const globalOnly = {};
    for (const k of [
      'theme',
      'showStatusBand',
      'infoFontSize',
      'statusOffsetY',
      'statusMarginX',
      'bgImageId',
      'bgMode',
      'bgOpacity',
      'bgFit',
    ]) {
      if (patch[k] !== undefined) globalOnly[k] = patch[k];
    }
    saveReaderSettings(globalOnly);
    return settings;
  }
  // store.js 不认识 P3/P0 新增键；保存后必须保留本地增量层，避免一次 updateSettings 丢默认值。
  const saved = saveReaderSettings(patch);
  settings = { ...saved, ...settings };
  return settings;
}
loadIndependentSettings();
let noteDrawer = null;
let statusBand = null;
let bookMeta = null;
let tocItems = [];
let tocReversed = false;
let engine = null;
let animator = null;
let autoScrollActive = false;
let autoScrollRaf = 0;
let autoPageTimer = 0;
let ttsPlaying = false;
let volumeCooldown = 0;
let dimAlpha = 0;
let saveTimer = 0;
// 初始位置恢复期间先不落盘，避免把「章节第 0 页」写进进度（P1 修复）
let initPending = true;
let toastTimer = 0;
// 离页同步用：最近一次引擎指标 + 阅读时长计费起点
let lastMetrics = null;
let lastReadTickAt = performance.now();

/* E-2：绑定同步码后的自动同步状态（未绑定全部 no-op，不产生网络请求） */
let profileSyncSnapshot = null;
let profilePending = null;
let profileTimer = 0;
let profileInFlight = false;
let profileRetryTimer = 0;
let profileRetryDelay = 1500;
let lastProfileFlush = null;
let conflictState = null;
// 最新一次“已确认写回/被采用”的服务端进度时间戳：早于它的排队 payload 一律丢弃，
// 避免冲突处理后再把旧位置 PUT 回去、又触发一次冲突。
let profileWriteFloor = 0;

window.__wk = { stage: 'init' };

/* ---------------- B-1：插图 / 摘录卡 / 查词 的公共状态 ---------------- */
const B1_KEY_ILLUSTRATION_REMOVED = 'wk.b1.autoIllustrationRemoved';
const b1 = (window.__wkB1 = window.__wkB1 || {});
b1.version = 1;
b1.readerBookId = bookId;
b1.illustrationRemovalKey = B1_KEY_ILLUSTRATION_REMOVED;
b1.openImageViewer = null;
b1.closeImageViewer = null;
b1.openDictionary = null;
b1.lastSave = null;
b1.lastRemoval = null;
b1.lastQuoteSpec = null;

function readJsonSafe(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonSafe(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/* 划词工具栏：读页 HTML 不在本路可改范围，摘录卡按钮在这里注入（复制/高亮/批注/摘录卡/查词） */
(function installSelectionCardButton() {
  const bar = $('#selBar');
  if (!bar || bar.querySelector('[data-sel="card"]')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.dataset.sel = 'card';
  btn.textContent = '摘录卡';
  const dictBtn = bar.querySelector('[data-sel="dict"]');
  if (dictBtn) bar.insertBefore(btn, dictBtn);
  else bar.appendChild(btn);
})();

function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), ms);
}

let hudTimer = 0;
function showHud(text, ms = 680) {
  const el = $('#hudPill');
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function syncRangeFill(inp) {
  if (!inp) return;
  const min = Number(inp.min || 0);
  const max = Number(inp.max || 100);
  const val = Number(inp.value || 0);
  const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
  inp.style.setProperty('--range-pct', `${pct.toFixed(1)}%`);
}

/* ---------------- 主题与排版同步 ---------------- */

function applyThemeAndTypography() {
  document.body.className = document.body.className.replace(/theme-\w+/g, '').trim() + ` theme-${settings.theme}`;
  const darkNow = isDarkPaper();
  const t =
    settings.theme === 'system' ? (darkNow ? TONES.night : TONES.system) : TONES[settings.theme] || TONES.system;
  // 强制同步纸色与墨色 CSS 变量，并清理翻页动画/拖拽可能残留在 scroller/flow 上的内联 background/color
  const bodyStyle = document.body.style;
  bodyStyle.setProperty('--paper', t.bg);
  bodyStyle.setProperty('--ink', darkNow ? '#e4e4de' : t.fg);
  bodyStyle.setProperty('--ink-2', darkNow ? '#b8b5ae' : '#4d514a');
  bodyStyle.setProperty('--ink-3', darkNow ? '#96938d' : '#8b8b82');
  bodyStyle.setProperty('--wk-on-surface', darkNow ? '#f2f2f2' : '#30352f');
  bodyStyle.setProperty('--wk-on-surface-variant', darkNow ? '#c2c2bc' : '#4d514a');
  animator?.clearLiveDrag?.();
  ['#viewer', '.page', '.r-scroller', '.r-flow'].forEach((sel) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.style.removeProperty('background');
    el.style.removeProperty('background-color');
    el.style.removeProperty('color');
  });
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', t.bg);
  engine?.setSettings(settings);
  const nightBtn = document.querySelector('.r-dock6__item[data-act="night"] span');
  if (nightBtn) nightBtn.textContent = darkNow ? '日间' : '夜间';
  applyReaderBackground();
  statusBand?.setEnabled?.(settings.showStatusBand === true);
  document.body.classList.toggle('has-status-band', settings.showStatusBand === true);
  statusBand?.applyStyle?.({
    fontSize: settings.infoFontSize,
    offsetY: settings.statusOffsetY,
    marginX: settings.statusMarginX,
  });
}

/* ---------------- 动效降级 / Chrome 错峰 / 章节入场 ---------------- */

const CHROME_ENTER_MS = 420;
const CHROME_EXIT_MS = 320;
const CHROME_SETTLE = 'cubic-bezier(0.2, 1.08, 0.34, 1)';
const CHAPTER_ENTER_MS = 420;
const CHAPTER_STAGGER = 0.055;
const CHAPTER_SPAN = 0.52;

let chromeAnimations = [];
let chapterEntranceRaf = 0;
let chapterEntrancePending = 0;
let chapterEntranceItems = [];
let lastChapterIndex = -1;
// P0-06：批注覆盖层重绘去重键
let lastMarksChapterKey = -1;

function appMotionPrefs() {
  const eff = getAppPrefs().effects || {};
  const lp = eff.lowPerf || {};
  const osReduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const reduced =
    !!eff.reduceMotion ||
    (!!lp.enabled && !lp.keepMotion) ||
    osReduce ||
    document.documentElement.classList.contains('wk-reduce-motion');
  return { reduced, lowPerf: !!lp.enabled, keepMotion: !!lp.keepMotion };
}

function motionDegraded() {
  return appMotionPrefs().reduced;
}

function clearChapterEntrance() {
  if (chapterEntranceRaf) cancelAnimationFrame(chapterEntranceRaf);
  chapterEntranceRaf = 0;
  chapterEntranceItems.forEach((el) => {
    el.style.opacity = '';
    el.style.transform = '';
    el.style.willChange = '';
  });
  chapterEntranceItems = [];
}

function runChapterEntrance(chapterIndex = engine?.chapterIndex ?? 0) {
  clearChapterEntrance();
  const enabled = settings.chapterEntrance === true && !motionDegraded();
  window.__wk = window.__wk || {};
  window.__wk.chapterEntranceDebug = {
    enabled,
    chapterIndex,
    totalMs: CHAPTER_ENTER_MS,
    stagger: CHAPTER_STAGGER,
    span: CHAPTER_SPAN,
    count: 0,
    startedAt: 0,
    done: !enabled,
  };
  if (!enabled || !engine?.flow) return;

  const hostRect = $('#viewer')?.getBoundingClientRect();
  if (!hostRect) return;
  const items = [...engine.flow.querySelectorAll('[data-pidx]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.bottom > hostRect.top && r.top < hostRect.bottom && r.width > 0 && r.height > 0;
    })
    .slice(0, 12);
  if (!items.length) {
    window.__wk.chapterEntranceDebug.done = true;
    return;
  }

  chapterEntranceItems = items;
  const dbg = window.__wk.chapterEntranceDebug;
  dbg.count = items.length;
  dbg.startedAt = performance.now();
  const t0 = dbg.startedAt;
  items.forEach((el) => {
    el.style.willChange = 'opacity, transform';
    el.style.opacity = '0';
    el.style.transform = 'translate3d(-8px, -6px, 0)';
  });

  const tick = (now) => {
    dbg.done = false;
    const raw = Math.min(1, (now - t0) / CHAPTER_ENTER_MS);
    items.forEach((el, i) => {
      const start = i * CHAPTER_STAGGER;
      const end = Math.min(1, start + CHAPTER_SPAN);
      const local = Math.max(0, Math.min(1, (raw - start) / Math.max(0.001, end - start)));
      const p = 1 - Math.pow(1 - local, 3); // Curves.easeOutCubic
      el.style.opacity = p.toFixed(3);
      el.style.transform = `translate3d(${(-8 * (1 - p)).toFixed(2)}px, ${(-6 * (1 - p)).toFixed(2)}px, 0)`;
    });
    if (raw < 1) {
      chapterEntranceRaf = requestAnimationFrame(tick);
    } else {
      chapterEntranceRaf = 0;
      clearChapterEntrance();
      dbg.done = true;
    }
  };
  chapterEntranceRaf = requestAnimationFrame(tick);
}

function scheduleChapterEntrance(chapterIndex) {
  if (chapterEntrancePending) cancelAnimationFrame(chapterEntrancePending);
  const waitForTurn = () => {
    if (animator?.turning) {
      chapterEntrancePending = requestAnimationFrame(waitForTurn);
      return;
    }
    chapterEntrancePending = 0;
    runChapterEntrance(chapterIndex);
  };
  chapterEntrancePending = requestAnimationFrame(waitForTurn);
}

function chromeTargets() {
  // 只驱动悬浮 Chrome 层（.r-top / .r-bottom-stack 及其内部胶囊）的透明与位移。
  // #chapterBar / #pageBand 是常驻薄信息层，不参与显隐动画；.viewer 尺寸固定不变。
  return [
    // 底部栈本身只做淡出，保留 translateX(-50%) 居中；子胶囊各自滑入/缩放。
    { el: $('#bottom'), hidden: '', delayRatio: 0, opacityOnly: true },
    { el: $('#top'), hidden: 'translate3d(0, -100%, 0) scale(0.96)', delayRatio: 0 },
    { el: $('#dock6'), hidden: 'translate3d(0, 8px, 0) scale(0.96)', delayRatio: 0 },
    { el: $('#progressPill'), hidden: 'translate3d(0, 128%, 0) scale(0.90)', delayRatio: 0.1 },
  ];
}

function cancelChromeAnimations() {
  chromeAnimations.forEach((anim) => {
    try {
      anim.cancel();
    } catch {}
  });
  chromeAnimations = [];
}

function animateChrome(show) {
  const body = document.body;
  const total = show ? CHROME_ENTER_MS : CHROME_EXIT_MS;
  const targets = chromeTargets().filter((t) => t.el);
  const starts = targets.map(({ el }) => {
    const cs = getComputedStyle(el);
    return {
      transform: cs.transform === 'none' ? 'translate3d(0, 0, 0) scale(1)' : cs.transform,
      opacity: cs.opacity,
    };
  });

  cancelChromeAnimations();
  body.classList.toggle('chrome-off', !show);
  const reduced = motionDegraded();
  if (reduced) {
    targets.forEach(({ el }) => {
      el.style.transform = '';
      el.style.opacity = '';
    });
    window.__wk = window.__wk || {};
    window.__wk.chromeDebug = {
      show,
      reduced: true,
      durationMs: 0,
      progressDelayMs: 0,
      progressDurationMs: 0,
      startedAt: performance.now(),
    };
    return;
  }

  targets.forEach(({ el, hidden, delayRatio, opacityOnly }, i) => {
    const duration = total * 0.9;
    const delay = total * delayRatio;
    const from = starts[i];
    const to = opacityOnly
      ? { transform: from.transform, opacity: show ? '1' : '0' }
      : show
        ? { transform: 'translate3d(0, 0, 0) scale(1)', opacity: '1' }
        : { transform: hidden, opacity: '0' };
    const anim = el.animate(
      [
        { transform: from.transform, opacity: from.opacity, offset: 0 },
        { transform: to.transform, opacity: to.opacity, offset: 1 },
      ],
      { duration, delay, easing: CHROME_SETTLE, fill: 'both' }
    );
    chromeAnimations.push(anim);
    anim.finished
      .then(() => {
        try {
          anim.cancel();
        } catch {}
        el.style.transform = '';
        el.style.opacity = '';
      })
      .catch(() => {});
  });

  window.__wk = window.__wk || {};
  window.__wk.chromeDebug = {
    show,
    reduced: false,
    durationMs: total,
    mainDurationMs: total * 0.9,
    progressDelayMs: total * 0.1,
    progressDurationMs: total * 0.9,
    easing: CHROME_SETTLE,
    startedAt: performance.now(),
  };
}

function toggleChrome(force = undefined) {
  const wasHidden = document.body.classList.contains('chrome-off');
  const show = force === undefined ? wasHidden : !force;
  // 「专注阅读」隐藏控件后，用一次唤出即恢复，避免无出口
  if (show && document.body.classList.contains('r-focus')) {
    document.body.classList.remove('r-focus');
    settings = persistReaderSettings({ focusMode: false });
  }
  // 悬浮 Chrome：只切 class/透明/位移，绝不改 .viewer 尺寸、不重排、不重算页码。
  animateChrome(show);
  renderChapterInfo();
  if (show) $('#autoResumePill').hidden = true;
  window.__wk = window.__wk || {};
  window.__wk.lastChromeToggle = {
    show,
    chromeOff: document.body.classList.contains('chrome-off'),
    at: performance.now(),
    viewer: viewerRectSnapshot(),
  };
}

function viewerRectSnapshot() {
  const el = $('#viewer');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
}

function updateSettings(patch, { preservePosition = true } = {}) {
  const prevLayout = `${settings.writingMode}:${settings.flow}`;
  const fontChanged =
    Object.prototype.hasOwnProperty.call(patch, 'font') || Object.prototype.hasOwnProperty.call(patch, 'fontFamily');
  const anchor = preservePosition && engine ? engine.captureAnchor() : null;
  settings = persistReaderSettings(patch);
  // P0-13：暗纸（夜读 / 系统暗色）下自定义背景透明度下限 0.55，保正文对比度。
  if (patch.bgOpacity !== undefined || patch.theme !== undefined) {
    const rawOpacity = Number(settings.bgOpacity ?? 0.35);
    const clamped = paperBgOpacity(rawOpacity);
    if (clamped !== rawOpacity) settings = persistReaderSettings({ bgOpacity: clamped });
  }
  if (patch.spreadAuto !== undefined) {
    engine?.setSpreadAuto?.(patch.spreadAuto === true);
    window.wkSpread?.setAuto?.(patch.spreadAuto === true);
    applySpreadPreference(true);
  }
  if (settings.chapterEntrance !== true) clearChapterEntrance();
  const nextLayout = `${settings.writingMode}:${settings.flow}`;
  applyThemeAndTypography();
  if (patch.showStatusBand !== undefined) ensureStatusBand();
  if (patch.readingBrightness !== undefined || patch.brightnessFollowSystem !== undefined) applyReadingBrightness();

  if (fontChanged) {
    // FontFace 注册是异步的：加载完成后用变更前锁定的 anchor 恢复，防止重排中途被重置到第 1 页
    const lockedAnchor = anchor;
    ensureFontFaceForChoice(readerFontChoice(settings))
      .then(() => {
        window.__wkReaderFont = { choice: readerFontChoice(settings), status: 'loaded' };
        if (!engine) return;
        const restoreTarget = lockedAnchor || engine.captureAnchor();
        engine.relayout();
        if (restoreTarget) engine.restoreAnchor(restoreTarget);
        requestAnimationFrame(() => repositionMarksOverlay());
      })
      .catch((err) => {
        window.__wkReaderFont = {
          choice: readerFontChoice(settings),
          status: 'failed',
          error: String(err?.message || err),
        };
      });
  }

  const LAYOUT_KEYS = new Set([
    'font',
    'fontFamily',
    'size',
    'lh',
    'ls',
    'gap',
    'margin',
    'marginL',
    'marginR',
    'marginT',
    'marginB',
    'marginY',
    'indent',
    'justify',
    'weight',
    'flow',
    'writingMode',
    'latinOrientation',
    'spreadAuto',
    'verticalSpread',
    'respectBookSpacing',
  ]);
  const needsRelayout = Object.keys(patch || {}).some((k) => LAYOUT_KEYS.has(k));

  if (engine) {
    if (patch.respectBookSpacing !== undefined) {
      engine.invalidateAndReload?.().catch?.(() => {});
    } else if (prevLayout !== nextLayout && anchor) {
      engine.openChapter(anchor.chapterIndex, 0, anchor).then(() => {
        window.__wk.lastAnchorRestore = {
          from: prevLayout,
          to: nextLayout,
          before: { p: anchor.paragraphIndex, off: anchor.textOffset },
          after: engine.captureAnchor(),
        };
      });
    } else if (needsRelayout && anchor) {
      // 先重排再恢复锚点，避免 relayout 冲掉当前阅读页码；纯切换纸色/主题不触发重排。
      requestAnimationFrame(() => {
        engine.relayout();
        engine.restoreAnchor(anchor);
        repositionMarksOverlay();
      });
    }
  }
}

/* ---------------- 自定义阅读背景图 / 顶部状态带 ---------------- */

const bgState = { url: '', id: '', opacity: 0.35, fit: 'cover' };

/** 当前是否为暗纸（夜读主题，或应用处于暗色且纸色跟随系统）。 */
function isDarkPaper() {
  if (settings.theme === 'night') return true;
  if (settings.theme && settings.theme !== 'system') return false;
  // 「系统暗色」以应用实际生效的深色外观为准（data-theme=dark / theme-night），
  // 而不是裸 matchMedia：阅读器 system 纸色在浅色 UI 下仍是浅纸，不应被 clamp 误伤。
  const root = document.documentElement;
  if (root?.getAttribute?.('data-theme') === 'dark') return true;
  return !!document.body?.classList?.contains('theme-night');
}

/** P0-13：暗纸下背景/遮罩透明度 clamp 到 [0.55, 1]；亮纸原样透传。 */
function paperBgOpacity(value) {
  const n = Number(value ?? 0.35);
  return isDarkPaper() ? Math.max(0.55, Math.min(1, n)) : n;
}

async function applyReaderBackground() {
  const wantImage = settings.bgMode === 'image' && settings.bgImageId;
  if (!wantImage) {
    if (bgState.url) {
      try {
        URL.revokeObjectURL(bgState.url);
      } catch {}
    }
    bgState.url = '';
    bgState.id = '';
    document.body.classList.remove('has-reader-bg');
    document.documentElement.style.removeProperty('--r-bg-image');
    document.documentElement.style.removeProperty('--r-bg-opacity');
    document.documentElement.style.removeProperty('--r-bg-size');
    return;
  }
  if (bgState.id === settings.bgImageId && bgState.url) {
    bgState.opacity = paperBgOpacity(settings.bgOpacity ?? 0.35);
    document.documentElement.style.setProperty('--r-bg-opacity', String(bgState.opacity));
    document.documentElement.style.setProperty('--r-bg-size', settings.bgFit === 'contain' ? 'contain' : 'cover');
    return;
  }
  try {
    const record = await readerBgGallery.get(settings.bgImageId);
    if (!record?.blob) return;
    if (bgState.url) {
      try {
        URL.revokeObjectURL(bgState.url);
      } catch {}
    }
    bgState.url = URL.createObjectURL(record.blob);
    bgState.id = record.id;
    bgState.opacity = paperBgOpacity(settings.bgOpacity ?? 0.35);
    bgState.fit = settings.bgFit === 'contain' ? 'contain' : 'cover';
    document.body.classList.add('has-reader-bg');
    document.documentElement.style.setProperty('--r-bg-image', `url("${bgState.url}")`);
    document.documentElement.style.setProperty('--r-bg-opacity', String(bgState.opacity));
    document.documentElement.style.setProperty('--r-bg-size', bgState.fit);
  } catch (err) {
    console.warn('[reader] background image', err?.message || err);
  }
}

function ensureStatusBand() {
  if (!statusBand) {
    statusBand = createStatusBand({
      enabled: settings.showStatusBand === true,
      fontSize: settings.infoFontSize,
      offsetY: settings.statusOffsetY,
      marginX: settings.statusMarginX,
    });
  }
  statusBand.setEnabled?.(settings.showStatusBand === true);
  document.body.classList.toggle('has-status-band', settings.showStatusBand === true);
}

/* 保持亮屏（navigator.wakeLock；不支持时优雅降级） */
let wakeLockSentinel = null;
async function toggleWakeLock(on) {
  try {
    if (!on) {
      await wakeLockSentinel?.release?.();
      wakeLockSentinel = null;
      window.__wk = window.__wk || {};
      window.__wk.wakeLock = { on: false, supported: !!navigator.wakeLock };
      return false;
    }
    if (!navigator.wakeLock?.request) {
      toast('当前浏览器不支持保持亮屏');
      window.__wk = window.__wk || {};
      window.__wk.wakeLock = { on: false, supported: false };
      return false;
    }
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel?.addEventListener?.('release', () => {
      wakeLockSentinel = null;
    });
    window.__wk = window.__wk || {};
    window.__wk.wakeLock = { on: true, supported: true };
    toast('已保持亮屏');
    return true;
  } catch (err) {
    window.__wk = window.__wk || {};
    window.__wk.wakeLock = { on: false, supported: !!navigator.wakeLock, error: String(err?.message || err) };
    toast('保持亮屏失败：' + (err?.message || err));
    return false;
  }
}

/* 阅读背景图库（IndexedDB）：缩略图横滑切换 / 上传 / 删除 */
async function renderBgGallery(sub) {
  const host = sub.querySelector('#bgGallery');
  if (!host) return;
  let list = [];
  let loadError = '';
  try {
    // N11：IndexedDB 被其它标签页占用/阻塞时 list() 可能永不返回，面板就一直停在
    // 「背景图库加载中…」。这里加超时与失败兜底，并给出可点的「重试」。
    list = await Promise.race([
      readerBgGallery.list(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('读取超时')), 4000)),
    ]);
    if (!Array.isArray(list)) list = [];
  } catch (err) {
    loadError = err?.message || String(err) || '未知错误';
  }
  host.innerHTML = `
    <div class="r-bg-gallery__strip">
      <button class="r-bg-tile ${settings.bgMode !== 'image' ? 'is-on' : ''}" data-bg-id="">
        <span class="r-bg-tile__none">纯色</span>
      </button>
      ${list
        .map(
          (
            item
          ) => `<button class="r-bg-tile ${settings.bgImageId === item.id && settings.bgMode === 'image' ? 'is-on' : ''}" data-bg-id="${esc(item.id)}" title="${esc(item.name)}">
            ${item.thumb ? `<img src="${item.thumb}" alt="">` : '<span class="r-bg-tile__none">无缩略图</span>'}
            <span class="r-bg-tile__del" data-bg-del="${esc(item.id)}" title="删除">×</span>
          </button>`
        )
        .join('')}
      <label class="r-bg-tile r-bg-tile--add" title="添加本地背景">
        <span>＋</span>
        <input type="file" accept="image/*" hidden id="bgFileInput">
      </label>
    </div>
    <p class="set-hint">${
      loadError
        ? `背景图库读取失败：${esc(loadError)} · <button type="button" data-bg-retry>重试</button>`
        : list.length
          ? `共 ${list.length} 张，保存在本机 IndexedDB（不上传）`
          : '还没有背景图，点 ＋ 添加本地图片（≤8MB）'
    }</p>`;
  host.querySelector('[data-bg-retry]')?.addEventListener('click', () => {
    host.innerHTML = '<p class="set-hint">背景图库加载中…</p>';
    renderBgGallery(sub);
  });
  host.querySelectorAll('[data-bg-id]').forEach((tile) => {
    tile.addEventListener('click', (e) => {
      if (e.target.closest('[data-bg-del]')) return;
      const id = tile.dataset.bgId;
      updateSettings({ bgImageId: id, bgMode: id ? 'image' : 'color' });
      openAaSub('theme');
    });
  });
  host.querySelectorAll('[data-bg-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.bgDel;
      await readerBgGallery.remove(id);
      if (settings.bgImageId === id) updateSettings({ bgImageId: '', bgMode: 'color' });
      toast('已删除背景');
      openAaSub('theme');
    });
  });
  sub.querySelector('#bgFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const added = await readerBgGallery.add(file);
      updateSettings({ bgImageId: added.id, bgMode: 'image' });
      openAaSub('theme');
      toast('背景已添加');
    } catch (err) {
      toast('背景添加失败：' + (err?.message || err));
    }
  });
}

async function loadReaderFontFace() {
  const requested = readerFontChoice(settings);
  try {
    await ensureFontFaceForChoice(requested);
    window.__wkReaderFont = { choice: requested, status: 'loaded' };
  } catch (err) {
    // 启动对账可能已把失效的 fontFamily 回退为 followApp：重新读取设置并立即应用
    const fresh = getReaderSettings();
    if (typeof fresh.chapterEntrance !== 'boolean') fresh.chapterEntrance = false;
    const nextChoice = readerFontChoice(fresh);
    const refreshed = nextChoice !== requested;
    if (refreshed) {
      settings = fresh;
      applyThemeAndTypography();
    }
    window.__wkReaderFont = {
      choice: nextChoice,
      status: refreshed ? 'fallback' : 'failed',
      error: String(err?.message || err),
    };
    if (!refreshed) console.warn('[reader] font face', err?.message || err);
  }
}

/* ---------------- 4.5 只留 hook：选区/批注/OpenCC/TTS 由 P4 提供 ---------------- */

/**
 * P3 不实现选字分词 / 批注 / OpenCC / 听书；只暴露稳定 API 供 P4（reader-marks.js、
 * tts.js、i18n.js）接管。P4 注册后 UI 按钮若存在于 DOM 会收到事件，不会与 reader.js 抢逻辑。
 */
function installReaderKernelHooks() {
  const hooks = (window.wkReaderHooks = window.wkReaderHooks || {});
  hooks.version = 1;
  hooks.bookId = bookId;
  hooks.mode = readerMode;
  hooks.getLocalSource = () => engine?.localSource || null;
  hooks.getBookmarks = () => getBookmarks(bookId);
  hooks.getEngine = () => engine;
  hooks.getSettings = () => settings;
  hooks.getBookMeta = () => bookMeta;
  hooks.getFlow = (chapterIndex = null) => {
    if (chapterIndex == null) return engine?.flow || null;
    const seg = engine?.streamSegs?.find((s) => s.index === chapterIndex);
    if (seg) return seg.el;
    return engine?.chapterIndex === chapterIndex ? engine.flow : null;
  };
  hooks.getParagraphs = (chapterIndex = engine?.chapterIndex ?? 0) =>
    engine?.chapterCache.get(chapterIndex)?.paragraphs || [];
  hooks.getRuby = (chapterIndex = engine?.chapterIndex ?? 0) => engine?.chapterCache.get(chapterIndex)?.rubies || [];
  hooks.getNotes = (chapterIndex = engine?.chapterIndex ?? 0) => engine?.chapterCache.get(chapterIndex)?.notes || [];
  hooks.getPlainText = (chapterIndex = engine?.chapterIndex ?? 0) =>
    engine?.chapterCache.get(chapterIndex)?.plainText || '';
  hooks.getAnchor = () => engine?.captureAnchor();
  hooks.getLocation = () => engine?.getMetrics();
  hooks.openChapter = (index, targetPage = 0, anchor = null) => engine?.openChapter(index, targetPage, anchor);
  hooks.updateSettings = (patch) => updateSettings(patch);
  hooks.register = (name, api) => {
    if (!name) return;
    hooks.providers = hooks.providers || {};
    hooks.providers[name] = api;
    window.dispatchEvent(new CustomEvent('wk-reader-provider', { detail: { name, api } }));
  };
  hooks.provider = (name) => hooks.providers?.[name] || null;
  // P4 的 reader-marks.js 可以 import 这个模块并使用这些坐标
  window.dispatchEvent(new CustomEvent('wk-reader-ready', { detail: { hooks } }));
}

/* ==========================================================================
   P4 集成：reader-marks 选区 / 按句 / 字符级批注（宿主只做持久化与动作接线）
   ========================================================================== */

const MARK_STYLE_IDS = new Set(['underline', 'highlight', 'outline', 'none']);
const MARK_COLOR_IDS = new Set(['ink', 'amber', 'mint', 'blue', 'rose', 'violet']);
let marksChapterId = 0;
let marksRevision = '';
let marksInstalled = false;
let marksMenuSelection = null;
let illustGalleryBound = false;

/** 每章的稳定 revision（正文来自本地/EPUB 缓存；不做跨版本比对，只保证同书重开稳定） */
function chapterRevisionFor(index) {
  const n = Number(index);
  return `ch-${Number.isFinite(n) ? n + 1 : 1}`;
}

/** 旧路径的段落级高亮（无 ranges 的书签）继续由引擎上色；带 ranges 的交给 reader-marks。 */
function legacyHighlightBookmarks() {
  return getBookmarks(bookId).filter((b) => !(Array.isArray(b.ranges) && b.ranges.length));
}

function marksForBook() {
  return getBookmarks(bookId)
    .map((bm) => bookmarkToMark(bm))
    .filter(Boolean);
}

function bookmarkToMark(bm) {
  if (!bm || typeof bm !== 'object') return null;
  const ranges = bookmarkRangesOf(bm);
  if (!ranges.length) return null;
  const legacyStyle = typeof bm.style === 'string' ? bm.style : '';
  const style = MARK_STYLE_IDS.has(bm.markStyle)
    ? bm.markStyle
    : legacyStyle === 'highlight'
      ? 'highlight'
      : 'underline';
  const color = MARK_COLOR_IDS.has(bm.markColor) ? bm.markColor : 'ink';
  return {
    id: String(bm.id || ''),
    ranges,
    style,
    color,
    note: String(bm.note || ''),
    quote: String(bm.quote || ''),
    updatedAt: Number(bm.updatedAt || bm.createdAt || 0) || 0,
  };
}

/** 书签 → P4 ranges（新字段优先；旧书签按单段 quote 补一条）。chapterId 使用 1 基。 */
function bookmarkRangesOf(bm) {
  const raw = Array.isArray(bm.ranges) ? bm.ranges : [];
  const out = [];
  for (const range of raw) {
    if (!range || typeof range !== 'object') continue;
    const chapterId = Number(range.chapterId);
    const startParagraph = Number(range.startParagraph);
    const startOffset = Number(range.startOffset) || 0;
    const endParagraph = Number(range.endParagraph);
    const endOffset = Number(range.endOffset);
    if (!Number.isInteger(chapterId) || chapterId <= 0) continue;
    if (!Number.isInteger(startParagraph) || startParagraph < 0) continue;
    if (!Number.isInteger(endParagraph) || endParagraph < startParagraph) continue;
    if (endParagraph === startParagraph && endOffset <= startOffset) continue;
    out.push({
      chapterId,
      startParagraph,
      startOffset,
      endParagraph,
      endOffset,
      contentRevision: String(range.contentRevision || bm.contentRevision || ''),
    });
  }
  if (out.length) return out;
  const chapterIndex = Number(bm.chapterIndex);
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) return [];
  const startParagraph = Number.isInteger(Number(bm.paragraphIndex)) ? Number(bm.paragraphIndex) : 0;
  const startOffset = Math.max(0, Number(bm.textOffset) || 0);
  const quoteLength = String(bm.quote || '').trim().length;
  let endOffset = Number(bm.endOffset) || 0;
  if (!(endOffset > startOffset)) endOffset = startOffset + Math.max(1, Math.min(quoteLength || 1, 4000));
  return [
    {
      chapterId: chapterIndex + 1,
      startParagraph,
      startOffset,
      endParagraph: startParagraph,
      endOffset,
      contentRevision: String(bm.contentRevision || chapterRevisionFor(chapterIndex)),
    },
  ];
}

/** 按当前章重新配置 reader-marks；章节切换后必须重调（flow 内容被 innerHTML 重建）。 */
function syncReaderMarks({ force = false } = {}) {
  const api = window.wkReaderMarks;
  if (!api || !engine?.flow || !engine.chapters?.length) return false;
  const chapterId = engine.chapterIndex + 1;
  const revision = chapterRevisionFor(engine.chapterIndex);
  const marks = marksForBook();
  if (!force && marksChapterId === chapterId && marksRevision === revision) {
    try {
      api.setMarks(marks);
    } catch {}
    marksForDebug(marks);
    return true;
  }
  try {
    api.configure({
      flow: engine.flow,
      scrollRoot: engine.scroller,
      chapterId,
      revision,
      marks,
      // 阅读器自己处理长按/双击（见 pointerup/longPress），避免与旧 #selBar 双菜单。
      selectionAssist: false,
      onSave: (mark) => handleMarkSave(mark),
      onDelete: (mark) => handleMarkDelete(mark),
    });
  } catch (err) {
    window.__wkMarksError = String(err?.message || err);
    return false;
  }
  marksChapterId = chapterId;
  marksRevision = revision;
  marksForDebug(marks);
  return true;
}

function marksForDebug(marks) {
  const api = window.wkReaderMarks;
  let geometry = null;
  try {
    geometry = api?.geometry?.() || null;
  } catch {}
  window.__wkMarks = {
    configured: true,
    chapterId: marksChapterId,
    revision: marksRevision,
    marks: marks.length,
    ranges: marks.reduce((sum, mark) => sum + (mark.ranges?.length || 0), 0),
    styleIds: [...MARK_STYLE_IDS],
    colorIds: [...MARK_COLOR_IDS],
    rects: geometry?.rects?.length || 0,
    highlights: geometry?.highlights?.length || 0,
    overlay: geometry?.overlay || 0,
    supportsHighlight: !!geometry?.supportsHighlight,
    at: Date.now(),
  };
}

/* ---------------- P0-06：批注固定覆盖层重定位 ---------------- */

/** 连续滚动时当前视口内可见的章节（1 基 chapterId）；分页模式返回 null（只用当前章）。 */
function marksVisibleChapters() {
  if (settings.flow !== 'scrolled' || !engine?.streamSegs?.length) return null;
  const host = $('#viewer')?.getBoundingClientRect();
  if (!host) return [engine.chapterIndex + 1];
  const ids = [];
  engine.streamSegs.forEach((seg) => {
    const r = seg.el?.getBoundingClientRect?.();
    if (!r) return;
    if (r.bottom > host.top - 8 && r.top < host.bottom + 8) ids.push(seg.index + 1);
  });
  const current = engine.chapterIndex + 1;
  if (!ids.includes(current)) ids.push(current);
  return ids;
}

/** 翻页 / 跨章 / 重排后立即重绘 outline 覆盖层；连续滚动同时下发可见章节集合。 */
function repositionMarksOverlay() {
  const api = window.wkReaderMarks;
  if (!api?.repositionOverlay) return false;
  try {
    const active = settings.flow === 'scrolled' ? marksVisibleChapters() : undefined;
    api.repositionOverlay(active);
    return true;
  } catch (err) {
    window.__wkMarksError = String(err?.message || err);
    return false;
  }
}

/** 翻页拖拽过程中固定覆盖层会悬在旧坐标上：拖拽开始隐藏，提交/回弹后 reposition 恢复。 */
function setMarksOverlayHidden(hidden) {
  const api = window.wkReaderMarks;
  if (!api?.setOverlayHidden) return false;
  try {
    api.setOverlayHidden(hidden === true);
    return true;
  } catch {
    return false;
  }
}

/** 拖拽续播/回弹结束后补一次重绘（动画时长不阻塞手指松开）。 */
function restoreMarksOverlaySoon(ms = 700) {
  setTimeout(() => repositionMarksOverlay(), ms);
}

function refreshBookmarkPaint() {
  engine?.setHighlights?.(legacyHighlightBookmarks());
  syncReaderMarks({ force: true });
}

/** 直接写 wk.bookmarks 的附加字段（store.js 不在本路可改范围，ranges/颜色/分类在此补写） */
function patchBookmarkRecord(id, patch) {
  if (!id) return null;
  const raw = readJsonSafe('wk.bookmarks', []);
  if (!Array.isArray(raw)) return null;
  let updated = null;
  const next = raw.map((item) => {
    if (!item || item.id !== id) return item;
    updated = { ...item, ...patch, updatedAt: Number(patch?.updatedAt) || Date.now() };
    return updated;
  });
  writeJsonSafe('wk.bookmarks', next);
  return updated;
}

/** 服务端书才推送 profile 书签；本机书/合订本只落本机，避免无意义的 profile 请求。 */
function syncBookmarkRemote(records = [], deletedIds = []) {
  if (!isServerBook || !profileSync.bound) return;
  try {
    profileSync.syncBookmarks(records, deletedIds).catch(() => {});
  } catch {}
}

async function handleMarkSave(mark) {
  const api = window.wkReaderMarks;
  const ranges = (mark?.ranges || []).filter(
    (r) => r && Number.isInteger(Number(r.chapterId)) && Number(r.chapterId) > 0
  );
  if (!ranges.length) throw new Error('批注范围无效');
  const normalized = ranges.map((r) => ({
    chapterId: Number(r.chapterId),
    startParagraph: Number(r.startParagraph) || 0,
    startOffset: Number(r.startOffset) || 0,
    endParagraph: Number(r.endParagraph) || 0,
    endOffset: Number(r.endOffset) || 0,
    contentRevision: String(
      r.contentRevision || api?.state?.()?.revision || chapterRevisionFor(Number(r.chapterId) - 1)
    ),
  }));
  const first = normalized[0];
  const last = normalized[normalized.length - 1];
  const chapterIndex = Math.max(0, first.chapterId - 1);
  const chapterLabel = engine?.chapters?.[chapterIndex]?.label || '';
  const note = String(mark?.note || '');
  const quote = String(mark?.quote || '');
  const existing = mark?.id ? getBookmarks(bookId).find((b) => b.id === mark.id) : null;
  const styleField = note ? 'note' : 'highlight';
  let record = null;
  if (existing) {
    record = patchBookmarkRecord(existing.id, {
      chapterIndex,
      chapterLabel,
      paragraphIndex: first.startParagraph,
      textOffset: first.startOffset,
      endOffset: last.endOffset,
      quote,
      note,
      style: styleField,
      ranges: normalized,
      markStyle: mark?.style || 'highlight',
      markColor: mark?.color || 'ink',
      contentRevision: first.contentRevision,
      updatedAt: Date.now(),
    });
  } else {
    const created = addBookmark({
      bookId,
      bookTitle: bookMeta?.title || '',
      bookAuthor: bookMeta?.author || '',
      chapterIndex,
      chapterLabel,
      paragraphIndex: first.startParagraph,
      textOffset: first.startOffset,
      endOffset: last.endOffset,
      paragraphFraction: 0,
      quote,
      note,
      style: styleField,
      category: existing?.category || '',
    });
    // addBookmark 会把 note 截到 400 字；P4 允许长批注，附加字段用原值补写。
    record = patchBookmarkRecord(created.id, {
      ranges: normalized,
      markStyle: mark?.style || 'highlight',
      markColor: mark?.color || 'ink',
      contentRevision: first.contentRevision,
      note,
      updatedAt: Date.now(),
    });
  }
  syncBookmarkRemote(record ? [record] : [], existing ? [existing.id] : []);
  refreshBookmarkPaint();
  renderBookmarkSheet();
  haptics.play('success');
  toast(existing ? '已更新批注' : '已保存批注');
  window.__wkMarksLastSave = {
    id: record?.id || '',
    chapterIndex,
    ranges: normalized,
    style: mark?.style,
    color: mark?.color,
    noteLength: note.length,
    at: Date.now(),
  };
  return record;
}

async function handleMarkDelete(mark) {
  const id = String(mark?.id || '');
  if (!id) return false;
  removeBookmark(id);
  syncBookmarkRemote([], [id]);
  refreshBookmarkPaint();
  renderBookmarkSheet();
  haptics.play('success');
  toast('已删除批注');
  return true;
}

async function openMarksEditorForSelection(selection) {
  const api = window.wkReaderMarks;
  if (!api || !selection?.ranges?.length) {
    toast('请先选一段正文');
    return null;
  }
  const chapterId = engine.chapterIndex + 1;
  const revision = chapterRevisionFor(engine.chapterIndex);
  const result = await api.openEditor({
    ranges: selection.ranges,
    quote: selection.text,
    chapterId,
    revision,
    initialStyle: 'highlight',
    initialColor: 'amber',
    onSave: (mark) => handleMarkSave(mark),
    onDelete: (mark) => handleMarkDelete(mark),
  });
  try {
    window.getSelection()?.removeAllRanges();
  } catch {}
  const bar = $('#selBar');
  if (bar) bar.hidden = true;
  engine?.flow?.classList.remove('is-selecting');
  return result;
}

function marksMenuActions(selection) {
  return {
    copy: () => {
      const text = String(selection?.text || '');
      navigator.clipboard?.writeText(text).catch(() => {});
      haptics.play('success');
      toast('已复制选句');
    },
    bookmark: () => openMarksEditorForSelection(selection),
    dictionary: () => openDictionaryPanel(selection?.text || ''),
    illustration: () => openVolumeIllustrations(),
  };
}

/** 长按/双击：按点取字偏移 → 按句扩展 → 打开 reader-marks 菜单。 */
function activateMarksSelectionAtPoint(x, y, block, { sentence = true } = {}) {
  const api = window.wkReaderMarks;
  if (!api || !block || !engine) return false;
  if (!marksChapterId) syncReaderMarks({ force: true });
  const pidx = Number(block.dataset.pidx);
  const offset = textOffsetAtPoint(block, x, y);
  let sentenceInfo = null;
  if (sentence) {
    try {
      sentenceInfo = api.selectSentenceAt(pidx, offset);
    } catch {}
  }
  let selection = null;
  try {
    selection = api.captureSelection({
      chapterId: engine.chapterIndex + 1,
      revision: chapterRevisionFor(engine.chapterIndex),
    });
  } catch {}
  if (!selection) return false;
  marksMenuSelection = selection;
  api.showSelectionMenu(selection, { actions: marksMenuActions(selection) });
  window.__wkMarksMenu = {
    open: true,
    text: selection.text,
    chapterId: selection.span?.chapterId || engine.chapterIndex + 1,
    start: selection.start,
    end: selection.end,
    sentence: sentenceInfo?.text || '',
    at: Date.now(),
  };
  return true;
}

function textOffsetAtPoint(block, x, y) {
  let range = null;
  try {
    range = document.caretRangeFromPoint?.(x, y) || null;
    if (!range && typeof document.caretPositionFromPoint === 'function') {
      const pos = document.caretPositionFromPoint(x, y);
      if (pos?.offsetNode) range = { startContainer: pos.offsetNode, startOffset: pos.offset || 0 };
    }
  } catch {}
  if (!range) return 0;
  const startNode = range.startContainer;
  const host = startNode?.nodeType === 3 ? startNode.parentElement : startNode;
  if (!host || !block.contains(host)) return 0;
  const nodes = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el) return NodeFilter.FILTER_REJECT;
      if (el.closest('.wkrm-overlay, .wktts-rule, rt, rp, rtc, script, style')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node = walker.nextNode();
  let total = 0;
  while (node) {
    if (node === startNode) return total + Math.max(0, Math.min(Number(range.startOffset) || 0, node.nodeValue.length));
    total += node.nodeValue.length;
    node = walker.nextNode();
  }
  return Math.max(0, Math.min(total, Number(range.startOffset) || 0));
}

/** 旧 #selBar 兼容：B1 92 项必须仍可读到并程序化点击（视觉上让位给 reader-marks 菜单） */
function showLegacySelectionToolbar(x, y) {
  const bar = $('#selBar');
  const text = window.getSelection()?.toString()?.trim();
  if (!bar || !text) return;
  bar.hidden = false;
  bar.style.left = `${Math.max(12, Math.min(window.innerWidth - 220, x - 90))}px`;
  bar.style.top = `${Math.max(66, y - 54)}px`;
  if (window.wkReaderMarks) {
    bar.style.opacity = '0';
    bar.style.pointerEvents = 'none';
    bar.setAttribute('aria-hidden', 'true');
  }
}

/* ---------- 插图：本卷跨章插图集（P2-06；旧「本章画廊」入口保留为别名） ---------- */

function closeIllustrationGallery() {
  const overlay = document.getElementById('rIllustGallery');
  if (overlay) overlay.hidden = true;
}

function openChapterIllustrations() {
  // P2-06：从「只看本章 DOM」升级为扫描本卷全部章节（含章节归属 / 跳章 / 批量保存）。
  return openVolumeIllustrations();
}

/* ---------- OpenCC 正文：切繁/简时对 .r-flow 逐文本节点走等长转换 ---------- */

// 简体态下记录每个正文文本节点的原文；切繁后若 i18n 有遗漏，用原文补转，
// 切回简体时用原文强制恢复。WeakMap 随 DOM 节点回收，不会泄漏。
const flowOriginalText = new WeakMap();

function snapshotFlowOriginals({ force = false } = {}) {
  const flow = engine?.flow;
  if (!flow) return 0;
  if (!force && (window.wkI18n?.lang || 'zh-CN') !== 'zh-CN') return 0;
  let added = 0;
  for (const node of collectFlowTextNodes(flow)) {
    if (node.nodeType !== 3) continue;
    const text = node.nodeValue || '';
    const prev = flowOriginalText.get(node);
    // force（章节刚渲染完、i18n 微任务尚未介入）或简体态长度变化时刷新原文快照
    if (force || prev === undefined || prev.length !== text.length) {
      flowOriginalText.set(node, text);
      added += 1;
    }
  }
  return added;
}

function restoreFlowOriginals() {
  const flow = engine?.flow;
  if (!flow) return 0;
  let restored = 0;
  for (const node of collectFlowTextNodes(flow)) {
    if (node.nodeType !== 3) continue;
    const current = node.nodeValue || '';
    const original = flowOriginalText.get(node);
    if (original === undefined) continue;
    // 等长保护：若节点在快照后被 Kinsoku/高亮拆分，绝不把拆分前的整段旧原文写回短节点
    if (original.length !== current.length) continue;
    if (current !== original) {
      node.nodeValue = original;
      restored += 1;
    }
  }
  return restored;
}

function contentLangSnapshot() {
  const flow = engine?.flow;
  const text = flow?.textContent || '';
  return {
    lang: window.wkI18n?.lang || document.documentElement.lang || 'zh-CN',
    flowChars: text.length,
    paragraphs: flow?.querySelectorAll('[data-pidx]').length || 0,
    bookmarks: getBookmarks(bookId).map((b) => ({
      id: b.id,
      chapterIndex: b.chapterIndex,
      textOffset: b.textOffset,
      endOffset: b.endOffset,
    })),
    at: Date.now(),
  };
}

function collectFlowTextNodes(flow) {
  const nodes = [];
  if (!flow || !document.createTreeWalker) return nodes;
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el) return NodeFilter.FILTER_REJECT;
      if (el.closest('.wkrm-overlay, .wktts-rule, script, style, noscript, textarea, rt, rp, rtc')) {
        return NodeFilter.FILTER_REJECT;
      }
      const langHost = el.closest('[lang]');
      if (langHost && langHost !== document.documentElement && langHost !== document.body) {
        const tag = String(langHost.getAttribute('lang') || '')
          .trim()
          .toLowerCase();
        if (tag && !tag.startsWith('zh')) return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node = walker.nextNode();
  while (node) {
    nodes.push(node);
    node = walker.nextNode();
  }
  return nodes;
}

/**
 * P4 OpenCC：语言切繁/简时对 .r-flow 调 wkI18n.convertContent（等长）。
 * i18n 的 DOM 观察器已保存原文并完成大部分转换；这里只对「简体态已快照过原文」的
 * 文本节点做补转/恢复，绝不盲目二次转换（避免覆盖 i18n 的原文栈导致切回失真）。
 */
function enforceFlowLanguage(lang = null) {
  const api = window.wkI18n;
  const flow = engine?.flow;
  const nextLang = lang || api?.lang || 'zh-CN';
  if (!api?.convertContent || !flow) return contentLangSnapshot();
  if (nextLang === 'zh-CN') {
    // 切回简体：严格按 flowOriginalText 还原显示层文本，不二次转换
    const restored = restoreFlowOriginals();
    const snapshot = contentLangSnapshot();
    window.__wk.contentLang = { ...snapshot, changed: 0, restored, restoredMode: true };
    return window.__wk.contentLang;
  }
  let pending = 0;
  let changed = 0;
  const samples = [];
  for (const node of collectFlowTextNodes(flow)) {
    if (node.nodeType !== 3) continue;
    const before = node.nodeValue || '';
    if (!before.trim()) continue;
    const original = flowOriginalText.get(node);
    // 仅以已保存的等长原文为唯一来源，避免把旧快照或已转繁体重复写回
    if (original === undefined || original.length !== before.length) continue;
    const after = api.convertContent(original, nextLang, { direction: 's2t', preserveOffsets: true });
    if (after !== before) pending += 1;
    if (after === before || after.length !== original.length) continue;
    node.nodeValue = after;
    changed += 1;
    if (samples.length < 3) samples.push({ before: before.slice(0, 12), after: after.slice(0, 12) });
  }
  const snapshot = contentLangSnapshot();
  window.__wk.contentLang = { ...snapshot, changed, pending, samples };
  return window.__wk.contentLang;
}

function installContentLanguageBridge() {
  if (window.__wkContentLangBridge) return;
  window.__wkContentLangBridge = true;
  document.addEventListener('wk:lang-change', (event) => {
    const lang = event?.detail?.lang || window.wkI18n?.lang || 'zh-CN';
    requestAnimationFrame(() => {
      enforceFlowLanguage(lang);
      syncReaderMarks({ force: true });
    });
  });
}

/** 非简体时，章节渲染后下一帧补一次等长转换（i18n 观察器通常已完成；这里只兜遗漏）。 */
function scheduleFlowLanguageSync() {
  if (!window.wkI18n || (window.wkI18n.lang || 'zh-CN') === 'zh-CN') return;
  if (window.__wkFlowLangRaf) cancelAnimationFrame(window.__wkFlowLangRaf);
  window.__wkFlowLangRaf = requestAnimationFrame(() => {
    window.__wkFlowLangRaf = 0;
    enforceFlowLanguage();
  });
}

function installReaderMarks() {
  if (marksInstalled) return;
  marksInstalled = true;
  installContentLanguageBridge();
  // 首次配置 + 章节切换后的重配置由 bootBook 包装的 openChapter 触发。
  syncReaderMarks({ force: true });
  window.__wkMarksApi = {
    version: window.wkReaderMarks?.version || '',
    configure: () => syncReaderMarks({ force: true }),
    state: () => window.wkReaderMarks?.state?.() || null,
    geometry: () => window.wkReaderMarks?.geometry?.() || null,
    openEditorForSelection: () => (marksMenuSelection ? openMarksEditorForSelection(marksMenuSelection) : null),
    closeMenu: () => window.wkReaderMarks?.closeMenu?.(),
    repositionOverlay: () => repositionMarksOverlay(),
    setActiveChapters: (ids) => window.wkReaderMarks?.setActiveChapters?.(ids),
  };
}

/* ---------------- 加载书籍与进度 ---------------- */

function createReaderEngine() {
  engine = new ReaderEngine({
    host: $('#viewer'),
    settings,
    onUpdate: onEngineUpdate,
    onNote: (note) => {
      // spec 4.2-3：脚注下划线 + ReaderTapPreviewPolicy 拦截，弹出玻璃底部抽屉
      if (!noteDrawer) noteDrawer = createNoteDrawer();
      noteDrawer.open(note);
    },
  });
  if (settings.spreadAuto === true) engine.setSpreadAuto?.(true);
  installVerticalSpread(engine);
  animator = new ReaderTurnAnimator({
    host: $('#viewer'),
    getSettings: () => settings,
    getPaperHex: () => (isDarkPaper() ? TONES.night.bg : (TONES[settings.theme] || TONES.system).bg),
    getPageAdvance: () => engine?.pageAdvance || $('#viewer')?.clientWidth || 390,
    getMotionMode: () => {
      const mode = appMotionPrefs();
      return { ...mode, paperFallback: mode.reduced };
    },
  });

  // 自动插图占位移除：只在本文件给实例方法包一层，不改 reader-engine.js。
  // 引擎每次 openChapter 都会 innerHTML 重建正文，这里在渲染后重新应用已移除的占位，
  // 并重新配置 P4 批注（flow 内容被重建，ranges 覆盖层需要重绘）。
  const openChapterBase = engine.openChapter.bind(engine);
  engine.openChapter = async (...args) => {
    const result = await openChapterBase(...args);
    applyRemovedIllustrations();
    // 先同步完成 Kinsoku 拆节点，再在 i18n MutationObserver 微任务前无条件快照原文，
    // 确保无论当前是简体还是繁体，每个最终文本节点都留有精确的未转换原文。
    try {
      applyKinsokuUnbounded(engine.flow);
    } catch {}
    snapshotFlowOriginals({ force: true });
    syncReaderMarks({ force: true });
    repositionMarksOverlay();
    if (vSpreadState.active) syncVerticalSpreadLeft(engine, { rebuild: true });
    scheduleFlowLanguageSync();
    try {
      const nextUrl = new URL(location.href);
      if (Number.isInteger(engine.chapterIndex)) {
        nextUrl.searchParams.set('ch', String(engine.chapterIndex));
        nextUrl.searchParams.delete('p');
        nextUrl.searchParams.delete('href');
        nextUrl.searchParams.delete('title');
        history.replaceState(null, '', nextUrl.pathname + nextUrl.search + nextUrl.hash);
      }
    } catch {}
    return result;
  };
  return engine;
}

/* ==========================================================================
   FIX-P2-07（Batch C 收口）：竖排 RTL 双页（opt-in）
   --------------------------------------------------------------------------
   reader-engine 的 isSpreadActive 对 vertical 硬 false，且竖排分页走
   「height 固定、列宽由 line-height 决定、内容向左溢出」的连续列流。
   这里不改引擎文件，改为在实例方法上注入：
     - 把 .r-flow 移进右页窗口，左页窗口放一份同步克隆；
     - pageAdvance = 单页宽（(vpW-gutter)/2），spreadPageCount=2；
     - 左页克隆的 translate = 右页 translate + pageAdvance，因此左右窗口
       展示的是同一条竖排列流的相邻两页（RTL：右页先读，向左翻）。
   默认 settings.verticalSpread=false，P3/D-2 的竖排单页基线不受影响。
   ========================================================================== */
const VSPREAD_MIN_WIDTH = 720;
const vSpreadState = {
  active: false,
  layingOut: false,
  wrap: null,
  observer: null,
  scheduled: 0,
  pendingRebuild: false,
};

function verticalSpreadWanted(eng = engine) {
  if (!eng?.flow || !eng?.scroller) return false;
  if (settings.verticalSpread !== true) return false;
  if (settings.flow !== 'paginated' || settings.writingMode !== 'vertical') return false;
  if (!spreadPreferenceOn()) return false;
  const width = Number(eng.host?.clientWidth || window.innerWidth || 0);
  return width >= VSPREAD_MIN_WIDTH;
}

function verticalSpreadMetrics(eng) {
  const width = Number(eng.host?.clientWidth || window.innerWidth || 390);
  const height = Number(eng.host?.clientHeight || window.innerHeight || 700);
  const gutter = Math.max(40, Number(settings.margin || 26) * 2);
  const pageW = Math.max(160, Math.floor((width - gutter) / 2));
  const padX = Math.max(10, Math.min(Number(settings.marginL ?? 26), Math.floor(pageW * 0.12)));
  return { width, height, gutter, pageW, padX };
}

function ensureVerticalSpreadDom(eng) {
  const scroller = eng.scroller;
  let wrap = vSpreadState.wrap;
  if (wrap?.isConnected && wrap.querySelector('.r-vpage--right .r-flow') === eng.flow) return wrap;
  wrap?.remove();
  wrap = document.createElement('div');
  wrap.className = 'r-vspread';
  const right = document.createElement('div');
  right.className = 'r-vpage r-vpage--right';
  const left = document.createElement('div');
  left.className = 'r-vpage r-vpage--left';
  wrap.append(right, left);
  scroller.insertBefore(wrap, scroller.firstChild);
  right.appendChild(eng.flow);
  vSpreadState.wrap = wrap;
  return wrap;
}

function readVerticalFlowTranslate(flow) {
  const match = /translate3d\(\s*(-?(?:\d+\.?\d*|\.\d+))px/.exec(String(flow?.style?.transform || ''));
  return match ? Number(match[1]) || 0 : 0;
}

function bindVerticalSpreadClone(clone) {
  clone.addEventListener('click', (event) => {
    const ref = event.target.closest?.('a[data-r-note]');
    if (!ref) return;
    event.preventDefault();
    const id = ref.getAttribute('data-r-note');
    if (!id) return;
    try {
      const note = engine?.findNote?.(id);
      if (note) engine.onNote?.(note);
    } catch {}
  });
}

/** 左页窗口始终展示当前右页的下一页列带：translate 同步右页 + pageAdvance。 */
function syncVerticalSpreadLeft(eng, { rebuild = false } = {}) {
  if (!vSpreadState.active || !vSpreadState.wrap) return null;
  const left = vSpreadState.wrap.querySelector('.r-vpage--left');
  if (!left) return null;
  let clone = left.querySelector('.r-flow');
  if (rebuild || !clone) {
    clone?.remove();
    clone = eng.flow.cloneNode(true);
    clone.classList.add('r-vflow-clone');
    clone.setAttribute('aria-hidden', 'true');
    left.appendChild(clone);
    bindVerticalSpreadClone(clone);
  }
  const pageAdvance = Math.max(1, Number(eng.pageAdvance) || 1);
  const tx = readVerticalFlowTranslate(eng.flow) + pageAdvance;
  clone.style.transform = `translate3d(${tx}px, 0, 0)`;
  window.__wk = window.__wk || {};
  window.__wk.vSpreadLeft = { tx, pageAdvance, at: performance.now() };
  return clone;
}

/** 轻量属性同步：TTS/批注/查找只改块 class 时不必整棵重建左页。 */
function syncVerticalSpreadBlockAttrs(eng) {
  const clone = vSpreadState.wrap?.querySelector('.r-vpage--left .r-flow');
  if (!clone) return false;
  const src = eng.flow.querySelectorAll('[data-pidx]');
  const dst = clone.querySelectorAll('[data-pidx]');
  if (src.length !== dst.length) return false;
  for (let i = 0; i < src.length; i += 1) {
    if (src[i].className !== dst[i].className) dst[i].className = src[i].className;
  }
  return true;
}

function scheduleVerticalSpreadSync({ rebuild = false } = {}) {
  if (rebuild) vSpreadState.pendingRebuild = true;
  if (vSpreadState.scheduled) return;
  vSpreadState.scheduled = requestAnimationFrame(() => {
    vSpreadState.scheduled = 0;
    if (!vSpreadState.active || !engine) return;
    const wantRebuild = vSpreadState.pendingRebuild;
    vSpreadState.pendingRebuild = false;
    if (wantRebuild) syncVerticalSpreadLeft(engine, { rebuild: true });
    else {
      syncVerticalSpreadBlockAttrs(engine);
      syncVerticalSpreadLeft(engine);
    }
  });
}

function installVerticalSpreadObserver(eng) {
  vSpreadState.observer?.disconnect();
  const observer = new MutationObserver((records) => {
    if (!vSpreadState.active || vSpreadState.layingOut) return;
    let rebuild = false;
    let attrs = false;
    for (const record of records) {
      if (record.type === 'childList' || record.type === 'characterData') rebuild = true;
      else if (record.type === 'attributes') attrs = true;
    }
    if (rebuild) scheduleVerticalSpreadSync({ rebuild: true });
    else if (attrs) scheduleVerticalSpreadSync({});
  });
  observer.observe(eng.flow, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style'],
  });
  vSpreadState.observer = observer;
}

function snapVerticalSpreadPage(eng) {
  if (!eng?.flow) return 0;
  const total = Math.max(1, Number(eng.totalPages) || 1);
  const evenTotal = total + (total % 2);
  if (evenTotal !== total) eng.totalPages = evenTotal;
  const lastStart = Math.max(0, eng.totalPages - 2);
  let page = Math.max(0, Math.min(lastStart, Number(eng.pageIndex) || 0));
  page -= page % 2;
  eng.pageIndex = page;
  eng.flow.style.transform = `translate3d(${page * Math.max(1, Number(eng.pageAdvance) || 1)}px, 0, 0)`;
  eng._syncSpreadClass?.();
  return page;
}

function applyVerticalSpreadLayout(eng) {
  const m = verticalSpreadMetrics(eng);
  const wrap = ensureVerticalSpreadDom(eng);
  const right = wrap.querySelector('.r-vpage--right');
  const left = wrap.querySelector('.r-vpage--left');
  const flow = eng.flow;
  wrap.dataset.spreadMode = 'vertical-rtl';
  wrap.style.setProperty('--vspread-gutter', `${m.gutter}px`);
  right.style.width = `${m.pageW}px`;
  right.style.height = `${m.height}px`;
  right.style.left = `${m.width - m.pageW}px`;
  left.style.width = `${m.pageW}px`;
  left.style.height = `${m.height}px`;
  left.style.left = '0px';

  flow.style.setProperty('--r-vert-pad-x', `${m.padX}px`);
  flow.style.height = `${m.height}px`;
  flow.style.width = 'max-content';
  flow.style.top = '0';
  flow.style.right = '0';
  flow.style.left = 'auto';
  flow.classList.add('is-spread', 'is-vspread');
  flow.classList.remove('is-spread-auto');

  eng._spreadActive = true;
  eng.spreadPageCount = 2;
  eng.pageAdvance = m.pageW;
  eng.gutter = m.gutter;
  const colStep = Math.max(1, Number(settings.size || 19) * Number(settings.lh || 1.72));
  eng.colsPerPage = Math.max(1, Math.floor(Math.max(1, m.pageW - 2 * m.padX) / colStep));

  const scroller = eng.scroller;
  scroller.classList.add('is-vspread');
  scroller.dataset.spreadMode = 'vertical-rtl';
  scroller.style.setProperty('--wk-gutter-center-screen', `${m.width / 2}px`);
  scroller.style.setProperty('--wk-spine-width', '24px');
  scroller.style.setProperty('--wk-spine-alpha', '0.045');
  scroller.style.setProperty('--wk-spread-bleed-l', '0px');
  scroller.style.setProperty('--wk-spread-bleed-r', '0px');

  vSpreadState.active = true;
  vSpreadState.layingOut = true;
  try {
    eng._vspreadBase.measurePages.call(eng);
  } finally {
    vSpreadState.layingOut = false;
  }
  snapVerticalSpreadPage(eng);
  installVerticalSpreadObserver(eng);
  syncVerticalSpreadLeft(eng, { rebuild: true });
  window.__wk = window.__wk || {};
  window.__wkVSpread = {
    active: true,
    mode: 'vertical-rtl',
    width: m.width,
    height: m.height,
    pageW: m.pageW,
    gutter: m.gutter,
    padX: m.padX,
    pageAdvance: eng.pageAdvance,
    pageIndex: eng.pageIndex,
    totalPages: eng.totalPages,
    colsPerPage: eng.colsPerPage,
    at: performance.now(),
  };
  window.__wk.vSpread = window.__wkVSpread;
}

function teardownVerticalSpread(eng) {
  if (!vSpreadState.active && !vSpreadState.wrap) return;
  vSpreadState.observer?.disconnect();
  vSpreadState.observer = null;
  if (vSpreadState.scheduled) cancelAnimationFrame(vSpreadState.scheduled);
  vSpreadState.scheduled = 0;
  vSpreadState.pendingRebuild = false;
  const wrap = vSpreadState.wrap || eng?.scroller?.querySelector('.r-vspread');
  if (wrap && eng) {
    if (eng.flow?.parentElement && wrap.contains(eng.flow)) eng.scroller.insertBefore(eng.flow, wrap);
    wrap.remove();
  }
  vSpreadState.wrap = null;
  vSpreadState.active = false;
  eng?.flow?.classList.remove('is-spread', 'is-vspread');
  eng?.flow?.classList.remove('is-spread-auto');
  eng?.scroller?.classList.remove('is-vspread');
  window.__wk = window.__wk || {};
  window.__wkVSpread = { active: false, mode: 'off', at: performance.now() };
  window.__wk.vSpread = window.__wkVSpread;
}

/** 在引擎实例上注入竖排双页（不改 reader-engine.js；非启用态全部透传原实现）。 */
function installVerticalSpread(eng) {
  if (!eng || eng._vspreadInstalled) return eng;
  eng._vspreadInstalled = true;
  eng._vspreadBase = {
    isSpreadActive: eng.isSpreadActive.bind(eng),
    getSpreadInfo: eng.getSpreadInfo.bind(eng),
    applyTypographyStyles: eng.applyTypographyStyles.bind(eng),
    measurePages: eng._measurePages.bind(eng),
    stepPage: eng.stepPage.bind(eng),
    goToPage: eng.goToPage.bind(eng),
    getFlowTransformForPage: eng.getFlowTransformForPage.bind(eng),
  };

  eng.isSpreadActive = function isSpreadActive() {
    if (verticalSpreadWanted(this)) return true;
    return eng._vspreadBase.isSpreadActive();
  };
  eng.getSpreadInfo = function getSpreadInfo() {
    if (verticalSpreadWanted(this)) {
      const m = verticalSpreadMetrics(this);
      return {
        mode: 'vertical-rtl',
        active: true,
        gutter: m.gutter,
        colW: m.pageW,
        pageAdvance: m.pageW,
        spineW: 24,
        reasons: null,
      };
    }
    return eng._vspreadBase.getSpreadInfo();
  };
  eng.applyTypographyStyles = function applyTypographyStyles() {
    vSpreadState.layingOut = true;
    try {
      eng._vspreadBase.applyTypographyStyles();
    } finally {
      vSpreadState.layingOut = false;
    }
    if (!verticalSpreadWanted(this)) {
      teardownVerticalSpread(this);
      return;
    }
    applyVerticalSpreadLayout(this);
  };
  eng._measurePages = function _measurePages() {
    eng._vspreadBase.measurePages();
    if (vSpreadState.layingOut || !vSpreadState.active) return;
    snapVerticalSpreadPage(this);
    syncVerticalSpreadLeft(this);
  };
  eng.stepPage = async function stepPage(...args) {
    const result = await eng._vspreadBase.stepPage(...args);
    if (vSpreadState.active) {
      snapVerticalSpreadPage(this);
      syncVerticalSpreadLeft(this);
    }
    return result;
  };
  eng.goToPage = function goToPage(...args) {
    const result = eng._vspreadBase.goToPage(...args);
    if (vSpreadState.active) {
      snapVerticalSpreadPage(this);
      syncVerticalSpreadLeft(this);
    }
    return result;
  };
  eng.getFlowTransformForPage = function getFlowTransformForPage(targetPageIdx) {
    if (vSpreadState.active) {
      const step = Math.max(1, Number(this.spreadPageCount) || 2);
      const target = Math.max(0, Number(targetPageIdx) || 0);
      const forward = target >= Number(this.pageIndex || 0);
      let page = forward ? Math.ceil(target / step) * step : Math.floor(target / step) * step;
      page = Math.max(0, Math.min(Math.max(0, Number(this.totalPages) - step), page));
      return `translate3d(${page * Math.max(1, Number(this.pageAdvance) || 1)}px, 0, 0)`;
    }
    return eng._vspreadBase.getFlowTransformForPage(targetPageIdx);
  };
  return eng;
}

function applyBookChrome() {
  const title = bookMeta?.title || '阅读';
  $('#bookTitle').textContent = title;
  try {
    const bid =
      new URLSearchParams(location.search).get('id') ||
      new URLSearchParams(location.search).get('local') ||
      new URLSearchParams(location.search).get('series') ||
      '';
    if (bid && title) {
      const map = JSON.parse(localStorage.getItem('wk.bookTitleCache') || '{}');
      map[bid] = title;
      localStorage.setItem('wk.bookTitleCache', JSON.stringify(map));
    }
  } catch {}
  const idPart =
    String(bookMeta?.id || bookId || '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 5) || '00000';
  const prefix = isServerBook ? 'READ' : readerMode === 'series' ? 'SERIES' : 'LOCAL';
  $('#bookCode').textContent = `${prefix} / WK-${idPart}`;
  document.title = `${title} · 轻小说文库`;
}

async function importLocalDbModule() {
  const mod = await import('/js/local-db.js');
  const db = mod.localDB || mod.default?.localDB || window.wkLocalDB?.db;
  if (!db) throw new Error('本机书库模块不可用');
  await db.open();
  return db;
}

async function loadLocalBookPayload(id) {
  const db = await importLocalDbModule();
  const book = await db.getBook(id);
  if (!book) throw new Error('本机书籍不存在或已删除');
  const content = await db.getContent(id);
  return {
    book,
    chapters: Array.isArray(content?.chapters) ? content.chapters : [],
    toc: Array.isArray(content?.toc) ? content.toc : [],
    db,
  };
}

async function loadSeriesPayload(id) {
  const db = await importLocalDbModule();
  const series = getSeries().find((s) => String(s.id) === String(id) && !s.deletedAt);
  if (!series) throw new Error('合订本不存在或已删除');
  if (!Array.isArray(series.bookIds) || !series.bookIds.length) {
    series.bookIds = (Array.isArray(series.volumes) ? series.volumes : [])
      .map((volume) => (volume && volume.bookId != null ? String(volume.bookId) : ''))
      .filter(Boolean);
  }
  const books = [];
  const missing = [];
  for (const volumeBookId of series.bookIds || []) {
    const book = await db.getBook(volumeBookId);
    if (!book) {
      missing.push(String(volumeBookId));
      continue;
    }
    const content = await db.getContent(volumeBookId);
    books.push({
      ...book,
      chapters: Array.isArray(content?.chapters) ? content.chapters : [],
      toc: Array.isArray(content?.toc) ? content.toc : [],
    });
  }
  if (!books.length) throw new Error('合订本没有可读分卷');
  const groups = await import('/js/series-groups.js');
  const bundle = groups.stitchSeriesChapters(series, books);
  return { series, bundle, books, missing, db };
}

async function fetchJsonWithRetry(url, { retries = 2, timeoutMs = 10000, cache = 'no-store' } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
    try {
      const res = await fetch(url, { cache, signal: ctrl?.signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const raw = await res.text();
      if (!raw || !raw.trim()) throw new Error('接口返回空内容');
      return JSON.parse(raw);
    } catch (err) {
      lastErr = err;
      if (err?.status === 404) break;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('网络请求失败');
}

async function fetchArrayBufferWithRetry(url, { retries = 2, timeoutMs = 25000 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
    try {
      const res = await fetch(url, { signal: ctrl?.signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.arrayBuffer();
    } catch (err) {
      lastErr = err;
      if (err?.status === 404) break;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('书籍文件下载失败');
}

function loadReaderFontNonBlocking(maxWaitMs = 1200) {
  const fontPromise = loadReaderFontFace();
  let settledEarly = false;
  const race = Promise.race([
    fontPromise.then(() => {
      settledEarly = true;
    }),
    new Promise((resolve) => setTimeout(resolve, maxWaitMs)),
  ]);
  fontPromise
    .then(() => {
      if (settledEarly || !engine) return;
      try {
        const a = engine.captureAnchor();
        engine.relayout();
        if (a) engine.restoreAnchor(a);
        requestAnimationFrame(() => repositionMarksOverlay());
      } catch {}
    })
    .catch(() => {});
  return race;
}

async function bootBook() {
  let seriesPayload = null;
  const qCh = params.get('ch');
  const qP = params.get('p');
  const qHref = params.get('href');
  const qTitle = params.get('title');
  let startCh = 0;
  let startAnchor = null;

  if (isServerBook) {
    // 0ms 先用跳转前缓存的标题渲染顶栏，不等网络返回
    let pendingTitle = '';
    try {
      const raw = sessionStorage.getItem('wk.pendingBookTitle');
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && parsed.id === bookId && parsed.title) pendingTitle = String(parsed.title);
    } catch {}
    bookMeta = { id: bookId, title: pendingTitle || '正在阅读', author: '' };
    applyBookChrome();
    createReaderEngine();

    const localAnchor = getLocalAnchor(bookId);
    const hasExplicitTarget = Boolean(qHref || qTitle || qCh !== null);
    const guessCh =
      qCh !== null
        ? Math.max(0, Number(qCh) || 0)
        : localAnchor && Number.isInteger(localAnchor.chapterIndex) && localAnchor.chapterIndex >= 0
          ? localAnchor.chapterIndex
          : 0;

    // 并发开书：单书元数据 + 目录结构 + 字体 + 同步码进度 + 服务器进度 + 预测首章 全部同时发出
    const metaPromise = fetchJsonWithRetry(`/api/books/${bookId}`, { retries: 1, timeoutMs: 5000 }).catch(() => null);
    const structurePromise = fetchJsonWithRetry(`/api/books/${bookId}/structure`, {
      retries: 1,
      timeoutMs: 10000,
      cache: 'default',
    }).catch((err) => {
      console.warn('[reader] 按章结构获取失败，将回退整本 EPUB 模式:', err?.message || err);
      return null;
    });
    const fontPromise = loadReaderFontNonBlocking(700).catch(() => {});
    const profilePromise = prepareProfileSync().catch(() => {});
    const serverProgPromise = hasExplicitTarget
      ? Promise.resolve({})
      : fetchJsonWithRetry(`/api/progress/${bookId}`, { retries: 0, timeoutMs: 2500 }).catch(() => ({}));

    // 同步预测首章并预拉进内存，等 structure 就绪后直接 0ms 命中
    const prefetchedChMap = new Map();
    if (!qHref && !qTitle) {
      prefetchedChMap.set(
        guessCh,
        fetchJsonWithRetry(`/api/books/${bookId}/ch/${guessCh}`, {
          retries: 1,
          timeoutMs: 12000,
          cache: 'default',
        }).catch(() => null)
      );
    }

    const [fetchedMeta, structure] = await Promise.all([metaPromise, structurePromise, fontPromise]);
    if (fetchedMeta && fetchedMeta.id) {
      bookMeta = fetchedMeta;
      applyBookChrome();
    } else if (!pendingTitle) {
      // 兜底检查是否真的不存在
      try {
        const libData = await fetchJsonWithRetry('/api/library', { retries: 0, timeoutMs: 4000 });
        if (libData && Array.isArray(libData.books)) {
          const found = libData.books.find((b) => b.id === bookId) || null;
          if (!found) {
            toast('未找到这本书');
            setTimeout(() => location.replace('/'), 900);
            return;
          }
          bookMeta = found;
          applyBookChrome();
        }
      } catch {}
    }

    // P0/P1：优先走服务端按章预解析接口（structure + ch/:i + IndexedDB 缓存）；
    // 未解析的老书（404）或任何异常自动无缝回退整本 /file 模式，保证不白屏。
    let info = null;
    try {
      if (structure && Array.isArray(structure.chapters) && structure.chapters.length > 0) {
        const parsedVer = buildChapterVersionToken(structure);
        const verQuery = encodeURIComponent(parsedVer);
        const fetchChapterFn = async (chIdx) => {
          const cached = await getCachedChapter(bookId, parsedVer, chIdx);
          if (cached) return cached;
          if (prefetchedChMap.has(chIdx)) {
            const p = prefetchedChMap.get(chIdx);
            prefetchedChMap.delete(chIdx);
            const preData = await p;
            if (preData) {
              putCachedChapter(bookId, parsedVer, chIdx, preData).catch(() => {});
              return preData;
            }
          }
          const data = await fetchJsonWithRetry(`/api/books/${bookId}/ch/${chIdx}?v=${verQuery}`, {
            retries: 2,
            timeoutMs: 12000,
            cache: 'default',
          });
          putCachedChapter(bookId, parsedVer, chIdx, data).catch(() => {});
          return data;
        };
        info = await engine.openStructured(bookId, structure, fetchChapterFn);
      }
    } catch (err) {
      console.warn('[reader] 按章加载失败，自动回退整本 EPUB 模式:', err?.message || err);
      info = null;
    }

    if (!info) {
      const buf = await fetchArrayBufferWithRetry(`/api/books/${bookId}/file`, { retries: 2, timeoutMs: 25000 });
      info = await engine.loadBook(buf);
    }
    tocItems = [];
    const walk = (items, lv) => {
      for (const it of items || []) {
        if (!it?.href) continue;
        tocItems.push({ href: it.href.split('#')[0], label: (it.label || '').trim() || it.href, level: lv });
        if (it.subitems) walk(it.subitems, lv + 1);
      }
    };
    walk(info.toc, 1);
    renderTocList();

    // E-2：等待已并行启动的远端同步与服务端进度返回
    const [, serverProg] = await Promise.all([profilePromise, serverProgPromise]);
    engine.setHighlights(legacyHighlightBookmarks());

    // 恢复阅读位置（URL 跳转参数 > 远端 profile 进度 / 本地精确四元组取新 > 旧服务端进度百分比）
    const profileRecord = profileSyncSnapshot?.progress || null;
    const profileAnchor = profileRecord?.cfi ? progressAnchorFromRecord(profileRecord) : null;
    const profileUpdatedAt = Number(profileRecord?.updatedAt) || 0;
    const localUpdatedAt = Number(localAnchor?.updatedAt) || 0;
    const useProfileProgress = Boolean(profileAnchor) && (!localAnchor || profileUpdatedAt > localUpdatedAt);

    if (qHref || qTitle || qCh !== null) {
      startCh = resolveChapterIndexByHref(qHref, qCh !== null ? Number(qCh) : 0, qTitle);
      if (qP !== null) {
        startAnchor = { paragraphIndex: Number(qP) || 0, textOffset: 0, sourceFraction: 0 };
      } else {
        // 从详情页/目录显式点选章节时，总是从该章第 1 页开始，避免被旧锚点拉偏
        startAnchor = null;
      }
    } else if (useProfileProgress) {
      startCh = profileAnchor.chapterIndex;
      startAnchor = { ...profileAnchor, sourceFraction: Number(profileRecord.percent) || 0 };
      try {
        saveLocalAnchor(bookId, { ...profileAnchor, cfi: profileRecord.cfi, updatedAt: profileRecord.updatedAt });
      } catch {}
    } else if (localAnchor) {
      startCh = localAnchor.chapterIndex || 0;
      startAnchor = localAnchor;
    } else if (serverProg.cfi && serverProg.cfi.startsWith('wk:')) {
      const [chStr, pStr, offStr] = serverProg.cfi.slice(3).split(':');
      startCh = Number(chStr) || 0;
      startAnchor = {
        paragraphIndex: Number(pStr) || 0,
        textOffset: Number(offStr) || 0,
        sourceFraction: serverProg.percent || 0,
      };
    } else {
      // 仅当第 0 章确实是封面/扉页时才从第 1 章起跳；正常书籍必须从第一章开始
      const first = engine.chapters?.[0];
      const label0 = String(first?.label || '').trim();
      const looksCover = /^(封面|扉页|书名页|cover|title\s*page)$/i.test(label0);
      startCh = looksCover && engine.chapters.length > 1 ? 1 : 0;
    }
  } else if (readerMode === 'local') {
    const payload = await loadLocalBookPayload(localBookId);
    bookMeta = {
      id: bookId,
      localId: String(localBookId),
      title: payload.book.title || '本机书籍',
      author: payload.book.author || '',
      description: payload.book.description || '',
      format: payload.book.format || '',
      local: true,
      series: false,
    };
    applyBookChrome();
    createReaderEngine();
    await loadReaderFontFace();
    await engine.openLocal({
      book: { ...payload.book, id: String(localBookId) },
      chapters: payload.chapters,
      toc: payload.toc,
      kind: 'local',
    });
    tocItems = (engine.chapters || []).map((c) => ({ href: c.href, label: c.label, level: 1 }));
    renderTocList();
    engine.setHighlights(legacyHighlightBookmarks());
    if (qCh !== null) {
      startCh = Number(qCh) || 0;
      if (qP !== null) startAnchor = { paragraphIndex: Number(qP) || 0, textOffset: 0, sourceFraction: 0 };
    } else {
      const localAnchor = getLocalAnchor(bookId);
      if (localAnchor) {
        startCh = localAnchor.chapterIndex || 0;
        startAnchor = localAnchor;
      }
    }
    window.__wkLocalDebug = {
      mode: 'local',
      localId: String(localBookId),
      title: bookMeta.title,
      chapters: engine.chapters.length,
      toc: tocItems.length,
      missing: payload.chapters.length ? 0 : 1,
    };
  } else {
    seriesPayload = await loadSeriesPayload(seriesBookId);
    activeSeriesPayload = seriesPayload;
    const firstAuthor = seriesPayload.books[0]?.author || '';
    bookMeta = {
      id: bookId,
      seriesId: String(seriesBookId),
      title: seriesPayload.series.name || '合订本',
      author: firstAuthor,
      local: true,
      series: true,
      format: 'series',
    };
    applyBookChrome();
    createReaderEngine();
    await loadReaderFontFace();
    await engine.openSeries({
      book: {
        id: String(seriesBookId),
        title: bookMeta.title,
        author: firstAuthor,
        description: `${seriesPayload.bundle.volumes.length} 卷合订`,
        format: 'series',
      },
      chapters: seriesPayload.bundle.chapters,
      kind: 'series',
    });
    // 真合订本目录：卷头（level 1）+ 卷内章（level 2），保留 70 个章节的可点项。
    tocItems = [];
    let lastVolume = -1;
    (engine.chapters || []).forEach((c, i) => {
      if (c.volumeIndex !== lastVolume) {
        lastVolume = c.volumeIndex;
        tocItems.push({
          href: '',
          label: c.volumeTitle || `第 ${c.volumeIndex + 1} 卷`,
          level: 1,
          volumeHeader: true,
          chapterIndex: i,
        });
      }
      tocItems.push({ href: c.href, label: c.label, level: 2, chapterIndex: i });
    });
    renderTocList();
    engine.setHighlights(legacyHighlightBookmarks());
    if (qCh !== null) {
      startCh = Number(qCh) || 0;
      if (qP !== null) startAnchor = { paragraphIndex: Number(qP) || 0, textOffset: 0, sourceFraction: 0 };
    } else {
      const localAnchor = getLocalAnchor(bookId);
      if (localAnchor) {
        startCh = localAnchor.chapterIndex || 0;
        startAnchor = localAnchor;
      }
    }
    window.__wkLocalDebug = {
      mode: 'series',
      seriesId: String(seriesBookId),
      title: bookMeta.title,
      chapters: engine.chapters.length,
      toc: tocItems.length,
      volumes: seriesPayload.bundle.volumes.map((v) => ({
        title: v.title,
        chapterStart: v.chapterStart,
        chapterEnd: v.chapterEnd,
        bookId: v.bookId,
      })),
      missing: seriesPayload.missing.length,
    };
  }

  initPending = true;
  try {
    await engine.openChapter(startCh, 0, startAnchor);
  } catch (openErr) {
    if (isServerBook && engine.structuredSource) {
      console.warn('[reader] 首章按章拉取失败，自动回退整本 EPUB:', openErr?.message || openErr);
      const buf = await fetchArrayBufferWithRetry(`/api/books/${bookId}/file`, { retries: 2, timeoutMs: 25000 });
      const fallbackInfo = await engine.loadBook(buf);
      tocItems = [];
      const walkFb = (items, lv) => {
        for (const it of items || []) {
          if (!it?.href) continue;
          tocItems.push({ href: it.href.split('#')[0], label: (it.label || '').trim() || it.href, level: lv });
          if (it.subitems) walkFb(it.subitems, lv + 1);
        }
      };
      walkFb(fallbackInfo.toc, 1);
      renderTocList();
      const safeStart = Math.max(0, Math.min(engine.chapters.length - 1, startCh));
      await engine.openChapter(safeStart, 0, startAnchor);
    } else {
      throw openErr;
    }
  }
  applyThemeAndTypography();
  // 等翻页动画/排版稳定后再解锁落盘，否则会在动画途中读到第 0 页
  setTimeout(() => {
    initPending = false;
    try {
      scheduleSave(engine.getMetrics());
    } catch {}
  }, 1000);

  ensureStatusBand();
  installReaderKernelHooks();
  installReaderMarks();
  snapshotFlowOriginals();
  if (!isServerBook) requestAnimationFrame(() => enforceFlowLanguage());
  // P0-08：保持亮屏设置重开时恢复（不支持时 toggleWakeLock 会回落 false 并提示）。
  if (settings.keepScreenOn === true) {
    toggleWakeLock(true).catch(() => {});
  }

  // 直读模式点书名进详情（服务端书才有详情页；本机书/合订本不跳）
  // P0-13：滚动模式也允许从顶栏书名返回详情页。
  $('#bookTitle')?.addEventListener('click', () => {
    if (!isServerBook) return;
    if (!engine) return;
    flushSession('detail');
    location.assign(`/#detail/${encodeURIComponent(serverBookId)}`);
  });

  // 默认以纯净阅读态（chrome-off）起屏，避免开书数秒后底部胶囊突然弹出或收起

  window.__wk = {
    stage: 'ready',
    mode: readerMode,
    engine,
    animator,
    getSettings: () => settings,
    updateSettings,
    turnPage,
    toggleChrome,
    runChapterEntrance,
    motionDegraded,
    ttsAvailability: () => ttsAvailabilityCache,
    chromeState: () => window.__wk.chromeDebug,
    chapterEntranceState: () => window.__wk.chapterEntranceDebug,
    captureAnchor: () => engine.captureAnchor(),
    layoutDebug: () => engine.layoutDebug,
    localSource: () => engine?.localSource || null,
    contentLang: () => contentLangSnapshot(),
    enforceContentLang: (lang) => enforceFlowLanguage(lang),
    marks: () => window.__wkMarks || null,
    marksApi: () => window.__wkMarksApi || null,
    bookmarks: () => getBookmarks(bookId),
    series: () =>
      seriesPayload
        ? {
            id: String(seriesBookId),
            name: seriesPayload.series.name,
            volumes: seriesPayload.bundle.volumes,
            chapters: seriesPayload.bundle.chapters.length,
          }
        : null,
    epubDebug: (chapterIndex = engine?.chapterIndex ?? 0) => {
      const data = engine?.chapterCache?.get(chapterIndex);
      return data
        ? {
            chapterIndex,
            stats: data.stats,
            rubies: data.rubies || [],
            notes: (data.notes || []).map((n) => ({ id: n.id, label: n.label, chars: (n.body || '').length })),
            headingDuplicate: data.headingDuplicate === true,
            paragraphTextSample: (data.paragraphs || []).slice(0, 3).map((p) => p.text.slice(0, 60)),
          }
        : null;
    },
    postRender: () => engine._postStats || null,
    openNote: (id) => {
      const note = engine?.findNote?.(id);
      if (!note) return false;
      if (!noteDrawer) noteDrawer = createNoteDrawer();
      noteDrawer.open(note);
      return true;
    },
    p3: () => ({
      settings: {
        respectBookSpacing: settings.respectBookSpacing,
        inkStrength: settings.inkStrength,
        independentStyle: settings.independentStyle,
        spreadAuto: settings.spreadAuto,
        edgeBrightness: settings.edgeBrightness,
        showStatusBand: settings.showStatusBand,
        bgMode: settings.bgMode,
        bgImageId: settings.bgImageId,
        bgOpacity: settings.bgOpacity,
        autoPageSeconds: settings.autoPageSeconds,
      },
      spread: window.wkSpread?.geometry?.() || null,
      layout: engine?.layoutDebug || null,
      postRender: engine?._postStats || null,
      hooks: Object.keys(window.wkReaderHooks?.providers || {}),
    }),
    // P1-07 / P1-08 / P1-02 验收快照
    autoRead: () => ({
      active: autoScrollActive,
      flow: settings.flow,
      ttsPhase: window.wkTTS?.state?.().phase || null,
      ttsFollow: window.wkTTS?.state?.().follow ?? null,
      hookFollow: window.wkReaderHooks?.provider?.('tts')?.getFollow?.() ?? null,
      last: window.__wkLastAutoRead || null,
    }),
    frameRate: () => window.wkFrameRate?.stats?.() || null,
    offlineAdapt: () => window.__wkOfflineAdapt || null,
    p1a: () => ({
      hooks: Object.keys(window.wkReaderHooks?.providers || {}),
      dictPhase: dictState?.phase || null,
      dictRich:
        dictState?.results?.map((row) => ({
          word: row.word,
          hasHtml: !!row.html,
          images: row.images?.length || 0,
          related: row.related?.length || 0,
        })) || [],
      ttsCustom: window.wkTTS?.getCustomVoice?.() || null,
      ttsCustomEnabled: window.wkTTS?.state?.().customEnabled ?? null,
    }),
    profileSync: () => ({
      bound: profileSync.bound,
      status: profileSync.status,
      snapshot: profileSyncSnapshot,
      pending: profilePending,
      conflict: conflictState,
      lastSync: window.__wk.lastProfileSync || null,
      lastError: window.__wk.lastProfileSyncError || null,
    }),
    flushProfileProgressNow,
    illustrations: () => ({
      removedKeys: readJsonSafe(B1_KEY_ILLUSTRATION_REMOVED, {})[bookId] || [],
      figures: [...engine.flow.querySelectorAll('.r-img-block')].length,
      lastRemoval: b1.lastRemoval,
      lastApplied: b1.lastAppliedRemoval || null,
    }),
    resetDim: () => {
      dimAlpha = 0;
      $('#dimLayer').style.opacity = '0';
      const el = $('#hudPill');
      if (el) el.hidden = true;
    },
  };
}

let lastReaderMetrics = null;

function renderChapterInfo() {
  const m = lastReaderMetrics;
  if (!m) return;
  const off = document.body.classList.contains('chrome-off');
  const chNo = (m.chapterIndex ?? 0) + 1;
  const pct = Math.min(100, Math.round((m.percent || 0) * 100));
  const name = $('#chapterName');
  if (name) {
    // 顶部始终优先显示真实章节名（无章节名时回退「第 N 章」），避免横竖排/显隐菜单时标题跳变
    name.textContent = m.chapterLabel || `第 ${chNo} 章`;
    $('#chapterBar')?.classList.remove('is-overflow');
  }
  const code = $('#chapterCode');
  if (code) code.textContent = `CH.${String(chNo).padStart(3, '0')} / TEXT`;
  const meta = $('#chapterMeta');
  if (meta) {
    const spreadText = m.spread
      ? `${m.page}–${Math.min((m.page || 1) + 1, m.totalPages || 1)} / ${m.totalPages} 页`
      : `${m.page} / ${m.totalPages} 页`;
    meta.textContent = `${spreadText} · ${pct}%`;
  }
  syncDockSpreadButton();
  const foot = $('#chapterFoot');
  if (foot) {
    // P0-08：真正显示超长章节名的是底部 #chapterFoot，跑马灯挂到这里。
    foot.textContent = `第${chNo}话 · ${m.chapterLabel || ''}`;
    const band = $('#pageBand');
    if (band) {
      const overflow = foot.scrollWidth > foot.clientWidth + 1;
      const marqueeOn = overflow && settings.chapterTitleMarquee !== false;
      band.classList.toggle('is-overflow', marqueeOn);
      if (marqueeOn) {
        const shift = Math.min(220, Math.max(24, foot.scrollWidth - foot.clientWidth + 18));
        band.style.setProperty('--marquee-shift', `${-shift}px`);
      } else {
        band.style.removeProperty('--marquee-shift');
      }
    }
  }
  const pageText = m.spread
    ? `${m.page}–${Math.min((m.page || 1) + 1, m.totalPages || 1)} / ${m.totalPages}`
    : `${m.page} / ${m.totalPages}`;
  const pagePct = $('#pagePct');
  if (pagePct) {
    pagePct.textContent = `${pageText} 页 · ${pct}%`;
  }
  const progCh = $('#progressChLabel');
  if (progCh) progCh.textContent = m.chapterLabel || `第 ${chNo} 章`;
  const progPg = $('#progressPageLabel');
  if (progPg) progPg.textContent = `${pageText} · ${pct}%`;
}

function onEngineUpdate(metrics) {
  if (!metrics) return;
  lastReaderMetrics = metrics;
  renderChapterInfo();
  const pct = Math.min(100, Math.round(metrics.percent * 100));
  $('#progressLine').style.width = `${pct}%`;

  const slider = $('#progressSlider');
  if (slider && document.activeElement !== slider && !scrubState.active) {
    slider.value = String(Math.round((metrics.chapterPercent ?? metrics.percent) * 500));
    syncRangeFill(slider);
  }
  highlightCurrentToc(metrics.chapterHref);
  if (metrics.chapterIndex !== lastChapterIndex) {
    lastChapterIndex = metrics.chapterIndex;
    scheduleChapterEntrance(metrics.chapterIndex);
  }
  // P0-06：连续滚动跨章时同步可见章节；分页翻页在动画完成后再重绘（见 turnPage / openChapter 包装），
  // 避免动画中途把下一页的 outline 覆盖层提前固定到视口。
  if (marksInstalled && settings.flow === 'scrolled') {
    try {
      window.wkReaderMarks?.setActiveChapters?.(marksVisibleChapters());
    } catch {}
    if (metrics.chapterIndex !== lastMarksChapterKey) {
      lastMarksChapterKey = metrics.chapterIndex;
      syncReaderMarks({ force: true });
      repositionMarksOverlay();
    }
  }
  scheduleSave(metrics);
  // P2-07：每次渲染后做排版收口（重复标题 / Kinsoku 无截断 / 原书段距徽标 / 手动插图回插）
  applyFlowLanguageFilter();
  scheduleReaderPostRender();
}

let localPersistTimer = 0;
let knownServerUpdatedAt = 0;

let cachedLocalDb = null;
let activeSeriesPayload = null;
function syncLocalDbProgress(m) {
  if (isServerBook || !m?.anchor) return;
  const locator = `wk:${m.anchor.chapterIndex}:${m.anchor.paragraphIndex}:${m.anchor.textOffset}`;
  const pct = Math.max(0, Math.min(1, Number(m.percent || 0)));
  const chIdx = Number(m.anchor.chapterIndex || 0);
  const chTitle = String(m.chapterLabel || '');
  const apply = (db) => {
    if (!db?.setProgress) return;
    if (readerMode === 'local' && localBookId) {
      db.setProgress(String(localBookId), {
        percent: pct,
        chapterIndex: chIdx,
        chapterTitle: chTitle,
        locator,
      }).catch(() => {});
    } else if (readerMode === 'series' && activeSeriesPayload?.volumes?.length) {
      const vol =
        activeSeriesPayload.volumes.find(
          (v) => chIdx >= Number(v.startChapter || 0) && chIdx < Number(v.endChapter || 0)
        ) || activeSeriesPayload.volumes[0];
      if (vol?.bookId) {
        const span = Math.max(1, Number(vol.endChapter || 1) - Number(vol.startChapter || 0));
        const localCh = Math.max(0, chIdx - Number(vol.startChapter || 0));
        const volPct = Math.max(0, Math.min(1, (localCh + 1) / span));
        db.setProgress(String(vol.bookId), {
          percent: volPct,
          chapterIndex: localCh,
          chapterTitle: chTitle,
          locator,
        }).catch(() => {});
      }
    }
  };
  if (cachedLocalDb) {
    apply(cachedLocalDb);
  } else {
    importLocalDbModule()
      .then((db) => {
        cachedLocalDb = db;
        apply(db);
      })
      .catch(() => {});
  }
}

function persistLocalProgressNow(metrics) {
  // 恢复完成前不落盘：首帧 anchor 是 p=0，写进去等于把进度冲回章节开头
  if (initPending) return;
  const m = metrics || lastMetrics;
  if (!m?.anchor || !bookId) return;
  saveLocalAnchor(bookId, m.anchor);
  syncLocalDbProgress(m);
  if (bookMeta) {
    recordHistory({
      bookId,
      title: bookMeta.title,
      author: bookMeta.author,
      chapterLabel: m.chapterLabel,
      percent: m.percent,
    });
    if (isServerBook && profileSync.bound) profileSync.pushHistory().catch(() => {});
  }
  queueProfileProgress(m);
}

function scheduleSave(metrics) {
  // 守卫必须在 lastMetrics 赋值之前：否则恢复期的 p=0 会先污染 lastMetrics，
  // 后续 flushSession / visibilitychange 再把它写进磁盘。
  if (initPending) return;
  lastMetrics = metrics;
  const isScrolled = settings.flow === 'scrolled';
  clearTimeout(localPersistTimer);
  if (isScrolled) {
    localPersistTimer = setTimeout(() => persistLocalProgressNow(lastMetrics), 360);
  } else {
    persistLocalProgressNow(metrics);
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    if (!isServerBook) return;
    const payload = progressPayload(lastMetrics);
    if (!payload) return;
    if (knownServerUpdatedAt > 0) payload.knownUpdatedAt = knownServerUpdatedAt;
    try {
      const res = await fetch(`/api/progress/${bookId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (data?.updatedAt) knownServerUpdatedAt = Number(data.updatedAt) || knownServerUpdatedAt;
      else if (data?.stale && data?.progress?.updatedAt)
        knownServerUpdatedAt = Number(data.progress.updatedAt) || knownServerUpdatedAt;
    } catch {}
  }, 700);
}
window.addEventListener('pagehide', () => persistLocalProgressNow(lastMetrics));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') persistLocalProgressNow(lastMetrics);
});

/* ---------------- 离页同步：进度 / 时长 / 历史（防止 700ms 防抖丢写与 <10s 时长丢失） ---------------- */

function progressPayload(metrics) {
  const m = metrics || lastMetrics;
  if (!m?.anchor || !bookId) return null;
  const a = m.anchor;
  return { cfi: `wk:${a.chapterIndex}:${a.paragraphIndex}:${a.textOffset}`, percent: Number(m.percent || 0) };
}

function beaconProgress(metrics) {
  if (!isServerBook) return false;
  const payload = progressPayload(metrics);
  if (!payload) return false;
  const body = JSON.stringify(payload);
  clearTimeout(saveTimer);
  saveTimer = 0;
  try {
    if (navigator.sendBeacon) {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon(`/api/progress/${bookId}`, blob)) return true;
    }
  } catch {}
  try {
    // keepalive fetch 兜底（sendBeacon 不可用或被拦截时）
    fetch(`/api/progress/${bookId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {}
  return false;
}

/**
 * 结算上一段阅读时长。
 * allowHidden=true 用于「切后台 / pagehide」：此时 visibilityState 已经是 hidden，
 * 但这段真实阅读时间必须入账，不能因为可见性检查被归零（R-11）。
 * allowHidden=false（缺省）用于「用户主动结束」：隐藏态下不补记。
 */
let hiddenSinceAt = 0;
function flushReadingSeconds({ allowHidden = false } = {}) {
  const now = performance.now();
  if (hiddenSinceAt > 0 && document.visibilityState === 'hidden') {
    lastReadTickAt = now;
    return 0;
  }
  const elapsed = (now - lastReadTickAt) / 1000;
  lastReadTickAt = now;
  if (!engine) return 0;
  if (!allowHidden && document.visibilityState !== 'visible') return 0;
  const sec = Math.round(elapsed);
  if (sec <= 0) return 0;
  recordReadingSeconds(bookId, Math.min(sec, 30));
  return sec;
}

function flushSession(reason = '', { allowHidden = false } = {}) {
  // 初始化窗口内（切后台 / 离页 / 拖拽负载）不要落盘：此时 lastMetrics 仍是恢复前的 p=0
  if (initPending) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (lastMetrics?.anchor) {
    // 本地锚点 / 历史同步写；服务端进度用 beacon，页面卸载后仍会送达
    try {
      saveLocalAnchor(bookId, lastMetrics.anchor);
    } catch {}
    if (bookMeta) {
      try {
        recordHistory({
          bookId,
          title: bookMeta.title,
          author: bookMeta.author,
          chapterLabel: lastMetrics.chapterLabel,
          percent: lastMetrics.percent,
        });
        // E-4：离页时立即冲刷积压的历史推送（keepalive，页面卸载后仍会送达）。
        if (isServerBook && profileSync.bound) profileSync.flushHistoryPush({ keepalive: true }).catch(() => {});
      } catch {}
    }
  }
  // 区分「用户主动结束」（可见态结算）与「切后台/pagehide」（允许 hidden 结算），避免时长归零。
  const sec = flushReadingSeconds({ allowHidden });
  // E-2：离页时把本机统计增量按 sessionId 去重上报（后端同 session 只累加一次）
  if (isServerBook && profileSync.bound) {
    try {
      const statsDelta = profileSync.markLocalStatsDelta();
      if (statsDelta?.hasDelta) {
        profileSync.syncStats(statsDelta, { keepalive: true }).catch(() => {});
      }
    } catch {}
  }
  flushProfileProgressNow();
  const beaconed = beaconProgress();
  try {
    localStorage.setItem('wk.lastReaderExit', JSON.stringify({ bookId, at: Date.now() }));
  } catch {}
  window.__wk = window.__wk || {};
  window.__wk.lastFlush = {
    reason,
    allowHidden,
    at: Date.now(),
    visibilityState: document.visibilityState,
    recordedSeconds: sec,
    beaconed,
    cfi: progressPayload()?.cfi || null,
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushSession('hidden', { allowHidden: true });
    hiddenSinceAt = performance.now();
  } else {
    hiddenSinceAt = 0;
    lastReadTickAt = performance.now();
  }
});
window.addEventListener('pagehide', () => flushSession('pagehide', { allowHidden: true }));

/* ---------------- E-2：绑定后的自动同步 / 冲突处理 ---------------- */

function withProfileTimeout(promise, ms, label = '同步检查') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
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

/** 阅读器启动时检查绑定态；绑定则拉远端进度 + 书签并并入本机。任何失败都不阻塞阅读。 */
async function prepareProfileSync() {
  // 本机书/合订本不在服务端书库，profile 同步域不适用。
  if (!isServerBook) {
    profileSyncSnapshot = null;
    return null;
  }
  try {
    // 游客不请求 /api/profile/me：必然 401 会在 console 留网络错误；未绑定直接跳过。
    if (!profileSync.hasCachedBinding()) {
      profileSyncSnapshot = null;
      return null;
    }
    const state = await withProfileTimeout(profileSync.init(), 1800, '同步状态检查');
    if (!state?.bound) {
      profileSyncSnapshot = null;
      return null;
    }
    let progress = null;
    let bookmarks = [];
    try {
      const [remoteProgress, remoteBookmarks] = await withProfileTimeout(
        Promise.all([profileSync.remoteProgress(bookId), profileSync.remoteBookmarks()]),
        2000,
        '远端进度/书签拉取'
      );
      progress = remoteProgress?.progress || null;
      bookmarks = Array.isArray(remoteBookmarks?.bookmarks) ? remoteBookmarks.bookmarks : [];
    } catch (error) {
      window.__wkSyncReaderError = error?.message || String(error);
    }
    if (bookmarks.length) profileSync.mergeServerBookmarks(bookmarks);
    profileSyncSnapshot = { progress, bookmarks };
    installSyncConflictUi();
    return profileSyncSnapshot;
  } catch (error) {
    window.__wkSyncReaderError = error?.message || String(error);
    profileSyncSnapshot = null;
    return null;
  }
}

function profileDeviceId() {
  try {
    let id = localStorage.getItem('wk.deviceId');
    if (!id) {
      id = `dev_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem('wk.deviceId', id);
    }
    return id;
  } catch {
    return '';
  }
}

function profileProgressPayload(metrics) {
  const m = metrics || lastMetrics;
  if (!m?.anchor) return null;
  const a = m.anchor;
  const payload = {
    cfi: `wk:${a.chapterIndex}:${a.paragraphIndex}:${a.textOffset}`,
    percent: Number(m.percent || 0),
    chapterIndex: Number(a.chapterIndex) || 0,
    updatedAt: Date.now(),
    deviceId: profileDeviceId(),
  };
  return payload;
}

function queueProfileProgress(metrics) {
  if (!isServerBook || !profileSync.bound) return;
  const payload = profileProgressPayload(metrics);
  if (!payload) return;
  profilePending = payload;
  if (profileTimer || profileInFlight) return;
  profileTimer = setTimeout(() => {
    profileTimer = 0;
    flushProfileProgress();
  }, 1200);
}

async function flushProfileProgress() {
  if (!isServerBook || !profileSync.bound || !profilePending || profileInFlight) return;
  const payload = profilePending;
  profilePending = null;
  if (payload.updatedAt <= profileWriteFloor) {
    // 用户已选择“用它的/保留本机”，比写回时间更旧的排队进度不得再发。
    window.__wk.lastProfileSync = {
      at: Date.now(),
      accepted: false,
      skippedStale: true,
      cfi: payload.cfi,
      updatedAt: payload.updatedAt,
    };
    return;
  }
  profileInFlight = true;
  try {
    const result = await profileSync.syncProgress(bookId, payload);
    window.__wk.lastProfileSync = {
      at: Date.now(),
      accepted: result?.accepted === true,
      cfi: payload.cfi,
      percent: payload.percent,
      updatedAt: payload.updatedAt,
    };
    if (result?.accepted) {
      profileRetryDelay = 1500;
      profileWriteFloor = Math.max(profileWriteFloor, Number(payload.updatedAt) || 0);
    }
  } catch (error) {
    // 静默重试：保留原 updatedAt 的待发进度，指数退避；绝不阻塞阅读。
    if (!profilePending) profilePending = payload;
    window.__wk.lastProfileSyncError = { at: Date.now(), error: error?.message || String(error) };
    clearTimeout(profileRetryTimer);
    profileRetryTimer = setTimeout(() => {
      profileRetryTimer = 0;
      flushProfileProgress();
    }, profileRetryDelay);
    profileRetryDelay = Math.min(30000, Math.round(profileRetryDelay * 1.8));
  } finally {
    profileInFlight = false;
    if (profilePending && !profileTimer && !profileRetryTimer) {
      profileTimer = setTimeout(() => {
        profileTimer = 0;
        flushProfileProgress();
      }, 250);
    }
  }
}

function flushProfileProgressNow() {
  if (!isServerBook || !profileSync.bound) return false;
  clearTimeout(profileTimer);
  profileTimer = 0;
  const payload = profileProgressPayload(lastMetrics);
  if (!payload) return false;
  // visibilitychange 与 pagehide 可能连续触发：同一位置 1.5s 内不重复 PUT（避免自造 LWW 冲突）
  if (
    lastProfileFlush &&
    lastProfileFlush.cfi === payload.cfi &&
    lastProfileFlush.percent === payload.percent &&
    Date.now() - lastProfileFlush.at < 1500
  ) {
    return false;
  }
  lastProfileFlush = { cfi: payload.cfi, percent: payload.percent, at: Date.now() };
  profilePending = null;
  if (payload.updatedAt <= profileWriteFloor) return false;
  profileSync.syncProgress(bookId, payload).catch(() => {});
  profileWriteFloor = Math.max(profileWriteFloor, Number(payload.updatedAt) || 0);
  return true;
}

function installSyncConflictUi() {
  if (document.getElementById('rSyncConflict')) return;
  const bar = document.createElement('div');
  bar.className = 'r-sync-conflict';
  bar.id = 'rSyncConflict';
  bar.hidden = true;
  bar.innerHTML = `
    <div class="r-sync-conflict__head">
      <span class="archive-code">SYNC / CONFLICT</span>
    </div>
    <p data-sync-text></p>
    <div class="r-sync-conflict__ops">
      <button type="button" data-sync-conflict="remote">用它的</button>
      <button type="button" data-sync-conflict="local">保留本机</button>
    </div>`;
  document.body.appendChild(bar);
  bar.querySelector('[data-sync-conflict="remote"]')?.addEventListener('click', () => resolveReaderConflict('remote'));
  bar.querySelector('[data-sync-conflict="local"]')?.addEventListener('click', () => resolveReaderConflict('local'));
  profileSync.addEventListener('conflict', (event) => {
    const detail = event.detail || {};
    if (detail.bookId !== bookId) return;
    showReaderConflict(detail);
  });
}

function showReaderConflict(detail) {
  conflictState = detail;
  const bar = document.getElementById('rSyncConflict');
  if (!bar) return;
  const percent = Math.max(0, Math.min(100, Math.round((Number(detail.server?.percent) || 0) * 100)));
  const text = bar.querySelector('[data-sync-text]');
  if (text) text.innerHTML = `另一台设备把进度更新到 <b>${percent}%</b>，本机仍是较旧的位置。采用哪一边？`;
  bar.hidden = false;
  bar.dataset.bookId = detail.bookId || '';
}

async function resolveReaderConflict(action) {
  const detail = conflictState;
  const bar = document.getElementById('rSyncConflict');
  if (!detail) {
    if (bar) bar.hidden = true;
    return;
  }
  // 冲突处理是用户显式选择：先清掉排队中的旧位置，避免处理完又被旧 payload 覆盖。
  clearTimeout(profileTimer);
  profileTimer = 0;
  profilePending = null;
  try {
    if (action === 'remote') {
      const record = detail.server;
      if (!record?.cfi) throw new Error('服务端没有可用的进度记录');
      profileWriteFloor = Math.max(profileWriteFloor, Number(record.updatedAt) || Date.now());
      const anchor = progressAnchorFromRecord(record);
      saveLocalAnchor(bookId, { ...anchor, cfi: record.cfi, updatedAt: Number(record.updatedAt) || Date.now() });
      if (bookMeta) {
        recordHistory({
          bookId,
          title: bookMeta.title,
          author: bookMeta.author,
          chapterLabel: `第 ${anchor.chapterIndex + 1} 章`,
          percent: Number(record.percent) || 0,
        });
      }
      await engine?.openChapter(anchor.chapterIndex, 0, {
        paragraphIndex: anchor.paragraphIndex,
        textOffset: anchor.textOffset,
        sourceFraction: 0,
      });
      profileSync.acknowledgeConflict();
      toast('已采用另一台设备的位置');
    } else {
      const now = Date.now();
      profileWriteFloor = Math.max(profileWriteFloor, now);
      const retry = await profileSync.syncProgress(bookId, {
        cfi: detail.local?.cfi,
        percent: detail.local?.percent,
        updatedAt: now,
      });
      if (!retry?.accepted) throw new Error('服务端仍拒绝本机进度，请稍后再试');
      profileSync.acknowledgeConflict();
      toast('已保留本机位置');
    }
    conflictState = null;
    if (bar) bar.hidden = true;
  } catch (error) {
    toast(`冲突处理失败：${error?.message || error}`, 3600);
  }
}

/* ---------------- 翻页与点按分区（REA-DELTA E.15） ---------------- */

export function resolveReaderTapDirection(tapX, tapY, vw, vh) {
  if (!settings.tapPaging) return 0;
  const x = tapX / Math.max(1, vw);
  const y = tapY / Math.max(1, vh);
  let dir = 0;
  if (settings.tapBothSidesNext) {
    dir = x < 0.28 || x > 0.72 ? 1 : 0;
  } else if (settings.tapLayout === 'rightHand') {
    dir = x > 0.4 ? (y < 0.3 ? -1 : 1) : 0;
  } else if (settings.tapLayout === 'leftHand') {
    dir = x < 0.6 ? (y < 0.3 ? -1 : 1) : 0;
  } else {
    dir = x < 0.28 ? -1 : x > 0.72 ? 1 : 0;
  }
  // 竖排下常规标准点按取反（左下一页 +1，右上一页 -1）
  if (!settings.tapBothSidesNext && settings.writingMode === 'vertical' && settings.tapLayout === 'standard') {
    dir = -dir;
  }
  return dir;
}

let lastTurnStartedAt = 0;
async function turnPage(dir, dragStartProgress = 0, { quiet = false, touchY = undefined } = {}) {
  if (!engine || !animator) return;
  if (animator.turning) {
    // 防止异常中断把 turning 永久锁死导致键盘/点按全部失灵
    if (performance.now() - lastTurnStartedAt < 650) return;
    animator.clearLiveDrag?.();
    animator.turning = false;
  }
  lastTurnStartedAt = performance.now();
  // #9：翻页时把已唤出的菜单收起来（原来唤出后会一直挂着挡正文）
  if (!document.body.classList.contains('chrome-off') && !document.body.classList.contains('sheet-open')) {
    toggleChrome(true); // force=true → 隐藏
  }
  clearChapterEntrance();
  recordTurn(1);
  if (settings.flow === 'scrolled') {
    const moved = await engine.stepPage(dir);
    repositionMarksOverlay();
    if (!quiet) haptics.play(moved === false ? 'boundary' : 'pageTurn');
    return;
  }
  await animator.runTurn(
    dir,
    async () => {
      await engine.stepPage(dir);
    },
    { startProgress: dragStartProgress, touchY }
  );
  // P0-06：翻页提交/动画完成后立刻按新页坐标重绘 outline 覆盖层。
  repositionMarksOverlay();
  if (!quiet) haptics.play('pageTurn');
}

/* ---------------- 手势（点按分区 / 跟手拖拽 / 长按选句 / 双击听书） ---------------- */

const viewer = $('#viewer');
let pointerDown = null;
let longPressTimer = 0;
let suppressNextClick = false;
let lastTapTime = 0;
let lastTapWasCenter = false;
// P0-05：双击归 TTS。中区单击切换 Chrome 增加短确认窗：若 280ms 内出现第二击，
// 取消第一次的 Chrome 切换，避免“先闪现再消失”；不新增任何 DOM tap surface 层。
let pendingChromeTimer = 0;
const DOUBLE_TAP_CONFIRM_MS = 280;

function cancelPendingChromeToggle() {
  if (!pendingChromeTimer) return false;
  clearTimeout(pendingChromeTimer);
  pendingChromeTimer = 0;
  return true;
}

function scheduleTapChromeToggle() {
  cancelPendingChromeToggle();
  // 仅在听书正在运行/暂停态时预留双击确认窗，平时中区单击 0 延迟立刻唤出工具栏。
  const ttsSt = typeof window.wkTTS?.state === 'function' ? window.wkTTS.state() : null;
  const ttsActive = Boolean(ttsSt && (ttsSt.playing || ttsSt.paused || ttsSt.active));
  if (!ttsActive) {
    toggleChrome();
    return;
  }
  pendingChromeTimer = setTimeout(() => {
    pendingChromeTimer = 0;
    toggleChrome();
  }, DOUBLE_TAP_CONFIRM_MS);
}

const {
  openImageViewer,
  closeImageViewer,
  closestImage,
  illustrationContainer,
  autoIllustrationInfo,
  isIllustrationConfirmOpen,
  openIllustrationRemoveConfirm,
  closeIllustrationConfirm,
  applyRemovedIllustrations,
  viewerState,
  imageViewer,
} = createImageViewerModule({
  bookId,
  viewer,
  b1,
  toast,
  B1_KEY_ILLUSTRATION_REMOVED,
  readJsonSafe,
  writeJsonSafe,
  getEngine: () => engine,
  getSettings: () => settings,
  getAnimator: () => animator,
  getBookMeta: () => bookMeta,
  motionDegraded: () => motionDegraded(),
  turnPage: (...args) => turnPage(...args),
  cancelPendingChromeToggle: () => cancelPendingChromeToggle(),
  clearLongPressTimer: () => clearTimeout(longPressTimer),
  setMarksOverlayHidden: (...args) => setMarksOverlayHidden(...args),
  restoreMarksOverlaySoon: (...args) => restoreMarksOverlaySoon(...args),
});

viewer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  // 点击正文时把焦点从隐藏抽屉/工具栏按钮收回到正文容器，避免残留输入框或按钮吞掉后续键盘翻页
  try {
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae !== viewer) ae.blur();
    viewer.focus?.({ preventScroll: true });
  } catch {}
  // #3：隐藏态首次触摸底部热区（最后 66px）→ 只唤出工具栏，不消费这次手势
  if (document.body.classList.contains('chrome-off') && e.clientY >= window.innerHeight - 66) {
    toggleChrome(false); // force=false → 显示
    return;
  }
  // 第二击在双击确认窗内落下：撤销第一次单击的 Chrome 切换，把双击让给 wkTTS。
  cancelPendingChromeToggle();
  if (autoScrollActive) {
    pauseAutoScroll(true);
    return;
  }
  const hasSel = window.getSelection()?.toString()?.trim();
  if (!hasSel) {
    $('#selBar').hidden = true;
    engine?.flow?.classList.remove('is-selecting');
  }

  pointerDown = {
    x: e.clientX,
    y: e.clientY,
    lastX: e.clientX,
    lastT: performance.now(),
    vel: 0,
    dragged: false,
    edgeDimming: false,
    startDim: dimAlpha,
    lastDimStep: Math.round(dimAlpha * 20),
    isLeftEdge: e.clientX < 20,
  };

  // 长按 450ms 检测选句工具栏
  clearTimeout(longPressTimer);
  longPressTimer = setTimeout(() => {
    if (!pointerDown || pointerDown.dragged || pointerDown.edgeDimming) return;
    const block = e.target.closest?.('[data-pidx]');
    if (block) {
      haptics.play('longPress');
      engine.flow?.classList.add('is-selecting');
      selectWholeBlock(block);
      // P4：长按优先按句扩展并弹统一菜单；旧 #selBar 只保留 DOM 兼容（B1）。
      activateMarksSelectionAtPoint(e.clientX, e.clientY, block, { sentence: true });
      showLegacySelectionToolbar(e.clientX, e.clientY);
      suppressNextClick = true;
    }
  }, 450);
});

viewer.addEventListener('pointermove', (e) => {
  if (window.__wkDebugMoves) {
    window.__wk = window.__wk || {};
    window.__wk.moveCount = (window.__wk.moveCount || 0) + 1;
    window.__wk.moveLast = [Math.round(e.clientX), Math.round(e.clientY), !!pointerDown];
  }
  if (!pointerDown || pinchState) return;
  const dx = e.clientX - pointerDown.x;
  const dy = e.clientY - pointerDown.y;

  if (
    !pointerDown.dragged &&
    settings.edgeBrightness === true &&
    (pointerDown.edgeDimming || (pointerDown.isLeftEdge && Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx) * 1.4))
  ) {
    pointerDown.edgeDimming = true;
    clearTimeout(longPressTimer);
    // 向上滑提高亮度(减少遮光)，向下滑降低亮度(增加遮光 0..0.60)
    const nextDim = Math.max(0, Math.min(0.6, pointerDown.startDim + dy / 340));
    dimAlpha = nextDim;
    $('#dimLayer').style.opacity = String(nextDim);
    const brightPct = Math.round((1 - nextDim) * 100);
    showHud(`亮度 ${brightPct}%`);
    const step = Math.round(nextDim * 20);
    if (step !== pointerDown.lastDimStep) {
      pointerDown.lastDimStep = step;
      haptics.play('detent');
    }
    return;
  }

  if (Math.hypot(dx, dy) > 8) {
    clearTimeout(longPressTimer);
    if (Math.abs(dx) > Math.abs(dy) * 1.15 && settings.flow === 'paginated') {
      if (!pointerDown.dragged) {
        pointerDown.dragged = true;
        animator?.startLiveDrag();
        setMarksOverlayHidden(true);
      }
      const now = performance.now();
      const dt = now - pointerDown.lastT;
      if (dt > 0) {
        const instV = ((e.clientX - pointerDown.lastX) / dt) * 1000;
        pointerDown.vel = pointerDown.vel * instV < 0 ? instV : pointerDown.vel * 0.35 + instV * 0.65;
      }
      pointerDown.lastX = e.clientX;
      pointerDown.lastT = now;

      const isVert = settings.writingMode === 'vertical';
      const dir = isVert ? (dx > 0 ? 1 : -1) : dx < 0 ? 1 : -1;
      // 本章可翻 or 还有相邻章（跨章三槽已预排）都能跟手；后者直接拉出邻章页
      const canTurn = !!engine && (engine.canStepInChapter(dir) || engine.canTurnAcross(dir));
      const viewerRect = viewer.getBoundingClientRect();
      animator?.updateLiveDrag(dx, viewer.clientWidth || window.innerWidth, {
        dir,
        canTurn,
        engine,
        touchY: (e.clientY - viewerRect.top) / Math.max(1, viewerRect.height),
        touchX: (e.clientX - viewerRect.left) / Math.max(1, viewerRect.width),
        velocity: pointerDown.vel,
        onBoundary: () => haptics.play('boundary'),
      });
    }
  }
});

viewer.addEventListener('pointerup', (e) => {
  clearTimeout(longPressTimer);
  if (!pointerDown) return;
  const pd = pointerDown;
  pointerDown = null;

  if (pd.edgeDimming) return;

  // P0-05：双击会产生浏览器原生选词，第二击 pointerup 不能被当成“拖选”弹选句栏；
  // 这里只清掉原生词选区，起播/暂停交给 tts.js 的 capture dblclick。
  const tapNow = Date.now();
  const doubleTapGesture = lastTapWasCenter && tapNow - lastTapTime < DOUBLE_TAP_CONFIRM_MS + 20;
  const selText = window.getSelection()?.toString()?.trim();
  if (selText && doubleTapGesture && !pd.dragged) {
    animator?.clearLiveDrag();
    try {
      window.getSelection()?.removeAllRanges();
    } catch {}
    return;
  }
  if (selText) {
    animator?.clearLiveDrag();
    const block = e.target.closest?.('[data-pidx]');
    // 原生拖选：保留用户选中的范围，只在选区上弹 P4 菜单。
    if (block && window.wkReaderMarks) {
      if (activateMarksSelectionAtPoint(e.clientX, e.clientY, block, { sentence: false })) {
        showLegacySelectionToolbar(e.clientX, e.clientY);
        return;
      }
    }
    showSelectionToolbar(e.clientX, e.clientY);
    return;
  }
  if (suppressNextClick) {
    suppressNextClick = false;
    animator?.clearLiveDrag();
    return;
  }

  const vw = viewer.clientWidth || window.innerWidth;
  const dx = e.clientX - pd.x;

  if (pd.dragged && settings.flow === 'paginated' && Math.abs(dx) >= 18) {
    const isVert = settings.writingMode === 'vertical';
    const dir = isVert ? (dx > 0 ? 1 : -1) : dx < 0 ? 1 : -1;
    const withinChapter = !!engine && engine.canStepInChapter(dir);
    const acrossChapter = !!engine && engine.canTurnAcross(dir);
    const canTurn = withinChapter || acrossChapter;
    const commit = canTurn && animator.shouldCommitDrag(dx, pd.vel, vw);
    window.__wk = window.__wk || {};
    window.__wk.lastDragCommit = {
      dx,
      velocity: pd.vel,
      canTurn,
      withinChapter,
      acrossChapter,
      commit,
      threshold: Math.max(28, Math.min(48, vw * 0.1)),
    };
    // P2-04 弹簧分支只覆盖本章预览；跨章松手直接提交，避免 commit=true 却停在原页。
    if (commit && acrossChapter && !withinChapter) {
      animator.clearLiveDrag?.();
      recordTurn(1);
      void Promise.resolve(engine.stepPage(dir)).then(() => haptics.play('pageTurn'));
      restoreMarksOverlaySoon();
      return;
    }
    animator.finishLiveDrag(
      commit,
      dir,
      dx,
      vw,
      async () => {
        recordTurn(1);
        await engine.stepPage(dir);
        haptics.play('pageTurn');
      },
      (startProg) => turnPage(dir, startProg),
      pd.vel
    );
    restoreMarksOverlaySoon();
    return;
  }

  // P0-05：双击完全归 tts.js（capture dblclick 起播/暂停），这里不再弹 P4 选句菜单；
  // 选区菜单只由长按（上方 450ms）与原生拖选唤起。
  const now = Date.now();
  recordTap(e.clientX / window.innerWidth, e.clientY / window.innerHeight);
  const dir = resolveReaderTapDirection(e.clientX, e.clientY, window.innerWidth, window.innerHeight);
  const secondTap = dir === 0 && lastTapWasCenter && now - lastTapTime < DOUBLE_TAP_CONFIRM_MS + 20;
  lastTapTime = now;
  lastTapWasCenter = dir === 0;
  if (dir === 0) {
    // 双击的第二击不再切换 Chrome；否则会先闪现一次菜单栏再被 TTS 接管。
    if (secondTap) return;
    scheduleTapChromeToggle();
  } else {
    // P0-07：点按翻页也把手指纵坐标交给 paper 卷页，不再固定 0.5。
    const vr = viewer.getBoundingClientRect();
    turnPage(dir, 0, { touchY: (e.clientY - vr.top) / Math.max(1, vr.height) });
  }
});

// 双指捏合缩放调节正文字号（10–27px）
let pinchState = null;
const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
viewer.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length === 2) {
      clearTimeout(longPressTimer);
      pointerDown = null;
      animator?.clearLiveDrag();
      pinchState = { dist0: touchDist(e.touches[0], e.touches[1]), size0: Number(settings.size || 19) };
    }
  },
  { passive: true }
);
viewer.addEventListener(
  'touchmove',
  (e) => {
    if (!pinchState || e.touches.length !== 2) return;
    e.preventDefault();
    const dist = touchDist(e.touches[0], e.touches[1]);
    const nextSize = Math.max(10, Math.min(27, Math.round(pinchState.size0 + (dist - pinchState.dist0) / 14)));
    if (nextSize !== settings.size) {
      haptics.play('detent');
      updateSettings({ size: nextSize });
      showHud(`字号 ${nextSize}px`);
    }
  },
  { passive: false }
);
viewer.addEventListener('touchend', (e) => {
  if (e.touches.length < 2) pinchState = null;
});

function selectWholeBlock(block) {
  const range = document.createRange();
  range.selectNodeContents(block);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function showSelectionToolbar(x, y) {
  const bar = $('#selBar');
  const text = window.getSelection()?.toString()?.trim();
  if (!text) return;
  bar.hidden = false;
  bar.style.left = `${Math.max(12, Math.min(window.innerWidth - 220, x - 90))}px`;
  bar.style.top = `${Math.max(66, y - 54)}px`;
}

/**
 * R-12：阅读器批注输入弹窗（.wk-modal），替代原生 prompt()。
 * - 支持预填 value、确认 / 取消、Esc 取消、点遮罩取消、Ctrl/⌘+Enter 确认
 * - 微信 WebView / iOS PWA 不弹原生 prompt；textarea 显式 user-select:text 保证可输入
 * - 返回 Promise<string|null>：确认返回文本，取消 / Esc / 遮罩返回 null
 */
function openNoteModal({
  title = '添加批注',
  message = '',
  placeholder = '写下你的想法…',
  value = '',
  confirmLabel = '保存',
  cancelLabel = '取消',
} = {}) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const mask = document.createElement('div');
    mask.className = 'wk-modal-backdrop r-note-modal';
    mask.innerHTML = `
      <section class="wk-modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h3 class="wk-modal__title">${esc(title)}</h3>
        ${message ? `<p class="wk-modal__msg">${esc(message)}</p>` : ''}
        <textarea class="wk-modal__input" rows="4" maxlength="500" placeholder="${esc(placeholder)}"
          aria-label="批注内容" enterkeyhint="done" autocapitalize="off" spellcheck="false">${esc(value)}</textarea>
        <div class="wk-modal__foot">
          <button type="button" class="wk-modal__btn" data-note-act="cancel">${esc(cancelLabel)}</button>
          <button type="button" class="wk-modal__btn wk-modal__btn--primary" data-note-act="ok">${esc(confirmLabel)}</button>
        </div>
      </section>`;
    document.body.appendChild(mask);
    const ta = mask.querySelector('textarea');
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      try {
        prevFocus?.focus?.({ preventScroll: true });
      } catch {}
      resolve(result);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        finish(ta.value.trim());
      }
    };
    document.addEventListener('keydown', onKey, true);
    mask.querySelector('[data-note-act="cancel"]').addEventListener('click', () => finish(null));
    mask.querySelector('[data-note-act="ok"]').addEventListener('click', () => finish(ta.value.trim()));
    mask.addEventListener('click', (event) => {
      if (event.target === mask) finish(null);
    });
    const focusInput = () => {
      try {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(ta.value.length, ta.value.length);
      } catch {}
    };
    requestAnimationFrame(focusInput);
    // iOS PWA / 微信：键盘弹起后把输入框滚回可视区
    ta.addEventListener('focus', () => {
      setTimeout(() => {
        try {
          ta.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } catch {}
      }, 260);
    });
    window.__wk = window.__wk || {};
    window.__wk.lastNoteModal = { at: Date.now(), prefilled: !!value };
  });
}

/**
 * P1-09：旧 `#selBar` 的「高亮/批注」不再走无 ranges 的 addBookmark 旧路径，
 * 统一转发到 wkReaderMarks 的 captureSelection + openEditor（4×6 样式、精确 ranges）。
 * 返回 false 表示阅读增强模块不可用。
 */
async function forwardLegacySelectionToMarks(act) {
  const api = window.wkReaderMarks;
  if (!api || !engine || typeof api.openEditor !== 'function') return false;
  if (!marksChapterId) syncReaderMarks({ force: true });
  const chapterId = engine.chapterIndex + 1;
  const revision = chapterRevisionFor(engine.chapterIndex);
  let selection = null;
  try {
    selection = api.captureSelection({ chapterId, revision });
  } catch {}
  if (!selection || !Array.isArray(selection.ranges) || !selection.ranges.length) return false;
  await api.openEditor({
    ranges: selection.ranges,
    quote: selection.text,
    chapterId,
    revision,
    initialStyle: act === 'note' ? 'outline' : 'highlight',
    initialColor: 'amber',
    onSave: (mark) => handleMarkSave(mark),
    onDelete: (mark) => handleMarkDelete(mark),
  });
  try {
    window.getSelection()?.removeAllRanges();
  } catch {}
  return true;
}

$('#selBar')?.addEventListener('click', async (e) => {
  const act = e.target.closest('[data-sel]')?.dataset.sel;
  if (!act) return;
  const sel = window.getSelection();
  const quote = sel?.toString()?.trim() || '';

  if (act === 'copy') {
    navigator.clipboard?.writeText(quote).catch(() => {});
    haptics.play('success');
    toast('已复制选句');
  } else if (act === 'highlight' || act === 'note') {
    // P1-09：保持 #selBar DOM（B1 92 依赖），但删除旧写书签路径，统一交给 reader-marks。
    const forwarded = await forwardLegacySelectionToMarks(act);
    if (!forwarded) toast('阅读增强未就绪，请长按选句后使用选句菜单');
  } else if (act === 'card') {
    openQuoteCardForSelection(quote);
  } else if (act === 'dict') {
    openDictionaryPanel(quote);
  }
  $('#selBar').hidden = true;
  engine?.flow?.classList.remove('is-selecting');
  sel?.removeAllRanges();
});

/* ==========================================================================
   B-1 功能 2：划词 → 摘录分享卡（Canvas 2x PNG；书名/引文不经过 i18n）
   ========================================================================== */

async function openQuoteCardForSelection(quote) {
  const text = String(quote || '').trim();
  if (!text) {
    toast('请先划选一段想做成卡片的文字');
    return null;
  }
  const metrics = engine?.getMetrics?.() || {};
  const spec = {
    title: bookMeta?.title || '未命名书目',
    author: bookMeta?.author || '',
    chapter: metrics.chapterLabel || '',
    code: `WK-${String(bookId).replace(/-/g, '').slice(0, 5).toUpperCase()}`,
    text,
    date: new Date(),
  };
  b1.lastQuoteSpec = spec;
  const result = await openQuoteCardPreview(spec, {
    onError: (err) => toast(`摘录卡生成失败：${err?.message || err}`),
  });
  b1.lastQuoteResult = result;
  return result;
}

b1.openQuoteCard = openQuoteCardForSelection;
b1.closeQuoteCard = closeQuoteCard;
b1.isQuoteCardOpen = isQuoteCardOpen;

const {
  isDictionaryOpen,
  openDictionaryPanel,
  closeDictionaryPanel,
  lookupDictionaryWord,
  dictionarySnapshot,
  publishDictState,
  dictState,
} = createDictionaryUiModule({
  b1,
  toast,
  closeSheets: (...args) => closeSheets(...args),
  toggleChrome: (...args) => toggleChrome(...args),
  getEngine: () => engine,
  readJsonSafe,
  writeJsonSafe,
});

/* ---------------- 浮层 Esc / 方向键优先级（先于读页翻页与 Chrome 切换） ---------------- */

document.addEventListener(
  'keydown',
  (e) => {
    const overlayOpen = imageViewer.open || isDictionaryOpen() || isQuoteCardOpen() || isIllustrationConfirmOpen();
    if (!overlayOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (isDictionaryOpen()) closeDictionaryPanel();
      else if (imageViewer.open) closeImageViewer();
      else if (isQuoteCardOpen()) closeQuoteCard();
      else if (isIllustrationConfirmOpen()) closeIllustrationConfirm();
      return;
    }
    if (
      [
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'PageUp',
        'PageDown',
        'AudioVolumeUp',
        'AudioVolumeDown',
      ].includes(e.key)
    ) {
      // 弹层打开时不再翻动底下的书页
      e.stopPropagation();
    }
  },
  true
);

/* ---------------- 音量键 160ms 节流（REA-DELTA E.15） ---------------- */

function isVisibleEditableTarget(node) {
  if (!node || typeof node !== 'object') return false;
  const tag = String(node.tagName || '').toLowerCase();
  const inputType = tag === 'input' ? String(node.type || 'text').toLowerCase() : '';
  const editable =
    tag === 'textarea' ||
    tag === 'select' ||
    node.isContentEditable === true ||
    (tag === 'input' && !['range', 'button', 'checkbox', 'radio', 'submit', 'reset'].includes(inputType));
  if (!editable) return false;
  // 隐藏/已关闭抽屉里残留焦点的输入框不应阻断阅读翻页
  if (node.closest?.('[aria-hidden="true"], .sheet:not(.is-open)')) {
    try {
      node.blur?.();
    } catch {}
    return false;
  }
  try {
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  } catch {}
  return true;
}

function handleReaderKeydown(e) {
  const key = e.key || '';
  const code = e.code || '';
  const kc = Number(e.keyCode || e.which || 0);
  if (key === 'Escape' || code === 'Escape' || kc === 27) {
    if (imageViewer.open) closeImageViewer();
    else if (document.body.classList.contains('sheet-open') || document.querySelector('.sheet.is-open')) closeSheets();
    else toggleChrome();
    return;
  }
  // 真实弹窗/抽屉守卫：只认真正可见的 .sheet.is-open；残留 aria-hidden="true" 或 body.sheet-open 自动清理，避免永久锁死键盘
  const openSheets = Array.from(document.querySelectorAll('.sheet.is-open'));
  let hasOpenSheet = false;
  for (const s of openSheets) {
    const hiddenAttr = s.hidden || s.getAttribute('aria-hidden') === 'true';
    let csHidden = false;
    try {
      const cs = getComputedStyle(s);
      csHidden = cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0;
    } catch {}
    if (hiddenAttr || csHidden) {
      s.classList.remove('is-open');
    } else {
      hasOpenSheet = true;
    }
  }
  if (!hasOpenSheet && document.body.classList.contains('sheet-open')) {
    document.body.classList.remove('sheet-open');
  }
  let overlayOpen = false;
  try {
    overlayOpen = !!(imageViewer.open || isDictionaryOpen() || isQuoteCardOpen() || isIllustrationConfirmOpen());
  } catch {}
  const recordKeyDebug = (dir, blockedBy = null) => {
    window.__wk = window.__wk || {};
    window.__wk.lastKeydown = {
      key,
      code,
      dir,
      blockedBy,
      flow: settings.flow,
      writingMode: settings.writingMode,
      pageIndex: engine?.pageIndex ?? null,
      totalPages: engine?.totalPages ?? null,
      spreadPageCount: engine?.spreadPageCount ?? 1,
      at: performance.now(),
    };
  };
  if (overlayOpen || hasOpenSheet) {
    recordKeyDebug(0, overlayOpen ? 'overlay' : 'sheet');
    return;
  }
  if (isVisibleEditableTarget(e.target) || isVisibleEditableTarget(document.activeElement)) {
    recordKeyDebug(0, 'editable');
    return;
  }
  if ((e.ctrlKey || e.metaKey) && String(key).toLowerCase() === 'f') {
    e.preventDefault();
    renderFindTabs();
    openSheet(sheets.search);
    setTimeout(() => $('#bookSearchInput')?.focus(), 60);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const isVert = settings.writingMode === 'vertical';
  const triggerTurn = (dir) => {
    e.preventDefault();
    e.stopPropagation();
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae !== viewer) {
      try {
        ae.blur();
      } catch {}
    }
    recordKeyDebug(dir, null);
    turnPage(dir, 0, { touchY: 0.5 });
  };

  if (key === ' ' || key === 'Spacebar' || code === 'Space' || kc === 32) {
    const dir = e.shiftKey ? (isVert ? 1 : -1) : isVert ? -1 : 1;
    triggerTurn(dir);
    return;
  }
  if (key === 'PageDown' || code === 'PageDown' || kc === 34) {
    triggerTurn(isVert ? -1 : 1);
    return;
  }
  if (key === 'PageUp' || code === 'PageUp' || kc === 33) {
    triggerTurn(isVert ? 1 : -1);
    return;
  }
  if (key === 'ArrowRight' || code === 'ArrowRight' || kc === 39) {
    triggerTurn(isVert ? -1 : 1);
    return;
  }
  if (key === 'ArrowLeft' || code === 'ArrowLeft' || kc === 37) {
    triggerTurn(isVert ? 1 : -1);
    return;
  }
  if (key === 'Home' || code === 'Home' || kc === 36) {
    e.preventDefault();
    if (engine) engine.openChapter(engine.chapterIndex, 0);
    return;
  }
  if (key === 'End' || code === 'End' || kc === 35) {
    e.preventDefault();
    if (engine) engine.openChapter(engine.chapterIndex, 'end');
    return;
  }
  if (key === 'AudioVolumeUp' || key === 'AudioVolumeDown') {
    if (!settings.volumePaging) return;
    e.preventDefault();
    const now = performance.now();
    if (now - volumeCooldown < 160) return;
    volumeCooldown = now;
    window.__wk.lastVolumeTriggerAt = now;
    const dir = key === 'AudioVolumeUp' ? -1 : 1;
    turnPage(dir, 0, { touchY: 0.5 });
  }
}

window.addEventListener('keydown', handleReaderKeydown, { capture: true, passive: false });
// 若未来正文区域内存在同源 iframe，同步绑定捕获阶段键盘监听，确保 iframe 内按键也能触发翻页
const bindIframeKeydown = () => {
  try {
    viewer?.querySelectorAll?.('iframe').forEach((frame) => {
      const cw = frame?.contentWindow;
      if (!cw || cw.__wkKeydownBound) return;
      cw.__wkKeydownBound = true;
      cw.addEventListener('keydown', handleReaderKeydown, { capture: true, passive: false });
    });
  } catch {}
};
if (viewer && typeof MutationObserver === 'function') {
  new MutationObserver(bindIframeKeydown).observe(viewer, { childList: true, subtree: true });
}
bindIframeKeydown();

/* 分页模式鼠标滚轮翻页（触控板累积阈值，避免细碎滚动连翻） */
let wheelAccum = 0;
let wheelLockUntil = 0;
viewer?.addEventListener(
  'wheel',
  (e) => {
    if (settings.flow !== 'paginated' || imageViewer.open || document.body.classList.contains('sheet-open')) return;
    if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
    e.preventDefault();
    const now = performance.now();
    if (now < wheelLockUntil) return;
    wheelAccum += e.deltaY;
    if (Math.abs(wheelAccum) < 36) return;
    const dir = wheelAccum > 0 ? 1 : -1;
    wheelAccum = 0;
    wheelLockUntil = now + 260;
    turnPage(dir);
  },
  { passive: false }
);

/* ---------------- 自动滚动 / 自动翻页（8–80px/s 默认 24） ---------------- */

function startAutoScroll() {
  stopAutoScroll(false);
  autoScrollActive = true;
  $('#autoResumePill').hidden = true;
  toggleChrome(true);
  // spec 4.3-3 / P1-07：自动阅读启动时自动暂停听书并关闭跟随（tts.js 已注册 provider；
  // 这里再直连 window.wkTTS.setFollow 做兜底，面板复选框同步变为未勾选）。
  try {
    if (window.wkTTS?.pause) window.wkTTS.pause();
    else if (window.wkTTS?.stop) window.wkTTS.stop();
    window.wkTTS?.setFollow?.(false);
    window.wkReaderHooks?.provider?.('tts')?.setFollow?.(false);
    window.__wkLastAutoRead = {
      at: Date.now(),
      flow: settings.flow,
      ttsPhase: window.wkTTS?.state?.().phase || null,
      ttsFollow: window.wkTTS?.state?.().follow ?? null,
      hookFollow: window.wkReaderHooks?.provider?.('tts')?.getFollow?.() ?? null,
    };
  } catch {}

  if (settings.flow === 'scrolled') {
    let last = performance.now();
    let acc = settings.writingMode === 'vertical' ? engine.scroller.scrollLeft : engine.scroller.scrollTop;
    const loop = (now) => {
      if (!autoScrollActive) return;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const step = dt * Number(settings.autoScrollSpeed || 24);
      if (settings.writingMode === 'vertical') {
        acc -= step;
        engine.scroller.scrollLeft = acc;
      } else {
        acc += step;
        engine.scroller.scrollTop = acc;
      }
      autoScrollRaf = requestAnimationFrame(loop);
    };
    autoScrollRaf = requestAnimationFrame(loop);
    toast(`开始自动滚动（${settings.autoScrollSpeed} px/s）`);
  } else {
    // 分页模式：AA 直接给「自动翻页间隔（秒）」；旧 600/速度 作为兼容兜底
    const seconds =
      Number(settings.autoPageSeconds) > 0
        ? Number(settings.autoPageSeconds)
        : 600 / Number(settings.autoScrollSpeed || 24);
    const intervalMs = Math.max(1500, Math.round(seconds * 1000));
    autoPageTimer = setInterval(async () => {
      if (!autoScrollActive) return;
      const moved = await turnPage(1, 0, { quiet: true });
      if (moved === false) {
        stopAutoScroll();
        toast('已到全书末尾，自动翻页已停止');
      }
    }, intervalMs);
    toast(`自动翻页已开启（每 ${(intervalMs / 1000).toFixed(1)} 秒）`);
  }
}

function pauseAutoScroll(showResume = true) {
  autoScrollActive = false;
  cancelAnimationFrame(autoScrollRaf);
  clearInterval(autoPageTimer);
  $('#autoResumePill').hidden = !showResume;
  if (showResume)
    $('#autoResumeText').textContent =
      settings.flow === 'scrolled' ? '自动滚动已暂停 · 点击继续' : '自动翻页已暂停 · 点击继续';
}

function stopAutoScroll(silent = true) {
  pauseAutoScroll(false);
  if (!silent) toast('已退出自动阅读');
}

$('#autoResumePill')?.addEventListener('click', startAutoScroll);

/* ---------------- 听书 TTS：统一入口 window.wkTTS（tts.js / P4） ---------------- */

function ttsState() {
  try {
    return window.wkTTS?.state?.() || null;
  } catch {
    return null;
  }
}

/** 保留旧函数名作为薄封装：一律转发统一 TTS 队列，不再直接操作 speechSynthesis。 */
function stopTts() {
  ttsPlaying = false;
  try {
    window.wkTTS?.stop?.();
  } catch {}
  engine?.flow?.querySelectorAll('.is-tts-active').forEach((el) => el.classList.remove('is-tts-active'));
}

function startTtsFrom(startPIdx = null) {
  if (typeof window.wkTTS?.start !== 'function') {
    toast('听书服务未就绪');
    return false;
  }
  const paragraph = Number(startPIdx);
  const options = Number.isFinite(paragraph) ? { paragraphIndex: paragraph } : {};
  ttsPlaying = true;
  Promise.resolve(window.wkTTS.start(options)).catch(() => {
    ttsPlaying = false;
  });
  return true;
}

/* ---------------- 顶栏听书按钮：统一挂载 tts.js 完整控制面板 ---------------- */

const ttsBtn = $('#ttsBtn');
let ttsAvailabilityCache = null;

/**
 * 可用性探测（R-6）：
 *  1) GET /api/tts/health → data.ok !== false && data.upstream !== false（在线音源可用）；
 *     503 / upstream=false 的降级由 tts.js 内部切系统语音，reader.js 不重复实现；
 *  2) 统一 TTS 模块已加载（window.wkTTS）或系统 speechSynthesis 存在。
 * 两者都不可用才把 #ttsBtn 隐藏（HTML 不再写死 hidden）。
 * 结果写入 window.__wk.ttsAvailability 供验收读取。
 */
async function detectTtsAvailability() {
  const system = typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance === 'function';
  const unified = typeof window.wkTTS?.start === 'function';
  let online = false;
  let health = null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), 3500);
  try {
    const res = await fetch('/api/tts/health', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller?.signal,
    });
    if (res.ok) {
      health = await res.json().catch(() => null);
      online = !!health && health.ok !== false && health.upstream !== false;
    }
  } catch {
    /* 超时 / 离线 / 路由缺失：tts.js 会自动降级系统语音 */
  } finally {
    clearTimeout(timer);
  }
  const available = unified || online || system;
  if (ttsBtn) ttsBtn.hidden = !available;
  ttsAvailabilityCache = { online, system, unified, available, health };
  // 固定调试快照（window.__wk 会在 bootBook ready 时重建，函数入口见 window.__wk.ttsAvailability）
  window.__wkTtsAvailability = ttsAvailabilityCache;
  return available;
}

ttsBtn?.addEventListener('click', () => {
  // N03：面板打开失败时不要再"静默无反应"，至少给出可读提示
  try {
    if (typeof window.wkTTS?.panel === 'function') {
      closeSheets();
      window.wkTTS.panel(true);
      return;
    }
  } catch (err) {
    console.warn('[reader] tts panel failed', err);
  }
  toast('听书服务未就绪');
});

detectTtsAvailability().catch(() => {});

/* ---------------- 底栏 6 栏 / 进度滑块 / 弹层管理 ---------------- */

const sheets = {
  toc: $('#tocSheet'),
  aa: $('#setSheet'),
  bookmark: $('#bmSheet'),
  search: $('#searchSheet'),
  actions: $('#actSheet'),
};

function openSheet(el) {
  closeSheets();
  if (el) {
    el.style.transform = '';
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
  }
  document.body.classList.add('sheet-open');
}

function closeSheets() {
  const active = document.activeElement;
  Object.values(sheets).forEach((s) => {
    if (!s) return;
    if (active && s.contains(active)) {
      try {
        active.blur();
      } catch {}
    }
    s.style.transform = '';
    s.classList.remove('is-open');
    s.setAttribute('aria-hidden', 'true');
  });
  if (typeof window.wkTTS?.panel === 'function') {
    try {
      window.wkTTS.panel(false);
    } catch {}
  }
  document.body.classList.remove('sheet-open');
}

$('#scrim')?.addEventListener('click', closeSheets);
Object.values(sheets).forEach((s) => attachSheetPullDismiss(s, closeSheets));
// AA 透视调节：仅按住 <input type="range"> 滑块轨道时才透明面板、隐藏其他控件，
// 点分段按钮/卡片不再误触发 .r-adjusting 闪烁（P2-05）。
installAaPerspectiveAdjust(() => sheets.aa);

$('#back')?.addEventListener('click', () => {
  flushSession('back');
  // 从本站详情/书架进入时回退原页（保留详情 hash），否则回首页
  let sameOrigin = false;
  try {
    sameOrigin = !!document.referrer && new URL(document.referrer).origin === location.origin;
  } catch {}
  if (sameOrigin && history.length > 1) history.back();
  else location.assign('/');
});
// 旧顶栏 AA 键：顶栏视觉已移除（保留节点在隐藏容器内，供既有回归脚本 #aaBtn.click() 继续打开 7 卡全量矩阵）。
$('#aaBtn')?.addEventListener('click', () => {
  renderAaGrid('all');
  openSheet(sheets.aa);
});

$('#prevCh')?.addEventListener('click', async () => {
  if (engine && engine.chapterIndex > 0) {
    haptics.play('pageTurn');
    await engine.openChapter(engine.chapterIndex - 1, 0);
  } else {
    haptics.play('boundary');
  }
});
$('#nextCh')?.addEventListener('click', async () => {
  if (engine && engine.chapterIndex < engine.chapters.length - 1) {
    haptics.play('pageTurn');
    await engine.openChapter(engine.chapterIndex + 1, 0);
  } else {
    haptics.play('boundary');
  }
});

// 500 格「本章内进度」滑块：拖动实时 scrub 预览当前章对应页/位置 + 玻璃指示气泡
const slider = $('#progressSlider');
const bubble = $('#dragBubble');
let lastSliderDetent = -1;
const scrubState = { active: false, seq: 0, chIdx: -1, within: 0, kind: null };
const runScrub = debounce(async (seq, chIdx, within) => {
  if (!engine || seq !== scrubState.seq) return;
  try {
    const result = await engine.scrubPreview(chIdx, within);
    if (seq !== scrubState.seq) {
      engine.clearScrubPreview();
      return;
    }
    scrubState.kind = result?.kind || 'none';
    const chapterLabel = engine.chapters[chIdx]?.label || `第 ${chIdx + 1} 章`;
    const pct = Math.round(within * 100);
    const pageText =
      result && result.kind
        ? ` · ${Math.min(result.totalPages || 1, (result.page || 0) + 1)}/${result.totalPages || 1} 页`
        : '';
    bubble.textContent = `${chapterLabel} · ${pct}%${pageText}`;
    window.__wk = window.__wk || {};
    window.__wk.scrubPreview = {
      chapterIndex: chIdx,
      within: +within.toFixed(3),
      ...result,
      element: undefined,
      at: performance.now(),
    };
  } catch (err) {
    window.__wk = window.__wk || {};
    window.__wk.scrubError = String(err?.message || err);
  }
}, 16);

function scrubTargets() {
  const frac = Number(slider?.value || 0) / 500;
  const chIdx = engine?.chapterIndex ?? 0;
  return { frac, chIdx, within: frac };
}

slider?.addEventListener('pointerdown', () => {
  scrubState.active = true;
  scrubState.seq += 1;
});
slider?.addEventListener('input', () => {
  syncRangeFill(slider);
  if (!engine) return;
  const { chIdx, within } = scrubTargets();
  scrubState.active = true;
  scrubState.chIdx = chIdx;
  scrubState.within = within;
  const seq = ++scrubState.seq;
  const detent = Math.round(within * 100);
  if (detent !== lastSliderDetent) {
    lastSliderDetent = detent;
    haptics.play(detent === 0 || detent === 100 ? 'boundary' : 'detent');
  }
  bubble.hidden = false;
  bubble.textContent = `${engine.chapters[chIdx]?.label || `第 ${chIdx + 1} 章`} · ${Math.round(within * 100)}%`;
  runScrub(seq, chIdx, within);
});
slider?.addEventListener('change', async () => {
  bubble.hidden = true;
  scrubState.active = false;
  scrubState.seq += 1;
  if (!engine) return;
  const { chIdx, within } = scrubTargets();
  engine.clearScrubPreview();
  const anchor = await engine.chapterFractionAnchor(chIdx, within);
  await engine.openChapter(chIdx, 0, anchor);
});

$('#dock6')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.r-dock6__item');
  if (!btn) return;
  haptics.play('selection');
  const act = btn.dataset.act;
  if (act === 'toc') {
    renderTocList();
    openSheet(sheets.toc);
  } else if (act === 'bookmark') {
    renderBookmarkSheet();
    openSheet(sheets.bookmark);
  } else if (act === 'aa') {
    // P2-05：底栏「外观」只展示 4 卡（字体/段落/屏幕/主题）
    renderAaGrid('appearance');
    openSheet(sheets.aa);
  } else if (act === 'spread') {
    e.stopPropagation();
    const isVert = settings.writingMode === 'vertical';
    if (isVert && settings.flow === 'paginated') {
      const nextVert = !settings.verticalSpread;
      updateSettings({ verticalSpread: nextVert });
      syncDockSpreadButton();
      toast(nextVert ? '已切换竖排双页对开' : '已切换竖排单页');
    } else {
      const currentlyActive = spreadPreferenceOn() && settings.flow === 'paginated' && !isVert;
      const nextOn = !currentlyActive;
      if (nextOn && (settings.flow !== 'paginated' || isVert)) {
        updateSettings({ flow: 'paginated', writingMode: 'horizontal' });
      }
      applySpreadPreference(nextOn);
      requestAnimationFrame(() => syncDockSpreadButton());
      toast(nextOn ? '已切换双页对开' : '已切换单页模式');
    }
  } else if (act === 'actions') {
    // 0.7.10：底栏「操作」直达原版同款独立操作抽屉（阅读方式 / 6 种翻页效果 / 速度 / 拨片开关 / 自动翻页）
    renderActionsSheet();
    openSheet(sheets.actions);
  } else if (act === 'search') {
    renderFindTabs();
    openSheet(sheets.search);
    setTimeout(() => $('#bookSearchInput')?.focus(), 80);
    runFind();
  } else if (act === 'night') {
    e.stopPropagation();
    const currentlyNight = document.body.classList.contains('theme-night') || isDarkPaper();
    const nextTheme = currentlyNight ? 'milk' : 'night';
    updateSettings({ theme: nextTheme });
    toast(nextTheme === 'night' ? '已切换夜读模式' : '已恢复日间纸色');
  }
});

/* ---------------- 目录抽屉（分卷折叠 / 数字直跳 / 22% 锚定） ---------------- */

const tocVolumeState = new Map();

function tocChapterItems() {
  return (engine?.chapters || []).map((c) => ({ href: c.href, label: c.label, level: 1 }));
}

function tocBaseItems() {
  return tocItems.length ? tocItems : tocChapterItems();
}

function normalizeChapterHref(raw = '') {
  let clean = String(raw || '')
    .split('#')[0]
    .trim();
  if (!clean) return '';
  try {
    clean = decodeURIComponent(clean);
  } catch {}
  return clean.replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

function resolveChapterIndexByHref(href, fallback = 0, label = '') {
  const chapters = engine?.chapters || [];
  const target = normalizeChapterHref(href);
  const normLabel = String(label || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const normOf = (s) =>
    String(s || '')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
  const byExactLabel = normLabel && chapters.length ? chapters.findIndex((c) => normOf(c?.label) === normLabel) : -1;
  if (target && chapters.length) {
    let matched = chapters.findIndex(
      (c) => normalizeChapterHref(c?.href) === target || normalizeChapterHref(c?.canonical) === target
    );
    if (matched < 0) {
      matched = chapters.findIndex((c) => {
        const ch = normalizeChapterHref(c?.href);
        return ch && (ch.endsWith(`/${target}`) || target.endsWith(`/${ch}`));
      });
    }
    if (matched < 0) {
      const base = target.split('/').pop();
      if (base) matched = chapters.findIndex((c) => normalizeChapterHref(c?.href).split('/').pop() === base);
    }
    if (matched >= 0) {
      // 若 NCX href 指向了与标题明显冲突的章（例如「插图」却指向「封面」），且书内有同名章节，以标题精确匹配为准
      if (byExactLabel >= 0 && normOf(chapters[matched]?.label) !== normLabel) {
        return byExactLabel;
      }
      return matched;
    }
  }
  if (normLabel && chapters.length) {
    const byExactLabel = chapters.findIndex(
      (c) =>
        String(c?.label || '')
          .trim()
          .replace(/\s+/g, ' ')
          .toLowerCase() === normLabel
    );
    if (byExactLabel >= 0) return byExactLabel;
    const byPartialLabel = chapters.findIndex((c) => {
      const cl = String(c?.label || '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
      return cl && (cl.includes(normLabel) || normLabel.includes(cl));
    });
    if (byPartialLabel >= 0) return byPartialLabel;
  }
  const fb = Number(fallback);
  if (Number.isInteger(fb) && fb >= 0 && (!chapters.length || fb < chapters.length)) return fb;
  return 0;
}

/** 目录项（可能含分卷头）→ 章节下标；优先按 href 对齐 engine.chapters，避免目录顺序与 spine 差位串章。 */
function tocChapterIndexOf(item, fallback = 0) {
  const byHref = item?.href ? resolveChapterIndexByHref(item.href, -1) : -1;
  if (Number.isInteger(byHref) && byHref >= 0) return byHref;
  const explicit = Number(item?.chapterIndex);
  if (Number.isInteger(explicit) && explicit >= 0) return explicit;
  return Number.isInteger(fallback) ? fallback : 0;
}

function jumpToChapterIndex(idx) {
  if (!engine || idx < 0 || idx >= engine.chapters.length) return false;
  closeSheets();
  engine.openChapter(idx, 0);
  return true;
}

function renderTocList() {
  const q = ($('#tocSearch')?.value || '').trim();
  const allItems = tocBaseItems();
  const result = renderToc($('#tocList'), {
    items: allItems,
    query: q,
    reversed: tocReversed,
    expanded: tocVolumeState,
    currentHref: engine?.chapters?.[engine.chapterIndex]?.href || '',
    isCached: (idx) => !!engine?.chapterCache?.has(tocChapterIndexOf(allItems[idx], idx)),
    onPick: (itemIndex) => jumpToChapterIndex(tocChapterIndexOf(allItems[itemIndex], itemIndex)),
    onToggleVolume: (key, open) => {
      tocVolumeState.set(key, open);
    },
  });
  window.__wk = window.__wk || {};
  window.__wk.tocDebug = { ...result, reversed: tocReversed, volumes: [...tocVolumeState.entries()] };
}

function highlightCurrentToc(href = '') {
  const clean = String(href || '').split('#')[0];
  const items = tocBaseItems();
  let currentIndex = -1;
  for (let i = 0; i < items.length; i += 1) {
    const h = String(items[i].href || '').split('#')[0];
    if (h && (h === clean || clean.endsWith(h) || h.endsWith(clean))) {
      currentIndex = i;
      break;
    }
  }
  $('#tocList')
    ?.querySelectorAll('[data-toc-index]')
    .forEach((btn) => {
      btn.classList.toggle('is-current', Number(btn.dataset.tocIndex) === currentIndex);
    });
  window.__wk = window.__wk || {};
  window.__wk.tocCurrent = { href: clean, index: currentIndex };
}

$('#tocSearch')?.addEventListener('input', renderTocList);
$('#tocOrderBtn')?.addEventListener('click', (e) => {
  tocReversed = !tocReversed;
  e.currentTarget.textContent = tocReversed ? '倒序' : '正序';
  const list = $('#tocList');
  if (list) {
    list.classList.remove('is-reordering');
    void list.offsetWidth;
    list.classList.add('is-reordering');
  }
  renderTocList();
});
$('#tocCloseBtn')?.addEventListener('click', closeSheets);

/* 纯数字章序直跳 */
function handleTocJump() {
  const input = $('#tocJumpInput');
  const raw = input?.value || '';
  const hit = resolveNumberJump(raw, tocChapterItems());
  if (!hit) {
    if (input) input.classList.add('is-invalid');
    toast('请输入 1–' + tocChapterItems().length + ' 的章节序号');
    return false;
  }
  input?.classList.remove('is-invalid');
  if (input) input.value = '';
  window.__wk = window.__wk || {};
  window.__wk.tocJump = { raw, index: hit.index, label: hit.label, at: performance.now() };
  return jumpToChapterIndex(hit.index);
}
$('#tocJumpBtn')?.addEventListener('click', handleTocJump);
$('#tocJumpInput')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  handleTocJump();
});

/* ---------------- AA 网格与 7 大子面板 ---------------- */

/* R-6：AA→屏幕 双页对开开关（写在 localStorage['wk.spread']，与 reader-engine / window.wkSpread 同源） */
const SPREAD_STORAGE_KEY = 'wk.spread';
function readSpreadPreference() {
  try {
    return localStorage.getItem(SPREAD_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}
function spreadPreferenceOn() {
  try {
    return window.wkSpread?.getEnabled ? !!window.wkSpread.getEnabled() : readSpreadPreference();
  } catch {
    return readSpreadPreference();
  }
}
function syncDockSpreadButton() {
  const btn = $('#dockSpreadBtn');
  const lbl = $('#dockSpreadLabel');
  if (!btn) return;
  const prefOn = spreadPreferenceOn();
  const isVert = settings.writingMode === 'vertical';
  const horizActive =
    !isVert && settings.flow === 'paginated' && prefOn && (engine?._spreadActive === true || window.innerWidth >= 880);
  const vertActive =
    isVert &&
    settings.flow === 'paginated' &&
    !!settings.verticalSpread &&
    (vSpreadState.active || window.innerWidth >= VSPREAD_MIN_WIDTH);
  const active = horizActive || vertActive;
  btn.classList.toggle('is-active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  if (lbl) lbl.textContent = active ? '双页' : '单页';
}
function applySpreadPreference(enabled) {
  const on = !!enabled;
  try {
    localStorage.setItem(SPREAD_STORAGE_KEY, on ? '1' : '0');
  } catch {}
  if (typeof window.wkSpread?.setEnabled === 'function') window.wkSpread.setEnabled(on);
  else engine?.relayout?.();
  syncDockSpreadButton();
  return on;
}
function spreadHintText() {
  const pref = spreadPreferenceOn();
  const active = window.wkSpread?.isActive ? !!window.wkSpread.isActive() : pref && engine?._spreadActive === true;
  if (window.innerWidth < 720) {
    return '窄屏保持单栏（<720px）：开关会记住，宽屏分页模式才双页对开。';
  }
  if (!pref) return '当前单栏。打开后横排分页 ≥880px 双页；竖排分页可在下方单独开启「竖排双页 RTL」（≥720px）。';
  return active
    ? '已双页对开（横排 ≥880px / 竖排 RTL ≥720px）。'
    : '双页已开启；滚动模式与竖排单页需切换对应模式后才双页。';
}

/* P0-13：5 档页边距联动（左右 / 左 / 右 / 上 / 下）。 */
function marginModeValue() {
  switch (settings.marginMode) {
    case 'left':
      return Number(settings.marginL ?? 0);
    case 'right':
      return Number(settings.marginR ?? 0);
    case 'top':
      return Number(settings.marginT ?? 0);
    case 'bottom':
      return Number(settings.marginB ?? 0);
    default:
      return Number(settings.marginL ?? 0);
  }
}

function marginModeLabel() {
  return (
    { both: '左右边距', left: '左边距', right: '右边距', top: '上边距', bottom: '下边距' }[settings.marginMode] ||
    '左右边距'
  );
}

/* P0-13：亮度跟随系统 / 阅读亮度（通过 #dimLayer 叠加，不遮挡 Chrome）。 */
function applyReadingBrightness() {
  const follow = settings.brightnessFollowSystem !== false;
  const value = Number(settings.readingBrightness ?? 1);
  dimAlpha = follow || !Number.isFinite(value) ? 0 : Math.max(0, Math.min(0.7, 1 - Math.max(0.3, Math.min(1, value))));
  const layer = $('#dimLayer');
  if (layer) layer.style.opacity = String(dimAlpha);
}

// 底部 6 栏已收进本面板：这 4 张快捷入口卡不打开子面板，而是转发点击隐藏的 #dock6 按钮，
// 复用原有事件委托（目录/查找/操作由 openSheet 顺带关闭 AA；夜读只切主题）。
const AA_SHORTCUTS = [
  {
    id: 'toc',
    act: 'toc',
    code: 'TOC / CONTENTS',
    title: '目录',
    icon: 'i-list',
    val: () => `${engine?.chapters?.length || 0} 个章节`,
  },
  { id: 'search', act: 'search', code: 'SEARCH / BOOK', title: '查找', icon: 'i-search', val: () => '全文关键词检索' },
  {
    id: 'night',
    act: 'night',
    code: 'NIGHT / MODE',
    title: '夜读',
    icon: 'i-moon',
    val: () => (settings.theme === 'night' ? '已开启 · 点按切回日间' : '点按切换夜间纸色'),
  },
  {
    id: 'actions',
    act: 'actions',
    code: 'ACTIONS / READER',
    title: '操作',
    icon: 'i-sliders',
    val: () => '自动滚动 · 阅读操作',
  },
];

const AA_CARDS = [
  { id: 'font', code: '01 / FONT', title: '字体', val: () => `${settings.size}px · ${readerFontLabel(settings)}` },
  { id: 'para', code: '02 / PARA', title: '段落', val: () => `行距 ${settings.lh} · 段距 ${settings.gap}` },
  {
    id: 'screen',
    code: '03 / SCREEN',
    title: '屏幕',
    val: () =>
      `${settings.writingMode === 'vertical' ? '竖排' : '横排'} · 边距 ${settings.marginL}${spreadPreferenceOn() ? ' · 双页' : ''}`,
  },
  {
    id: 'theme',
    code: '04 / THEME',
    title: '主题',
    val: () =>
      settings.theme === 'system'
        ? isDarkPaper()
          ? '跟随系统 · 暗'
          : '跟随系统 · 亮'
        : TONES[settings.theme]?.name || '跟随系统',
  },
  {
    id: 'turn',
    code: '05 / TURN',
    title: '翻页',
    val: () => `${settings.flow === 'scrolled' ? '滚动' : settings.effect} · ${settings.speed}×`,
  },
  {
    id: 'tts',
    code: '06 / AUDIO',
    title: '听书',
    val: () => {
      // P1-01：显示 tts.js 的真实播放速率（与听书面板双向同步），不再读死值 ttsRate。
      const scoped = ttsState();
      const speed =
        scoped && Number.isFinite(Number(scoped.speed)) ? Number(scoped.speed) : Number(settings.ttsRate) || 1;
      return `${speed.toFixed(2)}×`;
    },
  },
  { id: 'bookmark', code: '07 / MARKS', title: '书签', val: () => `${getBookmarks(bookId).length} 条` },
];

/* P2-05：外观入口只列 4 卡（字体/段落/屏幕/主题）；旧 #aaBtn 与「返回」保持 7 卡全量矩阵。 */
const AA_SCOPE_IDS = {
  appearance: ['font', 'para', 'screen', 'theme'],
  all: null,
};
let aaScope = 'appearance';

function renderAaGrid(scope = aaScope) {
  aaScope = scope === 'all' ? 'all' : 'appearance';
  $('#aaCode').textContent = '03 / APPEARANCE';
  $('#aaTitle').textContent = aaScope === 'all' ? '外观与设置' : '外观';
  $('#aaBackBtn').hidden = true;
  $('#aaGridPane').hidden = false;
  $('#aaSubPane').hidden = true;

  const ids = AA_SCOPE_IDS[aaScope];
  const cards = ids ? AA_CARDS.filter((c) => ids.includes(c.id)) : AA_CARDS;
  $('#aaGridPane').dataset.aaScope = aaScope;
  $('#aaGridPane').innerHTML = cards
    .map(
      (c) => `
    <button class="aa-card${c.act ? ' aa-card--action' : ''}" data-aa-cat="${c.id}"${
      c.act ? ` data-aa-act="${c.act}"` : ''
    }>
      <div class="aa-card__top">
        <span class="archive-code">${c.code}</span>
        ${c.icon ? `<svg aria-hidden="true"><use href="#${c.icon}"/></svg>` : ''}
      </div>
      <div>
        <div class="aa-card__title">${c.title}</div>
        <div class="aa-card__val">${c.val()}</div>
      </div>
    </button>`
    )
    .join('');

  $('#aaGridPane')
    .querySelectorAll('.aa-card')
    .forEach((card) => {
      card.addEventListener('click', (e) => {
        const act = card.dataset.aaAct;
        if (act) {
          // 转发给隐藏的 6 栏按钮：保留原有事件委托与全部副作用（触觉反馈/弹层/主题）。
          document.querySelector(`#dock6 [data-act="${act}"]`)?.click();
          // 夜读不打开新弹层：收起 AA 让切换立刻可见；其余三项由 openSheet 自动关闭 AA。
          if (act === 'night') closeSheets();
          return;
        }
        const cat = card.dataset.aaCat;
        if (cat === 'bookmark') {
          renderBookmarkSheet();
          openSheet(sheets.bookmark);
        } else {
          openAaSub(cat, card.getBoundingClientRect());
        }
      });
    });
  window.__wk = window.__wk || {};
  window.__wk.aaDebug = { scope: aaScope, cards: cards.length, ids: cards.map((c) => c.id), open: false };
}

/** P2-05：底栏「操作」→ 直接进 05 TURN（音量键/自动阅读/遮光都在这一组）。 */
function openReaderActionTurn() {
  openSheet(sheets.aa);
  openAaSub('turn');
  window.__wk = window.__wk || {};
  window.__wk.actionTurn = { open: true, cat: 'turn', at: performance.now() };
}

/** P2-05：320ms _CategoryRevealClipper —— 从被点卡片的几何矩形剪裁展开子面板。 */
function playAaCategoryReveal(sub, originRect) {
  if (!sub || !(originRect instanceof DOMRect)) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
  const sheet = sub.closest('.sheet') || sub;
  const sheetRect = sheet.getBoundingClientRect();
  if (!(sheetRect.width > 10 && sheetRect.height > 10)) return;
  const top = Math.max(0, originRect.top - sheetRect.top);
  const left = Math.max(0, originRect.left - sheetRect.left);
  const right = Math.max(0, sheetRect.right - originRect.right);
  const bottom = Math.max(0, sheetRect.bottom - originRect.bottom);
  try {
    sub.animate(
      [
        { clipPath: `inset(${top.toFixed(1)}px ${right.toFixed(1)}px ${bottom.toFixed(1)}px ${left.toFixed(1)}px)` },
        { clipPath: 'inset(0px 0px 0px 0px)' },
      ],
      { duration: 320, easing: 'cubic-bezier(0.2, 1.06, 0.35, 1)', fill: 'none' }
    );
    window.__wk = window.__wk || {};
    window.__wk.aaReveal = { duration: 320, from: { top, left, right, bottom }, at: performance.now() };
  } catch {}
}

/** P2-05：透视透明只认滑块轨道（不绑整行，点分段按钮不再闪）。 */
function installAaPerspectiveAdjust(getSheet) {
  let activeRow = null;
  const clear = () => {
    document.body.classList.remove('r-adjusting');
    activeRow?.classList.remove('is-adjusting');
    activeRow = null;
  };
  document.addEventListener(
    'pointerdown',
    (e) => {
      const range = e.target.closest?.('input[type="range"]');
      if (!range || !getSheet()?.contains(range)) return;
      activeRow = range.closest('.set-row') || null;
      activeRow?.classList.add('is-adjusting');
      document.body.classList.add('r-adjusting');
    },
    true
  );
  ['pointerup', 'pointercancel', 'touchend'].forEach((type) => document.addEventListener(type, clear, true));
  return clear;
}

function openAaSub(cat, originRect = null) {
  const card = AA_CARDS.find((c) => c.id === cat);
  $('#aaCode').textContent = card?.code || 'SETTINGS';
  $('#aaTitle').textContent = card?.title || '设置';
  $('#aaBackBtn').hidden = false;
  $('#aaGridPane').hidden = true;
  const sub = $('#aaSubPane');
  sub.hidden = false;
  playAaCategoryReveal(sub, originRect);
  window.__wk = window.__wk || {};
  window.__wk.aaDebug = { scope: aaScope, cat: cat || '', cards: 0, sub: true };

  if (cat === 'font') {
    const rawFont =
      settings.fontFamily != null && settings.fontFamily !== '' ? settings.fontFamily : settings.font || 'serif';
    const fontChoices = fontOptions({ reader: true });
    if (!fontChoices.some((choice) => choice.id === rawFont)) {
      fontChoices.push({ id: rawFont, name: fontChoiceLabel(rawFont), kind: 'missing' });
    }
    sub.innerHTML = `
      <div class="set-row">
        <span class="set-label">字体</span>
        <div class="seg" data-k="font">
          ${fontChoices
            .map(
              (choice) =>
                `<button data-v="${esc(choice.id)}" class="${rawFont === choice.id ? 'is-on' : ''}" title="${esc(
                  choice.sub || choice.name
                )}">${esc(choice.name)}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">字重</span>
        <div class="seg" data-k="weight">
          <button data-v="400" class="${settings.weight === 400 ? 'is-on' : ''}">400</button>
          <button data-v="500" class="${settings.weight === 500 ? 'is-on' : ''}">500</button>
          <button data-v="600" class="${settings.weight === 600 ? 'is-on' : ''}">600</button>
        </div>
      </div>
      <label class="set-row">
        <span class="set-label">字号</span>
        <input type="range" data-range="size" min="10" max="27" step="1" value="${settings.size}">
        <output>${settings.size}</output>
      </label>
      <label class="set-row">
        <span class="set-label">字距</span>
        <input type="range" data-range="ls" min="-0.5" max="3.0" step="0.1" value="${settings.ls}">
        <output>${settings.ls}</output>
      </label>
      <div class="set-row">
        <span class="set-label">正文字体管理</span>
        <div class="seg" data-k="fontManage">
          <button data-v="import">导入字体…</button>
          <button data-v="settings">设置页</button>
        </div>
      </div>
      <div class="set-row" data-font-import-row hidden>
        <span class="set-label">字体文件</span>
        <input type="file" id="readerFontFile" accept=".ttf,.otf,.woff,.woff2" style="max-width:160px;font-size:11px;">
      </div>
      <div class="set-row">
        <span class="set-label">正文简繁</span>
        <div class="seg" data-k="contentLang">
          ${contentLangChoices()
            .map(
              (lang) =>
                `<button data-v="${esc(lang.id)}" class="${(window.wkI18n?.lang || 'zh-CN') === lang.id ? 'is-on' : ''}">${esc(
                  lang.short
                )}</button>`
            )
            .join('')}
        </div>
      </div>
      ${bilingualFilterHtml()}`;
  } else if (cat === 'para') {
    const isVert = settings.writingMode === 'vertical';
    sub.innerHTML = `
      <label class="set-row">
        <span class="set-label">${isVert ? '列距' : '行高'}</span>
        <input type="range" data-range="lh" min="1.3" max="2.2" step="0.02" value="${settings.lh}">
        <output>${Number(settings.lh).toFixed(2)}</output>
      </label>
      <label class="set-row">
        <span class="set-label">${isVert ? '上下对齐' : '段距'}</span>
        <input type="range" data-range="gap" min="0" max="32" step="1" value="${settings.gap}">
        <output>${settings.gap}</output>
      </label>
      <div class="set-row">
        <span class="set-label">首行缩进</span>
        <div class="seg" data-k="indent">
          <button data-v="false" class="${!settings.indent ? 'is-on' : ''}">关闭</button>
          <button data-v="true" class="${settings.indent ? 'is-on' : ''}">2字缩进</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">两端对齐</span>
        <div class="seg" data-k="justify">
          <button data-v="false" class="${!settings.justify ? 'is-on' : ''}">自然</button>
          <button data-v="true" class="${settings.justify ? 'is-on' : ''}">齐行</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">原书段距</span>
        <div class="seg" data-k="respectBookSpacing">
          <button data-v="false" class="${!settings.respectBookSpacing ? 'is-on' : ''}">恢复</button>
          <button data-v="true" class="${settings.respectBookSpacing ? 'is-on' : ''}">尊重原书</button>
        </div>
      </div>
      <p class="set-hint">「尊重原书」保留原书 margin/padding 与分隔线；「恢复」统一用上面的段距。未覆盖的书仍显示「原」。</p>`;
  } else if (cat === 'screen') {
    sub.innerHTML = `
      <div class="set-row">
        <span class="set-label">排版范围</span>
        <div class="seg" data-k="independentStyle">
          <button data-v="false" class="${!settings.independentStyle ? 'is-on' : ''}">通用</button>
          <button data-v="true" class="${settings.independentStyle ? 'is-on' : ''}">本书独立</button>
        </div>
      </div>
      <p class="set-hint">本书独立会把排版（字体/段落/边距/翻页）只存到本书；主题与信息层仍全局生效。</p>
      <div class="set-row">
        <span class="set-label">双页对开</span>
        <div class="seg" data-k="spread">
          <button type="button" data-v="false" class="${spreadPreferenceOn() ? '' : 'is-on'}">单栏</button>
          <button type="button" data-v="true" class="${spreadPreferenceOn() ? 'is-on' : ''}">双页</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">双页阈值</span>
        <div class="seg" data-k="spreadAuto">
          <button data-v="false" class="${!settings.spreadAuto ? 'is-on' : ''}">兼容 880</button>
          <button data-v="true" class="${settings.spreadAuto ? 'is-on' : ''}">自动 720</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">竖排双页 RTL</span>
        <div class="seg" data-k="verticalSpread">
          <button data-v="false" class="${!settings.verticalSpread ? 'is-on' : ''}">关</button>
          <button data-v="true" class="${settings.verticalSpread ? 'is-on' : ''}">开</button>
        </div>
      </div>
      <p class="set-hint">竖排分页时把连续列流拆成左右两页（右页先读、向左翻，≥720px 生效）；默认关，保持既有竖排单页基线。</p>
      <p class="set-hint" id="spreadHint">${esc(spreadHintText())}</p>
      <div class="set-row">
        <span class="set-label">页边距</span>
        <div class="seg r-margin-presets" data-margin-target="all">
          ${[16, 22, 26, 32, 40].map((v) => `<button data-v="${v}" class="${marginModeValue() === v ? 'is-on' : ''}">${v}</button>`).join('')}
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">边距联动</span>
        <div class="seg" data-k="marginMode">
          ${[
            ['both', '左右'],
            ['left', '左'],
            ['right', '右'],
            ['top', '上'],
            ['bottom', '下'],
          ]
            .map(
              ([v, label]) =>
                `<button data-v="${v}" class="${(settings.marginMode || 'both') === v ? 'is-on' : ''}" aria-pressed="${(settings.marginMode || 'both') === v}">${label}</button>`
            )
            .join('')}
        </div>
      </div>
      <label class="set-row">
        <span class="set-label">${marginModeLabel()}</span>
        <input type="range" data-range="marginL" min="0" max="80" step="2" value="${marginModeValue()}">
        <output>${marginModeValue()}</output>
      </label>
      <label class="set-row">
        <span class="set-label">右</span>
        <input type="range" data-range="marginR" min="0" max="80" step="2" value="${settings.marginR}">
        <output>${settings.marginR}</output>
      </label>
      <label class="set-row">
        <span class="set-label">上边距</span>
        <input type="range" data-range="marginT" min="0" max="80" step="2" value="${settings.marginT}">
        <output>${settings.marginT}</output>
      </label>
      <label class="set-row">
        <span class="set-label">下边距</span>
        <input type="range" data-range="marginB" min="0" max="80" step="2" value="${settings.marginB}">
        <output>${settings.marginB}</output>
      </label>
      <div class="set-row">
        <span class="set-label">阅读信息</span>
        <div class="seg" data-k="showStatusBand">
          <button data-v="false" class="${!settings.showStatusBand ? 'is-on' : ''}">隐藏</button>
          <button data-v="true" class="${settings.showStatusBand ? 'is-on' : ''}">时间电量</button>
        </div>
      </div>
      <label class="set-row">
        <span class="set-label">信息字号</span>
        <input type="range" data-range="infoFontSize" min="9" max="18" step="0.5" value="${settings.infoFontSize}">
        <output>${Number(settings.infoFontSize).toFixed(1)}</output>
      </label>
      <label class="set-row">
        <span class="set-label">上下偏移</span>
        <input type="range" data-range="statusOffsetY" min="-8" max="24" step="1" value="${settings.statusOffsetY}">
        <output>${settings.statusOffsetY}</output>
      </label>
      <label class="set-row">
        <span class="set-label">左右留边</span>
        <input type="range" data-range="statusMarginX" min="0" max="96" step="2" value="${settings.statusMarginX}">
        <output>${settings.statusMarginX}</output>
      </label>
      <div class="set-row">
        <span class="set-label">保持亮屏</span>
        <div class="seg" data-k="wakeLock">
          <button data-v="false" class="${settings.keepScreenOn ? '' : 'is-on'}" aria-pressed="${settings.keepScreenOn ? 'false' : 'true'}">关</button>
          <button data-v="true" class="${settings.keepScreenOn ? 'is-on' : ''}" aria-pressed="${settings.keepScreenOn ? 'true' : 'false'}">开</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">亮度跟随系统</span>
        <div class="seg" data-k="brightnessFollowSystem">
          <button data-v="false" class="${settings.brightnessFollowSystem === false ? 'is-on' : ''}" aria-pressed="${settings.brightnessFollowSystem === false}">关</button>
          <button data-v="true" class="${settings.brightnessFollowSystem !== false ? 'is-on' : ''}" aria-pressed="${settings.brightnessFollowSystem !== false}">开</button>
        </div>
      </div>
      <label class="set-row">
        <span class="set-label">阅读亮度</span>
        <input type="range" data-range="readingBrightness" min="0.3" max="1" step="0.01" value="${settings.readingBrightness}" ${settings.brightnessFollowSystem !== false ? 'disabled' : ''}>
        <output>${Math.round(Number(settings.readingBrightness) * 100)}%</output>
      </label>
      <div class="set-row">
        <span class="set-label">左缘调亮度</span>
        <div class="seg" data-k="edgeBrightness">
          <button data-v="false" class="${!settings.edgeBrightness ? 'is-on' : ''}">关</button>
          <button data-v="true" class="${settings.edgeBrightness ? 'is-on' : ''}">开</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">专注阅读</span>
        <div class="seg" data-k="focusMode">
          <button data-v="false" class="${settings.focusMode ? '' : 'is-on'}" aria-pressed="${settings.focusMode ? 'false' : 'true'}">关</button>
          <button data-v="true" class="${settings.focusMode ? 'is-on' : ''}" aria-pressed="${settings.focusMode ? 'true' : 'false'}">隐藏控件</button>
        </div>
      </div>`;
  } else if (cat === 'theme') {
    sub.innerHTML = `
      <div class="tones">
        ${Object.entries(TONES)
          .map(
            ([k, t]) =>
              `<button class="tone ${settings.theme === k ? 'is-on' : ''}" data-tone="${k}">
                 <i style="--t:${t.bg}"></i><span>${t.name}</span>
               </button>`
          )
          .join('')}
      </div>
      <label class="set-row">
        <span class="set-label">夜读亮度</span>
        <input type="range" data-range="inkStrength" min="0.35" max="1" step="0.01" value="${settings.inkStrength}">
        <output>${Math.round(Number(settings.inkStrength) * 100)}%</output>
      </label>
      <div class="set-row">
        <span class="set-label">阅读背景</span>
        <div class="seg" data-k="bgMode">
          <button data-v="color" class="${settings.bgMode !== 'image' ? 'is-on' : ''}">纯色</button>
          <button data-v="image" class="${settings.bgMode === 'image' ? 'is-on' : ''}">图片</button>
        </div>
      </div>
      <div class="r-bg-gallery" id="bgGallery"><p class="set-hint">背景图库加载中…</p></div>
      <div class="set-row">
        <span class="set-label">背景透明度</span>
        <input type="range" data-range="bgOpacity" min="0.05" max="1" step="0.01" value="${settings.bgOpacity}">
        <output>${Math.round(Number(settings.bgOpacity) * 100)}%</output>
      </div>
      <div class="set-row">
        <span class="set-label">填充方式</span>
        <div class="seg" data-k="bgFit">
          <button data-v="cover" class="${settings.bgFit !== 'contain' ? 'is-on' : ''}">cover</button>
          <button data-v="contain" class="${settings.bgFit === 'contain' ? 'is-on' : ''}">contain</button>
        </div>
      </div>
      <button class="r-reset-btn" id="resetTypographyBtn">恢复默认排版</button>`;
  } else if (cat === 'turn') {
    sub.innerHTML = `
      <div class="set-row">
        <span class="set-label">阅读方式</span>
        <div class="seg" data-k="readingMode">
          <button data-v="scrolled" class="${settings.flow === 'scrolled' ? 'is-on' : ''}">上下滚动</button>
          <button data-v="horizontal" class="${settings.flow === 'paginated' && settings.writingMode !== 'vertical' ? 'is-on' : ''}">横排翻页</button>
          <button data-v="vertical" class="${settings.flow === 'paginated' && settings.writingMode === 'vertical' ? 'is-on' : ''}">竖排翻页</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">翻页特效</span>
        <div class="seg" data-k="effect">
          <button data-v="staggered" class="${settings.effect === 'staggered' ? 'is-on' : ''}">接续</button>
          <button data-v="slide" class="${settings.effect === 'slide' ? 'is-on' : ''}">平移</button>
          <button data-v="cover" class="${settings.effect === 'cover' ? 'is-on' : ''}">覆盖</button>
          <button data-v="paper" class="${settings.effect === 'paper' ? 'is-on' : ''}">纸页</button>
          <button data-v="fade" class="${settings.effect === 'fade' ? 'is-on' : ''}">渐隐</button>
          <button data-v="none" class="${settings.effect === 'none' ? 'is-on' : ''}">无动画</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">速度倍率</span>
        <div class="seg" data-k="speed">
          <button data-v="1.35" class="${settings.speed === 1.35 ? 'is-on' : ''}">舒缓</button>
          <button data-v="1" class="${settings.speed === 1 ? 'is-on' : ''}">标准</button>
          <button data-v="0.7" class="${settings.speed === 0.7 ? 'is-on' : ''}">利落</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">章节入场</span>
        <div class="seg" data-k="chapterEntrance">
          <button data-v="false" class="${!settings.chapterEntrance ? 'is-on' : ''}">关</button>
          <button data-v="true" class="${settings.chapterEntrance ? 'is-on' : ''}">开</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">点按翻页</span>
        <div class="seg" data-k="tapPaging">
          <button data-v="false" class="${!settings.tapPaging ? 'is-on' : ''}">关</button>
          <button data-v="true" class="${settings.tapPaging ? 'is-on' : ''}">开</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">点按分区</span>
        <div class="seg" data-k="tapLayout">
          <button data-v="standard" class="${settings.tapLayout === 'standard' ? 'is-on' : ''}">常规</button>
          <button data-v="rightHand" class="${settings.tapLayout === 'rightHand' ? 'is-on' : ''}">右手</button>
          <button data-v="leftHand" class="${settings.tapLayout === 'leftHand' ? 'is-on' : ''}">左手</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">双侧下页</span>
        <div class="seg" data-k="tapBothSidesNext">
          <button data-v="false" class="${!settings.tapBothSidesNext ? 'is-on' : ''}">关</button>
          <button data-v="true" class="${settings.tapBothSidesNext ? 'is-on' : ''}">开</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">音量键翻页</span>
        <div class="seg" data-k="volumePaging">
          <button data-v="false" class="${!settings.volumePaging ? 'is-on' : ''}">关</button>
          <button data-v="true" class="${settings.volumePaging ? 'is-on' : ''}">开 (160ms)</button>
        </div>
      </div>
      <div class="set-row">
        <span class="set-label">自动阅读</span>
        <button type="button" class="r-chip-btn" data-k="autoToggle">${autoScrollActive ? '停止自动阅读' : '开始自动阅读'}</button>
      </div>
      <label class="set-row">
        <span class="set-label">屏幕遮光</span>
        <input type="range" data-range="dimPct" min="0" max="60" step="2" value="${Math.round(dimAlpha * 100)}">
        <output>${Math.round(dimAlpha * 100)}%</output>
      </label>
      ${
        settings.flow === 'scrolled'
          ? `<label class="set-row">
        <span class="set-label">自动速率</span>
        <input type="range" data-range="autoScrollSpeed" min="8" max="80" step="2" value="${settings.autoScrollSpeed}">
        <output>${settings.autoScrollSpeed} px/s</output>
      </label>`
          : `<label class="set-row">
        <span class="set-label">自动翻页间隔</span>
        <input type="range" data-range="autoPageSeconds" min="2" max="60" step="1" value="${settings.autoPageSeconds}">
        <output>${settings.autoPageSeconds}s</output>
      </label>`
      }`;
  } else if (cat === 'tts') {
    const scoped = ttsState();
    const speed =
      scoped && Number.isFinite(Number(scoped.speed)) ? Number(scoped.speed) : Number(settings.ttsRate) || 1;
    const follow = scoped ? scoped.follow !== false : true;
    sub.innerHTML = `
      <label class="set-row">
        <span class="set-label">朗读语速</span>
        <input type="range" data-range="ttsRate" min="0.5" max="3" step="0.05" value="${speed}">
        <output>${speed.toFixed(2)}×</output>
      </label>
      <div class="set-row">
        <span class="set-label">跟随朗读</span>
        <div class="seg" data-k="ttsFollow">
          <button data-v="false" class="${follow ? '' : 'is-on'}">关</button>
          <button data-v="true" class="${follow ? 'is-on' : ''}">开</button>
        </div>
      </div>
      <p class="set-hint">此滑块与听书面板实时双向同步（wkTTS.setSpeed）；「跟随朗读」与听书面板复选框同源。</p>
      <button class="r-reset-btn" id="ttsToggleSubBtn">${
        ttsState()?.phase && ttsState().phase !== 'idle' ? '打开听书面板（播放中）' : '打开听书面板'
      }</button>`;
  }

  sub.querySelectorAll('.seg').forEach((seg) => {
    const key = seg.dataset.k;
    seg.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        let val = btn.dataset.v;
        if (val === 'true') val = true;
        else if (val === 'false') val = false;
        else if (['weight', 'speed'].includes(key)) val = Number(val);
        if (key === 'spread') {
          // 双页对开：写 wk.spread → window.wkSpread.setEnabled（引擎保留锚点重排）
          const on = applySpreadPreference(val === true);
          openAaSub(cat);
          toast(on ? '双页对开已开启（宽屏分页模式）' : '已切回单栏');
          return;
        }
        if (key === 'spreadAuto') {
          updateSettings({ spreadAuto: val === true });
          openAaSub(cat);
          toast(val ? '自动双页已开启（≥720 公式）' : '已切回 880 兼容阈值');
          return;
        }
        if (key === 'verticalSpread') {
          updateSettings({ verticalSpread: val === true });
          openAaSub(cat);
          toast(val ? '竖排 RTL 双页已开启（竖排分页 ≥720px 生效）' : '已切回竖排单页');
          return;
        }
        if (key === 'independentStyle') {
          if (val === true) {
            try {
              localStorage.setItem(independentKey, JSON.stringify({ ...settings, independentStyle: true }));
            } catch {}
            settings = { ...settings, independentStyle: true };
            toast('已切换为本书独立排版');
          } else {
            try {
              localStorage.removeItem(independentKey);
            } catch {}
            settings = { ...settings, independentStyle: false };
            saveReaderSettings({ independentStyle: false });
            toast('已恢复通用排版');
          }
          openAaSub(cat);
          return;
        }
        if (key === 'readingMode') {
          if (val === 'scrolled') updateSettings({ flow: 'scrolled' });
          else updateSettings({ flow: 'paginated', writingMode: val });
          openAaSub(cat);
          return;
        }
        if (key === 'wakeLock') {
          const on = val === true;
          await toggleWakeLock(on);
          // P0-08：is-on / aria-pressed 跟随用户真实选择（settings.keepScreenOn），
          // 浏览器不支持 wakeLock 时 toggleWakeLock 会 toast 提示，但开关状态不反跳。
          settings = persistReaderSettings({ keepScreenOn: on });
          openAaSub(cat);
          return;
        }
        if (key === 'brightnessFollowSystem') {
          updateSettings({ brightnessFollowSystem: val === true });
          applyReadingBrightness();
          openAaSub(cat);
          return;
        }
        if (key === 'marginMode') {
          updateSettings({ marginMode: String(val || 'both') });
          openAaSub(cat);
          return;
        }
        if (key === 'focusMode') {
          document.body.classList.toggle('r-focus', val === true);
          settings = persistReaderSettings({ focusMode: val === true });
          closeSheets();
          toast(val ? '专注阅读：已隐藏控件' : '已恢复控件');
          return;
        }
        if (key === 'fontManage') {
          if (val === 'settings') {
            toast('前往设置页可完整管理字体目录');
            setTimeout(() => location.assign('/'), 420);
            return;
          }
          const row = sub.querySelector('[data-font-import-row]');
          if (row) {
            row.hidden = !row.hidden;
            if (!row.hidden) sub.querySelector('#readerFontFile')?.click();
          }
          return;
        }
        if (key === 'contentLang') {
          try {
            window.wkI18n?.setLang?.(String(val));
          } catch {}
          enforceFlowLanguage(String(val));
          openAaSub(cat);
          toast(`正文已切换为 ${String(val)}`);
          return;
        }
        if (key === 'langFilter') {
          toggleFlowLanguageFilter(String(val));
          openAaSub(cat);
          return;
        }
        if (key === 'autoToggle') {
          closeSheets();
          if (autoScrollActive) stopAutoScroll(false);
          else startAutoScroll();
          return;
        }
        if (key === 'volumePaging') {
          updateSettings({ volumePaging: val === true });
          openAaSub(cat);
          toast(val === true ? '已开启音量键翻页（160ms 节流）' : '已关闭音量键翻页');
          return;
        }
        if (key === 'ttsFollow') {
          try {
            window.wkTTS?.setFollow?.(val === true);
          } catch {}
          toast(val === true ? '已开启跟随朗读' : '已关闭跟随朗读');
          openAaSub(cat);
          return;
        }
        if (key === 'font') {
          // 目录/导入字体必须先注入 FontFace，否则正文只会回退到兜底字体
          btn.disabled = true;
          try {
            if (val !== FOLLOW_APP) await ensureFontFaceForChoice(val);
            updateSettings({ font: val, fontFamily: val });
          } catch (err) {
            toast(`字体加载失败：${err?.message || err}`);
          }
          openAaSub(cat);
          return;
        }
        updateSettings({ [key]: val });
        if (key === 'bgMode' || key === 'bgFit' || key === 'respectBookSpacing') {
          openAaSub(cat);
          return;
        }
        openAaSub(cat);
      });
    });
  });

  sub.querySelectorAll('input[data-range]').forEach((inp) => {
    const key = inp.dataset.range;
    syncRangeFill(inp);
    const label = (val) => {
      if (key === 'inkStrength' || key === 'bgOpacity') return `${Math.round(val * 100)}%`;
      if (key === 'autoPageSeconds') return `${val}s`;
      if (key === 'autoScrollSpeed') return `${val} px/s`;
      if (key === 'infoFontSize') return val.toFixed(1);
      if (key === 'lh') return Number(val).toFixed(2);
      return String(val);
    };
    inp.addEventListener('input', () => {
      syncRangeFill(inp);
      const val = Number(inp.value);
      inp.nextElementSibling.textContent = label(val);
      const mode = settings.marginMode || 'both';
      const syncSlider = (rangeKey, value) => {
        const other = sub.querySelector(`input[data-range="${rangeKey}"]`);
        if (!other) return;
        other.value = String(value);
        syncRangeFill(other);
        if (other.nextElementSibling) other.nextElementSibling.textContent = String(value);
      };
      if (key === 'marginL') {
        // P0-13：5 档联动——「左右」同时改 marginL/marginR，其余档位只改对应边。
        if (mode === 'both') {
          updateSettings({ marginL: val, marginR: val, margin: val });
          syncSlider('marginR', val);
        } else if (mode === 'right') updateSettings({ marginR: val });
        else if (mode === 'top') updateSettings({ marginT: val });
        else if (mode === 'bottom') updateSettings({ marginB: val });
        else updateSettings({ marginL: val, margin: val });
      } else if (key === 'marginR') {
        if (mode === 'both') {
          updateSettings({ marginL: val, marginR: val, margin: val });
          syncSlider('marginL', val);
        } else {
          updateSettings({ marginR: val });
        }
      } else if (key === 'readingBrightness') {
        updateSettings({ readingBrightness: val });
        applyReadingBrightness();
      } else if (key === 'dimPct') {
        dimAlpha = val / 100;
        const layer = $('#dimLayer');
        if (layer) layer.style.opacity = String(dimAlpha);
      } else if (key === 'ttsRate') {
        // P1-01：AA→听书语速与统一听书面板双向绑定（真实调用 wkTTS.setSpeed）。
        updateSettings({ ttsRate: val });
        try {
          window.wkTTS?.setSpeed?.(val);
        } catch {}
      } else if (key === 'margin') updateSettings({ margin: val, marginL: val, marginR: val });
      else if (key === 'respectBookSpacing') updateSettings({ respectBookSpacing: val === 1 });
      else updateSettings({ [key]: val });
      const hint = sub.querySelector('#spreadHint');
      if (hint && /margin/.test(key)) hint.textContent = spreadHintText();
    });
  });

  sub.querySelectorAll('.r-margin-presets button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = Number(btn.dataset.v);
      updateSettings({ margin: v, marginL: v, marginR: v, marginT: Math.round(v / 2), marginB: Math.round(v / 2) });
      openAaSub(cat);
    });
  });

  if (cat === 'theme') renderBgGallery(sub);

  sub.querySelectorAll('[data-tone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateSettings({ theme: btn.dataset.tone });
      openAaSub(cat);
    });
  });

  sub.querySelector('#resetTypographyBtn')?.addEventListener('click', () => {
    settings = resetReaderSettings();
    applyThemeAndTypography();
    openAaSub(cat);
    toast('已恢复默认排版');
  });
  sub.querySelector('#ttsToggleSubBtn')?.addEventListener('click', () => {
    // spec 4.4-3 / 4.5-4：06 听书直接挂载统一 tts.js 完整控制面板（503 降级由 tts.js 处理）
    if (typeof window.wkTTS?.panel === 'function') {
      closeSheets();
      window.wkTTS.panel(true);
      return;
    }
    toast('听书服务未就绪');
  });
}

$('#aaBackBtn')?.addEventListener('click', () => renderAaGrid(aaScope));
$('#aaCloseBtn')?.addEventListener('click', closeSheets);

/* ---------------- 书签 / 查找 / 操作抽屉 ---------------- */

function renderBookmarkSheet() {
  renderBookmarkRowsCategorized();
}

$('#addBookmarkBtn')?.addEventListener('click', () => {
  const m = engine.getMetrics();
  const a = m.anchor;
  const blk = (engine._activeRoot?.() || engine.flow).querySelector(`[data-pidx="${a.paragraphIndex}"]`);
  const snippet = (blk?.textContent || '').trim().slice(0, 64);
  const bookmark = addBookmark({
    bookId,
    bookTitle: bookMeta?.title || '',
    chapterIndex: m.chapterIndex,
    chapterLabel: m.chapterLabel,
    paragraphIndex: a.paragraphIndex,
    textOffset: a.textOffset,
    paragraphFraction: a.paragraphFraction,
    quote: snippet,
    style: 'bookmark',
  });
  syncBookmarkRemote([bookmark], []);
  refreshBookmarkPaint();
  renderBookmarkSheet();
  haptics.play('success');
  toast('已添加书签');
});

/* ---------------- 查找：章内 / 整书双 Tab（180ms/250ms 防抖，上限 500） ---------------- */

const findState = {
  tab: settings.findTab === 'book' ? 'book' : 'chapter',
  query: { chapter: '', book: '' },
  hits: [],
  seq: 0,
  landing: null,
};

function renderFindTabs() {
  $('#findTabs')
    ?.querySelectorAll('[data-find-tab]')
    .forEach((btn) => {
      btn.classList.toggle('is-on', btn.dataset.findTab === findState.tab);
    });
  const input = $('#bookSearchInput');
  if (input) {
    input.placeholder = findState.tab === 'chapter' ? '在本书当前章节内查找…' : '在整本书内查找…';
    if (input.value !== findState.query[findState.tab]) input.value = findState.query[findState.tab];
  }
  window.__wk = window.__wk || {};
  window.__wk.findDebug = { ...findState, hits: findState.hits.length };
}

function renderFindHits(hits) {
  const host = $('#bookSearchList');
  if (!host) return;
  findState.hits = hits;
  if (!hits.length) {
    host.innerHTML = `<p class="code" style="padding:20px 0;text-align:center;">${findState.query[findState.tab] ? '没有匹配文本' : '输入关键词即可实时查找'}</p>`;
    return;
  }
  const kwRaw = String(findState.query[findState.tab] || '').trim();
  const kwLower = kwRaw.toLowerCase();
  const highlightSnippet = (text) => {
    const raw = String(text || '');
    if (!kwLower) return esc(raw);
    const lower = raw.toLowerCase();
    let out = '';
    let pos = 0;
    while (pos < raw.length) {
      const idx = lower.indexOf(kwLower, pos);
      if (idx < 0) {
        out += esc(raw.slice(pos));
        break;
      }
      out += esc(raw.slice(pos, idx));
      out += `<mark class="r-find-hit-kw">${esc(raw.slice(idx, idx + kwRaw.length))}</mark>`;
      pos = idx + kwRaw.length;
    }
    return out;
  };
  // 同段多次命中合并为一条预览（保留首个命中位置），避免同一行重复列 3 遍
  const deduped = [];
  const seenPara = new Map();
  for (const h of hits) {
    const key = `${h.chapterIndex}:${h.paragraphIndex}`;
    if (seenPara.has(key)) {
      seenPara.get(key).count += 1;
    } else {
      const entry = { ...h, count: 1 };
      seenPara.set(key, entry);
      deduped.push(entry);
    }
  }
  findState.hits = deduped;
  host.innerHTML = deduped
    .map(
      (h, i) => `
      <div class="bm-row r-find-row" data-find-index="${i}" style="--find-stagger:${Math.min(i, 24)}">
        <span class="archive-code">${esc(h.chapterLabel)} · #${h.paragraphIndex + 1}${h.count > 1 ? ` · 共 ${h.count} 处` : ''}</span>
        <p>${highlightSnippet(h.snippet)}</p>
      </div>`
    )
    .join('');
  host.querySelectorAll('[data-find-index]').forEach((row) => {
    row.addEventListener('click', async () => {
      const hit = findState.hits[Number(row.dataset.findIndex)];
      if (!hit || !engine) return;
      closeSheets();
      await engine.openChapter(hit.chapterIndex, 0, {
        paragraphIndex: hit.paragraphIndex,
        textOffset: hit.textOffset,
        sourceFraction: 0,
      });
      // 滚动模式下把命中段落往下留出 72px 安全区，避免首行被顶部浮栏盖住
      if (settings.flow === 'scrolled' && settings.writingMode !== 'vertical' && engine.scroller) {
        engine.scroller.scrollTop = Math.max(0, engine.scroller.scrollTop - 72);
      }
      // P2-05：不再只给整段闪边框——把命中的关键词本身包成 .r-find-word 持久高亮，
      // 同时播放 2000ms ReaderLandingHighlight 档案框动画。
      const keyword = findState.query[findState.tab] || '';
      const word = highlightFindWord(hit, keyword);
      findState.landing = word;
      if (!word) {
        highlightLanding(engine._activeRoot?.() || engine.flow, {
          paragraphIndex: hit.paragraphIndex,
          length: hit.length || 1,
          ms: 2000,
        });
      }
      window.__wk = window.__wk || {};
      window.__wk.findLanding = {
        chapterIndex: hit.chapterIndex,
        paragraphIndex: hit.paragraphIndex,
        textOffset: hit.textOffset,
        keyword: !!word,
        at: performance.now(),
      };
    });
  });
}

async function runFind() {
  if (!engine) return;
  const tab = findState.tab;
  const q = findState.query[tab];
  const seq = ++findState.seq;
  if (!q) {
    renderFindHits([]);
    return;
  }
  // P2-05：单段循环收集「全部命中」（旧实现每段只取第一个），整书同规则。
  const hits =
    tab === 'chapter'
      ? collectFindHitsAll(engine, 'chapter', q.toLowerCase())
      : await collectBookFindHits(engine, q.toLowerCase());
  if (seq !== findState.seq) return;
  renderFindHits(hits);
  const host = $('#findMeta');
  if (host)
    host.textContent = `${tab === 'chapter' ? '本章' : '整书'}命中 ${hits.length}${hits.length >= 500 ? '+' : ''}`;
  window.__wk = window.__wk || {};
  window.__wk.findDebug = {
    tab,
    chapterIndex: engine.chapterIndex,
    query: findState.query,
    hits: hits.length,
    first: hits[0] || null,
    at: performance.now(),
  };
}

const debouncedFind = debounce(runFind, 180);
const debouncedBookFind = debounce(runFind, 250);

$('#findTabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-find-tab]');
  if (!btn) return;
  findState.tab = btn.dataset.findTab === 'book' ? 'book' : 'chapter';
  settings = persistReaderSettings({ findTab: findState.tab });
  renderFindTabs();
  runFind();
  $('#bookSearchInput')?.focus();
});

$('#bookSearchInput')?.addEventListener('input', (e) => {
  const value = e.currentTarget.value;
  findState.query[findState.tab] = value;
  if (findState.tab === 'chapter') debouncedFind();
  else debouncedBookFind();
});
$('#bookSearchInput')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  runFind();
});
$('#searchCloseBtn')?.addEventListener('click', closeSheets);

function renderActionsSheet() {
  const body = $('#actBody');
  const hp = getHapticPrefs();
  const hpStrength = hp.enabled ? hp.strength : 'off';
  const isScroll = settings.flow === 'scrolled';
  const isVert = !isScroll && settings.writingMode === 'vertical';
  const readMode = isScroll ? 'scroll' : isVert ? 'vertical' : 'horizontal';
  const curEffect = settings.effect || 'staggered';
  const curSpeed = Number(settings.speed || 1);
  const speedKey = curSpeed > 1.15 ? 'slow' : curSpeed < 0.85 ? 'fast' : 'normal';
  const effects = [
    ['staggered', '段落错续'],
    ['none', '无动画'],
    ['slide', '平移'],
    ['cover', '覆盖'],
    ['paper', '纸页翻动'],
    ['fade', '渐隐'],
  ];

  body.innerHTML = `
    <div class="act-group">
      <div class="act-group__title">阅读方式</div>
      <div class="act-pills" id="actReadModePills">
        <button type="button" data-v="scroll" class="act-pill ${readMode === 'scroll' ? 'is-on' : ''}">上下滚动</button>
        <button type="button" data-v="horizontal" class="act-pill ${readMode === 'horizontal' ? 'is-on' : ''}">横排翻页</button>
        <button type="button" data-v="vertical" class="act-pill ${readMode === 'vertical' ? 'is-on' : ''}">竖排翻页</button>
      </div>
      ${isVert ? `<p class="act-hint">文字由上往下，列由右往左；向右滑动翻到下一页。</p>` : ''}
    </div>

    ${
      readMode === 'horizontal'
        ? `<div class="act-group">
      <div class="act-group__title">版面分栏</div>
      <div class="act-pills" id="actSpreadPills">
        <button type="button" data-v="single" class="act-pill ${!spreadPreferenceOn() ? 'is-on' : ''}">单页</button>
        <button type="button" data-v="double" class="act-pill ${spreadPreferenceOn() ? 'is-on' : ''}">双页对开</button>
      </div>
      <p class="act-hint">${window.innerWidth >= 880 ? '与「外观 → 屏幕 → 双页对开」实时同步。' : '桌面宽屏（≥880px）下自动生效双页对开。'}</p>
    </div>`
        : ''
    }

    ${
      isVert
        ? `<div class="act-group">
      <div class="act-group__title">英数方向</div>
      <div class="act-pills" id="actLatinPills">
        <button type="button" data-v="sideways" class="act-pill ${(settings.latinOrientation || 'sideways') === 'sideways' ? 'is-on' : ''}">随文旋转</button>
        <button type="button" data-v="upright" class="act-pill ${settings.latinOrientation === 'upright' ? 'is-on' : ''}">逐字直立</button>
      </div>
    </div>`
        : ''
    }

    ${
      !isScroll
        ? `<div class="act-group">
      <div class="act-group__title">翻页效果</div>
      <div class="act-pills act-pills--wrap" id="actEffectPills">
        ${effects.map(([val, label]) => `<button type="button" data-v="${val}" class="act-pill ${curEffect === val ? 'is-on' : ''}">${label}</button>`).join('')}
      </div>
    </div>
    <div class="act-group">
      <div class="act-group__title">翻页速度</div>
      <div class="act-pills" id="actSpeedPills">
        <button type="button" data-v="1.35" class="act-pill ${speedKey === 'slow' ? 'is-on' : ''}">舒缓</button>
        <button type="button" data-v="1" class="act-pill ${speedKey === 'normal' ? 'is-on' : ''}">标准</button>
        <button type="button" data-v="0.7" class="act-pill ${speedKey === 'fast' ? 'is-on' : ''}">利落</button>
      </div>
    </div>`
        : ''
    }

    <div class="act-switches">
      <label class="act-switch-row">
        <span class="act-switch-copy">
          <strong>章节入场动画</strong>
          <small>只控制打开章节时的额外入场；跨章仍沿用翻页效果。</small>
        </span>
        <input type="checkbox" class="act-switch" id="actChapterInToggle" ${settings.chapterEntrance === true ? 'checked' : ''}>
      </label>
      <label class="act-switch-row">
        <span class="act-switch-copy">
          <strong>分区点按翻页</strong>
          <small>常规布局点按中间显示控件；竖排左右翻页方向相反。</small>
        </span>
        <input type="checkbox" class="act-switch" id="actTapPagingToggle" ${settings.tapPaging !== false ? 'checked' : ''}>
      </label>
      <label class="act-switch-row">
        <span class="act-switch-copy">
          <strong>音量键翻页</strong>
        </span>
        <input type="checkbox" class="act-switch" id="actVolToggle" ${settings.volumePaging ? 'checked' : ''}>
      </label>
    </div>

    ${
      isScroll
        ? `<label class="set-row">
      <span class="set-label">自动滚动速度</span>
      <input type="range" id="autoSpeedRange" min="8" max="80" step="2" value="${settings.autoScrollSpeed}">
      <output>${settings.autoScrollSpeed} px/s</output>
    </label>`
        : `<label class="set-row">
      <span class="set-label">自动翻页间隔</span>
      <input type="range" id="autoPageRange" min="2" max="60" step="1" value="${settings.autoPageSeconds}">
      <output>${settings.autoPageSeconds} 秒</output>
    </label>`
    }

    <button class="act-primary-btn" id="toggleAutoBtn">${autoScrollActive ? (isScroll ? '停止自动滚动' : '停止自动翻页') : isScroll ? '开始自动滚动' : '开始自动翻页'}</button>
    <p class="act-hint" style="text-align:center;margin-top:6px;">点按正文、手动滑动或切到后台即可暂停。</p>

    <div class="act-divider"></div>
    <div class="set-row">
      <span class="set-label">触觉震动</span>
      <div class="seg" id="actHapticSeg">
        <button data-v="off" class="${hpStrength === 'off' ? 'is-on' : ''}">关闭</button>
        <button data-v="light" class="${hpStrength === 'light' ? 'is-on' : ''}">轻柔</button>
        <button data-v="standard" class="${hpStrength === 'standard' ? 'is-on' : ''}">标准</button>
        <button data-v="strong" class="${hpStrength === 'strong' ? 'is-on' : ''}">清晰</button>
      </div>
    </div>
    <label class="set-row">
      <span class="set-label">屏幕遮光</span>
      <input type="range" id="dimRange" min="0" max="60" step="2" value="${Math.round(dimAlpha * 100)}">
      <output>${Math.round(dimAlpha * 100)}%</output>
    </label>
  `;

  body.querySelectorAll('#actReadModePills button').forEach((b) => {
    b.addEventListener('click', () => {
      haptics.play('selection');
      const v = b.dataset.v;
      if (v === 'scroll') updateSettings({ flow: 'scrolled', writingMode: 'horizontal' });
      else if (v === 'vertical') updateSettings({ flow: 'paginated', writingMode: 'vertical' });
      else updateSettings({ flow: 'paginated', writingMode: 'horizontal' });
      syncDockSpreadButton();
      renderActionsSheet();
    });
  });
  body.querySelectorAll('#actSpreadPills button').forEach((b) => {
    b.addEventListener('click', () => {
      haptics.play('selection');
      applySpreadPreference(b.dataset.v === 'double');
      renderActionsSheet();
    });
  });
  body.querySelectorAll('#actLatinPills button').forEach((b) => {
    b.addEventListener('click', () => {
      haptics.play('selection');
      updateSettings({ latinOrientation: b.dataset.v });
      renderActionsSheet();
    });
  });
  body.querySelectorAll('#actEffectPills button').forEach((b) => {
    b.addEventListener('click', () => {
      haptics.play('selection');
      updateSettings({ effect: b.dataset.v }, { preservePosition: false });
      renderActionsSheet();
    });
  });
  body.querySelectorAll('#actSpeedPills button').forEach((b) => {
    b.addEventListener('click', () => {
      haptics.play('selection');
      updateSettings({ speed: Number(b.dataset.v) }, { preservePosition: false });
      renderActionsSheet();
    });
  });
  body.querySelector('#actChapterInToggle')?.addEventListener('change', (e) => {
    haptics.play('selection');
    updateSettings({ chapterEntrance: !!e.target.checked }, { preservePosition: false });
  });
  body.querySelector('#actTapPagingToggle')?.addEventListener('change', (e) => {
    haptics.play('selection');
    updateSettings({ tapPaging: !!e.target.checked }, { preservePosition: false });
  });
  body.querySelector('#actVolToggle')?.addEventListener('change', (e) => {
    haptics.play('selection');
    updateSettings({ volumePaging: !!e.target.checked }, { preservePosition: false });
  });
  body.querySelectorAll('#actHapticSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      const val = b.dataset.v;
      const next = saveHapticPrefs({ enabled: val !== 'off', strength: val });
      if (next.enabled) haptics.preview('selection', next);
      renderActionsSheet();
    });
  });
  syncRangeFill(body.querySelector('#autoSpeedRange'));
  syncRangeFill(body.querySelector('#autoPageRange'));
  syncRangeFill(body.querySelector('#dimRange'));
  body.querySelector('#autoSpeedRange')?.addEventListener('input', (e) => {
    syncRangeFill(e.target);
    const v = Number(e.target.value);
    e.target.nextElementSibling.textContent = `${v} px/s`;
    updateSettings({ autoScrollSpeed: v }, { preservePosition: false });
  });
  body.querySelector('#autoPageRange')?.addEventListener('input', (e) => {
    syncRangeFill(e.target);
    const v = Number(e.target.value);
    e.target.nextElementSibling.textContent = `${v} 秒`;
    updateSettings({ autoPageSeconds: v }, { preservePosition: false });
  });
  body.querySelector('#dimRange')?.addEventListener('input', (e) => {
    syncRangeFill(e.target);
    dimAlpha = Number(e.target.value) / 100;
    $('#dimLayer').style.opacity = String(dimAlpha);
    e.target.nextElementSibling.textContent = `${Math.round(dimAlpha * 100)}%`;
  });
  body.querySelector('#toggleAutoBtn')?.addEventListener('click', () => {
    closeSheets();
    if (autoScrollActive) stopAutoScroll(false);
    else startAutoScroll();
  });
}
$('#actCloseBtn')?.addEventListener('click', closeSheets);

/* ==========================================================================
   P2-B：FIX-P2-05 / P2-06 / P2-07 收口
   —— 顶栏 3 键 + HandoffChip、AA 4 卡/操作直达/320ms 展开、01 字体与 07 书签补全、
      查找全部命中 + 词级高亮、本卷跨章插图集、段落插图排版（真实锚点持久化）、
      Kinsoku 无截断 / 重复标题前两段 / 原书段距「原」徽标 / 768 平板自动双开。
   ========================================================================== */

/* ---------------- P2-05-1：顶栏 3 键 + ReaderHandoffChip ---------------- */

const padSpreadState = { active: false, prev: null };

function bookTitleText() {
  try {
    return bookMeta?.title || '';
  } catch {
    return '';
  }
}

function readerModeLabel() {
  if (readerMode === 'local') return 'LOCAL';
  if (readerMode === 'series') return 'SERIES';
  return 'SERVER';
}

function syncReaderHandoffChip() {
  const chip = document.getElementById('readerHandoffChip');
  if (!chip) return;
  const mode = readerModeLabel();
  const total = engine?.chapters?.length || 0;
  const title = bookTitleText();
  const pct = lastReaderMetrics ? Math.round((lastReaderMetrics.percent || 0) * 100) : 0;
  chip.dataset.mode = mode.toLowerCase();
  const text = chip.querySelector('.r-handoff-chip__text');
  if (text) text.textContent = `${mode}${total ? ` · ${total} 章` : ''}${title ? ` · ${pct}%` : ''}`;
  chip.title = `${mode === 'LOCAL' ? '本机书' : mode === 'SERIES' ? '合订本' : '服务器书'} · ${title || '—'} · 已读 ${pct}%`;
  window.__wk = window.__wk || {};
  window.__wk.handoffChip = { mode, total, title, percent: pct, at: performance.now() };
}

function installReaderTopBar() {
  const top = document.getElementById('top');
  if (!top) return;
  const aa = document.getElementById('aaBtn');
  if (aa) {
    // FIX-P2-05：顶栏只保留 返回 / 书名 / 听书 3 个交互位，AA 键移出视觉层。
    // 节点移入隐藏容器（事件仍绑定），既有 P3 回归的 #aaBtn.click() 继续有效。
    let legacy = document.getElementById('rLegacyTopTools');
    if (!legacy) {
      legacy = document.createElement('div');
      legacy.id = 'rLegacyTopTools';
      legacy.hidden = true;
      legacy.setAttribute('aria-hidden', 'true');
      document.body.appendChild(legacy);
    }
    legacy.appendChild(aa);
    window.__wk = window.__wk || {};
    window.__wk.topBar = { aaInTop: !!document.querySelector('#top #aaBtn'), legacy: true };
  }
  if (!document.getElementById('readerHandoffChip')) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'readerHandoffChip';
    chip.className = 'r-handoff-chip';
    chip.innerHTML =
      '<span class="r-handoff-chip__dot" aria-hidden="true"></span><span class="r-handoff-chip__text">—</span>';
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleChrome(true);
      const info = window.__wk?.handoffChip || {};
      showHud(
        `${info.mode || readerModeLabel()} · ${info.title || bookTitleText() || '—'} · ${info.percent ?? 0}%`,
        1200
      );
    });
    document.querySelector('.r-title')?.appendChild(chip);
  }
  syncReaderHandoffChip();
}

/* ---------------- P2-05-2：01 字体 简繁 / 双语过滤 / 字体导入 ---------------- */

function contentLangChoices() {
  const all = window.wkI18n?.supportedLangs;
  const list = Array.isArray(all) && all.length ? all : ['zh-CN', 'zh-TW'];
  const short = { 'zh-CN': '简体', 'zh-TW': '繁體', 'zh-HK': '香港', 'en-US': 'EN' };
  return list.map((id) => ({ id, short: short[id] || id }));
}

function flowLanguages() {
  const root = engine?._activeRoot?.() || engine?.flow;
  if (!root) return [];
  const seen = new Set();
  root.querySelectorAll('[data-pidx][lang]').forEach((el) => {
    const tag = String(el.getAttribute('lang') || '')
      .trim()
      .toLowerCase();
    if (tag) seen.add(tag);
  });
  return [...seen].sort();
}

function bilingualFilterHtml() {
  const langs = flowLanguages();
  if (langs.length < 2) return '';
  const off = settings.languageFilterOff || [];
  return `<div class="set-row">
    <span class="set-label">段落语言过滤</span>
    <div class="seg" data-k="langFilter">
      <button data-v="__all" class="${off.length ? '' : 'is-on'}">全部</button>
      ${langs
        .map((l) => `<button data-v="${esc(l)}" class="${off.includes(l) ? '' : 'is-on'}">${esc(l)}</button>`)
        .join('')}
    </div>
  </div>
  <p class="set-hint">仅当本卷正文出现 &gt;1 种 lang 时显示（languages.length &gt; 1）。</p>`;
}

function applyFlowLanguageFilter() {
  const off = settings.languageFilterOff || [];
  if (!off.length) return;
  const root = engine?._activeRoot?.() || engine?.flow;
  if (!root) return;
  root.querySelectorAll('[data-pidx][lang]').forEach((el) => {
    const tag = String(el.getAttribute('lang') || '')
      .trim()
      .toLowerCase();
    el.hidden = off.includes(tag);
  });
}

function toggleFlowLanguageFilter(lang) {
  const root = engine?._activeRoot?.() || engine?.flow;
  if (!root) return;
  let off = [...(settings.languageFilterOff || [])];
  if (lang === '__all') {
    off = [];
  } else if (off.includes(lang)) {
    off = off.filter((l) => l !== lang);
  } else {
    off.push(lang);
  }
  settings = persistReaderSettings({ languageFilterOff: off });
  root.querySelectorAll('[data-pidx][lang]').forEach((el) => {
    const tag = String(el.getAttribute('lang') || '')
      .trim()
      .toLowerCase();
    el.hidden = off.includes(tag);
  });
  window.__wk = window.__wk || {};
  window.__wk.langFilter = { off, langs: flowLanguages(), at: performance.now() };
  engine?.relayout?.();
}

function installReaderFontImport() {
  document.addEventListener('change', async (e) => {
    const input = e.target?.id === 'readerFontFile' ? e.target : null;
    if (!input || !input.files?.length) return;
    const file = input.files[0];
    try {
      toast('字体上传中…', 1400);
      const entry = await uploadFontFile(file);
      await loadFontCatalog({ force: true }).catch(() => {});
      const id = entry?.id || entry?.font?.id;
      if (id) {
        await ensureFontFaceForChoice(id);
        updateSettings({ font: id, fontFamily: id });
        toast(`已导入并应用：${entry?.name || id}`);
      } else {
        toast('字体导入成功，但目录未返回 id');
      }
    } catch (err) {
      toast(`字体导入失败：${err?.message || err}`, 3200);
    } finally {
      input.value = '';
    }
  });
}

/* ---------------- P2-05-3：07 书签完整（分类 / 批注编辑 / 4×6 样式 / 摘录分享） ---------------- */

const bmSheetState = { category: 'all', editingId: '', colorId: '' };

function bookmarkCategories() {
  const set = new Set();
  getBookmarks(bookId).forEach((m) => {
    const c = String(m?.category || '').trim();
    if (c) set.add(c);
  });
  return [...set].sort();
}

function bookmarkStyleSwatch(m) {
  const style = MARK_STYLE_IDS.has(m?.markStyle) ? m.markStyle : m?.style === 'highlight' ? 'highlight' : 'underline';
  const color = MARK_COLOR_IDS.has(m?.markColor) ? m.markColor : 'ink';
  return `<i class="bm-swatch" data-style="${style}" data-color="${color}" aria-hidden="true"></i>`;
}

function renderBookmarkRowsCategorized() {
  const all = getBookmarks(bookId);
  const cats = bookmarkCategories();
  const cat = bmSheetState.category;
  const list =
    cat === 'all'
      ? all
      : cat === '__none'
        ? all.filter((m) => !String(m.category || '').trim())
        : all.filter((m) => m.category === cat);
  const host = $('#bmList');
  if (!host) return;
  host.innerHTML = `
    <div class="bm-cat-row">
      <button class="r-chip-btn ${cat === 'all' ? 'is-on' : ''}" data-bm-cat="all">全部 ${all.length}</button>
      <button class="r-chip-btn ${cat === '__none' ? 'is-on' : ''}" data-bm-cat="__none">未分类 ${all.filter((m) => !String(m.category || '').trim()).length}</button>
      ${cats.map((c) => `<button class="r-chip-btn ${cat === c ? 'is-on' : ''}" data-bm-cat="${esc(c)}">${esc(c)}</button>`).join('')}
    </div>
    ${
      list.length
        ? list
            .map((m) => {
              const editing = bmSheetState.editingId === m.id;
              return `<div class="bm-row" data-jump-bm="${m.id}">
        <div class="bm-row__head">
          <span class="archive-code">${bookmarkStyleSwatch(m)}${esc(m.chapterLabel || '')} · ${esc(
            [m.markStyle || m.style || 'bookmark', m.markColor || '', m.category || '']
              .filter(Boolean)
              .join(' · ')
              .toUpperCase()
          )}</span>
          <span class="bm-row__tools">
            <button class="r-chip-btn" data-bm-edit="${m.id}">${editing ? '收起' : '编辑'}</button>
            <button class="r-chip-btn" data-bm-share="${m.id}">分享</button>
            <button class="r-chip-btn" data-del-bm="${m.id}">删除</button>
          </span>
        </div>
        <p>${esc(m.quote || '（页面位置书签）')}</p>
        ${m.note ? `<p class="bm-note">批注：${esc(m.note)}</p>` : ''}
        ${
          editing
            ? `<div class="bm-editor" data-bm-editor="${m.id}">
          <textarea class="bm-editor__text" maxlength="400" rows="2" placeholder="写一条批注…">${esc(m.note || '')}</textarea>
          <div class="bm-editor__row">
            <span class="bm-editor__label">样式</span>
            ${[...MARK_STYLE_IDS].map((s) => `<button class="bm-style-btn ${(m.markStyle || 'underline') === s ? 'is-on' : ''}" data-bm-style="${s}">${s}</button>`).join('')}
          </div>
          <div class="bm-editor__row">
            <span class="bm-editor__label">颜色</span>
            ${[...MARK_COLOR_IDS].map((c) => `<button class="bm-color-btn" data-bm-color="${c}" data-selected="${(m.markColor || 'ink') === c ? '1' : '0'}"><i data-color="${c}"></i></button>`).join('')}
          </div>
          <input class="bm-editor__cat" maxlength="30" placeholder="分类（可空，≤30 字）" value="${esc(m.category || '')}">
          <div class="bm-editor__row">
            <button class="r-reset-btn" data-bm-save="${m.id}">保存修改</button>
          </div>
        </div>`
            : ''
        }
      </div>`;
            })
            .join('')
        : '<p class="code" style="padding:24px 0;text-align:center;">本书暂无书签与批注</p>'
    }`;

  host.querySelectorAll('[data-bm-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      bmSheetState.category = btn.dataset.bmCat;
      renderBookmarkRowsCategorized();
    });
  });
  host.querySelectorAll('[data-del-bm]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const bookmarkId = btn.dataset.delBm;
      removeBookmark(bookmarkId);
      syncBookmarkRemote([], [bookmarkId]);
      refreshBookmarkPaint();
      renderBookmarkRowsCategorized();
    });
  });
  host.querySelectorAll('[data-bm-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      bmSheetState.editingId = bmSheetState.editingId === btn.dataset.bmEdit ? '' : btn.dataset.bmEdit;
      renderBookmarkRowsCategorized();
    });
  });
  host.querySelectorAll('[data-bm-save]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.bmSave;
      const box = host.querySelector(`[data-bm-editor="${id}"]`);
      if (!box) return;
      const note = box.querySelector('.bm-editor__text')?.value || '';
      const category = box.querySelector('.bm-editor__cat')?.value || '';
      const markStyle = box.querySelector('.bm-style-btn.is-on')?.dataset.bmStyle || 'underline';
      const colorBtn = box.querySelector('.bm-color-btn[data-selected="1"]');
      const markColor = colorBtn?.dataset.bmColor || 'ink';
      updateBookmark(id, { note, category });
      patchBookmarkRecord(id, { note, category, markStyle, markColor });
      bmSheetState.editingId = '';
      syncBookmarkRemote([getBookmarks(bookId).find((m) => m.id === id)].filter(Boolean), []);
      refreshBookmarkPaint();
      syncReaderMarks({ force: true });
      renderBookmarkRowsCategorized();
      toast('书签已更新');
    });
  });
  host.querySelectorAll('.bm-style-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.bm-editor');
      row?.querySelectorAll('.bm-style-btn').forEach((b) => b.classList.remove('is-on'));
      btn.classList.add('is-on');
    });
  });
  host.querySelectorAll('.bm-color-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.bm-editor');
      row?.querySelectorAll('.bm-color-btn').forEach((b) => (b.dataset.selected = '0'));
      btn.dataset.selected = '1';
    });
  });
  host.querySelectorAll('[data-bm-share]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const m = getBookmarks(bookId).find((x) => x.id === btn.dataset.bmShare);
      if (!m) return;
      try {
        await openQuoteCardPreview({
          quote: m.quote || '',
          note: m.note || '',
          bookTitle: bookMeta?.title || '',
          chapterLabel: m.chapterLabel || '',
        });
        window.__wk = window.__wk || {};
        window.__wk.bmShare = { id: m.id, at: performance.now(), ok: true };
      } catch (err) {
        toast(`摘录分享失败：${err?.message || err}`);
      }
    });
  });
  host.querySelectorAll('[data-jump-bm]').forEach((row) => {
    row.addEventListener('click', () => {
      if (bmSheetState.editingId) return;
      const m = getBookmarks(bookId).find((x) => x.id === row.dataset.jumpBm);
      if (!m) return;
      closeSheets();
      const range = Array.isArray(m.ranges) && m.ranges.length ? m.ranges[0] : null;
      let chapterIndex = range ? Math.max(0, Number(range.chapterId) - 1) : Number(m.chapterIndex || 0);
      const curLabel = String(engine.chapters?.[chapterIndex]?.label || '')
        .trim()
        .toLowerCase();
      const bmLabel = String(m.chapterLabel || '')
        .trim()
        .toLowerCase();
      if (m.chapterHref || (bmLabel && curLabel && curLabel !== bmLabel)) {
        chapterIndex = resolveChapterIndexByHref(m.chapterHref || '', chapterIndex, m.chapterLabel || '');
      }
      const paragraphIndex = range ? Number(range.startParagraph) : m.paragraphIndex;
      const textOffset = range ? Number(range.startOffset) : m.textOffset;
      engine.openChapter(chapterIndex, 0, {
        paragraphIndex: paragraphIndex || 0,
        textOffset: textOffset || 0,
        sourceFraction: 0,
      });
    });
  });
  window.__wk = window.__wk || {};
  window.__wk.bmSheet = { total: all.length, category: cat, shown: list.length, editing: bmSheetState.editingId };
}

/* ---------------- P2-05-4：查找全部命中 + 词级持久高亮 ---------------- */

const findWordState = { chapterIndex: -1, paragraphIndex: -1, offset: -1, length: 0, marks: [] };

function clearFindWordHighlight() {
  document.querySelectorAll('.r-find-word').forEach((el) => {
    const parent = el.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(el.textContent || ''), el);
    parent.normalize?.();
  });
  findWordState.marks = [];
  findWordState.offset = -1;
}

function collectFindHitsAll(engineRef, tab, q) {
  const out = [];
  if (!engineRef || !q) return out;
  const pushParagraph = (chapterIndex, chapterLabel, paragraphs, pIdx) => {
    const text = String(paragraphs[pIdx]?.text || '');
    if (!text) return;
    const lower = text.toLowerCase();
    let from = 0;
    while (out.length < 500) {
      const pos = lower.indexOf(q, from);
      if (pos < 0) break;
      out.push({
        chapterIndex,
        chapterLabel,
        paragraphIndex: pIdx,
        textOffset: pos,
        length: q.length,
        snippet: text.slice(Math.max(0, pos - 18), pos + q.length + 34),
        tab,
      });
      from = pos + Math.max(1, q.length);
    }
  };
  if (tab === 'chapter') {
    const data = engineRef.chapterCache.get(engineRef.chapterIndex);
    if (!data) return out;
    const label = engineRef.chapters[engineRef.chapterIndex]?.label || '';
    data.paragraphs.forEach((_, pIdx) => pushParagraph(engineRef.chapterIndex, label, data.paragraphs, pIdx));
    return out;
  }
  return out;
}

async function collectBookFindHits(engineRef, q) {
  const out = [];
  for (let i = 0; i < engineRef.chapters.length; i += 1) {
    const data = await engineRef._loadChapterData(i);
    const label = engineRef.chapters[i]?.label || '';
    const paragraphs = data.paragraphs;
    for (let pIdx = 0; pIdx < paragraphs.length && out.length < 500; pIdx += 1) {
      const text = String(paragraphs[pIdx]?.text || '');
      if (!text) continue;
      const lower = text.toLowerCase();
      let from = 0;
      while (out.length < 500) {
        const pos = lower.indexOf(q, from);
        if (pos < 0) break;
        out.push({
          chapterIndex: i,
          chapterLabel: label,
          paragraphIndex: pIdx,
          textOffset: pos,
          length: q.length,
          snippet: text.slice(Math.max(0, pos - 18), pos + q.length + 34),
          tab: 'book',
        });
        from = pos + Math.max(1, q.length);
      }
    }
    if (out.length >= 500) break;
  }
  return out;
}

/** 把命中位置的关键词本身包成 <mark class="r-find-word">（持久到下一次查找或关闭抽屉）。 */
function highlightFindWord(hit, keyword) {
  clearFindWordHighlight();
  const root = engine?._activeRoot?.() || engine?.flow;
  if (!root || !hit) return null;
  const block = root.querySelector(`[data-pidx="${hit.paragraphIndex}"]`);
  if (!block) return null;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el) return NodeFilter.FILTER_REJECT;
      if (el.closest('.r-find-word, rt, rp, .wkrm-overlay, script, style')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let acc = 0;
  const want = Math.max(1, Number(hit.length) || 1);
  const target = Math.max(0, Number(hit.textOffset) || 0);
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue || '';
    if (acc + text.length >= target + 1) {
      const local = Math.max(0, target - acc);
      const raw = text.slice(local, local + want);
      if (!raw) return null;
      const after = text.slice(local + want);
      const mark = document.createElement('mark');
      mark.className = 'r-find-word';
      mark.textContent = raw;
      const parent = node.parentNode;
      node.nodeValue = text.slice(0, local);
      parent.insertBefore(mark, node.nextSibling);
      if (after) parent.insertBefore(document.createTextNode(after), mark.nextSibling);
      findWordState.chapterIndex = hit.chapterIndex;
      findWordState.paragraphIndex = hit.paragraphIndex;
      findWordState.offset = target;
      findWordState.length = want;
      findWordState.marks.push(mark);
      block.classList.add('r-find-hit');
      block.style.setProperty('--r-find-len', String(want));
      const timer = setTimeout(() => {
        block.classList.remove('r-find-hit');
        block.style.removeProperty('--r-find-len');
      }, 2000);
      window.__wk = window.__wk || {};
      window.__wk.findWord = {
        keyword,
        chapterIndex: hit.chapterIndex,
        paragraphIndex: hit.paragraphIndex,
        textOffset: target,
        length: want,
        markText: raw,
        at: performance.now(),
        landingMs: 2000,
        timer: !!timer,
      };
      return { mark, block, timer };
    }
    acc += text.length;
    node = walker.nextNode();
  }
  return null;
}

const {
  openVolumeIllustrations,
  openIllustrationLayout,
  applyIllustrationPlacements,
  scanVolumeIllustrations,
  bookPlacements,
  saveBookPlacements,
  matchPlacementAnchor,
} = createIllustrationsModule({
  bookId,
  isServerBook,
  toast,
  closeSheets: (...args) => closeSheets(...args),
  openImageViewer,
  getEngine: () => engine,
  getSettings: () => settings,
  getLastReaderMetrics: () => lastReaderMetrics,
  bookTitleText: () => bookTitleText(),
  closeIllustrationGallery: () => closeIllustrationGallery(),
  readJsonSafe,
  writeJsonSafe,
  scheduleReaderPostRender: (...args) => scheduleReaderPostRender(...args),
});

const {
  runReaderPostRender,
  scheduleReaderPostRender,
  markDuplicateHeadings,
  applyKinsokuUnbounded,
  markOriginalBlockSpacing,
} = createPostRenderModule({
  getEngine: () => engine,
  getSettings: () => settings,
  applyFlowLanguageFilter: () => applyFlowLanguageFilter(),
  applyIllustrationPlacements: () => applyIllustrationPlacements(),
  repositionMarksOverlay: () => repositionMarksOverlay(),
  syncReaderHandoffChip: () => syncReaderHandoffChip(),
});

/** FIX-P2-07：768×1024 平板横屏/窄桌面无需手动开关即进入双页对开（720–879px 临时自动）。 */
function syncPadAutoSpread() {
  if (!engine || typeof window === 'undefined') return;
  const w = window.innerWidth;
  // 仅「平板级」宽度（720–799）自动双开；800–879 交给用户的「自动 720」显式开关，
  // 避免影响 D-2 的 879/880 阈值基线（879 必须仍是单栏）。
  const inRange = w >= 720 && w < 800 && settings.flow !== 'scrolled' && settings.writingMode !== 'vertical';
  // N05：用户明确关掉双页（wk.spread === '0'）时，这里不许再把 '1' 写回去，
  // 否则「设置里关了、阅读器还是双栏」。
  const userDisabled = (() => {
    try {
      return localStorage.getItem('wk.spread') === '0';
    } catch {
      return false;
    }
  })();
  if (inRange && !userDisabled && !padSpreadState.active) {
    const prev = { spread: localStorage.getItem('wk.spread'), auto: localStorage.getItem('wk.spreadAuto') };
    padSpreadState.prev = prev;
    // 仅在 720–879 区间临时生效：离开区间立刻还原原值，绝不影响 ≥880 的既有双页基线。
    try {
      localStorage.setItem('wk.spread', '1');
      localStorage.setItem('wk.spreadAuto', '1');
    } catch {}
    padSpreadState.active = true;
    engine.relayout?.();
    window.__wk = window.__wk || {};
    window.__wk.padSpread = { width: w, auto: true, mode: 'auto720-transient' };
  } else if (!inRange && padSpreadState.active) {
    const prev = padSpreadState.prev || { spread: null, auto: null };
    try {
      if (prev.spread == null) localStorage.removeItem('wk.spread');
      else localStorage.setItem('wk.spread', prev.spread);
      if (prev.auto == null) localStorage.removeItem('wk.spreadAuto');
      else localStorage.setItem('wk.spreadAuto', prev.auto);
    } catch {}
    padSpreadState.active = false;
    engine.relayout?.();
    window.__wk = window.__wk || {};
    window.__wk.padSpread = { width: w, auto: false, restored: true };
  }
}

/* ---------------- P2-B 装配 ---------------- */

installReaderTopBar();
installReaderFontImport();
window.addEventListener('pagehide', () => {
  if (!padSpreadState.active) return;
  const prev = padSpreadState.prev || { spread: null, auto: null };
  try {
    if (prev.spread == null) localStorage.removeItem('wk.spread');
    else localStorage.setItem('wk.spread', prev.spread);
    if (prev.auto == null) localStorage.removeItem('wk.spreadAuto');
    else localStorage.setItem('wk.spreadAuto', prev.auto);
  } catch {}
});
window.addEventListener('resize', () => {
  syncPadAutoSpread();
});
setTimeout(() => {
  syncPadAutoSpread();
  syncReaderHandoffChip();
}, 900);

// 查找抽屉：复用既有双 Tab，但命中收集改为「单段循环全部命中」+ 词级高亮。
$('#searchCloseBtn')?.addEventListener('click', () => {
  clearFindWordHighlight();
  closeSheets();
});

window.__wkP2B = {
  version: 'p2b-1',
  openVolumeIllustrations,
  openIllustrationLayout,
  scanVolumeIllustrations,
  matchPlacementAnchor,
  applyIllustrationPlacements,
  bookPlacements,
  saveBookPlacements,
  applyKinsokuUnbounded,
  markDuplicateHeadings,
  markOriginalBlockSpacing,
  syncPadAutoSpread,
  syncReaderHandoffChip,
  clearFindWordHighlight,
  highlightFindWord,
  collectBookFindHits,
  openReaderActionTurn,
  installReaderTopBar,
  installVerticalSpread,
  setVerticalSpread: (enabled) => updateSettings({ verticalSpread: enabled === true }),
  verticalSpreadActive: () => verticalSpreadWanted(),
  vSpreadState: () => ({ ...vSpreadState, observer: !!vSpreadState.observer, wrap: !!vSpreadState.wrap }),
};

window.addEventListener('resize', () => {
  if (!engine) return;
  const anchor = engine.captureAnchor();
  engine.relayout();
  if (anchor) engine.restoreAnchor(anchor);
  repositionMarksOverlay();
});

// 阅读时长统计心跳（按真实经过时间记入，切页/隐藏时由 flushSession 结算尾段）
setInterval(() => {
  if (document.visibilityState !== 'visible' || !engine) return;
  const now = performance.now();
  const sec = Math.round((now - lastReadTickAt) / 1000);
  lastReadTickAt = now;
  if (sec > 0) recordReadingSeconds(bookId, Math.min(sec, 15));
}, 10000);

applyThemeAndTypography();
// P0-08/P0-13：专注阅读与阅读亮度在重开时恢复到持久化状态。
document.body.classList.toggle('r-focus', settings.focusMode === true);
applyReadingBrightness();
window.wkApplyVisualPrefs?.();
function showBootErrorCard(reason) {
  const skel = document.getElementById('bootSkeleton');
  const viewer = document.getElementById('viewer');
  try {
    skel?.remove();
    viewer?.removeAttribute('aria-busy');
  } catch {}
  if (document.getElementById('bootErrorCard')) return;
  const card = document.createElement('div');
  card.id = 'bootErrorCard';
  card.className = 'r-boot-error';
  card.setAttribute('role', 'alert');
  const msg = String(reason || '未知错误');
  card.innerHTML = `
    <div class="r-boot-error__card">
      <h2 class="r-boot-error__title">这本书暂时打不开</h2>
      <p class="r-boot-error__reason"></p>
      <div class="r-boot-error__actions">
        <button type="button" class="r-boot-error__btn r-boot-error__btn--primary" data-boot-act="retry">重试</button>
        <button type="button" class="r-boot-error__btn" data-boot-act="back">返回书架</button>
      </div>
    </div>`;
  const reasonEl = card.querySelector('.r-boot-error__reason');
  if (reasonEl) reasonEl.textContent = msg;
  card.querySelector('[data-boot-act="retry"]')?.addEventListener('click', () => location.reload());
  card.querySelector('[data-boot-act="back"]')?.addEventListener('click', () => {
    location.href = '/';
  });
  (viewer || document.body).appendChild(card);
}

bootBook()
  .then(() => {
    window.__wkDismissBootSkeleton?.();
  })
  .catch((err) => {
    window.__wk.err = String(err?.stack || err);
    console.error('[reader]', err);
    showBootErrorCard(err?.message || String(err));
  });

if (typeof window !== 'undefined' && window.matchMedia) {
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const onOsTheme = () => {
    const mode = getAppPrefs().appearance?.themeMode || 'system';
    if (mode === 'system') {
      if (mql.matches) document.documentElement.setAttribute('data-theme', 'dark');
      else document.documentElement.removeAttribute('data-theme');
      applyThemeAndTypography();
    }
  };
  if (mql.addEventListener) mql.addEventListener('change', onOsTheme);
  else if (mql.addListener) mql.addListener(onOsTheme);
}
window.addEventListener('wk:theme-change', () => applyThemeAndTypography());

/* N12：拖动行高/字号滑块后，body.r-adjusting 有时没被移除，
   面板卡在半透明态并与底部工具栏叠压。原兜底在「滑块仍保持焦点」时会直接跳过——
   而这恰恰是最常见的卡死情形（松手后 range 仍是 activeElement），等于没兜住。
   现在按「指针是否仍按下」判定：指针一抬起就清，另在 change / blur / 页面隐藏时补清。 */
(() => {
  let pressed = false;
  const clearAdjusting = () => {
    if (pressed) return;
    if (!document.body.classList.contains('r-adjusting')) return;
    document.body.classList.remove('r-adjusting');
    document.querySelectorAll('.set-row.is-adjusting').forEach((row) => row.classList.remove('is-adjusting'));
  };
  const releasePointer = () => {
    pressed = false;
    clearAdjusting();
  };
  document.addEventListener(
    'pointerdown',
    () => {
      pressed = true;
    },
    true
  );
  ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'mouseup'].forEach((type) =>
    document.addEventListener(type, releasePointer, true)
  );
  document.addEventListener(
    'change',
    (e) => {
      if (e.target?.matches?.('input[type="range"]')) releasePointer();
    },
    true
  );
  window.addEventListener('blur', releasePointer);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releasePointer();
  });
})();
/* ---------------- 首屏骨架退场（#5） ----------------
   进阅读器后要几秒才拿到书数据，read.html 里先摆了骨架占位。
   正文节点一出现就移除；20 秒兜底移除，避免出错时永远停在占位上。 */
(() => {
  const skel = document.getElementById('bootSkeleton');
  if (!skel) return;
  const viewer = document.getElementById('viewer');
  let done = false;
  const dismiss = () => {
    if (done) return;
    done = true;
    try {
      skel.remove();
      viewer?.removeAttribute('aria-busy');
    } catch {}
  };
  window.__wkDismissBootSkeleton = dismiss;
  const hasContent = () => {
    const flow = document.querySelector('.r-flow');
    if (!flow) return false;
    // 兼容轻小说纯插图章、封面/扉页等短字数章节：有图片/SVG 或任意已渲染正文块即视为就绪。
    if (flow.querySelector('img, svg, figure')) return true;
    const text = (flow.textContent || '').trim();
    return text.length > 0 && !!flow.querySelector('[data-pidx], .r-block, p, h1, h2, h3');
  };
  if (hasContent()) return dismiss();
  const obs = new MutationObserver(() => {
    if (!hasContent()) return;
    obs.disconnect();
    dismiss();
  });
  try {
    obs.observe(viewer || document.body, { childList: true, subtree: true });
  } catch {}
  const slowTimer = setTimeout(() => {
    if (done || !skel.isConnected) return;
    if (!skel.querySelector('.r-boot-skeleton__hint')) {
      const hint = document.createElement('p');
      hint.className = 'r-boot-skeleton__hint';
      hint.textContent = '正在解析这本书，体积大或分册多的 EPUB 会更久…';
      skel.appendChild(hint);
    }
  }, 6000);
  setTimeout(() => {
    clearTimeout(slowTimer);
    if (done) return;
    obs.disconnect();
    done = true;
    showBootErrorCard('加载超时，未能获取书籍正文内容。');
  }, 30000);
})();
