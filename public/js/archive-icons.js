/**
 * 折纸档案图标引擎（archive-icons.js）
 *
 * 1:1 对照原版：
 *   lib/archive_icons.dart       —— 89 个 ArchiveSymbol、4 套驱动时钟
 *                                  （源 enum 实际 89 项 = 76 个独立绘制 + 13 个变体；
 *                                   规格文字写 87 项，本实现按源码全量覆盖）
 *   lib/archive_icon_art.dart    —— _Art / _Trace 24 单位矢量绘图语法
 *   lib/archive_icon_fold_art.dart —— 每个符号的折角卡片 / 墨迹填充 / 墨点 / 缺口圆环
 *   lib/archive_icon_motion.dart —— 640ms 三段错峰弹簧 + 380ms 状态 Morph
 *
 * 实现方式：可编程 SVG Path 更新器（24×24 坐标系，strokeWidth 1.72 /
 * 1.9(<18px) / 2.05(高对比度)），每帧按当前 gesture 重新生成 path d，
 * 只更新发生变化的属性；保留 hydrateArchiveIcons() / playArchiveIcon() API。
 */

import { cubicBezier, easeInOutCubic, easeOutCubic, prefersReducedMotion } from './motion.js';

const DURATION_MS = 640;
const MORPH_MS = 380;
const ENTRANCE_MS = 880;
const ENTRANCE_SPAN_MS = 520;
const AMBIENT_REST_MS = 2600;
const CONTACT_DOWN_MS = 140;
const CONTACT_UP_MS = 240;
const TIMES = [0.0, 0.1, 0.36, 0.64, 0.82, 1.0];
const VALUES = [0.0, -0.12, 1.0, -0.2, 0.065, 0.0];
const STATE_CURVE = cubicBezier(0.18, 1.28, 0.32, 1);

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const lerp = (a, b, t) => a + (b - a) * t;

function iconSpring(t) {
  if (t <= 0 || t >= 1) return 0;
  for (let i = 1; i < TIMES.length; i += 1) {
    if (t <= TIMES[i]) {
      const x = (t - TIMES[i - 1]) / (TIMES[i] - TIMES[i - 1]);
      return VALUES[i - 1] + (VALUES[i] - VALUES[i - 1]) * easeInOutCubic(x);
    }
  }
  return 0;
}

/** 640ms 手势三通道（lead 0 / follow .055 / trail .11 错峰） */
export function archiveIconFrame(phase) {
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  return {
    lead: iconSpring(clamp01(phase)),
    follow: iconSpring(clamp01((phase - 0.055) / 0.945)),
    trail: iconSpring(clamp01((phase - 0.11) / 0.89)),
  };
}

const REST = Object.freeze({ lead: 0, follow: 0, trail: 0 });

/** 重复点击时的旧姿态融合：前 24% 用 easeOutCubic 衰减 */
function sampleGesture(t, origin) {
  const carry = 1 - easeOutCubic(clamp(t / 0.24, 0, 1));
  const f = archiveIconFrame(t);
  return {
    lead: clamp(f.lead + (origin?.lead || 0) * carry, -0.3, 1.2),
    follow: clamp(f.follow + (origin?.follow || 0) * carry, -0.3, 1.2),
    trail: clamp(f.trail + (origin?.trail || 0) * carry, -0.3, 1.2),
  };
}

/* ------------------------------------------------------------------ *
 * 24×24 矢量绘图语法（逐行对照 archive_icon_art.dart）
 * ------------------------------------------------------------------ */

class Matrix2D {
  constructor(a = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.e = e;
    this.f = f;
  }

  multiply(o) {
    return new Matrix2D(
      this.a * o.a + this.c * o.b,
      this.b * o.a + this.d * o.b,
      this.a * o.c + this.c * o.d,
      this.b * o.c + this.d * o.d,
      this.a * o.e + this.c * o.f + this.e,
      this.b * o.e + this.d * o.f + this.f
    );
  }

  apply(x, y) {
    return [this.a * x + this.c * y + this.e, this.b * x + this.d * y + this.f];
  }

  static translate(x, y) {
    return new Matrix2D(1, 0, 0, 1, x, y);
  }

  static rotate(angle) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return new Matrix2D(c, s, -s, c, 0, 0);
  }

  static scale(sx, sy = sx) {
    return new Matrix2D(sx, 0, 0, sy, 0, 0);
  }
}

function n3(v) {
  if (!Number.isFinite(v)) v = 0;
  let s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '');
  if (s === '-0' || s === '') s = '0';
  return s;
}

class Trace {
  constructor(matrix) {
    this.matrix = matrix;
    this.parts = [];
  }

  _p(x, y) {
    return this.matrix ? this.matrix.apply(x, y) : [x, y];
  }

  m(x, y) {
    const [px, py] = this._p(x, y);
    this.parts.push(`M${n3(px)} ${n3(py)}`);
    return this;
  }

  l(x, y) {
    const [px, py] = this._p(x, y);
    this.parts.push(`L${n3(px)} ${n3(py)}`);
    return this;
  }

  q(x1, y1, x, y) {
    const [ax, ay] = this._p(x1, y1);
    const [bx, by] = this._p(x, y);
    this.parts.push(`Q${n3(ax)} ${n3(ay)} ${n3(bx)} ${n3(by)}`);
    return this;
  }

  c(x1, y1, x2, y2, x, y) {
    const [ax, ay] = this._p(x1, y1);
    const [bx, by] = this._p(x2, y2);
    const [cx, cy] = this._p(x, y);
    this.parts.push(`C${n3(ax)} ${n3(ay)} ${n3(bx)} ${n3(by)} ${n3(cx)} ${n3(cy)}`);
    return this;
  }

  z() {
    this.parts.push('Z');
    return this;
  }

  get data() {
    return this.parts.join('');
  }
}

class Art {
  constructor() {
    this.strokes = [];
    this.matrix = null;
  }

  transform({ x = 0, y = 0, angle = 0, scale = 1, pivot = [12, 12] }, draw) {
    const previous = this.matrix;
    const local = Matrix2D.translate(x + pivot[0], y + pivot[1])
      .multiply(Matrix2D.rotate(angle))
      .multiply(Matrix2D.scale(scale, scale))
      .multiply(Matrix2D.translate(-pivot[0], -pivot[1]));
    this.matrix = previous ? previous.multiply(local) : local;
    draw();
    this.matrix = previous;
  }

  rotate(angle, draw) {
    this.transform({ angle }, draw);
  }

  move(x, y, draw) {
    this.transform({ x, y }, draw);
  }

  card(x, y, w, h, { fold = 2, shade = 0.12, outline = true } = {}) {
    const f = Math.min(fold, Math.min(w, h) * 0.48);
    const contour = (s) =>
      s
        .m(x, y)
        .l(x + w - f, y)
        .l(x + w, y + f)
        .l(x + w, y + h)
        .l(x, y + h)
        .z();
    if (shade > 0) this.path(contour, { fill: true, opacity: shade });
    if (outline) {
      this.path(contour);
      this.poly([x + w - f, y, x + w - f, y + f, x + w, y + f], { opacity: 0.7 });
    }
  }

  mark(x, y, size, { angle = 0 } = {}) {
    this.transform({ angle, pivot: [x + size / 2, y + size / 2] }, () => this.rect(x, y, size, size, { fill: true }));
  }

  ring() {
    this.arc(12, 12, 8.4, 8.4, -0.48, Math.PI * 1.83);
    this.mark(16.9, 4.5, 1.5, { angle: Math.PI / 4 });
  }

  path(draw, { fill = false, opacity = 1, width = 1 } = {}) {
    const trace = new Trace(this.matrix);
    draw(trace);
    this.strokes.push({ d: trace.data, fill, opacity: clamp(opacity, 0, 1), width });
  }

  line(x1, y1, x2, y2, { opacity = 1 } = {}) {
    this.path((s) => s.m(x1, y1).l(x2, y2), { opacity });
  }

  poly(points, { close = false, fill = false, opacity = 1 } = {}) {
    this.path(
      (s) => {
        s.m(points[0], points[1]);
        for (let i = 2; i < points.length; i += 2) s.l(points[i], points[i + 1]);
        if (close) s.z();
      },
      { fill, opacity }
    );
  }

  rect(x, y, w, h, { radius = 0, fill = false, opacity = 1 } = {}) {
    this.path(
      (s) =>
        s
          .m(x + radius, y)
          .l(x + w - radius, y)
          .q(x + w, y, x + w, y + radius)
          .l(x + w, y + h - radius)
          .q(x + w, y + h, x + w - radius, y + h)
          .l(x + radius, y + h)
          .q(x, y + h, x, y + h - radius)
          .l(x, y + radius)
          .q(x, y, x + radius, y)
          .z(),
      { fill, opacity }
    );
  }

  circle(x, y, r, opts = {}) {
    this.ellipse(x, y, r, r, opts);
  }

  dot(x, y, r) {
    this.circle(x, y, r, { fill: true });
  }

  ellipse(x, y, rx, ry, { fill = false, opacity = 1 } = {}) {
    const k = 0.5522847498307936;
    this.path(
      (s) =>
        s
          .m(x + rx, y)
          .c(x + rx, y + ry * k, x + rx * k, y + ry, x, y + ry)
          .c(x - rx * k, y + ry, x - rx, y + ry * k, x - rx, y)
          .c(x - rx, y - ry * k, x - rx * k, y - ry, x, y - ry)
          .c(x + rx * k, y - ry, x + rx, y - ry * k, x + rx, y)
          .z(),
      { fill, opacity }
    );
  }

