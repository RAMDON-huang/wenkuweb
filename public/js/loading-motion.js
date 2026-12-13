/**
 * 书架加载动效 + 发现页下拉刷新（F 路 · 第 5 组）
 *
 * 对照作者源码：
 *  - lib/archive_shelf_loading.dart：等待中的书堆与到达的真书共用同一个帧时钟，
 *    波浪周期 1700ms、相邻书相位差 0.075、振幅 -9·sin²，按剩余油墨量 remaining 衰减。
 *  - lib/archive_wave.dart：_entrance 控制器 520ms；inkStart = clamp((i-focus+8)/24, 0, .65)，
 *    span .35，Curves.easeOutCubic。
 *  - lib/pages.dart FeedRefresh：RefreshIndicator.noSpinner，只出一条细进度线，
 *    已有书不回退成加载占位（所以下拉刷新不重播骨架波，只重拉数据）。
 *
 * 本文件只做数学与调度（rAF / 指针阻尼 / 回弹），DOM 结构仍由 shelf.js 持有。
 */

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

/** 源码常量（不要改数值，验收按这些数字核对） */
export const SHELF_MOTION = Object.freeze({
  WAVE_PERIOD_MS: 1700, // archiveLoadingLift: frame / 1700000
  WAVE_PHASE_STEP: 0.075, // - lane * .075
  WAVE_AMPLITUDE: -9, // -9 * crest * crest * remaining
  INK_DURATION_MS: 520, // ArchiveFileCarousel._entrance.duration
  INK_SPAN: 0.35, // inkStart .. inkStart + .35
  INK_START_MIN: 0,
  INK_START_MAX: 0.65,
  INK_START_OFFSET: 8, // (index - focus + 8)
  INK_START_COUNT: 24, // / 24
});

const STYLE_ID = 'wk-loading-motion-style';

