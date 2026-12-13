/**
 * Halftone / 48px 栅格 / 准星 / 登记标记（halftone.js）
 *
 * 1:1 对照原版：
 *   lib/canvas_halftone.dart:17-61     —— pitch=10、maxRadius=1.6、6 种衰减、strength>=.12
 *   lib/archive_design.dart:283-317    —— 四角 L 形登记标记，臂长 min(7, min(w,h)/3)、.7px 描边
 *   lib/archive_design.dart:350-402    —— 48px 栅格（首线 top+4、左右缩进 24）与
 *                                         准星中心 (24, top+60) / (w-24, top+60)
 *   docs/WENKU8-V0.5.6-PARITY-SPEC.md 2.4 —— 修正 0px 偏移、去掉 62%→100% 淡出
 *
 * 由于 P1-I 不允许修改 tokens.css / index.html，本模块在运行时以 Canvas 覆盖层
 * 接管 `.archive-backdrop` 的栅格与准星，并为 `.archive-registration` 内容面板
 * 绘制前景 L 形标记；不改任何现有 DOM 结构，可随时卸载/重绘。
 *
 * 同时导出 `drawHalftone()` / `mountHalftone()` 供海报、空态等非数据区域使用。
 */

const FALLOFFS = ['uniform', 'leftToRight', 'rightToLeft', 'topToBottom', 'bottomToTop', 'radial'];
const GRID_STEP = 48;
const GRID_TOP = 4;
const GRID_END = 240;
const CROSS_Y = 60;
const CROSS_ARM = 3;
const REG_ARM = 7;
const REG_STROKE = 0.7;

const SHEET_SELECTOR = [
  '.wk-sheet-panel',
  '.theme-sheet__panel',
  '.wk-modal',
  '.wk-sheet',
  '.wk-dialog',
  '.wk-sheet-backdrop',
].join(',');

const SURFACE_SELECTOR = ['.archive-backdrop', '.archive-registration', '.palette-preview'].join(',');

/* ------------------------------------------------------------------ *
 * 颜色工具
 * ------------------------------------------------------------------ */

function parseColor(css) {
  const value = String(css || '').trim();
  const rgb = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
  if (rgb) {
    let alpha = rgb[4] == null ? 1 : parseFloat(rgb[4]);
    if (rgb[4] && String(rgb[4]).endsWith('%')) alpha /= 100;
    return { r: +rgb[1], g: +rgb[2], b: +rgb[3], a: alpha };
  }
  const hex = value.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3)
      h = h
        .split('')
        .map((c) => c + c)
        .join('');
    if (h.length === 4)
      h = h
        .split('')
        .map((c) => c + c)
        .join('');
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  return { r: 24, g: 22, b: 18, a: 1 };
}