  arc(x, y, rx, ry, start, sweep) {
    this.path((s) => {
      s.m(x + rx * Math.cos(start), y + ry * Math.sin(start));
      const n = Math.ceil(Math.abs(sweep) / (Math.PI / 4));
      const step = sweep / n;
      for (let i = 0; i < n; i += 1) {
        const a = start + step * i;
        const b = a + step;
        const k = (4 / 3) * Math.tan(step / 4);
        s.c(
          x + rx * (Math.cos(a) - k * Math.sin(a)),
          y + ry * (Math.sin(a) + k * Math.cos(a)),
          x + rx * (Math.cos(b) + k * Math.sin(b)),
          y + ry * (Math.sin(b) - k * Math.cos(b)),
          x + rx * Math.cos(b),
          y + ry * Math.sin(b)
        );
      }
    });
  }

  star(x, y, r) {
    this.path((s) =>
      s
        .m(x, y - r)
        .q(x + r * 0.15, y - r * 0.15, x + r, y)
        .q(x + r * 0.15, y + r * 0.15, x, y + r)
        .q(x - r * 0.15, y + r * 0.15, x - r, y)
        .q(x - r * 0.15, y - r * 0.15, x, y - r)
        .z()
    );
  }
}

/* ------------------------------------------------------------------ *
 * ArchiveSymbol 注册表（87 个原版符号 + Web 现有调用别名）
 * ------------------------------------------------------------------ */

/** 原版 89 个 ArchiveSymbol（archive_icons.dart:18-107；76 独立 + 13 变体） */
export const ARCHIVE_SYMBOLS = [
  'discover',
  'shelf',
  'book',
  'folder',
  'folderOpen',
  'profile',
  'back',
  'forward',
  'up',
  'down',
  'arrowLeft',
  'arrowRight',
  'arrowUp',
  'arrowDown',
  'external',
  'close',
  'more',
  'contents',
  'bookmark',
  'bookmarked',
  'location',
  'locationFilled',
  'typography',
  'sliders',
  'image',
  'brightness',
  'moon',
  'layers',
  'quotes',
  'language',
  'portrait',
  'headphones',
  'play',
  'pause',
  'stop',
  'previous',
  'next',
  'waveform',
  'voice',
  'volume',
  'speed',
  'timer',
  'search',
  'filter',
  'layout',
  'grid',
  'dotsGrid',
  'add',
  'addCircle',
  'removeCircle',
  'check',
  'checkCircle',
  'selected',
  'circle',
  'edit',
  'delete',
  'copy',
  'share',
  'link',
  'refresh',
  'sync',
  'download',
  'cloudDownload',
  'upload',
  'importFile',
  'document',
  'folderAdd',
  'wand',
  'settings',
  'info',
  'warning',
  'wifi',
  'wifiOff',
  'wifiWarning',
  'cloud',
  'globe',
  'phone',
  'laptop',
  'branch',
  'personAdd',
  'eye',
  'eyeOff',
  'closeCircle',
  'battery',
  'charging',
  'tools',
  'shield',
  'help',
  'touch',
];

/** 原版变体归一化（_IconPose.of, archive_icons.dart:822-839） */
const POSE_ALIAS = {
  pause: ['play', 1],
  back: ['forward', Math.PI],
  up: ['forward', -Math.PI / 2],
  down: ['forward', Math.PI / 2],
  arrowLeft: ['arrowRight', Math.PI],
  arrowUp: ['arrowRight', -Math.PI / 2],
  arrowDown: ['arrowRight', Math.PI / 2],
  external: ['arrowRight', -Math.PI / 4],
  bookmarked: ['bookmark', 1],
  eyeOff: ['eye', 1],
  checkCircle: ['circle', 1],
  selected: ['circle', 2],
  locationFilled: ['location', 1],
};

/** Web 现有 data-arch-icon 名称 → 原版符号 */
const WEB_ALIAS = {
  'chev-l': 'back',
  'chev-r': 'forward',
  'arrow-ne': 'external',
  plus: 'add',
  list: 'contents',
  clock: 'timer',
  chart: 'chart',
  palette: 'palette',
  haptics: 'haptics',
  archive: 'archive',
  filter: 'filter',
};

const KNOWN = new Set([...ARCHIVE_SYMBOLS, ...Object.keys(WEB_ALIAS), 'chart', 'palette', 'haptics', 'archive']);

function resolveName(name) {
  if (!name) return null;
  const raw = String(name).trim();
  if (!raw) return null;
  const mapped = WEB_ALIAS[raw] || raw;
  return KNOWN.has(mapped) ? mapped : null;
}

function poseOf(name, active = false) {
  const symbol = resolveName(name);
  if (!symbol) return null;
  const alias = POSE_ALIAS[symbol];
  if (alias) return { symbol: alias[0], variant: alias[1], active: active ? 1 : 0 };
  return { symbol, variant: 0, active: active ? 1 : 0 };
}

function samePose(a, b) {
  return (
    !!a &&
    !!b &&
    a.symbol === b.symbol &&
    Math.abs(a.variant - b.variant) < 1e-4 &&
    Math.abs(a.active - b.active) < 1e-4
  );
}

function lerpPose(a, b, t) {
  if (a.symbol !== b.symbol) return t < 0.5 ? a : b;
  return { symbol: a.symbol, variant: lerp(a.variant, b.variant, t), active: lerp(a.active, b.active, t) };
}

/* ------------------------------------------------------------------ *
 * 折纸绘制（archive_icon_fold_art.dart 逐 symbol 移植）
 * ------------------------------------------------------------------ */

