/**
 * 液态玻璃边缘折射引擎 + GlassDock 物理手势控制器 + 开关水平拖动（对照 glass_optics.dart / glass_dock.dart / glass_controls.dart）
 * uIndex = 1.01815（静止，EasyGlassSurface: 1 + (1.33-1)*.055 + activation*.006），
 * 为抵消 CSS feDisplacementMap 的位移分辨率损失，按规格 G1 校准到 U_INDEX_CALIBRATED（1.06~1.12）；
 * uThickness = 16~20px, uTint.a = 0.87, uEmission = 0.010 / 0.024。
 * 光程：depthH = sqrt(max(0, t² - max(t+sd,0)²)) + 3.0*t（analytic_glass.frag.glsl L102）。
 * 采样方向取「向内」：CSS backdrop-filter 的输入被裁到元素盒内，向外采样会把盒外透明像素
 * 拉进边缘（黑/白毛刺）；向内采样在视觉上等价于凸透镜边缘压缩，且边缘干净。
 * ResizeObserver 按元素真实 (w,h,r,thickness) 动态生成 feDisplacementMap，LRU 缓存上限。
 */

import { haptics } from './haptics.js';
import { getAppPrefs } from './store.js';
import { NovelMotion, Spring1D, easeOutCubic, prefersReducedMotion } from './motion.js';
import { hydrateArchiveIcons, playArchiveIcon } from './archive-icons.js';

const U_INDEX = 1.01815;
const U_INDEX_CALIBRATED = 1.06;
const U_TINT_ALPHA = 0.87;
const U_EMISSION = { light: 0.01, dark: 0.024 };
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a || 1), 0, 1);
  return t * t * (3 - 2 * t);
};

const FILTER_LRU_MAX = 24;
const REFRACTION_SELECTOR = '.wenku-glass--dock, .wenku-glass--dock6, .wenku-glass--pill, .wenku-glass--btn';
const OVERLAY_THICKNESS = 20;

function sdRoundedBox(px, py, hw, hh, r) {
  const qx = Math.abs(px) - hw + r;
  const qy = Math.abs(py) - hh + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * 生成位移贴图（G1 + G4）。返回 { dataUrl, scale }：
 * - depthH 严格按 analytic_glass.frag.glsl L102；
 * - 折射方向 uIndex 校准 + 向内采样；
 * - 外沿 0.75px 做 smoothstep 衰减做抗锯齿；
 * - scale = 2 * maxShift，使 R/G 通道 0..255 恰好覆盖 ±maxShift px。
 */
function buildDisplacementMap({ w, h, r, t, index = U_INDEX_CALIBRATED }) {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const rr = Math.min(r, Math.min(hw, hh));
  const eta = 1 / Math.max(1.0001, index);
  const count = Math.max(1, w * h);
  const dxs = new Float32Array(count);
  const dys = new Float32Array(count);
  const maxShift = Math.max(3, Math.min(8, t * 0.4));
  let any = false;

  for (let y = 0; y < h; y += 1) {
    const py = y + 0.5 - hh;
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5 - hw;
      const sd = sdRoundedBox(px, py, hw, hh, rr);
      if (sd < -t || sd > 0) continue;
      // 弯月面法线（圆角盒 SDF 塔尖方向）
      const qx = Math.abs(px) - hw + rr;
      const qy = Math.abs(py) - hh + rr;
      let nx = 0;
      let ny = 0;
      const len = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      if (len > 1e-4) {
        nx = (Math.max(qx, 0) / len) * Math.sign(px);
        ny = (Math.max(qy, 0) / len) * Math.sign(py);
      } else if (qx > qy) {
        nx = Math.sign(px);
      } else {
        ny = Math.sign(py);
      }
      const dNorm = clamp((t + sd) / t, 0, 1);
      const nz = Math.sqrt(Math.max(0, 1 - dNorm * dNorm));
      const cosI = -nz;
      const k = 1 - eta * eta * (1 - cosI * cosI);
      if (k < 0) continue;
      const factor = eta * cosI + Math.sqrt(k);
      const rx = factor * nx * dNorm;
      const ry = factor * ny * dNorm;
      const rz = -eta + factor * nz;
      const depthH = Math.sqrt(Math.max(0, t * t - Math.pow(Math.max(0, t + sd), 2))) + 3.0 * t;
      const zSafe = Math.max(0.2, Math.abs(rz));
      // 向内采样（见文件头说明）
      let dx = -(rx * depthH) / zSafe;
      let dy = -(ry * depthH) / zSafe;
      // 边缘抗锯齿：在 sd ∈ [-0.75, 0] 平滑收敛到 0，避免硬切边
      const edgeAa = 1 - smoothstep(-0.75, 0, sd);
      dx *= edgeAa;
      dy *= edgeAa;
      dx = clamp(dx, -maxShift, maxShift);
      dy = clamp(dy, -maxShift, maxShift);
      const idx = y * w + x;
      dxs[idx] = dx;
      dys[idx] = dy;
      any = any || Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01;
    }
  }
  if (!any) return null;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const scale = maxShift * 2;
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const dx = dxs[i];
    const dy = dys[i];
    data[o] = clamp(Math.round(128 + (dx / maxShift) * 127.5), 0, 255);
    data[o + 1] = clamp(Math.round(128 + (dy / maxShift) * 127.5), 0, 255);
    data[o + 2] = 128;
    data[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { dataUrl: canvas.toDataURL('image/png'), scale };
}

/* ---------------- G4：动态 SVG feDisplacementMap（真实尺寸 + LRU + ResizeObserver） ---------------- */

const displacementCache = new Map(); // key -> { id, filter, users:Set }
const activeRefractionEls = new Set();
let displacementSvg = null;
let displacementDefs = null;
let filterSeq = 0;
let refractionEngineReady = false;
let scaleTimer = 0;

function opticsSupported() {
  if (typeof CSS === 'undefined' || !CSS.supports) return false;
  return (
    CSS.supports('backdrop-filter', 'url(#wk-glass-probe)') ||
    CSS.supports('-webkit-backdrop-filter', 'url(#wk-glass-probe)')
  );
}
const OPTICS_SUPPORTED = opticsSupported();

/**
 * G3 能力判定：Chromium/Edge（Blink）的 compositor 背景滤镜路径**不渲染 feImage**
 * （2026-12 Edge 实机 headless + headed 双通道验证：feImage 位移图在 backdrop-filter 内为空，
 *  feTurbulence/feGaussianBlur/feColorMatrix 生效），因此无法把解析法位移图注入背景。
 * 按 spec G3「浏览器不支持 SVG 折射时退化为 rgba(tint,.87)+uEmission」，这里直接降级，
 * 避免挂载无效滤镜和无谓的合成开销；其它引擎保留 SVG 折射。可用 localStorage
 * `wk.glassRefraction='force'` 强制开启（未来 Blink 修复后可直接复验）。
 */
function detectRefractionReliability() {
  if (!OPTICS_SUPPORTED) return { ok: false, reason: 'css-url-backdrop-unsupported' };
  try {
    if (localStorage.getItem('wk.glassRefraction') === 'force') return { ok: true, reason: 'forced' };
  } catch {}
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const brands = (typeof navigator !== 'undefined' && navigator.userAgentData?.brands) || [];
  const chromium =
    brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand || '')) || /Chrome\/\d+/.test(ua);
  if (chromium) return { ok: false, reason: 'chromium-backdrop-filter-feimage-unsupported' };
  return { ok: true, reason: 'svg-backdrop-filter' };
}
const REFRACTION_RELIABILITY = detectRefractionReliability();

function ensureDisplacementHost() {
  if (displacementDefs?.isConnected) return displacementDefs;
  displacementSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  displacementSvg.setAttribute('id', 'wkGlassDisplacementSvg');
  displacementSvg.setAttribute('aria-hidden', 'true');
  displacementSvg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;';
  displacementDefs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  displacementSvg.appendChild(displacementDefs);
  document.body.appendChild(displacementSvg);
  return displacementDefs;
}

function getDisplacementFilter(w, h, r, t) {
  const key = `${w}|${h}|${r.toFixed(1)}|${t}`;
  const cached = displacementCache.get(key);
  if (cached) {
    displacementCache.delete(key);
    displacementCache.set(key, cached);
    return cached;
  }
  const map = buildDisplacementMap({ w, h, r, t });
  if (!map) return null;
  const defs = ensureDisplacementHost();
  const id = `wk-gd-${++filterSeq}`;
  const filter = document.createElementNS('http://www.w3.org/2000/svg', 'filter');
  filter.setAttribute('id', id);
  filter.setAttribute('x', '0%');
  filter.setAttribute('y', '0%');
  filter.setAttribute('width', '100%');
  filter.setAttribute('height', '100%');
  filter.setAttribute('color-interpolation-filters', 'sRGB');

  const feImg = document.createElementNS('http://www.w3.org/2000/svg', 'feImage');
  feImg.setAttribute('href', map.dataUrl);
  feImg.setAttribute('x', '0');
  feImg.setAttribute('y', '0');
  feImg.setAttribute('width', String(w));
  feImg.setAttribute('height', String(h));
  feImg.setAttribute('preserveAspectRatio', 'none');
  feImg.setAttribute('result', 'disp');

  const feDisp = document.createElementNS('http://www.w3.org/2000/svg', 'feDisplacementMap');
  feDisp.setAttribute('in', 'SourceGraphic');
  feDisp.setAttribute('in2', 'disp');
  feDisp.setAttribute('scale', String(map.scale));
  feDisp.setAttribute('xChannelSelector', 'R');
  feDisp.setAttribute('yChannelSelector', 'G');
  filter.appendChild(feImg);
  filter.appendChild(feDisp);
  defs.appendChild(filter);

  const entry = { id, filter, users: new Set(), key };
  displacementCache.set(key, entry);
  evictDisplacementFilters();
  return entry;
}

