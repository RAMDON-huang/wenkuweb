// 3D ArchiveShelfGeometry, spine title rendering, cover art loading, floor SVG, and stage layout.
import { renderNoCoverCard } from '../pages.js';
import { archiveLoadingLift, inkProgressFor } from '../loading-motion.js';
import { esc, pad2, pad3, wkCode, clamp, mod, shelfCoverUrl } from './shared.js';

/* ---------------- 几何：ArchiveShelfGeometry 1:1 ---------------- */

/** 原版常量（archive_shelf_geometry.dart:7-18） */
export const SHELF_GEOMETRY = Object.freeze({
  MAX_VIEWPORT_WIDTH: 520, // maxViewportWidth（修复此前放宽到 760 导致的槽位暴增）
  DEPTH_X: 0.66, // depthX
  DEPTH_Y: -0.3, // depthY
  ROW_STEP: 2.5, // rowStep
  SPINE_MIN: 14,
  SPINE_MAX: 18,
  SPINE_RATIO: 0.043,
  PITCH_GAP: 11, // pitch = spine + 11
  COVER_RATIO: 0.32,
  COVER_MIN: 100,
  COVER_MAX: 128,
  BASE_BOTTOM: 12, // baseY = -cover*depthY + height*.60 + 12（修复 +8）
  ROW_BOTTOM: 60, // rowHeight = baseY + height + 60（修复 +28）
});

/**
 * 1:1 复刻 ArchiveShelfGeometry。
 * - w = min(width, 520)：>520 的容器改为「左 520 书架 + 右侧信息栏」（见 applyWideLayout）；
 * - baseY / rowH 恢复 +12 / +60；
 * - 其余（spine/cover/bodyH/pitch/footprint/pullDistance/edgeSlots/start）沿用原版公式。
 */
export function geometry(width) {
  const G = SHELF_GEOMETRY;
  const w = Math.min(Math.max(0, Number(width) || 0), G.MAX_VIEWPORT_WIDTH);
  const offsetX = Math.max(0, (width - w) / 2);
  const spine = clamp(w * G.SPINE_RATIO, G.SPINE_MIN, G.SPINE_MAX);
  const cover = clamp(w * G.COVER_RATIO, G.COVER_MIN, G.COVER_MAX);
  const bodyH = ((cover - 20) * 166) / 118 + 54;
  const depth = cover * -G.DEPTH_Y;
  const capH = depth + spine * 0.1;
  const pitch = spine + G.PITCH_GAP;
  const baseY = depth + bodyH * 0.6 + G.BASE_BOTTOM;
  const rowH = baseY + bodyH + G.ROW_BOTTOM;
  const footprint = spine + cover * G.DEPTH_X;
  const pullDist = cover * 0.84;
  const start = offsetX + w / 2 - footprint / 2 + pullDist * 0.66;
  const edgeSlots = Math.ceil((w / 2 + footprint + pullDist * 0.66) / pitch) + 2;
  return {
    w,
    offsetX,
    spine,
    cover,
    bodyH,
    depth,
    capH,
    pitch,
    baseY,
    rowH,
    footprint,
    pullDist,
    start,
    edgeSlots,
    // 斜投影矩阵（.bk-face 与 .bk-spine 的 CSS 必须与此一致；飞行/遮挡共用）
    faceMatrix: [G.DEPTH_X, G.DEPTH_Y, 0, 1],
    spineMatrix: [1, 0.1, 0, 1],
  };
}

/* ---------------- 书脊竖排：archive_spine_title.dart:5-59 1:1 ---------------- */

const SPINE_LATIN = /^[\x20-\x7e]+$/;

/** 连续 ASCII 合并为单词 run（超过 24 字符截断加 …），中文逐字拆成单字 run。 */
export function archiveSpineRuns(title) {
  const runs = [];
  let latin = '';
  const flush = () => {
    if (latin.trim()) runs.push(latin.trim());
    latin = '';
  };
  for (const glyph of Array.from(String(title || ''))) {
    if (SPINE_LATIN.test(glyph)) latin += glyph;
    else {
      flush();
      runs.push(glyph);
    }
  }
  flush();
  return runs;
}

