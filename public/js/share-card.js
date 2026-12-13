/**
 * 摘录分享卡（share-card.js）· P5 / 对齐 quote_card.dart + reading_visual_theme.dart
 *
 * - 8 套 ReadingVisualTheme 构图：archive 阅读档案 / shelf 雾港书页（竖版场景图）/
 *   editorial 四季手帐（按记录月份自动换四季图）/ constellation 夜读之城 / signal 纸上回声 /
 *   score 三幕放映（胶片齿孔）/ ink 远山晨光 / festival 晴空来信；
 * - 长摘录按 880pt 排布阈值智能分页，多张卡片印 `1 / N` 页码并批量下载 PNG；
 * - 水印开关 / 包含批注开关 / 上次主题持久化（reading_quote_card_v1）；
 * - 预览与下载共用同一 Canvas（宽 480pt，2× = 960px）。
 */

import { getQuoteCardPrefs, saveQuoteCardPrefs } from './store.js';

const BASE_WIDTH = 480;
const DEFAULT_SCALE = 2;
const MAX_TEXT_CHARS = 1400;
const PAGE_BODY_HEIGHT = 880; // 对应原版 880pt 单页排布高度阈值
const BODY_FONT = 25;
const BODY_LINE = 46.25;

export const QUOTE_THEMES = Object.freeze([
  {
    id: 'archive',
    label: '阅读档案',
    bg: '#f4f3ef',
    surface: '#fdfcfa',
    ink: '#24312e',
    muted: '#697670',
    accent: '#2a8178',
    rule: 'rgba(105,118,112,0.42)',
    art: 'char_cover.webp',
    dark: false,
  },
  {
    id: 'shelf',
    label: '雾港书页',
    bg: '#141e26',
    surface: '#1b2730',
    ink: '#e5ece9',
    muted: '#a5b5ba',
    accent: '#8db9b0',
    rule: 'rgba(165,181,186,0.34)',
    art: 'scene_mist_harbor_portrait.webp',
    dark: true,
  },
  {
    id: 'editorial',
    label: '四季手帐',
    bg: '#f2efe8',
    surface: '#fbf8f0',
    ink: '#373831',
    muted: '#817c6d',
    accent: '#7b8d62',
    rule: 'rgba(129,124,109,0.38)',
    art: 'char_season_spring.webp',
    dark: false,
    season: true,
  },
  {
    id: 'constellation',
    label: '夜读之城',
    bg: '#0e1116',
    surface: '#161b22',
    ink: '#ece5d4',
    muted: '#969c9f',
    accent: '#d9b66f',
    rule: 'rgba(150,156,159,0.32)',
    art: 'char_night_desk.webp',
    dark: true,
  },
  {
    id: 'signal',
    label: '纸上回声',
    bg: '#272727',
    surface: '#f4f2e9',
    ink: '#272727',
    muted: '#6f7169',
    accent: '#4f7e6c',
    rule: 'rgba(39,39,39,0.28)',
    art: 'char_papercut.webp',
    dark: true,
    paper: true,
  },
  {
    id: 'score',
    label: '三幕放映',
    bg: '#0b0c0e',
    surface: '#121417',
    ink: '#eee4ce',
    muted: '#8d939a',
    accent: '#b99a6b',
    rule: 'rgba(141,147,154,0.34)',
    art: 'char_pv_open.webp',
    dark: true,
    film: true,
  },
  {
    id: 'ink',
    label: '远山晨光',
    bg: '#f5f0e6',
    surface: '#fbf7ee',
    ink: '#303b34',
    muted: '#6e796e',
    accent: '#9d704d',
    rule: 'rgba(110,121,110,0.38)',
    art: 'scene_mountain_dawn_portrait.webp',
    dark: false,
  },
  {
    id: 'festival',
    label: '晴空来信',
    bg: '#eff1e9',
    surface: '#f9fbf6',
    ink: '#273e47',
    muted: '#697776',
    accent: '#b96f44',
    rule: 'rgba(105,119,118,0.36)',
    art: 'char_pv_train.webp',
    dark: false,
  },
]);

const FONT = Object.freeze({
  serif: "'ReadingSerifDisplay','Songti SC','STSong','SimSun','Noto Serif SC',serif",
  sans: "'ReadingDisplay','PingFang SC','Microsoft YaHei',sans-serif",
  mono: "'SF Mono','JetBrains Mono','Cascadia Mono',Consolas,monospace",
});

const ICON_SRC = '/branding/app-icon.png';
const imageCache = new Map();
let fontsPromise = null;