function drawSymbol(pose, gesture) {
  const a = new Art();
  const p = gesture.lead;
  const q = gesture.follow;
  const r = gesture.trail;
  const active = clamp(pose.active, 0, 1);
  const v = pose.variant;
  const symbol = pose.symbol;

  switch (symbol) {
    case 'discover':
      a.card(3.6, 3.1, 16.8, 17.8, { fold: 3.6, shade: 0.09 + active * 0.1 });
      a.rotate(p * 0.8, () => {
        a.poly([15.9, 7.8, 13.6, 13.6, 7.5, 16.7, 10.5, 10.5], { close: true });
        a.poly([15.9, 7.8, 13.6, 13.6, 10.5, 10.5], { close: true, fill: true, opacity: 0.65 });
      });
      a.mark(6.6, 17.8, 1.15);
      break;

    case 'shelf':
      a.poly([2.5, 19.6, 2.5, 21, 21.5, 21]);
      a.move(0, -1.7 * p, () => {
        a.card(3.6, 6, 4.8, 13.6, { fold: 1.5, shade: 0.19 });
        a.mark(5.2, 9, 1.3);
      });
      a.move(0, -2.4 * q, () => {
        a.card(10, 3.9, 4.5, 15.7, { fold: 1.5, shade: 0.09 + active * 0.15 });
        a.line(11.6, 7, 12.8, 7);
      });
      a.move(0, -0.8 * r, () =>
        a.transform({ angle: -0.12 - r * 0.15, pivot: [19, 20] }, () => {
          a.card(17.1, 6.2, 4.1, 13.4, { fold: 1.3, shade: 0.08 });
        })
      );
      break;

    case 'book': {
      const bookPath = (s, pp, rr) =>
        s
          .m(3.1, 6)
          .q(7.5, 4.1 - 0.7 * pp, 12, 7)
          .q(16, 4.3 - 0.7 * rr, 20.9, 6)
          .l(20.3, 18.6)
          .q(16.1, 17.8, 12, 20)
          .q(7.9, 17.8, 3.7, 18.6)
          .z();
      a.path((s) => bookPath(s, p, r), { fill: true, opacity: 0.06 + active * 0.13 });
      a.path((s) => bookPath(s, p, r));
      a.poly([3.5, 21, 8.1, 20.3, 12, 21.5, 15.9, 20.3, 20.5, 21], { opacity: 0.5 });
      a.path((s) => s.m(12, 7).l(12, 20));
      a.path((s) =>
        s
          .m(12, 7)
          .q(16.6 - 8 * q, 2.3 - p, 19.6 - 6.5 * q, 4.7)
          .l(19.5 - 6.5 * q, 16.9)
          .q(15 - 4 * q, 16.6, 12, 20)
      );
      a.line(5.7, 9.5, 8.8, 10.1);
      break;
    }

    case 'folder':
    case 'folderOpen':
    case 'folderAdd': {
      a.card(6, 4.6 - 2.6 * q, 12.6, 13.3, { fold: 2.8, shade: 0.12 });
      const open = (symbol === 'folderOpen' ? 0.6 : 0) + p;
      const folderPath = (s) =>
        s
          .m(3, 8.4 + 2.1 * open)
          .l(8, 8.4 + 2.1 * open)
          .l(10.4, 10 + 2.1 * open)
          .l(21.5, 10 + 2.1 * open)
          .l(19.7, 20.2)
          .l(4.4, 20.2)
          .z();
      a.path(folderPath, { fill: true, opacity: 0.11 + active * 0.1 });
      a.path(folderPath);
      if (symbol === 'folderAdd') {
        a.line(10, 15.4, 15, 15.4);
        a.line(12.5, 12.9, 12.5, 17.9);
      } else {
        a.mark(6.2, 16.7, 1.5);
        a.line(9.2, 17.4, 12.5, 17.4);
      }
      break;
    }

    case 'profile':
      a.card(4, 3, 16, 18, { fold: 3.5, shade: 0.07 + active * 0.12 });
      a.circle(10.9 + p * 0.6, 8.4 - p * 1.5, 2.35, { fill: true, opacity: 0.17 });
      a.circle(10.9 + p * 0.6, 8.4 - p * 1.5, 2.35);
      a.path((s) => s.m(6.5, 16.2).q(10.8, 10.3 - q, 15.4, 16.2));
      a.line(7, 18.2, 12.2, 18.2);
      a.mark(16.1, 17.4, 1.25);
      break;

    case 'forward':
      a.rotate(v, () => {
        a.poly([8.4 + 1.3 * q, 5.6, 15.4 + 1.5 * p, 12, 8.4 + 1.3 * q, 18.4]);
        a.mark(5.4 + 1.2 * r, 11.4, 1.25);
      });
      break;

    case 'arrowRight':
      a.rotate(v, () => {
        a.line(3.8 - 0.5 * r, 12, 19 + 1.5 * p, 12);
        a.poly([13 + 1.2 * q, 5.8, 19 + 1.5 * p, 12, 13 + 1.2 * q, 18.2]);
      });
      break;

    case 'close':
    case 'closeCircle': {
      if (symbol === 'closeCircle') a.ring();
      const d = symbol === 'closeCircle' ? 3 : 5.4;
      a.rotate(p * 0.7, () => {
        a.line(12 - d, 12 - d, 12 + d, 12 + d);
        a.line(12 + d, 12 - d, 12 - d, 12 + d);
      });
      break;
    }

    case 'more':
      for (let i = 0; i < 3; i += 1) {
        const bounce = [p, q, r][i];
        a.mark(4.3 + i * 6.7, 11 - bounce * 3.1, 1.8, { angle: i === 1 ? Math.PI / 4 : 0 });
      }
      break;

    case 'contents':
      for (let i = 0; i < 3; i += 1) {
        const x = [p, q, r][i] * 2.2;
        const y = 5.3 + i * 6.5;
        a.mark(3.4 + x, y, 1.8);
        a.line(8.2 + x, y + 0.9, 20.3 - (i === 1 ? 3.3 : 0), y + 0.9);
      }
      break;

    case 'bookmark': {
      const top = 3.2 + 1.8 * q;
      const bottom = 21 - 1.1 * r;
      const ribbon = (s) =>
        s
          .m(6, top)
          .l(14.8, top)
          .l(18, top + 3.2)
          .q(18 + 2.1 * p, 12, 18, bottom)
          .l(12, bottom - 4.2)
          .l(6, bottom)
          .z();
      a.path(ribbon, { fill: true, opacity: 0.09 + clamp(v, 0, 1) * 0.28 + active * 0.06 });
      a.path(ribbon);
      a.poly([14.8, top, 14.8 - 1.2 * p, top + 3.2, 18, top + 3.2]);
      a.line(9, top + 5.5, 12, top + 5.5);
      break;
    }

    case 'location':
      a.transform({ x: 0.8 * p, y: -0.8 * p, angle: -0.13 * q }, () => {
        a.poly([3.4, 9.8, 20.4, 3.6, 14.2, 20.6, 10.6, 13.4], { close: true });
        a.poly([10.6, 13.4, 20.4, 3.6, 14.2, 20.6], { close: true, fill: true, opacity: 0.15 + clamp(v, 0, 1) * 0.2 });
        a.line(10.6, 13.4, 20.4, 3.6);
      });
      break;

    case 'touch': {
      const press = clamp(p, -0.12, 1);
      const curl = clamp(q, -0.12, 1);
      a.path(
        (s) =>
          s
            .m(16.7, 14.9)
            .l(19.3, 14.5)
            .l(19.3, 15.6)
            .q(19.3, 18.4, 17.6, 20.1)
            .l(17.6, 21)
            .l(15.8, 21)
            .q(17.4, 17.5, 16.7, 14.9)
            .z(),
        { fill: true, opacity: 0.1 + active * 0.12 }
      );
      a.path((s) =>
        s
          .m(8.2, 13.2)
          .l(8.2 + 0.2 * press, 5.9 + 1.05 * press)
          .c(8.2 + 0.2 * press, 3.7 + press, 11.6 + 0.2 * press, 3.7 + press, 11.6 + 0.2 * press, 5.9 + 1.05 * press)
          .l(11.6, 10.4)
          .c(12.7, 9.2 - 0.3 * curl, 14.3, 9.6, 14.3, 11.1)
          .c(15.1, 10 - 0.25 * curl, 16.7, 10.4, 16.7, 11.8)
          .c(17.8, 10.9, 19.3, 11.7, 19.3, 13.2)
          .l(19.3, 15.6)
          .q(19.3, 18.4, 17.6, 20.1)
          .l(17.6, 21)
          .l(10, 21)
          .l(10, 20.4)
          .q(8.8, 19.7, 7.7, 18.1)
          .l(4.4 + 0.3 * curl, 13.9)
          .c(3.4 + 0.3 * curl, 12.6, 4.9, 11, 6.1, 12)
          .l(8.2, 14.1)
          .z()
      );
      a.line(11.6, 10.4, 11.6, 13.1 + 0.4 * curl);
      a.line(14.3, 11.1, 14.3, 13.6 + 0.3 * r);
      a.line(16.7, 11.8, 16.7, 14);
      a.line(10.2, 1.6 - 0.3 * r, 10.2, 2.5 - 0.15 * r);
      a.line(5.6 - 0.35 * r, 3 - 0.25 * r, 6.5 - 0.15 * r, 3.8 - 0.1 * r);
      a.line(14.8 + 0.35 * r, 3 - 0.25 * r, 13.9 + 0.15 * r, 3.8 - 0.1 * r);
      break;
    }

    case 'typography':
      a.path((s) =>
        s
          .m(3.4, 7.5)
          .l(4, 4.8 - 0.5 * p)
          .l(16.2, 4.8 - 0.5 * q)
          .l(16.8, 7.5)
      );
      a.path((s) => s.m(10.1, 5).l(10.1 + 1.1 * p, 19.8), { width: 1.35 });
      a.line(6.6, 20, 14.1, 20);
      a.line(17.6, 12 - 1.2 * r, 21, 12 - 1.2 * r);
      a.line(17.6, 16, 20.2, 16);
      a.mark(17.6, 19.2, 1.3);
      break;

    case 'sliders':
      for (let i = 0; i < 3; i += 1) {
        const x = 5.5 + 6.5 * i;
        const y = [8 + 4 * p, 15 - 5 * q, 7 + 5 * r][i];
        a.line(x, 3, x, y - 2.1);
        a.line(x, y + 2.1, x, 21);
        const knob = [x - 2.1, y - 1.6, x + 0.9, y - 1.6, x + 2.1, y - 0.4, x + 2.1, y + 1.6, x - 2.1, y + 1.6];
        a.poly(knob, { close: true, fill: true, opacity: 0.22 });
        a.poly(knob, { close: true });
      }
      break;

    case 'image':
      a.card(3.3, 4, 17.4, 16.2, { fold: 3.1 + p, shade: 0.08 });
      a.circle(8, 8.9 - 1.7 * q, 1.35, { fill: true });
      a.poly([3.6, 17, 8.2, 12.2 - p, 11.9, 15.5, 15.8, 11.6 - 1.9 * r, 20.4, 17]);
      break;

    case 'brightness':
      a.circle(12, 12, 3.8 - 0.6 * q);
      a.path((s) => s.m(12, 8.2).c(6.9, 8.2, 6.9, 15.8, 12, 15.8).z(), { fill: true, opacity: 0.22 });
      a.rotate(p * 0.62, () => {
        for (let i = 0; i < 8; i += 1) {
          const t = (i * Math.PI) / 4;
          const inner = 6.7 + (i % 2 === 0 ? p : r) * 0.7;
          a.line(12 + inner * Math.cos(t), 12 + inner * Math.sin(t), 12 + 9.2 * Math.cos(t), 12 + 9.2 * Math.sin(t));
        }
      });
      break;

    case 'moon':
      a.rotate(p * -0.3, () => {
        const crescent = (s) =>
          s
            .m(17.8, 15.2)
            .c(10.1, 17.2, 7, 10.2, 9.5, 3.6)
            .c(3.5, 5.4, 2.6, 13, 6.4, 17.5)
            .c(10.4, 21.8, 17, 21.1, 20, 15)
            .q(18.8, 15.8, 17.8, 15.2)
            .z();
        a.path(crescent, { fill: true, opacity: 0.13 });
        a.path(crescent);
      });
      a.star(17.5, 6.3, 1.8 + 0.8 * q);
      break;

    case 'layers':
      a.poly([3.5, 16.4, 12, 21, 20.5, 16.4]);
      a.poly([3.5, 12.2 - 1.4 * q, 12, 16.8 - 1.4 * q, 20.5, 12.2 - 1.4 * q]);
      a.poly([3.5, 7.8 - 1.9 * p, 12, 3.2 - 1.5 * p, 20.5, 7.8 - 1.9 * p, 12, 12.4 - 1.9 * p], {
        close: true,
        fill: true,
        opacity: 0.13,
      });
      a.poly([3.5, 7.8 - 1.9 * p, 12, 3.2 - 1.5 * p, 20.5, 7.8 - 1.9 * p, 12, 12.4 - 1.9 * p], { close: true });
      a.line(12, 3.2 - 1.5 * p, 12, 6.4 - 1.5 * p);
      break;

    case 'quotes':
      for (let i = 0; i < 2; i += 1) {
        const x = 3.8 + i * 9;
        const y = 5.6 - [p, q][i] * 2.2;
        a.card(x, y, 6.8, 7.3, { fold: 1.9, shade: 0.26 });
        a.path((s) => s.m(x + 6.8, y + 7.3).q(x + 6, 18.8, x + 1.8, 19.7));
      }
      break;

    case 'language':
      a.move(0, -p * 1.4, () => {
        a.poly([2.9, 6.2, 13.2, 6.2]);
        a.line(8.1, 3.2, 8.1, 6.2);
        a.path((s) => s.m(11.4, 6.3).q(10, 13.5, 3.3, 16.3));
        a.path((s) => s.m(5, 9.5).q(7.6, 13.3, 11.2, 14.5));
      });
      a.move(0, q * 1.4, () => {
        a.poly([12.6, 20, 17.1, 9.2, 21.5, 20]);
        a.line(14.1, 16.6, 20, 16.6);
      });
      a.mark(16.5, 3.8, 1.3, { angle: Math.PI / 4 });
      break;

    case 'portrait':
      a.card(6.7, 2.7, 10.6, 18.6, { fold: 2.5, shade: 0.09 });
      a.line(10.4, 18.5, 13.6, 18.5);
      a.card(9.4, 9.7, 5.2, 4.8, { fold: 1.1, shade: 0.18 });
      a.path((s) =>
        s
          .m(10.4, 9.7)
          .l(10.4, 7.9 - 1.1 * p)
          .c(10.4, 5.5 - p, 13.6, 5.5 - p, 13.6, 7.9 - 1.1 * p)
          .l(13.6, 9.7)
      );
      break;

    case 'headphones':
      a.path((s) =>
        s
          .m(4.2, 14)
          .l(4.2, 10.3)
          .c(4.2, 1 + p * 2, 19.8, 1 + q * 2, 19.8, 10.3)
          .l(19.8, 14)
      );
      a.card(3.2, 12 - 1.6 * p, 4.6, 8, { fold: 1.3, shade: 0.2 });
      a.card(16.2, 12 - 1.6 * q, 4.6, 8, { fold: 1.3, shade: 0.2 });
      break;

    case 'play': {
      const t = clamp(v, 0, 1);
      const mix = (x, y) => x + (y - x) * t;
      a.path(
        (s) =>
          s
            .m(mix(7.2, 6.5), 4.7)
            .l(mix(7.2, 6.5), 19.3)
            .l(mix(12.3, 10.3) + 0.9 * p, mix(16.3, 18.1))
            .l(mix(12.3, 10.3) - 0.7 * p, mix(7.7, 4.7))
            .z(),
        { fill: true }
      );
      a.path(
        (s) =>
          s
            .m(mix(12.3, 14) - 0.7 * p, mix(7.7, 4.7))
            .l(mix(12.3, 14) + 0.9 * p, mix(16.3, 19.3))
            .l(mix(19.4, 18.2) + 0.7 * q, mix(12, 18.1))
            .l(mix(19.4, 18.2) - 0.5 * q, mix(12, 4.7))
            .z(),
        { fill: true, opacity: 0.69 }
      );
      break;
    }

    case 'stop':
      a.card(5.3 + p * 0.4, 5.3 + q * 0.4, 13.4 - p * 0.8, 13.4 - q * 0.8, { fold: 3 + r, shade: 1, outline: false });
      break;

    case 'previous':
    case 'next':
      a.rotate(symbol === 'previous' ? Math.PI : 0, () => {
        a.poly([4.8 + 2 * p, 5.6, 4.8 + 2 * p, 18.4, 14.6 + 2 * q, 12], { close: true, fill: true, opacity: 0.17 });
        a.poly([4.8 + 2 * p, 5.6, 4.8 + 2 * p, 18.4, 14.6 + 2 * q, 12], { close: true });
        a.line(19.5, 5, 19.5 - 0.5 * r, 19);
      });
      break;

    case 'waveform':
      for (let i = 0; i < 5; i += 1) {
        const h = clamp([3.2, 5.8, 8.5, 5.8, 3.2][i] + [p, q, r, p, q][i] * (i % 2 === 0 ? -2.2 : 2.6), 1.2, 10.1);
        a.path((s) => s.m(4 + i * 4, 12 - h).l(4 + i * 4, 12 + h), { width: i === 2 ? 1.3 : 1 });
      }
      break;

    case 'voice':
      a.card(9, 3.1, 6, 11, { fold: 2, shade: 0.15 });
      a.path((s) =>
        s
          .m(5.7, 10.5)
          .l(5.7, 12 - p)
          .c(5.7, 20 + 1.6 * q, 18.3, 20 + 1.6 * r, 18.3, 12 - p)
          .l(18.3, 10.5)
      );
      a.line(12, 18, 12, 21.2);
      a.line(9, 21.2, 15, 21.2);
      a.line(11.2, 6.2, 12.8, 6.2);
      break;

    case 'volume':
      a.poly([3.2, 9.3, 7, 9.3, 12, 4.8, 12, 19.2, 7, 14.7, 3.2, 14.7], { close: true, fill: true, opacity: 0.13 });
      a.poly([3.2, 9.3, 7, 9.3, 12, 4.8, 12, 19.2, 7, 14.7, 3.2, 14.7], { close: true });
      a.path((s) => s.m(15.4 + 0.6 * p, 8.6 - p).q(20.2 + p, 12, 15.4 + 0.6 * p, 15.4 + p));
      a.path((s) => s.m(18.2 + 0.7 * q, 5.6 - 0.8 * q).q(24.4 + 0.4 * q, 12, 18.2 + 0.7 * q, 18.4 + 0.8 * q));
      break;

    case 'speed':
      a.arc(12, 13.2, 8.4, 8.4, Math.PI * 0.85, Math.PI * 1.3);
      a.rotate(p * 0.85, () => a.poly([10.9, 13, 15.7, 6.9, 13, 14.4], { close: true, fill: true }));
      a.mark(11.1, 12.3, 1.8);
      a.line(8, 20.6, 16, 20.6);
      a.line(6, 7.9, 7.1, 9);
      a.line(12, 4.8, 12, 6.1);
      a.line(18, 7.9, 16.9, 9);
      break;

    case 'timer':
      a.ring();
      a.rotate(p * 0.5, () => a.poly([12, 6.5, 12, 12, 16.3, 14.7]));
      a.mark(11.3, 11.3, 1.4);
      break;

    case 'search':
      a.move(0.7 * p, -0.7 * p, () => {
        a.arc(10.3, 10.3, 6.5 - 0.75 * q, 6.5 + 0.35 * q, -0.65, Math.PI * 1.83);
        a.mark(13.8, 4.1, 1.3, { angle: Math.PI / 4 });
        a.poly([14.8, 16, 16, 14.8, 21 + 0.5 * r, 19.8 + 0.5 * r, 19.8 + 0.5 * r, 21 + 0.5 * r], {
          close: true,
          fill: true,
        });
      });
      break;

    case 'filter':
      for (let i = 0; i < 3; i += 1) {
        const y = 5.5 + i * 6.5;
        const x = [8 + 5 * p, 16 - 5 * q, 10 + 4 * r][i];
        a.path((s) => s.m(3.5, y).l(x - 2.5, y), { width: 0.82 });
        a.path((s) => s.m(x + 2.5, y).l(20.5, y), { width: 0.82 });
        a.rect(x - 1.3, y - 2, 2.6, 4, { fill: true });
      }
      break;

    case 'layout': {
      const lead = clamp(p, -0.12, 1);
      const follow = clamp(q, -0.12, 1);
      const trail = clamp(r, -0.12, 1);
      a.rect(3.5, 4, 5.5 + 11.5 * lead, 16 - 10.5 * lead);
      a.rect(3.5, 4, 5.5 + 11.5 * lead, 16 - 10.5 * lead, { fill: true, opacity: 0.08 + active * 0.13 });
      a.rect(12 - 8.5 * follow, 4 + 8.5 * follow, 8.5 - 1.5 * follow, 6.5 + follow);
      a.rect(12 + 1.5 * trail, 13.5 - trail, 8.5 - 1.5 * trail, 6.5 + trail);
      break;
    }

    case 'grid':
      for (let i = 0; i < 4; i += 1) {
        const d = [p, q, r, q][i];
        const x = 4 + (i % 2) * 10;
        const y = 4 + Math.floor(i / 2) * 10 - d * 1.3;
        a.rect(x, y, 6, 6);
        if (i === 0) a.rect(x, y, 6, 6, { fill: true, opacity: 0.14 + active * 0.12 });
      }
      break;

    case 'dotsGrid':
      for (let i = 0; i < 9; i += 1) {
        const d = [p, q, r][Math.floor(i / 3)];
        a.mark(4.2 + (i % 3) * 7, 4.2 + Math.floor(i / 3) * 7 - d * 1.8, 1.7, {
          angle: i === 4 ? 0.785 + p * 0.785 : 0,
        });
      }
      break;

    case 'add':
    case 'addCircle':
    case 'removeCircle': {
      if (symbol !== 'add') a.ring();
      const length = symbol === 'add' ? 6.4 : 3.7;
      a.rotate(p * 0.35, () => {
        a.line(12 - length, 12, 12 + length, 12);
        if (symbol !== 'removeCircle') a.path((s) => s.m(12, 12 - length).l(12, 12 + length), { width: 1.13 });
      });
      break;
    }

    case 'check':
      a.poly([4.4, 12.5, 9.4, 17.4 + 0.7 * q, 20.2, 6.3 - 1.2 * p]);
      a.mark(18.9, 5.8 - p, 1.2, { angle: 0.785 });
      break;

    case 'circle': {
      a.circle(12, 12, 8.4, { fill: true, opacity: clamp(v - 1, 0, 1) * 0.21 });
      a.ring();
      if (v > 0) {
        const t = clamp(v, 0, 1);
        const corner = [7.5, 12.1];
        const middle = [10.7, 15.5 + 0.5 * q];
        const end = [16.7, 8.5 - 0.6 * p];
        const l1 = Math.hypot(middle[0] - corner[0], middle[1] - corner[1]);
        const l2 = Math.hypot(end[0] - middle[0], end[1] - middle[1]);
        const d = (l1 + l2) * t;
        a.path((s) => {
          s.m(corner[0], corner[1]);
          if (d <= l1) {
            const e = [lerp(corner[0], middle[0], d / l1), lerp(corner[1], middle[1], d / l1)];
            s.l(e[0], e[1]);
          } else {
            const e = [lerp(middle[0], end[0], (d - l1) / l2), lerp(middle[1], end[1], (d - l1) / l2)];
            s.l(middle[0], middle[1]).l(e[0], e[1]);
          }
        });
      }
      break;
    }

    case 'edit':
      a.move(0.9 * p, -0.9 * p, () => {
        a.poly([3.6, 20.3, 6.1, 12.2, 16, 3.2, 20.7, 7.9, 11.7, 17.8], { close: true });
        a.poly([3.6, 20.3, 6.1, 12.2, 11.7, 17.8], { close: true, fill: true, opacity: 0.17 });
        a.line(6.8, 16.8, 9.4, 14.2);
        a.mark(8.9, 13.5, 1.1, { angle: 0.785 });
        a.line(13.2, 5.8, 18, 10.6);
      });
      break;

    case 'delete':
      a.path((s) => s.m(5.5, 9).l(6.2, 20).l(15.6, 20).l(17.7, 17.8).l(18.5, 9));
      a.poly([14.6, 10.7, 14.2, 17.4, 16.4, 17.4], { close: true, fill: true, opacity: 0.15 });
      a.line(9.3, 11.2, 9.7, 17.1);
      a.transform({ y: -1.65 * p, angle: -0.09 * q, pivot: [5, 7] }, () => {
        a.line(3.7, 6.7, 20.3, 6.7);
        a.poly([9, 6.7, 9, 4.1, 15, 4.1, 15, 6.7]);
      });
      break;

    case 'copy':
      a.card(3.5, 3.2, 12, 14, { fold: 2.7, shade: 0.07 });
      a.move(1.5 * p, -1.9 * q, () => a.card(8.2, 7.1, 12, 14, { fold: 2.7, shade: 0.15 }));
      break;

    case 'share':
      a.poly([4.2, 11.7, 4.2, 18.6, 6.1, 20.5, 19.8, 20.5, 19.8, 11.7]);
      a.line(12, 15.2 - 0.6 * r, 12, 3.7 - p);
      a.poly([7.7, 8 - q, 12, 3.7 - p, 16.3, 8 - q]);
      break;

    case 'link':
      a.move(0.9 * p, -0.9 * p, () =>
        a.path((s) => s.m(10, 7.9).l(12.8, 5.1).c(18.2, -0.2, 24, 5.6, 18.7, 11).l(16.3, 13.5))
      );
      a.move(-0.9 * q, 0.9 * q, () =>
        a.path((s) => s.m(14, 16.1).l(11.2, 18.9).c(5.8, 24.2, 0, 18.4, 5.3, 13).l(7.7, 10.5))
      );
      a.line(8.6 + 0.8 * r, 15.4 - 0.8 * r, 15.4 - 0.8 * r, 8.6 + 0.8 * r);
      break;

    case 'refresh':
      a.rotate(p * Math.PI, () => {
        a.arc(12, 12, 7.8, 7.8, -0.6, Math.PI * 1.77);
        a.poly([19.1, 3.5, 19.1, 8.3, 14.3, 8.3]);
      });
      break;

    case 'sync':
      a.rotate(p * Math.PI * 0.8, () => {
        a.path((s) => s.m(4.2, 9).c(6, 1, 18, 1, 19.8, 9));
        a.poly([19.8, 4.2, 19.8, 9, 15, 9]);
        a.path((s) => s.m(19.8, 15).c(18, 23, 6, 23, 4.2, 15));
        a.poly([4.2, 19.8, 4.2, 15, 9, 15]);
      });
      break;

    case 'download':
      a.poly([3.5, 16.8, 3.5, 18.9, 5.5, 20.7, 20.5, 20.7, 20.5, 16.8]);
      a.line(12, 3.2 + 2.5 * q, 12, 14.5 + 2.5 * p);
      a.poly([7.5, 10 + 2.5 * p, 12, 14.5 + 2.5 * p, 16.5, 10 + 2.5 * p]);
      break;

    case 'cloudDownload':
      a.path((s) =>
        s
          .m(6.4, 17.3)
          .c(-0.5, 17.3, 0.7, 8.2, 6.7, 8.5)
          .c(6.5, 1.5 - p, 17.3, 1.5 - q, 17.8, 8.4)
          .c(23.4, 8.2, 24, 17.3, 18, 17.3)
      );
      a.line(12, 10.6 + 1.3 * q, 12, 19.7 + 1.3 * p);
      a.poly([8.8, 16.5 + 1.3 * p, 12, 19.7 + 1.3 * p, 15.2, 16.5 + 1.3 * p]);
      break;

    case 'upload':
      a.ring();
      a.poly([8, 11.8 - 1.8 * q, 12, 7.8 - 1.8 * p, 16, 11.8 - 1.8 * q]);
      a.line(12, 7.8 - 1.8 * p, 12, 17.2);
      break;

    case 'importFile':
    case 'document':
      a.card(5, 3, 14, 18, { fold: 4, shade: 0.11 });
      if (symbol === 'document') {
        a.line(8.2, 11.2, 15.8 - 2.4 * p, 11.2);
        a.line(8.2, 14.7, 15.8 - 2.4 * q, 14.7);
        a.line(8.2, 18.2, 12.5 - r, 18.2);
      } else {
        a.line(12, 10.4 + q, 12, 17.3 + p);
        a.poly([9, 14.3 + p, 12, 17.3 + p, 15, 14.3 + p]);
      }
      break;

    case 'wand':
      a.poly([3.8, 19.5, 13.4, 9.9, 15.5, 12, 5.9, 21.6], { close: true, fill: true, opacity: 0.17 });
      a.poly([3.8, 19.5, 13.4, 9.9, 15.5, 12, 5.9, 21.6], { close: true });
      a.rotate(p * 0.38, () => a.star(17.4, 5.8, 2.5 + 0.9 * q));
      a.star(5.5, 6.8, 1.5 + 0.7 * r);
      a.mark(19.3, 15.3, 1.2, { angle: 0.785 });
      break;

    case 'settings':
      a.rotate((p * Math.PI) / 3, () => {
        const points = [];
        for (let i = 0; i < 36; i += 1) {
          const angle = (i * Math.PI) / 18 - Math.PI / 2;
          const radius = i % 6 === 0 || i % 6 === 5 ? 7.1 : 8.9;
          points.push(12 + radius * Math.cos(angle), 12 + radius * Math.sin(angle));
        }
        a.poly(points, { close: true });
        a.circle(12, 12, 3.3);
        a.poly([9.7, 9.7, 12, 8.7, 12, 15.3, 9.7, 14.3], { close: true, fill: true, opacity: 0.25 });
      });
      break;

    case 'info':
    case 'help':
      a.ring();
      if (symbol === 'info') {
        a.mark(11.3, 6.9 - 1.4 * p, 1.4);
        a.poly([10.8, 11, 12.2, 11, 12.2, 17, 14, 17]);
      } else {
        a.path((s) =>
          s
            .m(9.1, 8.2 - p)
            .c(9.1, 4.6 - p, 16, 4.6 - q, 15.1, 9.3)
            .c(14.8, 10.8, 12, 11.1, 12, 13.8)
        );
        a.mark(11.3, 17, 1.4);
      }
      break;

    case 'warning':
      a.poly([12, 3.2, 21.9, 20.5, 4.2, 20.5, 2.2, 18.6], { close: true });
      a.path((s) => s.m(12, 8.4 - p).l(12, 13.4 - p), { width: 1.15 });
      a.mark(11.2, 16.6 - 0.5 * q, 1.6);
      break;

    case 'wifi':
    case 'wifiOff':
    case 'wifiWarning':
      for (let i = 0; i < 3; i += 1) {
        const x = 3.1 + 3 * i;
        const y = 8 + i * 3.8 - [p, q, r][i] * 1.5;
        a.path((s) => s.m(x, y).q(12, y - (6.4 - i * 2.1), 24 - x, y));
      }
      a.mark(11.15, 18.5, 1.7, { angle: 0.785 });
      if (symbol === 'wifiOff') a.line(3.2, 3.5, 20.8, 21.1);
      if (symbol === 'wifiWarning') {
        a.line(21.2, 12.4, 21.2, 16.3);
        a.mark(20.6, 18.8, 1.2);
      }
      break;

    case 'cloud':
      a.path((s) =>
        s
          .m(6.4, 18.6)
          .c(-0.3, 18.6, 0.5, 8, 6.8, 8.6)
          .c(7, 1.7 - p * 1.5, 18.2, 1.7 - q * 1.5, 18.2, 9.4)
          .c(24, 10.6, 22.6, 18.6, 18, 18.6)
          .z()
      );
      a.poly([14.4, 18.6, 17, 15.9, 17, 18.6], { close: true, fill: true, opacity: 0.23 });
      break;

    case 'globe':
      a.ring();
      a.ellipse(12 + 0.9 * p, 12, 3.9 - 1.8 * q, 8.4);
      a.line(3.6, 12, 20.4, 12);
      a.path((s) => s.m(5.6, 6.6).q(12, 10.3, 18.4, 6.6));
      a.path((s) => s.m(5.6, 17.4).q(12, 13.7, 18.4, 17.4));
      break;

    case 'phone':
      a.rotate(p * 0.14, () => {
        a.card(6.6, 2.8, 10.8, 18.4, { fold: 2.5, shade: 0.07 });
        a.line(10, 5.5, 13.7, 5.5);
        a.line(10.4, 18.5, 13.6, 18.5);
      });
      break;

    case 'laptop':
      a.card(4.5, 4.2 + 2.8 * p, 15, 12.2 - 2.8 * p, { fold: 2.6, shade: 0.08 });
      a.poly([4.5, 16.4, 2.3, 20.2, 21.7, 20.2, 19.5, 16.4]);
      a.line(10, 18.2, 14, 18.2);
      break;

    case 'branch':
      a.line(7, 6.5, 7, 17.5);
      a.path((s) => s.m(7, 14).c(7, 10, 17 + 1.5 * p, 13, 17 + 1.5 * p, 6.5));
      a.card(5.2, 2.8, 3.6, 3.6, { fold: 1, shade: 0.15 });
      a.card(15.2 + 1.5 * p, 2.8, 3.6, 3.6, { fold: 1, shade: 0.15 });
      a.card(5.2, 17.6, 3.6, 3.6, { fold: 1, shade: 0.15 });
      break;

    case 'personAdd':
      a.circle(9.2, 7 - 1.4 * p, 3.1);
      a.path((s) =>
        s
          .m(3.3, 20)
          .l(3.3, 18)
          .c(3.3, 12 - q, 15.1, 12 - q, 15.1, 18)
          .l(15.1, 20)
      );
      a.transform({ angle: (p * Math.PI) / 2, pivot: [19, 10] }, () => {
        a.line(19, 7.2, 19, 12.8);
        a.line(16.2, 10, 21.8, 10);
      });
      break;

    case 'eye': {
      const aperture = clamp(1 - clamp(p, 0, 1.15) * 0.8, 0.08, 1.3);
      a.path((s) =>
        s
          .m(2.7, 12)
          .c(7, 12 - 8 * aperture, 17, 12 - 8 * aperture, 21.3, 12)
          .c(17, 12 + 8 * aperture, 7, 12 + 8 * aperture, 2.7, 12)
          .z()
      );
      a.ellipse(12, 12, 2.9, 2.9 * aperture);
      a.circle(12, 12, 0.9 * aperture, { fill: true });
      if (v > 0) {
        const t = clamp(v, 0, 1);
        a.line(4, 4, 4 + t * 16, 4 + t * 16, { opacity: t });
      }
      break;
    }

    case 'battery':
      a.card(2.8, 7, 16.5, 10, { fold: 1.7, shade: 0 });
      a.line(21.8, 10, 21.8, 14);
      a.rect(5.2, 9.4, 11.7, 5.2, { radius: 0.2, fill: true });
      break;

    case 'charging':
      a.poly([13.1, 2.7, 5.3, 12.8, 11.2, 12.8, 10.6, 21.3, 18.7, 10.2, 12.8, 10.2], { close: true, fill: true });
      break;

    case 'tools':
      a.transform({ angle: p * 0.17, scale: 0.94 }, () =>
        a.path((s) =>
          s
            .m(13, 5.1)
            .c(14.1, 2.5, 16.8, 2, 19, 3)
            .l(15.5, 6.5)
            .l(17.5, 8.5)
            .l(21, 5)
            .c(23.1, 10, 18.7, 13.1, 15.3, 11.8)
            .l(7.1, 20)
            .c(4.2, 22.9, 1.1, 19.8, 4, 16.9)
            .l(12.3, 8.6)
            .q(11.5, 7, 13, 5.1)
        )
      );
      break;

    case 'shield':
      a.path((s) =>
        s.m(12, 2.9).l(19.7, 5.5).l(18.7, 14).q(17.5, 18.6, 12, 21.2).q(6.5, 18.6, 5.3, 14).l(4.3, 5.5).z()
      );
      a.poly([8, 11.7 + q, 10.8, 14.4 + 0.5 * q, 16, 9.2 - p]);
      break;

    /* ---- Web 现有调用补充符号（同样使用折纸语法） ---- */
    case 'chart':
      a.line(3.8, 20.2, 20.2, 20.2);
      a.rect(5.2, 13.6 - p * 1.2, 2.7, 6.6 + p * 1.2, { fill: true, opacity: 0.18 + active * 0.12 });
      a.rect(5.2, 13.6 - p * 1.2, 2.7, 6.6 + p * 1.2);
      a.rect(10.6, 8.8 - q * 1.2, 2.7, 11.4 + q * 1.2);
      a.rect(16, 11.2 - r * 1.2, 2.7, 9 + r * 1.2);
      a.mark(4.2, 18.4, 1.1, { angle: Math.PI / 4 });
      break;

    case 'palette':
      a.ring();
      a.circle(12, 12, 5.9, { fill: true, opacity: 0.08 + active * 0.08 });
      a.circle(12, 12, 5.9);
      a.circle(9.4, 9.4, 1.2, { fill: true });
      a.circle(14.8, 9.2, 1.2, { fill: true });
      a.circle(9.9, 14.6, 1.2, { fill: true });
      a.mark(15, 14.6, 1.6, { angle: Math.PI / 4 });
      break;

    case 'haptics':
      a.card(8.6, 3.2, 6.8, 17.6, { fold: 2.2, shade: 0.07 });
      a.line(10.6, 18.2, 13.4, 18.2);
      a.path((s) => s.m(5.4, 9).q(3.6, 12, 5.4, 15));
      a.path((s) => s.m(18.6, 9).q(20.4, 12, 18.6, 15));
      a.mark(11.2, 11.8, 1.4, { angle: Math.PI / 4 });
      break;

    case 'archive':
      a.card(3.5, 7, 17, 12.6, { fold: 3, shade: 0.08 });
      a.line(2.8, 7, 21.2, 7);
      a.rect(9, 4.6, 6, 2.4, { fill: true, opacity: 0.2 });
      a.rect(9, 4.6, 6, 2.4);
      a.line(9.5, 12.4, 14.5, 12.4);
      a.mark(17.3, 15.8, 1.2);
      break;

    default:
      break;
  }
  return a.strokes;
}