/** 最多保留 7 个 run，超出尾部加 …；ASCII run 顺时针横转，中文直立。 */
export function spineTitleMarkup(title) {
  const runs = archiveSpineRuns(title);
  if (!runs.length) return '';
  const parts = [];
  for (const run of runs.slice(0, 7)) {
    const latin = SPINE_LATIN.test(run);
    const text = latin && run.length > 24 ? `${run.slice(0, 23)}…` : run;
    parts.push(`<span class="bk-run ${latin ? 'bk-run--latin' : 'bk-run--cjk'}">${esc(text)}</span>`);
  }
  if (runs.length > 7) parts.push('<span class="bk-run bk-run--cjk">…</span>');
  return `<span class="bk-title-fit">${parts.join('')}</span>`;
}

/**
 * 无封面卡：统一调用 pages.js 的 renderNoCoverCard（P0-Visual 的 `.wk-accent-card--shelf`），
 * 主题 accent 底 + 3 行横排书名 + 1 行作者；尺寸由 `.bk` 上的 `--cover-w` 驱动（app_ui.dart:1624-1728）。
 */
export function fallbackCoverMarkup(book) {
  return renderNoCoverCard(book, 'shelf');
}

export function createBookDom(book, bookIndex, slotIndex, g) {
  const el = document.createElement('div');
  el.className = 'bk';
  el.dataset.id = book.id;
  el.dataset.bookId = String(book.id);
  el.dataset.index = bookIndex;
  el.dataset.slot = slotIndex;
  if (book.__skeleton) {
    // 等待中的书堆：与真书完全同构（骨架波按同一套几何漂移），只是不可点、无文案。
    el.dataset.skeleton = '1';
    el.setAttribute('aria-hidden', 'true');
    el.tabIndex = -1;
  } else {
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', book.title);
  }

  // 等待中的书堆不画无封面卡（避免骨架期闪出 accent 卡片）：沿用旧深色兜底层，
  // 由 loading-motion.js 的 `.bk[data-skeleton] .bk-art-fallback{opacity:0}` 隐藏。
  const faceArt = book.__skeleton
    ? '<div class="bk-art-fallback" aria-hidden="true"></div>'
    : book.hasCover
      ? `${fallbackCoverMarkup(book)}<div class="bk-art is-empty" data-cover-url="${shelfCoverUrl(book)}"></div>`
      : fallbackCoverMarkup(book);
  // 套卡卷数徽标：第 1 卷封面上叠「共 N 卷 / 已收藏 k/N」；分卷书没有徽标。
  const volBadgeHtml = book.volBadge ? `<span class="bk-vol-badge">${esc(book.volBadge)}</span>` : '';
  const codeText = book.isSeries ? `SERIES · ${book.volumeCount}V` : wkCode(book.id);

  // 3.1.2：删除 .bk-copy 悬浮水平层与书脊反剪切。NO / 封面 / WK 全部回到
  // .bk-face 内部，随卡片一起斜投影；书脊竖排文字也留在 .bk-spine 里随斜切。
  el.innerHTML = `
    <div class="bk-spine">
      <span class="bk-no">${pad2(bookIndex + 1)}</span>
      <span class="bk-title">${spineTitleMarkup(book.title)}</span>
      <i class="bk-dot"></i>
      <i class="bk-ink-mask bk-ink-mask--spine" aria-hidden="true"></i>
    </div>
    <svg class="bk-cap" aria-hidden="true"><polygon /></svg>
    <div class="bk-face">
      <div class="bk-face-panel">
        <span class="bk-face-slot bk-face-slot--no"><span class="bk-face-no">NO.${pad3(bookIndex + 1)}</span></span>
        <div class="bk-art-box">${faceArt}${volBadgeHtml}</div>
        <span class="bk-face-slot bk-face-slot--wk"><span class="bk-face-wk">${codeText}</span></span>
      </div>
      <i class="bk-ink-mask bk-ink-mask--face" aria-hidden="true"></i>
    </div>`;
  syncBookGeom(el, g);
  return el;
}

