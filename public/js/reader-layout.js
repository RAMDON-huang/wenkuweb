/**
 * reader-layout.js —— 精确行盒 / Kinsoku / 自动双页几何 / 行盒诊断（P3 / spec 4.2）
 *
 * 设计取舍：
 *  - 原版 Flutter 用自绘 TextPainter 逐行断行；Web 端若彻底抛弃 CSS 分栏会与
 *    现有 D-2 双页对开验收（columnWidth / pageAdvance / 偶页对齐）冲突。
 *    这里采用“CSS 分栏 + 行盒校正”的增量路线：
 *      · measureLineBoxes 用 Range.getClientRects 取每段真实行盒（一 Range 一次
 *        调用即返回每行矩形，成本远低于逐字符测量）；
 *      · enforceLineBoxIntegrity 把分栏高度收敛到整数行高倍数，避免最后一行
 *        被半行裁切；行高/行距仍然精确由 CSS 变量控制；
 *      · Kinsoku 用 nowrap 包裹“避头/避尾”字对，不改字符、不改偏移；
 *      · 竖排引号只做视觉映射（伪元素），底层 UTF-16 原字符不变。
 */

export const KINSOKU_START = new Set('，。、！？；：）》」』】〕］｝’”…—～·,.!?;:)]}»】》〉・'.split(''));
export const KINSOKU_END = new Set('（《「『【〔［｛‘“([{〈《'.split(''));

const SKIP_KIN = 'rt, rp, rtc, code, pre, script, style, textarea';

/** 精确行高：把 AA 的倍率换算成设备像素，并给出“整数行盒”校正量 */
export function resolveLineMetrics({ fontSize = 19, lineHeight = 1.72, availableHeight = 700 } = {}) {
  const pitch = Math.max(1, Number(fontSize) * Number(lineHeight));
  const usable = Math.max(pitch, Number(availableHeight));
  const lines = Math.max(1, Math.floor(usable / pitch + 1e-6));
  return {
    pitch,
    pitchExact: pitch.toFixed(3),
    lines,
    usable: lines * pitch,
    remainder: usable - lines * pitch,
  };
}

/**
 * 用 Range.getClientRects() 逐段取真实行盒。
 * @returns {{blocks:Array<any>, lines:number, vertical?:boolean, pitch:number, pitchHint?:number, samples?:number, maxPitchDelta:number}}
 */
export function measureLineBoxes(root, { maxBlocks = 400, writingMode = '' } = {}) {
  if (!root) return { blocks: [], lines: 0, pitch: 0, maxPitchDelta: 0 };
  let isVert = writingMode === 'vertical';
  try {
    if (!writingMode) isVert = String(getComputedStyle(root).writingMode || '').startsWith('vertical');
  } catch {
    isVert = false;
  }
  const blocks = [...root.querySelectorAll('[data-pidx]')].slice(0, maxBlocks);
  const out = [];
  let totalLines = 0;
  const pitches = [];
  const deviations = [];
  let pitchHint = 0;
  try {
    const cs = getComputedStyle(root);
    pitchHint = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.72 || 0;
  } catch {
    pitchHint = 0;
  }
  for (const block of blocks) {
    if (block.classList.contains('r-img-block')) continue;
    let blockHint = pitchHint;
    try {
      const bcs = getComputedStyle(block);
      blockHint = parseFloat(bcs.lineHeight) || (parseFloat(bcs.fontSize) || 0) * 1.72 || pitchHint;
    } catch {
      blockHint = pitchHint;
    }
    const range = document.createRange();
    range.selectNodeContents(block);
    const rects = [...range.getClientRects()].filter((r) => r.height > 1 && r.width > 0.5);
    // 横排按 top 聚合行，竖排按 left（列）聚合
    const lineKey = (r) => (isVert ? r.left : r.top);
    const lines = [];
    for (const r of rects) {
      const hit = lines.find((l) => Math.abs(lineKey(l) - lineKey(r)) < 2);
      if (hit) {
        hit.left = Math.min(hit.left, r.left);
        hit.right = Math.max(hit.right, r.right);
        hit.top = Math.min(hit.top, r.top);
        hit.bottom = Math.max(hit.bottom, r.bottom);
      } else {
        lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
      }
    }
    lines.sort((a, b) => (isVert ? b.left - a.left : a.top - b.top));
    const blockDeltas = [];
    for (let i = 1; i < lines.length; i += 1) {
      const delta = isVert ? lines[i - 1].left - lines[i].left : lines[i].top - lines[i - 1].top;
      if (blockHint && delta >= blockHint * 0.55 && delta <= blockHint * 1.9) blockDeltas.push(delta);
    }
    if (blockDeltas.length) {
      const sorted = [...blockDeltas].sort((a, b) => a - b);
      const blockPitch = sorted[Math.floor(sorted.length / 2)];
      pitches.push(blockPitch);
      for (const d of blockDeltas) deviations.push(Math.abs(d - blockPitch));
    }
    totalLines += lines.length;
    // 一“行”的长度：横排取宽，竖排取高
    const span = (l) => (isVert ? l.bottom - l.top : l.right - l.left);
    const width = lines[0] ? Math.max(...lines.map(span)) : 0;
    const lastWidth = lines.length ? span(lines[lines.length - 1]) : 0;
    out.push({
      pid: Number(block.dataset.pidx),
      lineCount: lines.length,
      width: +width.toFixed(2),
      lastLineRatio: width > 0 ? +(lastWidth / width).toFixed(3) : 0,
      firstTop: lines[0] ? +(isVert ? lines[0].left : lines[0].top).toFixed(2) : 0,
      lastBottom: lines.length
        ? +(isVert ? lines[lines.length - 1].left : lines[lines.length - 1].bottom).toFixed(2)
        : 0,
      lines: lines.map((l) => ({
        top: +l.top.toFixed(2),
        bottom: +l.bottom.toFixed(2),
        left: +l.left.toFixed(2),
        right: +l.right.toFixed(2),
      })),
    });
  }
  pitches.sort((a, b) => a - b);
  const median = pitches.length ? pitches[Math.floor(pitches.length / 2)] : 0;
  const maxPitchDelta = deviations.length ? Math.max(...deviations) : 0;
  return {
    blocks: out,
    lines: totalLines,
    vertical: isVert,
    pitch: +median.toFixed(3),
    pitchHint: +pitchHint.toFixed(3),
    samples: pitches.length,
    maxPitchDelta: +maxPitchDelta.toFixed(3),
  };
}

