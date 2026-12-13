/**
 * Wenku8_Flutter v0.5.6 原版核心动效物理引擎（motion.js）
 * 对照：lib/motion_ui.dart / lib/archive_motion.dart / lib/cover_arrival.dart
 */

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const lerp = (a, b, t) => a + (b - a) * t;

export function prefersReducedMotion() {
  if (typeof document !== 'undefined' && document.documentElement?.classList?.contains('wk-reduce-motion')) {
    return true;
  }
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}

/** 支持 y 轴过冲的精确三次贝塞尔缓动求值器（对应 Flutter Cubic） */
export function cubicBezier(x1, y1, x2, y2) {
  const sampleX = (u) => {
    const inv = 1 - u;
    return 3 * inv * inv * u * x1 + 3 * inv * u * u * x2 + u * u * u;
  };
  const sampleDX = (u) => {
    const inv = 1 - u;
    return 3 * inv * inv * x1 + 6 * inv * u * (x2 - x1) + 3 * u * u * (1 - x2);
  };
  const sampleY = (u) => {
    const inv = 1 - u;
    return 3 * inv * inv * u * y1 + 3 * inv * u * u * y2 + u * u * u;
  };

  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let u = t;
    for (let i = 0; i < 6; i += 1) {
      const err = sampleX(u) - t;
      const d = sampleDX(u);
      if (Math.abs(err) < 1e-6) break;
      if (Math.abs(d) < 1e-6) break;
      u = clamp(u - err / d, 0, 1);
    }
    let lo = 0;
    let hi = 1;
    if (Math.abs(sampleX(u) - t) > 1e-5) {
      for (let i = 0; i < 14; i += 1) {
        const mid = (lo + hi) * 0.5;
        if (sampleX(mid) < t) lo = mid;
        else hi = mid;
      }
      u = (lo + hi) * 0.5;
    }
    return sampleY(u);
  };
}

export const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
export const easeInCubic = (t) => Math.pow(clamp(t, 0, 1), 3);
export const easeInOutCubic = (t) => {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};

export const NovelMotion = {
  CONTACT: 120,
  ENTER: 360,
  EXIT: 300,
  COVER_FLIGHT: 420,
  COVER_RETURN: 360,
  SPRING: { mass: 0.64, stiffness: 270, damping: 19 },
  PLANE_CURVE: cubicBezier(0.18, 0.72, 0.18, 1),
  MENU_W_CURVE: cubicBezier(0.18, 1.1, 0.3, 1),
  MENU_H_CURVE: cubicBezier(0.22, 1.04, 0.32, 1),
  SETTLE_CURVE: cubicBezier(0.2, 1.08, 0.34, 1),
  jelly(t) {
    const x = clamp(t, 0, 1);
    return Math.sin(x * Math.PI * 3) * (1 - x) * (1 - x);
  },
};

/** 二阶欠阻尼弹簧解析仿真器（对照 Flutter SpringSimulation + NovelMotion.spring） */
export class Spring1D {
  constructor(initial = 0, { mass = 0.64, stiffness = 270, damping = 19 } = NovelMotion.SPRING) {
    this.mass = mass;
    this.stiffness = stiffness;
    this.damping = damping;
    this.value = initial;
    this.velocity = 0;
    this.target = initial;
    this.active = false;
    this._startVal = initial;
    this._startVel = 0;
    this._startTime = 0;
    this._omega0 = Math.sqrt(stiffness / mass);
    this._zeta = damping / (2 * Math.sqrt(stiffness * mass));
    this._omegaD = this._zeta < 1 ? this._omega0 * Math.sqrt(1 - this._zeta * this._zeta) : 0;
  }

  setTarget(target, velocity = this.velocity, nowMs = performance.now()) {
    if (this.active) this.step(nowMs);
    this.target = target;
    this._startVal = this.value;
    this._startVel = clamp(velocity, -5, 5);
    this._startTime = nowMs;
    const dist = Math.abs(this.value - target);
    if (dist < 0.0008 && Math.abs(this._startVel) < 0.01) {
      this.value = target;
      this.velocity = 0;
      this.active = false;
      return false;
    }
    this.active = true;
    return true;
  }

  jumpTo(val) {
    this.value = val;
    this.target = val;
    this.velocity = 0;
    this.active = false;
  }

  step(nowMs = performance.now()) {
    if (!this.active) return false;
    const t = Math.max(0, (nowMs - this._startTime) / 1000);
    const y0 = this._startVal - this.target;
    const v0 = this._startVel;
    const z = this._zeta;
    const w0 = this._omega0;
    let y = 0;
    let v = 0;

    if (z < 1) {
      const wd = this._omegaD;
      const env = Math.exp(-z * w0 * t);
      const a = y0;
      const b = (v0 + z * w0 * y0) / wd;
      const cos = Math.cos(wd * t);
      const sin = Math.sin(wd * t);
      y = env * (a * cos + b * sin);
      v = env * ((-a * z * w0 + b * wd) * cos - (b * z * w0 + a * wd) * sin);
    } else {
      const env = Math.exp(-w0 * t);
      const c1 = y0;
      const c2 = v0 + w0 * y0;
      y = env * (c1 + c2 * t);
      v = env * (c2 - w0 * (c1 + c2 * t));
    }

    this.value = this.target + y;
    this.velocity = v;
    if ((Math.abs(y) < 0.0008 && Math.abs(v) < 0.01) || t > 1.8) {
      this.value = this.target;
      this.velocity = 0;
      this.active = false;
      return false;
    }
    return true;
  }
}

/* ---------------- ArchivePlaneTransition：双层斜切平面揭示 ---------------- */

const activePlaneMap = new WeakMap();

function cleanupPlaneStyles(el) {
  if (!el) return;
  el.style.position = '';
  el.style.top = '';
  el.style.left = '';
  el.style.right = '';
  el.style.width = '';
  el.style.minHeight = '';
  el.style.zIndex = '';
  el.style.pointerEvents = '';
  el.style.clipPath = '';
  el.style.webkitClipPath = '';
  el.style.transform = '';
  el.style.willChange = '';
}

export function cancelArchivePlaneTransition(container) {
  if (!container) return;
  const prev = activePlaneMap.get(container);
  if (prev) prev.cancel();
}

export function runArchivePlaneTransition({
  container,
  incoming,
  outgoing = null,
  direction = 1,
  outgoingOffsetY = 0,
  durationMs = NovelMotion.ENTER,
  onComplete,
} = {}) {
  if (!incoming) {
    onComplete?.();
    return null;
  }

  const keyEl = container || incoming.parentElement;
  const prev = keyEl ? activePlaneMap.get(keyEl) : null;
  if (prev) prev.cancel();

  if (prefersReducedMotion()) {
    if (outgoing && outgoing !== incoming) {
      cleanupPlaneStyles(outgoing);
      outgoing.hidden = true;
    }
    cleanupPlaneStyles(incoming);
    incoming.hidden = false;
    onComplete?.();
    return null;
  }

  let rafId = 0;
  let cancelled = false;
  const cleanups = [];

  const finish = (complete = true) => {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    cleanupPlaneStyles(incoming);
    if (outgoing && outgoing !== incoming) {
      cleanupPlaneStyles(outgoing);
      outgoing.hidden = true;
    }
    if (keyEl && activePlaneMap.get(keyEl) === controller) {
      activePlaneMap.delete(keyEl);
    }
    cleanups.forEach((fn) => fn());
    if (complete) onComplete?.();
  };

  const controller = {
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      finish(false);
    },
  };
  if (keyEl) activePlaneMap.set(keyEl, controller);

  incoming.hidden = false;
  const outTop = outgoing && outgoing !== incoming ? Math.round(outgoingOffsetY) : 0;
  const W =
    incoming.getBoundingClientRect().width ||
    keyEl?.getBoundingClientRect().width ||
    window.innerWidth ||
    390;
  const stageTop = keyEl ? keyEl.getBoundingClientRect().top : 0;
  const viewTop = Math.max(0, -stageTop);
  const viewH = Math.max(window.innerHeight || 844, 480);
  const slant = Math.min(180, W * 0.46);
  const k = slant / viewH;
  const dir = direction >= 0 ? 1 : -1;

  const inH = Math.max(incoming.scrollHeight || 0, incoming.offsetHeight || 0, viewTop + viewH);
  const outH = Math.max(outgoing?.offsetHeight || 0, viewTop + viewH - outTop);

  if (outgoing && outgoing !== incoming) {
    outgoing.hidden = false;
    outgoing.style.position = 'absolute';
    outgoing.style.top = `${outTop}px`;
    outgoing.style.left = '0';
    outgoing.style.right = '0';
    outgoing.style.zIndex = '1';
    outgoing.style.pointerEvents = 'none';
    outgoing.style.willChange = 'clip-path, transform';
  }

  incoming.style.position = 'relative';
  incoming.style.zIndex = '2';
  incoming.style.willChange = 'clip-path, transform';

  const startMs = performance.now();

  const frame = (now) => {
    if (cancelled) return;
    const raw = clamp((now - startMs) / durationMs, 0, 1);
    const p = NovelMotion.PLANE_CURVE(raw);

    if (p >= 1) {
      finish(true);
      return;
    }

    const dxIn = -24 * dir * (1 - p);
    const dyIn = 12 * (1 - p);
    const dxOut = 10 * dir * p;
    const dyOut = -4 * p;
    const edge = (W + slant) * p;

    let inClip = '';

    if (dir >= 0) {
      const ix0 = edge - k * (0 - viewTop) - dxIn;
      const ix1 = edge - k * (inH - viewTop) - dxIn;
      inClip = `polygon(-2000px 0px, ${ix0.toFixed(1)}px 0px, ${ix1.toFixed(1)}px 100%, -2000px 100%)`;
    } else {
      const ix0 = W - edge + k * (0 - viewTop) - dxIn;
      const ix1 = W - edge + k * (inH - viewTop) - dxIn;
      inClip = `polygon(${ix0.toFixed(1)}px 0px, ${(W + 2000).toFixed(1)}px 0px, ${(W + 2000).toFixed(1)}px 100%, ${ix1.toFixed(1)}px 100%)`;
    }

    incoming.style.clipPath = inClip;
    incoming.style.webkitClipPath = inClip;
    incoming.style.transform = `translate3d(${dxIn.toFixed(2)}px, ${dyIn.toFixed(2)}px, 0)`;

    if (outgoing && outgoing !== incoming) {
      // 3.3.2-1：outgoing 不做任何 clip-path 裁剪（删除 motion.js 旧的多余裁剪），只位移。
      outgoing.style.clipPath = '';
      outgoing.style.webkitClipPath = '';
      outgoing.style.transform = `translate3d(${dxOut.toFixed(2)}px, ${dyOut.toFixed(2)}px, 0)`;
    }

    rafId = requestAnimationFrame(frame);
  };

  frame(startMs);
  return controller;
}

/* ---------------- ArchivePart：分节线/编码/标题同频错峰裁切 ---------------- */

export function runArchiveParts(root, { durationMs = NovelMotion.ENTER } = {}) {
  if (!root || prefersReducedMotion()) return;
  const targets = [];
  root.querySelectorAll('.archive-section__rule').forEach((el) => targets.push({ el, start: 0, end: 0.46 }));
  root.querySelectorAll('.archive-section__top .archive-code').forEach((el) => targets.push({ el, start: 0.1, end: 0.68 }));
  root.querySelectorAll('.archive-section__title').forEach((el) => targets.push({ el, start: 0.16, end: 0.82 }));
  if (!targets.length) return;

  const t0 = performance.now();
  const clearAll = () => {
    for (const item of targets) {
      item.el.style.clipPath = '';
      item.el.style.webkitClipPath = '';
      item.el.style.transform = '';
    }
  };

  const step = (now) => {
    const globalT = clamp((now - t0) / durationMs, 0, 1);
    for (const { el, start, end } of targets) {
      const local = clamp((globalT - start) / (end - start), 0, 1);
      const p = easeOutCubic(local);
      const rightPct = ((1 - p) * 100).toFixed(2);
      const clip = `inset(0 ${rightPct}% 0 0)`;
      el.style.clipPath = clip;
      el.style.webkitClipPath = clip;
      // 对照 archive_motion.dart 的 ArchiveReveal.travel = (-8, -6)
      el.style.transform = `translate3d(${(-8 * (1 - p)).toFixed(2)}px, ${(-6 * (1 - p)).toFixed(2)}px, 0)`;
    }
    if (globalT < 1) {
      requestAnimationFrame(step);
    } else {
      clearAll();
    }
  };
  requestAnimationFrame(step);
}

/* ---------------- 二级页路由：Cupertino Push/Pop + 底层 -30% 视差 + 左缘 x<28 右滑返回 ----------------
 * 对照 app_ui.dart:1905-1939（_NovelPageRoute / CupertinoPageRoute 语义）：
 *  - 普通页 420ms / 320ms；带封面飞行 1000ms / 840ms；
 *  - 新页从右滑入（含轻微左缘阴影），底层 .app 做 -30% 视差左移；
 *  - 打开二级页不得立即对 .app 加 hidden：转场完成后再 visibility:hidden; inert；
 *  - 左缘 x<28 横向右滑：实时驱动 p=dx/W 与 PaperCoverFlight 返程时钟，
 *    松手 vel>350 || p>0.38 完成返回，否则弹回。
 */

const ROUTE_EDGE_PX = 28;
const ROUTE_COMPLETE_PX = 0.38;
const ROUTE_COMPLETE_VEL = 350;
const ROUTE_BACK_MS = 320;
const ROUTE_CURVE = cubicBezier(0.18, 0.72, 0.18, 1);