/* ------------------------------------------------------------------ *
 * 渲染与时钟
 * ------------------------------------------------------------------ */

const SVG_NS = 'http://www.w3.org/2000/svg';
const states = new WeakMap();
const svgStates = new WeakMap();
const tracking = new Set();
let rafId = 0;
let installed = false;
let ro = null;
let contrastMedia = null;

const debug = {
  entrance: null,
  gesture: null,
  contact: null,
  morph: null,
  ambient: null,
  frames: 0,
};

function animationsOff() {
  if (prefersReducedMotion()) return true;
  return typeof document !== 'undefined' && !!document.documentElement?.classList?.contains('wk-no-anim-icons');
}

function baseWidthFor(svg) {
  if (contrastMedia?.matches) return 2.05;
  const rect = svg.getBoundingClientRect();
  const size = Math.min(rect.width || 24, rect.height || 24);
  return size > 0 && size < 18 ? 1.9 : 1.72;
}

function isActiveHost(host) {
  return (
    host.classList?.contains('is-active') ||
    host.getAttribute?.('aria-pressed') === 'true' ||
    host.dataset?.archActive === 'true'
  );
}

function ensureLayer(svg, name) {
  let layer = svg.querySelector(`g[data-arch-layer="${name}"]`);
  if (!layer) {
    layer = document.createElementNS(SVG_NS, 'g');
    layer.setAttribute('data-arch-layer', name);
    svg.appendChild(layer);
  }
  return layer;
}