/**
 * 分栏高度收敛到整数行高倍数（保持版心宽度与 pageAdvance 不变）。
 * 只改 flow 高度，不改列宽，因此 D-2 的 columnWidth/pageAdvance 断言不受影响。
 * @param {any} flow
 * @param {{ vpHeight?: number, padTop?: number, padBottom?: number, fontSize?: number, lineHeight?: number }} [options]
 * @returns {{before:number, after:number, clipped:boolean, lines:number, pitch:number, remainder:number}}
 */
export function enforceLineBoxIntegrity(
  flow,
  { vpHeight, padTop = 0, padBottom = 0, fontSize = 19, lineHeight = 1.72 } = {}
) {
  const inner = Math.max(40, vpHeight - padTop - padBottom);
  const metrics = resolveLineMetrics({ fontSize, lineHeight, availableHeight: inner });
  const applied = Math.max(metrics.usable, inner * 0.55);
  const before = parseFloat(flow?.style.height) || vpHeight;
  flow.style.height = `${Math.round(padTop + applied + padBottom)}px`;
  return {
    before,
    after: Math.round(padTop + applied + padBottom),
    clipped: metrics.remainder > 0.5,
    lines: metrics.lines,
    pitch: +metrics.pitch.toFixed(3),
    remainder: +metrics.remainder.toFixed(3),
  };
}

/**
 * Kinsoku 避头尾：把禁则字对包进 white-space:nowrap 的 span。
 * 不改文本、不改 UTF-16 偏移；返回包裹数量供验收。
 */
export function applyKinsoku(root, { writingMode = 'horizontal' } = {}) {
  if (!root) return 0;
  let wrapped = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_KIN)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);
  for (const node of targets) {
    const text = node.nodeValue || '';
    if (text.length < 2) continue;
    // 从后往前插入，避免偏移错乱
    for (let i = text.length - 1; i >= 1; i -= 1) {
      const ch = text[i];
      const prev = text[i - 1];
      const badStart = KINSOKU_START.has(ch);
      const badEnd = KINSOKU_END.has(prev);
      if (!badStart && !badEnd) continue;
      // 已在 span 内则不重复包裹
      if (node.parentElement?.classList?.contains('r-kin-pair')) continue;
      const at = i - 1;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 2);
      try {
        const span = document.createElement('span');
        span.className = 'r-kin-pair';
        span.setAttribute('data-kin', badStart ? 'head' : 'tail');
        range.surroundContents(span);
        wrapped += 1;
      } catch {
        /* 跨节点无法 surroundContents 时跳过，原文不受影响 */
      }
      break; // 每个文本节点先只处理一处，下一轮重新遍历
    }
  }
  return wrapped;
}

/** 连续多轮 Kinsoku（文本节点会被拆分，多跑几轮覆盖剩余禁则） */
export function applyKinsokuDeep(root, opts = {}, rounds = 4) {
  let total = 0;
  for (let i = 0; i < rounds; i += 1) {
    const n = applyKinsoku(root, opts);
    total += n;
    if (!n) break;
  }
  return total;
}

