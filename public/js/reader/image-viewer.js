// Full-screen illustration viewer (zoom/pan/save) and auto-illustration placeholder removal.
import { haptics } from '../haptics.js';
import { downloadBlob } from '../share-card.js';
import { recordTurn } from '../store.js';

export function createImageViewerModule(ctx) {
  const {
    bookId,
    b1,
    toast,
    B1_KEY_ILLUSTRATION_REMOVED,
    viewer,
    readJsonSafe,
    writeJsonSafe,
    getEngine,
    getSettings,
    getAnimator,
    getBookMeta,
    motionDegraded,
    turnPage,
    cancelPendingChromeToggle,
    clearLongPressTimer,
    setMarksOverlayHidden,
    restoreMarksOverlaySoon,
  } = ctx;
  const $ = (s) => document.querySelector(s);
  const esc = (s = '') =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  /* ==========================================================================
   B-1 功能 1：插图全屏查看器（滚轮/双指缩放 · 拖拽平移 · 双击复位 · 保存原图）
   插图点按由本段接管（capture 阶段截获，避免触发翻页/选句），正文点按分区保持不变。
   ========================================================================== */

  const IMG_VIEW_MIN = 1;
  const IMG_VIEW_MAX = 6;
  const imageViewer = {
    overlay: null,
    stage: null,
    img: null,
    meta: null,
    saveBtn: null,
    open: false,
    scale: 1,
    tx: 0,
    ty: 0,
    previousFocus: null,
    pointer: null,
    pinch: null,
    anim: null,
  };

  function ensureImageViewerDom() {
    if (imageViewer.overlay) return imageViewer;
    const overlay = document.createElement('div');
    overlay.className = 'r-img-viewer';
    overlay.id = 'imgViewer';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '插图查看');
    overlay.innerHTML = `
    <div class="r-img-viewer__bar">
      <span class="archive-code" id="imgViewerMeta">IMAGE / VIEW</span>
      <div class="r-img-viewer__actions">
        <button type="button" class="r-img-viewer__btn" id="imgViewerReset">复位</button>
        <button type="button" class="r-img-viewer__btn is-primary" id="imgViewerSave">保存原图</button>
        <button type="button" class="r-img-viewer__btn" id="imgViewerClose" aria-label="关闭插图查看">关闭</button>
      </div>
    </div>
    <div class="r-img-viewer__stage" id="imgViewerStage">
      <img id="imgViewerImg" alt="" draggable="false">
    </div>
    <p class="r-img-viewer__hint">滚轮 / 双指缩放 · 拖拽平移 · 双击复位 · Esc 关闭</p>`;
    document.body.appendChild(overlay);
    imageViewer.overlay = overlay;
    imageViewer.stage = overlay.querySelector('#imgViewerStage');
    imageViewer.img = overlay.querySelector('#imgViewerImg');
    imageViewer.meta = overlay.querySelector('#imgViewerMeta');
    imageViewer.saveBtn = overlay.querySelector('#imgViewerSave');

    overlay.querySelector('#imgViewerClose').addEventListener('click', () => closeImageViewer());
    overlay.querySelector('#imgViewerReset').addEventListener('click', () => {
      resetImageViewer(true);
    });
    imageViewer.saveBtn.addEventListener('click', () => saveViewerImage());

    const stage = imageViewer.stage;
    stage.addEventListener(
      'wheel',
      (e) => {
        if (!imageViewer.open) return;
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016));
        zoomImageViewer(imageViewer.scale * factor, { x: e.clientX, y: e.clientY });
      },
      { passive: false }
    );

    stage.addEventListener('pointerdown', (e) => {
      if (!imageViewer.open) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest('.r-img-viewer__bar')) return;
      e.preventDefault();
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {}
      imageViewer.pointer = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        lastAt: performance.now(),
      };
    });
    stage.addEventListener('pointermove', (e) => {
      const state = imageViewer.pointer;
      if (!state || state.id !== e.pointerId) return;
      e.preventDefault();
      const dx = e.clientX - state.lastX;
      const dy = e.clientY - state.lastY;
      state.lastX = e.clientX;
      state.lastY = e.clientY;
      if (Math.hypot(e.clientX - state.x, e.clientY - state.y) > 3) state.moved = true;
      if (imageViewer.scale <= 1) return;
      imageViewer.tx += dx;
      imageViewer.ty += dy;
      clampImageViewerPan();
      applyImageViewerTransform();
      window.__wkB1.viewer = viewerState();
    });
    const endPointer = (e) => {
      const state = imageViewer.pointer;
      if (!state || state.id !== e.pointerId) return;
      imageViewer.pointer = null;
      try {
        stage.releasePointerCapture(e.pointerId);
      } catch {}
    };
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    stage.addEventListener('dblclick', (e) => {
      e.preventDefault();
      resetImageViewer(true);
    });

    // 双指捏合缩放
    stage.addEventListener(
      'touchstart',
      (e) => {
        if (!imageViewer.open || e.touches.length !== 2) return;
        const [a, b] = e.touches;
        imageViewer.pinch = {
          dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
          scale: imageViewer.scale,
          x: (a.clientX + b.clientX) / 2,
          y: (a.clientY + b.clientY) / 2,
        };
        imageViewer.pointer = null;
      },
      { passive: true }
    );
    stage.addEventListener(
      'touchmove',
      (e) => {
        if (!imageViewer.open || e.touches.length !== 2 || !imageViewer.pinch) return;
        e.preventDefault();
        const [a, b] = e.touches;
        const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
        const ratio = dist / Math.max(1, imageViewer.pinch.dist);
        zoomImageViewer(imageViewer.pinch.scale * ratio, { x: imageViewer.pinch.x, y: imageViewer.pinch.y });
      },
      { passive: false }
    );
    stage.addEventListener('touchend', () => {
      imageViewer.pinch = null;
    });

    return imageViewer;
  }

  function applyImageViewerTransform() {
    if (!imageViewer.img) return;
    imageViewer.img.style.transform = `translate(-50%, -50%) translate3d(${imageViewer.tx.toFixed(
      2
    )}px, ${imageViewer.ty.toFixed(2)}px, 0) scale(${imageViewer.scale.toFixed(4)})`;
  }

  function clampImageViewerPan() {
    const stage = imageViewer.stage;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const limitX = rect.width * Math.max(0, imageViewer.scale - 1) * 0.5 + rect.width * 0.5;
    const limitY = rect.height * Math.max(0, imageViewer.scale - 1) * 0.5 + rect.height * 0.5;
    imageViewer.tx = Math.max(-limitX, Math.min(limitX, imageViewer.tx));
    imageViewer.ty = Math.max(-limitY, Math.min(limitY, imageViewer.ty));
  }

  function zoomImageViewer(nextScale, anchor) {
    const stage = imageViewer.stage;
    if (!stage) return;
    const target = Math.max(IMG_VIEW_MIN, Math.min(IMG_VIEW_MAX, Number(nextScale) || 1));
    const rect = stage.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const ax = anchor?.x ?? cx;
    const ay = anchor?.y ?? cy;
    const prev = imageViewer.scale;
    if (Math.abs(target - prev) < 0.0001) return;
    const ratio = target / prev;
    imageViewer.tx = ax - cx - ratio * (ax - cx - imageViewer.tx);
    imageViewer.ty = ay - cy - ratio * (ay - cy - imageViewer.ty);
    imageViewer.scale = target;
    if (target <= 1.0001) {
      imageViewer.scale = 1;
      imageViewer.tx = 0;
      imageViewer.ty = 0;
    }
    clampImageViewerPan();
    applyImageViewerTransform();
    window.__wkB1.viewer = viewerState();
  }

  function resetImageViewer(animate = false) {
    const overlay = imageViewer.overlay;
    if (!overlay) return;
    if (animate && !motionDegraded()) {
      overlay.classList.add('is-resetting');
      setTimeout(() => overlay.classList.remove('is-resetting'), 220);
    }
    imageViewer.scale = 1;
    imageViewer.tx = 0;
    imageViewer.ty = 0;
    applyImageViewerTransform();
    window.__wkB1.viewer = viewerState();
  }

  function viewerState() {
    return {
      open: imageViewer.open,
      src: imageViewer.img ? String(imageViewer.img.src || '').slice(0, 120) : '',
      alt: imageViewer.img?.alt || '',
      naturalSize: imageViewer.img
        ? { width: imageViewer.img.naturalWidth, height: imageViewer.img.naturalHeight }
        : null,
      scale: imageViewer.scale,
      tx: imageViewer.tx,
      ty: imageViewer.ty,
    };
  }

  function openImageViewer(imgEl) {
    if (!imgEl) return false;
    // 防止未加载完成或不可见的占位插图在竖排/空白处被误触点开灯箱
    if (!imgEl.complete || !imgEl.naturalWidth || !imgEl.naturalHeight) return false;
    try {
      const r = imgEl.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.right <= 0 || r.left >= window.innerWidth) return false;
    } catch {}
    ensureImageViewerDom();
    const src = imgEl.currentSrc || imgEl.src;
    if (!src) return false;
    imageViewer.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    imageViewer.img.src = src;
    imageViewer.img.alt = imgEl.alt || '插图';
    imageViewer.meta.textContent = `IMAGE / ${String(imgEl.alt || '插图').slice(0, 24)}${
      imgEl.naturalWidth ? ` · ${imgEl.naturalWidth}×${imgEl.naturalHeight}` : ''
    }`;
    resetImageViewer(false);
    imageViewer.overlay.hidden = false;
    imageViewer.open = true;
    document.body.classList.add('img-viewer-open');
    try {
      imageViewer.overlay.querySelector('#imgViewerClose')?.focus({ preventScroll: true });
    } catch {}
    haptics.play('selection');
    window.__wkB1.viewer = viewerState();
    window.__wkB1.lastOpenedImage = { src: src.slice(0, 160), alt: imgEl.alt || '' };
    return true;
  }

  function closeImageViewer() {
    if (!imageViewer.open) return;
    imageViewer.open = false;
    imageViewer.pointer = null;
    imageViewer.pinch = null;
    imageViewer.overlay.hidden = true;
    imageViewer.img.removeAttribute('src');
    document.body.classList.remove('img-viewer-open');
    const focus = imageViewer.previousFocus;
    imageViewer.previousFocus = null;
    try {
      if (focus && focus.isConnected && typeof focus.focus === 'function') focus.focus({ preventScroll: true });
    } catch {}
    window.__wkB1.viewer = viewerState();
  }

  async function saveViewerImage() {
    const img = imageViewer.img;
    const src = img?.currentSrc || img?.src;
    if (!src) return;
    imageViewer.saveBtn.disabled = true;
    try {
      const res = await fetch(src, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (!blob.size) throw new Error('图片内容为空');
      const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const safeTitle = String(getBookMeta()?.title || 'WENKU')
        .replace(/[\\/:*?"<>|\s]+/g, '_')
        .slice(0, 32);
      const filename = `插图-${safeTitle}-${Date.now()}.${ext}`;
      downloadBlob(blob, filename);
      b1.lastSave = { src: src.slice(0, 120), bytes: blob.size, type: blob.type, filename };
      toast(`已保存原图 · ${blob.size >= 1024 ? `${(blob.size / 1024).toFixed(0)} KB` : `${blob.size} B`}`);
    } catch (err) {
      b1.lastSave = { src: src.slice(0, 120), error: String(err?.message || err) };
      toast(`保存原图失败：${err?.message || err}`);
    } finally {
      imageViewer.saveBtn.disabled = false;
    }
  }

  b1.openImageViewer = openImageViewer;
  b1.closeImageViewer = closeImageViewer;
  b1.isViewerOpen = () => imageViewer.open;

  /* ---------------- 插图手势：点按查看 / 拖动翻页 / 长按移除自动插图占位 ---------------- */

  const IMG_LONG_PRESS_MS = 520;
  let imgGesture = null;

  function closestImage(target) {
    const img = target?.closest?.('img');
    if (!img) return null;
    return viewer.contains(img) ? img : null;
  }

  function illustrationContainer(img) {
    if (!img) return null;
    return img.closest('figure, [data-auto-illustration], [data-auto], .r-img-block') || img.parentElement;
  }

  /**
   * 自动插图判定：
   * 1) 引擎/插图块带 data-auto-* 标记时直接采用（当前 reader-getEngine().js 不产出该标记）；
   * 2) 没有标记时按独立插图块 figure.r-img-block 识别（正文段落内联图不参与移除）。
   */
  function autoIllustrationInfo(img) {
    if (!img) return { auto: false, explicit: false, figure: null };
    const explicit = img.closest('[data-auto-illustration],[data-auto-src],[data-auto-pidx],[data-auto]');
    const figure = illustrationContainer(img);
    if (explicit) return { auto: true, explicit: true, figure: explicit };
    const fig = img.closest('figure.r-img-block');
    if (!fig) return { auto: false, explicit: false, figure };
    const isStandalone = !fig.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6');
    return { auto: isStandalone, explicit: false, figure: fig };
  }

  function chapterFigureKeys() {
    const figures = [...(getEngine()?.flow?.querySelectorAll('.r-img-block') || [])];
    const map = new Map();
    figures.forEach((fig, index) => map.set(fig, `${getEngine()?.chapterIndex ?? 0}:${index}`));
    return map;
  }

  viewer.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (imageViewer.open) return;
      const img = closestImage(e.target);
      if (!img) return;
      // 图片手势完全由本段接管：阻止读页的拖拽翻页/长按选句，但点按语义保留
      e.stopPropagation();
      clearLongPressTimer();
      clearTimeout(imgGesture?.timer);
      imgGesture = {
        img,
        x: e.clientX,
        y: e.clientY,
        lastX: e.clientX,
        lastT: performance.now(),
        vel: 0,
        moved: false,
        longFired: false,
        dragStarted: false,
        timer: 0,
      };
      imgGesture.timer = setTimeout(() => {
        if (!imgGesture || imgGesture.moved) return;
        const info = autoIllustrationInfo(img);
        imgGesture.longFired = true;
        if (info.auto && info.figure) {
          haptics.play('longPress');
          openIllustrationRemoveConfirm(info);
        }
      }, IMG_LONG_PRESS_MS);
    },
    true
  );

  viewer.addEventListener('pointermove', (e) => {
    if (!imgGesture) return;
    const dx = e.clientX - imgGesture.x;
    const dy = e.clientY - imgGesture.y;
    if (!imgGesture.moved && Math.hypot(dx, dy) > 8) {
      imgGesture.moved = true;
      clearTimeout(imgGesture.timer);
    }
    if (!imgGesture.moved || getSettings().flow !== 'paginated') return;
    if (Math.abs(dx) <= Math.abs(dy) * 1.15) return;
    if (!imgGesture.dragStarted) {
      imgGesture.dragStarted = true;
      getAnimator()?.startLiveDrag();
      setMarksOverlayHidden(true);
    }
    const now = performance.now();
    const dt = now - imgGesture.lastT;
    if (dt > 0) {
      const instV = ((e.clientX - imgGesture.lastX) / dt) * 1000;
      imgGesture.vel = imgGesture.vel * instV < 0 ? instV : imgGesture.vel * 0.35 + instV * 0.65;
    }
    imgGesture.lastX = e.clientX;
    imgGesture.lastT = now;
    const isVert = getSettings().writingMode === 'vertical';
    const dir = isVert ? (dx > 0 ? 1 : -1) : dx < 0 ? 1 : -1;
    const atStart = getEngine() && getEngine().chapterIndex === 0 && getEngine().pageIndex === 0;
    const atEnd =
      getEngine() &&
      getEngine().chapterIndex >= getEngine().chapters.length - 1 &&
      getEngine().pageIndex >= getEngine().totalPages - 1;
    const canTurn = (dir < 0 && !atStart) || (dir > 0 && !atEnd);
    // P0-07：长按图片拖拽路径同样要传 touchY/touchX，paper 卷页目标点才跟随手指。
    const viewerRect = viewer.getBoundingClientRect();
    getAnimator()?.updateLiveDrag(dx, viewer.clientWidth || window.innerWidth, {
      dir,
      canTurn,
      engine: getEngine(),
      touchY: (e.clientY - viewerRect.top) / Math.max(1, viewerRect.height),
      touchX: (e.clientX - viewerRect.left) / Math.max(1, viewerRect.width),
      velocity: imgGesture.vel,
      onBoundary: () => haptics.play('boundary'),
    });
  });

  viewer.addEventListener('pointerup', (e) => {
    if (!imgGesture) return;
    const gesture = imgGesture;
    imgGesture = null;
    clearTimeout(gesture.timer);
    if (gesture.longFired) {
      getAnimator()?.clearLiveDrag();
      return;
    }
    const vw = viewer.clientWidth || window.innerWidth;
    const dx = e.clientX - gesture.x;
    if (gesture.dragStarted && getSettings().flow === 'paginated') {
      const isVert = getSettings().writingMode === 'vertical';
      const dir = isVert ? (dx > 0 ? 1 : -1) : dx < 0 ? 1 : -1;
      const atStart = getEngine() && getEngine().chapterIndex === 0 && getEngine().pageIndex === 0;
      const atEnd =
        getEngine() &&
        getEngine().chapterIndex >= getEngine().chapters.length - 1 &&
        getEngine().pageIndex >= getEngine().totalPages - 1;
      const canTurn = (dir < 0 && !atStart) || (dir > 0 && !atEnd);
      const commit = canTurn && getAnimator().shouldCommitDrag(dx, gesture.vel, vw);
      getAnimator().finishLiveDrag(
        commit,
        dir,
        dx,
        vw,
        async () => {
          recordTurn(1);
          await getEngine().stepPage(dir);
          haptics.play('pageTurn');
        },
        (startProg) => turnPage(dir, startProg),
        gesture.vel
      );
      restoreMarksOverlaySoon();
      return;
    }
    if (gesture.moved) {
      getAnimator()?.clearLiveDrag();
      return;
    }
    if (getSettings().tapPaging) {
      const rx = (gesture.lastX || gesture.x || 0) / Math.max(1, window.innerWidth);
      if (rx < 0.18 || rx > 0.82) {
        const isVert = getSettings().writingMode === 'vertical';
        const dir = rx < 0.18 ? (isVert ? 1 : -1) : isVert ? -1 : 1;
        const vr = viewer.getBoundingClientRect();
        turnPage(dir, 0, { touchY: ((gesture.lastY || gesture.y || 0) - vr.top) / Math.max(1, vr.height) });
        return;
      }
    }
    openImageViewer(gesture.img);
  });

  viewer.addEventListener('pointercancel', () => {
    if (imgGesture) {
      clearTimeout(imgGesture.timer);
      imgGesture = null;
    }
    getAnimator()?.clearLiveDrag();
    // P0-06：拖拽被系统取消时恢复被隐藏的批注覆盖层。
    restoreMarksOverlaySoon(80);
  });

  /* ---------------- 自动插图占位移除（长按确认 → 重新排版并保留阅读位置） ---------------- */

  let illustrationConfirm = null;

  function isIllustrationConfirmOpen() {
    return !!(illustrationConfirm && illustrationConfirm.overlay && illustrationConfirm.overlay.isConnected);
  }

  function openIllustrationRemoveConfirm(info) {
    if (!info?.figure || isIllustrationConfirmOpen()) return;
    const overlay = document.createElement('div');
    overlay.className = 'r-ill-confirm';
    overlay.id = 'illConfirm';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '移除自动插图占位');
    overlay.innerHTML = `
    <div class="r-ill-confirm__panel">
      <p class="archive-code" style="margin:0;">ILLUSTRATION / PLACEHOLDER</p>
      <h2>移除这张占位？</h2>
      <p>这是阅读器自动插入的插图占位。移除后会按剩余内容重新排版，并保持当前阅读位置。</p>
      <div class="r-ill-confirm__actions">
        <button type="button" class="r-chip-btn" data-ill="cancel">取消</button>
        <button type="button" class="r-chip-btn is-danger" data-ill="confirm">移除这张占位</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    illustrationConfirm = { overlay, info };
    const close = () => {
      overlay.remove();
      illustrationConfirm = null;
    };
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay || e.target.closest?.('[data-ill="cancel"]')) {
        close();
        return;
      }
      if (e.target.closest?.('[data-ill="confirm"]')) {
        close();
        removeAutoIllustration(info);
      }
    });
    try {
      overlay.querySelector('[data-ill="confirm"]')?.focus({ preventScroll: true });
    } catch {}
  }

  function closeIllustrationConfirm() {
    if (!illustrationConfirm) return;
    illustrationConfirm.overlay.remove();
    illustrationConfirm = null;
  }

  function removeAutoIllustration(info) {
    if (!getEngine()?.flow || !info?.figure?.isConnected) return;
    const keys = chapterFigureKeys();
    const key = keys.get(info.figure);
    const chapterIndex = getEngine().chapterIndex;
    const before = {
      anchor: getEngine().captureAnchor(),
      pages: getEngine().totalPages,
      page: getEngine().pageIndex,
      chapterLabel: getEngine().chapters?.[chapterIndex]?.label || '',
    };
    if (key) {
      const store = readJsonSafe(B1_KEY_ILLUSTRATION_REMOVED, {});
      const list = Array.isArray(store[bookId]) ? store[bookId] : [];
      if (!list.includes(key)) list.push(key);
      store[bookId] = list;
      writeJsonSafe(B1_KEY_ILLUSTRATION_REMOVED, store);
    }
    info.figure.remove();
    getEngine().applyTypographyStyles();
    if (before.anchor) getEngine().restoreAnchor(before.anchor);
    const after = {
      anchor: getEngine().captureAnchor(),
      pages: getEngine().totalPages,
      page: getEngine().pageIndex,
    };
    b1.lastRemoval = { key, chapterIndex, explicit: !!info.explicit, before, after, at: Date.now() };
    b1.removedKeys = readJsonSafe(B1_KEY_ILLUSTRATION_REMOVED, {})[bookId] || [];
    haptics.play('success');
    toast('已移除这张占位，并保持阅读位置');
    window.__wk.illustrationRemoved = b1.lastRemoval;
  }

  function applyRemovedIllustrations() {
    if (!getEngine()?.flow) return 0;
    const store = readJsonSafe(B1_KEY_ILLUSTRATION_REMOVED, {});
    const list = Array.isArray(store[bookId]) ? store[bookId] : [];
    b1.removedKeys = list;
    if (!list.length) return 0;
    const prefix = `${getEngine().chapterIndex}:`;
    const wanted = new Set(list.filter((key) => String(key).startsWith(prefix)));
    if (!wanted.size) return 0;
    const figures = [...getEngine().flow.querySelectorAll('.r-img-block')];
    let removed = 0;
    const anchor = getEngine().captureAnchor();
    figures.forEach((figure, index) => {
      if (wanted.has(`${getEngine().chapterIndex}:${index}`) && figure.isConnected) {
        figure.remove();
        removed += 1;
      }
    });
    if (removed) {
      getEngine().applyTypographyStyles();
      if (anchor) getEngine().restoreAnchor(anchor);
      b1.lastAppliedRemoval = { chapterIndex: getEngine().chapterIndex, removed, at: Date.now() };
    }
    return removed;
  }

  b1.applyRemovedIllustrations = applyRemovedIllustrations;
  b1.removedStore = () => readJsonSafe(B1_KEY_ILLUSTRATION_REMOVED, {});
  b1.openIllustrationConfirm = openIllustrationRemoveConfirm;
  b1.isIllustrationConfirmOpen = isIllustrationConfirmOpen;
  b1.closeIllustrationConfirm = closeIllustrationConfirm;
  b1.autoIllustrationInfo = (imgLike) => autoIllustrationInfo(imgLike);

  return {
    openImageViewer,
    closeImageViewer,
    isImageViewerOpen: () => Boolean(imageViewer.open),
    closestImage,
    illustrationContainer,
    autoIllustrationInfo,
    isIllustrationConfirmOpen,
    openIllustrationRemoveConfirm,
    closeIllustrationConfirm,
    applyRemovedIllustrations,
    viewerState,
    imageViewer,
  };
}
