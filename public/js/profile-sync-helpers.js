/**
 * profile-sync-helpers.js — 多端同步客户端的纯数据清洗、归一化与本地合并逻辑。
 * 无 DOM / 网络依赖，可在浏览器与 Node 单元测试中直接导入使用。
 */

export const SAFE_BOOK_ID = /^[A-Za-z0-9_-]{1,100}$/;
export const MAX_SESSION_ID = 120;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 */
export function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * @param {unknown} value
 * @param {number} [cap]
 */
export function nonNegativeInt(value, cap = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(Math.floor(number), cap);
}

/** @param {unknown} value */
export function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(1, number));
}

/** @param {unknown} input */
export function sanitizeSecondsMap(input) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [bookId, seconds] of Object.entries(input)) {
    if (!SAFE_BOOK_ID.test(bookId)) continue;
    const value = nonNegativeInt(seconds);
    if (value > 0) out[bookId] = value;
  }
  return out;
}

/** @param {unknown} input */
export function sanitizeStatsSnapshot(input) {
  const snapshot = /** @type {Record<string, any>} */ (isPlainObject(input) ? input : {});
  return {
    totalSeconds: nonNegativeInt(snapshot.totalSeconds),
    totalTurns: nonNegativeInt(snapshot.totalTurns),
    bookSeconds: sanitizeSecondsMap(snapshot.bookSeconds),
  };
}

/** @param {unknown} snapshot */
export function cloneStatsSnapshot(snapshot) {
  return sanitizeStatsSnapshot(snapshot);
}

/** @param {unknown} value */
export function isDayKey(value) {
  return typeof value === 'string' && DAY_KEY_RE.test(value);
}

/** @param {unknown} input */
export function sanitizeDaily(input) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [day, bucket] of Object.entries(input).slice(-800)) {
    if (!isDayKey(day) || !isPlainObject(bucket)) continue;
    /** @type {Record<string, any>} */
    const row = {
      seconds: nonNegativeInt(bucket.seconds),
      turns: nonNegativeInt(bucket.turns),
      books: sanitizeSecondsMap(bucket.books),
    };
    if (Number.isFinite(Number(bucket.firstAt)) && Number(bucket.firstAt) > 0) {
      row.firstAt = nonNegativeInt(bucket.firstAt);
    }
    if (Number.isFinite(Number(bucket.lastAt)) && Number(bucket.lastAt) > 0) {
      row.lastAt = nonNegativeInt(bucket.lastAt);
    }
    out[day] = row;
  }
  return out;
}

/** @param {unknown} input */
export function sanitizeHourly(input) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [day, hours] of Object.entries(input).slice(-800)) {
    if (!isDayKey(day) || !isPlainObject(hours)) continue;
    /** @type {Record<string, Record<string, number>>} */
    const dayOut = {};
    for (let hour = 0; hour < 24; hour += 1) {
      const bucket = hours[hour] ?? hours[String(hour)];
      if (!isPlainObject(bucket)) continue;
      const books = sanitizeSecondsMap(bucket);
      if (Object.keys(books).length) dayOut[String(hour)] = books;
    }
    if (Object.keys(dayOut).length) out[day] = dayOut;
  }
  return out;
}

/** @param {unknown} input */
export function sanitizeStatsSessions(input) {
  if (!Array.isArray(input)) return [];
  const byId = new Map();
  for (const raw of input.slice(-800)) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
    if (!id) continue;
    /** @type {Record<string, any>} */
    const session = { id, seconds: nonNegativeInt(raw.seconds), turns: nonNegativeInt(raw.turns) };
    const startVal = Number(raw.startAt ?? raw.startedAt);
    if (Number.isFinite(startVal) && startVal > 0) {
      session.startAt = Math.floor(startVal);
      session.startedAt = Math.floor(startVal);
    }
    const endVal = Number(raw.endAt ?? raw.endedAt);
    if (Number.isFinite(endVal) && endVal > 0) {
      session.endAt = Math.floor(endVal);
      session.endedAt = Math.floor(endVal);
    }
    if (typeof raw.bookId === 'string' && SAFE_BOOK_ID.test(raw.bookId)) session.bookId = raw.bookId;
    if (Number.isFinite(Number(raw.nightSeconds))) session.nightSeconds = nonNegativeInt(raw.nightSeconds);
    if (Array.isArray(raw.bookIds)) {
      const ids = [
        ...new Set(raw.bookIds.map((item) => String(item || '')).filter((item) => SAFE_BOOK_ID.test(item))),
      ].slice(0, 50);
      if (ids.length) session.bookIds = ids;
    }
    byId.set(id, session);
  }
  return [...byId.values()].sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0)).slice(-400);
}

