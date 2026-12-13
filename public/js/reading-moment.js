/**
 * P5 · 阅读纪念（reading-moment.js）
 *
 * 对齐作者源码 reading_moments.dart / reading_moment_reveal.dart /
 * reading_moments_settings_page.dart / reading_keepsake_theme.dart：
 *  - 可信账本：每日有效阅读 >= 300s 才计为「有效阅读日」，不使用任何估算或补造的历史；
 *  - 4 类终身里程碑：firstDay / streak(3/7/14/30/100/365) / duration(1/10/50/100/500h) /
 *    completion（读至书尾快照，保留当时日期、书名、作者与封面）；
 *  - 960ms 礼花揭幕 + 8 套纪念主题 + 高清纪念图导出；
 *  - 「我的阅读纪念」账本抽屉与设置：总开关 / 里程碑 / 书页终点 / 轻盈礼花 / 主题 / 实时预览。
 *
 * 本模块只读 store 的真实记录，不写任何统计；弹窗展示状态与内容分离保存。
 */

import {
  MOMENT_HOUR_MILESTONES,
  MOMENT_QUALIFYING_SECONDS,
  MOMENT_STREAK_MILESTONES,
  getBookmarks,
  getCachedLibrary,
  getReadingMoments,
  getStats,
  saveMomentPrefs,
  saveReadingMoments,
} from './store.js';
import { runReadingMomentReveal } from './motion.js';

export const MOMENT_QUALIFYING_MS = MOMENT_QUALIFYING_SECONDS * 1000;
export const MOMENT_REVEAL_MS = 960;

/** 8 套纪念主题（取色对齐 reading_export_theme.dart）。 */
export const MOMENT_THEMES = Object.freeze([
  {
    id: 'archive',
    label: '阅读档案',
    art: 'char_cover.webp',
    bg: '#f4f3ef',
    fg: '#24312e',
    muted: '#697670',
    accent: '#2a8178',
  },
  {
    id: 'shelf',
    label: '雾港书页',
    art: 'scene_mist_harbor.webp',
    bg: '#141e26',
    fg: '#e5ece9',
    muted: '#a5b5ba',
    accent: '#8db9b0',
  },
  {
    id: 'editorial',
    label: '四季手帐',
    art: 'char_season_spring.webp',
    bg: '#f2efe8',
    fg: '#373831',
    muted: '#817c6d',
    accent: '#7b8d62',
  },
  {
    id: 'constellation',
    label: '夜读之城',
    art: 'char_night_desk.webp',
    bg: '#0e1116',
    fg: '#ece5d4',
    muted: '#969c9f',
    accent: '#d9b66f',
  },
  {
    id: 'signal',
    label: '纸上回声',
    art: 'char_papercut.webp',
    bg: '#272727',
    fg: '#f2efe7',
    muted: '#b4b3aa',
    accent: '#dad5c7',
  },
  {
    id: 'score',
    label: '三幕放映',
    art: 'char_pv_open.webp',
    bg: '#0b0c0e',
    fg: '#eee4ce',
    muted: '#8d939a',
    accent: '#b99a6b',
  },
  {
    id: 'ink',
    label: '远山晨光',
    art: 'scene_mountain_dawn.webp',
    bg: '#f5f0e6',
    fg: '#303b34',
    muted: '#6e796e',
    accent: '#9d704d',
  },
  {
    id: 'festival',
    label: '晴空来信',
    art: 'char_pv_train.webp',
    bg: '#eff1e9',
    fg: '#273e47',
    muted: '#697776',
    accent: '#b96f44',
  },
]);

export function getMomentTheme(id) {
  return MOMENT_THEMES.find((theme) => theme.id === id) || MOMENT_THEMES[0];
}

/* ---------------- 样式：阅读器页没有 stats.css 时自行注入 ---------------- */

const MOMENT_BASE_STYLE_ID = 'wk-moment-style-base';
const MOMENT_EXTRA_STYLE_ID = 'wk-moment-style-extra';

/**
 * 纪念弹窗的基样式在 main 壳的 stats.css；阅读器（read.html）只引 tokens/reader.css。
 * 这里在缺少 stats.css 的页面补一份等价基样式，保证「书尾即时揭幕」也能正确渲染。
 */