function renderLayer(layer, pose, gesture, alpha, baseW) {
  if (alpha <= 0) {
    if (layer.style.display !== 'none') layer.style.display = 'none';
    return;
  }
  if (layer.style.display === 'none') layer.style.display = '';
  const strokes = drawSymbol(pose, gesture);
  let paths = layer.__wkPaths;
  if (!paths) {
    paths = [];
    layer.__wkPaths = paths;
  }
  while (paths.length < strokes.length) {
    const el = document.createElementNS(SVG_NS, 'path');
    layer.appendChild(el);
    paths.push(el);
  }
  while (paths.length > strokes.length) {
    const el = paths.pop();
    el.remove();
  }
  for (let i = 0; i < strokes.length; i += 1) {
    const stroke = strokes[i];
    const el = paths[i];
    if (el.__wkD !== stroke.d) {
      el.setAttribute('d', stroke.d);
      el.__wkD = stroke.d;
    }
    const fill = stroke.fill ? 'currentColor' : 'none';
    if (el.__wkFill !== fill) {
      el.setAttribute('fill', fill);
      el.__wkFill = fill;
    }
    const strokeColor = stroke.fill ? 'none' : 'currentColor';
    if (el.__wkStroke !== strokeColor) {
      el.setAttribute('stroke', strokeColor);
      el.__wkStroke = strokeColor;
    }
    const opacity = Math.round(clamp(stroke.opacity * alpha, 0, 1) * 1000) / 1000;
    if (opacity >= 1) {
      if (el.__wkOpacity !== 1) {
        el.removeAttribute('opacity');
        el.__wkOpacity = 1;
      }
    } else if (el.__wkOpacity !== opacity) {
      el.setAttribute('opacity', String(opacity));
      el.__wkOpacity = opacity;
    }
    const width = Math.round(baseW * stroke.width * 1000) / 1000;
    if (el.__wkWidth !== width) {
      el.setAttribute('stroke-width', String(width));
      el.__wkWidth = width;
    }
  }
}

