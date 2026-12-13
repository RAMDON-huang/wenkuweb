/**
 * 8 版式阅读报告工作室（report-cards.js）· P5 / 对齐 reading_report_options.dart
 *
 * - 8 套版式：archive 阅读档案 / shelf 雾港书页 / editorial 四季手帐 / constellation 夜读之城
 *   signal 纸上回声 / score 三幕放映 / ink 远山晨光 / festival 晴空来信
 * - 完整定制：日期区间（继承统计页）、4 强调色（原色/朱砂/靛蓝/紫雾）、标题/昵称/寄语、
 *   7 模块勾选、相伴书单 3/5/10/20、隐藏书名/作者、品牌落款、摘录含批注；
 * - Canvas 高度按勾选模块与书单数量动态计算（解除固定 480×720；默认全选时仍是 720）；
 * - 全屏可缩放拖拽预览 0.5×–3.0×，短时浮动提示不遮挡画布；配置持久化 reading_report_options_v1。
 *
 * 数据全部来自调用方注入的真实记录；本模块不编造任何数字，空态统一绘制空态说明。
 */

import {
  REPORT_BOOK_LIMITS,
  REPORT_MODULES,
  REPORT_PALETTES,
  REPORT_TEMPLATES,
  STATS_RANGE_PERIODS,
  getReportOptions,
  saveReportOptions,
} from './store.js';

const W = 480;
const EXPORT_SCALE = 2;
const MAX_TEXT = 1400;
const PAD_TOP = 5;
const HEADER_H = 200;
const FOOTER_H = 60;
const ROW_GAP = 8;

export const REPORT_LAYOUTS = Object.freeze([
  {
    id: 'archive',
    label: '阅读档案',
    description: '人物档案 · 书库索引',
    bg: '#f4f3ef',
    fg: '#24312e',
    muted: '#697670',
    accent: '#2a8178',
    art: 'char_cover.webp',
    dark: false,
  },
  {
    id: 'shelf',
    label: '雾港书页',
    description: '雾港场景 · 冷灰书页',
    bg: '#141e26',
    fg: '#e5ece9',
    muted: '#a5b5ba',
    accent: '#8db9b0',
    art: 'scene_mist_harbor.webp',
    dark: true,
  },
  {
    id: 'editorial',
    label: '四季手帐',
    description: '四季风景 · 阅读手帖',
    bg: '#f2efe8',
    fg: '#373831',
    muted: '#817c6d',
    accent: '#7b8d62',
    art: 'char_season_spring.webp',
    dark: false,
  },
  {
    id: 'constellation',
    label: '夜读之城',
    description: '台灯夜色 · 阅读时钟',
    bg: '#0e1116',
    fg: '#ece5d4',
    muted: '#969c9f',
    accent: '#d9b66f',
    art: 'char_night_desk.webp',
    dark: true,
  },
  {
    id: 'signal',
    label: '纸上回声',
    description: '黑白剪纸 · 纸鸟回声',
    bg: '#272727',
    fg: '#f2efe7',
    muted: '#b4b3aa',
    accent: '#dad5c7',
    art: 'char_papercut.webp',
    dark: true,
  },
  {
    id: 'score',
    label: '三幕放映',
    description: '胶片三幕 · 书页放映',
    bg: '#0b0c0e',
    fg: '#eee4ce',
    muted: '#8d939a',
    accent: '#b99a6b',
    art: 'char_pv_open.webp',
    dark: true,
  },
  {
    id: 'ink',
    label: '远山晨光',
    description: '远山晨光 · 暖纸留白',
    bg: '#f5f0e6',
    fg: '#303b34',
    muted: '#6e796e',
    accent: '#9d704d',
    art: 'scene_mountain_dawn.webp',
    dark: false,
  },
  {
    id: 'festival',
    label: '晴空来信',
    description: '列车风景 · 旅途明信片',
    bg: '#eff1e9',
    fg: '#273e47',
    muted: '#697776',
    accent: '#b96f44',
    art: 'char_pv_train.webp',
    dark: false,
  },
]);

/** 4 套强调色（ReadingReportPalette）：浅底用深色、深底用亮色，保证文字对比。 */
export const REPORT_PALETTE_COLORS = Object.freeze({
  pine: { label: '原色', light: '#2a8178', dark: '#8db9b0', swatch: '#2a8178' },
  vermilion: { label: '朱砂', light: '#b4472f', dark: '#e08a6b', swatch: '#b4472f' },
  blue: { label: '靛蓝', light: '#33597e', dark: '#8ab2d6', swatch: '#33597e' },
  plum: { label: '紫雾', light: '#6a5170', dark: '#c1a9c8', swatch: '#6a5170' },
});

const MODULE_LABELS = Object.freeze({
  rhythm: '阅读节律',
  days: '阅读足迹',
  calendar: '阅读日历',
  books: '相伴书单',
  progress: '阅读进度',
  collection: '藏书构成',
  excerpts: '摘录与书签',
});

const FONT = Object.freeze({
  serif: "'ReadingSerifDisplay','Songti SC','STSong','SimSun','Noto Serif SC',serif",
  sans: "'ReadingDisplay','PingFang SC','Microsoft YaHei',sans-serif",
  mono: "'SF Mono','JetBrains Mono','Cascadia Mono',Consolas,monospace",
});

const PREVIEW_DIR = '/assets/reading_previews';
const ART_DIR = '/assets/report';

/* ---------------- 数据模型 ---------------- */

const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const clamp01 = (value) => Math.max(0, Math.min(1, num(value)));
const pad2 = (value) => String(value).padStart(2, '0');

function civilDate(ms) {
  const date = ms instanceof Date ? ms : new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
}

const dayKey = (ms) => {
  const date = new Date(ms);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
};
const dayMs = (key) => {
  const [y, m, d] = String(key).split('-').map(Number);
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
};

/** 把统计区间配置解析成 UTC 日键窗口，与统计页完全一致。 */
export function resolveReportRange(options = {}, now = new Date()) {
  const period = STATS_RANGE_PERIODS.includes(Number(options.period)) ? Number(options.period) : 30;
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const todayKey = dayKey(todayMs);
  let from = typeof options.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.from) ? options.from : null;
  let until = typeof options.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.until) ? options.until : null;
  if (!from || !until || until < from) {
    from = null;
    until = null;
  }
  const startKey = from && until ? from : dayKey(todayMs - (period - 1) * 86400000);
  const endKey = from && until ? (until > todayKey ? todayKey : until) : todayKey;
  const startMs = dayMs(startKey);
  const endMs = dayMs(endKey);
  return {
    period,
    from: from && until ? from : null,
    until: from && until ? until : null,
    custom: !!(from && until),
    startKey,
    endKey,
    startMs,
    endMs,
    days: Math.max(1, Math.round((endMs - startMs) / 86400000) + 1),
  };
}