export function ensureMomentStyles() {
  if (typeof document === 'undefined') return;
  const hasStatsCss = !!document.querySelector('link[href*="stats.css"]');
  if (!hasStatsCss && !document.getElementById(MOMENT_BASE_STYLE_ID)) {
    const style = document.createElement('style');
    style.id = MOMENT_BASE_STYLE_ID;
    style.textContent = `
.wk-moment-dialog{position:fixed;inset:0;z-index:17500;display:flex;align-items:center;justify-content:center;padding:14px;background:rgba(8,10,9,.62);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
.wk-moment-shell{position:relative;width:min(420px,100%);max-height:94vh;overflow:hidden;border-radius:18px;background:#f4f3ef;color:#24312e;box-shadow:0 30px 90px rgba(0,0,0,.5)}
.wk-moment-art{position:relative;height:148px;overflow:hidden}
.wk-moment-art img{width:100%;height:100%;object-fit:cover;display:block}
.wk-moment-art::after{content:'';position:absolute;inset:0;background:linear-gradient(to bottom,transparent 30%,#f4f3ef 100%)}
.wk-moment-body{position:relative;padding:4px 26px 22px}
.wk-moment-code{margin:0;font:500 8.5px/1.4 var(--wk-mono,monospace);letter-spacing:1.6px;color:#2a8178}
.wk-moment-title{margin:8px 0 6px;font:700 26px/1.25 var(--wk-display,serif);letter-spacing:-.4px}
.wk-moment-sub{margin:0;font-size:12.5px;line-height:1.7;color:#697670}
.wk-moment-stats{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.wk-moment-stat{padding:6px 10px;border-radius:4px;background:rgba(36,49,46,.06);font-size:10.5px;color:#24312e}
.wk-moment-stat b{font-family:var(--wk-mono,monospace);font-weight:700}
.wk-moment-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}
.wk-moment-actions button{height:36px;padding:0 15px;border-radius:18px;border:1px solid rgba(36,49,46,.22);background:transparent;color:inherit;font:600 12px/1 var(--wk-app-font,sans-serif);cursor:pointer}
.wk-moment-actions button[data-moment="close"]{background:#24312e;border-color:#24312e;color:#f4f3ef}
.wk-moment-themes{display:flex;gap:6px;margin-top:12px;overflow-x:auto;padding-bottom:2px}
.wk-moment-themes button{flex:0 0 auto;width:22px;height:22px;border-radius:50%;border:2px solid transparent;padding:0;cursor:pointer;box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}
.wk-moment-themes button.is-on{border-color:#24312e}
.wk-moment-reveal{position:relative}
.wk-moment-reveal__clip{position:relative;z-index:1;clip-path:inset(0 100% 0 0);animation:wk-moment-clip 960ms cubic-bezier(.22,.72,.18,1) forwards}
.wk-moment-reveal__edge{position:absolute;top:0;bottom:0;width:3px;z-index:2;background:linear-gradient(to bottom,transparent,rgba(255,245,223,.95),transparent);box-shadow:0 0 18px 6px rgba(255,245,223,.55);animation:wk-moment-edge 960ms cubic-bezier(.22,.72,.18,1) forwards}
.wk-moment-fireworks{position:absolute;inset:0;z-index:3;pointer-events:none}
.wk-moment-fireworks i{position:absolute;top:30%;width:7px;height:3px;border-radius:1px;opacity:0;animation:wk-moment-paper 960ms cubic-bezier(.16,.72,.24,1) forwards}
@keyframes wk-moment-clip{0%{clip-path:inset(0 100% 0 0)}100%{clip-path:inset(0 0 0 0)}}
@keyframes wk-moment-edge{0%{left:0;opacity:0}12%{opacity:1}88%{opacity:.9}100%{left:100%;opacity:0}}
@keyframes wk-moment-paper{0%{opacity:0;transform:translate3d(0,0,0) rotate(0)}12%{opacity:1}100%{opacity:var(--wk-o,0);transform:translate(var(--dx,40px),var(--dy,70px)) rotate(var(--rot,220deg))}}
@media (prefers-reduced-motion:reduce){.wk-moment-reveal__clip{animation:none;clip-path:none}.wk-moment-reveal__edge,.wk-moment-fireworks i{display:none}}
`;
    document.head.appendChild(style);
  }
  if (!document.getElementById(MOMENT_EXTRA_STYLE_ID)) {
    const extra = document.createElement('style');
    extra.id = MOMENT_EXTRA_STYLE_ID;
    extra.textContent = `
.wk-moment-reveal-canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:6}
/* Canvas2D 成为唯一揭幕：关闭 CSS clip 双动画 */
.wk-moment-reveal.is-canvas-reveal .wk-moment-reveal__clip{animation:none;clip-path:none}
.wk-moment-reveal.is-canvas-reveal .wk-moment-reveal__edge{display:none}
.wk-moment-cover{display:block;width:74px;height:104px;object-fit:cover;border-radius:4px;box-shadow:0 8px 22px rgba(0,0,0,.28);float:right;margin:0 0 8px 12px}
.wk-moment-completions{display:flex;flex-direction:column;gap:0;margin-top:8px}
.wk-moment-completion{display:grid;grid-template-columns:44px 1fr auto;gap:10px;align-items:center;padding:9px 0;border-bottom:.7px solid var(--wk-outline-variant,#d8dbd5)}
.wk-moment-completion:last-child{border-bottom:0}
.wk-moment-completion__cover{width:44px;height:62px;border-radius:3px;object-fit:cover;background:color-mix(in srgb,var(--wk-on-surface,#181818) 8%,transparent)}
.wk-moment-completion__copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.wk-moment-completion__copy strong{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wk-moment-completion__copy span{font-size:10.5px;color:var(--wk-on-surface-variant,#646b62)}
.wk-moment-completion__date{font:500 10.5px/1 var(--wk-mono,monospace);color:var(--wk-on-surface-variant,#646b62)}
`;
    document.head.appendChild(extra);
  }
}

/** 真实封面路径（服务端公共书）；本机私有书没有稳定的 /api/books 封面，返回空。 */
function momentCoverPath(book) {
  const id = String(book?.id || '');
  if (!id) return '';
  if (book?.coverPath) return String(book.coverPath);
  if (/^(local|series)[:-]/i.test(id)) return '';
  if (book?.hasCover === false) return '';
  const rev = Number(book?.updatedAt) || 0;
  return `/api/books/${encodeURIComponent(id)}/cover${rev ? `?v=${rev}` : ''}`;
}

/** 设置页传入 books: [] 时退回 pages.js 缓存的真实书库（含 progress）。 */
function resolveMomentBooks(books) {
  if (Array.isArray(books) && books.length) return books;
  try {
    const cached = getCachedLibrary();
    if (Array.isArray(cached) && cached.length) return cached;
  } catch {
    /* 忽略：没有缓存时按空书库处理 */
  }
  return [];
}

const esc = (value) =>
  String(value == null ? '' : value).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  );

