/**
 * 精确对齐 Flutter ColorScheme.fromSeed(DynamicSchemeVariant.tonalSpot)
 * 与 AppTonalColors.forScheme 的染色规则。
 * 参考：REA-DELTA.md A.2 / 片段 2
 */
const SRGB_TO_XYZ = [
  [0.41233895, 0.35762064, 0.18051042],
  [0.2126, 0.7152, 0.0722],
  [0.01932141, 0.11916382, 0.95034478],
];
const XYZ_TO_SRGB = [
  [3.2413774792388685, -1.5376652402851851, -0.49885366846268053],
  [-0.9691452513005321, 1.8758853451067872, 0.04156585616912061],
  [0.05562093689691305, -0.20395524564742123, 1.0571799111220335],
];
const M_CAM16 = [
  [0.401288, 0.650173, -0.051461],
  [-0.250268, 1.204414, 0.045854],
  [-0.002079, 0.048952, 0.953127],
];
const INV_CAM16 = [
  [1.86206786, -1.01125463, 0.14918677],
  [0.38752654, 0.62144744, -0.00897398],
  [-0.0158415, -0.03412294, 1.04996444],
];

const lin = (c) => {
  const n = c / 255;
  return n <= 0.040449936 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
};
const delin = (c) => {
  const n = c / 100;
  const d = n <= 0.0031308 ? n * 12.92 : 1.055 * n ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(d * 255)));
};
const yFromLstar = (l) => (l > 8 ? 100 * ((l + 16) / 116) ** 3 : (100 * l) / (24389 / 27));
const toHex = ([r, g, b]) =>
  '#' +
  [r, g, b]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
/** @returns {[number, number, number]} */
const lerpRgb = (a, b, t) =>
  /** @type {[number, number, number]} */ ([0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)));

const VC = (() => {
  const wp = [95.047, 100, 108.883];
  const lum = ((200 / Math.PI) * yFromLstar(50)) / 100;
  const w = M_CAM16.map((row) => row[0] * wp[0] + row[1] * wp[1] + row[2] * wp[2]);
  const d = Math.max(0, Math.min(1, 1 - (1 / 3.6) * Math.exp((-lum - 42) / 92)));
  const rgbD = w.map((v) => d * (100 / v) + 1 - d);
  const k = 1 / (5 * lum + 1);
  const k4 = k ** 4;
  const fl = k4 * lum + 0.1 * (1 - k4) ** 2 * (5 * lum) ** (1 / 3);
  const n = yFromLstar(50) / 100;
  const z = 1.48 + Math.sqrt(n);
  const nbb = 0.725 / n ** 0.2;
  const rgbA = w.map((v, i) => {
    const t = ((fl * rgbD[i] * v) / 100) ** 0.42;
    return (400 * t) / (t + 27.13);
  });
  return { n, z, nbb, ncb: nbb, c: 0.69, nc: 1.0, fl, rgbD, aw: (2 * rgbA[0] + rgbA[1] + 0.05 * rgbA[2]) * nbb };
})();

export function hexToHue(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  const rgb = [lin((n >> 16) & 255) * 100, lin((n >> 8) & 255) * 100, lin(n & 255) * 100];
  const xyz = SRGB_TO_XYZ.map((r) => r[0] * rgb[0] + r[1] * rgb[1] + r[2] * rgb[2]);
  const cam = M_CAM16.map((r, i) => (r[0] * xyz[0] + r[1] * xyz[1] + r[2] * xyz[2]) * VC.rgbD[i]);
  const aA = cam.map((v) => {
    const t = ((VC.fl * Math.abs(v)) / 100) ** 0.42;
    return (Math.sign(v) * 400 * t) / (t + 27.13);
  });
  const a = (11 * aA[0] - 12 * aA[1] + aA[2]) / 11;
  const b = (aA[0] + aA[1] - 2 * aA[2]) / 9;
  return ((((Math.atan2(b, a) * 180) / Math.PI) % 360) + 360) % 360;
}