/** 把几何常量写进单个书盒（populate 与 resize 共用；不逐帧调用）。 */
export function syncBookGeom(el, g) {
  if (!el || !g) return;
  el.style.setProperty('--spine-w', `${g.spine}px`);
  el.style.setProperty('--body-h', `${g.bodyH}px`);
  el.style.setProperty('--cover-w', `${g.cover}px`);
  el.style.setProperty('--cover-depth', `${g.depth}px`);
  el.dataset.proj = g.faceMatrix.join(',');
  el.dataset.spineProj = g.spineMatrix.join(',');
  // 飞行/遮挡需要的封面艺术区局部矩形（.bk-face padding 10/9 + 槽 9 + art margin 7）
  const artW = g.cover - 20;
  const artH = ((g.cover - 20) * 166) / 118;
  el.dataset.artSize = `${artW.toFixed(3)},${artH.toFixed(3)}`;
  el.dataset.artLocalX = '10';
  el.dataset.artLocalY = '25';
  const artBox = el.querySelector('.bk-art-box');
  if (artBox) {
    artBox.dataset.artSize = el.dataset.artSize;
    artBox.dataset.artLocalX = '10';
    artBox.dataset.artLocalY = '25';
  }

  // 顶盖：单条 SVG polygon（顶盖渐变 + 0.4px 书口描边合并，可点击命中）
  const cap = el.querySelector('.bk-cap');
  if (cap) {
    const capW = g.spine + g.cover * 0.66;
    const capH = g.capH;
    const pts = [
      [0, g.depth],
      [g.spine, g.depth + g.spine * 0.1],
      [g.spine + g.cover * 0.66, g.spine * 0.1],
      [g.cover * 0.66, 0],
    ];
    cap.style.width = `${capW}px`;
    cap.style.height = `${capH}px`;
    cap.style.clipPath = `polygon(${pts.map(([x, y]) => `${x.toFixed(2)}px ${y.toFixed(2)}px`).join(', ')})`;
    const poly = cap.querySelector('polygon');
    if (poly) {
      poly.setAttribute('points', pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' '));
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', 'var(--wk-cap-stroke)');
      poly.setAttribute('stroke-width', '0.4');
      poly.setAttribute('vector-effect', 'non-scaling-stroke');
    }
    el.dataset.capPoly = pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
  }

  // 无封面 accent 卡：视觉样式全部来自 app.css 的 `.wk-accent-card--shelf`
  // （padding = w*.11 / 书名 w*.16 三行 / 作者 w*.085），这里只兜底写宽度变量。
  const fb = el.querySelector('.wk-accent-card--shelf');
  if (fb) fb.style.setProperty('--wk-accent-card-w', `${g.cover.toFixed(2)}px`);

  // 面内 NO / WK：字体 9px、等宽/窄体，随斜投影一起变形（不再反向剪切）。
  const noEl = el.querySelector('.bk-face-no');
  if (noEl) {
    noEl.style.display = 'block';
    noEl.style.fontSize = '9px';
    noEl.style.lineHeight = '9px';
    noEl.style.fontWeight = '500';
    noEl.style.letterSpacing = '0.04em';
    noEl.style.color = 'var(--wk-on-surface-variant)';
    noEl.style.whiteSpace = 'nowrap';
    noEl.style.fontFamily = 'var(--wk-mono)';
  }
  const wkEl = el.querySelector('.bk-face-wk');
  if (wkEl) {
    wkEl.style.display = 'block';
    wkEl.style.fontSize = '9px';
    wkEl.style.lineHeight = '9px';
    wkEl.style.fontWeight = '500';
    wkEl.style.letterSpacing = '0.02em';
    wkEl.style.color = 'var(--wk-on-surface-variant)';
    wkEl.style.whiteSpace = 'nowrap';
    wkEl.style.overflow = 'hidden';
    wkEl.style.textOverflow = 'ellipsis';
    wkEl.style.fontFamily = 'var(--wk-display-num)';
  }

  // 书脊：去掉 app.css 的反剪切，文字随书脊一起 matrix(1,.10,0,1) 斜切。
  el.querySelectorAll('.bk-no, .bk-dot').forEach((node) => {
    node.style.transform = 'none';
  });
  const titleEl = el.querySelector('.bk-title');
  if (titleEl) {
    titleEl.style.transform = 'none';
    titleEl.style.writingMode = 'horizontal-tb';
    titleEl.style.display = 'flex';
    titleEl.style.flexDirection = 'column';
    titleEl.style.alignItems = 'center';
    titleEl.style.justifyContent = 'center';
    titleEl.style.gap = '1px';
    titleEl.style.overflow = 'hidden';
    titleEl.style.textOrientation = 'mixed';
    titleEl.querySelectorAll('.bk-run').forEach((run) => {
      run.style.display = 'block';
      run.style.fontSize = '9px';
      run.style.lineHeight = '1.08';
      run.style.fontWeight = '600';
      run.style.writingMode = 'vertical-rl';
      run.style.textOrientation = run.classList.contains('bk-run--latin') ? 'sideways' : 'upright';
      run.style.whiteSpace = 'nowrap';
      run.style.color = 'var(--wk-on-surface)';
    });
  }
}