export function buildReportModel(payload = {}, options = null) {
  const opts = options || normalizeOptions(payload.options, payload.range);
  const range = resolveReportRange(opts, payload.now instanceof Date ? payload.now : new Date());
  const stats = payload.stats || {};
  const books = Array.isArray(payload.books) ? payload.books : [];
  const history = Array.isArray(payload.history) ? payload.history : [];
  const bookmarks = Array.isArray(payload.bookmarks) ? payload.bookmarks : [];

  const daily = stats.daily && typeof stats.daily === 'object' ? stats.daily : {};
  const dailySeconds = stats.dailySeconds && typeof stats.dailySeconds === 'object' ? stats.dailySeconds : {};
  const bookSeconds = stats.bookSeconds && typeof stats.bookSeconds === 'object' ? stats.bookSeconds : {};

  const days = [];
  for (let i = 0; i < range.days; i += 1) {
    const ms = range.startMs + i * 86400000;
    const key = dayKey(ms);
    const bucket = daily[key];
    const seconds = Math.max(0, Math.round(num(bucket?.seconds ?? dailySeconds[key])));
    const turns = Math.max(0, Math.round(num(bucket?.turns)));
    const bookMap = bucket?.books && typeof bucket.books === 'object' ? bucket.books : {};
    days.push({
      key,
      ms,
      seconds,
      turns,
      books: bookMap,
      bookCount: Object.keys(bookMap).filter((id) => num(bookMap[id]) > 0).length,
    });
  }
  const periodSeconds = days.reduce((sum, day) => sum + day.seconds, 0);
  const hasDailyDetail = days.some((day) => day.seconds > 0);
  const totalSeconds = hasDailyDetail
    ? Math.max(periodSeconds, Math.round(num(stats.totalSeconds)))
    : Math.max(0, Math.round(num(stats.totalSeconds)));
  const periodTurns = days.reduce((sum, day) => sum + day.turns, 0);
  const totalTurns = Math.max(periodTurns, Math.round(num(stats.totalTurns)));
  const activeDays = days.filter((day) => day.seconds > 0).length;

  const hours = new Array(24).fill(0);
  const hourlyDetail = stats.hourlyByDay && typeof stats.hourlyByDay === 'object' ? stats.hourlyByDay : {};
  let hasHourDetail = false;
  days.forEach((day) => {
    const detail = hourlyDetail[day.key];
    if (!detail || typeof detail !== 'object') return;
    hasHourDetail = true;
    Object.entries(detail).forEach(([hourText, map]) => {
      const hour = Number(hourText);
      if (!(hour >= 0 && hour < 24)) return;
      hours[hour] += Object.values(map || {}).reduce((sum, value) => sum + Math.max(0, Math.round(num(value))), 0);
    });
  });
  if (!hasHourDetail && Array.isArray(stats.hourlySeconds) && stats.hourlySeconds.length === 24) {
    stats.hourlySeconds.forEach((value, index) => {
      hours[index] = Math.max(0, Math.round(num(value)));
    });
  }
  const peakHour = hours.reduce((best, value, index, arr) => (value > arr[best] ? index : best), 0);
  const nightSeconds = [22, 23, 0, 1, 2, 3, 4, 5].reduce((sum, hour) => sum + hours[hour], 0);
  const nightRatio = periodSeconds > 0 ? Math.min(1, nightSeconds / periodSeconds) : 0;

  const hideTitles = opts.hideBookTitles === true;
  const hideAuthors = opts.hideAuthorNames === true;
  const displayTitle = (book, fallback = '未命名') => {
    if (hideTitles) return '未署名书目';
    return String(book?.title || fallback).trim() || fallback;
  };
  const displayAuthor = (book) => (hideAuthors ? '匿名作者' : String(book?.author || '佚名').trim() || '佚名');

  const periodBookIds = new Set();
  days.forEach((day) => Object.keys(day.books).forEach((id) => periodBookIds.add(id)));
  history.forEach((row) => {
    const at = num(row.visitedAt);
    if (at >= range.startMs && at <= range.endMs + 86400000 - 1) periodBookIds.add(String(row.bookId));
  });

  const list = books
    .map((book) => {
      const inRange = periodBookIds.has(String(book.id));
      let seconds = 0;
      days.forEach((day) => {
        seconds += Math.max(0, Math.round(num(day.books[book.id])));
      });
      if (!seconds && inRange) seconds = Math.max(0, Math.round(num(bookSeconds[book.id])));
      return {
        id: String(book.id),
        title: displayTitle(book),
        author: displayAuthor(book),
        percent: clamp01(book.progress?.percent),
        seconds,
        inRange,
      };
    })
    .sort((a, b) => b.percent - a.percent || b.seconds - a.seconds || a.title.localeCompare(b.title, 'zh'));

  const recent = history
    .filter((row) => {
      const at = num(row.visitedAt);
      return at >= range.startMs && at <= range.endMs + 86400000 - 1;
    })
    .slice(0, 8)
    .map((row) => ({
      title: hideTitles ? '未署名书目' : String(row.title || '未命名').trim() || '未命名',
      author: hideAuthors ? '匿名作者' : String(row.author || '佚名').trim() || '佚名',
      chapter: String(row.chapterLabel || '').trim(),
      percent: clamp01(row.percent),
      at: num(row.visitedAt),
    }));

  const marksAll = bookmarks
    .map((mark) => ({
      title: hideTitles ? '未署名书目' : String(mark.bookTitle || '').trim(),
      quote: String(mark.quote || '').trim(),
      note: String(mark.note || '').trim(),
      style: String(mark.style || 'bookmark'),
      category: String(mark.category || ''),
      at: num(mark.createdAt || mark.recordedAt),
    }))
    .sort((a, b) => b.at - a.at);
  const marksInRange = marksAll.filter((mark) => mark.at >= range.startMs && mark.at <= range.endMs + 86400000 - 1);
  const marks = opts.includeNotes ? marksAll : marksAll.map((mark) => ({ ...mark, note: '' }));
  const latestQuote = marksInRange.find((mark) => mark.quote) || marks.find((mark) => mark.quote) || null;

  const calendarDays = days.map((day) => ({
    ...day,
    level: day.seconds === 0 ? 0 : day.seconds < 300 ? 1 : day.seconds < 1200 ? 2 : day.seconds < 2700 ? 3 : 4,
  }));
  let streak = 0;
  let longest = 0;
  days.forEach((day) => {
    streak = day.seconds > 0 ? streak + 1 : 0;
    longest = Math.max(longest, streak);
  });

  const progressBuckets = [0, 0.25, 0.5, 0.75].map((min, index) => {
    const max = index === 3 ? 1.0001 : min + 0.25;
    return {
      label: ['0–25%', '25–50%', '50–75%', '75–100%'][index],
      count: books.filter((book) => clamp01(book.progress?.percent) >= min && clamp01(book.progress?.percent) < max)
        .length,
    };
  });

  const meta = stats.bookMeta && typeof stats.bookMeta === 'object' ? stats.bookMeta : {};
  const completions = [];
  Object.entries(meta).forEach(([bookId, info]) => {
    const at = num(info?.completedAt);
    if (at >= range.startMs && at <= range.endMs + 86400000 - 1) {
      const book = books.find((item) => String(item.id) === bookId);
      completions.push({
        bookId,
        title: displayTitle(book, '已移除的书'),
        author: displayAuthor(book),
        completedAt: at,
      });
    }
  });
  books.forEach((book) => {
    if (clamp01(book.progress?.percent) >= 0.995 && !meta[String(book.id)]?.completedAt) {
      completions.push({
        bookId: String(book.id),
        title: displayTitle(book),
        author: displayAuthor(book),
        completedAt: range.endMs,
      });
    }
  });

  const topBooks = list.slice(0, opts.bookLimit);
  const isLocalBook = (book) =>
    book?.local === true ||
    book?.source === 'local' ||
    book?.storage === 'local' ||
    String(book?.origin || '').toLowerCase() === 'local';
  const localCount = books.filter(isLocalBook).length;
  const authors = new Set(
    books.map((book) => String(book.author || '').trim()).filter((author) => author && author !== '佚名')
  );
  const collection = {
    total: books.length,
    local: localCount,
    online: Math.max(0, books.length - localCount),
    authors: authors.size,
  };
  const hasData =
    totalSeconds > 0 ||
    totalTurns > 0 ||
    bookmarks.length > 0 ||
    history.length > 0 ||
    list.some((book) => book.percent > 0 || book.seconds > 0);

  const generatedAt = payload.now instanceof Date ? payload.now : new Date();
  return {
    totalSeconds,
    periodSeconds,
    minuteValue: Math.round(periodSeconds / 60),
    hourValue: Math.round((periodSeconds / 3600) * 10) / 10,
    totalMinuteValue: Math.round(totalSeconds / 60),
    totalTurns,
    totalTurnsAll: totalTurns,
    periodTurns,
    volumes: books.length,
    activeDays,
    observedDays: range.days,
    longestStreak: longest,
    nightRatio,
    nightSeconds,
    peakHour,
    peakSeconds: hours[peakHour],
    hours,
    minutes: Math.round(periodSeconds / 60),
    topBooks,
    allBooks: list,
    recent,
    marks,
    marksInRange,
    bookmarkCount: opts.includeNotes ? bookmarks.length : marksInRange.length,
    latestQuote,
    hasData,
    daily: calendarDays,
    calendarDays,
    progressBuckets,
    completions,
    collection,
    range,
    rangeLabel: `${civilDate(range.startMs)} — ${civilDate(range.endMs)}`,
    generatedLabel: civilDate(generatedAt),
    dateLabel: civilDate(generatedAt).replace(/\./g, ''),
    durationLabel:
      periodSeconds >= 3600
        ? `${Math.round((periodSeconds / 3600) * 10) / 10} 小时`
        : `${Math.round(periodSeconds / 60)} 分钟`,
    options: opts,
  };
}

/* ---------------- 配置归一化 ---------------- */

export function normalizeOptions(patch = {}, inheritRange = null) {
  const base = getReportOptions();
  const next = { ...base, ...(patch || {}) };
  if (inheritRange) {
    if (inheritRange.from && inheritRange.until) {
      next.from = inheritRange.from;
      next.until = inheritRange.until;
    } else if (STATS_RANGE_PERIODS.includes(Number(inheritRange.period))) {
      next.period = Number(inheritRange.period);
      next.from = null;
      next.until = null;
    }
  }
  next.modules = REPORT_MODULES.filter((key) =>
    (Array.isArray(next.modules) ? next.modules : base.modules).includes(key)
  );
  next.bookLimit = REPORT_BOOK_LIMITS.includes(Number(next.bookLimit)) ? Number(next.bookLimit) : base.bookLimit;
  return next;
}

/* ---------------- 画布工具 ---------------- */