/** @returns {[number, number, number]} */
export function solveHct(hueDeg, chroma, tone) {
  if (chroma < 1e-4 || tone <= 0.001 || tone >= 99.999) {
    const v = delin(yFromLstar(tone));
    return [v, v, v];
  }
  const rad = ((((hueDeg % 360) + 360) % 360) * Math.PI) / 180;
  const y = yFromLstar(tone);
  const solveJ = (ch) => {
    let lo = 0;
    let hi = 100;
    let linRgb = null;
    for (let k = 0; k < 30; k += 1) {
      const jm = (lo + hi) * 0.5;
      const alpha = ch / Math.sqrt(Math.max(1e-12, jm / 100));
      const t = (alpha / (1.64 - 0.29 ** VC.n) ** 0.73) ** (1 / 0.9);
      const eH = 0.25 * (Math.cos(rad + 2) + 3.8);
      const ac = VC.aw * (jm / 100) ** (1 / (VC.c * VC.z));
      const p1 = eH * (50000 / 13) * VC.nc * VC.ncb;
      const p2 = ac / VC.nbb;
      const sin = Math.sin(rad);
      const cos = Math.cos(rad);
      const g = (23 * (p2 + 0.305) * t) / (23 * p1 + 11 * t * cos + 108 * t * sin);
      const a = g * cos;
      const b = g * sin;
      const rA = (460 * p2 + 451 * a + 288 * b) / 1403;
      const gA = (460 * p2 - 891 * a - 261 * b) / 1403;
      const bA = (460 * p2 - 220 * a - 6300 * b) / 1403;
      if (Math.abs(rA) >= 400 || Math.abs(gA) >= 400 || Math.abs(bA) >= 400) return null;
      const inv = (v) =>
        Math.sign(v) * (100 / VC.fl) * Math.max(0, (27.13 * Math.abs(v)) / (400 - Math.abs(v))) ** (1 / 0.42);
      const f = [inv(rA) / VC.rgbD[0], inv(gA) / VC.rgbD[1], inv(bA) / VC.rgbD[2]];
      const xyz = INV_CAM16.map((r) => r[0] * f[0] + r[1] * f[1] + r[2] * f[2]);
      linRgb = XYZ_TO_SRGB.map((r) => r[0] * xyz[0] + r[1] * xyz[1] + r[2] * xyz[2]);
      const ym = 0.2126 * linRgb[0] + 0.7152 * linRgb[1] + 0.0722 * linRgb[2];
      if (ym < y) lo = jm;
      else hi = jm;
    }
    return linRgb;
  };
  let cLo = 0;
  let cHi = chroma;
  let best = null;
  const direct = solveJ(chroma);
  if (direct && direct.every((v) => v >= -1e-4 && v <= 100.0001)) best = direct;
  else {
    for (let i = 0; i < 28; i += 1) {
      const mid = (cLo + cHi) * 0.5;
      const res = solveJ(mid);
      if (res && res.every((v) => v >= 0 && v <= 100)) {
        cLo = mid;
        best = res;
      } else cHi = mid;
    }
  }
  if (!best) {
    const v = delin(y);
    return [v, v, v];
  }
  return /** @type {[number, number, number]} */ (best.map((v) => delin(Math.max(0, Math.min(100, v)))));
}