/**
 * FittedBox(scaleDown) 语义：溢出时才等比缩小（书脊只有 14~18px 宽）。
 * 只在建场 / resize 时量一次，绝不进逐帧路径。
 */
export function fitSpineTitles(stageEl) {
  const titles = stageEl.querySelectorAll('.bk-title');
  if (!titles.length) return;
  // 两阶段（PERF）：transform 不参与布局，先只读量完所有标题（一次布局），再批量写 scale。
  // 旧实现逐本「写 transform='' → 读 clientHeight/scrollHeight」，44 本书触发 44 次强制布局。
  const rows = [];
  for (const title of titles) {
    const fit = title.querySelector('.bk-title-fit');
    if (!fit) continue;
    rows.push({
      fit,
      availableH: title.clientHeight,
      availableW: title.clientWidth,
      naturalH: fit.scrollHeight || fit.offsetHeight,
      naturalW: fit.scrollWidth || fit.offsetWidth,
    });
  }
  for (const row of rows) {
    const { fit, availableH, availableW, naturalH, naturalW } = row;
    if (!availableH || !availableW || !naturalH || !naturalW) {
      fit.style.transform = '';
      continue;
    }
    const scale = Math.min(1, availableH / naturalH, availableW / naturalW);
    if (scale < 0.999) {
      fit.style.transform = `scale(${scale.toFixed(4)})`;
      fit.style.transformOrigin = 'center center';
    } else {
      fit.style.transform = '';
    }
  }
}

export function floorRgb() {
  return getComputedStyle(document.documentElement).getPropertyValue('--wk-floor').trim() || '138, 128, 107';
}