function paint(state, gesture) {
  const now = performance.now();
  const from = state.layers.from;
  const to = state.layers.to;
  if (state.morph?.active) {
    const linear = clamp((now - state.morph.t0) / MORPH_MS, 0, 1);
    const t = STATE_CURVE(linear);
    const { fromPose, toPose } = state.morph;
    if (fromPose.symbol === toPose.symbol) {
      renderLayer(from, lerpPose(fromPose, toPose, t), gesture, 1, state.baseW);
      renderLayer(to, toPose, gesture, 0, state.baseW);
    } else {
      renderLayer(from, fromPose, gesture, 1 - t, state.baseW);
      renderLayer(to, toPose, gesture, t, state.baseW);
    }
    if (linear >= 1) {
      state.morph = null;
      state.pose = toPose;
      state.symbol = state.pendingSymbol || state.symbol;
      if (debug.morph && debug.morph.end == null) {
        debug.morph.end = performance.now();
        debug.morph.elapsed = Math.round(debug.morph.end - debug.morph.start);
      }
      state.svg.dataset.archHydrated = state.symbol;
      renderLayer(from, state.pose, gesture, 1, state.baseW);
      renderLayer(to, state.pose, gesture, 0, state.baseW);
    }
  } else {
    renderLayer(from, state.pose, gesture, 1, state.baseW);
    renderLayer(to, state.pose, gesture, 0, state.baseW);
  }
}