const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const dayMs = (key) => {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y || 1970, (m || 1) - 1, d || 1).getTime();
};
const dateText = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
};
const durationText = (seconds) => {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (!sec) return '0 分钟';
  if (sec < 60) return '不足 1 分钟';
  const minutes = Math.floor(sec / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours} 小时${rest ? ` ${rest} 分` : ''}`;
};

/* ---------------- 账本 ---------------- */

/**
 * 从真实统计推导终身账本。没有 daily 明细的旧快照只按 totalSeconds 记录累计时长，
 * 不为任何缺失日期补 0 或补历史（有效阅读日需要当天真实 >= 300s）。
 */
export function buildMomentLedger({ stats = null, books = [], now = new Date() } = {}) {
  const s = stats || getStats();
  const daily = s.daily && typeof s.daily === 'object' ? s.daily : null;
  const secondsOf = (key) => {
    if (daily && daily[key] && typeof daily[key] === 'object')
      return Math.max(0, Math.round(Number(daily[key].seconds) || 0));
    return Math.max(0, Math.round(Number(s.dailySeconds?.[key]) || 0));
  };
  const keys = new Set();
  Object.keys(daily || {}).forEach((key) => keys.add(key));
  Object.keys(s.dailySeconds || {}).forEach((key) => keys.add(key));
  const days = [...keys].sort().map((key) => ({
    key,
    ms: dayMs(key),
    seconds: secondsOf(key),
    valid: secondsOf(key) >= MOMENT_QUALIFYING_SECONDS,
  }));

  let totalSeconds = days.reduce((sum, day) => sum + day.seconds, 0);
  const hasDaily = days.some((day) => day.seconds > 0);
  if (!hasDaily) totalSeconds = Math.max(0, Math.round(Number(s.totalSeconds) || 0));
  // 有 daily 明细时以明细为准；旧快照只有 totalSeconds 时，累计时长仍然可信。
  if (hasDaily && Number(s.totalSeconds) > totalSeconds) totalSeconds = Math.round(Number(s.totalSeconds));

  // 连续有效阅读：连续日历日且每天 >= 300s。
  let longestStreak = 0;
  let run = 0;
  let prevValidMs = null;
  days.forEach((day) => {
    if (!day.valid) {
      run = 0;
      prevValidMs = null;
      return;
    }
    if (prevValidMs != null && day.ms - prevValidMs === 86400000) run += 1;
    else run = 1;
    prevValidMs = day.ms;
    day.streak = run;
    if (run > longestStreak) longestStreak = run;
  });

  // 当前连续：今天或昨天仍在有效阅读，则从最近有效日往前数。
  const todayMs = dayMs(dayKey(now.getTime()));
  const validByMs = new Map(days.filter((day) => day.valid).map((day) => [day.ms, day]));
  let cursor = validByMs.has(todayMs) ? todayMs : todayMs - 86400000;
  let currentStreak = 0;
  while (validByMs.has(cursor)) {
    currentStreak += 1;
    cursor -= 86400000;
  }

  // 累计时长跨过小时里程碑的日期（真实累计，逐日推进）。
  const hourCrossings = [];
  let cumulative = 0;
  let hourIndex = 0;
  days.forEach((day) => {
    cumulative += day.seconds;
    while (hourIndex < MOMENT_HOUR_MILESTONES.length && cumulative >= MOMENT_HOUR_MILESTONES[hourIndex] * 3600) {
      hourCrossings.push({ hours: MOMENT_HOUR_MILESTONES[hourIndex], at: day.ms + 12 * 3600000 });
      hourIndex += 1;
    }
  });

  // 书页终点：只认真实进度 >= 99.5% 的书；快照优先取 bookMeta 的完成时间。
  const meta = s.bookMeta && typeof s.bookMeta === 'object' ? s.bookMeta : {};
  const completions = [];
  resolveMomentBooks(books).forEach((book) => {
    const percent = Number(book?.progress?.percent) || 0;
    const info = meta[String(book.id)] || {};
    if (percent < 0.995 && !info.completedAt) return;
    const bookDays = days.filter((day) => daily?.[day.key]?.books && Number(daily[day.key].books[book.id]) > 0);
    completions.push({
      bookId: String(book.id),
      title: String(book.title || '未命名'),
      author: String(book.author || '佚名'),
      coverPath: momentCoverPath(book),
      finished: true,
      completedAt: Number(info.completedAt) || Number(info.lastReadAt) || now.getTime(),
      verifiedSeconds: bookDays.reduce((sum, day) => sum + Number(daily[day.key].books[book.id] || 0), 0),
      readingDays: bookDays.length,
      firstReadAt: Number(info.firstOpenedAt) || (bookDays[0] ? bookDays[0].ms : null),
      lastReadAt: Number(info.lastReadAt) || (bookDays.length ? bookDays[bookDays.length - 1].ms : null),
    });
  });
  completions.sort((a, b) => b.completedAt - a.completedAt);

  const firstDay = days.find((day) => day.valid) || days.find((day) => day.seconds > 0) || null;
  return {
    days,
    firstDay,
    firstDayMs: firstDay ? firstDay.ms : null,
    validDays: days.filter((day) => day.valid).length,
    trackedDays: days.filter((day) => day.seconds > 0).length,
    totalSeconds,
    totalHours: Math.round((totalSeconds / 3600) * 10) / 10,
    currentStreak,
    longestStreak,
    hourCrossings,
    completions,
    qualifyingSeconds: MOMENT_QUALIFYING_SECONDS,
  };
}

/* ---------------- 里程碑事件 ---------------- */

function earnIfMissing(moments, id, kind, earnedAt, value, extra = {}) {
  if (moments[id]) return false;
  moments[id] = { id, kind, value, earnedAt, ...extra };
  return true;
}

/**
 * 根据真实账本补齐里程碑事件。earnedAt 取真实跨过阈值的那一天，不伪造日期。
 * 首次运行把历史成果标记为已展示（不补放旧弹窗），之后新增的才进入待提醒队列。
 */
export function evaluateMoments({ books = [], now = new Date(), presentHistory = true } = {}) {
  const state = getReadingMoments();
  const ledger = buildMomentLedger({ books, now });
  const moments = { ...state.moments };
  const presented = new Set(state.presented);
  const firstRun = !state.startedAt;
  let added = 0;

  if (ledger.firstDay) {
    if (earnIfMissing(moments, 'first_day', 'firstDay', ledger.firstDay.ms + 12 * 3600000, 1)) added += 1;
    // streak：记录每个有效连续段达到过的最高值。
    let run = 0;
    ledger.days.forEach((day) => {
      run = day.valid ? run + 1 : 0;
      if (!day.valid) return;
      MOMENT_STREAK_MILESTONES.forEach((threshold) => {
        if (
          run >= threshold &&
          earnIfMissing(moments, `streak:${threshold}`, 'streak', day.ms + 12 * 3600000, threshold)
        ) {
          added += 1;
        }
      });
    });
  }
  ledger.hourCrossings.forEach(({ hours, at }) => {
    if (earnIfMissing(moments, `duration:${hours}`, 'duration', at, hours)) added += 1;
  });
  ledger.completions.forEach((completion) => {
    const id = `completion:${completion.bookId}`;
    const current = moments[id];
    if (current?.completion?.finished) return;
    const next = {
      id,
      kind: 'completion',
      value: 0,
      earnedAt: completion.completedAt,
      completion: {
        ...completion,
        firstReachedEndAt: current?.completion?.firstReachedEndAt || completion.completedAt,
      },
    };
    if (current) moments[id] = next;
    else {
      moments[id] = next;
      added += 1;
    }
  });
  if (firstRun && presentHistory) {
    Object.keys(moments).forEach((id) => presented.add(id));
  }
  const nextState = saveReadingMoments({
    startedAt: state.startedAt || now.getTime(),
    moments,
    presented: [...presented],
    prefs: state.prefs,
  });
  return { state: nextState, ledger, added, firstRun };
}

export function momentsAllows(kind, prefs) {
  if (!prefs?.enabled) return false;
  return kind === 'completion' ? prefs.completions !== false : prefs.milestones !== false;
}

export function pendingMoments(state = getReadingMoments()) {
  const presented = new Set(state.presented);
  return Object.values(state.moments)
    .filter((moment) => !presented.has(moment.id))
    .sort((a, b) => {
      if (a.kind === 'completion' && b.kind !== 'completion') return -1;
      if (b.kind === 'completion' && a.kind !== 'completion') return 1;
      return Number(b.earnedAt) - Number(a.earnedAt);
    });
}

/** 取一条待展示纪念（一次只放一个），并立即持久化已展示状态，刷新后不重放。 */
export function takePendingMoment({ books = [] } = {}) {
  const { state } = evaluateMoments({ books });
  const pending = pendingMoments(state).filter((moment) => momentsAllows(moment.kind, state.prefs));
  if (!pending.length) return null;
  const chosen = pending[0];
  const ids = new Set(state.presented);
  pending.forEach((moment) => ids.add(moment.id));
  const next = saveReadingMoments({ ...state, presented: [...ids] });
  return { moment: { ...next.moments[chosen.id] }, state: next };
}

export function momentTitle(moment) {
  if (!moment) return '';
  if (moment.kind === 'firstDay') return '故事，从今天开始';
  if (moment.kind === 'streak') return `与文字相伴的 ${moment.value} 天`;
  if (moment.kind === 'duration') return `把 ${moment.value} 小时，留给阅读`;
  if (moment.kind === 'completion') return moment.completion?.finished ? '又读完了一个世界' : '读到故事的此刻';
  return '阅读纪念';
}

export function momentSubtitle(moment) {
  if (!moment) return '';
  if (moment.kind === 'firstDay') return '第一次，认真读满五分钟。';
  if (moment.kind === 'streak') return `连续 ${moment.value} 天，每天至少五分钟。`;
  if (moment.kind === 'duration') return '一页一页，积攒成自己的时光。';
  if (moment.kind === 'completion') {
    const title = String(moment.completion?.title || '').trim();
    const base = moment.completion?.finished ? '合上书页，故事仍在心里。' : '下一段故事，值得等待。';
    return title ? `《${title}》 · ${base}` : base;
  }
  return '';
}

/* ---------------- 纪念图（Canvas，2×） ---------------- */

const FONT = {
  serif: "'ReadingSerifDisplay','Songti SC','STSong','SimSun','Noto Serif SC',serif",
  sans: "'ReadingDisplay','PingFang SC','Microsoft YaHei',sans-serif",
  mono: "'SF Mono','JetBrains Mono','Cascadia Mono',Consolas,monospace",
};
const artCache = new Map();

function loadArt(file) {
  if (!file) return Promise.resolve(null);
  const src = `/assets/report/${file}`;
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

function drawCover(ctx, img, x, y, w, h) {
  if (!img || !img.width || !img.height) return false;
  const scale = Math.max(w / img.width, h / img.height);
  const sw = w / scale;
  const sh = h / scale;
  const sx = (img.width - sw) / 2;
  const sy = (img.height - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
  return true;
}

function wrap(ctx, value, maxWidth, maxLines = 4) {
  const lines = [];
  let line = '';
  for (const ch of String(value || '')) {
    const test = line + ch;
    if (line && ctx.measureText(test).width > maxWidth) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) break;
    } else line = test;
  }
  if (lines.length < maxLines && line) lines.push(line);
  return lines;
}

export async function buildKeepsakeCanvas(moment, { themeId = 'archive', scale = 2 } = {}) {
  const theme = getMomentTheme(themeId);
  const W = 720;
  const H = 960;
  const canvas = document.createElement('canvas');
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.textBaseline = 'alphabetic';
  const art = await loadArt(theme.art);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, W, H);
  if (art) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, 430);
    ctx.clip();
    ctx.globalAlpha = theme.id === 'shelf' ? 0.92 : 0.96;
    drawCover(ctx, art, 0, 0, W, 430);
    ctx.restore();
    const grad = ctx.createLinearGradient(0, 190, 0, 430);
    grad.addColorStop(0, `${theme.bg}00`);
    grad.addColorStop(1, theme.bg);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 190, W, 240);
  }
  ctx.fillStyle = theme.accent;
  ctx.font = `600 12px ${FONT.mono}`;
  ctx.fillText('READING MOMENT / KEEPSAKE', 52, 60);
  ctx.fillText('轻小说文库', W - 52 - ctx.measureText('轻小说文库').width, 60);

  ctx.fillStyle = theme.fg;
  ctx.font = `700 46px ${FONT.serif}`;
  const lines = wrap(ctx, momentTitle(moment), W - 120, 2);
  lines.forEach((line, index) => ctx.fillText(line, 52, 520 + index * 58));
  const afterTitle = 520 + lines.length * 58;

  ctx.fillStyle = theme.muted;
  ctx.font = `400 17px ${FONT.sans}`;
  ctx.fillText(momentSubtitle(moment), 52, afterTitle + 14);

  ctx.strokeStyle = `${theme.accent}66`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(52, afterTitle + 42);
  ctx.lineTo(W - 52, afterTitle + 42);
  ctx.stroke();

  const facts = [];
  facts.push(['纪念日期', dateText(moment.earnedAt)]);
  if (moment.kind === 'completion' && moment.completion) {
    facts.push(['书名', moment.completion.title]);
    facts.push(['作者', moment.completion.author]);
    facts.push(['阅读时长', durationText(moment.completion.verifiedSeconds)]);
  } else {
    facts.push([
      '里程碑',
      moment.kind === 'duration'
        ? `${moment.value} 小时`
        : moment.kind === 'streak'
          ? `${moment.value} 天`
          : '初次阅读',
    ]);
  }
  facts.forEach(([label, value], index) => {
    const y = afterTitle + 86 + index * 46;
    ctx.fillStyle = theme.muted;
    ctx.font = `500 11px ${FONT.mono}`;
    ctx.fillText(label, 52, y);
    ctx.fillStyle = theme.fg;
    ctx.font = `600 20px ${FONT.sans}`;
    ctx.fillText(String(value).slice(0, 30), 52, y + 24);
  });

  ctx.fillStyle = theme.accent;
  ctx.font = `700 44px ${FONT.sans}`;
  const big =
    moment.kind === 'completion'
      ? '✓'
      : moment.kind === 'streak'
        ? `${moment.value}`
        : moment.kind === 'duration'
          ? `${moment.value}h`
          : '01';
  ctx.fillText(String(big), W - 52 - ctx.measureText(String(big)).width, 560);

  ctx.fillStyle = theme.muted;
  ctx.font = `500 11px ${FONT.mono}`;
  ctx.fillText('WENKU8 · READING ARCHIVE', 52, H - 52);
  ctx.fillText(dateText(Date.now()), W - 52 - ctx.measureText(dateText(Date.now())).width, H - 52);
  return canvas;
}

export function downloadCanvas(canvas, filename) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('纪念图生成失败'));
          return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename || '阅读纪念.png';
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 15000);
        resolve(blob);
      }, 'image/png');
    } catch (err) {
      reject(err);
    }
  });
}

/* ---------------- 礼花揭幕弹窗 ---------------- */

function fireworksHtml(count = 14) {
  let html = '';
  for (let i = 0; i < count; i += 1) {
    const side = i % 2 === 0 ? 1 : -1;
    const dx = side * (26 + (i % 5) * 16);
    const dy = 44 + (i % 4) * 26;
    const rot = (i % 2 ? 1 : -1) * (140 + i * 17);
    const color = ['#e2b96f', '#fff5df', '#2a8178', '#d9b66f'][i % 4];
    html += `<i style="left:${i % 2 === 0 ? '2px' : 'calc(100% - 9px)'};--dx:${dx}px;--dy:${dy}px;--rot:${rot}deg;background:${color};animation-delay:${(i % 5) * 14}ms"></i>`;
  }
  return html;
}

export function renderMomentDialogHtml(moment, { themeId = 'archive', confetti = true, preview = false } = {}) {
  const theme = getMomentTheme(themeId);
  const completion = moment.completion;
  const facts =
    moment.kind === 'completion'
      ? [
          ['纪念日期', dateText(moment.earnedAt)],
          ['读完于', dateText(completion?.completedAt || moment.earnedAt)],
          ['阅读时长', durationText(completion?.verifiedSeconds)],
          ['阅读天数', `${Number(completion?.readingDays) || 0} 天`],
        ]
      : moment.kind === 'streak'
        ? [
            ['纪念日期', dateText(moment.earnedAt)],
            ['连续阅读', `${moment.value} 天`],
            ['有效门槛', '每天满 5 分钟'],
          ]
        : moment.kind === 'duration'
          ? [
              ['纪念日期', dateText(moment.earnedAt)],
              ['累计时光', `${moment.value} 小时`],
              ['有效门槛', '真实阅读时长'],
            ]
          : [
              ['纪念日期', dateText(moment.earnedAt)],
              ['里程碑', '第一个有效阅读日'],
              ['有效门槛', '当天满 5 分钟'],
            ];
  return `
    <div class="wk-moment-shell wenku-glass wenku-glass--overlay" data-moment-shell>
      <div class="wk-moment-art"><img src="/assets/report/${theme.art}" alt="" onerror="this.style.display='none'"></div>
      <div class="wk-moment-reveal" data-moment-reveal data-reveal-ms="${MOMENT_REVEAL_MS}">
        <div class="wk-moment-reveal__clip">
          <div class="wk-moment-body">
            ${completion?.coverPath ? `<img class="wk-moment-cover" src="${esc(completion.coverPath)}" alt="" loading="eager">` : ''}
            <p class="wk-moment-code">READING MOMENT / ${esc(theme.label)}${preview ? ' / PREVIEW' : ''}</p>
            <h2 class="wk-moment-title">${esc(momentTitle(moment))}</h2>
            <p class="wk-moment-sub">${esc(momentSubtitle(moment))}</p>
            <div class="wk-moment-stats">
              ${facts
                .map(([label, value]) => `<span class="wk-moment-stat">${esc(label)} <b>${esc(value)}</b></span>`)
                .join('')}
            </div>
            ${completion ? `<p class="wk-moment-sub" style="margin-top:12px;">《${esc(completion.title)}》 · ${esc(completion.author)} · ${esc(dateText(completion.completedAt))}</p>` : ''}
            <div class="wk-moment-themes" role="group" aria-label="纪念主题">
              ${MOMENT_THEMES.map(
                (themeItem) =>
                  `<button type="button" data-moment-theme="${themeItem.id}" class="${themeItem.id === theme.id ? 'is-on' : ''}" style="background:${themeItem.accent}" aria-label="${esc(themeItem.label)}" title="${esc(themeItem.label)}"></button>`
              ).join('')}
            </div>
            <div class="wk-moment-actions">
              <button type="button" data-moment="save">保存纪念图</button>
              <button type="button" data-moment="close">收下这一刻</button>
            </div>
          </div>
        </div>
        <div class="wk-moment-reveal__edge"></div>
        ${confetti ? `<div class="wk-moment-fireworks" data-moment-fireworks>${fireworksHtml()}</div>` : ''}
      </div>
    </div>`;
}

let currentDialog = null;

export function closeMomentDialog() {
  if (!currentDialog) return;
  const { overlay } = currentDialog;
  currentDialog = null;
  overlay.remove();
  document.removeEventListener('keydown', onDialogKeydown, true);
}

function onDialogKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMomentDialog();
  }
}

/**
 * 把 motion.js 的 Canvas2D 揭幕真正挂到弹窗上：等封面解码后启动 960ms 动画，
 * 礼花片数由 motion.js 输出（左右各 12 = 24 片），reduceMotion 时由 motion.js 直接跳过。
 */
function mountMomentReveal(overlay, { themeId, confetti }) {
  const revealEl = overlay.querySelector('[data-moment-reveal]');
  if (!revealEl) return null;
  const theme = getMomentTheme(themeId);
  const art = overlay.querySelector('.wk-moment-art img');
  const waitArt = () =>
    new Promise((resolve) => {
      if (!art || art.complete) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      art.addEventListener('load', done, { once: true });
      art.addEventListener('error', done, { once: true });
      setTimeout(done, 900);
    });
  waitArt().then(() =>
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!overlay.isConnected) return;
        revealEl.classList.add('is-canvas-reveal');
        const controller = runReadingMomentReveal(revealEl, {
          width: revealEl.clientWidth,
          height: revealEl.clientHeight,
          confetti,
          accent: theme.accent,
          maskColor: theme.bg,
        });
        if (window.__wkMomentDialog) {
          window.__wkMomentDialog.canvas2d = !!controller;
          window.__wkMomentDialog.revealPieces = Number(window.__wkMomentReveal?.pieces) || 0;
          window.__wkMomentDialog.reveal = controller?.debug || window.__wkMomentReveal || null;
        }
      })
    )
  );
  return revealEl;
}

/**
 * 打开纪念弹窗。preview=true 只预览主题与礼花，不消耗任何待提醒记录。
 */
export async function showMomentDialog(moment, options = {}) {
  closeMomentDialog();
  const state = getReadingMoments();
  const themeId = options.themeId || state.prefs.themeId || 'archive';
  const confetti = options.confetti !== undefined ? !!options.confetti : state.prefs.confetti !== false;
  const overlay = document.createElement('div');
  overlay.className = 'wk-moment-dialog';
  overlay.id = 'wkMomentDialog';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '阅读纪念');
  overlay.innerHTML = renderMomentDialogHtml(moment, { themeId, confetti, preview: !!options.preview });
  document.body.appendChild(overlay);
  currentDialog = { overlay, moment, preview: !!options.preview };
  window.__wkMomentDialog = {
    open: true,
    moment: { ...moment },
    preview: !!options.preview,
    revealMs: MOMENT_REVEAL_MS,
    themeId,
    confetti,
    canvas2d: false,
    revealPieces: 0,
    coverPath: String(moment?.completion?.coverPath || ''),
  };
  document.addEventListener('keydown', onDialogKeydown, true);
  ensureMomentStyles();
  // FIX-P1-06：真正挂载 motion.js 的 Canvas2D 960ms 揭幕（24 片礼花 + 双层光刀 + 角标）。
  mountMomentReveal(overlay, { themeId, confetti });

  let currentTheme = themeId;
  overlay.addEventListener('click', async (event) => {
    if (event.target === overlay) {
      closeMomentDialog();
      return;
    }
    const themeBtn = event.target.closest?.('[data-moment-theme]');
    if (themeBtn) {
      currentTheme = themeBtn.dataset.momentTheme;
      overlay.querySelectorAll('[data-moment-theme]').forEach((btn) => btn.classList.toggle('is-on', btn === themeBtn));
      const art = overlay.querySelector('.wk-moment-art img');
      if (art) art.src = `/assets/report/${getMomentTheme(currentTheme).art}`;
      saveMomentPrefs({ themeId: currentTheme });
      if (window.__wkMomentDialog) window.__wkMomentDialog.themeId = currentTheme;
      return;
    }
    if (event.target.closest?.('[data-moment="close"]')) {
      closeMomentDialog();
      return;
    }
    if (event.target.closest?.('[data-moment="save"]')) {
      const button = event.target.closest('[data-moment="save"]');
      button.disabled = true;
      try {
        const canvas = await buildKeepsakeCanvas(moment, { themeId: currentTheme, scale: 2 });
        const blob = await downloadCanvas(
          canvas,
          `阅读纪念-${getMomentTheme(currentTheme).label}-${dateText(moment.earnedAt).replace(/\./g, '')}.png`
        );
        window.__wkMomentExport = {
          bytes: blob.size,
          width: canvas.width,
          height: canvas.height,
          themeId: currentTheme,
          momentId: moment.id,
        };
        button.textContent = '已保存';
      } catch (err) {
        button.disabled = false;
        button.textContent = `保存失败：${String(err?.message || err)}`;
      }
    }
  });
  return { ok: true, moment };
}

/* ---------------- 账本抽屉 / 设置子页 ---------------- */

const KIND_LABEL = { firstDay: '初次阅读', streak: '连续阅读', duration: '累计时光', completion: '书页终点' };

export function renderLedgerSheetHtml(ledger, state, { books = [] } = {}) {
  const pending = new Set([...pendingMoments(state)].map((moment) => moment.id));
  const moments = Object.values(state.moments).sort((a, b) => Number(b.earnedAt) - Number(a.earnedAt));
  const lifetime = [
    ['有效阅读日', `${ledger.validDays} 天`],
    ['连续阅读', `${ledger.currentStreak} 天`],
    ['累计时光', `${ledger.totalHours} 小时`],
    ['读完的书', `${ledger.completions.length} 本`],
  ];
  return `
    <div class="wk-moment-sheet__panel" role="dialog" aria-modal="true" aria-label="我的阅读纪念">
      <header class="wk-moment-sheet__head">
        <div>
          <p class="archive-code" style="margin:0;">READING / MOMENTS LEDGER</p>
          <h2>我的阅读纪念</h2>
        </div>
        <button type="button" data-moment-sheet="close" aria-label="关闭阅读纪念">关闭</button>
      </header>
      <div class="st5-kpis" style="margin:14px 0 18px;">
        ${lifetime.map(([label, value]) => `<div class="st5-kpi"><span class="st5-kpi__label">${esc(label)}</span><div class="st5-kpi__value">${esc(value)}</div></div>`).join('')}
      </div>
      <p class="st5-note">每天真实阅读满 5 分钟才计为有效阅读日；没有记录的日子不会补成已完成。</p>
      <section class="wk-moment-completion-sec" style="margin-top:12px;">
        <p class="archive-code" style="margin:0 0 6px;">COMPLETED / 已完结书目</p>
        ${
          ledger.completions.length
            ? `<div class="wk-moment-completions">${ledger.completions
                .map(
                  (completion) => `
              <div class="wk-moment-completion">
                ${
                  completion.coverPath
                    ? `<img class="wk-moment-completion__cover" src="${esc(completion.coverPath)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
                    : `<span class="wk-moment-completion__cover" aria-hidden="true"></span>`
                }
                <span class="wk-moment-completion__copy"><strong>${esc(completion.title)}</strong><span>${esc(completion.author)} · 读完</span></span>
                <span class="wk-moment-completion__date">${esc(dateText(completion.completedAt))}</span>
              </div>`
                )
                .join('')}</div>`
            : `<div class="st5-empty"><strong>还没有读完的书</strong><span>翻到书尾后，这里会留下真实封面与完结日期。</span></div>`
        }
      </section>
      <div class="wk-moment-ledger" style="margin-top:8px;">
        ${
          moments.length
            ? moments
                .map(
                  (moment) => `
              <div class="wk-moment-ledger__row${pending.has(moment.id) ? ' is-pending' : ''}">
                <span class="wk-moment-ledger__glyph">${moment.kind === 'completion' ? '✓' : moment.kind === 'streak' ? '连' : moment.kind === 'duration' ? '时' : '始'}</span>
                <span class="wk-moment-ledger__copy">
                  <strong>${esc(momentTitle(moment))}</strong>
                  <span>${esc(KIND_LABEL[moment.kind] || '阅读纪念')} · ${esc(momentSubtitle(moment))}</span>
                </span>
                <span class="wk-moment-ledger__date">${esc(dateText(moment.earnedAt))}</span>
              </div>`
                )
                .join('')
            : `<div class="st5-empty"><strong>还没有纪念</strong><span>读满第一个 5 分钟，就会收到第一枚纪念。</span></div>`
        }
      </div>
      <div class="wk-moment-sheet__foot" style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px;">
        <button type="button" data-moment-sheet="preview">预览礼花</button>
        <button type="button" data-moment-sheet="settings">纪念设置</button>
      </div>
    </div>`;
}