export function ensureFloorSvg(stageEl, g) {
  let svg = stageEl.querySelector('.shelf-floor-svg');
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'shelf-floor-svg');
    svg.setAttribute('aria-hidden', 'true');
    const gradId = `wk-floor-grad-${Math.random().toString(36).slice(2, 8)}`;
    const dx = g.cover * 0.66;
    const dy = g.cover * -0.3;
    const pts = [
      [0, 0],
      [g.spine, 1.4],
      [g.spine + dx, 1.4 + dy],
      [dx, dy],
      [dx - 10, dy + 10],
      [-10, 10],
    ]
      .map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`)
      .join(' ');
    const rgb = floorRgb();
    svg.innerHTML = `
      <defs>
        <linearGradient id="${gradId}" x1="1" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color:rgb(${rgb});stop-opacity:0.10" />
          <stop offset="100%" style="stop-color:rgb(${rgb});stop-opacity:0" />
        </linearGradient>
      </defs>
      <g class="shelf-floor-shapes" data-grad="${gradId}" data-pts="${pts}" data-floor-rgb="${rgb}"></g>`;
    stageEl.prepend(svg);
  }
  return svg;
}

/** 主题/取色切换：重建 --wk-floor 渐变纹理（3.1.1-3）。 */
export function refreshFloorGradient(stageEl = document.querySelector('.shelf-stage')) {
  if (!stageEl) return;
  const layer = stageEl.__wkFloorLayer || stageEl.querySelector('.shelf-floor-shapes');
  const rgb = floorRgb();
  if (layer?.dataset.floorRgb === rgb) return;
  const svg = layer?.closest('svg');
  svg?.querySelectorAll('stop').forEach((stop) => {
    stop.style.stopColor = `rgb(${rgb})`;
  });
  if (layer) layer.dataset.floorRgb = rgb;
}

/**
 * 封面挂载策略（0.7.3 / FIX-2）：
 * - 挂载半径不再写死 3.01：按舞台半宽 / 书脊步距动态算出覆盖整屏的槽位数，
 *   宽屏一屏可见 15–25 本时所有落在 [viewLeft, viewRight] 的书盒都挂真实封面；
 * - mountRadius + 3 预解码，超出 preloadRadius 才卸载；
 * - 底层始终保留无封面 accent+书名兜底卡，加载中/卸载/失败永不出现纯白块；
 * - img.decode() 就绪后再揭幕；已解码封面或静止收敛时立即呈现终态（opacity=1）。
 */
// 横扫性能：连续排版（<120ms 间隔）期间暂停封面挂载/卸载，停手 160ms 后一次性补齐。
// 避免每帧「写样式 → 立刻读几何」造成的强制同步布局（真机 50–70ms 长任务的主因）。
export const coverThrottle = { paused: false, resumeTimer: 0, lastLayoutAt: 0 };
const coverPreloadCache = new Map();
const coverDecodedSet = new Set();
// 兼容旧调用方的兜底值；实际挂载半径由 layoutBooksInStage 按舞台尺寸动态放大。
const COVER_MOUNT_RADIUS = 3.01;
const COVER_PRELOAD_RADIUS = 5.01;
// FIX-2：宽屏多卷套书来回滚动时保留更多已解码封面，避免重复 decode 闪烁。
const COVER_CACHE_MAX = 128;

export function getPreloadImage(url) {
  let img = coverPreloadCache.get(url);
  if (img) {
    // LRU 刷新
    coverPreloadCache.delete(url);
    coverPreloadCache.set(url, img);
    return img;
  }
  img = new Image();
  img.decoding = 'async';
  img.src = url;
  coverPreloadCache.set(url, img);
  if (coverPreloadCache.size > COVER_CACHE_MAX) {
    const oldestKey = coverPreloadCache.keys().next().value;
    if (oldestKey) coverPreloadCache.delete(oldestKey);
  }
  return img;
}

export function syncCoverArt(
  el,
  distance,
  revealQueue,
  immediate = false,
  mountRadius = COVER_MOUNT_RADIUS,
  preloadRadius = COVER_PRELOAD_RADIUS,
  forceMount = false,
  paused = false
) {
  const art = el.querySelector('.bk-art[data-cover-url]');
  if (!art) return;
  const url = art.dataset.coverUrl;
  if (!url) return;
  // forceMount：书盒已落在屏幕可见区间（[viewLeft, viewRight]），即使槽位距离
  // 略大于动态 mountRadius（斜投影 / 抽出书体占位）也必须保留真实封面。
  if (forceMount || distance <= mountRadius) {
    if (art.dataset.mounted === '1') {
      if (art.classList.contains('is-loaded')) {
        if (immediate) art.style.transition = 'none';
        if (art.style.opacity !== '1') art.style.opacity = '1';
      }
      return;
    }
    // 快速滑动暂停期间：已解码的封面和焦点附近书本仍立即挂载（零重排、绝不露黑底），
    // 仅延后远处的冷解码，停手后一次性补齐。
    if (paused && !coverDecodedSet.has(url) && distance > 2.5) {
      return;
    }
    art.dataset.mounted = '1';
    const seq = String(Number(art.dataset.mountSeq || 0) + 1);
    art.dataset.mountSeq = seq;
    el.__wkPreloaded = false;

    if (coverDecodedSet.has(url)) {
      art.style.transition = 'none';
      art.style.backgroundImage = `url('${url}')`;
      art.classList.remove('is-empty');
      art.classList.add('is-loaded');
      art.style.opacity = '1';
      return;
    }

    // 尚未解码前保持 opacity:0 + is-empty，露出底层 accent 兜底卡，绝不闪白
    art.style.transition = 'none';
    art.style.opacity = '0';
    art.classList.add('is-empty');
    art.classList.remove('is-loaded');

    const img = getPreloadImage(url);
    const applyDecoded = () => {
      if (art.dataset.mountSeq !== seq || art.dataset.mounted !== '1') return;
      coverDecodedSet.add(url);
      art.style.backgroundImage = `url('${url}')`;
      art.classList.remove('is-empty');
      art.classList.add('is-loaded');
      if (immediate) {
        art.style.transition = 'none';
        art.style.opacity = '1';
      } else {
        art.style.transition = 'opacity 180ms cubic-bezier(0.33, 1, 0.68, 1)';
        void art.offsetWidth;
        art.style.opacity = '1';
      }
    };
    const applyError = () => {
      if (art.dataset.mountSeq !== seq) return;
      art.classList.add('is-empty');
      art.classList.remove('is-loaded');
      art.style.backgroundImage = '';
      art.style.opacity = '0';
    };

    if (img.complete && img.naturalWidth > 0) {
      if (typeof img.decode === 'function') {
        img.decode().then(applyDecoded, applyDecoded);
      } else {
        applyDecoded();
      }
    } else if (typeof img.decode === 'function') {
      img.decode().then(applyDecoded, () => {
        if (img.complete && img.naturalWidth > 0) applyDecoded();
        else applyError();
      });
    } else {
      img.addEventListener('load', applyDecoded, { once: true });
      img.addEventListener('error', applyError, { once: true });
    }
  } else if (paused) {
    return;
  } else if (distance <= preloadRadius) {
    if (art.dataset.mounted !== '1' && !el.__wkPreloaded) {
      el.__wkPreloaded = true;
      const img = getPreloadImage(url);
      if (typeof img.decode === 'function') {
        img.decode().then(
          () => coverDecodedSet.add(url),
          () => {}
        );
      }
    }
  } else if (art.dataset.mounted === '1') {
    // 释放 DOM 挂载并回退到底层 accent 兜底卡
    art.dataset.mounted = '0';
    art.dataset.mountSeq = String(Number(art.dataset.mountSeq || 0) + 1);
    art.style.transition = 'none';
    art.style.opacity = '0';
    art.style.backgroundImage = '';
    art.classList.add('is-empty');
    art.classList.remove('is-loaded');
    el.__wkPreloaded = false;
  }
}

export function layoutBooksInStage(
  stageEl,
  logicalFocus,
  geom,
  repeatFill = true,
  entranceProgress = 1,
  frameMs = 0,
  skeleton = false,
  immediateCovers = false
) {
  const count = Number(stageEl.dataset.bookCount || 0);
  if (!count) return;
  const wrapping = repeatFill && count >= 2;
  const focusSlot = wrapping ? geom.edgeSlots + mod(logicalFocus, count) : clamp(logicalFocus, 0, count - 1);
  const focusSlotRound = wrapping
    ? geom.edgeSlots + mod(Math.round(logicalFocus), count)
    : clamp(Math.round(logicalFocus), 0, count - 1);

  const els = stageEl.__wkEls || [...stageEl.querySelectorAll('.bk')];
  const focusChanged = stageEl.__wkFocusSlot !== focusSlotRound;
  if (focusChanged) stageEl.__wkFocusSlot = focusSlotRound;

  const floorLayer = stageEl.__wkFloorLayer || stageEl.querySelector('.shelf-floor-shapes');
  const floorPolys = floorLayer ? floorLayer.children : null;
  let floorIdx = 0;
  const gradId = floorLayer?.dataset.grad;
  const pts = floorLayer?.dataset.pts;
  const loading = skeleton || entranceProgress < 1;
  const viewRight = geom.offsetX + geom.w + 24; // 3.1.1-3：可见性上界含 offsetX
  const viewLeft = geom.offsetX - 24;
  const revealQueue = [];
  // FIX-2：按「舞台半宽 / 书脊步距」动态计算覆盖整屏的挂载半径。
  // 至少保留旧值 3.01，宽屏时自动扩到 10+，保证一屏 15–25 本书都挂真实封面。
  const halfVisibleSlots = Math.ceil((geom.w * 0.5) / Math.max(20, geom.pitch)) + 2;
  let radiusCap = Number(window.__wkMountRadiusMax) || Infinity;
  try {
    radiusCap = Number(window.__wkMountRadiusMax) || Number(localStorage.getItem('wk.mountRadiusMax')) || Infinity;
  } catch {}
  const mountRadius = Math.min(radiusCap, Math.max(COVER_MOUNT_RADIUS, halfVisibleSlots));
  const preloadRadius = mountRadius + 3;

  for (let i = 0; i < els.length; i += 1) {
    const el = els[i];
    const d = i - focusSlot;
    const ad = Math.abs(d);
    const weight = ad >= 1.48 ? 0 : Math.cos((ad / 1.48) * (Math.PI / 2)) ** 2;
    const lift = weight * weight * (3 - 2 * weight);
    const pull = geom.pullDist * weight * (1.24 - 0.24 * weight);
    const dc = clamp(d, -7, 7);
    const railY = dc * 2.5 + dc * dc * 0.45;
    let loadLift = 0;
    if (loading) {
      const inkP = skeleton ? 0 : inkProgressFor(d, entranceProgress);
      loadLift = stageEl.__wkSkeletonStatic ? 0 : archiveLoadingLift(d, frameMs, 1 - inkP);
      const maskOp = (1 - inkP).toFixed(3);
      const masks = el.__wkMasks || (el.__wkMasks = [...el.querySelectorAll('.bk-ink-mask')]);
      for (let m = 0; m < masks.length; m += 1) {
        const mask = masks[m];
        mask.style.display = inkP < 0.995 ? 'block' : 'none';
        mask.style.opacity = maskOp;
      }
      if (!el.__wkInkActive) el.__wkInkActive = true;
      el.classList.add('is-ink-loading');
    } else if (el.__wkInkActive || stageEl.__wkHasInkMasks || el.classList.contains('is-ink-loading')) {
      el.__wkInkActive = false;
      const masks = el.__wkMasks || (el.__wkMasks = [...el.querySelectorAll('.bk-ink-mask')]);
      for (let m = 0; m < masks.length; m += 1) masks[m].style.display = 'none';
      el.classList.remove('is-ink-loading');
    }
    const x = geom.start + d * geom.pitch - pull * 0.66;
    const y = geom.baseY - geom.bodyH * 0.6 * lift + pull * 0.3 + railY + loadLift;
    // PERF：class 状态没变就不写，避免每步都触发布局失效
    if (focusChanged && !skeleton) {
      const isFocus = i === focusSlotRound;
      if (el.__wkIsFocus !== isFocus) {
        el.__wkIsFocus = isFocus;
        el.classList.toggle('is-focus', isFocus);
      }
      const isLifted = weight > 0.02;
      if (el.__wkIsLifted !== isLifted) {
        el.__wkIsLifted = isLifted;
        el.classList.toggle('is-lifted', isLifted);
      }
    }

    let effDist = Math.abs(i - focusSlot);
    const pinned = stageEl.__wkPinnedFocus;
    if (Array.isArray(pinned) && pinned.length) {
      for (let p = 0; p < pinned.length; p += 1) {
        const pf = wrapping ? geom.edgeSlots + mod(pinned[p], count) : clamp(pinned[p], 0, count - 1);
        const pd = Math.abs(i - pf);
        if (pd < effDist) effDist = pd;
      }
    }

    const stagePaused = coverThrottle.paused && stageEl?.id === 'stage' && !immediateCovers;
    const inView = x + geom.footprint >= viewLeft && x <= viewRight;
    if (!inView) {
      if (!stagePaused) syncCoverArt(el, effDist, null, false, mountRadius, preloadRadius, false, false);
      // PERF：visibility 值没变就不写
      if (el.__wkHidden !== true) {
        el.__wkHidden = true;
        el.style.visibility = 'hidden';
      }
      continue;
    }
    if (el.__wkHidden !== false) {
      el.__wkHidden = false;
      el.style.visibility = '';
    }
    // PERF：位置没变（横扫时多数书每步位移相同）就跳过样式与 dataset 写入
    const xStr = x.toFixed(2);
    const yStr = y.toFixed(2);
    if (el.__wkX !== xStr || el.__wkY !== yStr) {
      el.style.transform = `translate3d(${xStr}px, ${yStr}px, 0)`;
      if (el.__wkX !== xStr) {
        el.__wkX = xStr;
        el.dataset.x = xStr;
      }
      if (el.__wkY !== yStr) {
        el.__wkY = yStr;
        el.dataset.y = yStr;
      }
    }

    syncCoverArt(
      el,
      effDist,
      revealQueue,
      immediateCovers,
      mountRadius,
      preloadRadius,
      !window.__wkNoForceMount,
      stagePaused
    );

    // 地面六边形投影：只为可见窗口内的槽位绘制，保持零分配与真实位置对齐
    if (floorLayer && x + geom.footprint >= viewLeft + 8 && x <= viewRight) {
      let poly = floorPolys[floorIdx];
      if (!poly) {
        poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        poly.setAttribute('points', pts);
        poly.setAttribute('stroke', 'none');
        poly.setAttribute('fill', `url(#${gradId})`);
        floorLayer.appendChild(poly);
      }
      const fy = geom.baseY + railY + geom.bodyH;
      poly.style.display = '';
      poly.setAttribute('transform', `translate(${(geom.start + d * geom.pitch).toFixed(2)}, ${fy.toFixed(2)})`);
      floorIdx += 1;
    }
  }
  if (floorPolys) {
    for (let k = floorIdx; k < floorPolys.length; k += 1) {
      floorPolys[k].style.display = 'none';
    }
  }
  // PERF：本帧新挂载的封面只做一次样式提交（opacity:0 已写入全部 art），再统一揭开淡入。
  if (revealQueue.length) {
    const flushReveal = () => {
      for (let r = 0; r < revealQueue.length; r += 1) revealQueue[r].style.opacity = '1';
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flushReveal);
    else flushReveal();
  }
}