const VQUOTE_MAP = { '“': '「', '”': '」', '‘': '『', '’': '』' };

/**
 * 竖排引号视觉映射：底层字符仍是 “”（复制/搜索/TTS 不变），
 * 只是用 font-size:0 + ::after(attr) 显示「」。
 */
export function applyVerticalQuoteMap(root) {
  if (!root) return 0;
  let count = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_KIN)) return NodeFilter.FILTER_REJECT;
      if (!/[\u201c\u201d\u2018\u2019]/.test(node.nodeValue || '')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue || '';
    const frag = document.createDocumentFragment();
    let changed = false;
    for (const ch of text) {
      const mapped = VQUOTE_MAP[ch];
      if (!mapped) {
        frag.appendChild(document.createTextNode(ch));
        continue;
      }
      const span = document.createElement('span');
      span.className = 'r-vq';
      span.setAttribute('data-vq-map', mapped);
      span.textContent = ch;
      frag.appendChild(span);
      changed = true;
      count += 1;
    }
    if (changed) node.parentNode.replaceChild(frag, node);
  }
  return count;
}

/* ------------------------------------------------------------------ *
 * 自动双页对开几何（spec 4.2-5）
 * ------------------------------------------------------------------ */

export const AUTO_SPREAD_MIN = 720;
export const LEGACY_SPREAD_MIN = 880;

/**
 * 判定公式：area.width + margin*2 >= 720 && area.height >= 220 && singleWidth >= 300
 * gutter = max(40, margin*2)；中缝书脊阴影 24px。
 * 与旧版 880 单栏阈值并存：legacy 模式保持 D-2 既有断言，auto 模式按原版公式。
 */
export function autoSpreadGeometry({ width = 1280, height = 800, padL = 26, padR = 26, margin = 26 } = {}) {
  const contentW = Math.max(0, width - padL - padR);
  const singleWidth = contentW;
  const gutter = Math.max(40, margin * 2);
  const areaOk = width + margin * 2 >= AUTO_SPREAD_MIN;
  const heightOk = height >= 220;
  const widthOk = singleWidth >= 300;
  const active = areaOk && heightOk && widthOk;
  const colW = active ? Math.max(120, (contentW - gutter) / 2) : contentW;
  return {
    active,
    gutter,
    colW,
    pageAdvance: active ? colW + gutter : width,
    spineW: 24,
    reasons: { areaOk, heightOk, widthOk },
  };
}

/* ------------------------------------------------------------------ *
 * 行盒 / 段落定位辅助
 * ------------------------------------------------------------------ */

/** 找段落内字符偏移对应的屏内页号（横排用左缘，竖排用右缘） */
export function pageForPoint(engine, block, offset = 0, rect = null) {
  if (!engine?.flow || !block) return 0;
  const hostRect = engine.host.getBoundingClientRect();
  const flowRect = engine.flow.getBoundingClientRect();
  const isVert = engine.settings?.writingMode === 'vertical';
  let target = rect;
  if (!target) {
    const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let acc = 0;
    while (w.nextNode()) {
      const node = w.currentNode;
      const len = node.nodeValue?.length || 0;
      if (acc + len >= offset) {
        const range = document.createRange();
        const local = Math.max(0, Math.min(len, offset - acc));
        range.setStart(node, local);
        range.setEnd(node, Math.min(len, local + 1));
        target = range.getBoundingClientRect();
        if (target.width || target.height) break;
      }
      acc += len;
    }
  }
  if (!target) target = block.getBoundingClientRect();
  if (isVert) {
    const padRight = parseFloat(getComputedStyle(engine.flow).paddingRight) || 26;
    const dxFromRight = flowRect.right - target.right;
    const adj = Math.max(0, dxFromRight - padRight);
    return Math.max(0, Math.floor((adj + 2) / Math.max(1, engine.pageAdvance)));
  }
  const dx = target.left - flowRect.left;
  return Math.max(0, Math.floor((dx + 2) / Math.max(1, engine.pageAdvance)));
}

/** 当前屏可见块的视觉纵坐标 rank（staggered 用，替代 DOM 下标） */
export function visualRank(block, hostRect, axis = 'y') {
  if (!block) return 0;
  const r = block.getBoundingClientRect();
  if (axis === 'x') return hostRect ? (r.right - hostRect.left) / Math.max(1, hostRect.width) : 0;
  return hostRect ? (r.top - hostRect.top) / Math.max(1, hostRect.height) : 0;
}

export default {
  measureLineBoxes,
  enforceLineBoxIntegrity,
  applyKinsoku,
  applyKinsokuDeep,
  applyVerticalQuoteMap,
  autoSpreadGeometry,
  resolveLineMetrics,
  pageForPoint,
  visualRank,
};