function evictDisplacementFilters() {
  while (displacementCache.size > FILTER_LRU_MAX) {
    let victim = null;
    for (const [key, entry] of displacementCache) {
      if (!entry.users.size) {
        victim = [key, entry];
        break;
      }
    }
    if (!victim) break;
    displacementCache.delete(victim[0]);
    victim[1].filter.remove();
  }
}

function clearRefraction(el) {
  if (!el) return;
  const key = el.__wkDispKey;
  if (key) {
    const entry = displacementCache.get(key);
    if (entry) {
      entry.users.delete(el);
      evictDisplacementFilters();
    }
  }
  el.__wkDispKey = '';
  el.classList.remove('wk-has-refraction');
  el.style.backdropFilter = '';
  el.style.webkitBackdropFilter = '';
  activeRefractionEls.delete(el);
}

function measureRefraction(el) {
  const w = Math.round(el.offsetWidth);
  const h = Math.round(el.offsetHeight);
  if (!w || !h) return null;
  const cs = getComputedStyle(el);
  let radius = parseFloat(cs.borderTopLeftRadius) || 0;
  if (!Number.isFinite(radius) || radius <= 0) radius = Math.min(w, h) / 2;
  radius = Math.min(radius, Math.min(w, h) / 2);
  let thickness = Number(el.dataset.wkGlassThickness);
  if (!Number.isFinite(thickness) || thickness <= 0) {
    thickness = el.classList.contains('wenku-glass--btn') ? OVERLAY_THICKNESS : 16;
  }
  thickness = clamp(thickness, 4, Math.min(w, h) * 0.5);
  return { w, h, r: Math.round(radius * 10) / 10, t: Math.round(thickness) };
}

/** 给单个玻璃元素挂载按真实尺寸生成的折射层；失败/不支持时保持 CSS 纯乳白兜底 */
function applyRefraction(el) {
  if (!el || !el.isConnected || !REFRACTION_RELIABILITY.ok) return false;
  const perf = getPerformancePrefs();
  // P0-04：wk-no-edge-blur 只控制 .wk-progressive-blur，不再拦截小控件折射；
  // 小控件折射只受「玻璃」材质与「玻璃模糊」强度（blurPx<=0 时连 SVG 位移层一起移除）控制。
  if (!perf.glass || !perf.blur) {
    clearRefraction(el);
    return false;
  }
  const size = measureRefraction(el);
  if (!size) {
    clearRefraction(el);
    return false;
  }
  const entry = getDisplacementFilter(size.w, size.h, size.r, size.t);
  if (!entry) {
    clearRefraction(el);
    return false;
  }
  if (el.__wkDispKey && el.__wkDispKey !== entry.key) {
    const old = displacementCache.get(el.__wkDispKey);
    if (old) {
      old.users.delete(el);
      evictDisplacementFilters();
    }
  }
  entry.users.add(el);
  el.__wkDispKey = entry.key;
  el.classList.add('wk-has-refraction');
  el.style.webkitBackdropFilter = `url(#${entry.id})`;
  el.style.backdropFilter = `url(#${entry.id})`;
  activeRefractionEls.add(el);
  return true;
}

function scheduleRefraction(el) {
  if (!el || el.__wkDispQueued) return;
  el.__wkDispQueued = true;
  requestAnimationFrame(() => {
    el.__wkDispQueued = false;
    applyRefraction(el);
  });
}

function refreshAllRefractions() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll(REFRACTION_SELECTOR).forEach((el) => scheduleRefraction(el));
}

/** P0-04：玻璃模糊为 0 / 玻璃素材关闭时，连动态 feDisplacementMap（SVG #wkGlassDisplacementSvg）一起移除。 */
function purgeRefractionFilters() {
  for (const el of [...activeRefractionEls]) clearRefraction(el);
  displacementCache.forEach((entry) => entry.filter.remove());
  displacementCache.clear();
  displacementDefs?.replaceChildren();
  displacementSvg?.remove();
  displacementDefs = null;
  displacementSvg = null;
}

/** G4 引擎：初始扫描 + ResizeObserver 真实尺寸 + MutationObserver 覆盖路由/弹层重渲染 */
export function initRefractionEngine() {
  if (refractionEngineReady || typeof document === 'undefined') return;
  refractionEngineReady = true;
  if (!REFRACTION_RELIABILITY.ok) {
    document.documentElement.classList.add('wk-no-refraction');
    return;
  }
  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver((entries) => {
      for (const entry of entries) scheduleRefraction(entry.target);
    });
  }
  const observe = (el) => {
    if (!el.__wkDispObserved) {
      el.__wkDispObserved = true;
      ro?.observe(el);
    }
    scheduleRefraction(el);
  };
  const scan = () => {
    for (const el of [...activeRefractionEls]) {
      if (!el.isConnected) clearRefraction(el);
    }
    document.querySelectorAll(REFRACTION_SELECTOR).forEach(observe);
  };
  scan();
  window.addEventListener('resize', scan, { passive: true });
  // 用节流而非 debounce：书架/弹层的连续 DOM 变更不能把扫描无限推迟
  const mo = new MutationObserver(() => {
    if (scaleTimer) return;
    scaleTimer = setTimeout(() => {
      scaleTimer = 0;
      scan();
    }, 120);
  });
  mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('wk:theme-change', () => refreshAllRefractions());
  document.addEventListener(
    'transitionend',
    (e) => {
      if (
        e.target instanceof Element &&
        e.target.matches('.wenku-glass--dock, .wenku-glass--dock6, .wenku-glass--pill, .wenku-glass--btn')
      ) {
        scheduleRefraction(e.target);
      }
    },
    true
  );
}

/* ---------------- GlassDock 1:1 物理手势控制器（lib/glass_dock.dart） ---------------- */