const routeMotion = {
  installed: false,
  underlay: null,
  skipExit: false,
  gesture: null,
  lastPush: null,
  lastPop: null,
  lastSwap: null,
  lastGesture: null,
};

function routeAppEl() {
  return document.querySelector('.app');
}

/** 3.3.2-2：打开二级页时先让底层可见（用于视差），转场结束再 visibility:hidden; inert。 */
function releaseUnderlay() {
  const app = routeAppEl();
  if (!app) return null;
  if (app.hasAttribute('hidden')) app.removeAttribute('hidden');
  app.style.visibility = '';
  app.style.pointerEvents = 'none';
  app.style.willChange = 'transform';
  app.inert = false;
  if (!app.style.transform) app.style.transform = 'translate3d(0,0,0)';
  routeMotion.underlay = app;
  return app;
}

function settleUnderlay(hidden) {
  const app = routeMotion.underlay || routeAppEl();
  if (!app) return;
  app.style.willChange = '';
  app.style.pointerEvents = '';
  if (hidden) {
    app.style.visibility = 'hidden';
    app.inert = true;
  } else {
    app.style.visibility = '';
    app.inert = false;
    app.style.transform = '';
  }
}

function clearPageMotion(page) {
  if (!page) return;
  try {
    page.getAnimations?.().forEach((anim) => anim.cancel());
  } catch {}
  page.style.transform = '';
  page.style.filter = '';
  page.style.boxShadow = '';
  page.style.willChange = '';
  page.style.zIndex = '';
  page.style.pointerEvents = '';
}

function routeDuration(flight, fallbackMs) {
  if (flight) {
    // 推入时页面比封面飞行提前 60ms 停稳，确保封面落地前目标 rect 已静止对齐（≤1px）。
    return flight.returning
      ? Math.max(220, NovelMotion.COVER_RETURN - 40)
      : Math.max(220, NovelMotion.COVER_FLIGHT - 60);
  }
  return fallbackMs;
}

export function routeMotionDebug() {
  return {
    push: routeMotion.lastPush,
    pop: routeMotion.lastPop,
    swap: routeMotion.lastSwap,
    gesture: routeMotion.lastGesture,
    underlay: routeMotion.underlay
      ? {
          hidden: routeMotion.underlay.style.visibility === 'hidden',
          inert: !!routeMotion.underlay.inert,
          transform: routeMotion.underlay.style.transform,
        }
      : null,
  };
}

/** 包住一次 rAF：先让 Flight 的 rAF（pages.js 更早注册）在同一帧先跑，再按是否飞行选时长。 */
function afterFlightProbe(cb) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => cb());
  });
}

export function playSubpageEnter(page, { durationMs = 0, direction = 1 } = {}) {
  if (!page) return;
  const token = (routeMotion.rafToken = (routeMotion.rafToken || 0) + 1);
  const W = window.innerWidth || 390;
  const app = releaseUnderlay();
  const reduced = prefersReducedMotion();
  const explicit = durationMs || 0;
  // 满宽不透明轻浮入场：子页始终 100% 覆盖视口宽度，避免从书架进历史等页面时左侧短暂露出底页
  page.style.transform = 'translate3d(0, 10px, 0)';
  page.style.opacity = '0';
  page.style.willChange = 'transform, opacity';
  if (reduced) {
    clearPageMotion(page);
    page.style.opacity = '';
    settleUnderlay(true);
    routeMotion.lastPush = { at: performance.now(), durationMs: 0, flight: false, reduced: true };
    return;
  }
  const startPush = () => {
    const flight = activePaperFlight();
    const dur = Math.min(200, explicit || routeDuration(flight, NovelMotion.ENTER));
    routeMotion.lastPush = {
      at: performance.now(),
      durationMs: dur,
      flight: !!flight,
      target: 'fade-lift',
    };
    page.style.willChange = 'transform, opacity';
    const start = performance.now();
    const frame = (now) => {
      if (routeMotion.rafToken !== token) return;
      const raw = clamp((now - start) / dur, 0, 1);
      const p = ROUTE_CURVE(raw);
      const dy = (1 - p) * 10;
      page.style.transform = `translate3d(0, ${dy.toFixed(2)}px, 0)`;
      page.style.opacity = p.toFixed(3);
      if (raw < 1) {
        requestAnimationFrame(frame);
      } else {
        clearPageMotion(page);
        page.style.opacity = '';
        page.style.boxShadow = '';
        settleUnderlay(true);
        routeMotion.lastPush.completedAt = performance.now();
      }
    };
    requestAnimationFrame(frame);
  };
  // pages.js 的 flight rAF 注册早于本函数，延后两帧探测可稳定拿到 flight 状态
  if (explicit) startPush();
  else afterFlightProbe(startPush);
}

export function playSubpageExit(page, { durationMs = 0, direction = 1, onDone } = {}) {
  if (!page) {
    onDone?.();
    return;
  }
  if (prefersReducedMotion()) {
    settleUnderlay(false);
    routeMotion.skipExit = false;
    onDone?.();
    return;
  }
  if (routeMotion.skipExit) {
    // 左缘手势已经实时把页面推到终点：不再二次动画
    routeMotion.skipExit = false;
    clearPageMotion(page);
    settleUnderlay(false);
    onDone?.();
    return;
  }
  const token = (routeMotion.rafToken = (routeMotion.rafToken || 0) + 1);
  const W = window.innerWidth || 390;
  const app = releaseUnderlay();
  const flight = activePaperFlight();
  const dur = durationMs || routeDuration(flight, NovelMotion.EXIT);
  routeMotion.lastPop = {
    at: performance.now(),
    durationMs: dur,
    flight: !!flight,
    target: 'left-to-right',
  };
  // 返程期间若封面飞行接管落点，底层保持原位保证落点精确；否则从 -30% 视差回正。
  const underlayFrom = flight ? 0 : -0.3 * W;
  if (app) app.style.transform = `translate3d(${underlayFrom.toFixed(2)}px, 0, 0)`;
  page.style.willChange = 'transform';
  const start = performance.now();
  const frame = (now) => {
    if (routeMotion.rafToken !== token) {
      clearPageMotion(page);
      onDone?.();
      return;
    }
    const raw = clamp((now - start) / dur, 0, 1);
    const p = ROUTE_CURVE(raw);
    page.style.transform = `translate3d(${(p * W).toFixed(2)}px, 0, 0)`;
    page.style.boxShadow = `${(-10 * p).toFixed(2)}px 0 26px rgba(0, 0, 0, ${(0.18 * p).toFixed(3)})`;
    if (app && !flight) app.style.transform = `translate3d(${(underlayFrom * (1 - p)).toFixed(2)}px, 0, 0)`;
    if (raw < 1) {
      requestAnimationFrame(frame);
    } else {
      clearPageMotion(page);
      settleUnderlay(false);
      routeMotion.lastPop.completedAt = performance.now();
      onDone?.();
    }
  };
  requestAnimationFrame(frame);
}

export function playSubpageSwap(outPage, inPage, { durationMs = NovelMotion.ENTER, direction = 1, onDone } = {}) {
  if (!inPage) {
    onDone?.();
    return;
  }
  if (!outPage || prefersReducedMotion()) {
    outPage?.remove();
    playSubpageEnter(inPage, { durationMs: 0, direction });
    onDone?.();
    return;
  }
  const W = window.innerWidth || 390;
  const app = releaseUnderlay();
  routeMotion.lastSwap = { at: performance.now(), durationMs, flight: !!activePaperFlight() };
  outPage.style.zIndex = '12000';
  outPage.style.pointerEvents = 'none';
  outPage.style.willChange = 'transform';
  inPage.style.zIndex = '12001';
  inPage.style.transform = `translate3d(${W}px, 0, 0)`;
  inPage.style.willChange = 'transform';
  const start = performance.now();
  const frame = (now) => {
    const raw = clamp((now - start) / durationMs, 0, 1);
    const p = ROUTE_CURVE(raw);
    outPage.style.transform = `translate3d(${(-0.3 * W * p).toFixed(2)}px, 0, 0)`;
    inPage.style.transform = `translate3d(${((1 - p) * W).toFixed(2)}px, 0, 0)`;
    if (app) app.style.transform = `translate3d(${(-0.3 * W * Math.min(1, p)).toFixed(2)}px, 0, 0)`;
    if (raw < 1) {
      requestAnimationFrame(frame);
    } else {
      clearPageMotion(inPage);
      outPage.remove();
      if (app) app.style.transform = 'translate3d(0,0,0)';
      onDone?.();
    }
  };
  requestAnimationFrame(frame);
}

/* ---------------- 左缘右滑返回手势（x < 28px 起始） ---------------- */

function findShelfTriggerForHero(hero) {
  if (!hero) return null;
  const src = hero.getAttribute?.('src') || '';
  const bg = parseCssUrl(hero.style?.backgroundImage || '');
  const want = src || bg;
  if (!want) return null;
  const books = [...document.querySelectorAll('.bk')];
  for (const bk of books) {
    const art = bk.querySelector('.bk-art');
    const url = art?.dataset?.coverUrl || '';
    if (!url) continue;
    const tail = (u) => u.split('/').pop()?.split('?')[0] || u;
    if (url === want || tail(url) === tail(want)) {
      return { bk, artBox: bk.querySelector('.bk-art-box'), face: bk.querySelector('.bk-face') };
    }
  }
  return null;
}

function beginInteractiveReturn(page, width) {
  const hero = page?.querySelector('#detailHeroCover');
  if (!hero) return null;
  const hit = findShelfTriggerForHero(hero);
  if (!hit) return null;
  const heroRect = hero.getBoundingClientRect();
  if (!heroRect.width) return null;
  const artBox = hit.artBox || hit.face;
  const boxRect = artBox?.getBoundingClientRect();
  if (!boxRect?.width) return null;
  // 手势起点底层在 -30% 视差处，落点要换算到 p=1 的最终位置（+0.3W）
  const app = routeMotion.underlay || routeAppEl();
  let offsetX = 0;
  if (app) {
    const m = /translate3d\(([-\d.]+)px/.exec(app.style.transform || '');
    if (m) offsetX = -Number(m[1]);
  }
  const toRect = {
    left: boxRect.left + offsetX,
    top: boxRect.top,
    width: boxRect.width,
    height: boxRect.height,
  };
  const previewData = {
    bg: hero.style?.backgroundImage || '',
    imgSrc: hero.getAttribute?.('src') || '',
    title: page.querySelector('.detail-title')?.textContent || '',
  };
  const flight = runPaperCoverFlight({
    fromEl: hero,
    toEl: artBox,
    fromRect: { left: heroRect.left, top: heroRect.top, width: heroRect.width, height: heroRect.height },
    toRect,
    previewData,
    reverse: true,
    interactive: true,
    interactiveOffset: (p) => p * width,
  });
  if (flight) routeMotion.lastGesture = { ...(routeMotion.lastGesture || {}), flight: true };
  return flight;
}

export function installRouteGestures() {
  if (routeMotion.installed || typeof document === 'undefined') return;
  routeMotion.installed = true;
  let g = null;

  const begin = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (document.querySelector('.wk-sheet-backdrop, .wk-sheet-panel')) return;
    const page = document.querySelector('.subpage');
    if (!page) return;
    if (e.clientX > ROUTE_EDGE_PX) return;
    const width = window.innerWidth || 390;
    releaseUnderlay();
    g = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      width,
      page,
      active: false,
      p: 0,
      samples: [],
      session: null,
      completed: false,
    };
    routeMotion.gesture = g;
    routeMotion.lastGesture = { at: performance.now(), width, startX: e.clientX, flight: false };
  };

  const finish = (completed) => {
    if (!g) return;
    const g0 = g;
    g = null;
    routeMotion.gesture = null;
    document.body.style.userSelect = '';
    document.body.style.webkitUserSelect = '';
    const session = g0.session;
    if (completed) {
      routeMotion.lastGesture = {
        ...(routeMotion.lastGesture || {}),
        completed: true,
        p: +g0.p.toFixed(3),
        flight: !!session,
      };
      if (session) session.finish();
      g0.page.style.pointerEvents = 'none';
      routeMotion.skipExit = true;
      const tab = document.querySelector('.wk-dock__item.is-active')?.dataset.tab || 'discover';
      const before = location.hash;
      location.hash = '#' + tab;
      if (location.hash === before) {
        // 极少数情况下 hash 已经是当前 tab：退回历史或点击返回
        const back = g0.page.querySelector('[data-act="back"], .subpage-back, .detail-back');
        if (back) back.click();
        else history.back();
      }
      return;
    }
    // 弹回：页面回 0，底层视差回 -30%
    const page = g0.page;
    const W = g0.width;
    const start = performance.now();
    const from = g0.p * W;
    const app = routeMotion.underlay || routeAppEl();
    const fromApp = -0.3 * W * (1 - g0.p);
    if (session) session.cancel();
    page.style.transform = `translate3d(${from.toFixed(2)}px, 0, 0)`;
    routeMotion.lastGesture = { ...(routeMotion.lastGesture || {}), completed: false, p: +g0.p.toFixed(3) };
    const step = (now) => {
      const raw = clamp((now - start) / ROUTE_BACK_MS, 0, 1);
      const p = easeOutCubic(raw);
      page.style.transform = `translate3d(${(from * (1 - p)).toFixed(2)}px, 0, 0)`;
      page.style.boxShadow = `${(-10 * g0.p * (1 - p)).toFixed(2)}px 0 26px rgba(0, 0, 0, ${(0.18 * g0.p * (1 - p)).toFixed(3)})`;
      if (app) app.style.transform = `translate3d(${(fromApp + (-0.3 * W - fromApp) * p).toFixed(2)}px, 0, 0)`;
      if (raw < 1) {
        requestAnimationFrame(step);
      } else {
        clearPageMotion(page);
        if (app) app.style.transform = `translate3d(${(-0.3 * W).toFixed(2)}px, 0, 0)`;
        settleUnderlay(true);
      }
    };
    requestAnimationFrame(step);
  };

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (g) return;
      begin(e);
    },
    true
  );

  document.addEventListener(
    'pointermove',
    (e) => {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (!g.active) {
        if (dx < 6) {
          if (dy > 24) {
            g = null;
            routeMotion.gesture = null;
          }
          return;
        }
        if (Math.abs(dy) > Math.abs(dx) * 1.15) {
          g = null;
          routeMotion.gesture = null;
          return;
        }
        g.active = true;
        document.body.style.userSelect = 'none';
        document.body.style.webkitUserSelect = 'none';
        g.page.style.pointerEvents = 'none';
        g.session = beginInteractiveReturn(g.page, g.width);
      }
      const p = clamp(dx / g.width, 0, 1);
      g.p = p;
      const now = performance.now();
      g.samples.push({ x: dx, t: now });
      while (g.samples.length > 2 && now - g.samples[0].t > 120) g.samples.shift();
      g.page.style.transform = `translate3d(${(p * g.width).toFixed(2)}px, 0, 0)`;
      g.page.style.boxShadow = `${(-10 * p).toFixed(2)}px 0 26px rgba(0, 0, 0, ${(0.18 * p).toFixed(3)})`;
      const app = routeMotion.underlay || routeAppEl();
      if (app) app.style.transform = `translate3d(${(-0.3 * g.width * (1 - p)).toFixed(2)}px, 0, 0)`;
      if (g.session) g.session.setProgress(p);
      routeMotion.lastGesture = {
        ...(routeMotion.lastGesture || {}),
        p: +p.toFixed(3),
        dx: +dx.toFixed(1),
        flight: !!g.session,
      };
    },
    true
  );

  const up = (e) => {
    if (!g || (e.pointerId != null && e.pointerId !== g.id)) return;
    if (!g.active) {
      g = null;
      routeMotion.gesture = null;
      return;
    }
    const now = performance.now();
    const recent = g.samples.filter((s) => now - s.t <= 80);
    let vel = 0;
    if (recent.length >= 2) {
      const first = recent[0];
      const last = recent[recent.length - 1];
      const dt = last.t - first.t;
      if (dt > 0) vel = ((last.x - first.x) / dt) * 1000;
    }
    finish(vel > ROUTE_COMPLETE_VEL || g.p > ROUTE_COMPLETE_PX);
  };
  document.addEventListener('pointerup', up, true);
  document.addEventListener('pointercancel', (e) => {
    if (!g) return;
    if (g.active) finish(false);
    else {
      g = null;
      routeMotion.gesture = null;
    }
  }, true);
  // 触摸端：手势激活时阻止页面滚动抢走方向
  document.addEventListener(
    'touchmove',
    (e) => {
      if (g?.active && e.cancelable) e.preventDefault();
    },
    { passive: false, capture: true }
  );
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installRouteGestures, { once: true });
  } else {
    installRouteGestures();
  }
}