const artCache = new Map();
let fontsPromise = null;

function loadArt(file) {
  if (!file) return Promise.resolve(null);
  const src = file.startsWith('http') || file.startsWith('/') ? file : `${ART_DIR}/${file}`;
  if (artCache.has(src)) return artCache.get(src);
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
  artCache.set(src, promise);
  return promise;
}

function ensureFonts() {
  if (fontsPromise) return fontsPromise;
  const specs = [
    `700 34px ${FONT.serif}`,
    `400 18px ${FONT.serif}`,
    `700 72px ${FONT.sans}`,
    `500 10px ${FONT.mono}`,
    `500 12px ${FONT.sans}`,
  ];
  try {
    fontsPromise = Promise.all(specs.map((s) => document.fonts.load(s).catch(() => [])));
  } catch {
    fontsPromise = Promise.resolve([]);
  }
  return fontsPromise;
}

function font(ctx, size, family, weight = 500) {
  ctx.font = `${weight} ${size}px ${family}`;
}

function text(ctx, value, x, y, opts = {}) {
  const {
    size = 12,
    color = '#000',
    family = FONT.sans,
    weight = 500,
    align = 'left',
    baseline = 'alphabetic',
    spacing = 0,
    alpha = 1,
  } = opts;
  ctx.save();
  ctx.globalAlpha *= alpha;
  font(ctx, size, family, weight);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  try {
    ctx.letterSpacing = `${spacing}px`;
  } catch {}
  ctx.fillText(String(value == null ? '' : value), x, y);
  ctx.restore();
}

function ellipsis(ctx, value, maxWidth, family, weight = 500, size = 12) {
  font(ctx, size, family, weight);
  const raw = String(value == null ? '' : value);
  if (ctx.measureText(raw).width <= maxWidth) return raw;
  let out = raw;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1);
  return `${out}…`;
}

function wrap(ctx, value, maxWidth, family, size, weight = 400, maxLines = 99) {
  font(ctx, size, family, weight);
  const lines = [];
  for (const paragraph of String(value || '').split('\n')) {
    let line = '';
    for (const ch of paragraph) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxWidth) {
        lines.push(line);
        line = ch;
      } else line = test;
      if (lines.length >= maxLines) break;
    }
    if (lines.length >= maxLines) break;
    lines.push(line);
  }
  return lines.slice(0, maxLines);
}

function rule(ctx, x1, y1, x2, y2, color, width = 1) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.restore();
}

function hexAlpha(hex, alpha) {
  const raw = String(hex || '#000000').replace('#', '');
  const full =
    raw.length === 3
      ? raw
          .split('')
          .map((c) => c + c)
          .join('')
      : raw.padEnd(6, '0').slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return `rgba(${r},${g},${b},${alpha})`;
}

function box(ctx, x, y, w, h, fill, radius = 0) {
  ctx.save();
  ctx.fillStyle = fill;
  if (radius > 0 && typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
  } else ctx.fillRect(x, y, w, h);
  ctx.restore();
}

function frame(ctx, x, y, w, h, color, width = 1) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

function drawCover(ctx, img, x, y, w, h, alignX = 0.5, alignY = 0.5) {
  if (!img || !img.width || !img.height) return false;
  const scale = Math.max(w / img.width, h / img.height);
  const sw = w / scale;
  const sh = h / scale;
  const sx = Math.max(0, Math.min(img.width - sw, (img.width - sw) * alignX));
  const sy = Math.max(0, Math.min(img.height - sh, (img.height - sh) * alignY));
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
  return true;
}

function gradient(ctx, x0, y0, x1, y1, stops, w = W, h = 720) {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  stops.forEach(([offset, color]) => g.addColorStop(offset, color));
  ctx.save();
  ctx.fillStyle = g;
  ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0) || w, Math.abs(y1 - y0) || h);
  ctx.restore();
}

function verticalText(ctx, value, x, y, size, color, family = FONT.serif, weight = 700, step = 1.12) {
  const chars = [...String(value || '')];
  ctx.save();
  font(ctx, size, family, weight);
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  chars.forEach((ch, index) => ctx.fillText(ch, x, y + size * step * index));
  ctx.restore();
}

function seasonArt(now = new Date()) {
  const month = now.getMonth() + 1;
  const season =
    month >= 3 && month <= 5
      ? 'spring'
      : month >= 6 && month <= 8
        ? 'summer'
        : month >= 9 && month <= 11
          ? 'autumn'
          : 'winter';
  return `char_season_${season}.webp`;
}

/* ---------------- 主题取色 / 版式计划 ---------------- */

function specFor(layout, options) {
  const palette = REPORT_PALETTE_COLORS[options.palette] || REPORT_PALETTE_COLORS.pine;
  return {
    ...layout,
    accent: layout.dark ? palette.dark : palette.light,
    palette: options.palette,
    paletteLabel: palette.label,
  };
}

const MODULE_HEIGHTS = Object.freeze({
  rhythm: 88,
  days: 64,
  progress: 64,
  calendar: 108,
  collection: 74,
  excerpts: 70,
});

/** 动态长图排版：返回 { height, rows:[{height, modules}] }；默认全选 7 模块且 5 本书 = 720。 */
export function planReport(options) {
  const modules = new Set(options.modules);
  const rows = [];
  if (modules.has('rhythm')) rows.push({ height: MODULE_HEIGHTS.rhythm, modules: ['rhythm'] });
  const halfTop = ['days', 'progress'].filter((key) => modules.has(key));
  if (halfTop.length) rows.push({ height: MODULE_HEIGHTS.days, modules: halfTop });
  if (modules.has('calendar')) rows.push({ height: MODULE_HEIGHTS.calendar, modules: ['calendar'] });
  const booksH = options.bookLimit * 15 + 18;
  const halfBottom = ['books', 'collection'].filter((key) => modules.has(key));
  if (halfBottom.length) {
    const height = Math.max(...halfBottom.map((key) => (key === 'books' ? booksH : MODULE_HEIGHTS.collection)));
    rows.push({ height, modules: halfBottom });
  }
  if (modules.has('excerpts')) rows.push({ height: MODULE_HEIGHTS.excerpts, modules: ['excerpts'] });
  const contentH = rows.reduce((sum, row) => sum + row.height, 0) + Math.max(0, rows.length - 1) * ROW_GAP;
  const height = Math.max(560, PAD_TOP + HEADER_H + contentH + FOOTER_H);
  return { width: W, height, rows, contentH, headerH: HEADER_H, footerH: FOOTER_H, padTop: PAD_TOP };
}

/* ---------------- 版式头（8 套视觉 DNA） ---------------- */

