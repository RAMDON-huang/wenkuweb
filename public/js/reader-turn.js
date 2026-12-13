/**
 * 真双层翻页动效与跟手拖动物理引擎（reader-turn.js）
 * 对照 REA-DELTA C.10：
 * - 基准时长：staggered 620 / slide 300 / cover 340 / paper 440 / fade 300 / none 0
 * - 倍速倍率：1.35 (舒缓) / 1.0 (标准) / 0.7 (利落)
 * - 提交阈值：commitDistance = clamp(vw * 0.10, 28, 48)；轻甩 >= 360px/s 且位移 >= 8px
 * - 支持同章真双层跟手实时拖拽（slide / cover / paper / fade 直接露出相邻页）与弹性回弹
 */

export const TURN_DURATIONS = {
  staggered: 620,
  slide: 300,
  cover: 340,
  paper: 440,
  fade: 300,
  none: 0,
};

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const easeInOutSine = (u) => 0.5 * (1 - Math.cos(Math.PI * clamp(u, 0, 1)));
const easeOutCubic = (u) => 1 - Math.pow(1 - clamp(u, 0, 1), 3);

// 纸页曲面网格：32 段折缝曲线 + 22 条背面光影条带。
// 对照 reader_spine_turn.dart：背面 3 段色停、法线明暗 (1-|normal|)*.18*lift、
// 页缘投影 blur=3+lift*5 / alpha=.20*lift。折曲曲率源码未公开，这里取
// bend=min(24,.045W) 与 fold=min(28,.065W) 的 sin(πt) 包络做近似。
const PAPER_EDGE_SEGMENTS = 32;
const PAPER_BACK_STRIPS = 22;
const PAPER_SETTLE_MS = 240;

/* ------------------------------------------------------------------ *
 * FIX-P2-04：松手结算弹簧（_ReaderPageSnap）
 * 松手不再用固定时长 easeOutCubic，而是按「初速度 + 临界阻尼」积分：
 *   x(t) = to + (A + B·t)·e^(-ω·t)，A = from - to，B = v0 + ω·A
 * - 初速度钳制 [-2400, 2400] × durationScale（倍速越慢允许的甩速越小）；
 * - ζ = 1 临界阻尼；一旦越过目标立即截停（过冲截停），终点速度归零；
 * - 采样后输出 maxProgress / 是否回弹 / 是否过冲，供 CDP 验收断言。
 * ------------------------------------------------------------------ */

export const SNAP_VELOCITY_LIMIT = 2400;

export class ReaderPageSnap {
  constructor({
    from = 0,
    to = 1,
    velocity = 0,
    durationScale = 1,
    baseMs = 440,
    zeta = 1,
    velocityLimit = null,
  } = {}) {
    this.from = Number(from) || 0;
    this.to = Number(to);
    if (!Number.isFinite(this.to)) this.to = 1;
    this.durationScale = clamp(Number(durationScale) || 1, 0.25, 4);
    this.velocityLimit =
      velocityLimit != null && Number.isFinite(Number(velocityLimit))
        ? Math.abs(Number(velocityLimit))
        : SNAP_VELOCITY_LIMIT * this.durationScale;
    this.rawVelocity = Number(velocity) || 0;
    this.velocity = clamp(this.rawVelocity, -this.velocityLimit, this.velocityLimit);
    this.velocityClamped = this.velocity !== this.rawVelocity;
    this.zeta = clamp(Number(zeta) || 1, 0.8, 1.4);
    this.baseMs = Math.max(120, Number(baseMs || 440));
    // 自然频率：0.7.6 收紧至 0.48× 基准时长反推 ω，拖拽松手干脆利落不发粘。
    const settle = Math.max(90, this.baseMs * this.durationScale * 0.48);
    this.omega = clamp((3.0 * 1000) / settle, 6, 80);
    this.A = this.from - this.to;
    this.B = this.velocity + this.omega * this.A;
    this.startedAt = 0;
    this.x = this.from;
    this.v = this.velocity;
    this.maxProgress = this.from;
    this.minProgress = this.from;
    this.overshoot = false;
    this.rebounded = false;
    this.frames = 0;
    this.finished = false;
    this.lastT = 0;
    this.direction = Math.sign(this.to - this.from) || 1;
  }

  /** 解析解取值（t 为毫秒） */
  valueAt(tMs) {
    const t = Math.max(0, tMs) / 1000;
    const decay = Math.exp(-this.omega * t);
    if (this.zeta === 1) {
      return this.to + (this.A + this.B * t) * decay;
    }
    // 轻微过阻尼分支（ζ>1）为两个不同实根，仍保证不过冲
    const root = Math.sqrt(this.zeta * this.zeta - 1);
    const r1 = -this.omega * (this.zeta - root);
    const r2 = -this.omega * (this.zeta + root);
    const c2 = (this.velocity - r1 * this.A) / (r2 - r1);
    const c1 = this.A - c2;
    return this.to + c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t);
  }

  /** 推进一步：返回 {value, done, overshoot} */
  step(nowMs) {
    if (!this.startedAt) this.startedAt = nowMs;
    const t = nowMs - this.startedAt;
    this.lastT = t;
    let value = this.valueAt(t);
    // 过冲截停：只要越过目标（按方向判断），立即贴到目标并结束，绝不回弹错位。
    const passed = this.direction > 0 ? value >= this.to : value <= this.to;
    if (passed) {
      this.overshoot = this.overshoot || Math.abs(value - this.to) > 1e-6;
      value = this.to;
      this.finished = true;
    }
    if (value > this.maxProgress) this.maxProgress = value;
    if (value < this.minProgress) this.minProgress = value;
    if (this.direction > 0 && value < this.x - 1e-6) this.rebounded = true;
    if (this.direction < 0 && value > this.x + 1e-6) this.rebounded = true;
    this.x = value;
    this.v = (this.valueAt(t + 16) - this.valueAt(t)) / 0.016;
    this.frames += 1;
    const settledV = Math.abs(this.v) < 0.15;
    const settledX = Math.abs(this.to - value) < 0.006;
    if (!this.finished && settledX && settledV) {
      // 收敛后贴到目标值，保证终点严格等于 1.0 / 0.0（不留亚像素残余）
      this.x = this.to;
      this.finished = true;
      value = this.to;
    }
    // 0.7.6 兜底硬截断：与基准翻页时长对齐（220~540ms），绝不拖尾卡死下一次翻页
    const maxMs = Math.max(220, Math.min(540, this.baseMs * this.durationScale * 0.92));
    if (!this.finished && t > maxMs) {
      this.x = this.to;
      this.finished = true;
    }
    return { value: this.x, done: this.finished, overshoot: this.overshoot };
  }

  /** 验收用快照 */
  snapshot() {
    return {
      from: +this.from.toFixed(4),
      to: +this.to.toFixed(4),
      rawVelocity: +this.rawVelocity.toFixed(1),
      velocity: +this.velocity.toFixed(1),
      velocityLimit: +this.velocityLimit.toFixed(1),
      velocityClamped: this.velocityClamped,
      omega: +this.omega.toFixed(3),
      zeta: this.zeta,
      durationScale: this.durationScale,
      frames: this.frames,
      durationMs: +this.lastT.toFixed(1),
      maxProgress: +this.maxProgress.toFixed(4),
      minProgress: +this.minProgress.toFixed(4),
      overshoot: this.overshoot,
      rebounded: this.rebounded,
      settled: this.finished,
      finalValue: +this.x.toFixed(4),
    };
  }
}

function lerpHex(hexA, hexB, t) {
  const a = parseInt(hexA.replace('#', ''), 16);
  const b = parseInt(hexB.replace('#', ''), 16);
  const ar = (a >> 16) & 255,
    ag = (a >> 8) & 255,
    ab = a & 255;
  const br = (b >> 16) & 255,
    bg = (b >> 8) & 255,
    bb = b & 255;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return `rgb(${r},${g},${bl})`;
}