/* ---------------- 统计页：数字计数 + 进度条生长 ---------------- */

/* ---------------- 统计页：_ChangingValue（变化时才 280ms 进 / 160ms 出）+ 进度条生长 ----------------
 * 3.4.3：删除从 0 假滚数的 runCountUp 死代码，保留同名导出保证 pages.js 现有 import 不破坏；
 * 数值仅在变化时交换（reading_statistics_page.dart:1367-1404），首次渲染直接呈现终态。
 */

const changingValueText = new WeakMap();

export function runChangingValues(root = document, { inMs = 280, outMs = 160 } = {}) {
  if (!root) return;
  const targets = [...root.querySelectorAll('.stats-kpi .font-display-num')];
  if (prefersReducedMotion()) {
    targets.forEach((el) => changingValueText.set(el, el.textContent));
    return;
  }
  for (const el of targets) {
    const next = el.textContent;
    const prev = changingValueText.get(el);
    changingValueText.set(el, next);
    if (prev === undefined || prev === next) continue;
    // 原版 _ChangingValue：旧值 160ms easeInCubic 出 + 新值 280ms easeOutCubic 进
    el.textContent = prev;
    const out = el.animate(
      [
        { opacity: 1, transform: 'translateY(0)' },
        { opacity: 0, transform: 'translateY(-13%)' },
      ],
      { duration: outMs, easing: 'cubic-bezier(0.55, 0.06, 0.68, 0.19)', fill: 'both' }
    );
    out.finished
      .then(() => {
        out.cancel();
        el.textContent = next;
        const incoming = el.animate(
          [
            { opacity: 0, transform: 'translateY(13%)' },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          { duration: inMs, easing: 'cubic-bezier(0.33, 1, 0.68, 1)', fill: 'both' }
        );
        incoming.finished.then(() => incoming.cancel()).catch(() => {});
      })
      .catch(() => {
        el.textContent = next;
      });
  }

  // 相伴书单的进度条从 0 生长（与 KPI 同拍 520ms/40ms）
  [...root.querySelectorAll('.companion-bar i')].forEach((bar, i) => {
    const w = bar.style.width;
    if (!w) return;
    bar.style.width = '0%';
    setTimeout(() => {
      bar.style.transition = 'width 520ms cubic-bezier(.18,.72,.18,1)';
      bar.style.width = w;
    }, 40 + i * 40);
  });
}

/** 兼容旧调用点：pages.js 仍 import 该名字，语义已换成 _ChangingValue（不再从 0 假滚数）。 */
export function runCountUp(root, opts = {}) {
  runChangingValues(root, opts);
}

/* ---------------- 统计分区揭示：650ms + 会话内记忆（3.4.3） ---------------- */

const revealedStatsSections = new WeakSet();

export function runStatsSectionReveal(root = document, { durationMs = 650, selector = '[data-stats-section], .stats-section' } = {}) {
  if (!root || prefersReducedMotion()) return;
  const sections = [...root.querySelectorAll(selector)];
  if (!sections.length) return;
  sections.forEach((section, i) => {
    if (revealedStatsSections.has(section)) return;
    revealedStatsSections.add(section);
    const start = i * 0.06;
    const local = Math.min(1, start + 0.7);
    section.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 6px, 0)', clipPath: 'inset(0 0 12% 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)', clipPath: 'inset(0 0 0 0)' },
      ],
      {
        duration: durationMs,
        delay: Math.round(start * 240),
        easing: 'cubic-bezier(0.18, 0.72, 0.18, 1)',
        fill: 'both',
      }
    );
    void local;
  });
}

/* ---------------- LoadedContentSequence：列表/宫格首屏前 8 项错峰揭示 ---------------- */

export function runLoadedContentSequence(root, itemSelector = '.novel-row, .grid-tile', { durationMs = 200 } = {}) {
  if (!root || prefersReducedMotion()) return;
  const items = [...root.querySelectorAll(itemSelector)].slice(0, 8);
  if (!items.length) return;

  lockFlightInput(durationMs + 40);
  const t0 = performance.now();
  const clear = () => {
    items.forEach((el) => {
      el.style.clipPath = '';
      el.style.webkitClipPath = '';
      el.style.transform = '';
      el.style.willChange = '';
    });
    if (!flightRegistry.active) unlockFlightInput();
  };
  items.forEach((el) => {
    el.style.willChange = 'clip-path, transform';
  });

  const step = (now) => {
    const raw = clamp((now - t0) / durationMs, 0, 1);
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
    if (raw < 1) requestAnimationFrame(step);
    else clear();
  };
  requestAnimationFrame(step);
}

/* ---------------- CoverArrival：3D 书架 420ms 淡入 + 列表/详情 (-24,12)+斜切，路由门控 + WeakMap 去重 ---------------- */

const arrivedCovers = new WeakSet();

export function observeCoverArrival(root = document) {
  if (!root || prefersReducedMotion()) return;
  const imgs = root.querySelectorAll(
    'img.novel-row__cover, img.grid-tile__img'
  );
  imgs.forEach((img) => {
    if (arrivedCovers.has(img)) return;
    const src = img.getAttribute('src') || img.style?.backgroundImage || '';
    if (!src) return;
    const W = window.innerWidth || 390;
    const slant = Math.min(180, W * 0.46);
    const play = () => {
      if (arrivedCovers.has(img)) return;
      arrivedCovers.add(img);
      if (!img.isConnected || !img.animate) return;
      const anim = img.animate(
        [
          { opacity: 0 },
          { opacity: 1 },
        ],
        { duration: 150, easing: 'ease-out', fill: 'both' }
      );
      anim.finished
        .then(() => anim.cancel())
        .catch(() => {});
    };
    // 路由动画完成门控：封面飞行 / 二级页转场期间不播，避免双重动效
    const gated = () => {
      if (activePaperFlight() || document.querySelector('.subpage')?.style.transform) {
        setTimeout(gated, 120);
        return;
      }
      play();
    };
    if (img.complete && img.naturalWidth > 0) {
      play();
      return;
    }
    img.addEventListener('load', gated, { once: true });
    img.addEventListener('error', () => arrivedCovers.add(img), { once: true });
  });
}

/* ---------------- GlassMenuStretch：筛选钮锚点液态生长拉伸菜单 ---------------- */

const MENU_OVERLAY_ID = 'menuOverlayHost';
const MENU_W_FALLBACK = 248;
const MENU_H_FALLBACK = 176;

/** 顶级 Overlay 容器：index.html 静态放置，缺失时动态挂 body 兜底（FIX-P0-03）。 */
function ensureMenuOverlayHost() {
  let host = document.getElementById(MENU_OVERLAY_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = MENU_OVERLAY_ID;
    host.className = 'menu-overlay-host';
    (document.body || document.documentElement).appendChild(host);
  }
  // 定位/层叠全部内联：不依赖 app.css（P0-Visual 维护），也保证不被 .section-action-wrap 裁剪。
  host.style.cssText =
    'position:fixed;left:0;top:0;right:0;bottom:0;z-index:9000;pointer-events:none;overflow:visible;';
  return host;
}

/** 菜单玻璃模糊目标值：min(12, appearance.blur)（glass.js 把设置写进 --glass-blur）。 */
function menuBlurTarget() {
  let raw = '';
  try {
    raw = getComputedStyle(document.documentElement).getPropertyValue('--glass-blur');
  } catch {}
  const n = parseFloat(raw);
  return Math.min(12, Number.isFinite(n) ? n : 8);
}