function drawHeader(ctx, spec, model, art, options, plan) {
  box(ctx, 0, 0, plan.width, plan.height, spec.bg);
  const title = (options.title || '阅读报告').slice(0, 36);
  const nickname = (options.nickname || '').slice(0, 24);
  const note = (options.note || '').slice(0, 80);
  const dark = spec.dark;
  const hair = dark ? 'rgba(255,255,255,0.14)' : 'rgba(36,49,46,0.14)';

  if (spec.id === 'archive') {
    frame(ctx, 16, 16, W - 32, plan.height - 32, hexAlpha(spec.fg, 0.16), 1);
    frame(ctx, 22, 22, W - 44, plan.height - 44, hexAlpha(spec.fg, 0.08), 1);
  } else if (spec.id === 'festival') {
    frame(ctx, 22, 22, W - 44, plan.height - 44, hexAlpha(spec.fg, 0.2), 1);
  } else if (spec.id === 'editorial' || spec.id === 'ink') {
    rule(ctx, 36, 52, W - 36, 52, hair, 1);
  } else if (spec.id === 'score') {
    ctx.save();
    for (let y = 20; y < plan.height - 12; y += 26) {
      box(ctx, 9, y, 6, 12, 'rgba(238,228,206,0.2)', 1);
      box(ctx, W - 15, y, 6, 12, 'rgba(238,228,206,0.2)', 1);
    }
    ctx.restore();
  } else if (spec.id === 'constellation') {
    ctx.save();
    ctx.fillStyle = 'rgba(236,229,212,0.32)';
    const stars = [
      [42, 62, 1.2],
      [96, 108, 1],
      [150, 50, 1.3],
      [206, 88, 1],
      [262, 44, 1.2],
      [330, 100, 1],
      [382, 58, 1.4],
      [420, 112, 1],
    ];
    stars.forEach(([x, y, r]) => {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  } else if (spec.id === 'signal') {
    box(ctx, 20, 44, W - 40, 162, '#f4f2e9', 2);
  }

  // 头图：不同版式的取景不同
  const artPositions = {
    archive: [318, 34, 126, 92],
    shelf: [0, 0, W, 200],
    editorial: [24, 60, W - 48, 150],
    constellation: [252, 28, 192, 168],
    signal: [300, 54, 128, 142],
    score: [36, 56, W - 72, 150],
    ink: [0, 0, W, 200],
    festival: [338, 44, 104, 92],
  };
  const artAt = artPositions[spec.id];
  if (art && artAt) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(artAt[0], artAt[1], artAt[2], artAt[3]);
    ctx.clip();
    if (spec.id === 'signal') ctx.filter = 'grayscale(1) contrast(1.05)';
    else if (dark) ctx.filter = 'saturate(.78) brightness(.9)';
    else ctx.filter = 'saturate(.9)';
    drawCover(
      ctx,
      art,
      artAt[0],
      artAt[1],
      artAt[2],
      artAt[3],
      spec.id === 'archive' || spec.id === 'signal' ? 1 : 0.5,
      spec.id === 'shelf' || spec.id === 'ink' ? 0.3 : 0.45
    );
    ctx.restore();
    if (spec.id === 'shelf' || spec.id === 'ink') {
      gradient(ctx, 0, 90, 0, artAt[3], [
        [0, hexAlpha(spec.bg, 0)],
        [1, hexAlpha(spec.bg, 1)],
      ]);
    } else if (spec.id === 'editorial') {
      frame(ctx, 24, 60, W - 48, 150, hexAlpha(spec.fg, 0.14), 1);
    } else if (spec.id === 'constellation') {
      gradient(ctx, 252, 90, 252, 196, [
        [0, hexAlpha(spec.bg, 0)],
        [1, hexAlpha(spec.bg, 0.9)],
      ]);
    } else if (spec.id === 'festival') {
      frame(ctx, 334, 40, 112, 100, hexAlpha(spec.accent, 0.55), 1);
    } else if (spec.id === 'score') {
      frame(ctx, 36, 56, W - 72, 150, hexAlpha(spec.accent, 0.45), 1);
    }
  }

  const paletteLabel = REPORT_PALETTE_COLORS[options.palette]?.label || '原色';
  const code = `${spec.label.toUpperCase()} / ${paletteLabel.toUpperCase()}`;
  text(ctx, code, 36, 40, { size: 8.5, color: spec.accent, family: FONT.mono, spacing: 1.4 });
  text(ctx, options.signature ? 'WK / PERSONAL REPORT' : 'WK / PRIVATE', W - 36, 40, {
    size: 8.5,
    color: spec.muted,
    family: FONT.mono,
    spacing: 1,
    align: 'right',
  });

  const titleY =
    spec.id === 'shelf' || spec.id === 'ink' ? 150 : spec.id === 'signal' ? 108 : spec.id === 'festival' ? 112 : 116;
  const titleColor = spec.id === 'signal' ? '#272727' : spec.fg;
  const titleSize = spec.id === 'ink' ? 30 : 32;
  if (spec.id === 'ink') {
    verticalText(ctx, title.slice(0, 8), W - 54, titleY - 6, 32, spec.fg, FONT.serif, 700, 1.1);
    text(ctx, title, 36, titleY + 6, { size: titleSize, color: spec.fg, family: FONT.serif, weight: 700 });
  } else {
    text(ctx, ellipsis(ctx, title, spec.id === 'signal' ? 250 : W - 72, FONT.serif, 700, titleSize), 36, titleY, {
      size: titleSize,
      color: titleColor,
      family: FONT.serif,
      weight: 700,
    });
  }
  text(ctx, model.rangeLabel, 36, titleY + 20, { size: 8.5, color: spec.muted, family: FONT.mono, spacing: 0.4 });
  if (nickname) text(ctx, `致 ${nickname}`, 36, titleY + 38, { size: 10, color: spec.accent, family: FONT.serif });

  // 主数字
  const bigY = spec.id === 'signal' ? 168 : 178;
  const bigColor = spec.id === 'signal' ? '#272727' : spec.fg;
  text(ctx, String(model.minuteValue), 36, bigY, { size: 46, color: bigColor, family: FONT.sans, weight: 700 });
  font(ctx, 46, FONT.sans, 700);
  const bigWidth = ctx.measureText(String(model.minuteValue)).width;
  text(ctx, '分钟 · 区间阅读', 40 + bigWidth, bigY, { size: 9.5, color: spec.muted, family: FONT.sans });
  text(ctx, `${model.activeDays} 天 · ${model.totalTurns} 次翻页 · ${model.bookmarkCount} 条记号`, 36, bigY + 16, {
    size: 8.5,
    color: spec.muted,
    family: FONT.mono,
    spacing: 0.3,
  });
  if (note) {
    const noteLines = wrap(ctx, note, W - 72, FONT.serif, 9.5, 400, 2);
    noteLines.forEach((line, index) => {
      text(ctx, line, 36, plan.padTop + HEADER_H - 14 + index * 13, {
        size: 9.5,
        color: spec.muted,
        family: FONT.serif,
      });
    });
  }
}

/* ---------------- 模块绘制 ---------------- */

function moduleTitle(ctx, spec, label, x, y, width) {
  text(ctx, label, x, y, { size: 8, color: spec.accent, family: FONT.mono, spacing: 1 });
  rule(ctx, x, y + 4, x + width, y + 4, hexAlpha(spec.fg, 0.12), 0.8);
}

function drawRhythmModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '阅读节律 / RHYTHM', x, y + 9, w);
  const values = model.daily.map((day) => day.seconds);
  const max = Math.max(1, ...values);
  const barW = w / Math.max(1, values.length);
  values.forEach((value, index) => {
    const barH = Math.max(value > 0 ? 2 : 0, (value / max) * (h - 24));
    if (!barH) return;
    box(
      ctx,
      x + index * barW,
      y + h - 4 - barH,
      Math.max(1, barW - 0.7),
      barH,
      hexAlpha(spec.accent, value === max ? 0.95 : 0.5)
    );
  });
  text(
    ctx,
    `峰值 ${Math.max(...values) >= 60 ? `${Math.round(Math.max(...values) / 60)} 分钟` : `${Math.max(...values)} 秒`}`,
    x + w,
    y + h - 2,
    {
      size: 7.5,
      color: spec.muted,
      family: FONT.mono,
      align: 'right',
    }
  );
}

function drawDaysModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '阅读足迹 / DAYS', x, y + 9, w);
  text(ctx, String(model.activeDays), x, y + 36, { size: 24, color: spec.fg, family: FONT.sans, weight: 700 });
  text(ctx, '活跃天', x + 30 + String(model.activeDays).length * 13, y + 36, { size: 8, color: spec.muted });
  text(ctx, `最长连续 ${model.longestStreak} 天`, x, y + h - 2, { size: 8, color: spec.muted, family: FONT.mono });
}

function drawProgressModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '阅读进度 / PROGRESS', x, y + 9, w);
  const max = Math.max(1, ...model.progressBuckets.map((bucket) => bucket.count));
  const cell = (w - 12) / 4;
  model.progressBuckets.forEach((bucket, index) => {
    const barH = Math.max(2, (bucket.count / max) * (h - 34));
    box(ctx, x + index * cell, y + h - 6 - barH, cell - 4, barH, hexAlpha(spec.accent, 0.34 + index * 0.16));
    text(ctx, String(bucket.count), x + index * cell, y + h - 8 - barH - 2, {
      size: 7,
      color: spec.muted,
      family: FONT.mono,
    });
    text(ctx, bucket.label, x + index * cell, y + h - 1, { size: 6.5, color: spec.muted, family: FONT.mono });
  });
}

function drawCalendarModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '阅读日历 / CALENDAR', x, y + 9, w);
  const cell = 9;
  const cols = 28;
  const rows = Math.ceil(model.calendarDays.length / cols);
  const cellW = Math.min(cell, (w - 2) / cols);
  const cellH = Math.min(cell, (h - 22) / Math.max(1, rows));
  model.calendarDays.forEach((day, index) => {
    const cx = x + (index % cols) * (cellW + 1.4);
    const cy = y + 18 + Math.floor(index / cols) * (cellH + 1.4);
    const alpha = day.level === 0 ? 0.06 : 0.18 + day.level * 0.2;
    box(ctx, cx, cy, cellW, cellH, hexAlpha(spec.accent, alpha), 1);
  });
}

function drawBooksModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '相伴书单 / BOOKS', x, y + 9, w);
  const rows = model.topBooks;
  if (!rows.length) {
    text(ctx, '还没有相伴书单', x, y + 34, { size: 9, color: spec.muted });
    return;
  }
  rows.forEach((book, index) => {
    const rowY = y + 26 + index * 15;
    const title = ellipsis(ctx, book.title, w - 56, FONT.serif, 700, 9);
    text(ctx, title, x, rowY, { size: 9, color: spec.fg, family: FONT.serif, weight: 700 });
    text(ctx, `${Math.round(book.percent * 100)}%`, x + w, rowY, {
      size: 7.5,
      color: spec.muted,
      family: FONT.mono,
      align: 'right',
    });
    box(ctx, x, rowY + 3, w, 1.4, hexAlpha(spec.fg, 0.1));
    box(ctx, x, rowY + 3, Math.max(1, w * book.percent), 1.4, spec.accent);
  });
}

function drawCollectionModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '藏书构成 / COLLECTION', x, y + 9, w);
  const books = model.allBooks.length;
  const local = model.collection?.local ?? 0;
  const online = model.collection?.online ?? Math.max(0, books - local);
  text(ctx, `${books} 本`, x, y + 34, { size: 20, color: spec.fg, family: FONT.sans, weight: 700 });
  text(ctx, `在线 ${online} · 本地 ${local} · 作者 ${model.collection?.authors ?? 0} 位`, x, y + h - 4, {
    size: 7.5,
    color: spec.muted,
    family: FONT.mono,
  });
}

function drawExcerptsModule(ctx, spec, model, x, y, w, h) {
  moduleTitle(ctx, spec, '摘录与书签 / EXCERPTS', x, y + 9, w);
  text(ctx, `${model.bookmarkCount} 条`, x, y + 30, { size: 18, color: spec.fg, family: FONT.sans, weight: 700 });
  const quote = model.latestQuote;
  if (quote?.quote) {
    const lines = wrap(ctx, `“${quote.quote}”`, w - 74, FONT.serif, 8.5, 400, 2);
    lines.forEach((line, index) =>
      text(ctx, line, x + 64, y + 24 + index * 12, { size: 8.5, color: spec.muted, family: FONT.serif })
    );
  } else {
    text(ctx, '还没有摘录', x + 64, y + 26, { size: 8.5, color: spec.muted, family: FONT.sans });
  }
}

const MODULE_DRAWERS = {
  rhythm: drawRhythmModule,
  days: drawDaysModule,
  progress: drawProgressModule,
  calendar: drawCalendarModule,
  books: drawBooksModule,
  collection: drawCollectionModule,
  excerpts: drawExcerptsModule,
};

function drawModules(ctx, spec, model, options, plan) {
  let y = plan.padTop + HEADER_H;
  plan.rows.forEach((row) => {
    const count = row.modules.length;
    const gap = 12;
    const width = count === 1 ? W - 72 : (W - 72 - gap) / 2;
    row.modules.forEach((key, index) => {
      const x = 36 + index * (width + gap);
      const drawer = MODULE_DRAWERS[key];
      if (drawer) drawer(ctx, spec, model, x, y, width, row.height);
    });
    y += row.height + ROW_GAP;
  });
}

function drawFooter(ctx, spec, model, options, plan) {
  const y = plan.height - 22;
  rule(ctx, 36, y - 14, W - 36, y - 14, hexAlpha(spec.fg, 0.12), 1);
  if (options.signature) {
    text(ctx, '轻小说文库 · WK READING ARCHIVE', 36, y, {
      size: 7.5,
      color: spec.muted,
      family: FONT.mono,
      spacing: 0.9,
    });
  } else {
    text(ctx, 'WK READING REPORT', 36, y, { size: 7.5, color: spec.muted, family: FONT.mono, spacing: 0.9 });
  }
  text(ctx, `${spec.id.toUpperCase()} / ${model.dateLabel}`, W - 36, y, {
    size: 7.5,
    color: spec.muted,
    family: FONT.mono,
    spacing: 0.9,
    align: 'right',
  });
}

function drawEmpty(ctx, spec, model, art, options, plan) {
  box(ctx, 0, 0, plan.width, plan.height, spec.bg);
  if (art) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, 210);
    ctx.clip();
    ctx.filter = spec.dark ? 'saturate(.7) brightness(.85)' : 'saturate(.85)';
    drawCover(ctx, art, 0, 0, W, 210, 0.5, 0.35);
    ctx.restore();
    gradient(ctx, 0, 80, 0, 210, [
      [0, hexAlpha(spec.bg, 0)],
      [1, hexAlpha(spec.bg, 1)],
    ]);
  }
  text(ctx, `REPORT / ${spec.id.toUpperCase()}`, 36, 48, {
    size: 8.5,
    color: spec.accent,
    family: FONT.mono,
    spacing: 1.5,
  });
  text(ctx, (options.title || spec.label).slice(0, 36), 36, 128, {
    size: 30,
    color: spec.fg,
    family: FONT.serif,
    weight: 700,
  });
  text(ctx, spec.description, 36, 148, { size: 9, color: spec.muted, family: FONT.sans, spacing: 0.4 });
  box(ctx, 48, 260, W - 96, 150, hexAlpha(spec.fg, spec.dark ? 0.06 : 0.05), 4);
  text(ctx, 'READING / EMPTY', W / 2, 300, {
    size: 9,
    color: spec.accent,
    family: FONT.mono,
    align: 'center',
    spacing: 1.5,
  });
  text(ctx, '还没有阅读记录', W / 2, 342, {
    size: 20,
    color: spec.fg,
    family: spec.dark ? FONT.sans : FONT.serif,
    weight: 700,
    align: 'center',
  });
  text(ctx, '读几页再回来，这张卡会长成你的阅读档案。', W / 2, 370, {
    size: 10.5,
    color: spec.muted,
    family: FONT.sans,
    align: 'center',
  });
  if (options.note) {
    text(ctx, options.note.slice(0, 80), W / 2, 410, {
      size: 9.5,
      color: spec.muted,
      family: FONT.serif,
      align: 'center',
    });
  }
  drawFooter(ctx, spec, model, options, plan);
}

/* ---------------- 渲染入口 ---------------- */

export function getReportLayout(id) {
  return REPORT_LAYOUTS.find((layout) => layout.id === id) || REPORT_LAYOUTS[0];
}

/**
 * 渲染任意版式到 Canvas（预览与导出共用）。高度由 planReport 动态计算。
 * @param {string} layoutId
 * @param {object} payload { books, stats, history, bookmarks, now, range }
 * @param {{scale?: number, model?: object, options?: object}} options
 */