/** 传入任意 seed（如 '#887AA5'）与 isDark，返回完整 CSS Token 映射 */
export function buildMonetTokens(seedHex, isDark = false) {
  const h = hexToHue(seedHex);
  const p = (t) => solveHct(h, 36, t);
  const s = (t) => solveHct(h, 16, t);
  const tr = (t) => solveHct((h + 60) % 360, 24, t);
  const n = (t) => solveHct(h, 6, t);
  const nv = (t) => solveHct(h, 8, t);

  const surface = n(isDark ? 6 : 98);
  const surfaceLow = n(isDark ? 10 : 96);
  const lowest = n(isDark ? 4 : 100);
  const onSurface = n(isDark ? 90 : 10);
  const containerHighest = n(isDark ? 22 : 90);
  const primary = p(isDark ? 80 : 40);
  const primaryContainer = p(isDark ? 30 : 90);
  const milk = lerpRgb(lowest, primaryContainer, 0.18);
  // P0-01：Monet Dark 的玻璃 tint 来自 lerp(onSurface, surfaceContainerLow, opacity)，
  // 绝不能再把 --wk-milk-rgb 写死成 surfaceLow（会使统计胶囊/弹层发死黑且不随透明度插值）。
  // 这里同时给出 Light 的染色乳白与 Dark 的默认 .87 tint，首帧（glass.js 尚未接管时）也正确。
  const darkTint = lerpRgb(onSurface, surfaceLow, 0.87);
  const tint = isDark ? darkTint : milk;

  return {
    '--wk-primary': toHex(primary),
    '--wk-on-primary': toHex(p(isDark ? 20 : 100)),
    '--wk-primary-container': toHex(primaryContainer),
    '--wk-secondary': toHex(s(isDark ? 80 : 40)),
    '--wk-tertiary': toHex(tr(isDark ? 80 : 40)),
    '--wk-tertiary-container': toHex(tr(isDark ? 30 : 90)),
    '--wk-surface': toHex(surface),
    '--wk-page-start': toHex(surface),
    '--wk-page-end': toHex(surfaceLow),
    '--wk-container-lowest': toHex(lowest),
    '--wk-container-low': toHex(surfaceLow),
    '--wk-container': toHex(n(isDark ? 12 : 94)),
    '--wk-container-high': toHex(n(isDark ? 17 : 92)),
    '--wk-container-highest': toHex(containerHighest),
    '--wk-on-surface': toHex(onSurface),
    '--wk-on-surface-variant': toHex(nv(isDark ? 80 : 30)),
    '--wk-outline': toHex(nv(isDark ? 60 : 50)),
    '--wk-outline-variant': toHex(nv(isDark ? 30 : 80)),
    '--wk-milk': toHex(milk),
    '--wk-book-face': toHex(milk),
    '--wk-milk-rgb': milk.join(', '),
    '--wk-glass-tint': toHex(tint),
    '--wk-glass-tint-rgb': tint.join(', '),
    // G5 Monet（app_palette.dart:166-192）：darkMilk=onSurface、glassSurface=surfaceContainerLow；
    // 滑块 thumb：Dark=onSurface、Light=surfaceContainerLowest；轨道=surfaceContainerHighest。
    '--wk-dark-milk': toHex(onSurface),
    '--wk-glass-surface': toHex(surfaceLow),
    '--wk-switch-thumb': toHex(isDark ? onSurface : lowest),
    '--wk-switch-track': toHex(containerHighest),
  };
}

/** 6 组预置主色（源码 palette_settings_page.dart:219-226） */
export const PRESET_SEEDS = [
  { key: 'wusong', label: '雾松', seed: '#607D71' },
  { key: 'qianhai', label: '浅海', seed: '#547D98' },
  { key: 'yuanwei', label: '鸢尾', seed: '#887AA5' },
  { key: 'yanzhi', label: '胭脂', seed: '#A06A77' },
  { key: 'maisui', label: '麦穗', seed: '#9B8452' },
  { key: 'shimo', label: '石墨', seed: '#72767D' },
];

/* ==========================================================================
   FIX-P2-03：图片取色 QuantizerCelebi(64) + Score(6)
   对照 palette_image.dart:11-88 / quantizer_celebi.dart / score.dart：
   1) 图片缩到长边 <=256px，alpha>=128 的像素叠白底；
   2) 32³ RGB 直方图（每通道 5bit）做方差最小化的递归盒分裂，最多 64 色；
   3) Score 按 population × 色相占比 × 彩度 × 明度打分，取前 6 个且色相彼此分离。
   纯 JS 实现，无第三方依赖，可在主线程 ~ms 级完成。
   ========================================================================== */