export function createGlassMenuStretchController({ buttonEl, menuEl } = {}) {
  if (!buttonEl || !menuEl) return null;

  let progress = 0;
  let openState = false;
  let rafId = 0;
  let cachedW = MENU_W_FALLBACK;
  let cachedH = MENU_H_FALLBACK;
  let cachedAnchorW = 40;
  let cachedAnchorH = 40;
  let cachedAnchorRadius = 20;
  let cachedRadius = 28;
  let suppressClickUntil = 0;
  let pull = null;
  let portaled = false;
  let homeParent = null;
  let homeNext = null;

  let contentEl = menuEl.querySelector('.quick-menu__content');
  if (!contentEl) {
    contentEl = document.createElement('div');
    contentEl.className = 'quick-menu__content';
    while (menuEl.firstChild) contentEl.appendChild(menuEl.firstChild);
    menuEl.appendChild(contentEl);
  }
  let sourceClone = menuEl.querySelector('.quick-menu__source');
  if (!sourceClone) {
    sourceClone = document.createElement('span');
    sourceClone.className = 'quick-menu__source';
    sourceClone.setAttribute('aria-hidden', 'true');
    sourceClone.innerHTML = buttonEl.innerHTML;
    menuEl.appendChild(sourceClone);
  }

  // CSS 的 wk-menu-open / wk-menu-blur 关键帧与 JS 时钟动画的是同一批自定义属性，会互相抢占：
  // 统一交给 JS 单一时钟驱动（内联 animation:none），既保证 0 次 width/height 写，
  // 也保证「关闭」是连续 scale 收拢帧而不是原地停顿 320ms 后闪灭（FIX-P0-03）。
  menuEl.style.animation = 'none';

  const radiusOf = (el, fallback) => {
    const raw = getComputedStyle(el).borderTopLeftRadius || '';
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  };

  // 源矩形 = 触发按钮真实 bbox；目标矩形 = 面板最终布局框（CSS 固定 248×auto，r=28）。
  // 只读布局、绝不做 width/height 写入：进/退场几何全部由 transform: scale(sx, sy) 表达。
  const measure = () => {
    const btnRect = buttonEl.getBoundingClientRect();
    cachedAnchorW = btnRect.width || 40;
    cachedAnchorH = btnRect.height || 40;
    cachedAnchorRadius = radiusOf(buttonEl, 20);
    const prevHidden = menuEl.hidden;
    const prevVis = menuEl.style.visibility;
    const prevPointer = menuEl.style.pointerEvents;
    const prevSx = menuEl.style.getPropertyValue('--menu-sx');
    const prevSy = menuEl.style.getPropertyValue('--menu-sy');
    menuEl.hidden = false;
    menuEl.style.visibility = 'hidden';
    menuEl.style.pointerEvents = 'none';
    menuEl.style.setProperty('--menu-sx', '1');
    menuEl.style.setProperty('--menu-sy', '1');
    const r = menuEl.getBoundingClientRect();
    cachedW = r.width || MENU_W_FALLBACK;
    cachedH = r.height || MENU_H_FALLBACK;
    cachedRadius = radiusOf(menuEl, 28);
    if (prevSx) menuEl.style.setProperty('--menu-sx', prevSx);
    else menuEl.style.removeProperty('--menu-sx');
    if (prevSy) menuEl.style.setProperty('--menu-sy', prevSy);
    else menuEl.style.removeProperty('--menu-sy');
    menuEl.style.pointerEvents = prevPointer;
    menuEl.style.visibility = prevVis;
    menuEl.hidden = prevHidden;
  };

  /** 挂到顶级 Overlay，按触发按钮 bbox 固定定位（菜单右缘对齐按钮右缘、落在按钮下方）。 */
  const portalIn = () => {
    if (portaled && menuEl.parentElement === document.getElementById(MENU_OVERLAY_ID)) return;
    const host = ensureMenuOverlayHost();
    if (!portaled) {
      homeParent = menuEl.parentElement;
      homeNext = menuEl.nextSibling;
      portaled = true;
    }
    host.appendChild(menuEl);
    menuEl.style.position = 'fixed';
    menuEl.style.right = 'auto';
    menuEl.style.bottom = 'auto';
    menuEl.style.transformOrigin = 'top right';
    menuEl.style.zIndex = '1';
  };

  const portalOut = () => {
    if (!portaled) return;
    portaled = false;
    menuEl.style.position = '';
    menuEl.style.left = '';
    menuEl.style.top = '';
    menuEl.style.right = '';
    menuEl.style.bottom = '';
    menuEl.style.zIndex = '';
    menuEl.style.transformOrigin = '';
    menuEl.style.pointerEvents = '';
    if (homeParent?.isConnected) {
      if (homeNext?.parentElement === homeParent) homeParent.insertBefore(menuEl, homeNext);
      else homeParent.appendChild(menuEl);
    }
    homeParent = null;
    homeNext = null;
  };

  const positionMenu = () => {
    const r = buttonEl.getBoundingClientRect();
    const w = cachedW || MENU_W_FALLBACK;
    const h = cachedH || MENU_H_FALLBACK;
    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const left = clamp(r.right - w, 12, Math.max(12, vw - w - 12));
    let top = r.bottom + 6;
    if (top + h > vh - 12) top = Math.max(12, r.top - h - 6);
    menuEl.style.left = `${left.toFixed(2)}px`;
    menuEl.style.top = `${top.toFixed(2)}px`;
  };

  const applyFrame = (p) => {
    // 触发按钮 → 面板的宽/高比驱动外壳 scale（源码两条 Cubic：.18,1.10,.30,1 / .22,1.04,.32,1）；
    // 内容施加反向 scale 保持视觉字号与圆角不被拉伸；blur 0 → min(12, glassBlur)。
    const sx = Math.max(
      0.02,
      lerp(clamp(cachedAnchorW / Math.max(1, cachedW), 0.02, 1), 1, NovelMotion.MENU_W_CURVE(p))
    );
    const sy = Math.max(
      0.02,
      lerp(clamp(cachedAnchorH / Math.max(1, cachedH), 0.02, 1), 1, NovelMotion.MENU_H_CURVE(p))
    );
    menuEl.style.setProperty('--menu-sx', sx.toFixed(4));
    menuEl.style.setProperty('--menu-sy', sy.toFixed(4));
    contentEl.style.setProperty('--menu-content-sx', (1 / sx).toFixed(4));
    contentEl.style.setProperty('--menu-content-sy', (1 / sy).toFixed(4));
    contentEl.style.setProperty('--menu-content-radius', `${(cachedRadius * sx).toFixed(2)}px`);
    menuEl.style.setProperty('--menu-blur', `${(menuBlurTarget() * easeOutCubic(p)).toFixed(2)}px`);

    const menuOp = easeOutCubic(clamp((p - 0.06) / 0.28, 0, 1));
    const srcOp = 1 - easeInOutCubic(clamp(p / 0.22, 0, 1));
    contentEl.style.opacity = menuOp.toFixed(3);
    sourceClone.style.opacity = srcOp.toFixed(3);
    contentEl.style.pointerEvents = p >= 0.34 ? 'auto' : 'none';
    // 对照 GlassMenuStretchRender.hitTest：progress < .15 不接收命中。
    menuEl.style.pointerEvents = p >= 0.15 ? 'auto' : 'none';
    menuEl.style.willChange = 'transform';
  };

  const clearMenuStyles = () => {
    menuEl.style.removeProperty('--menu-sx');
    menuEl.style.removeProperty('--menu-sy');
    menuEl.style.removeProperty('--menu-blur');
    contentEl.style.removeProperty('--menu-content-sx');
    contentEl.style.removeProperty('--menu-content-sy');
    contentEl.style.removeProperty('--menu-content-radius');
    menuEl.style.transform = '';
    menuEl.style.transition = '';
    menuEl.style.willChange = '';
    menuEl.style.pointerEvents = openState ? 'auto' : '';
    contentEl.style.opacity = '';
    contentEl.style.pointerEvents = openState ? 'auto' : '';
    sourceClone.style.opacity = '0';
  };

  const hideButton = () => {
    // 只透明不夺命中：展开后触发按钮仍可再次点击关闭（原版同款），
    // 也保证“点按钮/点它所在区域外部”都能收菜单。
    buttonEl.style.opacity = '0';
  };

  const restoreButton = () => {
    buttonEl.style.opacity = '';
    buttonEl.style.pointerEvents = '';
  };

  const finishClose = () => {
    progress = 0;
    openState = false;
    menuEl.hidden = true;
    clearMenuStyles();
    menuEl.style.visibility = '';
    restoreButton();
    portalOut();
  };

  const animateTo = (targetOpen) => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    openState = targetOpen;
    if (prefersReducedMotion()) {
      progress = targetOpen ? 1 : 0;
      if (targetOpen) {
        measure();
        portalIn();
        positionMenu();
        menuEl.hidden = false;
        hideButton();
        sourceClone.innerHTML = buttonEl.innerHTML;
        clearMenuStyles();
      } else {
        finishClose();
      }
      return;
    }

    if (targetOpen) {
      if (menuEl.hidden) progress = 0;
      measure();
      portalIn();
      positionMenu();
      menuEl.hidden = false;
      hideButton();
      // 重新同步一次按钮内部的 SVG（可能刚被 archive-icons 替换）
      sourceClone.innerHTML = buttonEl.innerHTML;
    }

    const from = progress;
    const to = targetOpen ? 1 : 0;
    if (Math.abs(to - from) < 1e-4) {
      progress = to;
      if (targetOpen) {
        applyFrame(1);
        clearMenuStyles();
      } else {
        finishClose();
      }
      return;
    }
    // 进 420ms / 出 320ms；时钟线性，曲线在 applyFrame 里各自取（源码同款）。
    const total = Math.max(16, (targetOpen ? NovelMotion.ENTER : NovelMotion.EXIT) * Math.abs(to - from));
    const t0 = performance.now();

    const step = (now) => {
      const k = clamp((now - t0) / total, 0, 1);
      progress = lerp(from, to, k);
      applyFrame(progress);
      if (k < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        rafId = 0;
        progress = to;
        if (targetOpen) {
          applyFrame(1);
          clearMenuStyles();
        } else {
          finishClose();
        }
      }
    };
    rafId = requestAnimationFrame(step);
  };

  // 下拉关闭：速度 > 550px/s 或距离 > 0.24 * 面板高度（源码 GlassOverlayTransition）。
  // 只在完全展开后接管，避免和入场/按钮点击竞争。
  const pullTransform = (dy) => {
    const sx = menuEl.style.getPropertyValue('--menu-sx') || '1';
    const sy = menuEl.style.getPropertyValue('--menu-sy') || '1';
    return `translate3d(0, ${dy.toFixed(2)}px, 0) scale(${sx}, ${sy})`;
  };

  const onPullMove = (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    const now = performance.now();
    const dy = Math.max(0, e.clientY - pull.startY);
    if (!pull.dragged && dy > 6) {
      pull.dragged = true;
      menuEl.style.transition = 'none';
    }
    if (!pull.dragged) return;
    const dt = now - pull.lastT;
    if (dt > 0) pull.vel = ((e.clientY - pull.lastY) / dt) * 1000;
    pull.lastY = e.clientY;
    pull.lastT = now;
    menuEl.style.transform = pullTransform(dy);
  };

  const finishPull = (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    window.removeEventListener('pointermove', onPullMove);
    window.removeEventListener('pointerup', finishPull);
    window.removeEventListener('pointercancel', finishPull);
    const { dragged, startY, lastY, vel } = pull;
    const cancelled = e.type === 'pointercancel';
    pull = null;
    const dy = Math.max(0, lastY - startY);
    const h = cachedH || menuEl.getBoundingClientRect().height || MENU_H_FALLBACK;
    if (!cancelled && dragged && (vel > 550 || dy > h * 0.24)) {
      suppressClickUntil = performance.now() + 360;
      menuEl.style.transition = 'none';
      menuEl.style.transform = '';
      animateTo(false);
      return;
    }
    menuEl.style.transition = 'transform 320ms cubic-bezier(.2, 1.08, .34, 1)';
    menuEl.style.transform = '';
    setTimeout(() => {
      if (!pull) menuEl.style.transition = '';
    }, 340);
  };

  menuEl.addEventListener('pointerdown', (e) => {
    if (!openState || progress < 0.999 || pull) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pull = {
      id: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastT: performance.now(),
      vel: 0,
      dragged: false,
    };
    window.addEventListener('pointermove', onPullMove);
    window.addEventListener('pointerup', finishPull);
    window.addEventListener('pointercancel', finishPull);
  });

  // 下拉被判定为关闭后，浏览器仍可能派发一次 click：吞掉，避免二次触发。
  menuEl.addEventListener(
    'click',
    (e) => {
      if (performance.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  // 视口变化（旋转/键盘）时重算锚点；面板已展开则只在布局尺寸变化时重置。
  const onViewportChange = () => {
    if (!openState) return;
    positionMenu();
  };
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, true);

  return {
    get isOpen() {
      return openState;
    },
    get progress() {
      return progress;
    },
    get anchorRadius() {
      return cachedAnchorRadius;
    },
    get targetRadius() {
      return cachedRadius;
    },
    /** 验收/调试：当前测量到的面板与按钮几何。 */
    get metrics() {
      return {
        anchor: { w: cachedAnchorW, h: cachedAnchorH, radius: cachedAnchorRadius },
        panel: { w: cachedW, h: cachedH, radius: cachedRadius },
        portaled,
        overlayId: portaled ? menuEl.parentElement?.id || '' : '',
        progress,
      };
    },
    /** 调试：把进度钉在指定值（不启动时钟）。 */
    setProgress(value) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      progress = clamp(Number(value) || 0, 0, 1);
      if (progress > 0) {
        measure();
        portalIn();
        positionMenu();
        menuEl.hidden = false;
        hideButton();
      }
      applyFrame(progress);
    },
    refreshPosition: onViewportChange,
    open() {
      if (!openState) animateTo(true);
    },
    close() {
      if (openState || !menuEl.hidden) animateTo(false);
    },
    toggle() {
      animateTo(!openState);
    },
    dispose() {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      finishClose();
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    },
  };
}

/* ---------------- PaperCoverFlight：17×49 柔性纸面网格 + 两段仿射展平 + destination-out 书缝 ----------------
 * 对照 motion_ui.dart:45-681 / archive_wave.dart:1336-1360：
 *  - 全屏透明 canvas z-index 12050，优先 WebGL2 三角网格，Canvas2D 逐三角仿射降级；
 *  - 推入 1000ms / 返回 840ms；
 *  - travel(p)=easeInOutCubic(clamp((p-.12)/.46,0,1))，返程严格 1-travel(1-raw)；
 *  - 抛物线弧高 min(32, 12+dist*.075)*sin(π*travel)；
 *  - 两段仿射：depart=(p-.02)/.32 → beginPlane 展平；contact=(p-.58)/.42 → 落到 endPlane；
 *  - 网格 17 列 × 49 行（含 8px 圆角余弦细分）；
 *  - 书缝遮挡：slot>current 的顶盖+书脊+封面三面世界坐标多边形，推入 p<.12 / 返程 p>.88
 *    以 destination-out（WebGL 为 mask FBO + 乘性擦除）渐隐/渐显。
 *  - 无 boxShadow / 无扫光。
 */

const FLIGHT_Z_INDEX = 12050;
const FLIGHT_MESH_COLS = 17;
const FLIGHT_MESH_MIN_ROWS = 49;
const flightRegistry = {
  active: null,
  runs: [],
  canvases: 0,
  lastError: '',
  maskEraseFrames: 0,
  dstOutFrames: 0,
  lastCanvas2dMask: null,
};

export function activePaperFlight() {
  return flightRegistry.active;
}