export async function renderReportCanvas(
  layoutId,
  payload = {},
  { scale = EXPORT_SCALE, model: presetModel, options: presetOptions } = {}
) {
  const options = normalizeOptions(presetOptions || payload.options, presetOptions ? null : payload.range);
  const layout = getReportLayout(layoutId);
  const spec = specFor(layout, options);
  const model = presetModel || buildReportModel(payload, options);
  const plan = planReport(options);
  await ensureFonts().catch(() => {});
  const bannerFile =
    spec.id === 'editorial' ? seasonArt(payload.now instanceof Date ? payload.now : new Date()) : spec.art;
  const art = await loadArt(bannerFile);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(W * scale);
  canvas.height = Math.round(plan.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(scale, scale);
  ctx.textBaseline = 'alphabetic';
  if (model.hasData) {
    drawHeader(ctx, spec, model, art, options, plan);
    drawModules(ctx, spec, model, options, plan);
    drawFooter(ctx, spec, model, options, plan);
  } else {
    drawEmpty(ctx, spec, model, art, options, plan);
  }
  ctx.restore();
  return { canvas, model, layout: spec, options, plan, width: W, height: plan.height, scale };
}

export function reportFileName(layoutId, model) {
  const layout = getReportLayout(layoutId);
  return `阅读报告-${layout.label}-${model?.dateLabel || 'date'}.png`;
}

/* ---------------- 工作室样式 ---------------- */

const STYLE_ID = 'wk-report-styles';
const styleText = `
.wk-report-overlay{position:fixed;inset:0;z-index:17000;display:flex;align-items:center;justify-content:center;padding:12px;background:rgba(8,10,9,.78);-webkit-backdrop-filter:blur(7px);backdrop-filter:blur(7px)}
.wk-report-shell{width:min(1080px,100%);max-height:97vh;display:flex;flex-direction:column;gap:9px;padding:14px;border-radius:18px;background:#101312;color:#e9ece7;box-shadow:0 30px 90px rgba(0,0,0,.55);border:1px solid rgba(255,255,255,.08)}
.wk-report-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.wk-report-head h2{margin:2px 0 0;font:600 18px/1.2 var(--wk-app-font,PingFang SC,sans-serif)}
.wk-report-code{font:500 9px/1.2 var(--wk-mono,monospace);letter-spacing:1.05px;color:#8fa09a;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:62vw}
.wk-report-head-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.wk-report-btn{height:34px;padding:0 14px;border-radius:17px;border:1px solid rgba(255,255,255,.16);background:transparent;color:inherit;font:600 12px/1 var(--wk-app-font,PingFang SC,sans-serif);cursor:pointer}
.wk-report-btn.is-primary{background:#8db9b0;border-color:#8db9b0;color:#101312}
.wk-report-btn[disabled]{opacity:.5;cursor:default}
.wk-report-layout{display:flex;gap:10px;align-items:stretch;min-height:0;flex:1}
.wk-report-side{flex:0 0 300px;min-width:0;display:flex;flex-direction:column;gap:8px;min-height:0}
.wk-report-thumbs{display:flex;gap:8px;overflow-x:auto;padding:4px 2px 8px;scrollbar-width:thin}
.wk-report-thumb{flex:0 0 92px;border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:4px;background:rgba(255,255,255,.03);color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px}
.wk-report-thumb img{width:100%;height:52px;object-fit:cover;border-radius:6px;display:block;background:#1b211f}
.wk-report-thumb span{font:600 10px/1.2 var(--wk-app-font,PingFang SC,sans-serif);color:#b9c4bf;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wk-report-thumb.is-active{border-color:#8db9b0;box-shadow:0 0 0 1px rgba(141,185,176,.45) inset}
.wk-report-thumb.is-active span{color:#e9ece7}
.wk-report-stage{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.03);border-radius:12px;padding:10px;overflow:hidden;cursor:grab;touch-action:none}
.wk-report-stage.is-dragging{cursor:grabbing}
.wk-report-stage__inner{display:flex;align-items:center;justify-content:center;transform-origin:center center;will-change:transform}
.wk-report-stage canvas{display:block;border-radius:6px;box-shadow:0 12px 32px rgba(0,0,0,.42);max-width:none;max-height:none;height:min(56vh,600px);width:auto}
.wk-report-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font:500 10px/1.4 var(--wk-mono,monospace);letter-spacing:.6px;color:#8fa09a}
.wk-report-note{color:#8fa09a}
.wk-report-hint{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);padding:4px 12px;border-radius:12px;background:rgba(0,0,0,.55);font:500 9px/1.6 var(--wk-mono,monospace);letter-spacing:.5px;color:#cfd8d3;opacity:0;pointer-events:none;transition:opacity .22s ease-out}
.wk-report-hint.is-on{opacity:1}
.wk-report-size{font:500 9px/1.4 var(--wk-mono,monospace);color:#8fa09a;white-space:nowrap}
.wk-report-btn{white-space:nowrap;flex-shrink:0}
.wk-report-zoom{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;overflow:hidden}
.wk-report-zoom [data-report-zoom-reset]{min-width:44px;padding:0 10px;border-radius:13px;white-space:nowrap;flex-shrink:0}
.wk-report-zoom .wk-report-options__label{white-space:nowrap;flex-shrink:0;font-size:10px}
@media (max-width:820px){
  .wk-report-overlay{padding:6px}
  .wk-report-shell{padding:10px 12px;gap:8px;border-radius:14px}
  .wk-report-head{gap:8px}
  .wk-report-head h2{font-size:16px}
  .wk-report-code{max-width:42vw}
  .wk-report-head-actions{flex-wrap:nowrap;gap:6px}
  .wk-report-size{display:none}
  .wk-report-btn{height:32px;padding:0 11px;font-size:11.5px}
  .wk-report-layout{flex-direction:column-reverse;overflow:auto;gap:8px}
  .wk-report-side{flex:0 0 auto}
  .wk-report-thumb{flex-basis:76px}
  .wk-report-thumb img{height:42px}
  .wk-report-stage{min-height:38vh;max-height:42vh;flex:0 0 auto;padding:8px}
  .wk-report-stage canvas{height:35vh;max-height:100%;max-width:100%;width:auto}
}
`;

function installStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = styleText;
  document.head.appendChild(style);
}

/* ---------------- 工作室状态 ---------------- */

const studio = {
  open: false,
  overlay: null,
  layoutId: 'archive',
  model: null,
  canvas: null,
  payload: null,
  options: null,
  exports: [],
  previousFocus: null,
  renderToken: 0,
  zoom: 1,
  panX: 0,
  panY: 0,
  hintTimer: 0,
};

export function isReportStudioOpen() {
  return !!(studio.open && studio.overlay && studio.overlay.isConnected);
}

export function closeReportStudio() {
  if (!studio.overlay) return;
  const el = studio.overlay;
  studio.open = false;
  studio.overlay = null;
  studio.canvas = null;
  clearTimeout(studio.hintTimer);
  el.remove();
  try {
    document.removeEventListener('keydown', onStudioKeydown, true);
  } catch {}
  const focus = studio.previousFocus;
  studio.previousFocus = null;
  try {
    if (focus && focus.isConnected && typeof focus.focus === 'function') focus.focus({ preventScroll: true });
  } catch {}
}

function onStudioKeydown(event) {
  if (!studio.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeReportStudio();
    return;
  }
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (event.target?.closest?.('input,textarea,select')) return;
    const index = REPORT_LAYOUTS.findIndex((layout) => layout.id === studio.layoutId);
    const next = (index + (event.key === 'ArrowRight' ? 1 : REPORT_LAYOUTS.length - 1)) % REPORT_LAYOUTS.length;
    event.preventDefault();
    selectLayout(REPORT_LAYOUTS[next].id);
  }
}

function publishState(extra = {}) {
  const layout = getReportLayout(studio.layoutId);
  const plan = studio.options ? planReport(studio.options) : null;
  window.__wkReport = {
    open: studio.open,
    layoutId: studio.layoutId,
    layoutLabel: layout.label,
    palette: studio.options?.palette || 'pine',
    options: studio.options,
    hasData: !!studio.model?.hasData,
    model: studio.model,
    plan: plan ? { width: plan.width, height: plan.height, rows: plan.rows.length } : null,
    exports: studio.exports.slice(),
    canvasSize: studio.canvas ? { width: studio.canvas.width, height: studio.canvas.height } : null,
    zoom: studio.zoom,
    ...extra,
  };
  const sizeEl = studio.overlay?.querySelector('[data-report-size]');
  if (sizeEl && studio.canvas)
    sizeEl.textContent = `${studio.canvas.width} × ${studio.canvas.height} PNG · ${studio.zoom.toFixed(2)}×`;
  const zoomEl = studio.overlay?.querySelector('[data-report-zoom-value]');
  if (zoomEl) zoomEl.textContent = `${studio.zoom.toFixed(1)}×`;
}

function applyTransform() {
  const inner = studio.overlay?.querySelector('.wk-report-stage__inner');
  if (!inner) return;
  inner.style.transform = `translate(${studio.panX}px, ${studio.panY}px) scale(${studio.zoom})`;
  const stage = studio.overlay?.querySelector('.wk-report-stage');
  if (stage) stage.classList.toggle('is-dragging', false);
  publishState();
}

function setZoom(next, anchor = null) {
  const clamped = Math.max(0.5, Math.min(3, Math.round(next * 100) / 100));
  studio.zoom = clamped;
  applyTransform();
  showHint(`缩放 ${clamped.toFixed(1)}× · 滚轮/双指缩放，拖拽平移`);
}

function showHint(message = '滚轮 / 双指缩放 · 拖拽平移查看细节') {
  const hint = studio.overlay?.querySelector('.wk-report-hint');
  if (!hint) return;
  hint.textContent = message;
  hint.classList.add('is-on');
  clearTimeout(studio.hintTimer);
  studio.hintTimer = setTimeout(() => hint.classList.remove('is-on'), 1400);
}

async function paintCurrent() {
  const token = ++studio.renderToken;
  const layout = getReportLayout(studio.layoutId);
  const canvasHost = studio.overlay?.querySelector('.wk-report-stage__inner');
  if (!canvasHost) return;
  try {
    const built = await renderReportCanvas(layout.id, studio.payload, {
      scale: EXPORT_SCALE,
      options: studio.options,
      model: studio.model,
    });
    if (token !== studio.renderToken || !studio.overlay) return;
    studio.canvas = built.canvas;
    canvasHost.innerHTML = '';
    canvasHost.appendChild(built.canvas);
    applyTransform();
    publishState();
  } catch (err) {
    canvasHost.innerHTML = `<p role="alert" style="color:#e9a0a0;font:12px/1.6 sans-serif">报告渲染失败：${String(err?.message || err)}</p>`;
    publishState({ error: String(err?.message || err) });
  }
}

function selectLayout(layoutId) {
  if (!studio.overlay) return;
  studio.layoutId = getReportLayout(layoutId).id;
  studio.overlay.querySelectorAll('.wk-report-thumb').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.layout === studio.layoutId);
    btn.setAttribute('aria-pressed', String(btn.dataset.layout === studio.layoutId));
  });
  paintCurrent();
}

function updateOption(patch, { repaint = true, rebuildModel = true } = {}) {
  studio.options = saveReportOptions({ ...studio.options, ...patch });
  if (rebuildModel) studio.model = buildReportModel(studio.payload, studio.options);
  paintCurrent();
  publishState();
  if (rebuildModel) syncOptionsUi();
}