/** @param {unknown} input */
export function sanitizeBookMeta(input) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [bookId, raw] of Object.entries(input).slice(-5000)) {
    if (!SAFE_BOOK_ID.test(bookId) || !isPlainObject(raw)) continue;
    /** @type {Record<string, any>} */
    const meta = {};
    if (Number(raw.firstOpenedAt) > 0) meta.firstOpenedAt = nonNegativeInt(raw.firstOpenedAt);
    if (Number(raw.completedAt) > 0) meta.completedAt = nonNegativeInt(raw.completedAt);
    if (Number.isFinite(Number(raw.maxProgress))) meta.maxProgress = Math.max(0, Math.min(1, Number(raw.maxProgress)));
    if (Number(raw.lastReadAt) > 0) meta.lastReadAt = nonNegativeInt(raw.lastReadAt);
    out[bookId] = meta;
  }
  return out;
}

/** @param {unknown} input */
export function sanitizeStatsDetail(input) {
  const snapshot = /** @type {Record<string, any>} */ (isPlainObject(input) ? input : {});
  return {
    daily: sanitizeDaily(snapshot.daily),
    hourlyByDay: sanitizeHourly(snapshot.hourlyByDay),
    sessions: sanitizeStatsSessions(snapshot.statsSessions ?? snapshot.sessions),
    bookMeta: sanitizeBookMeta(snapshot.bookMeta),
  };
}

/**
 * @param {unknown} local
 * @param {unknown} remote
 */
export function mergeDailyLocal(local, remote) {
  const out = sanitizeDaily(local);
  for (const [day, bucket] of Object.entries(sanitizeDaily(remote))) {
    const current = out[day] || { seconds: 0, turns: 0, books: {} };
    current.seconds = Math.max(current.seconds || 0, bucket.seconds || 0);
    current.turns = Math.max(current.turns || 0, bucket.turns || 0);
    current.books = { ...(current.books || {}) };
    for (const [bookId, seconds] of Object.entries(bucket.books || {})) {
      current.books[bookId] = Math.max(current.books[bookId] || 0, Number(seconds) || 0);
    }
    const firstAt = Number(bucket.firstAt) || 0;
    if (firstAt && (!Number(current.firstAt) || firstAt < Number(current.firstAt))) current.firstAt = firstAt;
    const lastAt = Number(bucket.lastAt) || 0;
    if (lastAt > Number(current.lastAt || 0)) current.lastAt = lastAt;
    out[day] = current;
  }
  return out;
}

/**
 * @param {unknown} local
 * @param {unknown} remote
 */
export function mergeHourlyLocal(local, remote) {
  const out = sanitizeHourly(local);
  for (const [day, hours] of Object.entries(sanitizeHourly(remote))) {
    out[day] = out[day] || {};
    for (const [hour, books] of Object.entries(hours)) {
      out[day][hour] = out[day][hour] || {};
      for (const [bookId, seconds] of Object.entries(books)) {
        out[day][hour][bookId] = Math.max(out[day][hour][bookId] || 0, seconds);
      }
    }
  }
  return out;
}

/**
 * @param {unknown} local
 * @param {unknown} remote
 */
export function mergeSessionsLocal(local, remote) {
  const byId = new Map();
  for (const session of sanitizeStatsSessions(local)) byId.set(session.id, session);
  for (const session of sanitizeStatsSessions(remote)) {
    const current = byId.get(session.id);
    if (!current) {
      byId.set(session.id, session);
      continue;
    }
    current.seconds = Math.max(current.seconds || 0, session.seconds || 0);
    current.turns = Math.max(current.turns || 0, session.turns || 0);
    if (session.nightSeconds) current.nightSeconds = Math.max(current.nightSeconds || 0, session.nightSeconds);
    current.bookIds = [...new Set([...(current.bookIds || []), ...(session.bookIds || [])])].slice(0, 50);
    const sStart = session.startAt || session.startedAt || 0;
    const cStart = current.startAt || current.startedAt || 0;
    if (sStart && (!cStart || sStart < cStart)) {
      current.startAt = sStart;
      current.startedAt = sStart;
    }
    const sEnd = session.endAt || session.endedAt || 0;
    const cEnd = current.endAt || current.endedAt || 0;
    if (sEnd && sEnd > cEnd) {
      current.endAt = sEnd;
      current.endedAt = sEnd;
    }
    if (!current.bookId && session.bookId) current.bookId = session.bookId;
  }
  return [...byId.values()].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)).slice(-400);
}

/**
 * @param {unknown} local
 * @param {unknown} remote
 */
