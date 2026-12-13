// Reading statistics date-range aggregation and SVG chart builders.
import { getStats, getBookmarks, getHistory, getStatsRange, libraryBookmarks } from '../store.js';
import { coverUrl } from '../sheets.js';

let pagesState = { books: [] };
export function bindStatsPagesState(state) {
  pagesState = state;
}
const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtMin = (sec) => {
  const m = Math.floor((sec || 0) / 60);
  return m < 60 ? `${m} 分钟` : `${(m / 60).toFixed(1)} 小时`;
};
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '—');
const fmtTime = (ts) =>
  ts
    ? new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';

/* ---------------- 统计 / 书签 / 阅读历史 / 关于 ---------------- */

export const STATS_TABS = Object.freeze([
  { id: 'overview', label: '总览' },
  { id: 'marks', label: '记号' },
  { id: 'rhythm', label: '节律' },
  { id: 'books', label: '书目' },
  { id: 'touch', label: '触摸' },
]);
export const statsPad2 = (n) => String(n).padStart(2, '0');
export const STATS_DAY_MS = 86400000;

export function statsCivilKey(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${statsPad2(d.getUTCMonth() + 1)}-${statsPad2(d.getUTCDate())}`;
}

export function statsKeyParts(key) {
  const [y, m, d] = String(key || '')
    .split('-')
    .map(Number);
  return { y: y || 1970, m: m || 1, d: d || 1, ms: Date.UTC(y || 1970, (m || 1) - 1, d || 1) };
}

export const statsDateLabel = (key) => {
  const { m, d } = statsKeyParts(key);
  return `${m}月${d}日`;
};

export const statsShortDate = (ms) => {
  // N20：日键本身是 UTC 日（store.statsDayKey = toISOString().slice(0,10)），
  // 这里再用本地时区取月/日，在西半球时区会整体早一天（区间显示 11.10 – 12.9）。
  // 统一按 UTC 分量格式化，标签与数据日键严格对齐。
  const d = new Date(ms);
  return `${d.getUTCMonth() + 1}.${d.getUTCDate()}`;
};

/** 对齐原版 statisticsDuration：0 分钟 / 不足 1 分钟 / N 分钟 / H 小时 M 分。 */
export function statsDurationText(seconds = 0) {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec <= 0) return '0 分钟';
  if (sec < 60) return '不足 1 分钟';
  const minutes = Math.floor(sec / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const remainder = minutes % 60;
  return `${Math.floor(minutes / 60)} 小时${remainder === 0 ? '' : ` ${remainder} 分`}`;
}

export function statsDurationParts(seconds = 0) {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec > 0 && sec < 60) return { value: '不足 1', unit: '分钟' };
  const minutes = Math.floor(sec / 60);
  if (minutes < 60) return { value: String(minutes), unit: '分钟' };
  const remainder = minutes % 60;
  return { value: String(Math.floor(minutes / 60)), unit: remainder === 0 ? '小时' : `小时 ${remainder} 分` };
}

export const statsCompactDuration = (seconds = 0) => {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  return minutes ? `${hours}h${minutes}m` : `${hours}h`;
};

/* ---------------- 区间 ---------------- */

/** 把持久化的区间配置解析成 UTC 日键起止（与 store 写入的日键一致）。 */
export function resolveStatsRange() {
  const cfg = getStatsRange();
  pagesState.statsRangeDays = cfg.period; // M2 兼容字段
  const now = new Date();
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const todayKey = statsCivilKey(todayMs);
  let startKey;
  let endKey;
  if (cfg.from && cfg.until) {
    startKey = cfg.from;
    endKey = cfg.until > todayKey ? todayKey : cfg.until;
    if (startKey > endKey) startKey = endKey;
  } else {
    endKey = todayKey;
    startKey = statsCivilKey(todayMs - (cfg.period - 1) * STATS_DAY_MS);
  }
  const startMs = statsKeyParts(startKey).ms;
  const endMs = statsKeyParts(endKey).ms;
  return {
    ...cfg,
    startKey,
    endKey,
    startMs,
    endMs,
    days: Math.max(1, Math.round((endMs - startMs) / STATS_DAY_MS) + 1),
    custom: !!(cfg.from && cfg.until),
  };
}

export function statsRangeLabel(range) {
  if (!range) return '近 30 天';
  if (range.custom) return `${statsShortDate(range.startMs)} – ${statsShortDate(range.endMs)}`;
  return `近 ${range.period} 天`;
}

export function statsRangeSubLabel(range) {
  if (!range) return '';
  if (range.custom) return `${range.days} 天 · ${statsShortDate(range.startMs)} – ${statsShortDate(range.endMs)}`;
  return `${statsShortDate(range.startMs)} – ${statsShortDate(range.endMs)}`;
}

/* ---------------- 数据聚合（全部来自真实记录） ---------------- */

/**
 * 统计快照：区间内按日 / 按书 / 会话 / 时段全部来自 wk.stats 的真实记录；
 * 后端旧快照（只有 totalSeconds / hourlySeconds）时按兼容路径降级，绝不补造每日数据。
 */
export function buildStatsModel() {
  const range = resolveStatsRange();
  const stats = getStats();
  const history = getHistory();
  const bookmarks = libraryBookmarks();
  const books = Array.isArray(pagesState.books) ? pagesState.books : [];
  const bookById = new Map(books.map((book) => [String(book.id), book]));
  const dailyMap = stats.daily && typeof stats.daily === 'object' ? stats.daily : {};

  const days = [];
  for (let i = 0; i < range.days; i += 1) {
    const ms = range.startMs + i * STATS_DAY_MS;
    const key = statsCivilKey(ms);
    const bucket = dailyMap[key];
    const seconds = Math.max(0, Math.round(Number(bucket?.seconds ?? stats.dailySeconds?.[key]) || 0));
    const turns = Math.max(0, Math.round(Number(bucket?.turns) || 0));
    const booksMap = bucket?.books && typeof bucket.books === 'object' ? bucket.books : {};
    const bookIds = Object.keys(booksMap).filter((id) => Number(booksMap[id]) > 0);
    const lastAt = Number(bucket?.lastAt) || 0;
    days.push({
      key,
      ms,
      seconds,
      turns,
      booksMap,
      bookIds,
      bookCount: bookIds.length,
      lastAt,
      level: seconds === 0 ? 0 : seconds < 300 ? 1 : seconds < 1200 ? 2 : seconds < 2700 ? 3 : 4,
    });
  }

  const periodSeconds = days.reduce((sum, day) => sum + day.seconds, 0);
  const periodTurns = days.reduce((sum, day) => sum + day.turns, 0);
  const activeDays = days.filter((day) => day.seconds > 0).length;

  const allDailyKeys = [...new Set([...Object.keys(dailyMap), ...Object.keys(stats.dailySeconds || {})])].filter(
    (key) => Number(dailyMap[key]?.seconds ?? stats.dailySeconds?.[key]) > 0
  );
  let observedDays = range.days;
  if (allDailyKeys.length) {
    const firstMs = Math.min(...allDailyKeys.map((key) => statsKeyParts(key).ms));
    observedDays = Math.max(0, Math.round((range.endMs - Math.max(firstMs, range.startMs)) / STATS_DAY_MS) + 1);
  }
  const averageSeconds = observedDays > 0 ? Math.floor(periodSeconds / observedDays) : 0;
  const activeAverageSeconds = activeDays > 0 ? Math.floor(periodSeconds / activeDays) : 0;
  // 活跃占比以所选区间天数（如近 30 天）为分母，避免刚用 3 天就显示 100%
  const activeRatio = range.days > 0 ? Math.min(1, activeDays / range.days) : null;

  let peak = { key: '', ms: 0, seconds: 0 };
  days.forEach((day) => {
    if (day.seconds > peak.seconds) peak = day;
  });

  // 上期环比：紧邻本区间之前的同长度窗口。
  const prevEndMs = range.startMs - STATS_DAY_MS;
  const prevStartMs = prevEndMs - (range.days - 1) * STATS_DAY_MS;
  let prevSeconds = 0;
  for (let i = 0; i < range.days; i += 1) {
    const key = statsCivilKey(prevStartMs + i * STATS_DAY_MS);
    prevSeconds += Math.max(0, Math.round(Number(dailyMap[key]?.seconds ?? stats.dailySeconds?.[key]) || 0));
  }

  // 区间读过的书：daily.books ∪ 区间阅读历史。
  const periodBookSet = new Set();
  days.forEach((day) => day.bookIds.forEach((id) => periodBookSet.add(String(id))));
  history.forEach((item) => {
    const at = Number(item.visitedAt);
    if (Number.isFinite(at) && at >= range.startMs && at <= range.endMs + STATS_DAY_MS - 1) {
      periodBookSet.add(String(item.bookId));
    }
  });

  // 24 小时时段（区间内真实 hourlyByDay；无明细时退回旧 hourlySeconds 累计）。
  const hourly = Array.from({ length: 24 }, () => ({ seconds: 0, books: {} }));
  let hasHourlyDetail = false;
  days.forEach((day) => {
    const detail = stats.hourlyByDay?.[day.key];
    if (!detail || typeof detail !== 'object') return;
    hasHourlyDetail = true;
    Object.entries(detail).forEach(([hourText, map]) => {
      const hour = Number(hourText);
      if (!(hour >= 0 && hour < 24) || !map || typeof map !== 'object') return;
      Object.entries(map).forEach(([bookId, seconds]) => {
        const sec = Math.max(0, Math.round(Number(seconds) || 0));
        if (!sec) return;
        hourly[hour].seconds += sec;
        if (bookId && bookId !== '_') hourly[hour].books[bookId] = (hourly[hour].books[bookId] || 0) + sec;
      });
    });
  });
  const hasDailyDetail = days.some((day) => day.seconds > 0);
  if (!hasHourlyDetail && !hasDailyDetail) {
    (Array.isArray(stats.hourlySeconds) ? stats.hourlySeconds : []).forEach((value, hour) => {
      hourly[hour].seconds = Math.max(0, Math.round(Number(value) || 0));
    });
  }
  const nightHours = [22, 23, 0, 1, 2, 3, 4, 5];
  const nightSeconds = nightHours.reduce((sum, hour) => sum + hourly[hour].seconds, 0);
  const nightRatio = periodSeconds > 0 ? Math.min(1, nightSeconds / periodSeconds) : 0;
  const nightBookTotals = {};
  nightHours.forEach((hour) => {
    Object.entries(hourly[hour].books || {}).forEach(([bookId, seconds]) => {
      nightBookTotals[bookId] = (nightBookTotals[bookId] || 0) + seconds;
    });
  });
  const nightTop = Object.entries(nightBookTotals)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([bookId, seconds]) => ({
      bookId,
      title: bookById.get(bookId)?.title || '已移除的书',
      seconds,
    }));

  // 最晚的那一页：本地 06:00 切日，取区间内最晚的真实阅读时刻。
  let lastPage = null;
  days.forEach((day) => {
    if (!day.lastAt) return;
    if (!lastPage || day.lastAt > lastPage.at) {
      const cutKey = statsCivilKey(day.lastAt - 6 * 3600000);
      lastPage = { at: day.lastAt, cutKey };
    }
  });
  if (!lastPage && history.length) {
    const latest = history
      .map((item) => ({ at: Number(item.visitedAt), title: item.title }))
      .filter(
        (item) => Number.isFinite(item.at) && item.at >= range.startMs && item.at <= range.endMs + STATS_DAY_MS - 1
      )
      .sort((a, b) => b.at - a.at)[0];
    if (latest) lastPage = { at: latest.at, cutKey: statsCivilKey(latest.at - 6 * 3600000), title: latest.title };
  }

  // 会话：兼容 startAt / startedAt，若旧版云同步丢失了历史会话，则按日活跃记录补齐，避免总时长几十分钟却显示「不足 1 分钟」。
  const rawSessions = (Array.isArray(stats.sessions) ? stats.sessions : [])
    .map((session) => {
      const startAt = Number(session?.startAt ?? session?.startedAt);
      const endAt = Number(session?.endAt ?? session?.endedAt ?? startAt);
      const seconds = Math.max(0, Math.round(Number(session?.seconds) || 0));
      if (!Number.isFinite(startAt) || seconds <= 0) return null;
      return { ...session, startAt, endAt, seconds };
    })
    .filter(
      (session) => session && session.startAt >= range.startMs && session.startAt <= range.endMs + STATS_DAY_MS - 1
    );
  const sessions = [...rawSessions];
  const sessionSecTotal = sessions.reduce((sum, s) => sum + s.seconds, 0);
  if (periodSeconds >= 60 && sessionSecTotal < periodSeconds * 0.35) {
    const coveredDays = new Set(sessions.map((s) => statsCivilKey(s.startAt)));
    days.forEach((day) => {
      if (day.seconds <= 0) return;
      const dayHasSubstantial = sessions.some(
        (s) => statsCivilKey(s.startAt) === day.key && s.seconds >= Math.min(60, day.seconds * 0.5)
      );
      if (coveredDays.has(day.key) && dayHasSubstantial) return;
      const startAt = Number(day.firstAt) || day.ms + 12 * 3600000;
      const endAt = Number(day.lastAt) || startAt + day.seconds * 1000;
      sessions.push({
        id: `day_${day.key}`,
        startAt,
        endAt,
        seconds: day.seconds,
        synthetic: true,
      });
    });
  }
  const longestSession = sessions.reduce(
    (best, session) => (Number(session.seconds) > Number(best?.seconds || 0) ? session : best),
    null
  );
  const sessionBuckets = [
    { label: '1 分钟内', min: 0, max: 60 },
    { label: '1–5 分钟', min: 60, max: 300 },
    { label: '5–15 分钟', min: 300, max: 900 },
    { label: '15–30 分钟', min: 900, max: 1800 },
    { label: '30–60 分钟', min: 1800, max: 3600 },
    { label: '1 小时以上', min: 3600, max: Infinity },
  ].map((bucket) => ({
    ...bucket,
    count: sessions.filter((session) => Number(session.seconds) >= bucket.min && Number(session.seconds) < bucket.max)
      .length,
    seconds: sessions
      .filter((session) => Number(session.seconds) >= bucket.min && Number(session.seconds) < bucket.max)
      .reduce((sum, session) => sum + Number(session.seconds || 0), 0),
  }));

  // 周节律与月度。
  const weekdayTotals = new Array(7).fill(0);
  const monthMap = new Map();
  days.forEach((day) => {
    const local = new Date(day.ms);
    weekdayTotals[(local.getUTCDay() + 6) % 7] += day.seconds;
    const { y, m } = statsKeyParts(day.key);
    const key = `${y}-${statsPad2(m)}`;
    if (!monthMap.has(key)) monthMap.set(key, { key, label: `${m} 月`, seconds: 0, turns: 0 });
    const month = monthMap.get(key);
    month.seconds += day.seconds;
    month.turns += day.turns;
  });
  const months = [...monthMap.values()];

  // 书目：区间内分书时长（daily.books 优先，其次 bookSeconds 累计）。
  const bookSecondsInRange = {};
  days.forEach((day) => {
    Object.entries(day.booksMap).forEach(([bookId, seconds]) => {
      const sec = Math.max(0, Math.round(Number(seconds) || 0));
      if (sec) bookSecondsInRange[bookId] = (bookSecondsInRange[bookId] || 0) + sec;
    });
  });
  const bookRows = Object.entries(bookSecondsInRange)
    .map(([bookId, seconds]) => {
      const book = bookById.get(bookId);
      return {
        id: bookId,
        title: book?.title || '已移除的书',
        author: book?.author || '佚名',
        cover: book ? coverUrl(book, 240) : '',
        tags: Array.isArray(book?.tags) ? book.tags : [],
        percent: Math.max(0, Math.min(1, Number(book?.progress?.percent) || 0)),
        seconds,
      };
    })
    .sort((a, b) => b.seconds - a.seconds);

  // 初见 / 合卷（真实 bookMeta 时间点）。
  const meta = stats.bookMeta && typeof stats.bookMeta === 'object' ? stats.bookMeta : {};
  const metaRows = Object.entries(meta).map(([bookId, info]) => ({
    id: bookId,
    title: bookById.get(bookId)?.title || '已移除的书',
    author: bookById.get(bookId)?.author || '佚名',
    percent: Math.max(0, Math.min(1, Number(bookById.get(bookId)?.progress?.percent) || 0)),
    firstOpenedAt: Number(info?.firstOpenedAt) || 0,
    completedAt: Number(info?.completedAt) || 0,
    lastReadAt: Number(info?.lastReadAt) || 0,
    maxProgress: Number(info?.maxProgress) || 0,
  }));

  const firstSeen = metaRows
    .filter((row) => row.firstOpenedAt >= range.startMs && row.firstOpenedAt <= range.endMs + STATS_DAY_MS - 1)
    .sort((a, b) => b.firstOpenedAt - a.firstOpenedAt);
  const completions = metaRows
    .filter((row) => row.completedAt >= range.startMs && row.completedAt <= range.endMs + STATS_DAY_MS - 1)
    .sort((a, b) => b.completedAt - a.completedAt);

  // 6 个月甘特足迹（截至区间末尾）。
  const ganttMonths = [];
  {
    const end = new Date(range.endMs);
    for (let i = 5; i >= 0; i -= 1) {
      const ms = Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1);
      const monthEnd = Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i + 1, 1) - 1;
      ganttMonths.push({ ms, endMs: monthEnd, label: `${new Date(ms).getUTCMonth() + 1}月` });
    }
  }
  const ganttRows = metaRows
    .filter((row) => row.firstOpenedAt && row.firstOpenedAt <= ganttMonths[ganttMonths.length - 1].endMs)
    .sort((a, b) => b.lastReadAt - a.lastReadAt || b.firstOpenedAt - a.firstOpenedAt)
    .slice(0, 8)
    .map((row) => {
      const start = Math.max(row.firstOpenedAt, ganttMonths[0].ms);
      const end = Math.min(row.completedAt || row.lastReadAt || range.endMs, ganttMonths[ganttMonths.length - 1].endMs);
      return { ...row, start, end: Math.max(start, end) };
    });

  // 书页足迹：4 段进度分布。
  const progressBooks = books.filter(
    (book) => Number(book?.progress?.percent) > 0 || Number(meta[String(book.id)]?.firstOpenedAt) > 0
  );
  const progressBuckets = [
    { label: '0–25%', min: 0, max: 0.25 },
    { label: '25–50%', min: 0.25, max: 0.5 },
    { label: '50–75%', min: 0.5, max: 0.75 },
    { label: '75–100%', min: 0.75, max: 1.01 },
  ].map((bucket) => ({
    ...bucket,
    count: progressBooks.filter((book) => {
      const percent = Number(book?.progress?.percent) || 0;
      return percent >= bucket.min && percent < bucket.max;
    }).length,
  }));

  // 藏书构成：在线 / 本地 / 已知作者 + 题材 Treemap。
  const isLocalBook = (book) =>
    book?.local === true ||
    book?.source === 'local' ||
    book?.storage === 'local' ||
    String(book?.origin || '').toLowerCase() === 'local';
  const localBooks = books.filter(isLocalBook);
  const onlineBooks = books.filter((book) => !isLocalBook(book));
  const authorTotals = {};
  books.forEach((book) => {
    const author = String(book.author || '').trim();
    if (!author || author === '佚名') return;
    authorTotals[author] = (authorTotals[author] || 0) + 1;
  });
  const topAuthors = Object.entries(authorTotals)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([author, count]) => ({ author, count }));
  const genreTotals = {};
  books.forEach((book) => {
    const bookSec = bookRows.find((row) => row.id === String(book.id))?.seconds || 0;
    if (!bookSec) return;
    const tags = Array.isArray(book.tags) ? book.tags.filter(Boolean) : [];
    const label = String(tags[0] || '未标注题材').slice(0, 12);
    genreTotals[label] = (genreTotals[label] || 0) + bookSec;
  });
  const genres = Object.entries(genreTotals)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([label, seconds]) => ({ label, seconds }));

  // 记号：区间内新建、夜读时段、按书分布、最近引用。
  const marksInRange = bookmarks
    .filter((mark) => {
      const at = Number(mark.createdAt || mark.recordedAt);
      return Number.isFinite(at) && at >= range.startMs && at <= range.endMs + STATS_DAY_MS - 1;
    })
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const nightMarks = marksInRange.filter((mark) => {
    const hour = new Date(Number(mark.createdAt || mark.recordedAt)).getHours();
    return hour >= 22 || hour < 6;
  });
  const marksByBook = {};
  marksInRange.forEach((mark) => {
    marksByBook[mark.bookId] = (marksByBook[mark.bookId] || 0) + 1;
  });
  const marksTopBooks = Object.entries(marksByBook)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([bookId, count]) => ({
      bookId,
      title: bookById.get(bookId)?.title || markTitleFallback(bookmarks, bookId),
      count,
    }));
  const recentMarks = bookmarks
    .filter((mark) => mark.quote)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, 3);

  const progressIds = books
    .filter((book) => {
      const progress = book.progress || {};
      return (
        Number(progress.percent) > 0 ||
        Number(progress.chapterIndex) > 0 ||
        Number(progress.paragraphIndex) > 0 ||
        Number(progress.pageIndex) > 0 ||
        !!progress.locator
      );
    })
    .map((book) => String(book.id));
  const historyIds = history.map((item) => String(item.bookId));
  const readingBooks = progressIds.length ? new Set(progressIds).size : new Set(historyIds).size;
  const localNow = new Date();

  return {
    range,
    stats,
    books,
    history,
    bookmarks,
    days,
    periodSeconds,
    periodTurns,
    activeDays,
    observedDays,
    averageSeconds,
    activeAverageSeconds,
    activeRatio,
    peak,
    prevSeconds,
    periodBooks: periodBookSet.size,
    readingBooks,
    libraryDate: `${localNow.getFullYear()}.${localNow.getMonth() + 1}.${localNow.getDate()}`,
    hourly,
    hasHourlyDetail,
    nightSeconds,
    nightRatio,
    nightTop,
    lastPage,
    sessions,
    longestSession,
    sessionBuckets,
    weekdayTotals,
    months,
    bookRows,
    ganttMonths,
    ganttRows,
    progressBuckets,
    firstSeen,
    completions,
    collection: {
      total: books.length,
      online: onlineBooks.length,
      local: localBooks.length,
      authors: Object.keys(authorTotals).length,
      topAuthors,
      genres,
    },
    marks: {
      total: bookmarks.length,
      inRange: marksInRange.length,
      night: nightMarks.length,
      topBooks: marksTopBooks,
      recent: recentMarks,
      all: marksInRange,
    },
    volumeCount: books.length,
    savedMarks: bookmarks.length,
  };
}

export function markTitleFallback(bookmarks, bookId) {
  const hit = bookmarks.find((mark) => mark.bookId === bookId);
  return hit?.bookTitle || '未知书目';
}

/** M2 总览兼容快照（字段与既有实现一致，另加环比与徽章数量）。 */
export function computeStatsOverview() {
  const model = buildStatsModel();
  return {
    range: model.range.days,
    days: model.days,
    periodSeconds: model.periodSeconds,
    activeDays: model.activeDays,
    observedDays: model.observedDays,
    peak: model.peak,
    averageSeconds: model.averageSeconds,
    activeAverageSeconds: model.activeAverageSeconds,
    activeRatio: model.activeRatio,
    periodBooks: model.periodBooks,
    readingBooks: model.readingBooks,
    libraryDate: model.libraryDate,
    prevSeconds: model.prevSeconds,
    volumeCount: model.volumeCount,
    savedMarks: model.savedMarks,
  };
}

/* ---------------- SVG / 图表工具 ---------------- */

export const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs).forEach(([key, value]) => {
    if (value !== undefined && value !== null) el.setAttribute(key, String(value));
  });
  return el;
}

export const chartEscape = (value) =>
  String(value == null ? '' : value).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  );

export function emptyState(title, message) {
  return `<div class="st5-empty wk-stats-empty"><strong>${chartEscape(title)}</strong><span>${chartEscape(message)}</span></div>`;
}

/** 保形曲线：Fritsch–Carlson 单调三次插值，避免过冲把 0 时长画成假峰。 */
export function monotoneCurvePath(points) {
  const n = points.length;
  if (!n) return '';
  if (n === 1) return `M${points[0].x},${points[0].y}`;
  const dx = [];
  const slope = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = points[i + 1].x - points[i].x || 0.0001;
    slope[i] = (points[i + 1].y - points[i].y) / dx[i];
  }
  const m = new Array(n).fill(0);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    m[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / slope[i];
    const b = m[i + 1] / slope[i];
    const s = Math.hypot(a, b);
    if (s > 3) {
      m[i] = (3 * slope[i] * a) / s;
      m[i + 1] = (3 * slope[i] * b) / s;
    }
  }
  let path = `M${points[0].x.toFixed(2)},${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const x1 = points[i].x + dx[i] / 3;
    const y1 = points[i].y + (m[i] * dx[i]) / 3;
    const x2 = points[i + 1].x - dx[i] / 3;
    const y2 = points[i + 1].y - (m[i + 1] * dx[i]) / 3;
    path += ` C${x1.toFixed(2)},${y1.toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)} ${points[i + 1].x.toFixed(2)},${points[i + 1].y.toFixed(2)}`;
  }
  return path;
}