function syncOptionsUi() {
  if (!studio.overlay || !studio.options) return;
  const options = studio.options;
  studio.overlay.querySelectorAll('[data-report-period]').forEach((btn) => {
    const value = btn.dataset.reportPeriod;
    const on = value === 'custom' ? !!options.from : !options.from && Number(value) === options.period;
    btn.classList.toggle('is-on', on);
  });
  studio.overlay.querySelectorAll('[data-report-palette]').forEach((btn) => {
    btn.classList.toggle('is-on', btn.dataset.reportPalette === options.palette);
  });
  studio.overlay.querySelectorAll('[data-report-limit]').forEach((btn) => {
    btn.classList.toggle('is-on', Number(btn.dataset.reportLimit) === options.bookLimit);
  });
  studio.overlay.querySelectorAll('[data-report-module]').forEach((input) => {
    input.checked = options.modules.includes(input.dataset.reportModule);
  });
  studio.overlay.querySelectorAll('[data-report-toggle]').forEach((input) => {
    input.checked = options[input.dataset.reportToggle] === true;
  });
  ['title', 'nickname', 'note'].forEach((key) => {
    const input = studio.overlay.querySelector(`[data-report-text="${key}"]`);
    if (input && document.activeElement !== input) input.value = options[key] || '';
  });
  const fromInput = studio.overlay.querySelector('[data-report-date="from"]');
  const untilInput = studio.overlay.querySelector('[data-report-date="until"]');
  if (fromInput && document.activeElement !== fromInput) fromInput.value = options.from || '';
  if (untilInput && document.activeElement !== untilInput) untilInput.value = options.until || '';
}

async function exportCurrent(button) {
  if (!studio.overlay) return;
  const layout = getReportLayout(studio.layoutId);
  if (button) button.disabled = true;
  try {
    const built = await renderReportCanvas(layout.id, studio.payload, {
      scale: EXPORT_SCALE,
      options: studio.options,
      model: studio.model,
    });
    const blob = await new Promise((resolve, reject) => {
      try {
        built.canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('PNG 生成失败'))), 'image/png');
      } catch (err) {
        reject(err);
      }
    });
    const { downloadBlob } = await import('./share-card.js');
    downloadBlob(blob, reportFileName(layout.id, studio.model));
    studio.exports.push({
      layout: layout.id,
      width: built.canvas.width,
      height: built.canvas.height,
      bytes: blob.size,
    });
    const note = studio.overlay.querySelector('[data-report-note]');
    if (note)
      note.textContent = `已导出 ${layout.label} · ${built.canvas.width}×${built.canvas.height} PNG · ${Math.round(blob.size / 1024)} KB`;
    publishState();
  } catch (err) {
    const note = studio.overlay.querySelector('[data-report-note]');
    if (note) note.textContent = `导出失败：${String(err?.message || err)}`;
    publishState({ exportError: String(err?.message || err) });
  } finally {
    if (button) button.disabled = false;
  }
}

/* ---------------- 定制面板 ---------------- */

function optionsPanelHtml(options) {
  const palettes = REPORT_PALETTES.map((id) => {
    const palette = REPORT_PALETTE_COLORS[id];
    return `<button type="button" class="wk-report-chip wk-report-palette${options.palette === id ? ' is-on' : ''}" data-report-palette="${id}"><i style="background:${palette.swatch}"></i>${palette.label}</button>`;
  }).join('');
  const periods = [7, 30, 90, 365]
    .map(
      (days) =>
        `<button type="button" class="wk-report-chip${!options.from && options.period === days ? ' is-on' : ''}" data-report-period="${days}">${days} 天</button>`
    )
    .join('');
  const limits = REPORT_BOOK_LIMITS.map(
    (limit) =>
      `<button type="button" class="wk-report-chip${options.bookLimit === limit ? ' is-on' : ''}" data-report-limit="${limit}">${limit} 本</button>`
  ).join('');
  const modules = REPORT_MODULES.map(
    (key) =>
      `<label><input type="checkbox" data-report-module="${key}" ${options.modules.includes(key) ? 'checked' : ''}>${MODULE_LABELS[key]}</label>`
  ).join('');
  const toggles = [
    ['hideBookTitles', '隐藏书名'],
    ['hideAuthorNames', '隐藏作者名'],
    ['signature', '品牌落款'],
    ['includeNotes', '摘录含批注'],
  ]
    .map(
      ([key, label]) =>
        `<label class="wk-report-toggle"><span>${label}</span><input type="checkbox" data-report-toggle="${key}" ${options[key] ? 'checked' : ''}></label>`
    )
    .join('');
  return `
    <div class="wk-report-options" data-report-options>
      <div class="wk-report-options__group">
        <span class="wk-report-options__label">01 / 日期区间</span>
        <div class="wk-report-chips">
          ${periods}
          <button type="button" class="wk-report-chip${options.from ? ' is-on' : ''}" data-report-period="custom">自定义</button>
        </div>
        <div class="wk-report-dates">
          <input type="date" data-report-date="from" value="${options.from || ''}" aria-label="报告开始日期">
          <span class="wk-report-options__label">—</span>
          <input type="date" data-report-date="until" value="${options.until || ''}" aria-label="报告结束日期">
        </div>
      </div>
      <div class="wk-report-options__group">
        <span class="wk-report-options__label">02 / 强调色</span>
        <div class="wk-report-chips">${palettes}</div>
      </div>
      <div class="wk-report-options__group">
        <span class="wk-report-options__label">03 / 文案</span>
        <div class="wk-report-field"><label>标题</label><input data-report-text="title" maxlength="36" placeholder="阅读报告" value="${escapeAttr(options.title)}"><em>36</em></div>
        <div class="wk-report-field"><label>昵称</label><input data-report-text="nickname" maxlength="24" placeholder="留空不显示" value="${escapeAttr(options.nickname)}"><em>24</em></div>
        <div class="wk-report-field"><label>寄语</label><input data-report-text="note" maxlength="80" placeholder="把时间留给书页。" value="${escapeAttr(options.note)}"><em>80</em></div>
      </div>
      <div class="wk-report-options__group">
        <span class="wk-report-options__label">04 / 内容模块（决定长图高度）</span>
        <div class="wk-report-modules">${modules}</div>
      </div>
      <div class="wk-report-options__group">
        <span class="wk-report-options__label">05 / 相伴书单数量</span>
        <div class="wk-report-chips">${limits}</div>
      </div>
      <div class="wk-report-options__group">
        <span class="wk-report-options__label">06 / 隐私与落款</span>
        <div class="wk-report-toggles">${toggles}</div>
      </div>
    </div>`;
}

function escapeAttr(value) {
  return String(value == null ? '' : value).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  );
}

/* ---------------- 打开工作室 ---------------- */

