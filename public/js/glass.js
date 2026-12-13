/**
 * 底部 Dock 物理手势控制器 + 开关/分段滑块拖拽 + 渐进纸色底栏 + 性能偏好与邀请码门禁
 * （原液态玻璃 SVG 折射引擎与 backdrop-filter 模糊层已彻底移除）
 */

import { haptics } from './haptics.js';
import { getAppPrefs } from './store.js';
import { NovelMotion, Spring1D, easeOutCubic, prefersReducedMotion } from './motion.js';
import { hydrateArchiveIcons, playArchiveIcon } from './archive-icons.js';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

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

/* ---------------- 大面积渐进模糊边带（已在 v0.8.8 停用，保留无副作用空导出以兼容调用点） ---------------- */

export function updateProgressiveBlur() {}
export function mountDetailDockBlur() {
  return null;
}
export function mountProgressiveBlur() {}

/* ---------------- 光学滤镜 + 果冻按压 + 分段滑块 ---------------- */

export function initGlassOptics() {
  if (typeof document === 'undefined') return null;
  hydrateArchiveIcons(document);
  initGlassDock(document.getElementById('dock'));
  initSwitchDrag();
  initSegmentDrag();
  initRangeSliders();

  const JELLY_SEL =
    '.r-dock6, .wk-switch, .wk-panel, .wk-glass-pill, .wk-glass-text-btn, .detail-glass-pill, .novel-row, .grid-tile, .feature-entry, .palette-card, .aa-card, .detail-resume, .r-chip-btn, .icon-btn, .r-btn, .primary-btn, .tool-pill';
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

  const info = { ready: true, blurDisabled: true };
  window.wkGlass = info;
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
  return {
    lowPerf: low,
    reduceMotion: reduce,
    glass: false,
    blur: false,
    edgeBlur: false,
    iconMotion: !(!!eff.reduceMotion || (low && !lp.keepIconMotion)),
    shelf3d: !(low && !lp.keep3dShelf),
    keepGlass: false,
    blurPx: 0,
    glassOpacity: 0.97,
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

  root.style.setProperty('--glass-blur', '0px');
  root.style.setProperty('--glass-opacity', '0.97');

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