export function renderMomentSettingsHtml(state, { books = [], ledger = null } = {}) {
  const prefs = state.prefs;
  const completionLedger = ledger || buildMomentLedger({ books });
  const themes = MOMENT_THEMES.map(
    (theme) => `
      <button type="button" data-moment-theme-pick="${theme.id}" class="${theme.id === prefs.themeId ? 'is-on' : ''}" aria-label="${esc(theme.label)}">
        <img src="/assets/report/${theme.art}" alt="" loading="lazy" onerror="this.style.display='none'">
        <span>${esc(theme.label)}</span>
      </button>`
  ).join('');
  const row = (title, subtitle, key, value, disabled = false) => `
    <div class="wk-moment-setting">
      <span class="wk-moment-setting__copy"><strong>${esc(title)}</strong><span>${esc(subtitle)}</span></span>
      <button type="button" class="wk-switch" role="switch" data-moment-pref="${key}" aria-checked="${value ? 'true' : 'false'}" ${disabled ? 'disabled' : ''}><span class="wk-switch__thumb"></span></button>
    </div>`;
  return `
    <div class="wk-moment-sheet__panel" role="dialog" aria-modal="true" aria-label="阅读纪念设置">
      <header class="wk-moment-sheet__head">
        <div>
          <p class="archive-code" style="margin:0;">READING / MOMENTS SETTINGS</p>
          <h2>阅读纪念</h2>
        </div>
        <button type="button" data-moment-sheet="close" aria-label="关闭纪念设置">关闭</button>
      </header>
      <p class="st5-note" style="margin-bottom:10px;">关闭弹窗仍会记录阅读与纪念；重新开启不会补放旧弹窗。</p>
      ${row('阅读纪念弹窗', '读到书尾或离开阅读时，庆祝新的时刻', 'enabled', prefs.enabled)}
      ${row('阅读里程碑', '首个阅读日、连续阅读与累计时光', 'milestones', prefs.milestones, !prefs.enabled)}
      ${row('书页终点', '读完一本书，或读到连载的当前结尾', 'completions', prefs.completions, !prefs.enabled)}
      ${row('轻盈礼花', '跟随系统的减少动态效果设置', 'confetti', prefs.confetti, !prefs.enabled)}
      <p class="archive-code" style="display:block;margin:18px 0 0;">02 / KEEPSAKE THEME</p>
      <div class="wk-moment-theme-grid" role="group" aria-label="纪念主题">${themes}</div>
      <p class="archive-code" style="display:block;margin:18px 0 6px;">03 / COMPLETED BOOKS · 已完结 ${completionLedger.completions.length} 本</p>
      ${
        completionLedger.completions.length
          ? `<div class="wk-moment-completions">${completionLedger.completions
              .slice(0, 8)
              .map(
                (completion) => `
            <div class="wk-moment-completion">
              ${
                completion.coverPath
                  ? `<img class="wk-moment-completion__cover" src="${esc(completion.coverPath)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
                  : `<span class="wk-moment-completion__cover" aria-hidden="true"></span>`
              }
              <span class="wk-moment-completion__copy"><strong>${esc(completion.title)}</strong><span>${esc(completion.author)} · 读完</span></span>
              <span class="wk-moment-completion__date">${esc(dateText(completion.completedAt))}</span>
            </div>`
              )
              .join('')}</div>`
          : `<p class="st5-note">还没有完结书目；读到书尾后会自动记录真实封面与日期。</p>`
      }
      <div class="wk-moment-sheet__foot" style="display:flex;gap:8px;justify-content:flex-end;margin-top:18px;">
        <button type="button" data-moment-sheet="preview">实时预览</button>
        <button type="button" data-moment-sheet="history">我的阅读纪念</button>
      </div>
    </div>`;
}

let currentSheet = null;

export function closeMomentSheet() {
  if (!currentSheet) return;
  currentSheet.remove();
  currentSheet = null;
  document.removeEventListener('keydown', onSheetKeydown, true);
}

function onSheetKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMomentSheet();
  }
}

function previewMoment(ledger, now = new Date()) {
  const source =
    Object.values(getReadingMoments().moments).sort((a, b) => Number(b.earnedAt) - Number(a.earnedAt))[0] || null;
  if (source) return source;
  return {
    id: 'preview:first_day',
    kind: 'firstDay',
    value: 1,
    earnedAt: ledger.firstDayMs || now.getTime(),
  };
}

export function showMomentsHistory({ books = [], now = new Date() } = {}) {
  ensureMomentStyles();
  const { state, ledger } = evaluateMoments({ books, now });
  closeMomentSheet();
  const sheet = document.createElement('div');
  sheet.className = 'wk-moment-sheet';
  sheet.id = 'wkMomentSheet';
  sheet.innerHTML = renderLedgerSheetHtml(ledger, state, { books });
  document.body.appendChild(sheet);
  currentSheet = sheet;
  document.addEventListener('keydown', onSheetKeydown, true);
  window.__wkMomentSheet = { mode: 'history', ledger, state };
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) {
      closeMomentSheet();
      return;
    }
    if (event.target.closest('[data-moment-sheet="close"]')) {
      closeMomentSheet();
      return;
    }
    if (event.target.closest('[data-moment-sheet="settings"]')) {
      showMomentsSettings({ books, now });
      return;
    }
    if (event.target.closest('[data-moment-sheet="preview"]')) {
      showMomentDialog(previewMoment(ledger, now), { preview: true, themeId: state.prefs.themeId });
    }
  });
  return { ledger, state };
}

export function showMomentsSettings({ books = [], now = new Date() } = {}) {
  ensureMomentStyles();
  const { state, ledger } = evaluateMoments({ books, now });
  closeMomentSheet();
  const sheet = document.createElement('div');
  sheet.className = 'wk-moment-sheet';
  sheet.id = 'wkMomentSheet';
  sheet.innerHTML = renderMomentSettingsHtml(state, { books, ledger });
  document.body.appendChild(sheet);
  currentSheet = sheet;
  document.addEventListener('keydown', onSheetKeydown, true);
  window.__wkMomentSheet = { mode: 'settings', ledger, state };
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) {
      closeMomentSheet();
      return;
    }
    const closeBtn = event.target.closest('[data-moment-sheet="close"]');
    if (closeBtn) {
      closeMomentSheet();
      return;
    }
    if (event.target.closest('[data-moment-sheet="history"]')) {
      showMomentsHistory({ books, now });
      return;
    }
    if (event.target.closest('[data-moment-sheet="preview"]')) {
      const nextState = getReadingMoments();
      showMomentDialog(previewMoment(ledger, now), {
        preview: true,
        themeId: nextState.prefs.themeId,
        confetti: nextState.prefs.confetti,
      });
      return;
    }
    const pick = event.target.closest('[data-moment-theme-pick]');
    if (pick) {
      saveMomentPrefs({ themeId: pick.dataset.momentThemePick });
      sheet.querySelectorAll('[data-moment-theme-pick]').forEach((btn) => btn.classList.toggle('is-on', btn === pick));
      window.__wkMomentSheet = { ...(window.__wkMomentSheet || {}), themeId: pick.dataset.momentThemePick };
      return;
    }
    const pref = event.target.closest('[data-moment-pref]');
    if (pref) {
      const key = pref.dataset.momentPref;
      const next = pref.getAttribute('aria-checked') !== 'true';
      pref.setAttribute('aria-checked', next ? 'true' : 'false');
      const prefs = saveMomentPrefs({ [key]: next });
      window.__wkMomentSheet = { ...(window.__wkMomentSheet || {}), prefs };
      if (key === 'enabled') {
        const disabled = !next;
        sheet
          .querySelectorAll(
            '[data-moment-pref="milestones"],[data-moment-pref="completions"],[data-moment-pref="confetti"]'
          )
          .forEach((btn) => {
            btn.disabled = disabled;
          });
      }
    }
  });
  return { state, ledger };
}

/**
 * 主入口：有待提醒纪念 → 礼花弹窗；否则打开账本 / 设置。
 * mode: 'auto' | 'history' | 'settings'
 */
export async function openReadingMoments({ books = [], mode = 'auto', now = new Date() } = {}) {
  const { state, ledger, added } = evaluateMoments({ books, now });
  const pending = pendingMoments(state).filter((moment) => momentsAllows(moment.kind, state.prefs));
  window.__wkMoments = {
    ledger,
    state,
    pending: pending.map((moment) => moment.id),
    added,
    mode,
  };
  if (mode === 'auto' && pending.length) {
    const taken = takePendingMoment({ books });
    if (taken) {
      await showMomentDialog(taken.moment, { themeId: state.prefs.themeId, confetti: state.prefs.confetti });
      return { shown: true, moment: taken.moment, ledger };
    }
  }
  if (mode === 'settings') return { ...showMomentsSettings({ books, now }), shown: false };
  return { ...showMomentsHistory({ books, now }), shown: false };
}

/**
 * 书尾即时揭幕：阅读器页收到 store 的 wk:book-completed 事件后调用。
 * 只针对这一本刚读完的书，显式不把「首次运行的历史成果」批量标记为已展示。
 */
export async function showCompletionMoment({ book, now = new Date() } = {}) {
  if (!book?.id) return null;
  ensureMomentStyles();
  const prepared = {
    ...book,
    id: String(book.id),
    progress: { percent: Math.max(0.995, Number(book.progress?.percent) || 0) },
  };
  const { state } = evaluateMoments({ books: [prepared], now, presentHistory: false });
  const moment = state.moments[`completion:${prepared.id}`];
  if (!moment || state.presented.includes(moment.id)) return null;
  if (!momentsAllows('completion', state.prefs)) return null;
  saveReadingMoments({ ...state, presented: [...new Set([...state.presented, moment.id])] });
  await showMomentDialog(moment, { themeId: state.prefs.themeId, confetti: state.prefs.confetti });
  return moment;
}

/** 回到主壳 / 详情页时检测一次未展示的里程碑（阅读器页不修改任何文件）。 */
let lastAutoCheck = 0;
export async function maybeShowPendingMoment({ books = [], now = new Date(), minIntervalMs = 4000 } = {}) {
  const at = now.getTime();
  if (at - lastAutoCheck < minIntervalMs) return null;
  lastAutoCheck = at;
  const { state } = evaluateMoments({ books, now });
  const pending = pendingMoments(state).filter((moment) => momentsAllows(moment.kind, state.prefs));
  window.__wkMoments = {
    ...(window.__wkMoments || {}),
    ledger: buildMomentLedger({ books, now }),
    state,
    pending: pending.map((moment) => moment.id),
    autoCheck: true,
  };
  if (!pending.length) return null;
  const taken = takePendingMoment({ books });
  if (!taken) return null;
  await showMomentDialog(taken.moment, { themeId: state.prefs.themeId, confetti: state.prefs.confetti });
  return taken.moment;
}

export const READING_MOMENTS = Object.freeze({
  qualifyingSeconds: MOMENT_QUALIFYING_SECONDS,
  streakMilestones: MOMENT_STREAK_MILESTONES,
  hourMilestones: MOMENT_HOUR_MILESTONES,
  revealMs: MOMENT_REVEAL_MS,
  themes: MOMENT_THEMES.map((theme) => theme.id),
});