function loadImage(src) {
  if (!src) return Promise.resolve(null);
  if (imageCache.has(src)) return imageCache.get(src);
  const promise = new Promise((resolve) => {
    try {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    } catch {
      resolve(null);
    }
  });
  imageCache.set(src, promise);
  return promise;
}

function ensureFonts() {
  if (fontsPromise) return fontsPromise;
  const specs = [
    `700 25px ${FONT.serif}`,
    `700 18px ${FONT.serif}`,
    `700 15px ${FONT.serif}`,
    `500 11px ${FONT.sans}`,
    `500 9px ${FONT.mono}`,
  ];
  try {
    fontsPromise = Promise.all(specs.map((s) => document.fonts.load(s).catch(() => [])));
  } catch {
    fontsPromise = Promise.resolve([]);
  }
  return fontsPromise;
}

function normalizeText(value, max = MAX_TEXT_CHARS) {
  const text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function dateLabelOf(date) {
  return `${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
}

export function normalizeQuoteCardSpec(spec = {}) {
  const now = spec.date instanceof Date ? spec.date : spec.date ? new Date(spec.date) : new Date();
  const stamp = Number.isNaN(now.getTime()) ? new Date() : now;
  const theme = QUOTE_THEMES.find((item) => item.id === (spec.theme || spec.style)) || QUOTE_THEMES[0];
  return {
    title: String(spec.title == null ? '' : spec.title).trim() || '未命名书目',
    author: String(spec.author == null ? '' : spec.author).trim(),
    chapter: String(spec.chapter == null ? '' : spec.chapter).trim(),
    code: String(spec.code == null ? '' : spec.code).trim() || 'WK-00000',
    text: normalizeText(spec.text),
    note: normalizeText(spec.note, 400),
    dateLabel: dateLabelOf(stamp),
    recordedAt: stamp.getTime(),
    theme: theme.id,
  };
}

function seasonFor(month) {
  return month >= 3 && month <= 5
    ? 'spring'
    : month >= 6 && month <= 8
      ? 'summer'
      : month >= 9 && month <= 11
        ? 'autumn'
        : 'winter';
}

function resolveArt(theme, recordedAt) {
  if (theme.season) return `char_season_${seasonFor(new Date(recordedAt || Date.now()).getMonth() + 1)}.webp`;
  return theme.art;
}

function cardFont(size, family = FONT.serif, weight = 700) {
  return `${weight} ${size}px ${family}`;
}

function wrapLines(ctx, value, maxWidth) {
  const lines = [];
  const paragraphs = String(value || '').split('\n');
  for (const raw of paragraphs) {
    const para = raw.replace(/\t/g, ' ');
    if (!para) {
      lines.push('');
      continue;
    }
    let line = '';
    for (const ch of para) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxWidth) {
        lines.push(line);
        line = ch;
      } else line = test;
    }
    if (line) lines.push(line);
  }
  return lines.length ? lines : [''];
}

function drawImageCover(ctx, img, x, y, w, h, alignX = 0.5, alignY = 0.5) {
  if (!img || !img.width || !img.height) return false;
  const scale = Math.max(w / img.width, h / img.height);
  const sw = w / scale;
  const sh = h / scale;
  const sx = Math.max(0, Math.min(img.width - sw, (img.width - sw) * alignX));
  const sy = Math.max(0, Math.min(img.height - sh, (img.height - sh) * alignY));
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
  return true;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawLabel(
  ctx,
  value,
  x,
  y,
  { size = 9, color, family = FONT.mono, weight = 500, spacing = 0, align = 'left', alpha = 1 } = {}
) {
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.font = cardFont(size, family, weight);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  try {
    ctx.letterSpacing = `${spacing}px`;
  } catch {}
  ctx.fillText(String(value), x, y);
  ctx.restore();
}

function alignText(ctx, value, x, y, align = 'left') {
  ctx.textAlign = align;
  ctx.fillText(String(value), x, y);
  ctx.textAlign = 'left';
}

function themeHeader(ctx, theme, data, height, art) {
  // 纸面
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, BASE_WIDTH, height);

  if (theme.film) {
    ctx.save();
    ctx.fillStyle = 'rgba(238,228,206,0.22)';
    for (let y = 18; y < height - 18; y += 26) {
      ctx.fillRect(8, y, 6, 12);
      ctx.fillRect(BASE_WIDTH - 14, y, 6, 12);
    }
    ctx.restore();
  }
  if (theme.paper) {
    ctx.fillStyle = '#f4f2e9';
    ctx.fillRect(22, 56, BASE_WIDTH - 44, height - 120);
  }
  if (theme.id === 'archive') {
    ctx.strokeStyle = 'rgba(36,49,46,0.18)';
    ctx.lineWidth = 1;
    ctx.strokeRect(16, 16, BASE_WIDTH - 32, height - 32);
  }
  if (theme.id === 'festival') {
    ctx.strokeStyle = 'rgba(39,62,71,0.2)';
    ctx.lineWidth = 1;
    ctx.strokeRect(22, 22, BASE_WIDTH - 44, height - 44);
  }

  // 顶部标识
  drawLabel(ctx, '摘录', 48, 40, { size: 11, color: theme.accent, spacing: 1.6 });
  drawLabel(ctx, data.dateLabel, BASE_WIDTH - 48, 40, { size: 9.5, color: theme.muted, align: 'right', spacing: 0.8 });

  // 主视觉
  let artRect = [282, 44, 150, 200];
  if (theme.season) artRect = [24, 56, BASE_WIDTH - 48, 158];
  else if (theme.id === 'ink') artRect = [24, 56, BASE_WIDTH - 48, 158];
  else if (theme.film) artRect = [36, 52, BASE_WIDTH - 72, 156];
  else if (theme.paper) artRect = [296, 70, 138, 158];
  else if (theme.id === 'festival') artRect = [332, 44, 108, 92];
  if (art) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(...artRect);
    ctx.clip();
    if (theme.film) ctx.filter = 'saturate(.8) sepia(.12)';
    else if (theme.dark) ctx.filter = 'saturate(.82) brightness(.92)';
    drawImageCover(ctx, art, ...artRect, theme.id === 'archive' ? 1 : 0.5, 0.35);
    ctx.restore();
    if (theme.season || theme.id === 'ink') {
      const gradient = ctx.createLinearGradient(0, artRect[1] + artRect[3] - 40, 0, artRect[1] + artRect[3]);
      gradient.addColorStop(0, 'rgba(0,0,0,0)');
      gradient.addColorStop(1, theme.bg);
      ctx.fillStyle = gradient;
      ctx.fillRect(artRect[0], artRect[1] + artRect[3] - 40, artRect[2], 40);
    }
    ctx.strokeStyle = theme.rule;
    ctx.lineWidth = 1;
    ctx.strokeRect(artRect[0] + 0.5, artRect[1] + 0.5, artRect[2] - 1, artRect[3] - 1);
  } else {
    ctx.fillStyle = theme.dark ? 'rgba(255,255,255,0.06)' : 'rgba(36,49,46,0.05)';
    ctx.fillRect(...artRect);
  }

  if (theme.id === 'constellation') {
    ctx.save();
    ctx.fillStyle = 'rgba(236,229,212,0.4)';
    [
      [50, 78, 1.2],
      [110, 60, 1],
      [170, 96, 1.3],
      [222, 58, 1.1],
      [252, 220, 1],
    ].forEach(([x, y, r]) => {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }
  if (theme.id === 'festival') {
    ctx.save();
    ctx.strokeStyle = 'rgba(185,111,68,0.5)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(392, 186, 30, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(392, 186, 24, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    drawLabel(ctx, 'WK', 392, 183, {
      size: 12,
      color: theme.accent,
      family: FONT.mono,
      weight: 700,
      align: 'center',
      spacing: 2,
    });
  }
  if (theme.paper) {
    // 剪纸齿边
    ctx.save();
    ctx.fillStyle = '#272727';
    ctx.beginPath();
    const toothY = 232;
    ctx.moveTo(22, toothY);
    for (let x = 22; x < BASE_WIDTH - 22; x += 16) {
      ctx.lineTo(x + 8, toothY - 6);
      ctx.lineTo(x + 16, toothY);
    }
    ctx.lineTo(BASE_WIDTH - 22, 262);
    ctx.lineTo(22, 262);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // 朱线
  ctx.fillStyle = theme.accent;
  ctx.fillRect(32, 250, BASE_WIDTH - 64, theme.film ? 3 : 5);
}

function drawCardBase(
  ctx,
  theme,
  data,
  art,
  { height, lines, pageIndex, pageCount, watermark, includeNotes, footerTop }
) {
  themeHeader(ctx, theme, data, height, art);

  // 引文
  ctx.font = cardFont(BODY_FONT, FONT.serif, 400);
  ctx.fillStyle = theme.ink;
  ctx.textAlign = 'left';
  lines.forEach((line, index) => {
    const baseline = 300 + BODY_LINE * (index + 0.78);
    ctx.fillText(line, 48, baseline);
  });
  const textBottom = 300 + BODY_LINE * Math.max(0, lines.length - 1);

  let sourceTop = Math.max(300 + lines.length * BODY_LINE + 12, footerTop);
  if (includeNotes && data.note) {
    const noteLines = wrapLinesForNote(ctx, data.note, BASE_WIDTH - 96);
    noteLines.forEach((line, index) => {
      drawLabel(ctx, line, 48, sourceTop + index * 17, {
        size: 11.5,
        color: theme.muted,
        family: FONT.sans,
        alpha: 0.95,
      });
    });
    sourceTop += noteLines.length * 17 + 8;
  }

  // 落款
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(48, sourceTop);
  ctx.lineTo(80, sourceTop);
  ctx.stroke();

  ctx.font = cardFont(15, FONT.serif, 700);
  ctx.fillStyle = theme.ink;
  alignText(ctx, `《${data.title}》`, 48, sourceTop + 26);

  const source = [data.author, data.chapter].filter(Boolean).join(' · ');
  drawLabel(ctx, source || '轻小说文库', 48, sourceTop + 48, {
    size: 11.5,
    color: theme.muted,
    family: FONT.sans,
    weight: 500,
    spacing: 0.2,
  });
  drawLabel(ctx, data.code, 48, sourceTop + 68, { size: 9, color: theme.accent, spacing: 1.05 });

  if (pageCount > 1) {
    drawLabel(ctx, `${pageIndex + 1} / ${pageCount}`, BASE_WIDTH - 48, sourceTop + 68, {
      size: 9,
      color: theme.muted,
      family: FONT.mono,
      align: 'right',
      spacing: 0.6,
    });
  }

  // 水印
  if (watermark) {
    ctx.save();
    ctx.globalAlpha = 0.55;
    drawLabel(ctx, '轻小说文库 · WK ARCHIVE', 48, height - 30, {
      size: 9,
      color: theme.muted,
      family: FONT.mono,
      spacing: 1.05,
    });
    ctx.restore();
    drawIconPlaceholder(ctx, theme, height);
  }

  // 页码外框（长图多页时可见）
  if (pageCount > 1) {
    ctx.strokeStyle = theme.rule;
    ctx.lineWidth = 0.6;
    ctx.strokeRect(6.5, 6.5, BASE_WIDTH - 13, height - 13);
  }
}

function wrapLinesForNote(ctx, value, maxWidth) {
  ctx.save();
  ctx.font = cardFont(11.5, FONT.sans, 400);
  const lines = [];
  for (const paragraph of String(value || '').split('\n')) {
    let line = '';
    for (const ch of paragraph) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxWidth) {
        lines.push(line);
        line = ch;
      } else line = test;
    }
    if (line) lines.push(line);
  }
  ctx.restore();
  return lines.slice(0, 4);
}

function drawIconPlaceholder(ctx, theme, height) {
  const icon = imageCacheResolved.get(ICON_SRC);
  if (icon) {
    ctx.save();
    roundRectPath(ctx, BASE_WIDTH - 84, height - 57, 30, 30, 9);
    ctx.clip();
    ctx.drawImage(icon, BASE_WIDTH - 84, height - 57, 30, 30);
    ctx.restore();
    return;
  }
  ctx.save();
  ctx.fillStyle = theme.accent;
  roundRectPath(ctx, BASE_WIDTH - 84, height - 57, 30, 30, 9);
  ctx.fill();
  ctx.fillStyle = theme.bg;
  ctx.font = cardFont(15, FONT.sans, 700);
  ctx.textAlign = 'center';
  ctx.fillText('W', BASE_WIDTH - 69, height - 36);
  ctx.restore();
}

const imageCacheResolved = new Map();

async function preloadResolved(src) {
  if (imageCacheResolved.has(src)) return imageCacheResolved.get(src);
  const img = await loadImage(src);
  imageCacheResolved.set(src, img);
  return img;
}

/**
 * 生成全部卡片（长摘录自动分页）。返回 { canvases, specs, pages, height, scale }。
 */
export async function buildQuoteCards(
  spec = {},
  { scale = DEFAULT_SCALE, theme: themeOverride, watermark, includeNotes } = {}
) {
  const prefs = getQuoteCardPrefs();
  const data = normalizeQuoteCardSpec({ ...spec, theme: themeOverride || spec.theme || prefs.theme });
  const theme = QUOTE_THEMES.find((item) => item.id === data.theme) || QUOTE_THEMES[0];
  const useWatermark = watermark !== undefined ? !!watermark : prefs.watermark;
  const withNotes = includeNotes !== undefined ? !!includeNotes : prefs.includeNotes;
  await ensureFonts().catch(() => {});
  const artFile = resolveArt(theme, data.recordedAt);
  const [art, icon] = await Promise.all([
    loadImage(artFile.startsWith('/') ? artFile : `/assets/report/${artFile}`),
    loadImage(ICON_SRC),
  ]);
  if (icon) imageCacheResolved.set(ICON_SRC, icon);

  const probe = document.createElement('canvas').getContext('2d');
  probe.font = cardFont(BODY_FONT, FONT.serif, 400);
  const allLines = wrapLines(probe, data.text, BASE_WIDTH - 96);
  const bodyHeight = allLines.length * BODY_LINE;
  const footerInfo = 24.75 + 5 + 18.98 + 8 + 12;
  const footerBase = 300 + bodyHeight + 22 + footerInfo + 88;
  const pages = bodyHeight > PAGE_BODY_HEIGHT ? Math.ceil(bodyHeight / PAGE_BODY_HEIGHT) : 1;
  const perPage = Math.ceil(allLines.length / pages);
  const canvases = [];
  const specs = [];

  for (let page = 0; page < pages; page += 1) {
    const lines = allLines.slice(page * perPage, (page + 1) * perPage);
    const pageBody = Math.max(BODY_LINE, lines.length * BODY_LINE);
    const height = Math.max(800, Math.ceil(300 + pageBody + 92 + footerInfo + 88 + (withNotes && data.note ? 60 : 0)));
    if (height * scale > 8192) throw new Error('摘录内容过长，无法生成图片');
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(BASE_WIDTH * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    ctx.textBaseline = 'alphabetic';
    const footerTop = height - 88 - footerInfo - (withNotes && data.note ? 30 : 0);
    drawCardBase(ctx, theme, data, art, {
      height,
      lines,
      pageIndex: page,
      pageCount: pages,
      watermark: useWatermark,
      includeNotes: withNotes,
      footerTop,
    });
    canvases.push(canvas);
    specs.push({ ...data, page: page + 1, pages, theme: theme.id, height });
  }
  return {
    canvases,
    specs,
    pages,
    height: canvases[0]?.height || Math.ceil(footerBase),
    width: BASE_WIDTH,
    scale,
    theme: theme.id,
    watermark: useWatermark,
    includeNotes: withNotes,
  };
}

/** 兼容旧调用：返回第一张卡片。 */
export async function buildQuoteCardCanvas(spec = {}, { scale = DEFAULT_SCALE } = {}) {
  const built = await buildQuoteCards(spec, { scale });
  return {
    canvas: built.canvases[0],
    canvases: built.canvases,
    width: built.width,
    height: built.canvases[0].height / scale,
    scale,
    spec: built.specs[0],
    pages: built.pages,
  };
}

export function quoteCardFileName(spec = {}, pageIndex = 0, pageCount = 1) {
  const data = normalizeQuoteCardSpec(spec);
  const safe = (value) =>
    String(value || '')
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .slice(0, 40) || '摘录';
  const page = pageCount > 1 ? `-${pageIndex + 1}of${pageCount}` : '';
  return `摘录卡-${safe(data.title)}-${data.dateLabel.replace(/\./g, '')}${page}.png`;
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    if (!canvas) {
      reject(new Error('画布不可用'));
      return;
    }
    try {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片生成失败'))), 'image/png');
    } catch (err) {
      reject(err);
    }
  });
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download.png';
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }, 15000);
  }
  return url;
}

/* ---------------- 预览弹层 ---------------- */

const state = {
  open: false,
  sheet: null,
  canvases: [],
  specs: [],
  spec: null,
  model: null,
  page: 0,
  theme: 'archive',
  watermark: true,
  includeNotes: false,
  previousFocus: null,
  downloadCount: 0,
  renderToken: 0,
};

function ensureStyles() {
  if (document.getElementById('wk-quote-style')) return;
  const style = document.createElement('style');
  style.id = 'wk-quote-style';
  style.textContent = `
.wk-quote-sheet{position:fixed;inset:0;z-index:96;display:flex;align-items:center;justify-content:center;padding:14px;background:rgba(10,12,11,.74);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
.wk-quote-sheet__panel{width:min(520px,100%);max-height:95vh;overflow:auto;border-radius:16px;background:#f4f3ef;color:#24312e;padding:16px;box-shadow:0 24px 70px rgba(0,0,0,.4)}
.wk-quote-sheet__head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}
.wk-quote-sheet__head h2{margin:2px 0 0;font-size:18px}
.wk-quote-sheet__stage{display:flex;justify-content:center;align-items:center;background:rgba(36,49,46,.05);border-radius:8px;padding:8px;min-height:180px;overflow:auto}
.wk-quote-sheet__stage canvas{width:100%;max-width:380px;height:auto;display:block;border-radius:4px;box-shadow:0 8px 22px rgba(0,0,0,.16)}
.wk-quote-sheet__foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;font-family:var(--wk-mono,monospace);font-size:9px;letter-spacing:1px;color:#697670}
.wk-quote-sheet button{height:34px;padding:0 14px;border-radius:17px;border:1px solid rgba(36,49,46,.24);background:transparent;color:#24312e;font:inherit;font-size:12px;cursor:pointer}
.wk-quote-sheet button[data-quote="download"]{background:#2a8178;border-color:#2a8178;color:#f4f3ef;font-weight:700}
.wk-quote-sheet button[data-quote="download"][disabled]{opacity:.5;cursor:default}
.wk-quote-themes{display:flex;gap:6px;overflow-x:auto;margin-top:10px;padding-bottom:4px;scrollbar-width:thin}
.wk-quote-themes button{flex:0 0 62px;height:auto;padding:4px;border-radius:8px;border:1px solid rgba(36,49,46,.16);display:flex;flex-direction:column;gap:3px;background:rgba(36,49,46,.04)}
.wk-quote-themes img{width:100%;height:30px;object-fit:cover;border-radius:4px;display:block}
.wk-quote-themes span{font-size:8.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wk-quote-themes button.is-on{border-color:#2a8178;box-shadow:0 0 0 1px rgba(42,129,120,.4) inset}
.wk-quote-toggles{display:flex;flex-wrap:wrap;gap:10px 16px;margin-top:10px;font-size:11px;color:#4a5751}
.wk-quote-toggles label{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.wk-quote-toggles input{accent-color:#2a8178}
.wk-quote-pager{display:flex;align-items:center;justify-content:center;gap:8px;margin-top:8px;font-family:var(--wk-mono,monospace);font-size:9px;color:#697670}
.wk-quote-pager button{height:24px;padding:0 10px;border-radius:12px;border:1px solid rgba(36,49,46,.2);background:transparent;color:inherit;font-size:10px;cursor:pointer}
.wk-quote-sheet__error{color:#b3261e;font-size:12px;padding:24px}
`;
  document.head.appendChild(style);
}

export function isQuoteCardOpen() {
  return !!(state.open && state.sheet && state.sheet.isConnected);
}

export function closeQuoteCard() {
  if (!state.sheet) return;
  const sheet = state.sheet;
  state.open = false;
  state.sheet = null;
  state.canvases = [];
  sheet.remove();
  const focus = state.previousFocus;
  state.previousFocus = null;
  try {
    if (focus && focus.isConnected && typeof focus.focus === 'function') focus.focus({ preventScroll: true });
  } catch {}
}

function themeThumbsHtml() {
  return QUOTE_THEMES.map(
    (theme) =>
      `<button type="button" data-quote-theme="${theme.id}" class="${theme.id === state.theme ? 'is-on' : ''}" aria-label="${theme.label}" title="${theme.label}">
        <img src="/assets/report/${theme.season ? 'char_season_spring.webp' : theme.art}" alt="" loading="lazy" onerror="this.style.display='none'">
        <span>${theme.label}</span>
      </button>`
  ).join('');
}

function mountSheet(spec) {
  ensureStyles();
  closeQuoteCard();
  const prefs = getQuoteCardPrefs();
  state.theme = normalizeQuoteCardSpec(spec).theme || prefs.theme;
  state.watermark = prefs.watermark;
  state.includeNotes = prefs.includeNotes;
  state.page = 0;
  state.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const sheet = document.createElement('div');
  sheet.className = 'wk-quote-sheet';
  sheet.id = 'wkQuoteSheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', '摘录卡预览');
  sheet.innerHTML = `
    <div class="wk-quote-sheet__panel">
      <header class="wk-quote-sheet__head">
        <div>
          <p class="archive-code" style="margin:0;">SHARE / QUOTE CARD · 8 THEMES</p>
          <h2>摘录卡</h2>
        </div>
        <button type="button" data-quote="close" aria-label="关闭摘录卡预览">关闭</button>
      </header>
      <div class="wk-quote-sheet__stage"><div class="wk-quote-sheet__loading">正在排版…</div></div>
      <div class="wk-quote-themes" role="tablist" aria-label="摘录卡主题">${themeThumbsHtml()}</div>
      <div class="wk-quote-toggles">
        <label><input type="checkbox" data-quote-toggle="watermark" ${state.watermark ? 'checked' : ''}>水印</label>
        <label><input type="checkbox" data-quote-toggle="includeNotes" ${state.includeNotes ? 'checked' : ''}>包含批注</label>
      </div>
      <div class="wk-quote-pager" data-quote-pager hidden>
        <button type="button" data-quote-page="prev">上一页</button>
        <span data-quote-page-label>1 / 1</span>
        <button type="button" data-quote-page="next">下一页</button>
      </div>
      <div class="wk-quote-sheet__foot">
        <span data-quote="meta">PNG · 2× 高清</span>
        <div style="display:flex;gap:8px;">
          <button type="button" data-quote="download" disabled>下载 PNG</button>
          <button type="button" data-quote="close">关闭</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(sheet);
  state.sheet = sheet;
  state.open = true;
  sheet
    .querySelectorAll('[data-quote="close"]')
    .forEach((btn) => btn.addEventListener('click', () => closeQuoteCard()));
  sheet.addEventListener('pointerdown', (event) => {
    if (event.target === sheet) closeQuoteCard();
  });
  const stage = sheet.querySelector('.wk-quote-sheet__stage');
  const meta = sheet.querySelector('[data-quote="meta"]');
  const download = sheet.querySelector('[data-quote="download"]');
  const pager = sheet.querySelector('[data-quote-pager]');
  const pageLabel = sheet.querySelector('[data-quote-page-label]');

  const render = async () => {
    const token = ++state.renderToken;
    stage.innerHTML = '<div class="wk-quote-sheet__loading">正在排版…</div>';
    download.disabled = true;
    try {
      const built = await buildQuoteCards(spec, {
        scale: DEFAULT_SCALE,
        theme: state.theme,
        watermark: state.watermark,
        includeNotes: state.includeNotes,
      });
      if (token !== state.renderToken || !state.sheet) return;
      state.canvases = built.canvases;
      state.specs = built.specs;
      state.spec = built.specs[0];
      state.page = Math.min(state.page, built.canvases.length - 1);
      stage.innerHTML = '';
      stage.appendChild(built.canvases[state.page]);
      meta.textContent = `PNG · ${built.canvases[state.page].width} × ${built.canvases[state.page].height}${built.pages > 1 ? ` · 第 ${state.page + 1} / ${built.pages} 页` : ''}`;
      download.disabled = false;
      download.textContent = built.pages > 1 ? `下载全部 ${built.pages} 张` : '下载 PNG';
      pager.hidden = built.pages <= 1;
      pageLabel.textContent = `${state.page + 1} / ${built.pages}`;
      state.model = {
        title: state.spec.title,
        author: state.spec.author,
        chapter: state.spec.chapter,
        code: state.spec.code,
        text: state.spec.text,
        date: state.spec.dateLabel,
        theme: state.theme,
        pages: built.pages,
      };
      window.__wkQuoteCard = {
        ...(window.__wkQuoteCard || {}),
        lastSpec: state.spec,
        lastModel: state.model,
        lastCanvasSize: { width: built.canvases[state.page].width, height: built.canvases[state.page].height },
        pageCount: built.pages,
        theme: state.theme,
        watermark: state.watermark,
        includeNotes: state.includeNotes,
        downloadCount: state.downloadCount,
        open: true,
      };
    } catch (err) {
      stage.innerHTML = `<p class="wk-quote-sheet__error" role="alert">摘录卡生成失败：${String(err?.message || err)}</p>`;
      meta.textContent = '生成失败';
      window.__wkQuoteCard = { ...(window.__wkQuoteCard || {}), open: true, error: String(err?.message || err) };
    }
  };

  sheet.querySelectorAll('[data-quote-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.theme = btn.dataset.quoteTheme;
      saveQuoteCardPrefs({ theme: state.theme });
      sheet.querySelectorAll('[data-quote-theme]').forEach((item) => item.classList.toggle('is-on', item === btn));
      render();
    });
  });
  sheet.querySelectorAll('[data-quote-toggle]').forEach((input) => {
    input.addEventListener('change', () => {
      if (input.dataset.quoteToggle === 'watermark') state.watermark = input.checked;
      else state.includeNotes = input.checked;
      saveQuoteCardPrefs({ watermark: state.watermark, includeNotes: state.includeNotes });
      render();
    });
  });
  sheet.querySelector('[data-quote-page="prev"]')?.addEventListener('click', () => {
    if (state.page <= 0) return;
    state.page -= 1;
    stage.innerHTML = '';
    stage.appendChild(state.canvases[state.page]);
    pageLabel.textContent = `${state.page + 1} / ${state.canvases.length}`;
    meta.textContent = `PNG · ${state.canvases[state.page].width} × ${state.canvases[state.page].height} · 第 ${state.page + 1} / ${state.canvases.length} 页`;
  });
  sheet.querySelector('[data-quote-page="next"]')?.addEventListener('click', () => {
    if (state.page >= state.canvases.length - 1) return;
    state.page += 1;
    stage.innerHTML = '';
    stage.appendChild(state.canvases[state.page]);
    pageLabel.textContent = `${state.page + 1} / ${state.canvases.length}`;
    meta.textContent = `PNG · ${state.canvases[state.page].width} × ${state.canvases[state.page].height} · 第 ${state.page + 1} / ${state.canvases.length} 页`;
  });

  download.addEventListener('click', async () => {
    if (!state.canvases.length) return;
    download.disabled = true;
    try {
      const blobs = [];
      for (let i = 0; i < state.canvases.length; i += 1) {
        const blob = await canvasToPngBlob(state.canvases[i]);
        blobs.push({ blob, name: quoteCardFileName(state.specs[i] || spec, i, state.canvases.length) });
      }
      // 批量下载：逐张触发，浏览器会依次保存为多个 PNG。
      for (const item of blobs) {
        downloadBlob(item.blob, item.name);
        await new Promise((resolve) => setTimeout(resolve, 260));
      }
      state.downloadCount += blobs.length;
      window.__wkQuoteCard = {
        ...(window.__wkQuoteCard || {}),
        lastSpec: state.spec,
        lastModel: state.model,
        lastCanvasSize: { width: state.canvases[state.page].width, height: state.canvases[state.page].height },
        downloadCount: state.downloadCount,
        pngBytes: blobs[0]?.blob.size || 0,
        pageCount: blobs.length,
      };
      meta.textContent = `已下载 ${blobs.length} 张 PNG`;
    } catch (err) {
      meta.textContent = `生成失败：${err?.message || err}`;
    } finally {
      download.disabled = false;
    }
  });

  try {
    sheet.querySelector('[data-quote="close"]')?.focus({ preventScroll: true });
  } catch {}
  return { stage, meta, download, render };
}

/**
 * 打开摘录卡预览（同一 Canvas 用于预览与 2x PNG 下载）。
 * @param {{title, author, chapter, code, text, note, date, theme}} spec
 */
export async function openQuoteCardPreview(spec = {}, { onError, theme, watermark, includeNotes } = {}) {
  const ui = mountSheet(spec);
  if (theme) {
    state.theme = theme;
    ui.stage
      .closest('.wk-quote-sheet')
      ?.querySelectorAll('[data-quote-theme]')
      .forEach((btn) => {
        btn.classList.toggle('is-on', btn.dataset.quoteTheme === theme);
      });
  }
  if (watermark !== undefined) {
    state.watermark = !!watermark;
    const input = ui.stage.closest('.wk-quote-sheet')?.querySelector('[data-quote-toggle="watermark"]');
    if (input) input.checked = state.watermark;
  }
  if (includeNotes !== undefined) {
    state.includeNotes = !!includeNotes;
    const input = ui.stage.closest('.wk-quote-sheet')?.querySelector('[data-quote-toggle="includeNotes"]');
    if (input) input.checked = state.includeNotes;
  }
  await ui.render();
  if (!state.open || !state.sheet) return { ok: false, error: 'closed' };
  if (window.__wkQuoteCard?.error) {
    onError?.(new Error(window.__wkQuoteCard.error));
    return { ok: false, error: window.__wkQuoteCard.error };
  }
  return {
    ok: true,
    spec: state.spec,
    size: { width: state.canvases[0].width, height: state.canvases[0].height, pages: state.canvases.length },
  };
}

export const QUOTE_CARD_LAYOUT = Object.freeze({
  baseWidth: BASE_WIDTH,
  defaultScale: DEFAULT_SCALE,
  bodyFontSize: BODY_FONT,
  bodyLineHeight: BODY_LINE,
  pageBodyHeight: PAGE_BODY_HEIGHT,
  themes: QUOTE_THEMES.map((theme) => theme.id),
});