export function buildRhythmCurve(model, { height = 120, width = 640, spread = 7 } = {}) {
  // 超过 120 天时按周聚合，保证曲线可读且仍是真实时长。
  const buckets = [];
  if (model.days.length <= 120) {
    model.days.forEach((day) => buckets.push({ ms: day.ms, seconds: day.seconds }));
  } else {
    const size = Math.ceil(model.days.length / 90);
    for (let i = 0; i < model.days.length; i += size) {
      const slice = model.days.slice(i, i + size);
      buckets.push({ ms: slice[0].ms, seconds: slice.reduce((sum, day) => sum + day.seconds, 0) });
    }
  }
  if (!buckets.some((bucket) => bucket.seconds > 0)) return null;
  const pad = { left: 8, right: 8, top: 10, bottom: 22 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const maxSeconds = Math.max(1, ...buckets.map((bucket) => bucket.seconds));
  const points = buckets.map((bucket, index) => ({
    x: pad.left + (buckets.length === 1 ? plotW / 2 : (index / (buckets.length - 1)) * plotW),
    y: pad.top + plotH - (bucket.seconds / maxSeconds) * plotH,
  }));
  const curve = monotoneCurvePath(points);
  const area = `${curve} L${points[points.length - 1].x.toFixed(2)},${(pad.top + plotH).toFixed(2)} L${points[0].x.toFixed(2)},${(pad.top + plotH).toFixed(2)} Z`;
  const rolling = buckets.map((bucket, index) => {
    const window = buckets.slice(Math.max(0, index - spread + 1), index + 1);
    return window.reduce((sum, item) => sum + item.seconds, 0) / window.length;
  });
  const avgPoints = buckets.map((bucket, index) => ({
    x: points[index].x,
    y: pad.top + plotH - (rolling[index] / maxSeconds) * plotH,
  }));
  const avgPath = monotoneCurvePath(avgPoints);
  const labels = [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .map(
      (index) =>
        `<text class="st5-chart__axis" x="${points[index]?.x || 0}" y="${height - 6}" text-anchor="${index === 0 ? 'start' : index === buckets.length - 1 ? 'end' : 'middle'}">${statsShortDate(buckets[index].ms)}</text>`
    )
    .join('');
  return {
    html: `<svg data-chart="rhythm-curve" data-points="${buckets.length}" data-peak-seconds="${maxSeconds}" viewBox="0 0 ${width} ${height}" role="img" aria-label="每日阅读时长曲线">
      <defs><linearGradient id="st5-curve-fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="var(--wk-primary)" stop-opacity=".22"/><stop offset="1" stop-color="var(--wk-primary)" stop-opacity="0"/>
      </linearGradient></defs>
      <g class="st5-chart__grid"><line x1="${pad.left}" y1="${pad.top + plotH}" x2="${width - pad.right}" y2="${pad.top + plotH}"/><line x1="${pad.left}" y1="${pad.top}" x2="${width - pad.right}" y2="${pad.top}" stroke-dasharray="3 4"/></g>
      <path data-st5="path" pathLength="1" fill="url(#st5-curve-fill)" stroke="none" d="${area}"/>
      <path data-st5="path" pathLength="1" class="st5-chart__curve" d="${curve}"/>
      <path data-st5="path" pathLength="1" class="st5-chart__curve st5-chart__curve--avg" d="${avgPath}"/>
      <g data-rhythm-cursor hidden>
        <line class="st5-chart__cursor" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + plotH}"/>
        <text class="st5-chart__cursor-label" x="0" y="${pad.top - 2}" text-anchor="middle"></text>
      </g>
      ${labels}
    </svg>`,
    points,
    pad,
    plotH,
    buckets,
    maxSeconds,
  };
}

export function bindRhythmCursor(host, chart) {
  if (!host || !chart) return;
  const svg = host.querySelector('svg[data-chart="rhythm-curve"]');
  const cursor = host.querySelector('[data-rhythm-cursor]');
  const line = cursor?.querySelector('line');
  const label = cursor?.querySelector('text');
  if (!svg || !cursor || !line || !label) return;
  const move = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const index = Math.round(ratio * (chart.buckets.length - 1));
    const point = chart.points[index];
    if (!point) return;
    line.setAttribute('x1', point.x.toFixed(2));
    line.setAttribute('x2', point.x.toFixed(2));
    label.setAttribute('x', point.x.toFixed(2));
    const offset = chart.buckets[index];
    label.textContent = `${statsShortDate(offset.ms)} · ${statsCompactDuration(offset.seconds)}`;
    cursor.removeAttribute('hidden');
    host.dataset.cursorIndex = String(index);
  };
  svg.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    move(event.clientX);
    const onMove = (ev) => move(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
  const active = chart.buckets.reduce(
    (best, bucket, index) => (bucket.seconds > chart.buckets[best].seconds ? index : best),
    0
  );
  move(svg.getBoundingClientRect().left + (chart.points[active]?.x / 640) * svg.getBoundingClientRect().width);
}

export function buildBars({ values, labels, unit = '', nightValues = null, label = '' }) {
  const max = Math.max(1, ...values, ...(nightValues || []));
  return `<div class="st5-bars" data-chart="bars" data-values="${values.join(',')}" aria-label="${chartEscape(label)}">
    ${values
      .map((value, index) => {
        const night = nightValues ? nightValues[index] : 0;
        const day = Math.max(0, value - night);
        const dayH = Math.round((day / max) * 74);
        const nightH = Math.round((night / max) * 74);
        return `<div class="st5-bars__col" title="${chartEscape(labels[index])}：${statsCompactDuration(value)}${unit}">
          <span class="st5-bars__value">${value > 0 ? statsCompactDuration(value) : ''}</span>
          <span class="st5-bars__stack">
            ${dayH > 0 ? `<i data-st5="bar" class="st5-bars__seg" style="height:${Math.max(1, dayH)}px"></i>` : ''}
            ${nightH > 0 ? `<i data-st5="bar" class="st5-bars__seg st5-bars__seg--night" style="height:${Math.max(1, nightH)}px"></i>` : ''}
          </span>
          <span class="st5-bars__label">${chartEscape(labels[index])}</span>
        </div>`;
      })
      .join('')}
  </div>`;
}

export function buildRowBars(
  rows,
  { empty = '还没有记录', formatter = (row) => statsCompactDuration(row.seconds), barKind = 'bar', chart = 'rows' } = {}
) {
  const max = Math.max(1, ...rows.map((row) => Number(row.seconds) || 0));
  if (!rows.length) return emptyState('暂无数据', empty);
  return `<div class="st5-rows" data-chart="${chart}" data-bars="${rows.length}">
    ${rows
      .map(
        (row) => `<div class="st5-row wk-stats-empty">
        <span class="st5-row__label" title="${chartEscape(row.label)}">${chartEscape(row.label)}</span>
        <span class="st5-row__track"><i data-st5="${barKind}" style="width:${Math.max(2, ((Number(row.seconds) || 0) / max) * 100).toFixed(1)}%"></i></span>
        <span class="st5-row__value">${chartEscape(formatter(row))}</span>
      </div>`
      )
      .join('')}
  </div>`;
}

/**
 * 初见 / 合卷月度双柱（FIX-P2-08）：每个自然月两根并排柱，
 * 左柱 = 本期第一次翻开的书，右柱 = 本期读完合卷的书；空月不补。
 */
export function buildDualBars({ first = [], done = [], labels = [], label = '本期的初见与完成' } = {}) {
  const total =
    first.reduce((sum, value) => sum + (Number(value) || 0), 0) +
    done.reduce((sum, value) => sum + (Number(value) || 0), 0);
  if (!labels.length || !total)
    return emptyState('还没有初见与合卷', '本期第一次翻开的书与读完合卷的书会在这里成对出现。');
  const max = Math.max(1, ...first, ...done);
  const barPx = (value) => Math.max(Number(value) > 0 ? 3 : 0, Math.round(((Number(value) || 0) / max) * 74));
  return `<div class="st5-dual" data-chart="first-done" data-first="${first.join(',')}" data-done="${done.join(',')}" aria-label="${chartEscape(label)}">
    <div class="st5-bars" data-chart="dual-bars">
      ${labels
        .map((monthLabel, index) => {
          const seen = Number(first[index]) || 0;
          const finished = Number(done[index]) || 0;
          return `<div class="st5-bars__col" data-month="${chartEscape(monthLabel)}" data-first="${seen}" data-done="${finished}">
          <span class="st5-bars__value" title="初见 ${seen} 本 · 合卷 ${finished} 本">${seen}/${finished}</span>
          <span data-dual-pair style="display:flex;align-items:flex-end;justify-content:center;gap:3px;width:100%;height:74px;">
            <i data-st5="bar" class="st5-bars__seg" style="width:42%;height:${barPx(seen)}px" title="初见 ${seen} 本"></i>
            <i data-st5="bar" class="st5-bars__seg" style="width:42%;height:${barPx(finished)}px;background:color-mix(in srgb, var(--wk-on-surface) 32%, transparent)" title="合卷 ${finished} 本"></i>
          </span>
          <span class="st5-bars__label">${chartEscape(monthLabel)}</span>
        </div>`;
        })
        .join('')}
    </div>
    <div class="st5-legend"><span><i></i>初见</span><span><i style="background:color-mix(in srgb, var(--wk-on-surface) 32%, transparent)"></i>合卷</span></div>
  </div>`;
}

/** 24 小时径向玫瑰图：22:00–06:00 夜读扇区高亮，中心是当日总时长。 */
export function buildRadialChart(model) {
  const hours = model.hourly.map((hour) => hour.seconds);
  if (!hours.some((value) => value > 0)) return null;
  const size = 300;
  const cx = size / 2;
  const cy = size / 2;
  const inner = 42;
  const maxOuter = 126;
  const max = Math.max(1, ...hours);
  const petalHalf = (Math.PI * 2 * 0.62) / 24 / 2; // 留出 0.62 的占空比
  const petals = hours
    .map((value, hour) => {
      const angle = -Math.PI / 2 + (hour / 24) * Math.PI * 2;
      const outer = inner + (value / max) * (maxOuter - inner);
      const x0 = cx + Math.cos(angle - petalHalf) * inner;
      const y0 = cy + Math.sin(angle - petalHalf) * inner;
      const x1 = cx + Math.cos(angle - petalHalf) * outer;
      const y1 = cy + Math.sin(angle - petalHalf) * outer;
      const x2 = cx + Math.cos(angle + petalHalf) * outer;
      const y2 = cy + Math.sin(angle + petalHalf) * outer;
      const x3 = cx + Math.cos(angle + petalHalf) * inner;
      const y3 = cy + Math.sin(angle + petalHalf) * inner;
      const isNight = hour >= 22 || hour < 6;
      return `<path data-st5="rect" class="st5-rose__petal${isNight ? ' is-night' : ''}" d="M${x0.toFixed(1)},${y0.toFixed(1)} A${inner},${inner} 0 0 1 ${x1.toFixed(1)},${y1.toFixed(1)} L${x2.toFixed(1)},${y2.toFixed(1)} A${outer},${outer} 0 0 0 ${x3.toFixed(1)},${y3.toFixed(1)} Z" opacity="${(0.34 + (value / max) * 0.66).toFixed(2)}"><title>${hour} 时 · ${statsDurationText(value)}</title></path>`;
    })
    .join('');
  const ticks = [0, 6, 12, 18]
    .map((hour) => {
      const angle = -Math.PI / 2 + (hour / 24) * Math.PI * 2;
      const x = cx + Math.cos(angle) * (maxOuter + 14);
      const y = cy + Math.sin(angle) * (maxOuter + 14) + 3;
      return `<text class="st5-rose__label" x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle">${statsPad2(hour)}</text>`;
    })
    .join('');
  // 22:00 → 06:00 共 8 小时（120° < 180°），必须用短弧 large-arc-flag=0 才不会反绕切过 06 刻度。
  const nightStart = -Math.PI / 2 + (22 / 24) * Math.PI * 2;
  const nightEnd = -Math.PI / 2 + (30 / 24) * Math.PI * 2;
  const r = maxOuter + 4;
  const nx1 = cx + Math.cos(nightStart) * r;
  const ny1 = cy + Math.sin(nightStart) * r;
  const nx2 = cx + Math.cos(nightEnd) * r;
  const ny2 = cy + Math.sin(nightEnd) * r;
  return {
    html: `<div class="st5-rose-wrap"><div class="st5-rose"><svg data-chart="radial" data-total="${hours.reduce((sum, value) => sum + value, 0)}" viewBox="0 0 ${size} ${size + 22}" role="img" aria-label="一天里的阅读时刻玫瑰图">
      <circle class="st5-rose__ring" cx="${cx}" cy="${cy}" r="${maxOuter}"/>
      <circle class="st5-rose__ring" cx="${cx}" cy="${cy}" r="${inner - 6}"/>
      <path class="st5-rose__night-arc" d="M${nx1.toFixed(1)},${ny1.toFixed(1)} A${r},${r} 0 0 1 ${nx2.toFixed(1)},${ny2.toFixed(1)}"/>
      ${petals}
      <text class="st5-rose__label" x="${cx}" y="${cy - 4}" text-anchor="middle" style="font-size:15px;fill:var(--wk-on-surface);font-weight:700;">${model.periodSeconds >= 3600 ? `${(model.periodSeconds / 3600).toFixed(1).replace(/\.0$/, '')}h` : `${Math.round(model.periodSeconds / 60)}m`}</text>
      <text class="st5-rose__label" x="${cx}" y="${cy + 12}" text-anchor="middle">区间总计</text>
      ${ticks}
      <text class="st5-rose__label" x="${cx}" y="${size + 14}" text-anchor="middle">22:00–06:00 夜读扇区</text>
    </svg></div></div>`,
  };
}

export function buildCalendar(model) {
  if (!model.days.some((day) => day.seconds > 0)) {
    return {
      html: emptyState('还没有阅读日历', '读上几分钟，色块会按真实时长加深。'),
    };
  }
  // 从区间起点所在周的周一开始，到区间终点所在周的周日结束。
  const first = model.days[0];
  const firstDow = (new Date(first.ms).getUTCDay() + 6) % 7;
  const cells = [];
  for (let i = firstDow; i > 0; i -= 1) cells.push({ blank: true, ms: first.ms - i * STATS_DAY_MS });
  model.days.forEach((day) => cells.push({ ...day, blank: false }));
  while (cells.length % 7 !== 0) cells.push({ blank: true, ms: cells[cells.length - 1].ms + STATS_DAY_MS });
  const todayKey = statsCivilKey(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())
  );
  const weekLabels = ['一', '二', '三', '四', '五', '六', '日']
    .map((label) => `<span class="st5-cal__dow">${label}</span>`)
    .join('');
  const cellHtml = cells
    .map((cell) => {
      if (cell.blank) return '<span class="st5-cal__cell is-blank" data-st5="cell"></span>';
      const title = `${statsDateLabel(cell.key)} · ${statsDurationText(cell.seconds)}${cell.turns ? ` · 翻页 ${cell.turns} 次` : ''}`;
      return `<button type="button" class="st5-cal__cell lv${cell.level || 0}${cell.key === todayKey ? ' is-today' : ''}" data-cal-day="${cell.key}" data-seconds="${cell.seconds}" data-st5="cell" title="${chartEscape(title)}" aria-label="${chartEscape(title)}"></button>`;
    })
    .join('');
  // 月份标注：按每周第一天所在月分组。
  const monthLabels = [];
  let prevMonth = -1;
  for (let i = 0; i < cells.length; i += 7) {
    const month = new Date(cells[i].ms).getUTCMonth() + 1;
    monthLabels.push(month !== prevMonth ? `${month} 月` : '');
    prevMonth = month;
  }
  return {
    html: `<div class="st5-cal" data-chart="calendar">
      <div class="st5-cal__months">${monthLabels.map((label) => `<span class="st5-cal__month">${label}</span>`).join('')}</div>
      <div class="st5-cal__week">${weekLabels}</div>
      <div class="st5-cal__grid">${cellHtml}</div>
      <div class="st5-cal__legend"><span>少</span>${[1, 2, 3, 4].map((level) => `<i class="st5-cal__cell lv${level}"></i>`).join('')}<span>多</span></div>
      <div class="st5-cal-detail" data-cal-detail>点击任意一天查看当天真实时长</div>
    </div>`,
  };
}

export function bindCalendar(host) {
  const detail = host.querySelector('[data-cal-detail]');
  host.querySelectorAll('[data-cal-day]').forEach((cell) => {
    cell.addEventListener('click', () => {
      host.querySelectorAll('[data-cal-day]').forEach((item) => item.classList.remove('is-picked'));
      cell.classList.add('is-picked');
      if (detail) {
        const key = cell.dataset.calDay;
        detail.textContent = `${statsDateLabel(key)} · 阅读 ${statsDurationText(Number(cell.dataset.seconds) || 0)}`;
      }
    });
  });
}

export function buildGantt(model) {
  if (!model.ganttRows.length) return emptyState('暂无足迹', '开始阅读后，这里会按月份画出每本书的初见与合卷。');
  const axisStart = model.ganttMonths[0].ms;
  const axisEnd = model.ganttMonths[model.ganttMonths.length - 1].endMs;
  const span = Math.max(1, axisEnd - axisStart);
  const axis = model.ganttMonths.map((month) => `<span style="flex:1;">${month.label}</span>`).join('');
  const rows = model.ganttRows
    .map((row) => {
      const left = ((row.start - axisStart) / span) * 100;
      const width = Math.max(0.6, ((row.end - row.start) / span) * 100);
      return `<div class="st5-gantt__row" data-gantt-book="${chartEscape(row.title)}">
        <span class="st5-gantt__title" title="${chartEscape(row.title)}">${chartEscape(row.title)}</span>
        <span class="st5-gantt__track">
          <i data-st5="bar" class="st5-gantt__span" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></i>
          <i data-st5="dot" class="st5-gantt__start" style="left:${left.toFixed(2)}%" title="初见 ${statsShortDate(row.start)}"></i>
          ${row.completedAt ? `<i data-st5="dot" class="st5-gantt__end" style="left:${(((row.completedAt - axisStart) / span) * 100).toFixed(2)}%" title="合卷 ${statsShortDate(row.completedAt)}"></i>` : ''}
        </span>
      </div>`;
    })
    .join('');
  return `<div class="st5-gantt" data-chart="gantt">
    <div class="st5-gantt__axis"><span class="st5-gantt__title"></span><span style="display:flex;gap:0;">${axis}</span></div>
    ${rows}
  </div>`;
}

export function layoutTreemap(items, x, y, width, height, out) {
  if (!items.length) return;
  if (items.length === 1) {
    out.push({ ...items[0], x, y, w: width, h: height });
    return;
  }
  const total = items.reduce((sum, item) => sum + item.seconds, 0);
  let split = 1;
  let acc = items[0].seconds;
  while (split < items.length - 1 && acc + items[split].seconds < total / 2) {
    acc += items[split].seconds;
    split += 1;
  }
  const left = items.slice(0, split);
  const right = items.slice(split);
  const ratio = left.reduce((sum, item) => sum + item.seconds, 0) / total;
  if (width >= height) {
    layoutTreemap(left, x, y, width * ratio, height, out);
    layoutTreemap(right, x + width * ratio, y, width * (1 - ratio), height, out);
  } else {
    layoutTreemap(left, x, y, width, height * ratio, out);
    layoutTreemap(right, x, y + height * ratio, width, height * (1 - ratio), out);
  }
}

export function buildTreemap(genres) {
  if (!genres.length) return emptyState('暂无题材数据', '有真实阅读时长后，题材矩形会按时间占比铺开。');
  const width = 320;
  const height = 180;
  const sorted = [...genres].sort((a, b) => b.seconds - a.seconds).slice(0, 10);
  const total = sorted.reduce((sum, item) => sum + item.seconds, 0);
  const cells = [];
  layoutTreemap(sorted, 0, 0, width, height, cells);
  const rects = cells
    .map((cell) => {
      const share = cell.seconds / total;
      const tone = Math.round(18 + share * 62);
      const showText = cell.w > 46 && cell.h > 26;
      return `<rect data-st5="rect" class="st5-treemap__cell" x="${cell.x.toFixed(1)}" y="${cell.y.toFixed(1)}" width="${Math.max(1, cell.w - 1.4).toFixed(1)}" height="${Math.max(1, cell.h - 1.4).toFixed(1)}" style="fill:color-mix(in srgb, var(--wk-primary) ${tone}%, var(--wk-container-low))" rx="2"><title>${chartEscape(cell.label)} · ${statsDurationText(cell.seconds)} · ${Math.round(share * 100)}%</title></rect>
      ${showText ? `<text class="st5-treemap__label" x="${(cell.x + 6).toFixed(1)}" y="${(cell.y + 15).toFixed(1)}">${chartEscape(cell.label)}</text>` : ''}
      ${showText ? `<text class="st5-treemap__value" x="${(cell.x + 6).toFixed(1)}" y="${(cell.y + 27).toFixed(1)}">${statsCompactDuration(cell.seconds)}</text>` : ''}`;
    })
    .join('');
  return `<div class="st5-treemap" data-chart="treemap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="题材阅读时长 Treemap">${rects}</svg></div>`;
}

export function buildTouchHeat(snapshot) {
  const { columns, rows, cells, peak } = snapshot;
  const peakLog = peak > 0 ? Math.log(peak + 1) : 1;
  const html = cells
    .map((count, index) => {
      const level = count === 0 ? 0 : 0.15 + 0.85 * (Math.log(count + 1) / peakLog);
      const opacity = level === 0 ? 0 : level;
      const x = index % columns;
      const y = Math.floor(index / columns);
      return `<i data-st5="cell" data-touch-cell="${index}" style="opacity:${opacity.toFixed(3)};${count ? 'background:var(--wk-primary)' : ''}" title="${x + 1} 列 · ${y + 1} 行 · ${count} 次"></i>`;
    })
    .join('');
  const isLandscape = snapshot.orientation === 'landscape';
  return `<div class="st5-heat-stage">
    <div class="st5-heat-device ${isLandscape ? 'is-landscape' : 'is-portrait'}" data-touch-device="${snapshot.orientation}">
      <span class="st5-heat-device__notch" aria-hidden="true"></span>
      <div class="st5-heat" data-touch-grid="${snapshot.orientation}" style="grid-template-columns:repeat(${columns},1fr)" aria-label="${isLandscape ? '横屏' : '竖屏'}触碰热图">${html}</div>
      <span class="st5-heat-device__bar" aria-hidden="true"></span>
    </div>
  </div>`;
}