function currentGesture(state, now = performance.now()) {
  let gesture = REST;
  let phase = 1;
  if (state.gesture.active) {
    const linear = clamp((now - state.gesture.t0) / state.gesture.duration, 0, 1);
    phase = clamp((linear - state.gesture.start) / state.gesture.span, 0, 1);
    if (linear >= 1) phase = 1;
    gesture = sampleGesture(phase, state.gesture.origin);
    if (phase >= 1) {
      state.gesture.active = false;
      finishGesture(state);
    }
  }
  let press = 0;
  if (state.contact.active) {
    const t = clamp((now - state.contact.t0) / state.contact.duration, 0, 1);
    state.contact.value = lerp(state.contact.from, state.contact.to, t);
    if (t >= 1) state.contact.active = false;
  }
  if (state.contact.value > 0) press = easeOutCubic(state.contact.value) * 0.16;
  return {
    phase,
    gesture: {
      lead: clamp(gesture.lead + press, -0.3, 1.2),
      follow: clamp(gesture.follow + press, -0.3, 1.2),
      trail: clamp(gesture.trail + press, -0.3, 1.2),
    },
  };
}

function stepState(state, now) {
  const { phase, gesture } = currentGesture(state, now);
  const waiting = state.gesture.active && phase <= 0 && !state.contact.active && !state.morph?.active;
  let dirty = true;
  state.frames += 1;
  debug.frames += 1;
  if (waiting) dirty = false;
  if (!state.gesture.active && !state.contact.active && !state.morph?.active) dirty = !state.settled;
  if (dirty) {
    paint(state, gesture);
    state.settled = !state.gesture.active && !state.contact.active && !state.morph?.active;
  }
  if (typeof window !== 'undefined' && window.__wkArchDebug) {
    const svg = state.svg;
    svg.dataset.archClock = state.gesture.active
      ? 'gesture'
      : state.morph?.active
        ? 'morph'
        : state.contact.active
          ? 'contact'
          : 'rest';
    svg.dataset.archPhase = `${phase.toFixed(3)}|${gesture.lead.toFixed(3)}|${gesture.follow.toFixed(3)}|${gesture.trail.toFixed(3)}`;
    svg.dataset.archPress = state.contact.value.toFixed(3);
    svg.dataset.archFrames = String(state.frames);
  }
  return state.gesture.active || state.contact.active || !!state.morph?.active;
}

function tick(now) {
  rafId = 0;
  for (const state of [...tracking]) {
    if (!stepState(state, now)) tracking.delete(state);
  }
  if (tracking.size) rafId = requestAnimationFrame(tick);
}

function kick(state) {
  state.settled = false;
  tracking.add(state);
  if (!rafId && typeof requestAnimationFrame !== 'undefined') rafId = requestAnimationFrame(tick);
}

function startGesture(state, { entranceDelay = null } = {}) {
  if (animationsOff()) {
    settleState(state);
    return;
  }
  const now = performance.now();
  const current = currentGesture(state, now).phase;
  state.gesture.origin = sampleGesture(current, state.gesture.origin);
  state.gesture.start = entranceDelay == null ? 0 : entranceDelay / ENTRANCE_MS;
  state.gesture.span = entranceDelay == null ? 1 : ENTRANCE_SPAN_MS / ENTRANCE_MS;
  state.gesture.duration = entranceDelay == null ? DURATION_MS : ENTRANCE_MS;
  state.gesture.t0 = now;
  state.gesture.phase = 0;
  state.gesture.active = true;
  state.settled = false;
  if (state.ambientTimer) {
    clearTimeout(state.ambientTimer);
    state.ambientTimer = 0;
  }
  debug.gesture = {
    symbol: state.symbol,
    entrance: entranceDelay != null,
    delay: entranceDelay || 0,
    start: now,
    duration: state.gesture.duration,
    span: state.gesture.span,
    fromPhase: current,
    end: null,
  };
  kick(state);
}

function finishGesture(state) {
  if (debug.gesture && debug.gesture.end == null && !debug.gesture.entrance) {
    debug.gesture.end = performance.now();
    debug.gesture.elapsed = Math.round(debug.gesture.end - debug.gesture.start);
  }
  if (state.ambient && state.visible && !animationsOff() && state.host.isConnected) {
    if (state.ambientTimer) clearTimeout(state.ambientTimer);
    state.ambientTimer = setTimeout(() => {
      state.ambientTimer = 0;
      if (!state.host.isConnected || animationsOff() || !visibleOnScreen(state)) return;
      debug.ambient = { symbol: state.symbol, at: performance.now() };
      startGesture(state);
    }, AMBIENT_REST_MS);
  }
}

function startContact(state, target, duration) {
  if (animationsOff()) return;
  const now = performance.now();
  const current = state.contact.active
    ? lerp(state.contact.from, state.contact.to, clamp((now - state.contact.t0) / state.contact.duration, 0, 1))
    : state.contact.value;
  state.contact.from = current;
  state.contact.to = target;
  state.contact.t0 = now;
  state.contact.duration = duration;
  state.contact.active = true;
  state.settled = false;
  debug.contact = { target, from: current, start: now, duration, end: null };
  kick(state);
}

function settleState(state) {
  state.gesture.active = false;
  state.gesture.origin = REST;
  state.gesture.phase = 1;
  state.contact.active = false;
  state.contact.value = 0;
  state.morph = null;
  state.settled = true;
  if (state.ambientTimer) {
    clearTimeout(state.ambientTimer);
    state.ambientTimer = 0;
  }
  paint(state, REST);
}

function morphState(state, name, active = state.pose.active > 0.5) {
  const targetPose = poseOf(name, active);
  if (!targetPose) return false;
  if (samePose(state.pose, targetPose) && !state.morph?.active) {
    state.symbol = resolveName(name);
    state.svg.dataset.archHydrated = state.symbol;
    return true;
  }
  const current = state.morph?.active
    ? (() => {
        const t = STATE_CURVE(clamp((performance.now() - state.morph.t0) / MORPH_MS, 0, 1));
        return lerpPose(state.morph.fromPose, state.morph.toPose, t);
      })()
    : state.pose;
  state.pendingSymbol = resolveName(name);
  if (animationsOff()) {
    state.morph = null;
    state.pose = targetPose;
    state.symbol = state.pendingSymbol;
    state.settled = true;
    paint(state, REST);
    return true;
  }
  state.morph = {
    fromPose: current,
    toPose: targetPose,
    t0: performance.now(),
    active: true,
  };
  state.symbol = resolveName(name);
  state.settled = false;
  debug.morph = {
    from: `${current.symbol}:${current.variant}`,
    to: `${targetPose.symbol}:${targetPose.variant}`,
    start: performance.now(),
    duration: MORPH_MS,
    end: null,
  };
  kick(state);
  return true;
}

function visibleOnScreen(state) {
  if (!state.host?.isConnected) return false;
  const rect = state.svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  return (
    rect.bottom > 0 && rect.right > 0 && rect.top < (window.innerHeight || 0) && rect.left < (window.innerWidth || 0)
  );
}

/* ---- 入场行级级联 ---- */
let entranceQueue = [];
let entranceScheduled = false;
let entranceRetries = 0;

function queueEntrance(state) {
  if (animationsOff()) return;
  entranceQueue.push(state);
  if (entranceScheduled) return;
  entranceScheduled = true;
  requestAnimationFrame(flushEntrance);
}

function flushEntrance() {
  entranceScheduled = false;
  const now = performance.now();
  const entries = [];
  const retry = [];
  for (const state of entranceQueue) {
    if (states.get(state.host) !== state || !state.host.isConnected) continue;
    if (!visibleOnScreen(state)) {
      const rect = state.svg.getBoundingClientRect();
      if ((!rect.width || !rect.height) && retry.length < 40) retry.push(state);
      continue;
    }
    const rect = state.svg.getBoundingClientRect();
    entries.push({ state, y: rect.top + rect.height / 2 });
  }
  entranceQueue = retry;
  if (retry.length && entranceRetries < 2) {
    entranceRetries += 1;
    entranceScheduled = true;
    requestAnimationFrame(flushEntrance);
  } else {
    entranceRetries = 0;
  }
  if (!entries.length) return;
  entries.sort((a, b) => a.y - b.y);
  const rows = [];
  for (const entry of entries) {
    if (!rows.length || entry.y - rows[rows.length - 1].y0 > 16) rows.push({ y0: entry.y, states: [] });
    rows[rows.length - 1].states.push(entry.state);
  }
  const delays = [];
  rows.forEach((row, i) => {
    const delay = rows.length === 1 ? 0 : Math.round((i * 360) / (rows.length - 1));
    delays.push(delay);
    row.states.forEach((state) => startGesture(state, { entranceDelay: delay }));
  });
  debug.entrance = {
    at: now,
    rows: rows.length,
    icons: entries.length,
    delays,
    duration: ENTRANCE_MS,
    span: ENTRANCE_SPAN_MS,
  };
}