export function rgbToHex(r, g, b) {
  const to = (v) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`.toUpperCase();
}

export function hexToRgb(hex) {
  const raw = String(hex || '')
    .replace('#', '')
    .trim();
  const full =
    raw.length === 3
      ? raw
          .split('')
          .map((c) => c + c)
          .join('')
      : raw.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (!Number.isFinite(num)) return { r: 0, g: 0, b: 0 };
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

/** RGB(0-255/0-1) → { h:0-360, s:0-1, v:0-1 } */
export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToRgb(h, s, v) {
  const hh = ((Number(h) % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(1, Number(s)));
  const vv = Math.max(0, Math.min(1, Number(v)));
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let rgb = [0, 0, 0];
  if (hh < 60) rgb = [c, x, 0];
  else if (hh < 120) rgb = [x, c, 0];
  else if (hh < 180) rgb = [0, c, x];
  else if (hh < 240) rgb = [0, x, c];
  else if (hh < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return {
    r: Math.round((rgb[0] + m) * 255),
    g: Math.round((rgb[1] + m) * 255),
    b: Math.round((rgb[2] + m) * 255),
  };
}

export function hexToHsv(hex) {
  const { r, g, b } = hexToRgb(hex);
  const hsv = rgbToHsv(r, g, b);
  return { h: hsv.h, s: hsv.s * 100, v: hsv.v * 100 };
}

export function hsvToHex(h, s, v) {
  const { r, g, b } = hsvToRgb(h, s / 100, v / 100);
  return rgbToHex(r, g, b);
}

/** 5bit 直方图 + 方差最小化盒分裂（Celebi/Wu 同构：3D 直方图、按方差选择切分轴与中位切点） */
export function quantizeCelebi(pixels, maxColors = 64) {
  const counts = new Map();
  const totalPixels = pixels.length / 4;
  if (!totalPixels) return [];
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const key = (r >> 3) | ((g >> 3) << 5) | ((b >> 3) << 10);
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { r, g, b, count: 1 });
  }
  const bins = [...counts.values()];
  if (bins.length <= maxColors) {
    return bins.map((bin) => ({ r: Math.round(bin.r), g: Math.round(bin.g), b: Math.round(bin.b), count: bin.count }));
  }
  const boxStats = (items) => {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let sr2 = 0;
    let sg2 = 0;
    let sb2 = 0;
    let count = 0;
    for (const bin of items) {
      sr += bin.r * bin.count;
      sg += bin.g * bin.count;
      sb += bin.b * bin.count;
      sr2 += bin.r * bin.r * bin.count;
      sg2 += bin.g * bin.g * bin.count;
      sb2 += bin.b * bin.b * bin.count;
      count += bin.count;
    }
    const n = Math.max(1, count);
    const vr = sr2 / n - (sr / n) ** 2;
    const vg = sg2 / n - (sg / n) ** 2;
    const vb = sb2 / n - (sb / n) ** 2;
    return { sr, sg, sb, count, n, vr, vg, vb, score: count * Math.max(vr, vg, vb) };
  };
  const boxes = [{ items: bins, stats: boxStats(bins) }];
  while (boxes.length < maxColors) {
    let target = -1;
    let best = -1;
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i];
      if (box.items.length < 2) continue;
      const { vr, vg, vb, score } = box.stats;
      if (Math.max(vr, vg, vb) <= 1e-6) continue;
      if (score > best) {
        best = score;
        target = i;
      }
    }
    if (target < 0) break;
    const box = boxes[target];
    const { vr, vg, vb } = box.stats;
    const axis = vr >= vg && vr >= vb ? 'r' : vg >= vb ? 'g' : 'b';
    const sorted = box.items.slice().sort((a, b) => a[axis] - b[axis]);
    const half = box.stats.count / 2;
    let acc = 0;
    let cut = 0;
    for (let i = 0; i < sorted.length - 1; i += 1) {
      acc += sorted[i].count;
      cut = i + 1;
      if (acc >= half) break;
    }
    if (cut <= 0 || cut >= sorted.length) cut = Math.floor(sorted.length / 2);
    const left = sorted.slice(0, cut);
    const right = sorted.slice(cut);
    if (!left.length || !right.length) {
      box.items = [];
      continue;
    }
    boxes.splice(target, 1, { items: left, stats: boxStats(left) }, { items: right, stats: boxStats(right) });
  }
  return boxes
    .filter((box) => box.items.length && box.stats.count > 0)
    .map((box) => {
      const { sr, sg, sb, n } = box.stats;
      return { r: Math.round(sr / n), g: Math.round(sg / n), b: Math.round(sb / n), count: box.stats.count };
    });
}

/** Material Score.score(desired: 6)：人口 × 色相占比 × 彩度 × 明度，色相分离取前 6。 */
export function scorePalette(palette, desired = 6) {
  const list = (palette || []).filter((c) => c && c.count > 0);
  if (!list.length) return ['#547D98'];
  const total = list.reduce((sum, c) => sum + c.count, 0) || 1;
  const hueBuckets = new Array(24).fill(0);
  for (const color of list) {
    const hsv = rgbToHsv(color.r, color.g, color.b);
    hueBuckets[Math.floor(hsv.h / 15) % 24] += color.count;
  }
  const scored = list.map((color) => {
    const hsv = rgbToHsv(color.r, color.g, color.b);
    const hueShare = hueBuckets[Math.floor(hsv.h / 15) % 24] / total;
    const chroma = hsv.s;
    const tone = hsv.v;
    // 明度权重：中亮区最稳（纯黑/纯白不作主色），最低 0.3
    const toneWeight = tone < 0.12 ? 0.3 : tone > 0.97 ? 0.4 : 0.55 + 0.45 * Math.sin(Math.PI * Math.min(1, tone));
    const population = color.count / total;
    return {
      ...color,
      h: hsv.h,
      s: chroma,
      v: tone,
      score: Math.sqrt(population) * (0.35 + 0.65 * hueShare) * (0.35 + 0.65 * chroma) * toneWeight,
    };
  });
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  const hueDistance = (a, b) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  };
  for (const color of scored) {
    if (picked.length >= desired) break;
    if (picked.some((item) => hueDistance(item.h, color.h) < 18 && Math.abs(item.v - color.v) < 0.18)) continue;
    picked.push(color);
  }
  // 彩度不足时补齐（纯灰图也要给满 6 个候选）
  if (picked.length < desired) {
    for (const color of scored) {
      if (picked.length >= desired) break;
      if (picked.includes(color)) continue;
      picked.push(color);
    }
  }
  return picked.map((color) => rgbToHex(color.r, color.g, color.b));
}

function imageToCanvas(source, maxSide = 256) {
  const doc = globalThis.document;
  if (!doc) return null;
  let width = Number(source?.naturalWidth || source?.videoWidth || source?.width || 0);
  let height = Number(source?.naturalHeight || source?.videoHeight || source?.height || 0);
  if (!width || !height) return null;
  const scale = Math.min(1, maxSide / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  // alpha>=128 叠白底；<128 视为背景透明直接跳过（否则灰边会污染候选色）
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha < 128) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = 255;
    } else {
      data[i + 3] = 255;
    }
  }
  return { canvas, ctx, width, height, imageData };
}

/**
 * 从图片提取 6 个候选色。
 * @returns {{ colors: string[], width: number, height: number, imageData: ImageData | null, palette: any[] }}
 */
export function extractPaletteFromImage(source, { maxSide = 256, maxColors = 64, desired = 6 } = {}) {
  const drawn = imageToCanvas(source, maxSide);
  if (!drawn) return { colors: ['#547D98'], width: 0, height: 0, imageData: null, palette: [] };
  const palette = quantizeCelebi(drawn.imageData.data, maxColors);
  const colors = scorePalette(palette, desired);
  return { colors, width: drawn.width, height: drawn.height, imageData: drawn.imageData, palette };
}

/** 暴露给调试/验收：window.wkMonet.celebi(img) */
if (typeof window !== 'undefined') {
  const win = /** @type {any} */ (window);
  win.wkMonet = {
    ...(win.wkMonet || {}),
    hexToHsv,
    hsvToHex,
    hexToRgb,
    rgbToHex,
    quantizeCelebi,
    scorePalette,
    extractPaletteFromImage,
  };
}