function rgbOf(hex) {
  const n = parseInt(String(hex || '#F7F7F2').replace('#', ''), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function mixRgb(hex, target, amount) {
  const a = rgbOf(hex);
  const b = rgbOf(target);
  return {
    r: Math.round(a.r + (b.r - a.r) * amount),
    g: Math.round(a.g + (b.g - a.g) * amount),
    b: Math.round(a.b + (b.b - a.b) * amount),
  };
}

function rgba(color, alpha) {
  return `rgba(${color.r},${color.g},${color.b},${clamp(alpha, 0, 1).toFixed(3)})`;
}

function luminance(hex) {
  const c = rgbOf(hex);
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

export class ReaderTurnAnimator {
  constructor({ host, getSettings, getPaperHex, getMotionMode, getPageAdvance }) {
    this.host = host;
    this.getSettings = getSettings;
    this.getPaperHex = getPaperHex;
    this.getMotionMode = getMotionMode;
    // P0-07：双页 staggered 的 slot 分槽依赖真实 pageAdvance；漏存会让双页永远只有 slot=0。
    this.getPageAdvance = typeof getPageAdvance === 'function' ? getPageAdvance : null;
    // paper 卷页目标点：每次 runTurn / pointermove 更新，_applyProgress 每帧重新读取，不沿用旧值。
    this.turnTouchY = null;
    this.turning = false;
    this.activeDrag = null;
    this._cancellingDrag = null;
    this._dragAnimRaf = 0;
    this._dragResolve = null;
  }

  /**
   * 克隆当前层作为 outgoingLayer，执行 commitPageFn() 切到真实 incoming 页，再运行双层合成动画
   */
  async runTurn(dir, commitPageFn, { startProgress = 0, durationOverride = null, touchY = 0.5 } = {}) {
    if (this.turning) return false;
    if (Number.isFinite(Number(touchY))) this.turnTouchY = clamp(Number(touchY), 0, 1);
    const settings = this.getSettings();
    const isSpreadEarly = !!this.host?.querySelector?.('.r-flow.is-spread');
    let effect = settings.effect || 'slide';
    // 双页对开下禁用 staggered 阶梯错位动效，自动回退为平整滑动，避免右栏闪白与撕裂。
    if (isSpreadEarly && effect === 'staggered') effect = 'slide';
    const baseMs = TURN_DURATIONS[effect] ?? 300;
    const speed = Number(settings.speed || 1);
    const totalMs = durationOverride ?? Math.round(baseMs * speed);

    if (totalMs <= 0 || settings.flow === 'scrolled') {
      window.__wk = window.__wk || {};
      window.__wk.turnDebug = { effect, totalMs: 0, dir, none: totalMs <= 0, scrolled: settings.flow === 'scrolled' };
      await commitPageFn();
      return true;
    }

    this.clearLiveDrag();
    this.turning = true;
    let outLayer = null;
    let scroller = null;
    let decor = null;
    try {
      scroller = this.host.querySelector('.r-scroller');
      const paper = this.getPaperHex?.() || '#F7F7F2';
      const vpW = this.host.clientWidth || 390;
      const vpH = this.host.clientHeight || 700;
      const isSpread = !!this.host.querySelector('.r-flow.is-spread');

      outLayer = this._cloneLayer(scroller, paper, 'out');
      this.host.appendChild(outLayer);

      await commitPageFn();

      decor = this._prepareDecor(effect, dir, outLayer, scroller, vpW, vpH, paper, { isSpread, touchY });

      window.__wk = window.__wk || {};
      window.__wk.turnDebug = {
        effect,
        totalMs,
        dir,
        hasOutgoing: !!outLayer.isConnected,
        hasIncoming: !!scroller.isConnected,
        staggeredOutCount: decor.outParas?.length || 0,
        staggeredInCount: decor.inParas?.length || 0,
        staggeredSlots: decor.isSpread ? 2 : 1,
        staggeredSlotGap: decor.isSpread ? decor.slotGap : 0,
        spread: isSpread,
        touchY: +Number(decor.touchY).toFixed(3),
      };

      const start = performance.now();
      await new Promise((resolve) => {
        const tick = (now) => {
          try {
            const raw = clamp(startProgress + ((now - start) / totalMs) * (1 - startProgress), 0, 1);
            this._applyProgress(effect, dir, raw, outLayer, scroller, decor, vpW, vpH, (u) => u);
            if (raw < 1) {
              requestAnimationFrame(tick);
            } else {
              resolve();
            }
          } catch {
            resolve();
          }
        };
        this._applyProgress(effect, dir, startProgress, outLayer, scroller, decor, vpW, vpH, (u) => u);
        requestAnimationFrame(tick);
      });
      return true;
    } finally {
      try {
        if (outLayer || decor) this._cleanup(outLayer, scroller, decor);
      } catch {}
      this.turning = false;
    }
  }

  _cloneLayer(scroller, paper, role, flowTransformOverride = null) {
    const layer = document.createElement('div');
    layer.className = `turn-layer turn-layer--${role}`;
    layer.style.background = paper;
    const cloneScroller = scroller.cloneNode(true);
    cloneScroller.style.pointerEvents = 'none';
    cloneScroller.style.transform = '';
    cloneScroller.style.clipPath = '';
    cloneScroller.style.opacity = '';
    if (flowTransformOverride !== null) {
      const cloneFlows = cloneScroller.querySelectorAll('.r-flow');
      const cloneFlow = cloneFlows[0];
      if (cloneFlow) cloneFlow.style.transform = flowTransformOverride;
      // FIX-P2-07：竖排 RTL 双页的预览层同时包含右页真实流与左页克隆，
      // 克隆层需要「目标页 + pageAdvance」的平移，才与真实左右页保持一致。
      const leftFlow = cloneFlows[1];
      if (leftFlow) {
        const match = /translate3d\(\s*(-?(?:\d+\.?\d*|\.\d+))px/.exec(String(flowTransformOverride));
        const tx = (match ? Number(match[1]) || 0 : 0) + (Number(window.__wkVSpread?.pageAdvance) || 0);
        leftFlow.style.transform = `translate3d(${tx}px, 0, 0)`;
      }
    }
    layer.appendChild(cloneScroller);
    return layer;
  }

  _prepareDecor(effect, dir, outLayer, inEl, vpW, vpH, paper, { isSpread = false, touchY = 0.5 } = {}) {
    const decor = {
      shadowEl: null,
      foldEl: null,
      paperCanvas: null,
      outParas: [],
      inParas: [],
      isSpread,
      touchY: clamp(Number(touchY) || 0.5, 0, 1),
    };
    outLayer.style.zIndex = '5';
    inEl.style.zIndex = '3';
    inEl.style.background = paper;
    if (effect === 'fade') {
      outLayer.style.zIndex = '4';
      inEl.style.zIndex = '7';
    }

    if (effect === 'cover') {
      if (dir > 0) {
        inEl.style.zIndex = '8';
        outLayer.style.zIndex = '4';
      } else {
        outLayer.style.zIndex = '8';
        inEl.style.zIndex = '4';
      }
      const shadow = document.createElement('div');
      shadow.className = 'turn-cover-shadow';
      this.host.appendChild(shadow);
      decor.shadowEl = shadow;
    } else if (effect === 'slide') {
      // spec 4.3-2：cover / slide 双向跟手并投射单侧软阴影 width=min(22,.055W)*sin(πp)
      outLayer.style.zIndex = '5';
      inEl.style.zIndex = '4';
      const shadow = document.createElement('div');
      shadow.className = 'turn-slide-shadow';
      this.host.appendChild(shadow);
      decor.shadowEl = shadow;
    } else if (effect === 'paper') {
      outLayer.style.zIndex = '7';
      inEl.style.zIndex = '4';
      if (this._paperFallbackEnabled()) {
        // 低性能/减少动态效果降级：保留原 2D 折缝 + 折边渐变，不创建 Canvas。
        decor.paperFallback = true;
        const fold = document.createElement('div');
        fold.className = 'turn-paper-fold';
        const darkStop = lerpHex(paper, '#000000', 0.15);
        const hiStop = lerpHex(paper, '#FFFFFF', 0.3);
        fold.style.background = `linear-gradient(90deg, ${darkStop} 0%, ${hiStop} 48%, ${paper} 100%)`;
        this.host.appendChild(fold);

        const shadow = document.createElement('div');
        shadow.className = 'turn-paper-shadow';
        this.host.appendChild(shadow);
        decor.foldEl = fold;
        decor.shadowEl = shadow;
      } else {
        decor.paperCanvas = this._createPaperCanvas(vpW, vpH);
        this.host.appendChild(decor.paperCanvas);
        // FIX-P2-04：翻页启动前把「来页」渲染成轻量化离屏位图纹理。
        // 走 Canvas 文本排版快照（同步、无外链/CORS），任何异常都平滑回退纯纸渐变；
        // 背面网格用镜像 UV 采样这张纹理：单页 α = 0.075*lift 淡透墨，双页完整镜像新页。
        // 来页（下一页 / 新跨页）优先；预排邻章层可能整层隐藏（display:none），
        // 此时回退到当前页（可见）做镜像底图，保证背面一定有真实正文透墨。
        decor.paperBack = this._buildPaperTexture({
          root: inEl,
          fallbackRoot: outLayer,
          vpW,
          vpH,
          vertical: this.getSettings?.().writingMode === 'vertical',
          label: dir > 0 ? 'next' : 'prev',
        });
      }
    } else if (effect === 'staggered') {
      outLayer.style.background = paper;
      const outScroller = outLayer.querySelector('.r-scroller');
      if (outScroller) outScroller.style.background = paper;
      const hostRect = this.host.getBoundingClientRect();
      const isVert = this.getSettings().writingMode === 'vertical';
      // P0-07：构造函数已保存 getPageAdvance；双页时 pageAdvance = 单列宽 + gutter。
      const pageAdvance = Math.max(1, Number(this.getPageAdvance?.() || vpW));
      decor.pageAdvance = pageAdvance;
      const slots = isSpread ? 2 : 1;
      // 双页左右相位差：slot 1 滞后约 22% 时间轴（620ms 下 ≈136ms），由时间偏移实现，
      // 不额外起 rAF/setTimeout 动画循环，避免同一帧内左右槽被批次合并。
      decor.slotGap = slots > 1 ? 0.22 : 0;
      const collectVisible = (root, outgoing, stage) => {
        const all = [...root.querySelectorAll('[data-pidx]')];
        const vis = all.filter((el) => {
          const r = el.getBoundingClientRect();
          return (
            r.right > hostRect.left - 8 &&
            r.left < hostRect.right + 8 &&
            r.bottom > hostRect.top - 8 &&
            r.top < hostRect.bottom + 8
          );
        });
        if (!vis.length) {
          if (stage) return [];
          const fallback = root.querySelector('.r-flow');
          return fallback ? [{ el: fallback, rank: 0, slot: 0, within: 0 }] : [];
        }
        const flowEl = root.querySelector('.r-flow');
        const flowCs = flowEl ? getComputedStyle(flowEl) : null;
        if (stage && flowCs) {
          stage.style.fontFamily = flowCs.fontFamily;
          stage.style.fontSize = flowCs.fontSize;
          stage.style.fontWeight = flowCs.fontWeight;
          stage.style.lineHeight = flowCs.lineHeight;
          stage.style.letterSpacing = flowCs.letterSpacing;
          stage.style.color = flowCs.color;
          stage.classList.toggle('is-indent', flowEl.classList.contains('is-indent'));
          stage.classList.toggle('is-justify', flowEl.classList.contains('is-justify'));
        }
        const items = [];
        for (const el of vis) {
          const r = el.getBoundingClientRect();
          // 检查是否完整落在当前可见单栏内；若跨栏/跨页则用 Range 提取可见片段，脱离 CSS Multi-column 约束
          const hasImg = el.classList.contains('r-img-block') || !!el.querySelector('img');
          const fitsSingleSlot =
            !isVert &&
            (hasImg ||
              (r.left >= hostRect.left - 4 &&
                r.right <= hostRect.right + 4 &&
                (!isSpread || r.width <= pageAdvance + 16)));
          if (stage && !isVert) {
            if (fitsSingleSlot) {
              const wrap = document.createElement('div');
              wrap.className = 'turn-stagger-item';
              wrap.style.left = `${(r.left - hostRect.left).toFixed(2)}px`;
              wrap.style.top = `${(r.top - hostRect.top).toFixed(2)}px`;
              wrap.style.width = `${r.width.toFixed(2)}px`;
              wrap.style.height = `${r.height.toFixed(2)}px`;
              const clone = el.cloneNode(true);
              clone.style.margin = '0';
              wrap.appendChild(clone);
              stage.appendChild(wrap);
              const slot = isSpread ? clamp(Math.floor((r.left - hostRect.left + 2) / pageAdvance), 0, slots - 1) : 0;
              const edge = outgoing ? r.top : r.bottom;
              const within = clamp((edge - hostRect.top) / Math.max(1, hostRect.height), 0, 1);
              items.push({ el: wrap, slot, within, rank: (slot + within) / slots });
            } else {
              // 跨栏段落：按栏位分别抽取可见范围
              for (let sIdx = 0; sIdx < slots; sIdx++) {
                const colLeft = hostRect.left + sIdx * pageAdvance;
                const colRight = colLeft + pageAdvance;
                const frag = this._extractVisibleColumnFragment(el, colLeft, colRight, hostRect);
                if (!frag) continue;
                stage.appendChild(frag.wrap);
                const edge = outgoing ? frag.top : frag.bottom;
                const within = clamp((edge - hostRect.top) / Math.max(1, hostRect.height), 0, 1);
                items.push({ el: frag.wrap, slot: sIdx, within, rank: (sIdx + within) / slots });
              }
            }
          } else {
            let slot = 0;
            let within = 0;
            if (isVert) {
              const col = clamp(Math.round((hostRect.right - r.right) / Math.max(1, vpH / 6)), 0, 5);
              within = col / 5;
            } else if (isSpread) {
              slot = clamp(Math.floor((r.left - hostRect.left + 2) / pageAdvance), 0, slots - 1);
              const edge = outgoing ? r.top : r.bottom;
              within = clamp((edge - hostRect.top) / Math.max(1, hostRect.height), 0, 1);
            } else {
              const edge = outgoing ? r.top : r.bottom;
              within = clamp((edge - hostRect.top) / Math.max(1, hostRect.height), 0, 1);
            }
            items.push({ el, slot, within, rank: (slot + within) / slots });
          }
        }
        return items.sort((a, b) => a.rank - b.rank);
      };
      // 0.7.7：仅在非竖排时建立独立绝对定位舞台（脱离 CSS Multi-column，恢复原版段落错峰飞出/飞入且绝不串栏叠字）
      if (!isVert) {
        const stage = document.createElement('div');
        stage.className = 'turn-stagger-stage';
        stage.style.background = paper;
        const outItems = collectVisible(outLayer, true, stage);
        const inItems = collectVisible(inEl, false, stage);
        if (outItems.length && inItems.length) {
          decor.staggerStage = stage;
          decor.outParas = outItems;
          decor.inParas = inItems;
          this.host.appendChild(stage);
        } else {
          // 封面/纯图无 [data-pidx] 页时回退整页容器平移，避免底层 opacity:0 白屏
          stage.remove();
          decor.staggerStage = null;
          decor.outParas = collectVisible(outLayer, true, null);
          decor.inParas = collectVisible(inEl, false, null);
        }
      } else {
        decor.outParas = collectVisible(outLayer, true, null);
        decor.inParas = collectVisible(inEl, false, null);
      }
    }
    return decor;
  }

  _extractVisibleColumnFragment(el, colLeft, colRight, hostRect) {
    try {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const texts = [];
      let n;
      while ((n = walker.nextNode())) {
        if (n.nodeValue && n.nodeValue.length) texts.push(n);
      }
      if (!texts.length) return null;
      const range = document.createRange();
      const keptNodes = [];
      let minL = Infinity,
        minT = Infinity,
        maxR = -Infinity,
        maxB = -Infinity;
      for (const tn of texts) {
        const len = tn.nodeValue.length;
        let firstIn = -1,
          lastIn = -1;
        for (let i = 0; i < len; i++) {
          range.setStart(tn, i);
          range.setEnd(tn, i + 1);
          const cr = range.getBoundingClientRect();
          if (cr.width <= 0 && cr.height <= 0) continue;
          if (
            cr.left >= colLeft - 6 &&
            cr.right <= colRight + 6 &&
            cr.bottom > hostRect.top - 4 &&
            cr.top < hostRect.bottom + 4
          ) {
            if (firstIn === -1) firstIn = i;
            lastIn = i + 1;
            if (cr.left < minL) minL = cr.left;
            if (cr.top < minT) minT = cr.top;
            if (cr.right > maxR) maxR = cr.right;
            if (cr.bottom > maxB) maxB = cr.bottom;
          }
        }
        if (firstIn !== -1) keptNodes.push(tn.nodeValue.slice(firstIn, lastIn));
      }
      if (!keptNodes.length || !Number.isFinite(minL)) return null;
      const wrap = document.createElement('div');
      wrap.className = 'turn-stagger-item';
      wrap.style.left = `${(minL - hostRect.left).toFixed(2)}px`;
      wrap.style.top = `${(minT - hostRect.top).toFixed(2)}px`;
      wrap.style.width = `${Math.max(10, colRight - minL - 4).toFixed(2)}px`;
      const p = document.createElement(el.tagName || 'p');
      p.style.margin = '0';
      p.textContent = keptNodes.join('');
      wrap.appendChild(p);
      return { wrap, top: minT, bottom: maxB };
    } catch {
      return null;
    }
  }

  _applyProgress(effect, dir, raw, outEl, inEl, decor, vpW, vpH, curveFn = easeOutCubic) {
    const t = curveFn(raw);
    if (effect === 'fade') {
      // spec 4.3-2：底层页面始终 opacity=1 不透明，仅顶层（front）带不透明纸底做 0↔1 淡入。
      // 修复旧实现 out=1-t / in=t 中段两层都半透明、露出底纸发虚的问题。
      outEl.style.opacity = '1';
      inEl.style.opacity = String(t);
      inEl.style.background = this.getPaperHex?.() || '#F7F7F2';
      return;
    }

    if (effect === 'slide') {
      outEl.style.transform = `translate3d(${(-dir * vpW * t).toFixed(2)}px, 0, 0)`;
      inEl.style.transform = `translate3d(${(dir * vpW * (1 - t)).toFixed(2)}px, 0, 0)`;
      if (decor.shadowEl) {
        const sinP = Math.sin(Math.PI * clamp(raw, 0, 1));
        const sw = Math.min(22, 0.055 * vpW) * sinP;
        const sa = 0.16 * sinP;
        const edge = dir > 0 ? vpW * (1 - t) : vpW * t;
        decor.shadowEl.style.left = `${edge - sw}px`;
        decor.shadowEl.style.width = `${sw}px`;
        decor.shadowEl.style.background =
          dir > 0
            ? `linear-gradient(90deg, transparent, rgba(0,0,0,${sa.toFixed(3)}))`
            : `linear-gradient(90deg, rgba(0,0,0,${sa.toFixed(3)}), transparent)`;
      }
      return;
    }

    if (effect === 'cover') {
      const sinP = Math.sin(Math.PI * clamp(raw, 0, 1));
      const sw = Math.min(22, 0.055 * vpW) * sinP;
      const sa = 0.16 * sinP;
      if (dir > 0) {
        outEl.style.transform = 'none';
        const left = vpW * (1 - t);
        inEl.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0)`;
        if (decor.shadowEl) {
          decor.shadowEl.style.left = `${left - sw}px`;
          decor.shadowEl.style.width = `${sw}px`;
          decor.shadowEl.style.background = `linear-gradient(90deg, transparent, rgba(0,0,0,${sa.toFixed(3)}))`;
        }
      } else {
        inEl.style.transform = 'none';
        const tx = vpW * t;
        outEl.style.transform = `translate3d(${tx.toFixed(2)}px, 0, 0)`;
        if (decor.shadowEl) {
          decor.shadowEl.style.left = `${tx - sw}px`;
          decor.shadowEl.style.width = `${sw}px`;
          decor.shadowEl.style.background = `linear-gradient(90deg, transparent, rgba(0,0,0,${sa.toFixed(3)}))`;
        }
      }
      return;
    }

    if (effect === 'paper') {
      // P0-07：paper 卷页每帧从当前目标 touchY 取（拖拽中的 activeDrag / 本次 runTurn），
      // 不再沿用 _prepareDecor 创建时的旧值。
      decor.touchY = this._currentPaperTouchY(decor);
      const g = this._paperGeometry(dir, t, vpW, vpH, decor);
      outEl.style.transform = 'none';
      inEl.style.transform = 'none';
      inEl.style.clipPath = '';

      if (decor.paperFallback || !decor.paperCanvas) {
        // 降级路径：沿用现有 2D 折缝，只保留直边 + 折边渐变，保证低端设备不建 Canvas。
        const sinP = g.sinP;
        const edge = g.edge;
        const bend = g.sign * g.bendAmp;
        const foldW = g.foldW;
        const shW = g.shadowW;
        if (g.sign > 0) {
          outEl.style.clipPath = `polygon(0px 0px, ${edge}px 0px, ${clamp(edge + bend * 0.5, 0, vpW)}px ${vpH * 0.5}px, ${edge}px ${vpH}px, 0px ${vpH}px)`;
        } else {
          outEl.style.clipPath = `polygon(${edge}px 0px, ${vpW}px 0px, ${vpW}px ${vpH}px, ${edge}px ${vpH}px, ${clamp(edge + bend * 0.5, 0, vpW)}px ${vpH * 0.5}px)`;
        }
        if (decor.foldEl) {
          decor.foldEl.style.left = `${clamp(edge - foldW * 0.5, 0, vpW)}px`;
          decor.foldEl.style.width = `${Math.max(0, foldW)}px`;
          decor.foldEl.style.opacity = String(sinP);
        }
        if (decor.shadowEl) {
          decor.shadowEl.style.left = `${clamp(edge + foldW * 0.4, 0, vpW)}px`;
          decor.shadowEl.style.width = `${Math.max(0, shW)}px`;
          decor.shadowEl.style.background = `linear-gradient(90deg, rgba(0,0,0,${(0.2 * sinP).toFixed(3)}), transparent)`;
        }
        this._paperDebug(g, false, 0);
        return;
      }

      // 曲线折缝：DOM 内容按 32 段曲线裁切，Canvas 逐条带绘制背面纸、法线明暗与页缘投影。
      const clip = this._paperClipPolygon(g);
      outEl.style.clipPath = clip;
      outEl.style.webkitClipPath = clip;
      this._drawPaperCanvas(decor.paperCanvas, g, this.getPaperHex?.() || '#F7F7F2', decor.paperBack);
      this._paperDebug(g, true, PAPER_BACK_STRIPS, decor.paperBack);
      return;
    }

    if (effect === 'staggered') {
      const slots = decor.isSpread ? 2 : 1;
      const isLiveDrag = !!decor.isLiveDrag;
      const slotGap = isLiveDrag ? 0 : decor.isSpread ? Number(decor.slotGap || 0.22) : 0;
      const slotTx = [0, 0];
      const slotU = [-1, -1];
      const slotStart = [null, null];

      if (decor.staggerStage) {
        // 0.7.7：独立绝对定位舞台遮住底层，恢复原汁原味的段落波浪错峰飞出/飞入！
        outEl.style.opacity = '0';
        inEl.style.opacity = '0';
        decor.staggerStage.style.opacity = '1';
        const applyStageList = (list, isOut) => {
          list.forEach((item) => {
            const el = item.el;
            const slot = clamp(Number(item.slot || 0), 0, slots - 1);
            const within = clamp(Number(item.within ?? item.rank ?? 0), 0, 1);
            let start;
            let span;
            if (isLiveDrag) {
              // 跟手拖拽：轻微段落错峰，且同高度出/入同相位（绝不叠字）
              start = 0.08 * within;
              span = 0.92;
            } else if (slots > 1) {
              // 双页接力：按翻页方向（下一页左栏先走、上一页右栏先走），出页退净后再进新页，保留波浪且 0% 叠字
              const outOrder = dir > 0 ? slot : slots - 1 - slot;
              const inOrder = dir > 0 ? slot : slots - 1 - slot;
              start = (isOut ? 0 : 0.42) + (isOut ? outOrder : inOrder) * 0.09 + within * 0.08;
              span = isOut ? 0.34 : 0.4;
            } else {
              // 单页波浪接力：同高度出/入同相位（out_right === in_left），永远隔开整屏宽度 vpW
              start = 0.02 + 0.16 * within;
              span = 0.82;
            }
            if (slotStart[slot] == null || start < slotStart[slot]) slotStart[slot] = start;
            const u = easeInOutSine((raw - start) / span);
            const tx = isOut ? -dir * vpW * u : dir * vpW * (1 - u);
            el.style.transform = `translate3d(${tx.toFixed(2)}px, 0, 0)`;
            if (!isLiveDrag) {
              el.style.opacity = isOut ? (1 - u * 0.85).toFixed(3) : (0.15 + u * 0.85).toFixed(3);
            } else {
              el.style.opacity = '1';
            }
            slotTx[slot] = tx;
            if (isOut) slotU[slot] = Math.max(slotU[slot], u);
          });
        };
        applyStageList(decor.outParas, true);
        applyStageList(decor.inParas, false);
      } else {
        outEl.style.opacity = '1';
        inEl.style.opacity = '1';
        outEl.style.transform = `translate3d(${(-dir * vpW * t).toFixed(2)}px, 0, 0)`;
        inEl.style.transform = `translate3d(${(dir * vpW * (1 - t)).toFixed(2)}px, 0, 0)`;
      }
      if (decor.isSpread) {
        const start0 = slotStart[0] == null ? 0 : slotStart[0];
        const start1 = slotStart[1] == null ? slotGap : slotStart[1];
        window.__wk = window.__wk || {};
        window.__wk.turnDebug = window.__wk.turnDebug || {};
        window.__wk.turnDebug.staggerFrame = {
          raw: +Number(raw).toFixed(3),
          slots,
          slotGap,
          slotStart0: +Number(start0).toFixed(3),
          slotStart1: +Number(start1).toFixed(3),
          slotLag: +Number(start1 - start0).toFixed(3),
          u0: +Number(Math.max(0, slotU[0])).toFixed(3),
          u1: +Number(Math.max(0, slotU[1])).toFixed(3),
          tx0: +Number(slotTx[0] || 0).toFixed(2),
          tx1: +Number(slotTx[1] || 0).toFixed(2),
          slot1Lagging: start1 > start0 + 0.02 || slotU[1] + 0.02 < slotU[0],
        };
      }
    }
  }

  /**
   * 纸页几何：折缝 edge 随进度横移，bend/fold/shadow 用 sin(πt) 包络，
   * 与 ReaderSheetMotion 的 paper 常量一致；曲线由 32 段折线逼近。
   * - 单页：围绕左/右页缘翻卷；
   * - 双页：围绕中央书脊轴（_hinge）翻开，只卷当前页那一半（spec 4.3-2）；
   * - touchY：页角随手指纵坐标卷起，峰值曲率锁定在手指高度。
   */
  _paperGeometry(dir, progress, vpW, vpH, decor = {}) {
    const t = clamp(progress, 0, 1);
    const sinP = Math.sin(Math.PI * t);
    const sign = dir > 0 ? 1 : -1;
    const spread = !!decor.isSpread;
    const hinge = spread ? vpW / 2 : 0;
    let edge;
    if (spread) {
      // 右页（dir>0）从右缘扫向书脊；左页（dir<0）从左缘扫向书脊
      edge = dir > 0 ? hinge + (vpW - hinge) * (1 - t) : hinge * (1 - t);
    } else {
      edge = dir > 0 ? vpW * (1 - t) : vpW * t;
    }
    return {
      t,
      sinP,
      sign,
      edge,
      hinge,
      spread,
      touchY: clamp(Number(decor.touchY ?? 0.5), 0, 1),
      bendAmp: Math.min(24, 0.045 * vpW) * sinP,
      foldW: Math.min(28, 0.065 * vpW) * sinP,
      shadowW: Math.min(26, 0.07 * vpW) * sinP,
      lift: sinP,
      w: vpW,
      h: vpH,
    };
  }

  _paperCurveX(g, y, offset = 0) {
    const yn = clamp(y / Math.max(1, g.h), 0, 1);
    // 手指高度处曲率最大：高斯包络让页角随 touchY 高低卷起
    const bump = 0.68 + 0.55 * Math.exp(-Math.pow((yn - g.touchY) / 0.38, 2));
    return g.edge + offset + g.sign * g.bendAmp * bump * Math.sin(Math.PI * yn);
  }

  _paperEdgePoints(g, offset = 0, steps = PAPER_EDGE_SEGMENTS) {
    const pts = [];
    for (let i = 0; i <= steps; i += 1) {
      const y = (g.h * i) / steps;
      pts.push([this._paperCurveX(g, y, offset), y]);
    }
    return pts;
  }

  _paperClipPolygon(g) {
    const inner = this._paperEdgePoints(g, 0);
    const pts = g.sign > 0 ? [[0, 0], ...inner, [0, g.h]] : [...inner, [g.w, g.h], [g.w, 0]];
    return `polygon(${pts.map(([x, y]) => `${x.toFixed(1)}px ${y.toFixed(1)}px`).join(', ')})`;
  }

  /** 当前 paper 卷页目标点：拖拽优先，其次本次 runTurn，最后退回装饰层旧值。 */
  _currentPaperTouchY(decor = {}) {
    const live = Number(this.activeDrag?.touchY);
    if (Number.isFinite(live)) return clamp(live, 0, 1);
    const turn = Number(this.turnTouchY);
    if (Number.isFinite(turn)) return clamp(turn, 0, 1);
    return clamp(Number(decor.touchY ?? 0.5), 0, 1);
  }

  _paperFallbackEnabled() {
    const mode = this.getMotionMode?.() || {};
    return (
      !!mode.paperFallback ||
      typeof Path2D !== 'function' ||
      document.documentElement.classList.contains('wk-reduce-motion')
    );
  }

  _createPaperCanvas(vpW, vpH) {
    const canvas = document.createElement('canvas');
    canvas.className = 'turn-paper-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(vpW * dpr));
    canvas.height = Math.max(1, Math.round(vpH * dpr));
    canvas.style.width = `${vpW}px`;
    canvas.style.height = `${vpH}px`;
    return canvas;
  }

  _drawPaperCanvas(canvas, g, paper, paperBack = null) {
    const ctx = canvas?.getContext?.('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const wantW = Math.max(1, Math.round(g.w * dpr));
    const wantH = Math.max(1, Math.round(g.h * dpr));
    if (canvas.width !== wantW || canvas.height !== wantH) {
      canvas.width = wantW;
      canvas.height = wantH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.w, g.h);
    if (g.lift < 0.001 || g.foldW < 0.05) return;

    const inner = this._paperEdgePoints(g, 0);
    const outer = this._paperEdgePoints(g, g.sign * g.foldW);
    const back = new Path2D();
    back.moveTo(inner[0][0], inner[0][1]);
    for (let i = 1; i < inner.length; i += 1) back.lineTo(inner[i][0], inner[i][1]);
    for (let i = outer.length - 1; i >= 0; i -= 1) back.lineTo(outer[i][0], outer[i][1]);
    back.closePath();

    // 页缘投射阴影：blur=3+lift*5，alpha=.20*lift，落在下方来页上。
    ctx.save();
    ctx.shadowColor = `rgba(0,0,0,${(0.2 * g.lift).toFixed(3)})`;
    ctx.shadowBlur = 3 + g.lift * 5;
    ctx.shadowOffsetX = g.sign * 2;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = paper;
    ctx.fill(back);
    ctx.restore();

    // 背面纸张：3 段色停 [paper→黑 15%, paper→白 30%, paper]，沿折缝→外缘方向。
    const darkPaper = luminance(paper) < 0.2;
    const stops = [mixRgb(paper, '#000000', 0.15), mixRgb(paper, '#FFFFFF', darkPaper ? 0.14 : 0.3), rgbOf(paper)];
    const grad = ctx.createLinearGradient(g.edge, 0, g.edge + g.sign * Math.max(0.01, g.foldW), 0);
    grad.addColorStop(0, rgba(stops[0], 1));
    grad.addColorStop(0.48, rgba(stops[1], 1));
    grad.addColorStop(1, rgba(stops[2], 1));
    ctx.fillStyle = grad;
    ctx.fill(back);

    // FIX-P2-04：背面镜像透墨（单页 α=0.075*lift 淡透墨 / 双页完整镜像新页内容）。
    const backInk = this._drawPaperBackTexture(ctx, back, g, paperBack);
    g.backInk = backInk;

    // 按曲面法线逐条带压暗：(1-|normal|)*.18*lift，normal 沿折曲宽度从 1 到 -1。
    const stripCount = PAPER_BACK_STRIPS;
    for (let i = 0; i < stripCount; i += 1) {
      const u0 = i / stripCount;
      const u1 = (i + 1) / stripCount;
      const normal = Math.cos(Math.PI * (u0 + u1) * 0.5);
      const shade = (1 - Math.abs(normal)) * 0.18 * g.lift;
      if (shade < 0.001) continue;
      const x0i = this._paperCurveX(g, 0, g.sign * g.foldW * u0);
      const x1i = this._paperCurveX(g, 0, g.sign * g.foldW * u1);
      const x0b = this._paperCurveX(g, g.h, g.sign * g.foldW * u0);
      const x1b = this._paperCurveX(g, g.h, g.sign * g.foldW * u1);
      ctx.beginPath();
      ctx.moveTo(x0i, 0);
      ctx.lineTo(x1i, 0);
      ctx.lineTo(x1b, g.h);
      ctx.lineTo(x0b, g.h);
      ctx.closePath();
      ctx.fillStyle = `rgba(0,0,0,${shade.toFixed(3)})`;
      ctx.fill();
    }

    // 折缝内侧的柔和暗部，让正文在贴近折面时自然退后。
    const frontShadeW = Math.min(20, Math.max(6, g.foldW * 0.8));
    const frontGrad = ctx.createLinearGradient(g.edge, 0, g.edge - g.sign * frontShadeW, 0);
    frontGrad.addColorStop(0, `rgba(0,0,0,${(0.1 * g.lift).toFixed(3)})`);
    frontGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = frontGrad;
    ctx.fillRect(Math.min(g.edge, g.edge - g.sign * frontShadeW), 0, frontShadeW, g.h);

    // 折缝亮线与外缘高光。
    ctx.beginPath();
    ctx.moveTo(inner[0][0], inner[0][1]);
    for (let i = 1; i < inner.length; i += 1) ctx.lineTo(inner[i][0], inner[i][1]);
    ctx.strokeStyle = `rgba(0,0,0,${(0.1 * g.lift).toFixed(3)})`;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(outer[0][0], outer[0][1]);
    for (let i = 1; i < outer.length; i += 1) ctx.lineTo(outer[i][0], outer[i][1]);
    ctx.strokeStyle = `rgba(255,255,255,${(0.2 * g.lift).toFixed(3)})`;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  /**
   * FIX-P2-04：来页离屏纹理（Canvas 文本排版快照）。
   * 只采屏内可见块，按每块真实 computed font / 行高 / 对齐手工断行绘制；
   * 图片块直接 drawImage（blob: 同源，不会被标记为 tainted）。
   * 任何一步失败都返回 { canvas:null, mode:'gradient' } 由调用方回退纯纸渐变。
   */
  _buildPaperTexture({ root, fallbackRoot = null, vpW, vpH, vertical = false, label = 'next' } = {}) {
    const first = this._buildPaperTextureFrom(root, { vpW, vpH, vertical, label, source: 'incoming' });
    if (first && first.canvas) return first;
    if (fallbackRoot) {
      const second = this._buildPaperTextureFrom(fallbackRoot, { vpW, vpH, vertical, label, source: 'outgoing' });
      if (second && second.canvas) return second;
      if (second) second.source = 'outgoing';
      return second || first;
    }
    return first;
  }

  _buildPaperTextureFrom(root, { vpW, vpH, vertical = false, label = 'next', source = 'incoming' } = {}) {
    const started = performance.now();
    const info = {
      mode: 'gradient',
      label,
      source,
      blocks: 0,
      images: 0,
      lines: 0,
      ms: 0,
      w: vpW,
      h: vpH,
      nonUniform: 0,
      dpr: 1,
    };
    const finish = (canvas) => {
      info.ms = +(performance.now() - started).toFixed(2);
      return { canvas, ...info };
    };
    if (!root || typeof document === 'undefined' || typeof CanvasRenderingContext2D === 'undefined')
      return finish(null);
    let hostRect;
    try {
      hostRect = this.host.getBoundingClientRect();
    } catch {
      return finish(null);
    }
    if (!hostRect || !hostRect.width) return finish(null);
    // 纹理坐标系：以「来页根节点」自身矩形为参考系（跨章预览层可能整体被平移，
    // 用 viewport 坐标会全部落空），这样离屏快照与预览层位置解耦。
    let refRect = hostRect;
    try {
      const own = root.getBoundingClientRect?.();
      if (own && own.width > 10 && own.height > 10) refRect = own;
    } catch {
      refRect = hostRect;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    info.dpr = dpr;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vpW * dpr));
    canvas.height = Math.max(1, Math.round(vpH * dpr));
    const ctx = canvas.getContext('2d');
    if (!ctx) return finish(null);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vpW, vpH);
    ctx.textBaseline = 'middle';

    const wrap = (text, maxWidth, font) => {
      ctx.font = font;
      const lines = [];
      let line = '';
      for (const ch of text) {
        if (ch === '\n') {
          lines.push(line);
          line = '';
          continue;
        }
        const probe = line + ch;
        if (line && ctx.measureText(probe).width > maxWidth) {
          lines.push(line);
          line = ch;
        } else {
          line = probe;
        }
      }
      if (line) lines.push(line);
      return lines;
    };

    const nodes = [...root.querySelectorAll('[data-pidx]')];
    info.rootBlocks = nodes.length;
    info.host = { w: Math.round(hostRect.width), h: Math.round(hostRect.height) };
    info.ref = {
      left: Math.round(refRect.left),
      top: Math.round(refRect.top),
      w: Math.round(refRect.width),
      h: Math.round(refRect.height),
    };
    let inView = 0;
    let drawnBlocks = 0;
    let drawnImages = 0;
    let drawnLines = 0;
    const skipped = { size: 0, out: 0, hidden: 0, empty: 0 };
    // 先收集「有尺寸且未隐藏」的块；若参考系交集为空（预排邻章层可能整体平移/隐藏），
    // 退化为「以最小 left/top 为原点」的整页快照，保证图上一定有正文。
    const measured = [];
    for (const el of nodes) {
      let rect;
      try {
        rect = el.getBoundingClientRect();
      } catch {
        skipped.size += 1;
        continue;
      }
      if (!(rect.width > 2 && rect.height > 2)) {
        skipped.size += 1;
        continue;
      }
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) {
        skipped.hidden += 1;
        continue;
      }
      measured.push({ el, rect, cs });
    }
    let originX = refRect.left;
    let originY = refRect.top;
    const inRef = measured.filter(
      (m) =>
        !(
          m.rect.right < refRect.left - 4 ||
          m.rect.left > refRect.right + 4 ||
          m.rect.bottom < refRect.top - 4 ||
          m.rect.top > refRect.bottom + 4
        )
    );
    const clipped = [];
    if (inRef.length) {
      clipped.push(...inRef);
    } else if (measured.length) {
      originX = Math.min(...measured.map((m) => m.rect.left));
      originY = Math.min(...measured.map((m) => m.rect.top));
      clipped.push(...measured);
    }
    skipped.out = measured.length - clipped.length;
    info.skipped = skipped;

    for (const item of clipped) {
      const { el, rect, cs } = item;
      inView += 1;
      const isImg = el.classList.contains('r-img-block') || !!el.querySelector('img');
      const localX = rect.left - originX;
      const localY = rect.top - originY;
      if (isImg) {
        const img = el.querySelector('img');
        try {
          if (img && img.complete && img.naturalWidth) {
            const scale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
            const dw = img.naturalWidth * scale;
            const dh = img.naturalHeight * scale;
            ctx.drawImage(img, localX + (rect.width - dw) / 2, localY + (rect.height - dh) / 2, dw, dh);
          } else {
            ctx.fillStyle = 'rgba(90,96,104,0.28)';
            ctx.fillRect(localX + 4, localY + 4, Math.max(0, rect.width - 8), Math.max(0, rect.height - 8));
          }
          drawnImages += 1;
        } catch {
          /* 跨源图片或解码失败：留空，不影响其余块 */
        }
        continue;
      }
      const text = String(el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      const fontSize = parseFloat(cs.fontSize) || 17;
      const lineHeight = parseFloat(cs.lineHeight) || fontSize * 1.72;
      const weight = cs.fontWeight || '400';
      const family = cs.fontFamily || 'serif';
      const font = `${weight} ${fontSize}px ${family}`;
      ctx.font = font;
      ctx.fillStyle = cs.color && cs.color !== 'rgba(0, 0, 0, 0)' ? cs.color : 'rgba(32,34,38,0.88)';
      const padL = parseFloat(cs.paddingLeft) || 0;
      const padR = parseFloat(cs.paddingRight) || 0;
      const padT = parseFloat(cs.paddingTop) || 0;
      if (vertical) {
        const colW = Math.max(fontSize * 1.02, lineHeight);
        const cols = Math.max(1, Math.floor((rect.width - padL - padR) / colW));
        const rows = Math.max(1, Math.floor((rect.height - padT) / fontSize));
        const chars = [...text];
        for (let c = 0; c < cols && c * rows < chars.length; c += 1) {
          const cx = localX + rect.width - padR - (c + 0.5) * colW;
          for (let rIdx = 0; rIdx < rows; rIdx += 1) {
            const ch = chars[c * rows + rIdx];
            if (!ch) break;
            const cy = localY + padT + (rIdx + 0.5) * fontSize;
            ctx.fillText(ch, cx - fontSize * 0.42, cy);
            drawnLines += 1;
          }
        }
      } else {
        const maxW = Math.max(8, rect.width - padL - padR);
        const lines = wrap(text, maxW, font);
        const align = String(cs.textAlign || 'start');
        for (let i = 0; i < lines.length; i += 1) {
          const ly = localY + padT + (i + 0.5) * lineHeight;
          if (ly > localY + rect.height + lineHeight) break;
          if (ly < localY - lineHeight) continue;
          let lx = localX + padL;
          if (align === 'center') lx = localX + padL + (maxW - ctx.measureText(lines[i]).width) / 2;
          else if (align === 'right' || align === 'end') lx = localX + padL + maxW - ctx.measureText(lines[i]).width;
          ctx.fillText(lines[i], lx, ly);
          drawnLines += 1;
        }
      }
      drawnBlocks += 1;
      if (drawnBlocks >= 220) break;
    }
    if (!drawnBlocks && !drawnImages) return finish(null);
    info.blocks = drawnBlocks;
    info.inView = inView;
    info.images = drawnImages;
    info.lines = drawnLines;
    info.mode = 'canvas-text';
    // 采样非均匀度：背面要能看出「透墨」而不是纯色块。
    try {
      const sx = canvas.width;
      const sy = canvas.height;
      const strip = ctx.getImageData(0, 0, sx, sy).data;
      let sum = 0;
      let sumSq = 0;
      let count = 0;
      const stepPx = Math.max(1, Math.floor(Math.sqrt((sx * sy) / 4096)));
      for (let y = 0; y < sy; y += stepPx) {
        for (let x = 0; x < sx; x += stepPx) {
          const a = strip[(y * sx + x) * 4 + 3];
          sum += a;
          sumSq += a * a;
          count += 1;
        }
      }
      const mean = count ? sum / count : 0;
      const variance = count ? Math.max(0, sumSq / count - mean * mean) : 0;
      info.nonUniform = +Math.sqrt(variance).toFixed(2);
      info.meanAlpha = +mean.toFixed(2);
    } catch {
      info.nonUniform = 0;
    }
    return finish(canvas);
  }

  /** 背面镜像透墨：按折缝 x=edge 做水平镜像 UV 采样，再叠在纸色渐变之上。 */
  _drawPaperBackTexture(ctx, backPath, g, paperBack) {
    const canvas = paperBack?.canvas;
    if (!canvas || !canvas.width) return false;
    const lift = clamp(Number(g.lift) || 0, 0, 1);
    if (lift <= 0.001) return false;
    const alpha = g.spread ? 0.94 : 0.075 * lift;
    if (alpha <= 0.0005) return false;
    ctx.save();
    ctx.beginPath();
    ctx.clip(backPath);
    ctx.globalAlpha = alpha;
    // 镜像：屏幕 x = 2*edge - 纹理 x（折缝即镜像轴）
    ctx.translate(2 * g.edge, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(canvas, 0, 0, g.w, g.h);
    ctx.restore();
    return true;
  }

  _paperDebug(g, hasCanvas, strips, paperBack = null) {
    window.__wk = window.__wk || {};
    window.__wk.turnDebug = window.__wk.turnDebug || {};
    const info = {
      meshRows: PAPER_EDGE_SEGMENTS,
      backStrips: strips,
      hasCanvas,
      fallback: !hasCanvas,
      spread: !!g.spread,
      hinge: +(g.hinge || 0).toFixed(2),
      touchY: +(g.touchY ?? 0.5).toFixed(3),
      edge: +g.edge.toFixed(2),
      bend: +(g.sign * g.bendAmp).toFixed(2),
      fold: +g.foldW.toFixed(2),
      lift: +g.lift.toFixed(3),
      backInk: !!g.backInk,
      // FIX-P2-04：背面镜像透墨证据（纹理模式 / 不透明度 / 非均匀度）
      backTexture: paperBack
        ? {
            mode: paperBack.mode,
            alpha: +(paperBack.spreadAlpha ?? (g.spread ? 0.94 : 0.075 * g.lift)).toFixed(4),
            mirrored: true,
            blocks: paperBack.blocks,
            images: paperBack.images,
            lines: paperBack.lines,
            rootBlocks: paperBack.rootBlocks,
            inView: paperBack.inView,
            host: paperBack.host,
            ms: paperBack.ms,
            nonUniform: paperBack.nonUniform,
          }
        : null,
      backAlpha: +(g.spread ? 0.94 : 0.075 * g.lift).toFixed(4),
    };
    window.__wk.turnDebug.paper = info;
    if (this.activeDrag) {
      window.__wk.liveDragDebug = window.__wk.liveDragDebug || {};
      window.__wk.liveDragDebug.paper = info;
    }
  }

  _cleanup(outLayer, inEl, decor) {
    outLayer?.remove();
    decor?.shadowEl?.remove();
    decor?.foldEl?.remove();
    decor?.paperCanvas?.remove();
    decor?.staggerStage?.remove();
    this.host
      ?.querySelectorAll(
        '.turn-layer, .turn-preview-layer, .turn-stagger-stage, .turn-paper-canvas, .turn-cover-shadow, .turn-slide-shadow, .turn-paper-fold, .turn-paper-shadow'
      )
      .forEach((el) => el.remove());
    if (inEl) {
      inEl.style.zIndex = '';
      inEl.style.transform = '';
      inEl.style.opacity = '';
      inEl.style.background = '';
      inEl.style.clipPath = '';
      inEl.style.webkitClipPath = '';
      if (inEl.classList?.contains('is-paginated') && inEl.classList?.contains('is-horizontal')) {
        inEl.scrollLeft = 0;
        inEl.scrollTop = 0;
      }
    }
    decor?.inParas?.forEach((item) => {
      const el = item?.el || item;
      if (el?.style) {
        el.style.transform = '';
        el.style.opacity = '';
      }
    });
  }

  /* ---------------- 真·双层实时跟手拖拽与平滑续播/回弹 ---------------- */

  startLiveDrag() {
    if (this.turning) return;
    if (this._dragAnimRaf) cancelAnimationFrame(this._dragAnimRaf);
    this._dragAnimRaf = 0;
    this.clearLiveDrag();
    const scroller = this.host.querySelector('.r-scroller');
    if (!scroller) return;
    scroller.style.transition = 'none';
    this.activeDrag = {
      scroller,
      previewLayer: null,
      decor: null,
      dir: 0,
      raw: 0,
      boundaryHit: false,
    };
  }

  _ensurePreviewForDir(dir, engine) {
    const drag = this.activeDrag;
    if (!drag || drag.dir === dir) return;
    this._teardownPreview(drag);
    drag.dir = dir;

    const effect = this.getSettings().effect || 'staggered';
    if (!['slide', 'cover', 'paper', 'fade', 'staggered'].includes(effect)) return;

    const paper = this.getPaperHex?.() || '#F7F7F2';
    const vpW = this.host.clientWidth || 390;
    const vpH = this.host.clientHeight || 700;
    const isSpread = !!this.host.querySelector('.r-flow.is-spread');
    let preview = null;
    let inScroller = null;
    let crossChapter = false;

    if (engine?.canStepInChapter?.(dir)) {
      const nextTransform = engine.getFlowTransformForPage(engine.pageIndex + dir);
      preview = this._cloneLayer(drag.scroller, paper, 'preview', nextTransform);
      preview.classList.add('turn-preview-layer');
      this.host.appendChild(preview);
      inScroller = preview.querySelector('.r-scroller') || preview;
    } else {
      // 跨章三槽：直接拉出上一章末页 / 下一章首页（引擎已预排好的邻章预览层）
      const neighbor = engine?.getNeighborPreview?.(dir);
      if (!neighbor) return;
      preview = neighbor.el;
      preview.classList.add('turn-preview-layer');
      this.host.appendChild(preview);
      inScroller = preview.querySelector('.r-scroller') || preview;
      crossChapter = true;
    }

    // 0.7.6：live drag 时把外层 preview 容器直接作为 inEl 驱动（避免外层 .turn-preview-layer 纸底遮住内层位移后的空隙）
    preview.style.background = paper;
    drag.previewLayer = preview;
    drag.inScroller = preview;
    drag.crossChapter = crossChapter;
    drag.decor = this._prepareDecor(effect, dir, drag.scroller, inScroller, vpW, vpH, paper, {
      isSpread,
      touchY: drag.touchY,
    });
    if (drag.decor) drag.decor.isLiveDrag = true;
  }

  _teardownPreview(drag) {
    if (!drag) return;
    drag.previewLayer?.remove();
    drag.decor?.shadowEl?.remove();
    drag.decor?.foldEl?.remove();
    drag.decor?.paperCanvas?.remove();
    drag.decor?.staggerStage?.remove();
    drag.previewLayer = null;
    drag.inScroller = null;
    drag.crossChapter = false;
    drag.decor = null;
    if (drag.scroller) {
      drag.scroller.style.zIndex = '';
      drag.scroller.style.transform = '';
      drag.scroller.style.clipPath = '';
      drag.scroller.style.webkitClipPath = '';
      drag.scroller.style.opacity = '';
      drag.scroller.style.boxShadow = '';
    }
  }

  updateLiveDrag(
    dx,
    vpWidth,
    { dir = 1, canTurn = true, engine = null, onBoundary = null, touchY = 0.5, touchX = 0.5, velocity = 0 } = {}
  ) {
    const drag = this.activeDrag;
    if (!drag || this.turning) return;
    const { scroller } = drag;
    const effect = this.getSettings().effect || 'staggered';
    const vpH = this.host.clientHeight || 700;
    drag.touchY = clamp(Number(touchY) || 0.5, 0, 1);
    this.turnTouchY = drag.touchY;
    // FIX-P2-04：跟手速度随每帧更新，松手时交给弹簧做初速度。
    if (Number.isFinite(Number(velocity))) drag.velocity = Number(velocity);

    if (!canTurn) {
      this._teardownPreview(drag);
      drag.dir = 0;
      drag.raw = 0;
      scroller.style.transform = `translate3d(${(dx * 0.22).toFixed(1)}px, 0, 0)`;
      if (!drag.boundaryHit && Math.abs(dx) > 16) {
        drag.boundaryHit = true;
        onBoundary?.();
      }
      return;
    }

    this._ensurePreviewForDir(dir, engine);
    if (drag.decor) drag.decor.touchY = drag.touchY;
    const raw = clamp(Math.abs(dx) / Math.max(1, vpWidth), 0, 0.94);
    drag.raw = raw;

    window.__wk = window.__wk || {};
    window.__wk.liveDragDebug = {
      effect,
      dir,
      raw: +raw.toFixed(3),
      hasPreviewLayer: !!drag.previewLayer?.isConnected,
      crossChapter: !!drag.crossChapter,
      touchY: +drag.touchY.toFixed(3),
      touchX: +clamp(Number(touchX) || 0.5, 0, 1).toFixed(3),
      spread: !!this.host.querySelector('.r-flow.is-spread'),
    };

    if (drag.previewLayer && drag.decor) {
      this._applyProgress(
        effect,
        dir,
        raw,
        scroller,
        drag.inScroller || drag.previewLayer,
        drag.decor,
        vpWidth,
        vpH,
        (u) => u
      );
    } else {
      const shift = clamp(dx * 0.36, -vpWidth * 0.85, vpWidth * 0.85);
      scroller.style.transform = `translate3d(${shift.toFixed(1)}px, 0, 0)`;
    }
  }

  /** 松手提交：若有双层实时预览则直接续播至 1.0 并切页；否则走 runTurn */
  async finishLiveDrag(commit, dir, dx, vpWidth, commitPageFn, runFallbackTurnFn, releaseVelocity = 0) {
    const drag = this.activeDrag;
    if (!drag) return false;
    const effect = this.getSettings().effect || 'staggered';

    if (!commit) {
      return this.cancelLiveDrag(releaseVelocity);
    }

    window.__wk = window.__wk || {};
    window.__wk.liveReleaseStart = {
      commit: !!commit,
      hasPreview: !!drag.previewLayer,
      hasDecor: !!drag.decor,
      raw: +Number(drag.raw || 0).toFixed(3),
    };
    if (drag.previewLayer && drag.decor) {
      this.turning = true;
      const startRaw = drag.raw;
      const baseMs = TURN_DURATIONS[effect] ?? 340;
      const speed = Number(this.getSettings().speed || 1);
      const vpW = Math.max(1, Number(vpWidth) || this.host.clientWidth || 390);
      const vpH = this.host.clientHeight || 700;
      const start = performance.now();
      const snap = this._snapForLiveDrag({
        from: startRaw,
        to: 1,
        dir,
        dx,
        vpWidth: vpW,
        releaseVelocity,
        baseMs,
        speed,
      });
      const timing = { startRaw: +startRaw.toFixed(3), totalMs: 0, start, animEnd: 0, commitEnd: 0, spring: null };

      try {
        const reason = await new Promise((resolve) => {
          this._dragResolve = resolve;
          const finish = (tag = 'done') => {
            if (this._dragResolve === resolve) this._dragResolve = null;
            resolve(tag);
          };
          const tick = (now) => {
            try {
              const step = snap.step(now);
              this._applyProgress(
                effect,
                dir,
                step.value,
                drag.scroller,
                drag.inScroller || drag.previewLayer,
                drag.decor,
                vpW,
                vpH,
                (u) => u
              );
              if (!step.done) {
                this._dragAnimRaf = requestAnimationFrame(tick);
              } else {
                this._dragAnimRaf = 0;
                timing.animEnd = performance.now();
                finish('done');
              }
            } catch {
              this._dragAnimRaf = 0;
              timing.animEnd = performance.now();
              finish('error');
            }
          };
          this._dragAnimRaf = requestAnimationFrame(tick);
        });
        timing.totalMs = +((timing.animEnd || performance.now()) - timing.start).toFixed(1);
        timing.spring = snap.snapshot();
        timing.finalRaw = +Number(drag.raw).toFixed(3);
        timing.reason = reason;
        window.__wk = window.__wk || {};
        window.__wk.liveReleaseDebug = timing;
        if (reason === 'cancelled') return false;
        await commitPageFn();
        timing.commitEnd = performance.now();
        return true;
      } finally {
        this._dragResolve = null;
        this.clearLiveDrag();
        this.turning = false;
      }
    }

    this.clearLiveDrag();
    return runFallbackTurnFn(Math.min(0.45, Math.abs(dx) / Math.max(1, vpWidth)));
  }

  /**
   * FIX-P2-04：把指针松手速度换算成「进度速度」，并按 [-2400, 2400]×durationScale 钳制。
   * 横排 dir=1（下一页）对应 dx<0；竖排方向映射相反。
   */
  _snapForLiveDrag({ from, to, dir, dx, vpWidth, releaseVelocity, baseMs, speed }) {
    const durationScale = clamp(Number(speed) || 1, 0.25, 4);
    const pxVelocity = Number(releaseVelocity) || 0;
    const signOfDx = Math.sign(Number(dx) || 0) || -dir;
    // 进度变化率：d|dx|/dt / W。
    // 松手速度与 dx 同向（左甩为负、右甩为正）；横排/竖排的“下一页”拖动方向相反，
    // 但 sign(dx) 已含方向信息，故统一用 signOfDx*pxVelocity，不能再乘 -1。
    const rawPerSec = (signOfDx * pxVelocity) / Math.max(1, vpWidth);
    const limitRaw = (SNAP_VELOCITY_LIMIT * durationScale) / Math.max(1, vpWidth);
    // 防「回弹错位」：松手速度若与结算方向相反（犹疑/反向甩），直接归零，
    // 绝不让曲线先往回退再前进，保证提交只前进、取消只后退。
    const travel = Number(to) - Number(from);
    const guided = travel * rawPerSec < 0 ? 0 : rawPerSec;
    return new ReaderPageSnap({
      from,
      to,
      velocity: guided,
      durationScale,
      baseMs,
      velocityLimit: Math.max(0.02, limitRaw),
    });
  }

  /** 未达阈值：临界阻尼弹簧平滑回弹归零（过冲截停在 0，不会出现负进度） */
  cancelLiveDrag(releaseVelocity = 0) {
    const drag = this.activeDrag;
    this.activeDrag = null;
    if (!drag?.scroller) return;

    if (drag.previewLayer && drag.decor) {
      this._cancellingDrag = drag;
      const startRaw = drag.raw;
      const effect = this.getSettings().effect || 'staggered';
      const dir = drag.dir;
      const vpW = this.host.clientWidth || 390;
      const vpH = this.host.clientHeight || 700;
      const start = performance.now();
      const snap = this._snapForLiveDrag({
        from: startRaw,
        to: 0,
        dir,
        dx: -dir * startRaw * vpW,
        vpWidth: vpW,
        releaseVelocity,
        baseMs: PAPER_SETTLE_MS,
        speed: Number(this.getSettings().speed || 1),
      });
      const step = (now) => {
        const r = snap.step(now);
        this._applyProgress(
          effect,
          dir,
          r.value,
          drag.scroller,
          drag.inScroller || drag.previewLayer,
          drag.decor,
          vpW,
          vpH,
          (u) => u
        );
        if (!r.done) {
          this._dragAnimRaf = requestAnimationFrame(step);
        } else {
          this._dragAnimRaf = 0;
          if (this._cancellingDrag === drag) this._cancellingDrag = null;
          this._teardownPreview(drag);
          window.__wk = window.__wk || {};
          window.__wk.liveCancelDebug = {
            effect,
            startRaw: +startRaw.toFixed(3),
            spring: snap.snapshot(),
            at: performance.now(),
          };
          window.__wk.liveDragDebug = { effect, dir: 0, raw: 0, hasPreviewLayer: false };
        }
      };
      this._dragAnimRaf = requestAnimationFrame(step);
      return;
    }

    const { scroller } = drag;
    scroller.style.transition = 'transform 240ms cubic-bezier(0.2, 1.08, 0.34, 1)';
    scroller.style.transform = 'translate3d(0, 0, 0)';
    scroller.style.boxShadow = '';
    setTimeout(() => {
      if (!this.activeDrag && !this.turning) {
        scroller.style.transition = '';
        scroller.style.transform = '';
      }
    }, 250);
  }

  clearLiveDrag() {
    if (this._dragAnimRaf) cancelAnimationFrame(this._dragAnimRaf);
    this._dragAnimRaf = 0;
    if (this._dragResolve) {
      const resolvePending = this._dragResolve;
      this._dragResolve = null;
      resolvePending('cancelled');
    }
    const drags = [this.activeDrag, this._cancellingDrag].filter(Boolean);
    this.activeDrag = null;
    this._cancellingDrag = null;
    for (const drag of drags) {
      this._teardownPreview(drag);
      if (drag.scroller) {
        drag.scroller.style.transition = '';
        drag.scroller.style.transform = '';
        drag.scroller.style.opacity = '';
        drag.scroller.style.clipPath = '';
        drag.scroller.style.background = '';
        drag.scroller.style.willChange = '';
      }
    }
    const scroller = this.host?.querySelector('.r-scroller');
    if (scroller) {
      scroller.style.transition = '';
      scroller.style.transform = '';
      scroller.style.opacity = '';
      scroller.style.clipPath = '';
      scroller.style.background = '';
      scroller.style.willChange = '';
    }
    this.host
      ?.querySelectorAll('.turn-preview-layer, .turn-stagger-stage, .turn-layer, .turn-decor')
      .forEach((el) => el.remove());
  }

  /** 跟手横向滑动判定阈值：commitDistance = clamp(vw * 0.10, 28, 48) 或 >= 360px/s 且位移 >= 8px */
  shouldCommitDrag(dx, velocityPxPerSec, vpWidth) {
    const absDx = Math.abs(dx);
    const absV = Math.abs(velocityPxPerSec);
    const commitDist = clamp(vpWidth * 0.1, 28, 48);
    if (absDx >= commitDist) return true;
    const reversed = dx * velocityPxPerSec < 0;
    if (!reversed && absV >= 360 && absDx >= 8) return true;
    return false;
  }
}

/* FIX-P2-04 验收 API：不依赖阅读器实例即可直接跑弹簧 / 纹理单测 */
if (typeof window !== 'undefined') {
  window.__wkReaderTurn = window.__wkReaderTurn || {};
  window.__wkReaderTurn.ReaderPageSnap = ReaderPageSnap;
  window.__wkReaderTurn.SNAP_VELOCITY_LIMIT = SNAP_VELOCITY_LIMIT;
  window.__wkReaderTurn.simulateSnap = (opts = {}) => {
    const snap = new ReaderPageSnap(opts);
    const samples = [];
    let now = 1000;
    for (let i = 0; i < 600; i += 1) {
      const r = snap.step(now);
      samples.push(+r.value.toFixed(4));
      if (r.done) break;
      now += 16;
    }
    return { ...snap.snapshot(), samples };
  };
}