function rgba(color, alpha) {
  const c = parseColor(color);
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${Math.max(0, Math.min(1, c.a * alpha))})`;
}

/* ------------------------------------------------------------------ *
 * Halftone 网点（canvas_halftone.dart 1:1）
 * ------------------------------------------------------------------ */

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {{left:number,top:number,width:number,height:number}} bounds
 * @param {{color?:string,falloff?:string,focus?:[number,number],radialExtent?:number,pitch?:number,maxRadius?:number}} [options]
 */
export function drawHalftone(ctx, bounds, options = {}) {
  if (!ctx || !bounds || bounds.width <= 0 || bounds.height <= 0) return 0;
  const {
    color = 'rgba(24, 22, 18, .18)',
    falloff = 'uniform',
    focus = [0.5, 0.5],
    radialExtent = 0.7,
    pitch = 10,
    maxRadius = 1.6,
  } = options;
  if (pitch <= 0 || maxRadius <= 0 || !color) return 0;
  if (parseColor(color).a <= 0) return 0;
  if (!FALLOFFS.includes(falloff)) throw new Error(`[halftone] unknown falloff: ${falloff}`);

  const left = bounds.left ?? 0;
  const top = bounds.top ?? 0;
  const right = left + bounds.width;
  const bottom = top + bounds.height;
  const startX = Math.ceil(left / pitch) * pitch;
  const startY = Math.ceil(top / pitch) * pitch;
  let count = 0;
  ctx.save();
  ctx.fillStyle = color;
  for (let y = startY; y <= bottom; y += pitch) {
    for (let x = startX; x <= right; x += pitch) {
      const u = (x - left) / bounds.width;
      const v = (y - top) / bounds.height;
      let strength;
      switch (falloff) {
        case 'leftToRight':
          strength = 1 - u;
          break;
        case 'rightToLeft':
          strength = u;
          break;
        case 'topToBottom':
          strength = 1 - v;
          break;
        case 'bottomToTop':
          strength = v;
          break;
        case 'radial':
          strength = radialExtent <= 0 ? 0 : 1 - Math.hypot(u - focus[0], v - focus[1]) / radialExtent;
          break;
        default:
          strength = 1;
      }
      strength = Math.max(0, Math.min(1, strength));
      if (strength < 0.12) continue;
      const radius = Math.round(maxRadius * Math.sqrt(strength) * 10) / 10;
      if (radius < 0.55) continue;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
      count += 1;
    }
  }
  ctx.restore();
  return count;
}

/** 创建一个按 DPR 绘制好的 halftone canvas（绝对定位、pointer-events:none） */
export function halftoneCanvas(width, height, options = {}) {
  const canvas = document.createElement('canvas');
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  canvas.style.pointerEvents = 'none';
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(dpr, dpr);
    drawHalftone(ctx, { left: 0, top: 0, width, height }, options);
  }
  return canvas;
}

/**
 * 把 halftone 网点挂到某个元素（绝对定位覆盖层）。
 * @param {Element} host
 * @param {object} [options]
 */
export function mountHalftone(host, options = {}) {
  if (!host || host.nodeType !== 1) return null;
  if (host.__wkHalftone) {
    const { canvas } = host.__wkHalftone;
    const rect = host.getBoundingClientRect();
    const next = halftoneCanvas(rect.width, rect.height, options);
    canvas.width = next.width;
    canvas.height = next.height;
    const ctx = canvas.getContext('2d');
    if (ctx && rect.width > 0 && rect.height > 0) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const dpr = window.devicePixelRatio || 1;
      ctx.scale(dpr, dpr);
      drawHalftone(ctx, { left: 0, top: 0, width: rect.width, height: rect.height }, options);
    }
    return canvas;
  }
  const rect = host.getBoundingClientRect();
  const canvas = halftoneCanvas(rect.width || host.clientWidth || 1, rect.height || host.clientHeight || 1, options);
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  host.appendChild(canvas);
  host.__wkHalftone = { canvas, options };
  return canvas;
}

/* ------------------------------------------------------------------ *
 * 页面级栅格 / 准星 / 登记标记
 * ------------------------------------------------------------------ */

let safeTop = null;
function safeAreaTop() {
  if (safeTop != null) return safeTop;
  if (typeof document === 'undefined') return 0;
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;left:0;top:0;width:0;height:0;padding-top:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none';
  document.documentElement.appendChild(probe);
  safeTop = probe.getBoundingClientRect().height || 0;
  probe.remove();
  return safeTop;
}

function dpr() {
  return (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
}

function line(ctx, x1, y1, x2, y2, color, width) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function surfaceColor(el) {
  // 直接读主题 token，避免 .archive-atmosphere 的 color 过渡导致重绘落后一帧/一轮主题。
  const token = getComputedStyle(el).getPropertyValue('--wk-on-surface').trim();
  return token || getComputedStyle(el).color || 'rgb(24, 22, 18)';
}

function drawBackdrop(host) {
  const canvas = host.__wkHalftoneCanvas;
  if (!canvas) return;
  const rect = host.getBoundingClientRect();
  const width = Math.max(1, rect.width || host.clientWidth || 0);
  const height = Math.max(1, rect.height || host.clientHeight || 0);
  const ratio = dpr();
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const top = safeAreaTop();
  const bottom = Math.min(height, top + GRID_END);
  const ink = surfaceColor(host);
  const grid = rgba(ink, 0.045);
  const cross = rgba(ink, 0.15);
  canvas.dataset.wkGridTop = String(top + GRID_TOP);
  canvas.dataset.wkCrossY = String(top + CROSS_Y);
  canvas.dataset.wkGridStep = String(GRID_STEP);
  canvas.dataset.wkGridEnd = String(top + GRID_END);
  canvas.dataset.wkCrossOffset = '0';
  canvas.dataset.wkInk = ink;

  // 48px 栅格：竖线自 x=24 起；横线自 top+4 起，左右缩进 24，至 top+240 截止。
  for (let x = 24; x < width; x += GRID_STEP) line(ctx, x, 0, x, bottom, grid, 0.5);
  for (let y = top + GRID_TOP; y < bottom; y += GRID_STEP) line(ctx, 24, y, width - 24, y, grid, 0.5);

  // 准星：中心 (24, top+60) 与 (w-24, top+60)，0px 偏移。
  const y = top + CROSS_Y;
  for (const x of [24, width - 24]) {
    line(ctx, x - CROSS_ARM, y, x + CROSS_ARM, y, cross, 0.5);
    line(ctx, x, y - CROSS_ARM, x, y + CROSS_ARM, cross, 0.5);
  }
}

function mountBackdrop(host) {
  if (!host.__wkHalftoneCanvas) {
    host.style.backgroundImage = 'none';
    host.style.webkitMaskImage = 'none';
    host.style.maskImage = 'none';
    host.querySelectorAll('.archive-cross').forEach((el) => {
      if (el.style.display !== 'none') el.style.display = 'none';
    });
    const canvas = document.createElement('canvas');
    canvas.className = 'wk-halftone-backdrop';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:absolute;inset:0;display:block;width:100%;height:100%;pointer-events:none';
    host.appendChild(canvas);
    host.__wkHalftoneCanvas = canvas;
    host.__wkHalftoneBackdrop = true;
  }
  drawBackdrop(host);
}

function registrationColor(el) {
  return rgba(surfaceColor(el), 0.5);
}

function drawRegistration(host) {
  const canvas = host.__wkHalftoneReg;
  if (!canvas) return;
  const rect = host.getBoundingClientRect();
  const width = Math.max(0, rect.width);
  const height = Math.max(0, rect.height);
  const ratio = dpr();
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (width <= 0 || height <= 0) return;
  const inset = 0.5;
  const r = { left: inset, top: inset, right: width - inset, bottom: height - inset };
  const length = Math.min(REG_ARM, Math.min(r.right - r.left, r.bottom - r.top) / 3);
  if (length <= 0) return;
  canvas.dataset.wkArmLength = length.toFixed(2);
  canvas.dataset.wkStroke = String(REG_STROKE);
  ctx.strokeStyle = registrationColor(host);
  ctx.lineWidth = REG_STROKE;
  ctx.lineCap = 'square';
  ctx.lineJoin = 'miter';
  const corners = [
    [r.left, r.top, 1, 1],
    [r.right, r.top, -1, 1],
    [r.left, r.bottom, 1, -1],
    [r.right, r.bottom, -1, -1],
  ];
  for (const [x, y, dx, dy] of corners) {
    ctx.beginPath();
    ctx.moveTo(x + dx * length, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * length);
    ctx.stroke();
  }
}

function mountRegistration(host) {
  if (host.__wkHalftoneReg) {
    drawRegistration(host);
    return;
  }
  // 原版弹层不带登记标记：剥离 CSS 背景四角标记。
  if (host.closest?.(SHEET_SELECTOR)) {
    host.style.backgroundImage = 'none';
    return;
  }
  host.style.backgroundImage = 'none';
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  const canvas = document.createElement('canvas');
  canvas.className = 'wk-halftone-registration';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'position:absolute;inset:0;display:block;width:100%;height:100%;pointer-events:none';
  host.appendChild(canvas);
  host.__wkHalftoneReg = canvas;
  drawRegistration(host);
}

let resizeObserver = null;
function observeSurface(host) {
  if (!resizeObserver || host.__wkHalftoneObserved) return;
  host.__wkHalftoneObserved = true;
  resizeObserver.observe(host);
}

function mountSurface(host) {
  if (!host || host.nodeType !== 1) return;
  if (host.matches('.archive-backdrop')) {
    mountBackdrop(host);
    observeSurface(host);
    return;
  }
  if (host.matches('.archive-registration, .palette-preview')) {
    mountRegistration(host);
    observeSurface(host);
  }
}

let refreshScheduled = false;
/** 扫描并挂载 root 下所有栅格/准星/登记标记（幂等） */
export function mountHalftoneSurfaces(root = document) {
  if (typeof document === 'undefined' || !root?.querySelectorAll) return 0;
  if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const host = entry.target;
        if (host.__wkHalftoneBackdrop) drawBackdrop(host);
        if (host.__wkHalftoneReg) drawRegistration(host);
      }
    });
  }
  let count = 0;
  if (root.nodeType === 1 && root.matches?.(SURFACE_SELECTOR)) {
    mountSurface(root);
    count += 1;
  }
  root.querySelectorAll?.(SURFACE_SELECTOR).forEach((host) => {
    mountSurface(host);
    count += 1;
  });
  return count;
}

/** 主题/配色变化后重绘所有已挂载层 */
export function refreshHalftoneSurfaces() {
  if (typeof document === 'undefined') return;
  refreshScheduled = false;
  safeTop = null;
  document.querySelectorAll('.archive-backdrop').forEach((host) => host.__wkHalftoneCanvas && drawBackdrop(host));
  document
    .querySelectorAll('.archive-registration, .palette-preview')
    .forEach((host) => host.__wkHalftoneReg && drawRegistration(host));
}

/** 卸载所有 Canvas 覆盖层，恢复 CSS（调试/降级用） */
export function unmountHalftoneSurfaces(root = document) {
  if (typeof document === 'undefined' || !root?.querySelectorAll) return;
  root.querySelectorAll('.archive-backdrop').forEach((host) => {
    if (!host.__wkHalftoneCanvas) return;
    host.__wkHalftoneCanvas.remove();
    host.__wkHalftoneCanvas = null;
    host.__wkHalftoneBackdrop = false;
    host.style.backgroundImage = '';
    host.style.webkitMaskImage = '';
    host.style.maskImage = '';
    host.querySelectorAll('.archive-cross').forEach((el) => {
      el.style.display = '';
    });
  });
  root.querySelectorAll('.archive-registration, .palette-preview').forEach((host) => {
    if (!host.__wkHalftoneReg) return;
    host.__wkHalftoneReg.remove();
    host.__wkHalftoneReg = null;
    host.style.backgroundImage = '';
  });
}

let installed = false;
let observer = null;
let themeObserver = null;

function install() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  mountHalftoneSurfaces(document);

  const mountNode = (node) => {
    if (!node || node.nodeType !== 1) return;
    mountHalftoneSurfaces(node);
  };
  if (typeof MutationObserver !== 'undefined' && document.body) {
    observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches?.(SURFACE_SELECTOR)) mountSurface(node);
          else if (node.querySelector?.(SURFACE_SELECTOR)) mountNode(node);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    themeObserver = new MutationObserver(() => {
      if (refreshScheduled) return;
      refreshScheduled = true;
      requestAnimationFrame(refreshHalftoneSurfaces);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-monet', 'class'],
    });
    window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', refreshHalftoneSurfaces);
  }
  window.addEventListener('resize', () => {
    if (refreshScheduled) return;
    refreshScheduled = true;
    requestAnimationFrame(refreshHalftoneSurfaces);
  });
  window.addEventListener('pageshow', refreshHalftoneSurfaces);
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => install(), { once: true });
  } else {
    install();
  }
  window.wkHalftone = {
    version: '0.5.6-p1i',
    draw: drawHalftone,
    createCanvas: halftoneCanvas,
    mount: mountHalftone,
    mountSurfaces: mountHalftoneSurfaces,
    refresh: refreshHalftoneSurfaces,
    unmount: unmountHalftoneSurfaces,
    falloffs: FALLOFFS.slice(),
  };
}

export const HALFTONE_FALLOFFS = FALLOFFS.slice();