function parseCssUrl(value) {
  if (!value) return '';
  const m = /url\((['"]?)([^'")]+)\1\)/.exec(value);
  return m ? m[2] : value;
}

function bboxOfPlane(plane) {
  const xs = [
    plane.ox,
    plane.ox + plane.hx,
    plane.ox + plane.vx,
    plane.ox + plane.hx + plane.vx,
  ];
  const ys = [
    plane.oy,
    plane.oy + plane.hy,
    plane.oy + plane.vy,
    plane.oy + plane.hy + plane.vy,
  ];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

/**
 * 由屏幕矩形 + 书盒斜投影矩阵反推世界坐标平面。
 * @param {object} rect 屏幕矩形（CSS px）
 * @param {Element} el 触发元素（.bk 后代用于取 matrix）
 * @param {number[]|null} localOverride 未变换布局尺寸 [w,h]；FIX-P0-02 用整张 `.bk-face`
 *   （cover × bodyH）覆盖默认的封面艺术区（artSize），让飞行终点 bbox 与 `.bk-face` 完全重合。
 */
function planeFromRect(rect, el, localOverride = null) {
  const r = {
    left: Number(rect?.left) || 0,
    top: Number(rect?.top) || 0,
    width: Number(rect?.width) || 0,
    height: Number(rect?.height) || 0,
  };
  const bk = el?.closest?.('.bk');
  const override = Array.isArray(localOverride) ? localOverride.map(Number) : null;
  const artSize =
    override && override.length === 2 && override[0] > 0 && override[1] > 0
      ? override
      : (el?.dataset?.artSize || bk?.dataset?.artSize || '').split(',').map(Number);
  const local = artSize.length === 2 && artSize[0] > 0 && artSize[1] > 0 ? artSize : null;
  if (bk && local && r.width && r.height) {
    const m = (bk.dataset.proj || '0.66,-0.3,0,1').split(',').map(Number);
    const [a, b, c, d] = m;
    const w = local[0];
    const h = local[1];
    const xs = [0, a * w, c * h, a * w + c * h];
    const ys = [0, b * w, d * h, b * w + d * h];
    const ox = r.left - Math.min(...xs);
    const oy = r.top - Math.min(...ys);
    return {
      ox,
      oy,
      hx: a * w,
      hy: b * w,
      vx: c * h,
      vy: d * h,
      matrix: m,
      local,
      aspect: w / h,
    };
  }
  return {
    ox: r.left,
    oy: r.top,
    hx: r.width,
    hy: 0,
    vx: 0,
    vy: r.height,
    matrix: [1, 0, 0, 1],
    local: [r.width, r.height],
    aspect: r.width / Math.max(1, r.height),
  };
}

function lerpPlane(a, b, t) {
  return {
    ox: lerp(a.ox, b.ox, t),
    oy: lerp(a.oy, b.oy, t),
    hx: lerp(a.hx, b.hx, t),
    hy: lerp(a.hy, b.hy, t),
    vx: lerp(a.vx, b.vx, t),
    vy: lerp(a.vy, b.vy, t),
  };
}

function normalizePlane(plane, box) {
  if (!box.width || !box.height) return { ox: 0, oy: 0, hx: 1, hy: 0, vx: 0, vy: 1 };
  return {
    ox: (plane.ox - box.left) / box.width,
    oy: (plane.oy - box.top) / box.height,
    hx: plane.hx / box.width,
    hy: plane.hy / box.height,
    vx: plane.vx / box.width,
    vy: plane.vy / box.height,
  };
}

const IDENTITY_PLANE = { ox: 0, oy: 0, hx: 1, hy: 0, vx: 0, vy: 1 };

function composePlane(box, norm) {
  return {
    ox: box.left + box.width * norm.ox,
    oy: box.top + box.height * norm.oy,
    hx: box.width * norm.hx,
    hy: box.height * norm.hy,
    vx: box.width * norm.vx,
    vy: box.height * norm.vy,
  };
}

function planePoint(plane, u, v) {
  return [plane.ox + plane.hx * u + plane.vx * v, plane.oy + plane.hy * u + plane.vy * v];
}

function flightTravel(progress) {
  return easeOutCubic(clamp(progress, 0, 1));
}

function flightSmooth(v) {
  const x = clamp(v, 0, 1);
  return x * x * (3 - 2 * x);
}

/** 单段平滑飞行姿态：全程一段式贴合，落位前彻底归零避免二次缩放定位 */
function flightPose(progress) {
  const p = clamp(progress, 0, 1);
  const env = p >= 0.88 ? 0 : Math.sin(Math.PI * clamp(p / 0.88, 0, 1));
  const depthAt = (row) => {
    if (env <= 0.0001) return 0;
    const v = clamp(row, 0, 1);
    return env * (8 + 4 * Math.sin(v * Math.PI));
  };
  return {
    progress: p,
    depthAt,
    lift: 10 * env,
    roll: -0.022 * env,
  };
}

/** 17 列 × 49 行网格（33 均匀行 + 上下 8px 圆角余弦细分各 8 行） */
function buildFlightMesh(faceW, faceH, cornerPx = 12) {
  const radiusY = clamp(cornerPx / Math.max(1, faceH), 0, 0.5);
  const radiusX = clamp(cornerPx / Math.max(1, faceW), 0, 0.5);
  const rowSet = new Set();
  for (let i = 0; i <= 32; i += 1) rowSet.add(i / 32);
  for (let i = 1; i <= 8; i += 1) {
    const v = radiusY * (1 - Math.cos((i / 8) * Math.PI * 0.5));
    rowSet.add(v);
    rowSet.add(1 - v);
  }
  const rows = [...rowSet].sort((a, b) => a - b);
  const cols = FLIGHT_MESH_COLS;
  const uvs = new Float32Array(rows.length * cols * 2);
  for (let r = 0; r < rows.length; r += 1) {
    const v = rows[r];
    const corner = Math.min(v, 1 - v) / radiusY;
    const inset =
      corner >= 1
        ? 0
        : radiusX * (1 - Math.sqrt(Math.max(0, 1 - (1 - corner) * (1 - corner))));
    for (let c = 0; c < cols; c += 1) {
      const u = inset + (1 - 2 * inset) * (c / (cols - 1));
      const idx = (r * cols + c) * 2;
      uvs[idx] = u;
      uvs[idx + 1] = v;
    }
  }
  const indices = new Uint16Array((rows.length - 1) * (cols - 1) * 6);
  let t = 0;
  for (let r = 0; r < rows.length - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const topLeft = r * cols + c;
      const bottomLeft = topLeft + cols;
      indices[t++] = topLeft;
      indices[t++] = bottomLeft;
      indices[t++] = topLeft + 1;
      indices[t++] = topLeft + 1;
      indices[t++] = bottomLeft;
      indices[t++] = bottomLeft + 1;
    }
  }
  return {
    rows: rows.length,
    cols,
    uvs,
    indices,
    vertexCount: rows.length * cols,
    triangleCount: indices.length / 3,
  };
}

/* ---------------- 书缝遮挡：slot>current 的三面世界坐标多边形 ---------------- */

/**
 * 书缝遮挡：slot>current 的三面世界坐标多边形。
 * @param {Element} fromEl 触发元素
 * @param {object} beginPlane 飞行起点平面
 * @param {number[]} anchor 平面原点在书盒内的局部偏移 [lx,ly]：
 *   封面艺术区（.bk-art-box）= [10,25]（历史默认值）；整张 `.bk-face` = [0,0]（FIX-P0-02）。
 */
function collectShelfOcclusion(fromEl, beginPlane, anchor = [10, 25]) {
  const bk = fromEl?.closest?.('.bk');
  const stageEl = fromEl?.closest?.('.shelf-stage');
  if (!bk || !stageEl) return null;
  let g = {};
  try {
    g = JSON.parse(stageEl.dataset.geom || '{}');
  } catch {
    return null;
  }
  const spine = Number(g.spine) || 0;
  const cover = Number(g.cover) || 0;
  const bodyH = Number(g.bodyH) || 0;
  const depth = Number(g.depth) || cover * 0.3;
  if (!spine || !cover || !bodyH) return null;
  const slot = Number(bk.dataset.slot);
  const fromX = Number(bk.dataset.x);
  const fromY = Number(bk.dataset.y);
  if (!Number.isFinite(fromX) || !Number.isFinite(fromY)) return null;
  const [a, b, c, d] = (bk.dataset.proj || '0.66,-0.3,0,1').split(',').map(Number);
  const ax = Number(anchor?.[0]) || 0;
  const ay = Number(anchor?.[1]) || 0;
  const localOx = fromX + spine + a * ax + c * ay;
  const localOy = fromY + spine * 0.1 + b * ax + d * ay;
  const delta = { x: beginPlane.ox - localOx, y: beginPlane.oy - localOy };

  const polys = [];
  const capW = cover * 0.66;
  stageEl.querySelectorAll('.bk').forEach((node) => {
    const s = Number(node.dataset.slot);
    if (!(s > slot)) return;
    if (node.style.visibility === 'hidden') return;
    const x = Number(node.dataset.x);
    const y = Number(node.dataset.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const baseX = x + delta.x;
    const baseY = y + delta.y;
    // 顶盖
    polys.push([
      [baseX, baseY],
      [baseX + spine, baseY + spine * 0.1],
      [baseX + spine + capW, baseY + spine * 0.1 - depth],
      [baseX + capW, baseY - depth],
    ]);
    // 书脊
    polys.push([
      [baseX, baseY],
      [baseX + spine, baseY + spine * 0.1],
      [baseX + spine, baseY + spine * 0.1 + bodyH],
      [baseX, baseY + bodyH],
    ]);
    // 封面
    polys.push([
      [baseX + spine, baseY + spine * 0.1],
      [baseX + spine + a * cover, baseY + spine * 0.1 + b * cover],
      [baseX + spine + a * cover, baseY + spine * 0.1 + b * cover + bodyH],
      [baseX + spine, baseY + spine * 0.1 + bodyH],
    ]);
  });
  if (!polys.length) return null;
  return { polys, slot, delta, count: polys.length };
}

/* ---------------- 渲染器：WebGL2 三角网格（首选） ---------------- */

function createWebGLFlightRenderer(canvas) {
  let gl = null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
  } catch {
    gl = null;
  }
  if (!gl) return null;

  const VS = `#version 300 es
  in vec2 aPos;
  in vec2 aUV;
  out vec2 vUV;
  void main() {
    vUV = aUV;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }`;
  const FS = `#version 300 es
  precision mediump float;
  in vec2 vUV;
  out vec4 outColor;
  uniform sampler2D uTex;
  uniform sampler2D uMask;
  uniform vec2 uRes;
  uniform vec2 uUVOffset;
  uniform vec2 uUVScale;
  uniform vec3 uBacking;
  uniform float uErase;
  void main() {
    vec4 tex = texture(uTex, uUVOffset + vUV * uUVScale);
    vec3 rgb = mix(uBacking, tex.rgb, tex.a);
    float m = texture(uMask, gl_FragCoord.xy / uRes).r;
    float a = 1.0 - m * uErase;
    outColor = vec4(rgb * a, a);
  }`;
  const MASK_FS = `#version 300 es
  precision mediump float;
  out vec4 outColor;
  void main() { outColor = vec4(1.0); }`;

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) || 'shader compile failed';
      gl.deleteShader(sh);
      throw new Error(log);
    }
    return sh;
  };
  const program = (vsSrc, fsSrc) => {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(p) || 'link failed');
    }
    return p;
  };

  let mainProg;
  let maskProg;
  try {
    mainProg = program(VS, FS);
    maskProg = program(VS, MASK_FS);
  } catch (err) {
    flightRegistry.lastError = String(err?.message || err);
    return null;
  }

  const mainLoc = {
    aPos: gl.getAttribLocation(mainProg, 'aPos'),
    aUV: gl.getAttribLocation(mainProg, 'aUV'),
    uTex: gl.getUniformLocation(mainProg, 'uTex'),
    uMask: gl.getUniformLocation(mainProg, 'uMask'),
    uRes: gl.getUniformLocation(mainProg, 'uRes'),
    uUVOffset: gl.getUniformLocation(mainProg, 'uUVOffset'),
    uUVScale: gl.getUniformLocation(mainProg, 'uUVScale'),
    uBacking: gl.getUniformLocation(mainProg, 'uBacking'),
    uErase: gl.getUniformLocation(mainProg, 'uErase'),
  };
  const maskLoc = { aPos: gl.getAttribLocation(maskProg, 'aPos') };

  const mainVao = gl.createVertexArray();
  const posBuf = gl.createBuffer();
  const uvBuf = gl.createBuffer();
  const idxBuf = gl.createBuffer();
  gl.bindVertexArray(mainVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.enableVertexAttribArray(mainLoc.aPos);
  gl.vertexAttribPointer(mainLoc.aPos, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
  gl.enableVertexAttribArray(mainLoc.aUV);
  gl.vertexAttribPointer(mainLoc.aUV, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
  gl.bindVertexArray(null);

  const maskVao = gl.createVertexArray();
  const maskBuf = gl.createBuffer();
  gl.bindVertexArray(maskVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, maskBuf);
  gl.enableVertexAttribArray(maskLoc.aPos);
  gl.vertexAttribPointer(maskLoc.aPos, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  const tex = gl.createTexture();
  const maskTex = gl.createTexture();
  const fbo = gl.createFramebuffer();
  let texW = 0;
  let texH = 0;
  let srcW = 1;
  let srcH = 1;

  const uploadTexture = (source, flipY = false) => {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    srcW = source.width || 1;
    srcH = source.height || 1;
  };

  const ensureMaskTarget = (w, h) => {
    if (texW === w && texH === h) return;
    texW = w;
    texH = h;
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  return {
    kind: 'webgl2',
    uploadTexture,
    get srcSize() {
      return [srcW, srcH];
    },
    draw({ clipPositions, indices, maskClipPositions, erase, backing, deviceW, deviceH }) {
      ensureMaskTarget(deviceW, deviceH);
      if (erase > 0.0001 && maskClipPositions && maskClipPositions.length >= 6) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, deviceW, deviceH);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.MAX);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.useProgram(maskProg);
        gl.bindVertexArray(maskVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, maskBuf);
        gl.bufferData(gl.ARRAY_BUFFER, maskClipPositions, gl.DYNAMIC_DRAW);
        const count = maskClipPositions.length / 2;
        gl.drawArrays(gl.TRIANGLES, 0, count);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        flightRegistry.maskEraseFrames += 1;
        flightRegistry.dstOutFrames += 1;
      }
      gl.viewport(0, 0, deviceW, deviceH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(mainProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, maskTex);
      gl.uniform1i(mainLoc.uTex, 0);
      gl.uniform1i(mainLoc.uMask, 1);
      gl.uniform2f(mainLoc.uRes, deviceW, deviceH);
      gl.uniform2f(mainLoc.uUVOffset, this._uvOffset?.[0] ?? 0, this._uvOffset?.[1] ?? 0);
      gl.uniform2f(mainLoc.uUVScale, this._uvScale?.[0] ?? 1, this._uvScale?.[1] ?? 1);
      gl.uniform3f(mainLoc.uBacking, backing[0], backing[1], backing[2]);
      gl.uniform1f(mainLoc.uErase, erase > 0.0001 ? erase : 0);
      gl.bindVertexArray(mainVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, clipPositions, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this._uv || new Float32Array(0), gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
      gl.bindVertexArray(null);
    },
    setUV(uv, offset, scale) {
      this._uv = uv;
      this._uvOffset = offset || [0, 0];
      this._uvScale = scale || [1, 1];
    },
    dispose() {
      try {
        gl.deleteBuffer(posBuf);
        gl.deleteBuffer(uvBuf);
        gl.deleteBuffer(idxBuf);
        gl.deleteBuffer(maskBuf);
        gl.deleteTexture(tex);
        gl.deleteTexture(maskTex);
        gl.deleteFramebuffer(fbo);
        gl.deleteVertexArray(mainVao);
        gl.deleteVertexArray(maskVao);
        gl.deleteProgram(mainProg);
        gl.deleteProgram(maskProg);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {}
    },
  };
}

/* ---------------- 渲染器：Canvas2D 逐三角仿射（降级） ---------------- */

function createCanvas2DFlightRenderer(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  let image = null;
  let src = { x: 0, y: 0, w: 1, h: 1 };
  let crop = { offset: [0, 0], scale: [1, 1] };
  const applyCrop = () => {
    if (!image) return;
    const iw = image.width || 1;
    const ih = image.height || 1;
    src = {
      x: iw * (crop.offset?.[0] || 0),
      y: ih * (crop.offset?.[1] || 0),
      w: iw * (crop.scale?.[0] || 1),
      h: ih * (crop.scale?.[1] || 1),
    };
  };
  return {
    kind: 'canvas2d',
    uploadTexture(source) {
      image = source;
      applyCrop();
    },
    get srcSize() {
      return [src.w, src.h];
    },
    setUV(uv, offset, scale) {
      crop = { offset: offset || [0, 0], scale: scale || [1, 1] };
      applyCrop();
    },
    draw({ canvas2d, erase, polys, dpr = 1 }) {
      const { width, height, triangleDraws } = canvas2d;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (!image) return;
      for (const tri of triangleDraws) drawImageTriangle2D(ctx, image, src, tri);
      if (erase > 0.0001 && polys?.length) {
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.globalAlpha = clamp(erase, 0, 1);
        // FIX-P0-02：遮挡多边形是 CSS 像素，画布是设备像素；不乘 dpr 会让
        // 擦除区域缩到左上角 1/dpr（高分屏书缝遮挡错位）。
        const scale = Number(dpr) > 0 ? Number(dpr) : 1;
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.fillStyle = '#000';
        ctx.beginPath();
        for (const poly of polys) {
          poly.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
          ctx.closePath();
        }
        ctx.fill();
        // 验收探针：多边形按 dpr 缩放到设备像素后绘制（a/d 必须等于 dpr）。
        const m = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
        flightRegistry.lastCanvas2dMask = {
          dpr: scale,
          a: m?.a ?? null,
          d: m?.d ?? null,
          polys: polys.length,
          firstVertex: polys[0]?.[0] ? [polys[0][0][0], polys[0][0][1]] : null,
          deviceW: width,
          deviceH: height,
        };
        ctx.restore();
        flightRegistry.maskEraseFrames += 1;
        flightRegistry.dstOutFrames += 1;
      }
    },
    dispose() {
      image = null;
    },
  };
}

function drawImageTriangle2D(ctx, img, src, tri) {
  const [[d0x, d0y], [d1x, d1y], [d2x, d2y]] = tri.dest;
  const u0 = src.x + src.w * tri.uv[0];
  const v0 = src.y + src.h * tri.uv[1];
  const u1 = src.x + src.w * tri.uv[2];
  const v1 = src.y + src.h * tri.uv[3];
  const u2 = src.x + src.w * tri.uv[4];
  const v2 = src.y + src.h * tri.uv[5];
  const den = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
  if (Math.abs(den) < 1e-8) return;
  const a = ((d1x - d0x) * (v2 - v0) - (d2x - d0x) * (v1 - v0)) / den;
  const b = ((d1y - d0y) * (v2 - v0) - (d2y - d0y) * (v1 - v0)) / den;
  const c = ((d2x - d0x) * (u1 - u0) - (d1x - d0x) * (u2 - u0)) / den;
  const d = ((d2y - d0y) * (u1 - u0) - (d1y - d0y) * (u2 - u0)) / den;
  const e = d0x - a * u0 - c * v0;
  const f = d0y - b * u0 - d * v0;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(d0x, d0y);
  ctx.lineTo(d1x, d1y);
  ctx.lineTo(d2x, d2y);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

/* ---------------- 纸面纹理 ---------------- */

function coverCrop(sw, sh, targetAspect) {
  const ta = targetAspect > 0 ? targetAspect : sw / Math.max(1, sh);
  let cw = sw;
  let ch = sh;
  if (sw / Math.max(1, sh) > ta) cw = sh * ta;
  else ch = sw / ta;
  return {
    offset: [(sw - cw) / 2 / sw, (sh - ch) / 2 / sh],
    scale: [cw / sw, ch / sh],
  };
}

function loadFlightImage(url) {
  return new Promise((resolve) => {
    if (!url) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function buildFallbackCard(title, author, width, height) {
  const c = document.createElement('canvas');
  c.width = Math.max(2, Math.round(width));
  c.height = Math.max(2, Math.round(height));
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  // FIX-P0-12：飞行纹理与 `.wk-accent-card` 同一套底色（--wk-cover-accent），
  // 不再是旧的 --wk-primary，避免无封面书起飞时出现一块主题色纸面。
  const rootStyle = getComputedStyle(document.documentElement);
  const accent =
    rootStyle.getPropertyValue('--wk-cover-accent').trim() ||
    rootStyle.getPropertyValue('--wk-primary').trim() ||
    '#202020';
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, c.width, c.height);
  const pad = c.width * 0.11;
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  const fontSize = Math.max(10, c.width * 0.16);
  ctx.font = `700 ${fontSize}px "Noto Serif SC", serif`;
  const chars = Array.from(title || '无题');
  const perLine = Math.max(2, Math.floor((c.width - pad * 2) / fontSize));
  const lines = [];
  for (let i = 0; i < chars.length && lines.length < 3; i += perLine) {
    lines.push(chars.slice(i, i + perLine).join(''));
  }
  if (Array.from(title || '').length > perLine * 3) {
    const last = lines[2] || '';
    lines[2] = last.slice(0, Math.max(1, last.length - 1)) + '…';
  }
  let y = c.height - pad;
  if (author) {
    const authorSize = Math.max(8, c.width * 0.085);
    ctx.font = `500 ${authorSize}px "Noto Sans SC", sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.fillText(author, pad, y);
    y -= authorSize + 8;
  }
  ctx.fillStyle = '#fff';
  ctx.font = `700 ${fontSize}px "Noto Serif SC", serif`;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    ctx.fillText(lines[i], pad, y);
    y -= fontSize * 1.25;
  }
  return c;
}

/* ---------------- 主流程 ---------------- */

const flightSurface = { canvas: null, renderer: null, requestedKind: '', deviceW: 0, deviceH: 0, flights: 0 };

/** 单例飞行画布：shader 只编译一次，之后每次飞行只换纹理；避免首帧 50ms 编译长帧。 */
function ensureFlightSurface(deviceW = 2, deviceH = 2) {
  const requested =
    typeof window !== 'undefined' ? window.__wkFlightForceRenderer || '' : '';
  if (flightSurface.canvas && flightSurface.requestedKind !== requested) {
    try {
      flightSurface.renderer?.dispose();
    } catch {}
    flightSurface.canvas.remove();
    flightSurface.canvas = null;
    flightSurface.renderer = null;
  }
  if (!flightSurface.canvas) {
    const canvas = document.createElement('canvas');
    canvas.className = 'paper-flight-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = `position:fixed;inset:0;width:100%;height:100%;z-index:${FLIGHT_Z_INDEX};pointer-events:none;background:transparent;visibility:hidden;opacity:0;`;
    document.body.appendChild(canvas);
    flightRegistry.canvases += 1;
    flightSurface.requestedKind = requested;
    flightSurface.canvas = canvas;
    flightSurface.renderer =
      requested === 'canvas2d' ? null : createWebGLFlightRenderer(canvas);
    if (!flightSurface.renderer) flightSurface.renderer = createCanvas2DFlightRenderer(canvas);
    if (!flightSurface.renderer) {
      canvas.remove();
      flightSurface.canvas = null;
      return null;
    }
    flightSurface.deviceW = 0;
    flightSurface.deviceH = 0;
  }
  const canvas = flightSurface.canvas;
  if (flightSurface.deviceW !== deviceW || flightSurface.deviceH !== deviceH) {
    canvas.width = deviceW;
    canvas.height = deviceH;
    flightSurface.deviceW = deviceW;
    flightSurface.deviceH = deviceH;
  }
  canvas.style.opacity = '1';
  return flightSurface;
}

const flightLockState = { active: false, timer: 0 };
const FLIGHT_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar']);
function preventFlightScroll(e) {
  if (e && e.cancelable) e.preventDefault();
}
function preventFlightKeyScroll(e) {
  if (e && FLIGHT_SCROLL_KEYS.has(e.key) && e.cancelable) e.preventDefault();
}
export function lockFlightInput(maxMs = 800) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (flightLockState.timer) clearTimeout(flightLockState.timer);
  if (!flightLockState.active) {
    flightLockState.active = true;
    document.documentElement.classList.add('is-flight-locked');
    window.addEventListener('wheel', preventFlightScroll, { passive: false, capture: true });
    window.addEventListener('touchmove', preventFlightScroll, { passive: false, capture: true });
    window.addEventListener('keydown', preventFlightKeyScroll, { passive: false, capture: true });
  }
  flightLockState.timer = setTimeout(unlockFlightInput, Math.max(300, maxMs + 180));
}
export function cancelActivePaperFlight() {
  const active = flightRegistry.active;
  if (active && typeof active.cancel === 'function') {
    try {
      active.cancel();
    } catch {}
  }
  flightRegistry.active = null;
  unlockFlightInput();
}

export function unlockFlightInput() {
  if (flightLockState.timer) {
    clearTimeout(flightLockState.timer);
    flightLockState.timer = 0;
  }
  if (!flightLockState.active) return;
  flightLockState.active = false;
  if (typeof document !== 'undefined') document.documentElement.classList.remove('is-flight-locked');
  if (typeof window !== 'undefined') {
    window.removeEventListener('wheel', preventFlightScroll, { capture: true });
    window.removeEventListener('touchmove', preventFlightScroll, { capture: true });
    window.removeEventListener('keydown', preventFlightKeyScroll, { capture: true });
  }
}

export function runPaperCoverFlight({
  fromEl = null,
  toEl = null,
  fromRect = null,
  toRect = null,
  fromLocal = null,
  toLocal = null,
  fromAnchor = null,
  toAnchor = null,
  previewData = null,
  reverse = false,
  fromSlanted = false,
  interactive = false,
  interactiveOffset = null,
  onDone = null,
} = {}) {
  if (typeof document === 'undefined') return null;
  if (prefersReducedMotion()) {
    onDone?.();
    return null;
  }
  const srcRect = fromRect || fromEl?.getBoundingClientRect();
  const dstRect = toRect || toEl?.getBoundingClientRect();
  if (!srcRect?.width || !srcRect?.height || !dstRect?.width || !dstRect?.height) {
    onDone?.();
    return null;
  }
  if (flightRegistry.active) {
    // 同一时刻只允许一段纸面飞行
    flightRegistry.active.cancel();
  }

  const beginPlane = reverse
    ? planeFromRect(srcRect, fromEl, fromLocal)
    : fromSlanted || fromEl?.closest?.('.bk')
      ? planeFromRect(srcRect, fromEl, fromLocal)
      : planeFromRect(srcRect, null);
  let endPlane = reverse
    ? planeFromRect(dstRect, toEl, toLocal)
    : planeFromRect(dstRect, null, toLocal);

  function resolveLiveDstRect() {
    if (reverse || !toEl || !toEl.isConnected) return null;
    const r = toEl.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    let tx = 0;
    let ty = 0;
    const hostPage = toEl.closest?.('.subpage');
    if (hostPage) {
      try {
        const t = getComputedStyle(hostPage).transform;
        if (t && t !== 'none') {
          const m = new DOMMatrixReadOnly(t);
          tx = m.m41 || 0;
          ty = m.m42 || 0;
        }
      } catch {}
    }
    return { left: r.left - tx, top: r.top - ty, width: r.width, height: r.height };
  }

  const targetW = reverse ? srcRect.width : dstRect.width;
  const targetH = reverse ? srcRect.height : dstRect.height;
  const mesh = buildFlightMesh(targetW || beginPlane.local?.[0] || srcRect.width, targetH || beginPlane.local?.[1] || srcRect.height, 12);
  // 返程时书缝遮挡来自目标书架（toEl），推入时来自被点击的书（fromEl）
  const occlusionSourceEl = reverse ? toEl : fromEl;
  const occlusionPlane = reverse ? endPlane : beginPlane;
  const occlusionAnchor = (reverse ? toAnchor : fromAnchor) || [10, 25];
  const occlusion = collectShelfOcclusion(occlusionSourceEl, occlusionPlane, occlusionAnchor);
  const durationMs = reverse ? NovelMotion.COVER_RETURN : NovelMotion.COVER_FLIGHT;
  const backing = [32 / 255, 32 / 255, 32 / 255];

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = document.documentElement.clientWidth || window.innerWidth || 390;
  const cssH = document.documentElement.clientHeight || window.innerHeight || 844;
  const deviceW = Math.max(2, Math.round(cssW * dpr));
  const deviceH = Math.max(2, Math.round(cssH * dpr));
  const surface = ensureFlightSurface(deviceW, deviceH);
  if (!surface) {
    flightRegistry.lastError = flightRegistry.lastError || 'no 2d/webgl2 context';
    onDone?.();
    return null;
  }
  const canvas = surface.canvas;
  const renderer = surface.renderer;
  // 0.7.4：等封面纹理就绪并启动时钟后再显示画布，避免加载等待计入可见时长（对齐 ~1000ms）
  canvas.style.visibility = 'hidden';
  surface.flights += 1;

  const run = {
    kind: reverse ? 'return' : 'push',
    durationMs,
    renderer: renderer.kind,
    mesh: { cols: mesh.cols, rows: mesh.rows, triangles: mesh.triangleCount },
    dstOut: !!occlusion,
    occlusionPolys: occlusion?.polys.length || 0,
    frames: [],
    startedAt: performance.now(),
    fromSlanted: !!fromSlanted,
    interactive: !!interactive,
    boxShadow: '',
    // 验收用：起点/终点平面 bbox 与局部尺寸（不含 .app 视差补偿，补偿后的 toRect 才是目标）
    srcRect: { left: srcRect.left, top: srcRect.top, width: srcRect.width, height: srcRect.height },
    dstRect: { left: dstRect.left, top: dstRect.top, width: dstRect.width, height: dstRect.height },
    fromLocal: beginPlane.local || null,
    toLocal: endPlane.local || null,
    eraseAxis: reverse ? 'tail(>0.88)' : 'head(<0.12)',
    dpr,
  };
  flightRegistry.runs.unshift(run);
  if (flightRegistry.runs.length > 4) flightRegistry.runs.pop();

  const clampRaw = (v) => clamp(v, 0, 1);
  let raw = 0;
  let raf = 0;
  let finished = false;
  let imageReady = false;
  let texture = null;
  let sourceAspect = beginPlane.aspect || 1;

  const controller = {
    get kind() {
      return run.kind;
    },
    get progress() {
      return raw;
    },
    get returning() {
      return reverse;
    },
    get renderer() {
      return renderer.kind;
    },
    get run() {
      return run;
    },
    setProgress(value) {
      if (finished) return;
      raw = clampRaw(value);
      drawFrame(performance.now());
    },
    finish() {
      if (finished) return;
      if (interactive) {
        const from = raw;
        const startAt = performance.now();
        const ms = Math.max(120, Math.min(260, durationMs * (1 - from)));
        const step = (now) => {
          const t = clamp((now - startAt) / ms, 0, 1);
          raw = from + (1 - from) * easeOutCubic(t);
          drawFrame(now);
          if (t < 1) raf = requestAnimationFrame(step);
          else complete();
        };
        raf = requestAnimationFrame(step);
        return;
      }
      raw = 1;
      drawFrame(performance.now());
      complete();
    },
    cancel() {
      if (finished) return;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      const from = raw;
      const startAt = performance.now();
      const ms = interactive ? Math.max(90, 220 * from) : 0;
      if (ms <= 0) {
        cleanup();
        onDone?.();
        return;
      }
      const step = (now) => {
        const t = clamp((now - startAt) / ms, 0, 1);
        raw = from * (1 - easeOutCubic(t));
        drawFrame(now);
        if (t < 1) raf = requestAnimationFrame(step);
        else {
          cleanup();
          onDone?.();
        }
      };
      raf = requestAnimationFrame(step);
    },
  };

  function complete() {
    if (finished) return;
    finished = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    run.endedAt = performance.now();
    run.elapsedMs = +(run.endedAt - run.startedAt).toFixed(1);
    run.frameCount = run.frames.length;
    run.maxFrameMs = run.frames.reduce((m, f) => Math.max(m, f.dt || 0), 0);
    if (!reverse && toEl && toEl.isConnected) {
      const tr = toEl.getBoundingClientRect();
      const eb = bboxOfPlane(endPlane);
      run.finalLandingDelta = {
        dx: +(eb.left - tr.left).toFixed(2),
        dy: +(eb.top - tr.top).toFixed(2),
        dw: +(eb.width - tr.width).toFixed(2),
        dh: +(eb.height - tr.height).toFixed(2),
      };
    }
    cleanup();
    if (flightRegistry.active === controller) flightRegistry.active = null;
    onDone?.();
  }

  function cleanup() {
    finished = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (toEl && toEl.style) toEl.style.visibility = '';
    if (fromEl && fromEl.style) fromEl.style.visibility = '';
    requestAnimationFrame(() => {
      if (flightRegistry.active === controller || !flightRegistry.active) {
        canvas.style.visibility = 'hidden';
      }
    });
    if (flightRegistry.active === controller) flightRegistry.active = null;
    unlockFlightInput();
  }

  function rectAt(travelT) {
    const a = bboxOfPlane(beginPlane);
    const b = bboxOfPlane(endPlane);
    const dist = Math.hypot(
      b.left + b.width / 2 - (a.left + a.width / 2),
      b.top + b.height / 2 - (a.top + a.height / 2)
    );
    const arc = Math.min(32, 12 + dist * 0.075) * Math.sin(Math.PI * travelT);
    const cx = lerp(a.left + a.width / 2, b.left + b.width / 2, travelT);
    const cy = lerp(a.top + a.height / 2, b.top + b.height / 2, travelT) - arc;
    const width = lerp(a.width, b.width, travelT);
    const height = lerp(a.height, b.height, travelT);
    return { cx, cy, width, height, arc, left: cx - width / 2, top: cy - height / 2 };
  }

  function screenPlane(progress, travelT) {
    const boxA = bboxOfPlane(beginPlane);
    const boxB = bboxOfPlane(endPlane);
    const normA = normalizePlane(beginPlane, boxA);
    const normB = normalizePlane(endPlane, boxB);
    const depart = easeOutCubic(clamp(progress / 0.45, 0, 1));
    const contact = easeOutCubic(clamp((progress - 0.35) / 0.65, 0, 1));
    const dist = Math.hypot(
      boxB.left + boxB.width / 2 - (boxA.left + boxA.width / 2),
      boxB.top + boxB.height / 2 - (boxA.top + boxA.height / 2)
    );
    const arc = Math.min(32, 12 + dist * 0.075) * Math.sin(Math.PI * travelT);
    const width = lerp(boxA.width, boxB.width, travelT);
    const height = lerp(boxA.height, boxB.height, travelT);
    const cx = lerp(boxA.left + boxA.width / 2, boxB.left + boxB.width / 2, travelT);
    const cy = lerp(boxA.top + boxA.height / 2, boxB.top + boxB.height / 2, travelT) - arc;
    const rect = { left: cx - width / 2, top: cy - height / 2, width, height, cx, cy, arc };
    const norm = lerpPlane(lerpPlane(normA, IDENTITY_PLANE, depart), normB, contact);
    return { plane: composePlane(rect, norm), rect, norm, depart, contact };
  }

  function eraseAlpha(progress) {
    if (!occlusion) return 0;
    // FIX-P0-02：严格按方向擦除——推入只在起飞段（p<0.12）用书架多边形挖空目标封面，
    // 返程只在落位段（p>0.88）擦回；其余阶段一律 0，避免「返程刚起飞就擦掉封面」。
    if (!reverse) {
      if (progress < 0.12) return 1 - easeInOutCubic(clamp(progress / 0.12, 0, 1));
      return 0;
    }
    if (progress > 0.88) return easeInOutCubic(clamp((progress - 0.88) / 0.12, 0, 1));
    return 0;
  }

  function drawFrame(now) {
    if (finished || !imageReady) return;
    const __drawStart = performance.now();
    const liveDst = resolveLiveDstRect();
    if (liveDst) {
      endPlane = planeFromRect(liveDst, null, reverse ? toLocal : null);
      run.dstRect = liveDst;
      if (texture && !reverse && liveDst.width > 0 && liveDst.height > 0) {
        const liveAspect = liveDst.width / liveDst.height;
        const crop = coverCrop(texture.width || 1, texture.height || 1, liveAspect);
        renderer.setUV(mesh.uvs, crop.offset, crop.scale);
      }
    }
    const progress = clampRaw(raw);
    const pose = flightPose(progress);
    const travelT = reverse
      ? 1 - flightTravel(1 - progress)
      : flightTravel(progress);
    const { plane, rect, depart, contact } = screenPlane(progress, travelT);
    const erase = eraseAlpha(progress);
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const cos = Math.cos(pose.roll);
    const sin = Math.sin(pose.roll);
    const offsetX = interactive && typeof interactiveOffset === 'function'
      ? Number(interactiveOffset(progress)) || 0
      : 0;
    const clipPositions = new Float32Array(mesh.vertexCount * 2);
    const triangleDraws = renderer.kind === 'canvas2d' ? [] : null;
    const uv = mesh.uvs;
    const screen = mesh.__screen || (mesh.__screen = new Float32Array(mesh.vertexCount * 2));
    for (let i = 0; i < mesh.vertexCount; i += 1) {
      const u = uv[i * 2];
      const v = uv[i * 2 + 1];
      const scale = 300 / (300 - pose.depthAt(v, u));
      const su = 0.5 + (u - 0.5) * scale;
      const sv = 0.5 + (v - 0.5) * scale;
      const [px, py] = planePoint(plane, su, sv);
      const ox = px - cx;
      const oy = py - cy;
      const rx = cx + ox * cos - oy * sin + offsetX;
      const ry = cy - pose.lift + ox * sin + oy * cos;
      const dx = rx * dpr;
      const dy = ry * dpr;
      clipPositions[i * 2] = (dx / deviceW) * 2 - 1;
      clipPositions[i * 2 + 1] = 1 - (dy / deviceH) * 2;
      screen[i * 2] = dx;
      screen[i * 2 + 1] = dy;
    }
    if (triangleDraws) {
      const idx = mesh.indices;
      for (let t = 0; t < idx.length; t += 3) {
        const i0 = idx[t];
        const i1 = idx[t + 1];
        const i2 = idx[t + 2];
        triangleDraws.push({
          dest: [
            [screen[i0 * 2], screen[i0 * 2 + 1]],
            [screen[i1 * 2], screen[i1 * 2 + 1]],
            [screen[i2 * 2], screen[i2 * 2 + 1]],
          ],
          uv: [uv[i0 * 2], uv[i0 * 2 + 1], uv[i1 * 2], uv[i1 * 2 + 1], uv[i2 * 2], uv[i2 * 2 + 1]],
        });
      }
    }
    const maskClip = [];
    if (occlusion && erase > 0.0001) {
      for (const poly of occlusion.polys) {
        for (let i = 0; i + 2 < poly.length; i += 1) {
          for (const p of [poly[0], poly[i + 1], poly[i + 2]]) {
            maskClip.push(((p[0] * dpr) / deviceW) * 2 - 1, 1 - ((p[1] * dpr) / deviceH) * 2);
          }
        }
      }
    }
    const maskClipArr = new Float32Array(maskClip);
    if (renderer.kind === 'webgl2') {
      renderer.draw({
        clipPositions,
        indices: mesh.indices,
        maskClipPositions: maskClipArr,
        erase,
        backing,
        deviceW,
        deviceH,
      });
    } else {
      renderer.draw({
        canvas2d: { width: deviceW, height: deviceH, triangleDraws },
        erase,
        polys: occlusion?.polys || [],
        dpr,
      });
    }
    if (run.frames.length < 400) {
      const dt = run.frames.length ? now - run.frames[run.frames.length - 1].at : 0;
      run.frames.push({
        at: +now.toFixed(1),
        dt: +dt.toFixed(2),
        raw: +progress.toFixed(4),
        travel: +travelT.toFixed(4),
        erase: +erase.toFixed(4),
        dstOut: erase > 0.0001,
        plane: {
          ox: +plane.ox.toFixed(2),
          oy: +plane.oy.toFixed(2),
          hx: +plane.hx.toFixed(3),
          hy: +plane.hy.toFixed(3),
          vx: +plane.vx.toFixed(3),
          vy: +plane.vy.toFixed(3),
        },
        depart: +depart.toFixed(4),
        contact: +contact.toFixed(4),
        drawMs: +(performance.now() - __drawStart).toFixed(2),
        mesh: `${mesh.cols}x${mesh.rows}`,
      });
    }
  }

  // 纹理来源：优先预览传参（详情页 Hero 背景/图片），其次 shel / DOM 缓存
  const directImg =
    (previewData?.imgEl && previewData.imgEl.complete && previewData.imgEl.naturalWidth > 0 ? previewData.imgEl : null) ||
    (fromEl?.tagName === 'IMG' && fromEl.complete && fromEl.naturalWidth > 0 ? fromEl : null) ||
    (() => {
      const inner = fromEl?.querySelector?.('img');
      return inner && inner.complete && inner.naturalWidth > 0 ? inner : null;
    })();
  const coverUrl =
    previewData?.imgSrc ||
    directImg?.currentSrc ||
    directImg?.getAttribute?.('src') ||
    parseCssUrl(previewData?.bg || '') ||
    parseCssUrl(fromEl?.style?.backgroundImage || '') ||
    fromEl?.getAttribute?.('src') ||
    fromEl?.querySelector?.('img')?.getAttribute?.('src') ||
    fromEl?.querySelector?.('.bk-art')?.dataset?.coverUrl ||
    toEl?.getAttribute?.('src') ||
    toEl?.querySelector?.('.bk-art')?.dataset?.coverUrl ||
    '';

  flightRegistry.active = controller;
  lockFlightInput(durationMs);
  run.textureUrl = coverUrl || 'fallback-card';
  (async () => {
    let source = directImg;
    if (!source && coverUrl) {
      source = await Promise.race([
        loadFlightImage(coverUrl),
        new Promise((resolve) => setTimeout(() => resolve(null), 260)),
      ]);
    }
    if (finished || flightRegistry.active !== controller) {
      cleanup();
      return;
    }
    if (toEl && toEl.style) toEl.style.visibility = 'hidden';
    if (!source) {
      const title =
        previewData?.title ||
        fromEl?.querySelector?.('.bk-title')?.textContent ||
        fromEl?.querySelector?.('.wk-accent-card__title')?.textContent ||
        fromEl?.querySelector?.('.bk-art-fallback strong')?.textContent ||
        fromEl?.closest?.('.grid-tile, .novel-row')?.querySelector?.('.grid-tile__title, .novel-row__title')?.textContent ||
        '无题';
      const author =
        fromEl?.querySelector?.('.wk-accent-card__author')?.textContent ||
        fromEl?.querySelector?.('.bk-art-fallback span')?.textContent ||
        '';
      source = buildFallbackCard(title, author, Math.round(srcRect.width * 2), Math.round(srcRect.height * 2));
    }
    sourceAspect = (source.width || 1) / Math.max(1, source.height || 1);
    try {
      renderer.uploadTexture(source);
      const targetAspect =
        (!reverse && endPlane.aspect) ||
        beginPlane.aspect ||
        srcRect.width / Math.max(1, srcRect.height);
      const crop = coverCrop(source.width || 1, source.height || 1, targetAspect);
      renderer.setUV(mesh.uvs, crop.offset, crop.scale);
      texture = source;
      run.uvCrop = crop;
    } catch (err) {
      flightRegistry.lastError = String(err?.message || err);
      canvas.style.visibility = 'hidden';
      flightRegistry.active = null;
      onDone?.();
      return;
    }
    imageReady = true;
    run.textureSize = [source.width, source.height];
    run.sourceAspect = +sourceAspect.toFixed(3);
    run.targetAspect = +(beginPlane.aspect || 1).toFixed(3);
    if (interactive) {
      canvas.style.visibility = 'visible';
      drawFrame(performance.now());
    } else {
      const startAt = performance.now();
      run.animStartedAt = startAt;
      canvas.style.visibility = 'visible';
      drawFrame(startAt);
      const step = (now) => {
        raw = clampRaw((now - startAt) / durationMs);
        drawFrame(now);
        if (raw < 1) raf = requestAnimationFrame(step);
        else complete();
      };
      raf = requestAnimationFrame(step);
    }
  })();

  return controller;
}

/* ---------------- Canvas2D 阅读纪念揭幕（960ms 礼花 + 光刀 + 配准角标） ---------------- */

export function runReadingMomentReveal(container, options = {}) {
  if (typeof document === 'undefined' || !container) return null;
  if (prefersReducedMotion()) {
    container.classList.add('is-revealed');
    container.dataset.reveal = 'reduced';
    if (typeof window !== 'undefined') {
      window.__wkMomentReveal = { pieces: 0, reduceMotion: true, canvas2d: false, durationMs: 0 };
    }
    return null;
  }
  const rect = container.getBoundingClientRect();
  const W = Math.max(200, Math.round(options.width || rect.width || 344));
  const H = Math.max(240, Math.round(options.height || rect.height || 480));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = document.createElement('canvas');
  canvas.className = 'wk-moment-reveal-canvas';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:6;';
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  container.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.remove();
    return null;
  }
  ctx.scale(dpr, dpr);
  const accent = options.accent || getComputedStyle(document.documentElement).getPropertyValue('--wk-primary').trim() || '#2a8178';
  const cream = '#FFF5DF';
  const accentRgb = (() => {
    const h = accent.replace('#', '');
    const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)];
  })();
  const creamRgb = [255, 245, 223];
  const mixed = `rgb(${Math.round((accentRgb[0] + creamRgb[0]) / 2)},${Math.round((accentRgb[1] + creamRgb[1]) / 2)},${Math.round((accentRgb[2] + creamRgb[2]) / 2)})`;
  const colors = [accent, cream, mixed];
  // FIX-P1-06：原版是左右各 12 片 = 24 片（1/4 菱形 + 3/4 圆角矩形），此前只生成 12 片。
  const confettiEnabled = options.confetti !== false;
  const PER_SIDE = 12;
  const confetti = [];
  if (confettiEnabled) {
    for (const side of [-1, 1]) {
      for (let i = 0; i < PER_SIDE; i += 1) {
        const outward = side;
        confetti.push({
          side: outward,
          start: 0.22 + (i % 4) * 0.018,
          end: 0.88 + (i % 3) * 0.035,
          outward,
          dx: 4 + (10 + (i % 4) * 6) * outward,
          dy: (-62 + (i % 6) * 23) * outward + Math.floor(i / 6) * 11,
          color: colors[i % 3],
          rotate: (i * 23 + (side > 0 ? 17 : 0)) % 360,
          diamond: i % 4 === 0,
        });
      }
    }
  }
  const revealDebug = {
    pieces: confetti.length,
    perSide: confettiEnabled ? PER_SIDE : 0,
    sides: confettiEnabled ? 2 : 0,
    durationMs: 960,
    canvas2d: true,
    confetti: confettiEnabled,
    startedAt: performance.now(),
  };
  if (typeof window !== 'undefined') window.__wkMomentReveal = revealDebug;
  container.dataset.reveal = 'running';
  const startAt = performance.now();
  const DURATION = 960;
  let raf = 0;
  const draw = (now) => {
    const t = clamp((now - startAt) / DURATION, 0, 1);
    ctx.clearRect(0, 0, W, H);
    const arrival = easeInOutCubic(clamp(t / 0.45, 0, 1));
    const edge = -20 + (W + 40) * arrival;
    // 斜切揭幕：先铺主题色遮挡，再把光刀左侧擦成镂空（露出卡片）
    ctx.save();
    ctx.fillStyle = options.maskColor || accent;
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.max(0, edge + 18), 0);
    ctx.lineTo(Math.max(0, edge), H);
    ctx.lineTo(0, H);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    // 双层光刀
    const bladeAlpha = Math.sin(Math.PI * clamp(t / 0.45, 0, 1));
    if (bladeAlpha > 0.001) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = `rgba(${accentRgb[0]},${accentRgb[1]},${accentRgb[2]},${(0.42 * bladeAlpha).toFixed(3)})`;
      ctx.lineWidth = 9;
      ctx.beginPath();
      ctx.moveTo(edge + 18, 0);
      ctx.lineTo(edge, H);
      ctx.stroke();
      ctx.strokeStyle = `rgba(255,245,223,${bladeAlpha.toFixed(3)})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(edge + 18, 0);
      ctx.lineTo(edge, H);
      ctx.stroke();
      ctx.restore();
    }
    // 双侧 24 片纸屑（左右各 12，1/4 菱形 + 3/4 圆角矩形）
    const burstT = clamp((t - 0.22) / 0.73, 0, 1);
    if (confettiEnabled) {
      for (const p of confetti) {
        const flightRaw = clamp((t - p.start) / (p.end - p.start), 0, 1);
        if (flightRaw <= 0 || flightRaw >= 1) continue;
        const flight = easeOutCubic(flightRaw);
        const x = (p.side < 0 ? 0 : W) + p.dx * flight;
        const y = Math.min(H * 0.29, 134) + p.dy * flight + 25 * flight * flight;
        const fade = flightRaw > 0.52 ? 1 - (flightRaw - 0.52) / 0.48 : 1;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(((p.rotate + flightRaw * 200) * Math.PI) / 180);
        ctx.globalAlpha = clamp(fade, 0, 1) * clamp(burstT * 4, 0, 1);
        ctx.fillStyle = p.color;
        if (p.diamond) {
          ctx.beginPath();
          ctx.moveTo(0, -3);
          ctx.lineTo(4, 0);
          ctx.lineTo(0, 3);
          ctx.lineTo(-4, 0);
          ctx.closePath();
          ctx.fill();
        } else {
          // 3/4 圆角矩形：优先 roundRect，旧内核退回直角矩形
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') ctx.roundRect(-3, -5, 6, 10, 1.4);
          else ctx.rect(-3, -5, 6, 10);
          ctx.fill();
        }
        ctx.restore();
      }
    }
    revealDebug.frames = (revealDebug.frames || 0) + 1;
    revealDebug.lastT = +t.toFixed(4);
    // 双侧 4 条弧线烟花
    if (t >= 0.25 && t <= 0.74) {
      const burst = clamp((t - 0.25) / 0.49, 0, 1);
      const alpha = 0.9 * Math.sin(Math.PI * burst);
      ctx.save();
      ctx.strokeStyle = `rgba(${accentRgb[0]},${accentRgb[1]},${accentRgb[2]},${alpha.toFixed(3)})`;
      ctx.lineWidth = 3;
      for (const side of [-1, 1]) {
        for (const v of [-1, 1]) {
          const cx = side < 0 ? 0 : W;
          const cy = Math.min(H * 0.29, 134);
          const r = 46 + 10 * (v > 0 ? 1 : 0);
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.quadraticCurveTo(cx + side * r, cy + v * r * 0.9, cx + side * r * 1.6, cy + v * r * 0.2);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    // 落定配准角标
    if (t >= 0.48) {
      const settle = clamp((t - 0.48) / 0.52, 0, 1);
      const alpha = 0.85 * Math.sin(Math.PI * settle);
      const arm = 20 + 9 * (1 - settle);
      const inset = 7;
      ctx.save();
      ctx.strokeStyle = `rgba(${accentRgb[0]},${accentRgb[1]},${accentRgb[2]},${alpha.toFixed(3)})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(inset, inset + arm);
      ctx.lineTo(inset, inset);
      ctx.lineTo(inset + arm, inset);
      ctx.moveTo(W - inset, H - inset - arm);
      ctx.lineTo(W - inset, H - inset);
      ctx.lineTo(W - inset - arm, H - inset);
      ctx.stroke();
      ctx.restore();
    }
    if (t < 1) {
      raf = requestAnimationFrame(draw);
    } else {
      container.classList.add('is-revealed');
      container.dataset.reveal = 'done';
      revealDebug.finishedAt = performance.now();
      canvas.remove();
      options.onDone?.();
    }
  };
  raf = requestAnimationFrame(draw);
  return {
    stop() {
      if (raf) cancelAnimationFrame(raf);
      canvas.remove();
      container.dataset.reveal = 'stopped';
      revealDebug.finishedAt = performance.now();
    },
    durationMs: DURATION,
    debug: revealDebug,
  };
}

/* ---------------- 调试/集成钩子（验收脚本 + P5/P3 后续接线用） ---------------- */

export function paperFlightDebug() {
  return {
    active: !!flightRegistry.active,
    canvasesCreated: flightRegistry.canvases,
    maskEraseFrames: flightRegistry.maskEraseFrames,
    dstOutFrames: flightRegistry.dstOutFrames,
    lastError: flightRegistry.lastError,
    lastCanvas2dMask: flightRegistry.lastCanvas2dMask,
    runs: flightRegistry.runs.map((r) => ({
      kind: r.kind,
      durationMs: r.durationMs,
      renderer: r.renderer,
      mesh: r.mesh,
      dstOut: r.dstOut,
      occlusionPolys: r.occlusionPolys,
      textureUrl: r.textureUrl,
      frameCount: r.frameCount,
      elapsedMs: r.elapsedMs,
      maxFrameMs: r.maxFrameMs,
      textureSize: r.textureSize,
      sourceAspect: r.sourceAspect,
      targetAspect: r.targetAspect,
      boxShadow: r.boxShadow,
      dpr: r.dpr,
      eraseAxis: r.eraseAxis,
      srcRect: r.srcRect,
      dstRect: r.dstRect,
      fromLocal: r.fromLocal,
      toLocal: r.toLocal,
      finalLandingDelta: r.finalLandingDelta || null,
      frames: r.frames.slice(0, 400),
    })),
  };
}

export function installMotionHooks() {
  if (typeof window === 'undefined') return;
  window.wkMotion = {
    ...(window.wkMotion || {}),
    runPaperCoverFlight,
    paperFlightDebug,
    runReadingMomentReveal,
    routeMotionDebug,
    runChangingValues,
    runStatsSectionReveal,
    observeCoverArrival,
    constants: {
      COVER_FLIGHT: NovelMotion.COVER_FLIGHT,
      COVER_RETURN: NovelMotion.COVER_RETURN,
      ENTER: NovelMotion.ENTER,
      EXIT: NovelMotion.EXIT,
      FLIGHT_Z_INDEX,
      MESH: { cols: FLIGHT_MESH_COLS, rows: FLIGHT_MESH_MIN_ROWS },
      ROUTE_EDGE_PX,
      ROUTE_COMPLETE_PX,
      ROUTE_COMPLETE_VEL,
      ROUTE_BACK_MS,
      SECTION_REVEAL_MS: 650,
      CHANGING_VALUE_IN_MS: 280,
      CHANGING_VALUE_OUT_MS: 160,
    },
  };
}

if (typeof window !== 'undefined') {
  installMotionHooks();
  // 预热飞行画布（shader 编译 / GL 初始化放到空闲期，首段飞行不再吃 50ms 编译长帧）
  const warm = () => {
    try {
      ensureFlightSurface(2, 2);
    } catch {}
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(warm, { timeout: 1500 });
  else setTimeout(warm, 900);
}