export function mergeBookMetaLocal(local, remote) {
  const out = sanitizeBookMeta(local);
  for (const [bookId, meta] of Object.entries(sanitizeBookMeta(remote))) {
    const current = out[bookId] || {};
    if (meta.firstOpenedAt && (!current.firstOpenedAt || meta.firstOpenedAt < current.firstOpenedAt)) {
      current.firstOpenedAt = meta.firstOpenedAt;
    }
    if (meta.completedAt && (!current.completedAt || meta.completedAt < current.completedAt)) {
      current.completedAt = meta.completedAt;
    }
    current.maxProgress = Math.max(Number(current.maxProgress) || 0, Number(meta.maxProgress) || 0);
    if (meta.lastReadAt && meta.lastReadAt > (current.lastReadAt || 0)) current.lastReadAt = meta.lastReadAt;
    out[bookId] = current;
  }
  return out;
}

/** @param {unknown} value */
export function stableStringify(value) {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (!isPlainObject(item)) return item;
      return Object.keys(item)
        .sort()
        .reduce((/** @type {Record<string, any>} */ acc, key) => {
          acc[key] = item[key];
          return acc;
        }, {});
    });
  } catch {
    return '';
  }
}

/**
 * @template T
 * @param {unknown} raw
 * @param {T} fallback
 * @returns {T}
 */
export function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

export function makeSessionId() {
  const random = Math.random().toString(36).slice(2, 10);
  return `s_${Date.now().toString(36)}_${random}`;
}

/** @param {unknown} input */
export function normalizePending(input) {
  if (!isPlainObject(input)) return null;
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim().slice(0, MAX_SESSION_ID) : '';
  if (!sessionId) return null;
  const deltaSeconds = nonNegativeInt(input.deltaSeconds);
  const deltaTurns = nonNegativeInt(input.deltaTurns);
  const perBookDelta = sanitizeSecondsMap(input.perBookDelta);
  if (!deltaSeconds && !deltaTurns && !Object.keys(perBookDelta).length) return null;
  return {
    sessionId,
    profileId: typeof input.profileId === 'string' ? input.profileId : null,
    deltaSeconds,
    deltaTurns,
    perBookDelta,
    baseline: sanitizeStatsSnapshot(input.baseline),
    createdAt: finiteNumber(input.createdAt, 0),
  };
}

/** @param {unknown} raw */
export function shelfEntryId(raw) {
  const value = isPlainObject(raw) ? raw.id : raw;
  const text = typeof value === 'string' ? value.trim() : '';
  return SAFE_BOOK_ID.test(text) ? text : '';
}

/**
 * @param {Map<string, number>} idMap
 * @param {Map<string, number>} removedMap
 */
export function shelfEntriesFromMap(idMap, removedMap) {
  const ids = [];
  for (const [id, updatedAt] of idMap) {
    if (!SAFE_BOOK_ID.test(id)) continue;
    ids.push({ id, updatedAt: finiteNumber(updatedAt, 0) });
  }
  ids.sort((left, right) => left.updatedAt - right.updatedAt || left.id.localeCompare(right.id));
  const removed = [];
  for (const [id, updatedAt] of removedMap) {
    if (!SAFE_BOOK_ID.test(id) || idMap.has(id)) continue;
    removed.push({ id, updatedAt: finiteNumber(updatedAt, 0) });
  }
  removed.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  return { ids, removed };
}

/** @param {unknown} raw */
export function sanitizeHistoryRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const bookId = typeof raw.bookId === 'string' ? raw.bookId.trim() : '';
  if (!SAFE_BOOK_ID.test(bookId)) return null;
  const visitedAt = finiteNumber(raw.visitedAt, 0);
  if (visitedAt <= 0) return null;
  /** @type {Record<string, any>} */
  const entry = { bookId, visitedAt };
  if (typeof raw.title === 'string' && raw.title) entry.title = raw.title.slice(0, 300);
  if (typeof raw.author === 'string' && raw.author) entry.author = raw.author.slice(0, 120);
  if (typeof raw.chapterLabel === 'string' && raw.chapterLabel) {
    entry.chapterLabel = raw.chapterLabel.slice(0, 300);
  }
  if (Number.isFinite(Number(raw.percent))) entry.percent = Number(raw.percent);
  if (typeof raw.cfi === 'string' && raw.cfi) entry.cfi = raw.cfi.slice(0, 1000);
  const chapterIndex = Number(raw.chapterIndex);
  if (Number.isInteger(chapterIndex) && chapterIndex >= 0) entry.chapterIndex = chapterIndex;
  return entry;
}
