/**
 * 统计页图表入场（F 路 · 第 6 组 / P2-08 收口）
 *
 * 对齐作者源码（lib/reading_statistics_charts.dart + reading_statistics_page.dart）：
 *  - 每个分区共用一个 650ms 时钟（_StatisticsSection，duration 650ms）。
 *  - 已揭示分区在会话内只播一次；再次滚回 / 切回该分区直接呈现终态
 *    （_revealedSections + AnimationController.value = 1）。
 *  - 日历：7 列自然周行，revealStart = .04 + weekRow/(rows-1) * .38，
 *    单格跨度 .52，easeOutCubic，位移 4px + 透明度渐显（不再 scale(.86)）。
 *  - 日历选中框 220ms 飞行（_ReadingActivityCalendarState._change 220ms）。
 *  - 活跃占比环：400ms 扫角（ReadingActivityRing TweenAnimationBuilder 400ms）。
 *  - 节律图：按横向进度逐段揭开，等价为柱状从 0 高度生长。
 *  - 触摸指纹：由内向外渐显。
 *  - _ChangingValue：旧值上移淡出、新值自下微移进入。
 *
 * 动效关闭 / 低性能（wk-reduce-motion、prefers-reduced-motion）时直接呈现终态。
 */

export const STATS_MOTION = Object.freeze({
  DURATION_MS: 650, // 与 _StatisticsSection 的 650ms 共享时钟一致
  STAGGER_MS: 40, // 与 KPI 的 40ms 错峰同档
  STAGGER_WINDOW_FRACTION: 0.38, // 源码 revealStart .04..0.42
  CALENDAR_SPAN: 0.52, // 源码单格 reveal 跨度
  CALENDAR_OFFSET_PX: 4, // 源码 shift(0, 4 * (1 - reveal))
  CALENDAR_REVEAL_START: 0.04, // 源码 revealStart 起点
  CALENDAR_REVEAL_WINDOW: 0.38, // 源码 revealStart 跨度
  SELECTION_DURATION_MS: 220, // 日历选中框飞行
  RING_SWEEP_MS: 400, // 活跃占比环扫角
});

const STYLE_ID = 'wk-stats-motion-style';
const SESSION_SEEN = new Set(); // 会话内已揭示分区（刷新页面即重置，不写 localStorage）
const REVEAL_CACHE = { last: null, at: 0, runs: [], selections: [], ring: null };

function prefersReduced() {
  if (typeof document === 'undefined') return true;
  if (document.documentElement.classList.contains('wk-reduce-motion')) return true;
  return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}