/** 新样式只从本文件注入，避免改 app.css / tokens.css（E 路范围）。 */
export function installLoadingStyles() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.bk[data-skeleton] { cursor: default; }
.bk[data-skeleton] .bk-art-fallback { opacity: 0; }
/* 3.4-1：.bk-ink-mask--face 补齐第 3 条 45% × 4px 副标题骨片（骨架期封面底板 3 骨片） */
.bk-ink-mask--face {
  background-image:
    linear-gradient(color-mix(in srgb, var(--wk-on-surface) 8%, transparent), color-mix(in srgb, var(--wk-on-surface) 8%, transparent)),
    linear-gradient(color-mix(in srgb, var(--wk-on-surface) 8%, transparent), color-mix(in srgb, var(--wk-on-surface) 8%, transparent)),
    linear-gradient(color-mix(in srgb, var(--wk-on-surface) 8%, transparent), color-mix(in srgb, var(--wk-on-surface) 8%, transparent));
  background-position: 10px 10px, 10px calc(100% - 26px), 10px calc(100% - 14px);
  background-size: calc(100% - 20px) calc(100% - 54px), 68% 5px, 45% 4px;
}
/* 0.7.3：移除平面 2D .wk-loading-handoff 遮罩，统一使用 3D 书架原生波浪跳动 + .bk-ink-mask 错峰显形 */
/* FIX-P1-05 LoadingSkeleton.actions：首屏骨架期标题/操作区骨架 + 真实可操作按钮 */
#wkTitleSkeleton {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  z-index: 40;
  pointer-events: none;
  padding-bottom: 6px;
}
#wkTitleSkeleton .wk-loading-skeleton__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
}
#wkTitleSkeleton .wk-loading-skeleton__bone {
  display: block;
  background: color-mix(in srgb, var(--wk-on-surface) 10%, transparent);
  border-radius: 5px;
  animation: wk-skel-breathe 1700ms ease-in-out infinite;
}
#wkTitleSkeleton .wk-loading-skeleton__bone--title { width: 104px; height: 26px; }
#wkTitleSkeleton .wk-loading-skeleton__bone--action { width: 34px; height: 34px; border-radius: 50%; }
#wkTitleSkeleton .wk-loading-skeleton__ops {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  pointer-events: auto;
}
#wkTitleSkeleton .wk-loading-skeleton__status {
  flex: 1 1 auto;
  min-width: 0;
  font: 500 10.5px/1.4 var(--wk-mono, monospace);
  letter-spacing: 0.4px;
  color: var(--wk-on-surface-variant);
}
#wkTitleSkeleton [data-wk-skeleton-action] {
  flex: 0 0 auto;
  height: 26px;
  padding: 0 11px;
  border-radius: 13px;
  border: 0.7px solid var(--wk-outline-variant);
  background: var(--wk-milk);
  color: var(--wk-on-surface);
  font: 600 11px/1 var(--wk-app-font, sans-serif);
  cursor: pointer;
}
#wkTitleSkeleton [data-wk-skeleton-action]:active { transform: scale(0.96); }
@keyframes wk-skel-breathe {
  0%, 100% { opacity: 0.62; }
  50% { opacity: 1; }
}
/* 发现页下拉：只有真正跟手时才提升为合成层 */
#tabDiscover.wk-pulling { will-change: transform; }
/* 关掉浏览器原生下拉刷新/回弹，避免与自绘阻尼抢手势（只影响纵向） */
html { overscroll-behavior-y: contain; }
`;
  document.head.appendChild(style);
}

/** 交接运行记录（验收/调试读取真实 boxes 数与帧时长）。 */
export const handoffState = { runs: [], last: null, titleSkeleton: null, cancelled: false };

let activeHandoff = null;

/** 从舞台 DOM 读取真实书盒槽位（in-view 的 .bk 已由 layoutBooksInStage 写入 dataset.x/y）。 */
export function collectStageBoxes(stage) {
  if (!stage || typeof document === 'undefined') return [];
  let geom = null;
  try {
    geom = JSON.parse(stage.dataset.geom || 'null');
  } catch {
    geom = null;
  }
  const els = stage.__wkEls || [...stage.querySelectorAll('.bk')];
  return els
    .map((el) => {
      const x = Number(el.dataset.x);
      const y = Number(el.dataset.y);
      if (
        geom &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(geom.spine) &&
        Number.isFinite(geom.bodyH)
      ) {
        return { left: x, top: y, width: geom.spine + geom.cover * 0.66, height: geom.bodyH };
      }
      const rect = el.getBoundingClientRect();
      const host = stage.getBoundingClientRect();
      return { left: rect.left - host.left, top: rect.top - host.top, width: rect.width, height: rect.height };
    })
    .filter((box) => box.width > 1 && box.height > 1);
}

const TITLE_SKELETON_ID = 'wkTitleSkeleton';

/**
 * 首屏骨架期：在发现页标题/操作区叠一层骨架，并补 `LoadingSkeleton.actions`
 * 三个真实可操作按钮（重试 / 取消 / 返回）。真实标题在 520ms 的 [0.2, 0.75] 交叉淡入。
 */
export function ensureTitleSkeleton() {
  if (typeof document === 'undefined') return null;
  const tab = document.getElementById('tabDiscover');
  const section = tab?.querySelector('.section');
  const row = section?.querySelector('.section-title-row');
  if (!section || !row) return null;
  const existing = document.getElementById(TITLE_SKELETON_ID);
  if (existing) return existing;
  installLoadingStyles();
  if (!section.style.position) section.style.position = 'relative';
  const host = document.createElement('div');
  host.id = TITLE_SKELETON_ID;
  host.className = 'wk-loading-skeleton';
  host.dataset.loadingSkeleton = 'actions';
  host.dataset.actions = 'retry,cancel,back';
  host.style.top = `${row.offsetTop}px`;
  host.style.minHeight = `${row.offsetHeight + 30}px`;
  host.innerHTML = `
    <div class="wk-loading-skeleton__row">
      <span class="wk-loading-skeleton__bone wk-loading-skeleton__bone--title"></span>
      <span class="wk-loading-skeleton__bone wk-loading-skeleton__bone--action"></span>
    </div>
    <div class="wk-loading-skeleton__ops" data-wk-skeleton-actions>
      <span class="wk-loading-skeleton__status" data-wk-skeleton-status>正在载入书库…</span>
      <button type="button" data-wk-skeleton-action="retry">重试</button>
      <button type="button" data-wk-skeleton-action="cancel">取消</button>
      <button type="button" data-wk-skeleton-action="back">返回</button>
    </div>`;
  section.appendChild(host);
  row.style.transition = 'opacity 120ms linear';
  row.style.opacity = '0';
  host.querySelectorAll('[data-wk-skeleton-action]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleTitleSkeletonAction(button.dataset.wkSkeletonAction);
    });
  });
  handoffState.titleSkeleton = { shownAt: performance.now(), actions: ['retry', 'cancel', 'back'] };
  handoffState.cancelled = false;
  if (typeof window !== 'undefined') {
    window.__wkLoadingSkeleton = {
      visible: true,
      actions: ['retry', 'cancel', 'back'],
      shownAt: handoffState.titleSkeleton.shownAt,
      element: host,
      status: 'loading',
    };
  }
  return host;
}

/** [0.2, 0.75] × 520ms 交叉淡入：骨架淡出 286ms，真实标题同时淡入。 */
export function revealTitleSkeleton({ immediate = false } = {}) {
  if (typeof document === 'undefined') return false;
  const host = document.getElementById(TITLE_SKELETON_ID);
  if (!host) return false;
  const row = host.parentElement?.querySelector('.section-title-row');
  const delay = immediate ? 0 : Math.round(SHELF_MOTION.INK_DURATION_MS * 0.2);
  const fade = immediate ? 0 : Math.round(SHELF_MOTION.INK_DURATION_MS * 0.55);
  const apply = () => {
    host.style.transition = fade ? `opacity ${fade}ms cubic-bezier(.2,1.08,.34,1)` : 'none';
    host.style.opacity = '0';
    host.style.pointerEvents = 'none';
    if (row) {
      row.style.transition = fade ? `opacity ${fade}ms cubic-bezier(.2,1.08,.34,1)` : 'none';
      row.style.opacity = '1';
    }
    if (typeof window !== 'undefined' && window.__wkLoadingSkeleton) {
      window.__wkLoadingSkeleton.visible = false;
      window.__wkLoadingSkeleton.revealedAt = performance.now();
      window.__wkLoadingSkeleton.fadeMs = fade;
      window.__wkLoadingSkeleton.crossFade = [0.2, 0.75];
    }
    setTimeout(() => {
      host.remove();
      if (row) {
        row.style.opacity = '';
        row.style.transition = '';
      }
    }, fade + 40);
  };
  if (delay) setTimeout(apply, delay);
  else apply();
  return true;
}

function handleTitleSkeletonAction(action) {
  const host = document.getElementById(TITLE_SKELETON_ID);
  const status = host?.querySelector('[data-wk-skeleton-status]');
  if (typeof window !== 'undefined' && window.__wkLoadingSkeleton) {
    window.__wkLoadingSkeleton.lastAction = { action, at: Date.now() };
  }
  if (action === 'retry') {
    if (status) status.textContent = '正在重新加载书库…';
    if (typeof window !== 'undefined' && typeof window.wkRefreshLibrary === 'function') {
      Promise.resolve(window.wkRefreshLibrary()).catch(() => {});
      if (typeof window !== 'undefined') window.__wkLoadingSkeleton.retried = true;
    } else if (typeof window !== 'undefined' && typeof window.wkToast === 'function') {
      window.wkToast('书库刷新入口未就绪，请稍后重试');
    }
    return;
  }
  if (action === 'cancel') {
    handoffState.cancelled = true;
    if (typeof window !== 'undefined' && window.__wkLoadingSkeleton) window.__wkLoadingSkeleton.cancelled = true;
    revealTitleSkeleton({ immediate: true });
    if (typeof window !== 'undefined' && typeof window.wkToast === 'function') window.wkToast('已取消骨架等待');
    return;
  }
  if (action === 'back') {
    if (typeof window !== 'undefined' && typeof window.wkToast === 'function') window.wkToast('已返回书架');
    const nav = typeof window !== 'undefined' ? window.wkNavigate : null;
    if (typeof nav === 'function') nav('shelf');
    else if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

/**
 * 3.4-1 LoadingHandoff：骨架期用一整层静态骨片，按 clip-path polygon(evenodd, ...)
 * 把已揭示的书盒区域镂空，未揭示区域保留骨片；揭示完成后移除整层。
 *
 * FIX-P1-05：boxes 允许缺省——此时从舞台真实书盒（dataset.x/y）现采，
 * 这样调用方不必在 layoutBooksInStage 首帧之前抢跑，交接不会再「永远空跑」。
 */
export function runLoadingHandoff({ stage, boxes = [], durationMs = SHELF_MOTION.INK_DURATION_MS, onDone } = {}) {
  if (!stage || typeof document === 'undefined') {
    onDone?.();
    return null;
  }
  const list = Array.isArray(boxes) && boxes.length ? boxes : collectStageBoxes(stage);
  // 无论是否播放动画，标题骨架都要在 520ms 的 [0.2, 0.75] 与真实标题交叉淡入。
  if (!list.length) {
    revealTitleSkeleton();
    handoffState.last = {
      boxes: 0,
      durationMs,
      skipped: 'no-boxes',
      at: performance.now(),
      titleSkeleton: !!document.getElementById(TITLE_SKELETON_ID),
    };
    onDone?.();
    return null;
  }
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
    revealTitleSkeleton({ immediate: true });
    handoffState.last = { boxes: list.length, durationMs, skipped: 'reduced-motion', at: performance.now() };
    onDone?.();
    return null;
  }
  installLoadingStyles();
  if (activeHandoff?.layer?.isConnected) activeHandoff.layer.remove();
  // 0.7.3：不再叠一层 2D 平面白灰卡片挡住 3D 书架；直接由 3D 书盒自身的 .bk-ink-mask + 波浪跳动完成 520ms 错峰显形。
  const now = performance.now();
  const run = {
    id: handoffState.runs.length + 1,
    boxes: list.length,
    durationMs,
    startedAt: now,
    finishedAt: now,
    elapsedMs: 0,
    frames: 0,
    fps: 0,
    reason: 'native-3d-wave',
  };
  handoffState.last = run;
  handoffState.runs.push(run);
  if (handoffState.runs.length > 20) handoffState.runs.shift();
  if (typeof window !== 'undefined') {
    window.__wkHandoffState = handoffState;
    if (window.__wkLoadingMotion) window.__wkLoadingMotion.lastHandoff = run;
  }
  revealTitleSkeleton();
  onDone?.();
  return {
    get boxes() {
      return run.boxes;
    },
    get run() {
      return run;
    },
    layer: null,
    stop: () => {},
  };
}

/** archiveLoadingLift(lane, frame, remaining) 1:1 */
export function archiveLoadingLift(lane, frameMs, remaining = 1) {
  const phase = frameMs / SHELF_MOTION.WAVE_PERIOD_MS - lane * SHELF_MOTION.WAVE_PHASE_STEP;
  const crest = (1 + Math.sin(phase * Math.PI * 2)) / 2;
  return SHELF_MOTION.WAVE_AMPLITUDE * crest * crest * remaining;
}

/** _WavePose.inkStart(index) 1:1：clamp((lane + 8) / 24, 0, .65) */
export function inkStartFor(lane) {
  return clamp(
    (lane + SHELF_MOTION.INK_START_OFFSET) / SHELF_MOTION.INK_START_COUNT,
    SHELF_MOTION.INK_START_MIN,
    SHELF_MOTION.INK_START_MAX
  );
}

/** Interval(inkStart, inkStart + .35, easeOutCubic).transform(entrance) 1:1 */
export function inkProgressFor(lane, entranceP) {
  const start = inkStartFor(lane);
  const u = clamp((entranceP - start) / SHELF_MOTION.INK_SPAN, 0, 1);
  return 1 - Math.pow(1 - u, 3);
}

/**
 * 书架入场调度器：skeleton（等待骨架波，无限循环）→ ink（520ms 错峰油墨显形）。
 * 两个阶段都直接使用当前帧时间戳计算相位，所以交接时波浪不会重置。
 */
export function createShelfEntrance({ layout, onDone } = {}) {
  let raf = 0;
  let mode = 'idle';
  let modeStarted = 0;
  let duration = 0;
  let lastFrame = 0;
  let frames = 0;
  let sumDt = 0;
  let maxDt = 0;
  let longFrames = 0;
  const history = [];

  const resetStats = () => {
    lastFrame = 0;
    frames = 0;
    sumDt = 0;
    maxDt = 0;
    longFrames = 0;
  };

  const snapshotStats = () => ({
    mode,
    frames,
    avgMs: frames ? +(sumDt / frames).toFixed(2) : null,
    maxMs: frames ? +maxDt.toFixed(2) : null,
    longFrames,
  });

  const stop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (mode !== 'idle') mode = 'idle';
  };

  const tick = (now) => {
    if (lastFrame) {
      const dt = now - lastFrame;
      frames += 1;
      sumDt += dt;
      if (dt > maxDt) maxDt = dt;
      if (dt > 25) longFrames += 1;
    }
    lastFrame = now;
    const p = duration ? clamp((now - modeStarted) / duration, 0, 1) : 0;
    layout?.(p, now, mode);
    if (duration && p >= 1) {
      history.push(snapshotStats());
      mode = 'idle';
      raf = 0;
      onDone?.();
      return;
    }
    raf = requestAnimationFrame(tick);
  };

  const start = (nextMode, durationMs) => {
    if (mode !== 'idle' && frames) history.push(snapshotStats());
    stop();
    mode = nextMode;
    modeStarted = performance.now();
    duration = durationMs || 0;
    resetStats();
    raf = requestAnimationFrame(tick);
  };

  return {
    get mode() {
      return mode;
    },
    /** 数据未到达：骨架波一直漂着（remaining=1） */
    skeleton() {
      start('skeleton', 0);
    },
    /** 真书到达：520ms 油墨显形，波浪按每本书剩余的 ink 量衰减 */
    ink(durationMs = SHELF_MOTION.INK_DURATION_MS) {
      start('ink', durationMs);
    },
    stop,
    stats() {
      return {
        mode,
        frames,
        avgMs: frames ? +(sumDt / frames).toFixed(2) : null,
        maxMs: frames ? +maxDt.toFixed(2) : null,
        longFrames,
        wavePeriodMs: SHELF_MOTION.WAVE_PERIOD_MS,
        wavePhaseStep: SHELF_MOTION.WAVE_PHASE_STEP,
        waveAmplitude: SHELF_MOTION.WAVE_AMPLITUDE,
        inkDurationMs: SHELF_MOTION.INK_DURATION_MS,
      };
    },
    history() {
      return [...history];
    },
  };
}

/* ---------------- 发现页顶部下拉刷新 ---------------- */

const PULL_MAX = 120; // 阻尼渐近线：手指再拉也到不了 120px
const PULL_HOLD = 44; // 触发刷新后内容停留的位置
const PULL_THRESHOLD = 56; // 松手触发阈值（原始手指位移，沿用页面既有 56px）
const SETTLE_MS = 320; // NovelMotion.exit 同档

/** 阻尼曲线：raw → damped（指数橡胶带，斜率随位移递减） */
export function resolvePullOffset(raw) {
  const x = Math.max(0, raw);
  return PULL_MAX * (1 - Math.exp(-x / PULL_MAX));
}

/**
 * 指针下拉：跟手阻尼 → 松手回弹 / 触发刷新。
 * 不改 DOM 结构，只写 #tabDiscover 的 transform 与 #feedRefreshBar 的填充。
 */
export function createFeedRefresh({ root, content, bar, onRefresh, threshold = PULL_THRESHOLD, canStart } = {}) {
  if (!root || !content) return null;
  installLoadingStyles();

  const fill = bar?.querySelector('.feed-refresh-bar__fill');
  let onArm = null;
  let phase = 'idle'; // idle | pulling | armed | refreshing | settling
  let pulling = false;
  let started = false;
  let armed = false;
  let refreshing = false;
  let pointerId = null;
  let startX = 0;
  let startY = 0;
  let raw = 0;
  let offset = 0;
  let appliedRaw = 0;
  let appliedOffset = 0;
  let pendingOffset = -1;
  let rafMove = 0;
  let settleTimer = 0;
  let frames = 0;
  let sumDt = 0;
  let maxDt = 0;
  let longFrames = 0;
  let lastFrame = 0;
  let lastArmToggle = 0;
  let suppressClickUntil = 0;

  const sampleFrame = (now) => {
    if (lastFrame) {
      const dt = now - lastFrame;
      frames += 1;
      sumDt += dt;
      if (dt > maxDt) maxDt = dt;
      if (dt > 25) longFrames += 1;
    }
    lastFrame = now;
    if (pulling) requestAnimationFrame(sampleFrame);
  };

  const clearTransition = () => {
    content.style.transition = '';
    content.style.transform = '';
    content.classList.remove('wk-pulling');
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = 0;
  };

  const writeOffset = () => {
    if (rafMove) return;
    rafMove = requestAnimationFrame(() => {
      rafMove = 0;
      const v = pendingOffset;
      appliedRaw = raw;
      appliedOffset = Math.max(0, v);
      if (v <= 0.05) {
        content.style.transform = '';
      } else {
        content.style.transform = `translate3d(0, ${v.toFixed(2)}px, 0)`;
      }
    });
  };

  const applyPull = (nextRaw) => {
    raw = nextRaw;
    offset = resolvePullOffset(raw);
    pendingOffset = offset;
    writeOffset();
    if (bar) {
      bar.hidden = false;
      if (fill) fill.style.transform = `scaleX(${clamp(offset / PULL_HOLD, 0.06, 1).toFixed(3)})`;
    }
    const nextArmed = raw >= threshold;
    if (nextArmed !== armed) {
      armed = nextArmed;
      bar?.classList.toggle('is-armed', armed);
      const now = performance.now();
      if (armed && now - lastArmToggle > 120) {
        lastArmToggle = now;
        onArm?.(true);
      }
    }
    phase = armed ? 'armed' : 'pulling';
  };

  const api = {
    get phase() {
      return phase;
    },
    get armed() {
      return armed;
    },
    get refreshing() {
      return refreshing;
    },
    debug() {
      return {
        phase,
        pulling,
        started,
        armed,
        refreshing,
        raw: +raw.toFixed(2),
        offset: +offset.toFixed(2),
        appliedRaw: +appliedRaw.toFixed(2),
        appliedOffset: +appliedOffset.toFixed(2),
        frames,
        avgMs: frames ? +(sumDt / frames).toFixed(2) : null,
        maxMs: frames ? +maxDt.toFixed(2) : null,
        longFrames,
        threshold,
        pullMax: PULL_MAX,
        hold: PULL_HOLD,
      };
    },
    setOnArm(fn) {
      onArm = fn;
    },
    reset() {
      if (rafMove) cancelAnimationFrame(rafMove);
      rafMove = 0;
      pendingOffset = -1;
      clearTransition();
      phase = 'idle';
      pulling = false;
      started = false;
      armed = false;
      raw = 0;
      offset = 0;
      appliedRaw = 0;
      appliedOffset = 0;
      if (fill) fill.style.transform = '';
      bar?.classList.remove('is-armed', 'is-loading');
      if (bar) bar.hidden = true;
    },
  };

  const canStartGesture = (e) => {
    if (refreshing || phase === 'refreshing') return false;
    if (window.scrollY > 2) return false;
    if (e.pointerType === 'mouse' && e.button !== 0) return false;
    if (canStart && !canStart()) return false;
    return true;
  };

  const onDown = (e) => {
    if (!canStartGesture(e)) return;
    pulling = false;
    started = false;
    armed = false;
    raw = 0;
    offset = 0;
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    phase = 'idle';
    frames = 0;
    sumDt = 0;
    maxDt = 0;
    longFrames = 0;
    lastFrame = 0;
  };

  const onMove = (e) => {
    if (pointerId == null || e.pointerId !== pointerId) return;
    const dy = e.clientY - startY;
    const dx = e.clientX - startX;
    if (!started) {
      if (dy <= 0 || Math.abs(dx) > Math.abs(dy) * 1.15) {
        if (Math.abs(dx) > 6 || dy < -6) pointerId = null; // 横向交给书架拖拽 / 上滑交给页面滚动
        return;
      }
      if (dy < 8) return;
      // 真正开始下拉这一刻才打断尚未结束的回弹（单纯点按不会把回弹卡在半路）
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = 0;
      }
      content.style.transition = '';
      started = true;
      pulling = true;
      phase = 'pulling';
      content.classList.add('wk-pulling');
      requestAnimationFrame(sampleFrame);
    }
    if (!pulling) return;
    if (dy <= 0) {
      // 回推到顶部以上：恢复自然状态
      pendingOffset = 0;
      raw = 0;
      offset = 0;
      writeOffset();
      return;
    }
    applyPull(dy);
  };

  const settleTo = (to, ms, done) => {
    if (rafMove) cancelAnimationFrame(rafMove);
    rafMove = 0;
    pendingOffset = -1;
    // 连续两次 settle（松手→hold、数据回来→归零）时，旧计时器不能把旧目标再写回来
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = 0;
    }
    content.style.transition = `transform ${ms}ms cubic-bezier(.2, 1.08, .34, 1)`;
    content.style.transform = to > 0.05 ? `translate3d(0, ${to.toFixed(2)}px, 0)` : '';
    settleTimer = setTimeout(() => {
      settleTimer = 0;
      content.style.transition = '';
      content.style.transform = to > 0.05 ? `translate3d(0, ${to.toFixed(2)}px, 0)` : '';
      if (!to) {
        content.classList.remove('wk-pulling');
        content.style.willChange = '';
      }
      done?.();
    }, ms + 24);
  };

  const onUp = async () => {
    if (pointerId == null) return;
    const wasPulling = started;
    const wasArmed = armed;
    // 下拉手势结束后浏览器仍会对落点补一次 click：窗口期内吃掉，避免误开书/误点按钮
    if (wasPulling) suppressClickUntil = performance.now() + 360;
    pointerId = null;
    pulling = false;
    started = false;
    if (!wasPulling) return;
    if (!wasArmed) {
      phase = 'settling';
      bar?.classList.remove('is-armed');
      settleTo(0, SETTLE_MS, () => {
        if (bar) bar.hidden = true;
        if (fill) fill.style.transform = '';
        raw = 0;
        offset = 0;
        appliedRaw = 0;
        appliedOffset = 0;
        phase = 'idle';
      });
      return;
    }
    // 触发刷新：内容先停在 hold 位置，等数据回来再回弹
    phase = 'refreshing';
    refreshing = true;
    armed = false;
    bar?.classList.remove('is-armed');
    bar?.classList.add('is-loading');
    if (fill) fill.style.transform = '';
    settleTo(PULL_HOLD, 180);
    try {
      await onRefresh?.();
    } finally {
      refreshing = false;
      phase = 'settling';
      bar?.classList.remove('is-loading');
      settleTo(0, SETTLE_MS, () => {
        if (bar) bar.hidden = true;
        if (fill) fill.style.transform = '';
        raw = 0;
        offset = 0;
        appliedRaw = 0;
        appliedOffset = 0;
        phase = 'idle';
      });
    }
  };

  // 触摸端：一旦判定为下拉，阻止原生滚动（否则 Chrome 会发 pointercancel 抢走手势）
  const onTouchMove = (e) => {
    if (pulling && e.cancelable) e.preventDefault();
  };

  // 捕获阶段拦截下拉落点补发的 click
  const onClickCapture = (e) => {
    if (performance.now() < suppressClickUntil) {
      e.stopPropagation();
      e.preventDefault();
    }
  };

  root.addEventListener('click', onClickCapture, true);
  root.addEventListener('pointerdown', onDown, { passive: true });
  root.addEventListener('pointermove', onMove, { passive: true });
  root.addEventListener('pointerup', onUp, { passive: true });
  root.addEventListener('pointercancel', onUp, { passive: true });
  root.addEventListener('touchmove', onTouchMove, { passive: false });

  installLoadingStyles();
  return api;
}

/**
 * 首屏骨架 → 真书交接的自动接线。
 *
 * shelf.js 在 layoutBooksInStage 首帧写入 dataset.x/y 之前就采集 boxes（恒为空），
 * 因此旧调用永远跳过交接。这里在舞台 DOM 从 .bk[data-skeleton] 换成真书后，
 * 等入场首帧写完坐标，再按真实槽位启动 runLoadingHandoff，无需改 shelf.js。
 */
export function installLoadingHandoffWatcher({ stage: stageArg } = {}) {
  if (typeof document === 'undefined') return null;
  const stageEl = stageArg || document.getElementById('stage');
  if (!stageEl || stageEl.__wkHandoffWatcher) return null;
  stageEl.__wkHandoffWatcher = true;
  let skeletonSeen = false;
  let lastHandoffAt = 0;
  const check = () => {
    if (handoffState.cancelled) return;
    const skeleton = stageEl.querySelector('.bk[data-skeleton]');
    if (skeleton) {
      skeletonSeen = true;
      ensureTitleSkeleton();
      return;
    }
    if (!skeletonSeen) return;
    const real = stageEl.querySelectorAll('.bk:not([data-skeleton])');
    if (!real.length) return;
    skeletonSeen = false;
    if (Date.now() - lastHandoffAt < 800) return;
    lastHandoffAt = Date.now();
    // shelf.js 的 shelfEntrance.ink() rAF 先注册；再等两帧确保 dataset.x/y 已写入。
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (handoffState.cancelled) return;
        const boxes = collectStageBoxes(stageEl);
        runLoadingHandoff({ stage: stageEl, boxes, durationMs: SHELF_MOTION.INK_DURATION_MS });
      })
    );
  };
  const observer = new MutationObserver(check);
  observer.observe(stageEl, { childList: true, subtree: false });
  check();
  if (typeof window !== 'undefined') {
    window.__wkLoadingHandoffWatcher = { stage: stageEl, check, installedAt: Date.now(), observer };
  }
  return observer;
}

/** 调试入口（验收脚本用；不参与产品逻辑） */
export function installLoadingDebug(api = {}) {
  if (typeof window === 'undefined') return;
  window.__wkLoadingMotion = {
    constants: SHELF_MOTION,
    archiveLoadingLift,
    inkStartFor,
    inkProgressFor,
    resolvePullOffset,
    runLoadingHandoff,
    collectStageBoxes,
    ensureTitleSkeleton,
    revealTitleSkeleton,
    handoffState,
    lastHandoff: handoffState.last,
    ...api,
  };
}

/* 模块加载即监听 #stage：shelf.js 导入本模块后才会启动 load()，时序安全。 */
if (typeof document !== 'undefined') {
  const bootWatcher = () => {
    try {
      installLoadingHandoffWatcher();
    } catch (error) {
      if (typeof console !== 'undefined') console.warn?.('[loading] handoff watcher skipped:', error?.message || error);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootWatcher, { once: true });
  else bootWatcher();
}