export function openReportStudio(payload = {}) {
  installStyles();
  closeReportStudio();
  const options = normalizeOptions(getReportOptions(), payload.range);
  saveReportOptions(options);
  studio.payload = payload;
  studio.options = options;
  studio.model = buildReportModel(payload, options);
  studio.layoutId = getReportLayout(options.template).id;
  studio.exports = [];
  studio.zoom = 1;
  studio.panX = 0;
  studio.panY = 0;
  studio.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const overlay = document.createElement('div');
  overlay.className = 'wk-report-overlay';
  overlay.id = 'wkReportOverlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '8 版式阅读报告');
  const thumbs = REPORT_LAYOUTS.map((layout) => {
    const preview = `${PREVIEW_DIR}/${layout.id}-117.webp`;
    return `<button type="button" class="wk-report-thumb${layout.id === studio.layoutId ? ' is-active' : ''}" data-layout="${layout.id}" aria-pressed="${layout.id === studio.layoutId}" title="${layout.label} · ${layout.description}">
      <img src="${preview}" alt="" loading="lazy" onerror="this.style.display='none'">
      <span>${layout.label}</span>
    </button>`;
  }).join('');
  const plan = planReport(options);
  overlay.innerHTML = `
    <div class="wk-report-shell">
      <header class="wk-report-head">
        <div>
          <p class="wk-report-code">READING / REPORT STUDIO · 8 LAYOUTS</p>
          <h2>阅读报告</h2>
        </div>
        <div class="wk-report-head-actions">
          <span class="wk-report-size" data-report-size></span>
          <button type="button" class="wk-report-btn is-primary" data-report-export>导出 PNG（2×）</button>
          <button type="button" class="wk-report-btn" data-report-close aria-label="关闭阅读报告">关闭</button>
        </div>
      </header>
      <div class="wk-report-layout">
        <aside class="wk-report-side">
          <div class="wk-report-thumbs" role="tablist" aria-label="报告版式">${thumbs}</div>
          ${optionsPanelHtml(options)}
          <div class="wk-report-zoom" aria-label="预览缩放">
            <button type="button" data-report-zoom-out aria-label="缩小">−</button>
            <span data-report-zoom-value>1.0×</span>
            <button type="button" data-report-zoom-in aria-label="放大">＋</button>
            <button type="button" class="wk-report-btn" data-report-zoom-reset style="height:26px;font-size:10px;">复位</button>
            <span class="wk-report-options__label" style="margin-left:auto;">动态高度 ${plan.height}pt</span>
          </div>
        </aside>
        <div class="wk-report-stage">
          <div class="wk-report-stage__inner"></div>
          <div class="wk-report-hint" data-report-hint>滚轮 / 双指缩放 · 拖拽平移查看细节</div>
        </div>
      </div>
      <footer class="wk-report-foot">
        <span class="wk-report-note" data-report-note>${
          studio.model.hasData
            ? `数据来源：阅读统计 · 相伴书单 · 阅读历史${studio.model.rangeLabel ? ` · ${studio.model.rangeLabel}` : ''}`
            : '暂无阅读记录：8 套版式显示空态'
        }</span>
        <span>${studio.model.hasData ? `区间 ${studio.model.minuteValue} 分钟 · ${studio.model.activeDays} 天 · ${studio.model.bookmarkCount} 条记号 · 书单 ${studio.options.bookLimit} 本` : 'EMPTY / NO RECORDS'}</span>
      </footer>
    </div>`;
  document.body.appendChild(overlay);
  studio.overlay = overlay;
  studio.open = true;

  // 点击 / 输入 / 拖拽
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) {
      closeReportStudio();
      return;
    }
    const thumb = event.target.closest?.('[data-layout]');
    if (thumb) {
      selectLayout(thumb.dataset.layout);
      return;
    }
    if (event.target.closest?.('[data-report-close]')) {
      closeReportStudio();
      return;
    }
    if (event.target.closest?.('[data-report-export]')) {
      exportCurrent(event.target.closest('[data-report-export]'));
      return;
    }
    const periodBtn = event.target.closest?.('[data-report-period]');
    if (periodBtn) {
      if (periodBtn.dataset.reportPeriod === 'custom') {
        const from =
          overlay.querySelector('[data-report-date="from"]')?.value ||
          new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
        const until =
          overlay.querySelector('[data-report-date="until"]')?.value || new Date().toISOString().slice(0, 10);
        updateOption({ from, until });
      } else {
        updateOption({ period: Number(periodBtn.dataset.reportPeriod), from: null, until: null });
      }
      return;
    }
    const paletteBtn = event.target.closest?.('[data-report-palette]');
    if (paletteBtn) {
      updateOption({ palette: paletteBtn.dataset.reportPalette });
      return;
    }
    const limitBtn = event.target.closest?.('[data-report-limit]');
    if (limitBtn) {
      updateOption({ bookLimit: Number(limitBtn.dataset.reportLimit) });
      return;
    }
    if (event.target.closest?.('[data-report-zoom-in]')) {
      setZoom(studio.zoom + 0.25);
      return;
    }
    if (event.target.closest?.('[data-report-zoom-out]')) {
      setZoom(studio.zoom - 0.25);
      return;
    }
    if (event.target.closest?.('[data-report-zoom-reset]')) {
      studio.panX = 0;
      studio.panY = 0;
      setZoom(1);
    }
  });

  overlay.addEventListener('change', (event) => {
    const moduleInput = event.target.closest?.('[data-report-module]');
    if (moduleInput) {
      const key = moduleInput.dataset.reportModule;
      const next = new Set(studio.options.modules);
      if (moduleInput.checked) next.add(key);
      else next.delete(key);
      updateOption({ modules: REPORT_MODULES.filter((item) => next.has(item)) });
      return;
    }
    const toggle = event.target.closest?.('[data-report-toggle]');
    if (toggle) {
      updateOption({ [toggle.dataset.reportToggle]: toggle.checked }, { repaint: true, rebuildModel: true });
      return;
    }
    const dateInput = event.target.closest?.('[data-report-date]');
    if (dateInput) {
      const from = overlay.querySelector('[data-report-date="from"]')?.value;
      const until = overlay.querySelector('[data-report-date="until"]')?.value;
      if (from && until && from <= until) updateOption({ from, until });
    }
  });

  let textTimer = 0;
  let pendingText = {};
  overlay.addEventListener('input', (event) => {
    const input = event.target.closest?.('[data-report-text]');
    if (!input) return;
    pendingText[input.dataset.reportText] = input.value;
    clearTimeout(textTimer);
    textTimer = setTimeout(() => {
      const patch = { ...pendingText };
      pendingText = {};
      updateOption(patch, { repaint: true, rebuildModel: true });
    }, 260);
  });

  // 滚轮缩放 + 拖拽平移
  const stage = overlay.querySelector('.wk-report-stage');
  stage?.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const step = event.deltaY > 0 ? -0.15 : 0.15;
      studio.zoom = Math.max(0.5, Math.min(3, Math.round((studio.zoom + step) * 100) / 100));
      applyTransform();
      showHint(`缩放 ${studio.zoom.toFixed(1)}×`);
    },
    { passive: false }
  );
  let drag = null;
  const activePointers = new Map();
  let pinch = null;
  const pinchMetrics = () => {
    const points = [...activePointers.values()];
    if (points.length < 2) return null;
    const [a, b] = points;
    return {
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2,
    };
  };
  stage?.addEventListener('pointerdown', (event) => {
    if (event.target.closest('button,input,select,textarea')) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {}
    if (activePointers.size >= 2) {
      // FIX-P2-08：双指 pinch 缩放（0.5×–3.0×），以双指中点为锚点同步平移。
      drag = null;
      const metrics = pinchMetrics();
      if (!metrics) return;
      pinch = {
        startDistance: metrics.distance,
        startZoom: studio.zoom,
        startMidX: metrics.midX,
        startMidY: metrics.midY,
        startPanX: studio.panX,
        startPanY: studio.panY,
      };
      stage.classList.add('is-pinching');
      showHint('双指缩放 · 松开完成');
      return;
    }
    drag = { x: event.clientX, y: event.clientY, panX: studio.panX, panY: studio.panY };
    stage.classList.add('is-dragging');
  });
  stage?.addEventListener('pointermove', (event) => {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pinch && activePointers.size >= 2) {
      const metrics = pinchMetrics();
      if (!metrics) return;
      const nextZoom = Math.max(
        0.5,
        Math.min(3, Math.round(pinch.startZoom * (metrics.distance / pinch.startDistance) * 100) / 100)
      );
      studio.zoom = nextZoom;
      // 双指中点移动 → 平移，缩放锚点保持在两指之间。
      studio.panX = pinch.startPanX + (metrics.midX - pinch.startMidX);
      studio.panY = pinch.startPanY + (metrics.midY - pinch.startMidY);
      stage.dataset.pinchZoom = nextZoom.toFixed(2);
      applyTransform();
      return;
    }
    if (!drag) return;
    studio.panX = drag.panX + (event.clientX - drag.x);
    studio.panY = drag.panY + (event.clientY - drag.y);
    applyTransform();
  });
  const endPointer = (event) => {
    const wasPinching = !!pinch;
    activePointers.delete(event?.pointerId);
    if (activePointers.size >= 2) return;
    pinch = null;
    drag = null;
    stage?.classList.remove('is-pinching', 'is-dragging');
    if (activePointers.size === 1) {
      const point = [...activePointers.values()][0];
      drag = { x: point.x, y: point.y, panX: studio.panX, panY: studio.panY };
    }
    if (wasPinching) {
      publishState({ pinchZoom: studio.zoom });
      showHint(`双指缩放 ${studio.zoom.toFixed(1)}× · 拖拽平移 · 0.5×–3.0×`);
    } else if (event?.type === 'pointerup') {
      showHint('拖拽平移 · 滚轮缩放 · 0.5×–3.0×');
    }
  };
  stage?.addEventListener('pointerup', endPointer);
  stage?.addEventListener('pointercancel', endPointer);
  stage?.addEventListener('lostpointercapture', endPointer);

  overlay.querySelectorAll('.wk-report-thumb img').forEach((img) => {
    img.addEventListener('error', () => {
      img.style.display = 'none';
      const btn = img.closest('.wk-report-thumb');
      if (btn) btn.style.background = 'rgba(255,255,255,.05)';
    });
  });
  document.addEventListener('keydown', onStudioKeydown, true);
  try {
    overlay.querySelector('[data-report-close]')?.focus({ preventScroll: true });
  } catch {}
  syncOptionsUi();
  publishState();
  paintCurrent();
  return { model: studio.model, layouts: REPORT_LAYOUTS.map((layout) => layout.id), plan };
}

export const REPORT_STUDIO = Object.freeze({
  width: W,
  height: 720,
  previewDir: PREVIEW_DIR,
  artDir: ART_DIR,
  maxText: MAX_TEXT,
  modules: REPORT_MODULES,
  palettes: REPORT_PALETTES,
  bookLimits: REPORT_BOOK_LIMITS,
});