function installStyles() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
/* 入场起点：低透明度 + 4px 位移（源码热力图 4px 下落；P2-08 移除 scale(.86)） */
.wk-stats-pre {
  opacity: 0;
  transform: translate3d(0, 4px, 0);
  transition: none !important;
}
.wk-stats-in {
  opacity: 1;
  transform: none;
  transition:
    opacity ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1),
    transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1);
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* 节律柱：从 0 高度生长（transform 版，避免逐帧 layout） */
.rhythm-col i.wk-stats-pre {
  opacity: .85;
  transform: scaleY(0);
  transform-origin: bottom center;
  transition: none !important;
}
.rhythm-col i.wk-stats-in {
  opacity: .85;
  transform: scaleY(1);
  transform-origin: bottom center;
  transition: transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1);
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* 触摸指纹：由低透明度/缩放渐显 */
.touch-dot.wk-stats-pre {
  opacity: 0;
  transform: scale(.55);
}
.touch-dot.wk-stats-in {
  opacity: 1;
  transform: none;
  transition:
    opacity ${STATS_MOTION.DURATION_MS}ms ease-out,
    transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1);
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* 相伴书单行（进度条本身仍由 runCountUp 生长） */
.companion-row.wk-stats-pre { opacity: 0; transform: translate3d(0, 4px, 0); }
.companion-row.wk-stats-in {
  opacity: 1;
  transform: none;
  transition: opacity ${STATS_MOTION.DURATION_MS}ms ease-out, transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1);
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* 相伴书单进度条：从 0 宽度生长（runCountUp 在无 KPI 的「书目」页会提前返回） */
.companion-bar i.wk-stats-pre {
  transform: scaleX(0);
  transform-origin: left center;
  transition: none !important;
}
.companion-bar i.wk-stats-in {
  transform: scaleX(1);
  transform-origin: left center;
  transition: transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1);
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* 空态提示与其它图表同步淡入 */
.wk-stats-empty.wk-stats-pre { opacity: 0; transform: none; }
.wk-stats-empty.wk-stats-in {
  opacity: 1;
  transition: opacity ${STATS_MOTION.DURATION_MS}ms ease-out;
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* ---- P5：保形曲线 / 玫瑰图 / 甘特图 / Treemap / 柱图 通用入场 ---- */
[data-st5].wk-stats-pre { opacity: 0; transform: translate3d(0, 4px, 0) scale(.94); }
[data-st5].wk-stats-in {
  opacity: 1;
  transform: none;
  transition: opacity ${STATS_MOTION.DURATION_MS}ms ease-out, transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1);
  transition-delay: var(--wk-stats-delay, 0ms);
}
[data-st5="bar"].wk-stats-pre { opacity: .9; transform: scaleY(0); transform-origin: bottom center; }
[data-st5="bar"].wk-stats-in { opacity: .9; transform: scaleY(1); transform-origin: bottom center; transition: transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1); transition-delay: var(--wk-stats-delay, 0ms); }
/* 横向分布条直接按真实归一化宽度渲染，避免错峰 scaleX(0) 动画让同数值条形显得一长两短 */
[data-st5="hbar"].wk-stats-pre,
[data-st5="hbar"].wk-stats-in { opacity: 1; transform: none; transition: none; }
[data-st5="rect"].wk-stats-pre { opacity: 0; transform: scale(.9); transform-origin: center; }
[data-st5="rect"].wk-stats-in { opacity: 1; transform: scale(1); transform-origin: center; transition: opacity ${STATS_MOTION.DURATION_MS}ms ease-out, transform ${STATS_MOTION.DURATION_MS}ms cubic-bezier(.18, .72, .18, 1); transition-delay: var(--wk-stats-delay, 0ms); }
[data-st5="path"].wk-stats-pre { opacity: .2; stroke-dasharray: 1; stroke-dashoffset: 1; }
[data-st5="path"].wk-stats-in {
  opacity: 1;
  stroke-dasharray: 1;
  stroke-dashoffset: 0;
  transition: stroke-dashoffset 900ms cubic-bezier(.3, .7, .2, 1), opacity 260ms ease-out;
  transition-delay: var(--wk-stats-delay, 0ms);
}
[data-st5="dot"].wk-stats-pre { opacity: 0; transform: scale(.3); transform-origin: center; }
[data-st5="dot"].wk-stats-in { opacity: 1; transform: scale(1); transform-origin: center; transition: opacity 420ms ease-out, transform 420ms cubic-bezier(.18, .72, .18, 1); transition-delay: var(--wk-stats-delay, 0ms); }
/* 日历格：7 列自然周行；只做 4px 位移与透明度（无 scale） */
.st5-cal__cell.wk-stats-pre { opacity: 0; transform: translate3d(0, 4px, 0); }
.st5-cal__cell.wk-stats-in {
  opacity: 1;
  transform: none;
  transition: opacity ${STATS_MOTION.DURATION_MS}ms ease-out, transform ${STATS_MOTION.DURATION_MS}ms ease-out;
  transition-delay: var(--wk-stats-delay, 0ms);
}
/* 日历选中格与 220ms 飞行选中框 */
.st5-cal__grid { position: relative; }
.st5-cal__cell.is-picked {
  outline: 2px solid var(--wk-on-surface, #181818);
  outline-offset: 1px;
  z-index: 1;
}
.wk-cal-sel {
  position: absolute;
  left: 0;
  top: 0;
  box-sizing: border-box;
  border: 1.5px solid var(--wk-on-surface, #181818);
  border-radius: 3px;
  pointer-events: none;
  z-index: 3;
  opacity: 1;
  will-change: transform, width, height, opacity;
}
/* _ChangingValue：旧值上移淡出、新值自下微移进入（对齐 Flutter AnimatedSwitcher 微移交换） */
.wk-cv { position: relative; display: inline-flex; align-items: baseline; overflow: hidden; vertical-align: bottom; }
.wk-cv__old,
.wk-cv__new { display: inline-block; will-change: transform, opacity; }
.wk-cv__old { position: absolute; left: 0; top: 0; opacity: 0; transform: translate3d(0, -.62em, 0); transition: opacity 180ms ease-out, transform 180ms cubic-bezier(.4, 0, 1, 1); }
.wk-cv__new { opacity: 0; transform: translate3d(0, .62em, 0); transition: opacity 220ms ease-out, transform 220ms cubic-bezier(.18, .72, .18, 1); }
.wk-cv.is-swapping .wk-cv__old { opacity: .55; }
.wk-cv.is-swapping .wk-cv__new { opacity: 1; transform: none; }
@media (prefers-reduced-motion: reduce) {
  .wk-stats-pre, .wk-stats-in { opacity: 1 !important; transform: none !important; transition: none !important; }
  [data-st5="path"].wk-stats-pre, [data-st5="path"].wk-stats-in { stroke-dashoffset: 0 !important; stroke-dasharray: none !important; }
  .wk-cv__old { display: none; }
  .wk-cv__new { opacity: 1 !important; transform: none !important; }
}
`;
  document.head.appendChild(style);
}

/**
 * 错峰延迟：小分组按 40ms 步进；大分组压缩进 0.38*650ms 窗口。
 */
export function statsStaggerDelay(index, count) {
  if (!(count > 1)) return 0;
  const full = (count - 1) * STATS_MOTION.STAGGER_MS;
  const window = STATS_MOTION.DURATION_MS * STATS_MOTION.STAGGER_WINDOW_FRACTION;
  const span = Math.min(full, window);
  return (index / (count - 1)) * span;
}

/** 日历单格延迟：.04 + weekRow/(rows-1)*.38，换算成 650ms 时钟内的毫秒。 */
export function calendarRevealDelay(weekRow, rows) {
  const denominator = Math.max(1, rows - 1);
  const start = STATS_MOTION.CALENDAR_REVEAL_START + (weekRow / denominator) * STATS_MOTION.CALENDAR_REVEAL_WINDOW;
  return start * STATS_MOTION.DURATION_MS;
}

/* ------------------------- 分区与会话记忆 ------------------------- */

function sectionNodes(root) {
  const content = root.querySelector?.('.stats-content') || root;
  return [...(content?.children || [])].filter((node) => node?.nodeType === 1);
}

function sectionHint(el, index) {
  return el.getAttribute?.('data-stats-overview') !== null && el.getAttribute?.('data-stats-overview') !== undefined
    ? 'overview'
    : el.getAttribute?.('data-stats-marks') !== null && el.getAttribute?.('data-stats-marks') !== undefined
      ? 'marks'
      : el.getAttribute?.('data-stats-rhythm') !== null && el.getAttribute?.('data-stats-rhythm') !== undefined
        ? 'rhythm'
        : el.getAttribute?.('data-stats-books') !== null && el.getAttribute?.('data-stats-books') !== undefined
          ? 'books'
          : el.getAttribute?.('data-stats-touch') !== null && el.getAttribute?.('data-stats-touch') !== undefined
            ? 'touch'
            : `s${index}`;
}

function markSections(root, tab) {
  const sections = sectionNodes(root);
  const records = [];
  sections.forEach((el, index) => {
    const key = `${tab || 'tab'}:${index}:${sectionHint(el, index)}`;
    el.setAttribute('data-wk-stats-section', key);
    records.push({ key, el, index });
  });
  return records;
}

function elementSectionKey(el) {
  const section = el.closest?.('[data-wk-stats-section]');
  return section?.getAttribute('data-wk-stats-section') || '';
}

function filterUnseen(records, items) {
  const seen = new Set(records.filter((record) => SESSION_SEEN.has(record.key)).map((record) => record.key));
  return items.filter((item) => {
    const key = elementSectionKey(item.el);
    if (!key) return true;
    return !seen.has(key);
  });
}

/* ------------------------------- 入场 ------------------------------- */

function recordFrames(items, maxDelay) {
  const startedAt = performance.now();
  const first = items[0]?.el || null;
  const frames = [];
  const stopAt = startedAt + maxDelay + STATS_MOTION.DURATION_MS + 80;
  const tick = (now) => {
    if (first && first.isConnected) {
      const style = getComputedStyle(first);
      frames.push({
        t: Math.round(now - startedAt),
        opacity: Number(style.opacity),
        transform: style.transform === 'none' ? 'none' : style.transform,
      });
    } else {
      frames.push({ t: Math.round(now - startedAt), opacity: null, transform: null });
    }
    if (now < stopAt && frames.length < 90) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return frames;
}

function playGroup(items, meta = {}) {
  if (!items.length) return 0;
  items.forEach(({ el, delay }) => {
    el.classList.remove('wk-stats-in');
    el.classList.add('wk-stats-pre');
    el.style.setProperty('--wk-stats-delay', `${delay.toFixed(1)}ms`);
  });
  const maxDelay = items.reduce((m, it) => Math.max(m, it.delay), 0);
  const frames = recordFrames(items, maxDelay);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      items.forEach(({ el }) => {
        el.classList.remove('wk-stats-pre');
        el.classList.add('wk-stats-in');
      });
      setTimeout(
        () => {
          items.forEach(({ el }) => {
            el.classList.remove('wk-stats-in');
            el.style.removeProperty('--wk-stats-delay');
          });
        },
        maxDelay + STATS_MOTION.DURATION_MS + 96
      );
    });
  });
  if (meta.onFrames) meta.onFrames(frames);
  return items.length;
}

/* ---------------------------- 分组采集 ---------------------------- */

function rhythmItems(root) {
  const items = [];
  const bars = [...root.querySelectorAll('.rhythm-col i')];
  const n = bars.length;
  bars.forEach((el, i) => items.push({ el, delay: statsStaggerDelay(i, n) }));
  return items;
}

function calendarItems(root) {
  // P2-08：新版日历为 7 列自然周（buildCalendar 已按周一补齐空位）。
  let cells = [...root.querySelectorAll('.st5-cal__grid .st5-cal__cell')];
  let columns = 7;
  if (!cells.length) {
    cells = [...root.querySelectorAll('.hm-cell')];
    columns = 12; // 旧版 12 列热力图，仅作为兼容回退
  }
  if (!cells.length) return [];
  const rows = Math.ceil(cells.length / columns);
  return cells.map((el, i) => {
    const row = Math.floor(i / columns);
    return { el, delay: calendarRevealDelay(row, rows) };
  });
}

function touchItems(root) {
  const items = [];
  const dots = [...root.querySelectorAll('.touch-dot')];
  if (dots.length) {
    const pos = dots.map((el) => {
      const x = parseFloat(el.style.left || '50') / 100;
      const y = parseFloat(el.style.top || '50') / 100;
      return Math.hypot(x - 0.5, y - 0.5);
    });
    const maxDist = Math.max(1e-3, ...pos);
    dots.forEach((el, i) => items.push({ el, delay: (pos[i] / maxDist) * STATS_MOTION.DURATION_MS * 0.38 }));
  }
  const heat = [...root.querySelectorAll('[data-touch-grid] [data-touch-cell]')];
  heat.forEach((el, i) => items.push({ el, delay: statsStaggerDelay(i, heat.length) }));
  return items;
}

function booksItems(root) {
  const rows = [...root.querySelectorAll('.companion-row')];
  const items = [];
  rows.forEach((el, i) => {
    const delay = statsStaggerDelay(i, rows.length);
    items.push({ el, delay });
    const bar = el.querySelector('.companion-bar i');
    if (bar) items.push({ el: bar, delay });
  });
  return items;
}

function emptyItems(root) {
  return [...root.querySelectorAll('.wk-stats-empty')]
    .filter((el) => !el.closest('[data-st5]'))
    .map((el) => ({ el, delay: 0 }));
}

/** P5 图表通用组：曲线 / 玫瑰 / 甘特 / Treemap / 柱图 / 点阵按 DOM 顺序 40ms 错峰。 */
function genericItems(root) {
  const nodes = [...root.querySelectorAll('[data-st5]')].filter((el) => !el.closest('.st5-cal__grid'));
  if (!nodes.length) return [];
  const byKind = new Map();
  nodes.forEach((el) => {
    const kind = el.getAttribute('data-st5') || 'row';
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push(el);
  });
  const items = [];
  byKind.forEach((list) => {
    list.forEach((el, i) => items.push({ el, delay: statsStaggerDelay(i, list.length) }));
  });
  return items;
}

/* ------------------- 日历选中框 220ms 飞行 ------------------- */

function ensureSelectionBox(grid) {
  let box = grid.querySelector(':scope > .wk-cal-sel');
  if (box) return box;
  box = document.createElement('span');
  box.className = 'wk-cal-sel';
  box.setAttribute('aria-hidden', 'true');
  grid.appendChild(box);
  return box;
}

function cellRectIn(grid, cell) {
  const gridRect = grid.getBoundingClientRect();
  const rect = cell.getBoundingClientRect();
  return {
    x: rect.left - gridRect.left,
    y: rect.top - gridRect.top,
    w: rect.width,
    h: rect.height,
  };
}

function animateCalendarSelection(root) {
  if (root.__wkCalSelectionBound) return;
  root.__wkCalSelectionBound = true;
  root.addEventListener('click', (event) => {
    const cell = event.target?.closest?.('[data-cal-day]');
    if (!cell || !root.contains(cell)) return;
    const grid = cell.closest('.st5-cal__grid');
    if (!grid) return;
    const box = ensureSelectionBox(grid);
    const target = cellRectIn(grid, cell);
    const previous = box.__wkRect || null;
    const from = previous || { x: target.x, y: target.y, w: target.w, h: target.h };
    const apply = (rect, opacity = 1) => {
      box.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
      box.style.width = `${rect.w}px`;
      box.style.height = `${rect.h}px`;
      box.style.opacity = String(opacity);
    };
    const reduce = prefersReduced();
    if (reduce || typeof box.animate !== 'function') {
      apply(target, 1);
      box.__wkRect = target;
      return;
    }
    apply(from, previous ? 1 : 0);
    const animation = box.animate(
      [
        {
          transform: `translate(${from.x}px, ${from.y}px)`,
          width: `${from.w}px`,
          height: `${from.h}px`,
          opacity: previous ? 1 : 0,
        },
        {
          transform: `translate(${target.x}px, ${target.y}px)`,
          width: `${target.w}px`,
          height: `${target.h}px`,
          opacity: 1,
        },
      ],
      {
        duration: STATS_MOTION.SELECTION_DURATION_MS,
        easing: 'cubic-bezier(.22,.72,.2,1)',
        fill: 'both',
      }
    );
    animation.finished
      .then(() => {
        apply(target, 1);
        animation.cancel?.();
      })
      .catch(() => {});
    box.__wkRect = target;
    const record = {
      at: performance.now(),
      durationMs: STATS_MOTION.SELECTION_DURATION_MS,
      from: previous || null,
      to: target,
      frameCount: 0,
    };
    const startedAt = performance.now();
    const sample = (now) => {
      const rect = box.getBoundingClientRect();
      const gridRect = grid.getBoundingClientRect();
      record.frameCount += 1;
      record.lastFrame = { t: Math.round(now - startedAt), x: Math.round(rect.left - gridRect.left) };
      if (now - startedAt < STATS_MOTION.SELECTION_DURATION_MS + 40) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    REVEAL_CACHE.selections.push(record);
    if (REVEAL_CACHE.selections.length > 20) REVEAL_CACHE.selections.shift();
  });
}

/* ------------------- 活跃占比环 400ms 扫角 ------------------- */

function runRingSweep(root, result) {
  const ring = root.querySelector('.stats-ring__value');
  if (!ring || prefersReduced()) return null;
  const raw = ring.getAttribute('style') || '';
  const match = raw.match(/stroke-dasharray\s*:\s*([\d.]+)(?:\s+([\d.]+))?/i);
  if (!match) return null;
  const dash = Number(match[1]);
  const circumference = Number(match[2]) || Number(ring.getAttribute('r')) * 2 * Math.PI;
  if (!Number.isFinite(dash) || dash <= 0) return null;
  const record = {
    at: performance.now(),
    durationMs: STATS_MOTION.RING_SWEEP_MS,
    dash,
    circumference,
    animationCount: 0,
    frameCount: 0,
  };
  if (typeof ring.animate === 'function') {
    const animation = ring.animate(
      [{ strokeDasharray: `0 ${circumference}` }, { strokeDasharray: `${dash} ${circumference}` }],
      { duration: STATS_MOTION.RING_SWEEP_MS, easing: 'cubic-bezier(.2,.7,.2,1)' }
    );
    record.animationCount = 1;
    animation.finished.catch(() => {});
  }
  const startedAt = performance.now();
  const sample = (now) => {
    record.frameCount += 1;
    if (ring.isConnected && !ring.getAnimations().some((animation) => animation.playState === 'running')) {
      record.endedAt = Math.round(now - startedAt);
      return;
    }
    if (now - startedAt < STATS_MOTION.RING_SWEEP_MS + 60) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  REVEAL_CACHE.ring = record;
  result.ring = record;
  return record;
}

/* ---------------- _ChangingValue：数值微移交换 ---------------- */

const changingCache = new Map();

/**
 * 数字切换动画：同一 data-cv-key 的上一次文本与本次不同时，
 * 旧值向上淡出、新值自下进入（对齐原版 _ChangingValue）。
 */
export function applyChangingValues(root) {
  if (!root || typeof document === 'undefined') return 0;
  const nodes = [...root.querySelectorAll('[data-cv-key]')];
  let swapped = 0;
  const reduce = prefersReduced();
  nodes.forEach((el) => {
    const key = el.getAttribute('data-cv-key');
    if (!key) return;
    const nextText = (el.textContent || '').trim();
    const prev = changingCache.get(key);
    if (prev === undefined) {
      changingCache.set(key, nextText);
      return;
    }
    if (prev === nextText) return;
    changingCache.set(key, nextText);
    if (reduce) return;
    swapped += 1;
    const old = document.createElement('span');
    old.className = 'wk-cv__old';
    old.textContent = prev;
    const fresh = document.createElement('span');
    fresh.className = 'wk-cv__new';
    fresh.textContent = nextText;
    el.classList.add('wk-cv');
    el.setAttribute('aria-label', nextText);
    el.textContent = '';
    el.append(old, fresh);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => el.classList.add('is-swapping'));
    });
    setTimeout(() => {
      el.classList.remove('wk-cv', 'is-swapping');
      el.textContent = nextText;
      el.removeAttribute('aria-label');
    }, 460);
  });
  return swapped;
}

/** 测试与验收可读的交换缓存快照。 */
export function changingValuesSnapshot() {
  return Object.fromEntries(changingCache.entries());
}

/**
 * 给当前统计页标签页里的图表挂入场动画；同一个会话里已揭示的分区直接终态。
 * 可重复调用（切标签页 / 切区间）。
 * @returns {{tab:string, animated:number, durationMs:number, staggerMs:number,
 *            animatedSections:string[], skippedSections:string[], frames:Array,
 *            selectionFlights:number, ring:object|null}}
 */
export function runStatsEntrance(root, { tab, replay = false } = {}) {
  const tabId = tab || '';
  const result = {
    tab: tabId,
    animated: 0,
    durationMs: STATS_MOTION.DURATION_MS,
    staggerMs: STATS_MOTION.STAGGER_MS,
    animatedSections: [],
    skippedSections: [],
    frames: [],
    selectionFlights: 0,
    ring: null,
    isReplay: false,
    at: 0,
  };
  if (!root) return result;
  installStyles();
  animateCalendarSelection(root);

  const records = markSections(root, tabId);
  if (replay) records.forEach((record) => SESSION_SEEN.delete(record.key));
  const unseen = records.filter((record) => !SESSION_SEEN.has(record.key));
  result.animatedSections = unseen.map((record) => record.key);
  result.skippedSections = records.filter((record) => SESSION_SEEN.has(record.key)).map((record) => record.key);
  result.isReplay = records.length > 0 && unseen.length === 0;
  records.forEach((record) => {
    record.el.setAttribute('data-wk-stats-seen', SESSION_SEEN.has(record.key) ? '1' : '0');
  });

  const reduce = prefersReduced();
  if (!reduce && unseen.length) {
    let items = [];
    if (tabId === 'rhythm') items = [...rhythmItems(root), ...calendarItems(root)];
    else if (tabId === 'touch') items = touchItems(root);
    else if (tabId === 'books') items = booksItems(root);
    items = items.concat(emptyItems(root), genericItems(root));
    items = filterUnseen(records, items);
    result.animated = playGroup(items, {
      onFrames: (frames) => {
        result.frames = frames;
      },
    });
  }
  // _ChangingValue 与分区会话记忆无关：区间变化后数值仍需交换（P5 契约）。
  applyChangingValues(root);
  runRingSweep(root, result);

  unseen.forEach((record) => SESSION_SEEN.add(record.key));
  result.selectionFlights = REVEAL_CACHE.selections.length;
  result.at = performance.now();
  REVEAL_CACHE.last = result;
  REVEAL_CACHE.at = result.at;
  REVEAL_CACHE.runs.push(result);
  if (REVEAL_CACHE.runs.length > 30) REVEAL_CACHE.runs.shift();
  return result;
}

export function installStatsMotionDebug() {
  if (typeof window === 'undefined') return;
  window.__wkStatsMotion = {
    constants: STATS_MOTION,
    staggerDelay: statsStaggerDelay,
    calendarDelay: calendarRevealDelay,
    last: () => REVEAL_CACHE.last,
    at: () => REVEAL_CACHE.at,
    changingValues: changingValuesSnapshot,
    revealed: () => [...SESSION_SEEN],
    runs: () => REVEAL_CACHE.runs.slice(),
    frames: () => (REVEAL_CACHE.last?.frames || []).slice(),
    selections: () => REVEAL_CACHE.selections.slice(),
    ring: () => REVEAL_CACHE.ring,
    resetReveal: () => {
      SESSION_SEEN.clear();
      return true;
    },
  };
}

installStatsMotionDebug();