function initGlassDock(dockEl) {
  if (!dockEl || dockEl.__wkDockCtrl) return dockEl?.__wkDockCtrl || null;

  const getAllItems = () => [...dockEl.querySelectorAll('.wk-dock__item')];
  const getVisibleItems = () => [...dockEl.querySelectorAll('.wk-dock__item:not([hidden])')];
  if (getAllItems().length < 2) return null;

  let pillEl = dockEl.querySelector('.wk-dock__pill');
  if (!pillEl) {
    pillEl = document.createElement('span');
    pillEl.className = 'wk-dock__pill';
    pillEl.setAttribute('aria-hidden', 'true');
    dockEl.prepend(pillEl);
  }

  const EDGE = 6;
  let visibleItems = getVisibleItems();
  let selectedIndex = Math.max(
    0,
    visibleItems.findIndex((b) => b.classList.contains('is-active'))
  );
  const posSpring = new Spring1D(selectedIndex);
  const pressSpring = new Spring1D(0);
  const stretchSpring = new Spring1D(0);

  let pressAnimStart = 0;
  let pressAnimFrom = 0;
  let pressTweenActive = false;

  let dragging = false;
  let activePointerId = null;
  let downBtn = null;
  let baseRect = null;
  let startX = 0;
  let lastX = 0;
  let lastT = 0;
  let dragVelPx = 0;
  let segWidth = 61.333;
  let restTimer = 0;
  let suppressClickUntil = 0;
  let rafId = 0;
  let onSelectCb = null;
  let onReselectCb = null;
  let hiddenProgress = 0;

  // 基于未缩放基线计算局部槽位，彻底消除按压放大导致的偏移与错点
  const computeBaseRect = () => {
    const vis = getVisibleItems();
    const w = dockEl.offsetWidth || vis.length * 61.333 + EDGE * 2;
    const viewW = (typeof window !== 'undefined' && window.innerWidth) || document.documentElement.clientWidth || 390;
    return { left: (viewW - w) * 0.5, width: w };
  };

  const fingerPosition = (clientX) => {
    const vis = visibleItems.length ? visibleItems : getVisibleItems();
    const n = Math.max(1, vis.length);
    const rect = baseRect || computeBaseRect();
    segWidth = Math.max(24, (rect.width - EDGE * 2) / n);
    const localX = clientX - rect.left;
    return clamp((localX - EDGE) / segWidth - 0.5, 0, n - 1);
  };

  const applyFrame = () => {
    const vis = visibleItems.length ? visibleItems : getVisibleItems();
    const n = Math.max(1, vis.length);
    const pos = clamp(posSpring.value, 0, n - 1);
    const pressure = prefersReducedMotion() ? 0 : clamp(pressSpring.value, 0, 1);
    const flow = prefersReducedMotion() ? 0 : stretchSpring.value;

    const moving =
      posSpring.active ||
      pressSpring.active ||
      stretchSpring.active ||
      pressTweenActive ||
      dragging ||
      Math.abs(flow) > 0.01 ||
      pressure > 0.002;

    dockEl.style.transition = 'opacity 180ms var(--wk-ease)';
    if (moving) {
      const tx = (flow * 0.16).toFixed(2);
      const ty = (-pressure * 0.6).toFixed(2);
      const sx = (1 + pressure * 0.022 + Math.abs(flow) * 0.00125).toFixed(4);
      const sy = (1 + pressure * 0.065 - Math.abs(flow) * 0.0006).toFixed(4);
      dockEl.style.transform = `translate3d(calc(-50% + ${tx}px), ${ty}px, 0) scale(${sx}, ${sy})`;
      // G2：删除原 --dock-glow 径向假光斑（tokens.css .wk-dock::after 已移除）；
      // 按压提亮只保留 uEmission（.wk-dock.is-pressed 的 --glass-emission .0112）。
    } else {
      dockEl.style.transform = 'translate3d(-50%, 0, 0)';
    }

    for (let i = 0; i < vis.length; i += 1) {
      const prox = clamp(1 - Math.abs(pos - i), 0, 1);
      vis[i].style.setProperty('--dock-prox', prox.toFixed(3));
    }
    if (pillEl && vis.length) {
      const i0 = Math.floor(pos);
      const i1 = Math.min(vis.length - 1, i0 + 1);
      const frac = pos - i0;
      const b0 = vis[i0];
      const b1 = vis[i1];
      if (b0 && b1 && b0.offsetWidth) {
        const left = b0.offsetLeft + (b1.offsetLeft - b0.offsetLeft) * frac;
        const width = b0.offsetWidth + (b1.offsetWidth - b0.offsetWidth) * frac;
        const speed = clamp(Math.abs(posSpring.velocity || 0) * 0.14 + Math.abs(flow) * 0.012, 0, 1.5);
        const psx = (1 + speed * 0.16 + pressure * 0.04).toFixed(4);
        const psy = (1 - speed * 0.07 + pressure * 0.05).toFixed(4);
        pillEl.style.width = `${width.toFixed(2)}px`;
        pillEl.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0) scale(${psx}, ${psy})`;
        pillEl.style.setProperty('--pill-energy', clamp(pressure * 0.85 + speed * 0.95, 0, 1).toFixed(3));
      }
    }
  };

  const ensureRaf = () => {
    if (rafId) return;
    const step = (now) => {
      if (pressTweenActive) {
        const k = clamp((now - pressAnimStart) / NovelMotion.CONTACT, 0, 1);
        pressSpring.jumpTo(pressAnimFrom + (1 - pressAnimFrom) * easeOutCubic(k));
        if (k >= 1) pressTweenActive = false;
      } else {
        pressSpring.step(now);
      }
      posSpring.step(now);
      stretchSpring.step(now);
      applyFrame();

      const needMore = pressTweenActive || posSpring.active || pressSpring.active || stretchSpring.active || dragging;
      if (needMore) {
        rafId = requestAnimationFrame(step);
      } else {
        rafId = 0;
      }
    };
    rafId = requestAnimationFrame(step);
  };

  const releaseVisuals = () => {
    activePointerId = null;
    downBtn = null;
    baseRect = null;
    pressTweenActive = false;
    clearTimeout(restTimer);
    if (prefersReducedMotion()) {
      pressSpring.jumpTo(0);
      stretchSpring.jumpTo(0);
      applyFrame();
    } else {
      pressSpring.setTarget(0);
      stretchSpring.setTarget(0);
      ensureRaf();
    }
  };

  const commit = (idx, { velocityPx = 0, fromDrag = false } = {}) => {
    visibleItems = getVisibleItems();
    const safeIdx = clamp(idx, 0, Math.max(0, visibleItems.length - 1));
    const targetBtn = visibleItems[safeIdx];
    const tabName = targetBtn?.dataset.tab;
    const prevIdx = selectedIndex;

    dragging = false;
    dockEl.classList.remove('is-pressed', 'is-dragging');
    releaseVisuals();

    selectedIndex = safeIdx;
    getAllItems().forEach((b) => b.classList.toggle('is-active', b === targetBtn));

    if (prefersReducedMotion()) {
      posSpring.jumpTo(safeIdx);
      applyFrame();
    } else {
      posSpring.setTarget(safeIdx, velocityPx / Math.max(24, segWidth));
      ensureRaf();
    }

    haptics.play('selection');
    if (targetBtn) playArchiveIcon(targetBtn);

    if (!fromDrag && safeIdx === prevIdx) {
      if (onReselectCb) {
        onReselectCb(tabName);
      } else {
        const startY = window.scrollY;
        if (startY > 2) {
          const t0 = performance.now();
          const scrollUp = (now) => {
            const p = clamp((now - t0) / 420, 0, 1);
            window.scrollTo(0, startY * (1 - easeOutCubic(p)));
            if (p < 1) requestAnimationFrame(scrollUp);
          };
          requestAnimationFrame(scrollUp);
        }
      }
      return;
    }

    if (onSelectCb) onSelectCb(tabName);
    else window.wkNavigate?.(tabName);
  };

  dockEl.style.touchAction = 'pan-y';
  let startY = 0;
  let verticalAborted = false;

  dockEl.addEventListener('pointerdown', (e) => {
    if (hiddenProgress > 0.4) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerId !== null) return;
    visibleItems = getVisibleItems();
    if (!visibleItems.length) return;
    activePointerId = e.pointerId;
    downBtn = e.target.closest?.('.wk-dock__item') || null;
    if (downBtn && downBtn.hidden) downBtn = null;
    baseRect = computeBaseRect();
    dragging = false;
    verticalAborted = false;
    startX = lastX = e.clientX;
    startY = e.clientY;
    lastT = performance.now();
    dragVelPx = 0;
    clearTimeout(restTimer);
    dockEl.classList.add('is-pressed');

    if (!prefersReducedMotion()) {
      pressAnimFrom = pressSpring.value;
      pressAnimStart = performance.now();
      pressTweenActive = true;
      posSpring.setTarget(fingerPosition(e.clientX));
      ensureRaf();
    } else {
      posSpring.jumpTo(fingerPosition(e.clientX));
      applyFrame();
    }
  });

  dockEl.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointerId) return;
    const dxTotal = e.clientX - startX;
    const dyTotal = e.clientY - startY;
    if (!dragging && Math.abs(dyTotal) > 10 && Math.abs(dyTotal) > Math.abs(dxTotal)) {
      verticalAborted = true;
      activePointerId = null;
      dockEl.classList.remove('is-pressed', 'is-dragging');
      releaseVisuals();
      posSpring.setTarget(selectedIndex);
      ensureRaf();
      return;
    }
    if (!dragging && Math.abs(dxTotal) > 6) {
      dragging = true;
      dockEl.classList.add('is-dragging');
      try {
        dockEl.setPointerCapture(e.pointerId);
      } catch {}
    }
    if (!dragging) return;

    const now = performance.now();
    const dtSec = Math.max(0.001, (now - lastT) / 1000);
    const speed = (e.clientX - lastX) / dtSec;
    dragVelPx = dragVelPx * speed < 0 ? speed : dragVelPx * 0.35 + speed * 0.65;
    lastX = e.clientX;
    lastT = now;

    const finger = fingerPosition(e.clientX);
    if (prefersReducedMotion()) {
      posSpring.jumpTo(finger);
      applyFrame();
    } else {
      posSpring.jumpTo(posSpring.value + (finger - posSpring.value) * 0.8);
      const targetFlow = clamp(speed * 0.028, -24, 24);
      stretchSpring.jumpTo(stretchSpring.value + (targetFlow - stretchSpring.value) * 0.55);
      clearTimeout(restTimer);
      restTimer = setTimeout(() => {
        if (activePointerId !== null) {
          stretchSpring.setTarget(0);
          ensureRaf();
        }
      }, 100);
      ensureRaf();
    }
  });

  const onEnd = (e, cancelled = false) => {
    if (e.pointerId !== activePointerId) return;
    const dyEnd = Math.abs((e.clientY ?? startY) - startY);
    const dxEnd = Math.abs((e.clientX ?? startX) - startX);
    const wasVertical = verticalAborted || (!dragging && dyEnd > 10 && dyEnd > dxEnd);
    activePointerId = null;
    try {
      dockEl.releasePointerCapture(e.pointerId);
    } catch {}

    if (cancelled || wasVertical) {
      dragging = false;
      dockEl.classList.remove('is-pressed', 'is-dragging');
      releaseVisuals();
      posSpring.setTarget(selectedIndex);
      ensureRaf();
      return;
    }

    const wasDragging = dragging;
    suppressClickUntil = performance.now() + 200;
    visibleItems = getVisibleItems();
    if (wasDragging) {
      const projected = fingerPosition(lastX) + clamp((dragVelPx / Math.max(24, segWidth)) * 0.055, -0.22, 0.22);
      commit(Math.round(projected), { velocityPx: dragVelPx, fromDrag: true });
    } else {
      let hitIdx = Math.round(fingerPosition(e.clientX));
      if (downBtn && !downBtn.hidden && Math.abs(e.clientX - startX) <= 18) {
        const directIdx = visibleItems.indexOf(downBtn);
        if (directIdx >= 0) hitIdx = directIdx;
      }
      commit(hitIdx, { fromDrag: false });
    }
  };

  dockEl.addEventListener('pointerup', (e) => onEnd(e, false));
  dockEl.addEventListener('pointercancel', (e) => onEnd(e, true));

  getAllItems().forEach((btn) => {
    btn.addEventListener('click', (e) => {
      if (performance.now() < suppressClickUntil) {
        e.preventDefault();
        return;
      }
      visibleItems = getVisibleItems();
      const idx = visibleItems.indexOf(btn);
      if (idx >= 0) commit(idx, { fromDrag: false });
    });
  });

  applyFrame();

  const api = {
    setHandlers({ onSelect, onReselect } = {}) {
      if (onSelect) onSelectCb = onSelect;
      if (onReselect) onReselectCb = onReselect;
    },
    updateVisibleTabs(tabs) {
      const allow = new Set(Array.isArray(tabs) ? tabs : ['discover', 'shelf', 'local', 'me']);
      const all = getAllItems();
      all.forEach((b) => {
        b.hidden = !allow.has(b.dataset.tab);
      });
      visibleItems = getVisibleItems();
      const curBtn = visibleItems.find((b) => b.classList.contains('is-active')) || visibleItems[0];
      selectedIndex = Math.max(0, visibleItems.indexOf(curBtn));
      all.forEach((b) => b.classList.toggle('is-active', b === curBtn));
      posSpring.jumpTo(selectedIndex);
      applyFrame();
      return curBtn?.dataset.tab || 'discover';
    },
    setActive(tabName, { animate = true } = {}) {
      visibleItems = getVisibleItems();
      const idx = visibleItems.findIndex((b) => b.dataset.tab === tabName);
      if (idx < 0) return;
      selectedIndex = idx;
      getAllItems().forEach((b) => b.classList.toggle('is-active', b === visibleItems[idx]));
      if (!animate || prefersReducedMotion()) {
        posSpring.jumpTo(idx);
        applyFrame();
      } else {
        posSpring.setTarget(idx);
        ensureRaf();
      }
    },
    setHiddenProgress(t) {
      hiddenProgress = clamp(t, 0, 1);
      dockEl.style.opacity = (1 - hiddenProgress).toFixed(3);
      dockEl.style.pointerEvents = hiddenProgress > 0.1 ? 'none' : '';
      if (hiddenProgress >= 0.99) dockEl.setAttribute('aria-hidden', 'true');
      else dockEl.removeAttribute('aria-hidden');
    },
    getState() {
      return {
        selectedIndex,
        tab: visibleItems[selectedIndex]?.dataset.tab || null,
        visibleTabs: visibleItems.map((b) => b.dataset.tab),
        position: +posSpring.value.toFixed(4),
        pressure: +pressSpring.value.toFixed(4),
        stretch: +stretchSpring.value.toFixed(4),
        dragging,
        hiddenProgress,
      };
    },
  };

  dockEl.__wkDockCtrl = api;
  window.wkDock = api;
  return api;
}

/* ---------------- 液态开关水平拖动（lib/glass_controls.dart + liquid_glass_easy 4.3） ----------------
 * 尺寸（scaled .9）：轨道 56.7×25.2，静止滑块 33.3×21.6，按住 52.2×34.5。
 * 滑块中心随手 1:1 平移，越过两个静止位后用 sqrt 橡皮筋（源码 overshootRoom）；
 * 按住时膨胀后的药丸以原中心为轴，因此会溢出轨道左右/上下边界。 */

function initSwitchDrag() {
  if (document.__wkSwitchDragBound) return;
  document.__wkSwitchDragBound = true;

  let active = null;
  let allowSynthClickEl = null;
  let suppressClickEl = null;

  const rubber = (value, min, max, room) => {
    if (value < min) return min - Math.min(Math.sqrt(min - value), room);
    if (value > max) return max + Math.min(Math.sqrt(value - max), room);
    return value;
  };

  document.addEventListener('pointerdown', (e) => {
    const sw = e.target.closest?.('.wk-switch');
    if (!sw) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const rect = sw.getBoundingClientRect();
    const thumb = sw.querySelector('.wk-switch__thumb');
    if (!rect.width || !thumb) return;
    const trackW = rect.width;
    const trackH = rect.height;
    const restW = thumb.getBoundingClientRect().width || trackW * (37 / 63);
    const scale = trackW / 63;
    const padding = 2 * scale;
    const pressedW = trackW * (58 / 63);
    const pressedH = trackH * (38.333 / 28);
    const restOff = padding + restW / 2;
    const restOn = trackW - restOff;
    const initOn = sw.getAttribute('aria-checked') === 'true';
    const startCenter = initOn ? restOn : restOff;
    active = {
      sw,
      thumb,
      pointerId: e.pointerId,
      startX: e.clientX,
      lastX: e.clientX,
      lastT: performance.now(),
      vel: 0,
      initOn,
      trackW,
      padding,
      pressedW,
      pressedH,
      restOff,
      restOn,
      room: 20 * scale,
      startCenter,
      center: startCenter,
      lastSide: initOn,
      moved: false,
    };
    // 先给初始膨胀位移：按住的玻璃药丸以静止中心为轴，因此左右都会探出轨道。
    sw.classList.add('is-pressed');
    sw.classList.remove('is-settling');
    sw.style.setProperty('--switch-drag-x', `${(startCenter - pressedW / 2 - padding).toFixed(2)}px`);
    try {
      sw.setPointerCapture(e.pointerId);
    } catch {}
  });

  document.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== active.pointerId) return;
    const dx = e.clientX - active.startX;
    if (!active.moved && Math.abs(dx) > 4) {
      active.moved = true;
      active.sw.classList.add('is-dragging');
    }
    if (!active.moved) return;

    const now = performance.now();
    const dt = Math.max(1, now - active.lastT);
    const inst = ((e.clientX - active.lastX) / dt) * 1000;
    active.vel = active.vel * 0.62 + inst * 0.38;
    active.lastX = e.clientX;
    active.lastT = now;

    const center = rubber(active.startCenter + dx, active.restOff, active.restOn, active.room);
    active.center = center;
    const x = center - active.pressedW / 2 - active.padding;
    active.sw.style.setProperty('--switch-drag-x', `${x.toFixed(2)}px`);
    // G6 水平速度果冻形变：scaleX(1+|v|k)、scaleY(1-|v|k*0.5)
    const k = clamp(Math.abs(active.vel) / 6200, 0, 0.16);
    active.sw.style.setProperty('--switch-sx', (1 + k).toFixed(4));
    active.sw.style.setProperty('--switch-sy', (1 - k * 0.5).toFixed(4));

    const side = center >= (active.restOff + active.restOn) / 2;
    if (side !== active.lastSide) {
      active.lastSide = side;
      haptics.play('selection');
    }
  });

  const endDrag = (e, cancelled = false) => {
    if (!active || e.pointerId !== active.pointerId) return;
    const { sw, moved, initOn, center, restOff, restOn } = active;
    active = null;
    sw.classList.remove('is-dragging', 'is-pressed');
    sw.style.removeProperty('--switch-drag-x');
    sw.style.removeProperty('--switch-sx');
    sw.style.removeProperty('--switch-sy');
    clearSwitchRefraction(sw);
    // 松开时的平滑过冲（420ms 果冻）
    if (!prefersReducedMotion()) {
      sw.classList.remove('is-settling');
      void sw.offsetWidth;
      sw.classList.add('is-settling');
      setTimeout(() => sw.classList.remove('is-settling'), 460);
    }
    try {
      sw.releasePointerCapture(e.pointerId);
    } catch {}

    if (moved) {
      suppressClickEl = sw;
      setTimeout(() => {
        if (suppressClickEl === sw) suppressClickEl = null;
      }, 160);
      if (!cancelled) {
        const nextOn = center >= (restOff + restOn) / 2;
        if (nextOn !== initOn) {
          allowSynthClickEl = sw;
          sw.click();
          allowSynthClickEl = null;
        }
      }
    }
  };

  document.addEventListener('pointerup', (e) => endDrag(e, false));
  document.addEventListener('pointercancel', (e) => endDrag(e, true));

  document.addEventListener(
    'click',
    (e) => {
      const sw = e.target.closest?.('.wk-switch');
      if (!sw) return;
      if (suppressClickEl === sw && allowSynthClickEl !== sw) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true
  );
}

/* ---------------- G6：Switch 按住折射层（thickness=8 胶囊） ---------------- */

function switchThumbOf(sw) {
  return sw?.querySelector('.wk-switch__thumb') || null;
}

function applySwitchRefraction(sw) {
  const thumb = switchThumbOf(sw);
  if (!thumb) return;
  thumb.dataset.wkGlassThickness = '8';
  clearTimeout(thumb.__wkPressTimer);
  // 膨胀动画 400ms：260ms 时尺寸已接近 52.2×34.5，避免用静止 33.3×21.6 生成贴图
  thumb.__wkPressTimer = setTimeout(() => {
    if (sw.classList.contains('is-pressed') || sw.matches(':active')) applyRefraction(thumb);
  }, 260);
}

function clearSwitchRefraction(sw) {
  const thumb = switchThumbOf(sw);
  if (!thumb) return;
  clearTimeout(thumb.__wkPressTimer);
  clearRefraction(thumb);
}

function initSwitchRefraction() {
  if (document.__wkSwitchRefractBound) return;
  document.__wkSwitchRefractBound = true;
  document.addEventListener(
    'pointerdown',
    (e) => {
      const sw = e.target.closest?.('.wk-switch');
      if (sw) applySwitchRefraction(sw);
    },
    true
  );
  const release = (e) => {
    const sw = e.target.closest?.('.wk-switch');
    if (sw) clearSwitchRefraction(sw);
    else document.querySelectorAll('.wk-switch.is-pressed').forEach((el) => clearSwitchRefraction(el));
  };
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
}

/* ---------------- G6：AppGlassSegments 选中滑块拖拽跟手 ---------------- */

function initSegmentDrag() {
  if (document.__wkSegDragBound) return;
  document.__wkSegDragBound = true;
  let active = null;
  let suppressSeg = null;
  let allowSynthSeg = null;

  const thumbPos = (seg, thumb, btn, pad) => {
    const segRect = seg.getBoundingClientRect();
    const r = btn.getBoundingClientRect();
    thumb.style.width = `${r.width}px`;
    thumb.style.transform = `translate3d(${r.left - segRect.left - pad}px, 0, 0)`;
  };

  const moveTo = (clientX) => {
    if (!active) return;
    const { seg, thumb, pad, rects } = active;
    const local = clientX - seg.getBoundingClientRect().left;
    let best = rects[0];
    let bestDist = Infinity;
    for (const item of rects) {
      const d = Math.abs(local - item.center);
      if (d < bestDist) {
        bestDist = d;
        best = item;
      }
    }
    active.target = best.btn;
    thumbPos(seg, thumb, best.btn, pad);
  };

  document.addEventListener('pointerdown', (e) => {
    const seg = e.target.closest?.('.wk-seg');
    if (!seg) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const thumb = seg.querySelector('.wk-seg__thumb');
    const btns = [...seg.querySelectorAll('.wk-seg__btn')];
    if (!thumb || btns.length < 2) return;
    const pad = seg.classList.contains('wk-seg--compact') ? 3 : 4;
    const segRect = seg.getBoundingClientRect();
    const rects = btns.map((btn) => {
      const r = btn.getBoundingClientRect();
      return { btn, left: r.left - segRect.left, width: r.width, center: r.left - segRect.left + r.width / 2 };
    });
    active = {
      seg,
      thumb,
      btns,
      pad,
      rects,
      pointerId: e.pointerId,
      startX: e.clientX,
      moved: false,
      target: btns.find((b) => b.classList.contains('is-active')) || btns[0],
    };
    thumb.style.transition = 'none';
  });

  document.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== active.pointerId) return;
    if (!active.moved && Math.abs(e.clientX - active.startX) > 4) {
      active.moved = true;
      active.seg.classList.add('is-dragging');
      try {
        active.seg.setPointerCapture(e.pointerId);
      } catch {}
    }
    if (!active.moved) return;
    moveTo(e.clientX);
  });

  const finish = (e, cancelled = false) => {
    if (!active || e.pointerId !== active.pointerId) return;
    const { seg, thumb, moved, target, btns } = active;
    const pressed = btns.find((b) => b === target);
    active = null;
    seg.classList.remove('is-dragging');
    thumb.style.transition = '';
    try {
      seg.releasePointerCapture(e.pointerId);
    } catch {}
    if (!moved || cancelled) return;
    suppressSeg = seg;
    allowSynthSeg = pressed;
    setTimeout(() => {
      if (suppressSeg === seg) suppressSeg = null;
    }, 220);
    // 拖到别的分段：合成一次点击交给既有业务处理；点回原段则无副作用
    if (pressed && !pressed.classList.contains('is-active')) {
      try {
        pressed.click();
      } catch {}
    }
    allowSynthSeg = null;
    setTimeout(() => window.wkSyncSegs?.(seg), 60);
  };

  document.addEventListener('pointerup', (e) => finish(e, false));
  document.addEventListener('pointercancel', (e) => finish(e, true));

  document.addEventListener(
    'click',
    (e) => {
      if (!suppressSeg) return;
      if (allowSynthSeg && (e.target === allowSynthSeg || allowSynthSeg.contains(e.target))) return;
      if (suppressSeg.contains(e.target)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true
  );

  document.addEventListener('click', (e) => {
    const seg = e.target.closest?.('.wk-seg');
    if (seg) setTimeout(() => window.wkSyncSegs?.(seg), 40);
  });
}

/* ---------------- G6：AppGlassSlider（原生 range 语义 + 自研 52px 玻璃轨道） ---------------- */

function enhanceRangeInput(input) {
  if (!input || input.classList.contains('wk-range')) return;
  input.classList.add('wk-range');
  if (input.dataset.compact === '1' || input.closest('.wk-range-row--compact'))
    input.classList.add('wk-range--compact');
  const update = () => {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const value = Number(input.value || 0);
    const p = max > min ? (value - min) / (max - min) : 0;
    input.style.setProperty('--wk-range-progress', `${(clamp(p, 0, 1) * 100).toFixed(2)}%`);
  };
  const hapticTick = () => {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const step = Number(input.step || 0);
    const value = Number(input.value || 0);
    if (!(max > min)) return;
    const steps = step > 0 ? Math.round((max - min) / step) : 20;
    const tick = Math.round(((value - min) / (max - min)) * steps);
    if (input.__wkTick === tick) return;
    input.__wkTick = tick;
    if (value <= min || value >= max) haptics.play('boundary');
    else haptics.play('detent');
  };
  input.addEventListener('input', () => {
    update();
    hapticTick();
  });
  input.addEventListener('change', update);
  const lift = () => input.classList.add('is-lifted');
  const unlift = () => input.classList.remove('is-lifted');
  input.addEventListener('pointerdown', lift);
  input.addEventListener('pointerup', unlift);
  input.addEventListener('pointercancel', unlift);
  input.addEventListener('blur', unlift);
  update();
}

function initRangeSliders() {
  if (typeof document === 'undefined') return;
  const scan = (root = document) => {
    root.querySelectorAll?.('input[type="range"]').forEach(enhanceRangeInput);
  };
  scan();
  let timer = 0;
  const mo = new MutationObserver(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      scan();
    }, 140);
  });
  mo.observe(document.body, { childList: true, subtree: true });
}

/* ---------------- G5：Dark 玻璃 tint（lerp(darkMilk, glassSurface, opacity)） ---------------- */

function parseCssRgb(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return hex.split('').map((c) => parseInt(c + c, 16));
    }
    if (hex.length === 6) {
      return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
    }
    return null;
  }
  const m = s.match(/^rgba?\(([^)]+)\)/i);
  if (m) {
    const parts = m[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map((p) => parseFloat(p));
    if (parts.length >= 3) return parts.slice(0, 3).map((v) => Math.round(v));
  }
  // P0-01：tokens.css 的 --wk-milk-rgb 是裸数字串（如 "242, 241, 247"），
  // 此前只认 #hex / rgba() 导致恒回退 Classic 乳白 254,253,248。
  if (!/[a-zA-Z()%#]/.test(s)) {
    const parts = s
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((p) => Number(p));
    if (parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v))) {
      return parts.slice(0, 3).map((v) => Math.round(v));
    }
  }
  return null;
}

const toHex2 = (rgb) => '#' + rgb.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');

/**
 * G5：tint(dark, opacity) = lerp(darkMilk #F6F6F6, glassSurface #242424, opacity)。
 * 先把 .87 时的经典值校准到 #3F3F3F；用户实时调不透明度时按同一公式重算。
 * Monet 由 theme.js 注入 --wk-dark-milk/--wk-glass-surface（onSurface / surfaceContainerLow）。
 */
export function computeGlassTint() {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const dark = root.getAttribute('data-theme') === 'dark';
  const opacity = clamp(Number(getPerformancePrefs().glassOpacity), 0, 1);
  let rgb;
  if (dark) {
    const darkMilk = parseCssRgb(style.getPropertyValue('--wk-dark-milk')) || [246, 246, 246];
    const glassSurface = parseCssRgb(style.getPropertyValue('--wk-glass-surface')) || [36, 36, 36];
    rgb = darkMilk.map((v, i) => v + (glassSurface[i] - v) * opacity);
  } else {
    // Monet Light：theme.js 把 --wk-milk-rgb 写成 buildMonetTokens 的染色乳白；
    // 再以 --wk-milk（hex）兜底，绝不再回退 Classic 254,253,248 而丢染色。
    rgb = parseCssRgb(style.getPropertyValue('--wk-milk-rgb')) ||
      parseCssRgb(style.getPropertyValue('--wk-milk')) || [254, 253, 248];
  }
  rgb = rgb.map((v) => Math.round(v));
  const tint = toHex2(rgb);
  root.style.setProperty('--wk-glass-tint-rgb', rgb.join(', '));
  root.style.setProperty('--wk-glass-tint', tint);
  const info = {
    dark,
    opacity: +opacity.toFixed(3),
    darkMilk: dark ? parseCssRgb(style.getPropertyValue('--wk-dark-milk')) || [246, 246, 246] : null,
    glassSurface: dark ? parseCssRgb(style.getPropertyValue('--wk-glass-surface')) || [36, 36, 36] : null,
    rgb,
    tint,
  };
  window.wkGlassTint = info;
  return info;
}

/* ---------------- 2.2 ProgressiveBlur 组件（4~5 层递增 blur + smoothstep mask + 纯黑微暗层） ---------------- */

const PB_SIGMAS = [1, 2.2, 4.2, 6.5, 8];
const pbContainers = new Map(); // kind -> el
let pbPerf = null;
// 阅读器 Chrome 显隐 strength（0..1）：原版 ReaderEdgeBlur 随 _chrome 动画连续插值，
// 而不是直接 opacity:0/visibility:hidden。这里用 rAF + easeInOut 同步缩放 sigma 与 shade 不透明度。
let pbChromeStrength = 1;
let pbChromeRaf = 0;
let pbChromeObserver = null;

const easeInOutStrength = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/**
 * P0-04：各挂载点精确几何（PARITY-SPEC 2.2.1 / reader_chrome.dart:46-50）。
 * - header：plateau=safeTop，羽化到 safeTop+112；
 * - dock / reader-bottom：plateau=safeBottom+12，羽化到 safeBottom+66；
 * - reader-top：plateau=top+topInset+56（顶栏 56px），5 层羽化终点落在 plateau+24..56。
 * 每层 sigma 越小覆盖越远、sigma 越大越贴近 plateau（depth² 近似）。
 */
function pbGeometry(kind, side) {
  if (side === 'top') return { plateau: 0, ends: [112, 92, 74, 56, 38] };
  if (kind === 'stats-bottom') return { plateau: 0, ends: [148, 122, 96, 70, 44] };
  if (kind === 'detail-dock') return { plateau: 0, ends: [96, 78, 62, 46, 30] };
  return { plateau: 0, ends: [104, 86, 68, 50, 32] };
}

function pbMaskString(side, endPx, plateauPx) {
  const envVar = side === 'top' ? 'env(safe-area-inset-top, 0px)' : 'env(safe-area-inset-bottom, 0px)';
  const into = side === 'top' ? 'to bottom' : 'to top';
  const plateau = Math.max(0, Math.min(plateauPx, endPx - 1));
  const span = Math.max(1, endPx - plateau);
  const stops = [`rgba(0,0,0,1) 0px`, `rgba(0,0,0,1) calc(${envVar} + ${plateau}px)`];
  const mid = [0.2, 0.5, 0.8];
  const alphas = [0.84, 0.5, 0.16];
  for (let i = 0; i < mid.length; i += 1) {
    stops.push(`rgba(0,0,0,${alphas[i]}) calc(${envVar} + ${(plateau + span * mid[i]).toFixed(1)}px)`);
  }
  stops.push(`rgba(0,0,0,0) calc(${envVar} + ${endPx}px)`);
  return `linear-gradient(${into}, ${stops.join(', ')})`;
}

function createProgressiveBlur(kind, side, parent = document.body) {
  // P6 修复：buildDetailPage 与 #subpageHost 的 MutationObserver 会各挂一次同 kind 的模糊带，
  // 这里在挂载前清掉同 kind 的旧实例，保证任一时刻同 kind 只有一份（少一次全屏合成）。
  const kindClass = `wk-progressive-blur--${kind}`;
  try {
    // 与 pbContainers 解耦：创建前把文档内同 kind 的旧实例全部清掉，任意入口都幂等。
    if (typeof document !== 'undefined') {
      document.querySelectorAll(`.${kindClass}`).forEach((dup) => dup.remove());
    }
    if (parent && typeof parent.querySelectorAll === 'function') {
      parent.querySelectorAll(`.${kindClass}`).forEach((dup) => dup.remove());
    }
  } catch {}
  const el = document.createElement('div');
  el.className = `wk-progressive-blur wk-progressive-blur--${kind}`;
  el.setAttribute('aria-hidden', 'true');
  el.dataset.pbSide = side;
  const geom = pbGeometry(kind, side);
  el.dataset.pbPlateau = String(geom.plateau);
  el.style.setProperty('--pb-plateau', `${geom.plateau}px`);
  for (let i = 0; i < PB_SIGMAS.length; i += 1) {
    const layer = document.createElement('i');
    layer.className = 'wk-progressive-blur__layer';
    layer.dataset.pbBase = String(PB_SIGMAS[i]);
    layer.style.setProperty('--pb-mask', pbMaskString(side, geom.ends[i], geom.plateau));
    el.appendChild(layer);
  }
  const shade = document.createElement('i');
  shade.className = 'wk-progressive-blur__shade';
  el.appendChild(shade);
  parent.appendChild(el);
  pbContainers.set(kind, el);
  return el;
}

/** 按当前性能偏好 + 阅读器 Chrome strength 重算所有层（唯一写入 --pb-sigma / backdrop-filter 的地方）。 */
function applyProgressiveBlurFrame() {
  const perf = pbPerf || getPerformancePrefs();
  const scale = clamp(Number(perf.blurPx) / 8, 0, 3);
  pbContainers.forEach((el, kind) => {
    if (!el.isConnected) {
      pbContainers.delete(kind);
      return;
    }
    const isReader = kind === 'reader-top' || kind === 'reader-bottom';
    const strength = isReader ? pbChromeStrength : 1;
    const active = !!perf.edgeBlur && Number(perf.blurPx) > 0 && strength > 0.001;
    el.hidden = !perf.edgeBlur;
    el.classList.remove('is-off');
    if (isReader) {
      // inline 覆盖 tokens.css 的 chrome-off 瞬隐，交给 rAF strength 过渡
      el.style.opacity = String(perf.edgeBlur ? strength : 0);
      el.style.visibility = active ? 'visible' : 'hidden';
    }
    el.querySelectorAll('.wk-progressive-blur__layer').forEach((layer) => {
      const base = Number(layer.dataset.pbBase) || 8;
      if (!active) {
        // P0-04：blurPx<=0 或低性能关闭边缘模糊时 backdrop-filter 必须为 none（不再残留 0.25px）
        layer.style.setProperty('--pb-sigma', '0px');
        layer.style.backdropFilter = 'none';
        layer.style.webkitBackdropFilter = 'none';
      } else {
        layer.style.setProperty('--pb-sigma', `${Math.max(0.05, base * scale * strength).toFixed(2)}px`);
        layer.style.backdropFilter = '';
        layer.style.webkitBackdropFilter = '';
      }
    });
    const shade = el.querySelector('.wk-progressive-blur__shade');
    if (shade) shade.style.opacity = isReader ? String(strength) : '';
  });
}

export function updateProgressiveBlur(perf = getPerformancePrefs()) {
  pbPerf = perf;
  applyProgressiveBlurFrame();
}

function setReaderChromeStrength(target) {
  if (typeof document === 'undefined') return;
  const next = clamp(target, 0, 1);
  if (prefersReducedMotion()) {
    if (pbChromeRaf) cancelAnimationFrame(pbChromeRaf);
    pbChromeRaf = 0;
    pbChromeStrength = next;
    applyProgressiveBlurFrame();
    return;
  }
  const from = pbChromeStrength;
  if (Math.abs(from - next) < 1e-4) {
    pbChromeStrength = next;
    applyProgressiveBlurFrame();
    return;
  }
  if (pbChromeRaf) cancelAnimationFrame(pbChromeRaf);
  // Chrome 展开 420ms / 收起 320ms（NovelMotion.enter/exit），strength 走 Curves.easeInOut
  const total = next > from ? 420 : 320;
  const t0 = performance.now();
  const step = (now) => {
    const k = clamp((now - t0) / total, 0, 1);
    pbChromeStrength = from + (next - from) * easeInOutStrength(k);
    applyProgressiveBlurFrame();
    if (k < 1) {
      pbChromeRaf = requestAnimationFrame(step);
    } else {
      pbChromeRaf = 0;
      pbChromeStrength = next;
      applyProgressiveBlurFrame();
    }
  };
  pbChromeRaf = requestAnimationFrame(step);
}

function syncReaderChromeStrength() {
  if (typeof document === 'undefined') return;
  setReaderChromeStrength(document.body.classList.contains('chrome-off') ? 0 : 1);
}

/**
 * P0-01：统计页页眉不再用 blur(14px) + 纸色渐变，改挂 ProgressiveBlur。
 * 因为 .subpage 是 position:fixed + overflow:auto 且带 will-change:transform，
 * 把组件挂进 sticky 的 .archive-header-bar 内部并用 position:absolute 向上下延伸 112px，
 * 既不受子页滚动/转场影响，也不会模糊页眉自身文字（z-index:-1 位于 header 内容之后）。
 */
function syncSubpageSlot(kind, side, parent) {
  const existing = pbContainers.get(kind);
  if (!parent) {
    if (existing) {
      existing.remove();
      pbContainers.delete(kind);
    }
    return false;
  }
  if (existing && parent.contains(existing)) return false;
  if (existing) {
    existing.remove();
    pbContainers.delete(kind);
  }
  createProgressiveBlur(kind, side, parent);
  return true;
}

function syncStatsHeaderBlur() {
  if (typeof document === 'undefined') return;
  let changed = false;
  const header = document.querySelector('.stats-route .archive-header-bar');
  changed = syncSubpageSlot('stats-header', 'top', header) || changed;
  const statsHost = document.querySelector('.subpage .stats-route');
  changed = syncSubpageSlot('stats-bottom', 'bottom', statsHost) || changed;
  const detailHost = document.querySelector('.subpage.has-detail-dock');
  changed = syncSubpageSlot('detail-dock', 'bottom', detailHost) || changed;
  const dockBlur = pbContainers.get('dock');
  if (dockBlur) {
    const hasSubpage = !!document.querySelector('#subpageHost .subpage:not([hidden]):not(.is-closing)');
    dockBlur.classList.toggle('is-under-subpage', hasSubpage);
  }
  if (changed) updateProgressiveBlur();
}

export function mountDetailDockBlur(detailPageEl) {
  if (typeof document === 'undefined' || !detailPageEl) return null;
  syncSubpageSlot('detail-dock', 'bottom', detailPageEl);
  updateProgressiveBlur();
  return pbContainers.get('detail-dock') || null;
}

export function mountProgressiveBlur() {
  if (typeof document === 'undefined') return;
  const isReader = /\/read\.html$/i.test(location.pathname) || !!document.querySelector('.reader-shell, body.reader');
  if (document.querySelector('.topbar') && !pbContainers.has('header')) {
    createProgressiveBlur('header', 'top');
  }
  if ((document.querySelector('#dock') || document.querySelector('.app')) && !pbContainers.has('dock')) {
    createProgressiveBlur('dock', 'bottom');
  }
  if (isReader) {
    // 阅读器不能改 read.html/reader.css：挂到 .page（position:fixed 的阅读栈上下文）内部，
    // z-index 14 在正文/翻页层(8-9)之上、Chrome(20/30)之下，避免把顶栏与按钮一起模糊。
    const page = document.querySelector('#page, .page') || document.body;
    if (!pbContainers.has('reader-top')) createProgressiveBlur('reader-top', 'top', page);
    if (!pbContainers.has('reader-bottom')) createProgressiveBlur('reader-bottom', 'bottom', page);
    pbChromeStrength = document.body.classList.contains('chrome-off') ? 0 : 1;
    if (!pbChromeObserver) {
      pbChromeObserver = new MutationObserver(() => syncReaderChromeStrength());
      pbChromeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
  }
  syncStatsHeaderBlur();
  const host = document.getElementById('subpageHost');
  if (host && !host.__wkStatsBlurObserver) {
    host.__wkStatsBlurObserver = new MutationObserver(() => syncStatsHeaderBlur());
    host.__wkStatsBlurObserver.observe(host, { childList: true, subtree: true });
  }
  updateProgressiveBlur();
}

/* ---------------- 光学滤镜 + 果冻按压 + 分段滑块 ---------------- */

export function initGlassOptics() {
  if (typeof document === 'undefined') return null;
  initRefractionEngine();

  hydrateArchiveIcons(document);
  initGlassDock(document.getElementById('dock'));
  initSwitchDrag();
  initSwitchRefraction();
  initSegmentDrag();
  initRangeSliders();
  mountProgressiveBlur();

  const JELLY_SEL =
    '.r-dock6, .wk-switch, .wk-panel, .wk-glass-pill, .wk-glass-text-btn, .detail-glass-pill, .novel-row, .grid-tile, .feature-entry, .palette-card, .palette-src-btn, .palette-action-pill, .aa-card, .detail-resume, .r-chip-btn, .icon-btn, .r-btn, .primary-btn, .tool-pill';
  document.addEventListener('pointerdown', (e) => {
    const target = e.target.closest?.(JELLY_SEL);
    if (target) target.classList.add('is-pressed');
  });
  const releasePressed = () => {
    document.querySelectorAll('.is-pressed:not(.wk-dock)').forEach((el) => {
      el.classList.remove('is-pressed');
    });
  };
  document.addEventListener('pointerup', releasePressed);
  document.addEventListener('pointercancel', releasePressed);
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('.wk-switch')) haptics.play('selection');
    const iconBtn = e.target.closest?.('.r-dock6__item, .icon-btn, .r-btn, .open-btn, .page-btn');
    if (iconBtn) {
      if (!playArchiveIcon(iconBtn)) {
        const innerSvg = iconBtn.querySelector('svg');
        if (innerSvg) {
          innerSvg.classList.remove('is-icon-bouncing');
          void innerSvg.getBoundingClientRect();
          innerSvg.classList.add('is-icon-bouncing');
        }
      }
    }
  });

  syncSegmentedThumbs();
  window.wkSyncSegs = syncSegmentedThumbs;
  applyVisualPrefs();
  window.wkApplyVisualPrefs = applyVisualPrefs;
  window.wkGetPerformancePrefs = getPerformancePrefs;

  if (!window.__wkUpdateWatcherBound) {
    window.__wkUpdateWatcherBound = true;
    let updateNoticeShown = false;
    let loadedBuildId = null;

    const showAppUpdateNotice = () => {
      if (updateNoticeShown || typeof document === 'undefined') return;
      updateNoticeShown = true;
      let el = document.getElementById('wkUpdateNotice');
      if (!el) {
        el = document.createElement('button');
        el.id = 'wkUpdateNotice';
        el.type = 'button';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.textContent = '新版本已就绪，点击刷新';
        Object.assign(el.style, {
          position: 'fixed',
          left: '50%',
          top: 'calc(env(safe-area-inset-top, 0px) + 14px)',
          transform: 'translateX(-50%)',
          zIndex: '9999',
          padding: '8px 16px',
          borderRadius: '999px',
          border: '1px solid rgba(255,255,255,0.22)',
          background: 'var(--wk-primary, #1f5c73)',
          color: 'var(--wk-on-primary, #ffffff)',
          fontSize: '12px',
          fontWeight: '600',
          boxShadow: '0 8px 24px rgba(0,0,0,0.22)',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        });
        el.addEventListener('click', () => {
          void purgeCachesAndReload(window.__wkBuildId || '');
        });
        document.body.appendChild(el);
      }
    };

    const purgeCachesAndReload = async (targetBuildId) => {
      try {
        if (targetBuildId) sessionStorage.setItem('wk.reloadedBuild', String(targetBuildId));
      } catch {}
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.filter((k) => k.startsWith('wenkuweb-shell-')).map((k) => caches.delete(k)));
        }
      } catch {}
      try {
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.update().catch(() => {})));
        }
      } catch {}
      location.reload();
    };

    const pageBuildMeta = document.querySelector('meta[name="wk-build"]')?.getAttribute('content') || '';
    const pageBuildId = pageBuildMeta && pageBuildMeta !== '__BUILD_ID__' ? pageBuildMeta : null;
    if (pageBuildId) {
      loadedBuildId = pageBuildId;
      window.__wkBuildId = pageBuildId;
    }

    const checkBuildVersion = async () => {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = await res.json();
        const bid = data && data.buildId ? String(data.buildId) : null;
        if (!bid) return null;
        if (loadedBuildId === null) {
          loadedBuildId = bid;
          window.__wkBuildId = bid;
        } else if (loadedBuildId !== bid) {
          let alreadyReloaded = false;
          try {
            alreadyReloaded = sessionStorage.getItem('wk.reloadedBuild') === bid;
          } catch {}
          // 页面刚加载就发现 HTML 构建号落后于服务端（旧 SW / 浏览器缓存），自动清壳缓存并静默重载一次；
          // 运行中途服务端升级则弹更新条，不打断正在阅读的现场。
          const isInitialBootCheck = performance.now() < 8000;
          if (isInitialBootCheck && !alreadyReloaded) {
            void purgeCachesAndReload(bid);
            return bid;
          }
          showAppUpdateNotice();
        }
        return bid;
      } catch {
        return null;
      }
    };

    window.__wkCheckUpdate = checkBuildVersion;
    window.__wkShowUpdateNotice = showAppUpdateNotice;
    void checkBuildVersion();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void checkBuildVersion();
    });

    if (
      'serviceWorker' in navigator &&
      (window.isSecureContext ||
        location.protocol === 'https:' ||
        location.hostname === '127.0.0.1' ||
        location.hostname === 'localhost')
    ) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (hadController) showAppUpdateNotice();
      });
      navigator.serviceWorker
        .register('/sw.js', { updateViaCache: 'none' })
        .then((reg) => {
          reg.addEventListener('updatefound', () => {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', () => {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                showAppUpdateNotice();
              }
            });
          });
        })
        .catch(() => {});
    }
  }

  const info = {
    uIndex: U_INDEX,
    uIndexCalibrated: U_INDEX_CALIBRATED,
    uThickness: 16,
    uOverlayThickness: OVERLAY_THICKNESS,
    uTintAlpha: U_TINT_ALPHA,
    uEmission: U_EMISSION,
    refractionSupported: REFRACTION_RELIABILITY.ok,
    refractionReason: REFRACTION_RELIABILITY.reason,
    refractionFallback: 'rgba(tint,0.87)+uEmission / blur=0',
    filters: [...displacementCache.values()].map((v) => v.id),
    ready: true,
  };
  window.wkGlass = info;
  window.wkForceRefraction = (on = true) => {
    try {
      if (on) localStorage.setItem('wk.glassRefraction', 'force');
      else localStorage.removeItem('wk.glassRefraction');
    } catch {}
    location.reload();
  };
  return info;
}

/**
 * 性能/材质开关的统一读取口（store.js 的 getAppPrefs().effects 为唯一数据源）。
 * 低性能模式下每个能力独立降级：玻璃折射、弹层模糊、过渡/弹簧、动态图标、3D 书架。
 * 返回的是“当前实际是否启用”，而非原始开关，避免各处重复推导。
 */
export function getPerformancePrefs() {
  const prefs = getAppPrefs();
  const eff = prefs.effects || {};
  const lp = eff.lowPerf || {};
  const low = !!lp.enabled;
  const reduce = !!eff.reduceMotion || (low && !lp.keepMotion);
  const blurPx = Math.max(0, Math.min(24, Number(eff.glassBlur ?? 8)));
  const opacity = Math.max(0, Math.min(1, Number(eff.glassOpacity ?? 0.87)));
  return {
    lowPerf: low,
    reduceMotion: reduce,
    glass: !(low && !lp.keepGlass),
    blur: blurPx > 0.1 && !(low && !lp.keepBlur),
    edgeBlur: !(low && !lp.keepEdgeBlur),
    iconMotion: !(!!eff.reduceMotion || (low && !lp.keepIconMotion)),
    shelf3d: !(low && !lp.keep3dShelf),
    keepGlass: !!lp.keepGlass,
    blurPx,
    glassOpacity: opacity,
  };
}

/** 实时同步玻璃外观（模糊度/不透明度）、字体与低性能设备降级类 */
export function applyVisualPrefs() {
  if (typeof document === 'undefined') return;
  const prefs = getAppPrefs();
  const perf = getPerformancePrefs();
  const root = document.documentElement;
  const eff = prefs.effects || {};
  const app = prefs.appearance || {};

  root.style.setProperty('--glass-blur', `${perf.blurPx}px`);
  root.style.setProperty('--glass-opacity', perf.glassOpacity.toFixed(2));

  if (app.appFont === 'serif') {
    root.style.setProperty('--wk-ui', 'var(--wk-serif)');
  } else if (app.appFont === 'sans') {
    root.style.setProperty('--wk-ui', "'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif");
  } else {
    root.style.setProperty('--wk-ui', "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif");
  }

  root.classList.toggle('wk-low-glass', !perf.glass);
  root.classList.toggle('wk-no-blur', !perf.blur);
  root.classList.toggle('wk-no-edge-blur', !perf.edgeBlur);
  root.classList.toggle('wk-reduce-motion', perf.reduceMotion);
  root.classList.toggle('wk-no-anim-icons', !perf.iconMotion);
  root.classList.toggle('wk-flat-shelf', !perf.shelf3d);

  // G5：Dark tint 随实时不透明度重算（Classic .87 → #3F3F3F；Monet 用 onSurface/containerLow）
  computeGlassTint();
  // 2.2：边缘模糊层按 appearance.blur 等比缩放；高对比度由 CSS 强制关模糊
  updateProgressiveBlur(perf);
  // G3/G4：低性能 / 关闭玻璃 / 玻璃模糊=0 时，移除所有动态折射层与 SVG 位移贴图，
  // 退回纯乳白 rgba(tint,.87)+uEmission（P0-04：blurPx<=0 不留任何 backdrop-filter url）。
  if (!perf.glass || !perf.blur) purgeRefractionFilters();
  refreshAllRefractions();

  if (window.wkDock?.updateVisibleTabs && prefs.usage) {
    const u = prefs.usage;
    let tabs = ['discover', 'shelf', 'local', 'me'];
    if (u.localReaderMode) {
      tabs = u.combinedShelf ? ['shelf', 'me'] : ['local', 'me'];
    } else if (u.combinedShelf) {
      tabs = ['discover', 'shelf', 'me'];
    }
    window.wkDock.updateVisibleTabs(tabs);
  }
  return perf;
}

export function syncSegmentedThumbs(root = document) {
  if (typeof document === 'undefined') return;
  root.querySelectorAll('.wk-seg').forEach((seg) => {
    let thumb = seg.querySelector('.wk-seg__thumb');
    if (!thumb) {
      thumb = document.createElement('i');
      thumb.className = 'wk-seg__thumb';
      thumb.setAttribute('aria-hidden', 'true');
      seg.prepend(thumb);
    }
    const active = seg.querySelector('.wk-seg__btn.is-active');
    if (!active) {
      thumb.style.opacity = '0';
      return;
    }
    const pad = seg.classList.contains('wk-seg--compact') ? 3 : 4;
    thumb.style.opacity = '1';
    thumb.style.width = `${active.offsetWidth}px`;
    thumb.style.transform = `translate3d(${active.offsetLeft - pad}px, 0, 0)`;
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initGlassOptics(), { once: true });
  } else {
    initGlassOptics();
  }
}

async function initInviteGate() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (location.pathname === '/admin' || location.pathname.startsWith('/admin/')) return;
  try {
    const res = await fetch('/api/invite/status', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.enabled || data?.unlocked) return;
    mountInviteGateModal();
  } catch {}
}

function mountInviteGateModal() {
  if (document.getElementById('wk-invite-gate')) return;
  const wrap = document.createElement('div');
  wrap.id = 'wk-invite-gate';
  wrap.style.cssText = [
    'position:fixed',
    'inset:0',
    'z-index:2147483000',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'padding:20px',
    'background:rgba(12,14,18,0.72)',
    'backdrop-filter:blur(18px)',
    '-webkit-backdrop-filter:blur(18px)',
  ].join(';');
  wrap.innerHTML = `
    <div style="width:100%;max-width:400px;background:rgba(28,30,38,0.94);color:#f3f5f9;border:1px solid rgba(255,255,255,0.12);border-radius:18px;padding:24px;box-shadow:0 24px 60px rgba(0,0,0,0.4);font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;">
      <div style="font-size:11px;letter-spacing:.12em;color:#8f98ab;font-weight:600;margin-bottom:4px;">WENKUWEB · ACCESS</div>
      <h2 style="margin:0 0 8px;font-size:19px;font-weight:700;">本站已开启邀请码访问</h2>
      <p style="margin:0 0 16px;font-size:13px;color:#9ea6b8;line-height:1.5;">请输入管理员提供的邀请码；如果你之前已绑定 6 位同步码，可直接切换下方标签登录放行。</p>
      <div style="display:flex;gap:8px;margin-bottom:14px;">
        <button type="button" id="wk-ig-tab-invite" style="flex:1;padding:8px;border-radius:10px;border:1px solid rgba(76,141,255,.55);background:rgba(76,141,255,.18);color:#fff;font-size:13px;font-weight:600;cursor:pointer;">邀请码进入</button>
        <button type="button" id="wk-ig-tab-sync" style="flex:1;padding:8px;border-radius:10px;border:1px solid rgba(255,255,255,.12);background:transparent;color:#9ea6b8;font-size:13px;font-weight:600;cursor:pointer;">6 位同步码直通</button>
      </div>
      <form id="wk-ig-form-invite" style="display:flex;flex-direction:column;gap:10px;">
        <input id="wk-ig-code" type="text" placeholder="输入邀请码（如 WK-XXXX-XXXX）" autocomplete="off" required
          style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#fff;font-size:14px;outline:none;" />
        <div id="wk-ig-err1" style="color:#ff6b6b;font-size:12.5px;display:none;"></div>
        <button type="submit" style="padding:10px;border-radius:10px;border:none;background:#4c8dff;color:#fff;font-size:14px;font-weight:600;cursor:pointer;">验证并进入书库</button>
      </form>
      <form id="wk-ig-form-sync" style="display:none;flex-direction:column;gap:10px;">
        <input id="wk-ig-nick" type="text" placeholder="你的昵称" autocomplete="username" required
          style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#fff;font-size:14px;outline:none;" />
        <input id="wk-ig-sync-code" type="text" inputmode="numeric" maxlength="6" placeholder="6 位数字同步码" autocomplete="off" required
          style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#fff;font-size:14px;outline:none;" />
        <div id="wk-ig-err2" style="color:#ff6b6b;font-size:12.5px;display:none;"></div>
        <button type="submit" style="padding:10px;border-radius:10px;border:none;background:#4c8dff;color:#fff;font-size:14px;font-weight:600;cursor:pointer;">登录同步码并进入</button>
      </form>
    </div>
  `;
  document.body.appendChild(wrap);

  const tabInv = wrap.querySelector('#wk-ig-tab-invite');
  const tabSync = wrap.querySelector('#wk-ig-tab-sync');
  const fInv = wrap.querySelector('#wk-ig-form-invite');
  const fSync = wrap.querySelector('#wk-ig-form-sync');

  tabInv.addEventListener('click', () => {
    fInv.style.display = 'flex';
    fSync.style.display = 'none';
    tabInv.style.background = 'rgba(76,141,255,.18)';
    tabInv.style.borderColor = 'rgba(76,141,255,.55)';
    tabInv.style.color = '#fff';
    tabSync.style.background = 'transparent';
    tabSync.style.borderColor = 'rgba(255,255,255,.12)';
    tabSync.style.color = '#9ea6b8';
  });
  tabSync.addEventListener('click', () => {
    fInv.style.display = 'none';
    fSync.style.display = 'flex';
    tabSync.style.background = 'rgba(76,141,255,.18)';
    tabSync.style.borderColor = 'rgba(76,141,255,.55)';
    tabSync.style.color = '#fff';
    tabInv.style.background = 'transparent';
    tabInv.style.borderColor = 'rgba(255,255,255,.12)';
    tabInv.style.color = '#9ea6b8';
  });

  fInv.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = wrap.querySelector('#wk-ig-err1');
    err.style.display = 'none';
    const code = wrap.querySelector('#wk-ig-code').value.trim();
    try {
      const res = await fetch('/api/invite/verify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        err.textContent = data?.error || '邀请码不正确';
        err.style.display = 'block';
        return;
      }
      location.reload();
    } catch {
      err.textContent = '网络请求失败，请重试';
      err.style.display = 'block';
    }
  });

  fSync.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = wrap.querySelector('#wk-ig-err2');
    err.style.display = 'none';
    const nickname = wrap.querySelector('#wk-ig-nick').value.trim();
    const code = wrap.querySelector('#wk-ig-sync-code').value.trim();
    try {
      const res = await fetch('/api/profile/claim', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        err.textContent = data?.error || '昵称或同步码不匹配';
        err.style.display = 'block';
        return;
      }
      location.reload();
    } catch {
      err.textContent = '网络请求失败，请重试';
      err.style.display = 'block';
    }
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initInviteGate(), { once: true });
  } else {
    initInviteGate();
  }
}