/* ---- hydrate ---- */
function buildState(host, name, active) {
  let svg = host.tagName?.toLowerCase() === 'svg' ? host : host.querySelector('svg');
  if (!svg) {
    svg = document.createElementNS(SVG_NS, 'svg');
    host.prepend(svg);
  }
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.removeAttribute('width');
  svg.removeAttribute('height');
  svg.classList.add('wk-arch-icon');
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  const from = ensureLayer(svg, 'from');
  const to = ensureLayer(svg, 'to');
  const state = {
    host,
    svg,
    symbol: name,
    pose: poseOf(name, active),
    baseW: baseWidthFor(svg),
    layers: { from, to },
    gesture: {
      active: false,
      t0: 0,
      duration: DURATION_MS,
      start: 0,
      span: 1,
      phase: 1,
      origin: REST,
    },
    contact: { active: false, from: 0, to: 0, t0: 0, duration: CONTACT_DOWN_MS, value: 0 },
    morph: null,
    ambient: false,
    ambientTimer: 0,
    frames: 0,
    settled: true,
    visible: true,
    pendingSymbol: name,
  };
  states.set(host, state);
  svgStates.set(svg, state);
  svg.dataset.archHydrated = name;
  paint(state, REST);
  if (ro && typeof ro.observe === 'function') ro.observe(svg);
  state.baseW = baseWidthFor(svg);
  paint(state, REST);
  if (
    host.hasAttribute('data-arch-ambient') ||
    host.closest?.('.panel-empty, .shelf-empty, .empty-state, .wk-empty, .error-state, .stats-empty')
  ) {
    state.ambient = true;
  }
  queueEntrance(state);
  return state;
}

function hydrateOne(host) {
  if (!host || host.nodeType !== 1) return;
  const raw = host.getAttribute('data-arch-icon');
  const name = resolveName(raw);
  if (!name) return;
  const active = isActiveHost(host);
  const existing = states.get(host);
  if (existing) {
    if (existing.symbol === name) {
      existing.svg.dataset.archHydrated = name;
      return;
    }
    morphState(existing, name, active);
    existing.svg.dataset.archHydrated = name;
    return;
  }
  buildState(host, name, active);
}

/** 将容器内带 data-arch-icon 的 <button>/<svg> 注入折纸矢量结构 */
export function hydrateArchiveIcons(root = document) {
  if (!root?.querySelectorAll) return;
  root.querySelectorAll('[data-arch-icon]').forEach(hydrateOne);
  scheduleHalftone();
}

function findHost(targetEl) {
  if (!targetEl) return null;
  if (targetEl.nodeType === 11) return null;
  if (targetEl.matches?.('[data-arch-icon]')) return targetEl;
  return targetEl.closest?.('[data-arch-icon]') || targetEl.querySelector?.('[data-arch-icon]') || null;
}

/** 播放一次完整的 640ms 三段级联折纸手势（重复触发保留旧姿态并在 24% 内融合） */
export function playArchiveIcon(targetEl) {
  const host = findHost(targetEl);
  const state = host ? states.get(host) : null;
  if (!state) return false;
  if (animationsOff()) {
    settleState(state);
    return true;
  }
  startGesture(state);
  return true;
}

/** 380ms 状态连续几何形变（7 组真实 Morph） */
export function morphArchiveIcon(targetEl, name, active = false) {
  const host = findHost(targetEl);
  const state = host ? states.get(host) : null;
  if (!state) return false;
  return morphState(state, name, active);
}

/** 静息呼吸：静息 2600ms 后重播一次手势 */
export function setArchiveIconAmbient(targetEl, on = true) {
  const host = findHost(targetEl);
  const state = host ? states.get(host) : null;
  if (!state) return false;
  state.ambient = !!on;
  if (!on && state.ambientTimer) {
    clearTimeout(state.ambientTimer);
    state.ambientTimer = 0;
  }
  if (on && !state.gesture.active && !animationsOff()) finishGesture(state);
  return true;
}

export function archiveIconDebug() {
  return {
    ...debug,
    tracking: tracking.size,
    hydrated: document.querySelectorAll('[data-arch-icon] .wk-arch-icon, svg.wk-arch-icon').length,
    symbols: ARCHIVE_SYMBOLS.length,
  };
}

/** 读取某个图标当前的符号/姿态/时钟状态（验收采样用） */
export function inspectArchiveIcon(targetEl) {
  const host = findHost(targetEl);
  const state = host ? states.get(host) : null;
  if (!state) return null;
  return {
    name: state.symbol,
    family: state.pose.symbol,
    variant: state.pose.variant,
    active: state.pose.active,
    clock: state.gesture.active ? 'gesture' : state.morph?.active ? 'morph' : state.contact.active ? 'contact' : 'rest',
    phase: state.gesture.phase,
    contact: state.contact.value,
    baseWidth: state.baseW,
    paths: state.svg.querySelectorAll('path').length,
    ambient: state.ambient,
    frames: state.frames,
  };
}

/* ---- 全局时钟/事件 ---- */
function installGlobal() {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  let pressedHost = null;
  document.addEventListener(
    'pointerdown',
    (event) => {
      const host = event.target?.closest?.('[data-arch-icon]');
      if (!host) return;
      const state = states.get(host);
      if (!state || pressedHost === host) return;
      pressedHost = host;
      startContact(state, 1, CONTACT_DOWN_MS);
    },
    { passive: true, capture: true }
  );
  const release = () => {
    if (!pressedHost) return;
    const state = states.get(pressedHost);
    if (state) startContact(state, 0, CONTACT_UP_MS);
    pressedHost = null;
  };
  document.addEventListener('pointerup', release, { passive: true, capture: true });
  document.addEventListener('pointercancel', release, { passive: true, capture: true });
  window.addEventListener('blur', release);

  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const state = svgStates.get(entry.target);
        if (!state) continue;
        const next = baseWidthFor(state.svg);
        if (next !== state.baseW) {
          state.baseW = next;
          paint(state, currentGesture(state).gesture);
          changed = true;
        }
      }
      if (changed && window.__wkArchDebug) debug.widthChanges = (debug.widthChanges || 0) + 1;
    });
  }

  contrastMedia = window.matchMedia?.('(prefers-contrast: more)') || null;
  contrastMedia?.addEventListener?.('change', () => {
    document.querySelectorAll('svg.wk-arch-icon').forEach((svg) => {
      const state = svgStates.get(svg);
      if (!state) return;
      state.baseW = baseWidthFor(svg);
      paint(state, currentGesture(state).gesture);
    });
  });

  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes' && record.attributeName === 'data-arch-icon') {
          const host = record.target;
          const state = states.get(host);
          const name = resolveName(host.getAttribute('data-arch-icon'));
          if (state && name && state.symbol !== name) morphState(state, name);
        }
      }
    }).observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['data-arch-icon'] });

    // 选中态（.is-active / aria-pressed）也走 380ms 姿态 Morph，而不是硬切。
    new MutationObserver((records) => {
      for (const record of records) {
        const host = record.target;
        if (!host?.matches?.('[data-arch-icon]')) continue;
        const state = states.get(host);
        if (!state) continue;
        const active = isActiveHost(host);
        if (Math.abs(state.pose.active - (active ? 1 : 0)) < 0.01) continue;
        morphState(state, state.symbol, active);
      }
    }).observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['class', 'aria-pressed'],
    });

    new MutationObserver(() => {
      if (!animationsOff()) return;
      document.querySelectorAll('svg.wk-arch-icon').forEach((svg) => {
        const state = svgStates.get(svg);
        if (state && (state.gesture.active || state.contact.active || state.morph?.active)) settleState(state);
      });
      tracking.clear();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  }
}

let halftoneScheduled = false;
function scheduleHalftone() {
  if (halftoneScheduled || typeof window === 'undefined') return;
  halftoneScheduled = true;
  window.requestAnimationFrame(() => {
    halftoneScheduled = false;
    import('./halftone.js').then((mod) => mod.mountHalftoneSurfaces?.(document)).catch(() => {});
  });
}

if (typeof window !== 'undefined') {
  installGlobal();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => scheduleHalftone(), { once: true });
  } else {
    scheduleHalftone();
  }
  window.wkArchiveIcons = {
    version: '0.5.6-p1i',
    hydrate: hydrateArchiveIcons,
    play: playArchiveIcon,
    morph: morphArchiveIcon,
    setAmbient: setArchiveIconAmbient,
    frame: archiveIconFrame,
    debug: archiveIconDebug,
    inspect: inspectArchiveIcon,
    symbols: ARCHIVE_SYMBOLS.slice(),
    webSymbols: Object.keys(WEB_ALIAS),
    clocks: {
      gesture: DURATION_MS,
      morph: MORPH_MS,
      entrance: ENTRANCE_MS,
      entranceSpan: ENTRANCE_SPAN_MS,
      ambient: AMBIENT_REST_MS,
      pressDown: CONTACT_DOWN_MS,
      pressUp: CONTACT_UP_MS,
      stateCurve: [0.18, 1.28, 0.32, 1],
      keyframes: { times: TIMES.slice(), values: VALUES.slice() },
    },
  };
}