export function populateStage(stageEl, books, onBookClick, { repeatFill = true } = {}) {
  stageEl.innerHTML = '';
  const g = geometry(stageEl.clientWidth || 342);
  stageEl.style.height = `${g.rowH}px`;
  // FIX-3：挂载后以精确 rowH 为准，清掉套书页 CSS 预留的 min-height，
  // 避免不同宽度下舞台底部留白（发现页舞台无此需求，保持原状）。
  if (stageEl.classList.contains('shelf-stage--series')) stageEl.style.minHeight = '0px';
  stageEl.dataset.bookCount = String(books.length);
  stageEl.__wkFocusSlot = -1;
  stageEl.dataset.geom = JSON.stringify({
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

  const floorSvg = ensureFloorSvg(stageEl, g);
  stageEl.__wkFloorLayer = floorSvg.querySelector('.shelf-floor-shapes');

  const wrapping = repeatFill && books.length >= 2;
  const poolCount = wrapping ? books.length + g.edgeSlots * 2 : books.length;

  const els = [];
  for (let slot = 0; slot < poolCount; slot += 1) {
    const bookIdx = wrapping ? mod(slot - g.edgeSlots, books.length) : slot;
    const book = books[bookIdx];
    const el = createBookDom(book, bookIdx, slot, g);
    stageEl.appendChild(el);
    el.style.zIndex = slot + 1;
    els.push(el);
    if (onBookClick) onBookClick(el, book, bookIdx, slot, wrapping ? slot - g.edgeSlots : slot);
  }
  stageEl.__wkEls = els;
  fitSpineTitles(stageEl);
  return g;
}
