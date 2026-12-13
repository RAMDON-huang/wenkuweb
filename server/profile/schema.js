// Profile schema constants, sanitization helpers, normalization, and view serializers.
import { json } from '../http-util.js';

export const MAX_RECENT_SESSIONS = 200;
export const CREATE_WINDOW_MS = 60 * 1000;
export const CREATE_MAX_ATTEMPTS = 3;
export const CLAIM_FAIL_WINDOW_MS = 5 * 60 * 1000;
export const CLAIM_MAX_FAILURES = 5;
export const MAX_JSON_BODY = 2 * 1024 * 1024;
export const MAX_PER_SESSION_SECONDS = 7 * 24 * 60 * 60;
export const MAX_PROGRESS_BOOKS = 5000;
export const MAX_BOOKMARKS = 5000;
export const MAX_DELETED_IDS = 2000;
export const MAX_NICKNAME_CHARS = 24;
export const MAX_SHELF_ITEMS = 2000;
export const MAX_SHELF_TOMBSTONES = 2000;
export const MAX_SHELF_PAYLOAD = 3000;
// Phase 6 align with the local model: keep the newest 60 book visits.
export const MAX_HISTORY_ITEMS = 60;
export const MAX_HISTORY_PAYLOAD = 200;
export const MAX_LOCAL_BOOK_META = 2000;
export const MAX_LOCAL_BOOK_TITLE = 160;
export const MAX_LOCAL_BOOK_AUTHOR = 160;
export const MAX_LOCAL_BOOK_SUMMARY = 4000;
export const MAX_LOCAL_BOOK_CATEGORY = 60;
export const MAX_LOCAL_BOOK_TAGS = 100;
export const MAX_LOCAL_BOOK_TAG_CHARS = 160;
export const LOCAL_BOOK_MARKERS = new Set(['轻小说', '本地导入', '本地合订本']);
// P2-10 (spec 8.2): five lightweight profile sync domains. Every structure is
// per-profile (isolation comes from requireProfile) and every merge is either
// max/union (activity), LWW with tombstones (organization/bookmarks/shelf) or
// idempotent union (moments/presented). None of them can ever carry touch data.
export const MAX_STATS_DAYS = 800;
export const MAX_STATS_DAY_BOOKS = 500;
export const MAX_STATS_HOURLY_BOOKS = 500;
export const MAX_STATS_SESSIONS = 400;
export const MAX_STATS_BOOKS = 5000;
export const MAX_ACTIVITY_COMPLETIONS = 2000;
export const MAX_ORG_CATEGORIES = 300;
export const MAX_ORG_BOOK_CATEGORIES = 5000;
export const MAX_ORG_BLOCKED_TAGS = 500;
export const MAX_ORG_SERIES = 1000;
export const MAX_RECENT_SEARCHES = 20;
export const MAX_RECENT_SEARCH_CHARS = 120;
export const MAX_MOMENT_IDS = 4000;
export const MAX_MOMENTS = 800;
export const MAX_ILLUSTRATION_BOOKS = 2000;
export const MAX_ILLUSTRATION_PLACEMENTS = 500;
export const MAX_PREFS_BYTES = 192 * 1024;
export const MAX_PREFS_KEYS = 120;
export const MAX_PREFS_VALUE_BYTES = 48 * 1024;
export const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Positive integer environment override, clamped exactly like local-books.js. */
export function envInt(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

// P0-11: public-registration disk guard. CREATE_MAX_ATTEMPTS stops per-minute
// bursts; these two caps bound the whole server and each client IP per day.
export const MAX_PROFILES = envInt('MAX_PROFILES', 500, 1, 1_000_000);
export const CREATE_IP_DAILY_LIMIT = envInt('CREATE_IP_DAILY_LIMIT', 200, 1, 1_000_000);
export const CREATE_IP_DAY_MS = 24 * 60 * 60 * 1000;

export function methodNotAllowed(res, allow) {
  res.setHeader('allow', allow);
  return json(res, 405, { error: 'method not allowed' });
}

export function safeBookId(value) {
  const id = String(value ?? '').trim();
  return /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : null;
}

/**
 * Nicknames are stored trimmed. Control characters are stripped so a stored
 * nickname can never smuggle line breaks into the admin panel. Length is
 * counted per code point (a CJK character counts as one "字").
 */
export function cleanNickname(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

export function nicknameChars(value) {
  return Array.from(value).length;
}

export function nonNegativeInt(value, cap = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(Math.floor(number), cap);
}

export function nonNegativeNumber(value, cap = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(number, cap);
}

export function finiteTimestamp(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

export function dayKey(value) {
  const text = String(value ?? '').trim();
  return DAY_KEY_RE.test(text) ? text : null;
}

export function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Deterministic JSON used for idempotency checks (key order sorted). */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(',')}}`;
}

export function jsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

export function emptyStats() {
  return {
    totalSeconds: 0,
    totalTurns: 0,
    perBook: {},
    sessions: [],
    daily: {},
    hourlyByDay: {},
    statsSessions: [],
    bookMeta: {},
  };
}

export function charLength(value) {
  return Array.from(String(value ?? '')).length;
}

export function stripControlChars(value, { keepNewlines = false } = {}) {
  const pattern = keepNewlines
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
    : /[\u0000-\u001f\u007f]/g;
  return String(value ?? '').replace(pattern, '');
}

/** Mirrors the author app's normalizeBookTags so synced tags round-trip. */
export function normalizeLocalBookTags(value) {
  if (!Array.isArray(value)) return null;
  if (value.length > MAX_LOCAL_BOOK_TAGS) return null;
  const seen = new Set();
  const tags = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || charLength(raw) > MAX_LOCAL_BOOK_TAG_CHARS) return null;
    const folded = raw.replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    for (const part of folded.split(/[\s\u3000·,，、;；|/]+/)) {
      const tag = part.trim();
      if (!tag || LOCAL_BOOK_MARKERS.has(tag)) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
    }
  }
  if (tags.length > MAX_LOCAL_BOOK_TAGS) return null;
  return tags;
}

/**
 * One local-book metadata record for the profile sync domain. This domain only
 * stores metadata (no file bytes) and mirrors the author app's userMetadata
 * shape: { title, author, summary, tags?, category?, at }.
 */
export function normalizeLocalBookMeta(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = safeBookId(raw.id ?? raw.bookId ?? fallbackId);
  if (!id) return null;
  const at = Number(raw.at ?? raw.updatedAt);
  if (!Number.isFinite(at) || at < 0) return null;
  if (typeof raw.title !== 'string') return null;
  const title = stripControlChars(raw.title).replace(/\s+/g, ' ').trim();
  if (!title || charLength(title) > MAX_LOCAL_BOOK_TITLE) return null;
  const author = typeof raw.author === 'string' ? stripControlChars(raw.author).trim() : '';
  if (charLength(author) > MAX_LOCAL_BOOK_AUTHOR) return null;
  const summary = typeof raw.summary === 'string' ? stripControlChars(raw.summary, { keepNewlines: true }).trim() : '';
  if (charLength(summary) > MAX_LOCAL_BOOK_SUMMARY) return null;
  const meta = { id, title, author, summary, at: Math.floor(at) };
  if (raw.tags !== undefined) {
    const tags = normalizeLocalBookTags(raw.tags);
    if (!tags) return null;
    meta.tags = tags;
  }
  if (typeof raw.category === 'string') {
    const category = stripControlChars(raw.category).replace(/\s+/g, ' ').trim();
    if (charLength(category) > MAX_LOCAL_BOOK_CATEGORY) return null;
    meta.category = category;
  }
  return meta;
}

export function localBooksView(profile) {
  ensureProfile(profile);
  const books = [];
  for (const [id, raw] of Object.entries(profile.localBooks.books)) {
    const meta = normalizeLocalBookMeta(raw, id);
    if (meta) books.push(meta);
  }
  books.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || a.id.localeCompare(b.id));
  return { books, updatedAt: Number(profile.localBooks.updatedAt) || 0 };
}

/**
 * Idempotent LWW merge for the localBooks metadata domain. Repeating the same
 * payload is a no-op (merged=0) and does not bump updatedAt; an equal timestamp
 * with different content keeps the already stored record (deterministic).
 */
/** Accept array, `{books:[...]}`, `{books:{id:meta}}` or a plain id->meta map. */
export function localBookEntries(incoming) {
  if (Array.isArray(incoming)) return incoming;
  if (!incoming || typeof incoming !== 'object') return null;
  if (incoming.id !== undefined && incoming.title !== undefined) return [incoming];
  if (Array.isArray(incoming.books)) return incoming.books;
  const source =
    incoming.books && typeof incoming.books === 'object' && !Array.isArray(incoming.books)
      ? incoming.books
      : incoming;
  const entries = [];
  for (const [id, value] of Object.entries(source)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    entries.push(Object.prototype.hasOwnProperty.call(value, 'id') ? value : { ...value, id });
  }
  return entries;
}

export function mergeLocalBooks(profile, incoming, requestAt) {
  ensureProfile(profile);
  const entries = localBookEntries(incoming);
  if (!entries) return { applied: 0, changed: false, view: localBooksView(profile) };
  let applied = 0;
  let newestAt = Number(profile.localBooks.updatedAt) || 0;
  for (const raw of entries.slice(0, MAX_LOCAL_BOOK_META)) {
    const meta = normalizeLocalBookMeta(raw);
    if (!meta) continue;
    const existing = normalizeLocalBookMeta(profile.localBooks.books[meta.id], meta.id);
    if (existing) {
      const existingAt = Number(existing.at) || 0;
      if (meta.at <= existingAt) continue;
      // Older clients may omit optional fields: absence preserves the stored
      // value instead of clearing it (same contract as local updateMetadata).
      if (!Object.prototype.hasOwnProperty.call(meta, 'tags') && Object.prototype.hasOwnProperty.call(existing, 'tags')) {
        meta.tags = existing.tags;
      }
      if (
        !Object.prototype.hasOwnProperty.call(meta, 'category') &&
        Object.prototype.hasOwnProperty.call(existing, 'category')
      ) {
        meta.category = existing.category;
      }
      profile.localBooks.books[meta.id] = meta;
      applied += 1;
      newestAt = Math.max(newestAt, meta.at);
    } else {
      if (Object.keys(profile.localBooks.books).length >= MAX_LOCAL_BOOK_META) continue;
      profile.localBooks.books[meta.id] = meta;
      applied += 1;
      newestAt = Math.max(newestAt, meta.at);
    }
  }
  if (applied > 0) {
    profile.localBooks.updatedAt = Math.max(newestAt, Number(requestAt) || 0);
  }
  return { applied, changed: applied > 0, view: localBooksView(profile) };
}

export function ensureProfile(profile) {
  if (!profile || typeof profile !== 'object') return profile;
  if (!profile.progress || typeof profile.progress !== 'object' || Array.isArray(profile.progress)) {
    profile.progress = {};
  }
  if (!profile.bookmarks || typeof profile.bookmarks !== 'object' || Array.isArray(profile.bookmarks)) {
    profile.bookmarks = {};
  }
  if (!profile.stats || typeof profile.stats !== 'object' || Array.isArray(profile.stats)) {
    profile.stats = emptyStats();
  }
  profile.stats.totalSeconds = nonNegativeInt(profile.stats.totalSeconds);
  profile.stats.totalTurns = nonNegativeInt(profile.stats.totalTurns);
  if (!profile.stats.perBook || typeof profile.stats.perBook !== 'object' || Array.isArray(profile.stats.perBook)) {
    profile.stats.perBook = {};
  }
  if (!Array.isArray(profile.stats.sessions)) profile.stats.sessions = [];
  profile.stats.sessions = profile.stats.sessions
    .filter((sid) => typeof sid === 'string' && sid.length > 0)
    .slice(-MAX_RECENT_SESSIONS);
  // Phase 8.2 (P2-10): per-day / per-hour / session / book metadata used by the
  // stats and activity sync domains. Older profiles upgrade in place on read.
  if (!plainObject(profile.stats.daily)) profile.stats.daily = {};
  if (!plainObject(profile.stats.hourlyByDay)) profile.stats.hourlyByDay = {};
  if (!Array.isArray(profile.stats.statsSessions)) profile.stats.statsSessions = [];
  if (!plainObject(profile.stats.bookMeta)) profile.stats.bookMeta = {};
  if (!Number.isFinite(Number(profile.stats.updatedAt))) profile.stats.updatedAt = 0;
  profile.stats.statsSessions = profile.stats.statsSessions
    .filter((session) => plainObject(session) && typeof session.id === 'string' && session.id)
    .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0))
    .slice(-MAX_STATS_SESSIONS);
  if (!profile.shelf || typeof profile.shelf !== 'object' || Array.isArray(profile.shelf)) {
    profile.shelf = { ids: {}, removed: {}, updatedAt: 0 };
  }
  if (!profile.shelf.ids || typeof profile.shelf.ids !== 'object' || Array.isArray(profile.shelf.ids)) {
    profile.shelf.ids = {};
  }
  if (
    !profile.shelf.removed ||
    typeof profile.shelf.removed !== 'object' ||
    Array.isArray(profile.shelf.removed)
  ) {
    profile.shelf.removed = {};
  }
  if (!Number.isFinite(Number(profile.shelf.updatedAt))) profile.shelf.updatedAt = 0;
  if (!profile.history || typeof profile.history !== 'object' || Array.isArray(profile.history)) {
    profile.history = { items: [], updatedAt: 0 };
  }
  if (!Array.isArray(profile.history.items)) profile.history.items = [];
  profile.history.items = profile.history.items
    .filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.bookId === 'string' &&
        Number.isFinite(Number(item.visitedAt))
    )
    .sort((a, b) => (Number(b.visitedAt) || 0) - (Number(a.visitedAt) || 0))
    .slice(0, MAX_HISTORY_ITEMS);
  if (!Number.isFinite(Number(profile.history.updatedAt))) profile.history.updatedAt = 0;
  // Phase 6 lightweight sync domain: metadata only (never file bytes). Older
  // profiles missing this key are upgraded in place on read.
  if (!profile.localBooks || typeof profile.localBooks !== 'object' || Array.isArray(profile.localBooks)) {
    profile.localBooks = { books: {}, updatedAt: 0 };
  }
  if (
    !profile.localBooks.books ||
    typeof profile.localBooks.books !== 'object' ||
    Array.isArray(profile.localBooks.books)
  ) {
    profile.localBooks.books = {};
  }
  if (!Number.isFinite(Number(profile.localBooks.updatedAt))) profile.localBooks.updatedAt = 0;
  // P2-10 lightweight sync domains. All default to empty and are bounded.
  if (!plainObject(profile.activity)) profile.activity = { completions: {}, firstOpenedAt: 0, updatedAt: 0 };
  if (!plainObject(profile.activity.completions)) profile.activity.completions = {};
  if (!Number.isFinite(Number(profile.activity.updatedAt))) profile.activity.updatedAt = 0;
  if (!Number.isFinite(Number(profile.activity.firstOpenedAt))) profile.activity.firstOpenedAt = 0;
  if (!plainObject(profile.organization)) {
    profile.organization = {
      categories: [],
      bookCategories: {},
      blockedTags: {},
      series: {},
      recentSearches: [],
      updatedAt: 0,
    };
  }
  const org = profile.organization;
  if (!Array.isArray(org.categories)) org.categories = [];
  if (!plainObject(org.bookCategories)) org.bookCategories = {};
  if (!plainObject(org.blockedTags)) org.blockedTags = {};
  if (!plainObject(org.series)) org.series = {};
  if (!Array.isArray(org.recentSearches)) org.recentSearches = [];
  if (!Number.isFinite(Number(org.updatedAt))) org.updatedAt = 0;
  if (!plainObject(profile.moments)) profile.moments = { moments: {}, presented: {}, startedAt: 0, updatedAt: 0 };
  if (!plainObject(profile.moments.moments)) profile.moments.moments = {};
  if (!plainObject(profile.moments.presented)) profile.moments.presented = {};
  if (!Number.isFinite(Number(profile.moments.updatedAt))) profile.moments.updatedAt = 0;
  if (!plainObject(profile.illustrations)) profile.illustrations = { books: {}, updatedAt: 0 };
  if (!plainObject(profile.illustrations.books)) profile.illustrations.books = {};
  if (!Number.isFinite(Number(profile.illustrations.updatedAt))) profile.illustrations.updatedAt = 0;
  if (!plainObject(profile.prefs)) profile.prefs = { values: {}, updatedAt: 0 };
  if (!plainObject(profile.prefs.values)) profile.prefs.values = {};
  if (!Number.isFinite(Number(profile.prefs.updatedAt))) profile.prefs.updatedAt = 0;
  if (typeof profile.nickname !== 'string' || !profile.nickname) profile.nickname = '读者';
  if (!Number.isFinite(profile.createdAt)) profile.createdAt = Date.now();
  if (!Number.isFinite(profile.updatedAt)) profile.updatedAt = profile.createdAt;
  if (!Number.isFinite(profile.lastSeen)) profile.lastSeen = profile.updatedAt || profile.createdAt;
  return profile;
}

export function profileView(profile) {
  return {
    id: profile.id,
    nickname: profile.nickname,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    lastSeen: profile.lastSeen,
  };
}

export function statsView(profile) {
  ensureProfile(profile);
  const perBook = {};
  for (const [bookId, seconds] of Object.entries(profile.stats.perBook)) {
    const id = safeBookId(bookId);
    if (!id) continue;
    const value = nonNegativeInt(seconds);
    if (value > 0) perBook[id] = value;
  }
  return {
    totalSeconds: profile.stats.totalSeconds,
    totalTurns: profile.stats.totalTurns,
    perBook,
    // P2-10: the stats domain now also carries the per-day/per-book detail that
    // powers the five-tab statistics page on a second device.
    daily: cloneDaily(profile.stats.daily),
    hourlyByDay: cloneHourly(profile.stats.hourlyByDay),
    sessions: profile.stats.statsSessions.map((session) => ({ ...session })),
    bookMeta: cloneBookMeta(profile.stats.bookMeta),
  };
}

export function cloneDaily(daily) {
  const out = {};
  for (const [day, bucket] of Object.entries(daily || {})) {
    if (!dayKey(day) || !plainObject(bucket)) continue;
    const books = {};
    for (const [bookId, seconds] of Object.entries(plainObject(bucket.books) ? bucket.books : {})) {
      const id = safeBookId(bookId);
      const value = nonNegativeInt(seconds);
      if (id && value > 0) books[id] = value;
    }
    const row = {
      seconds: nonNegativeInt(bucket.seconds),
      turns: nonNegativeInt(bucket.turns),
      books,
    };
    const firstAt = finiteTimestamp(bucket.firstAt);
    const lastAt = finiteTimestamp(bucket.lastAt);
    if (firstAt) row.firstAt = firstAt;
    if (lastAt) row.lastAt = lastAt;
    out[day] = row;
  }
  return out;
}

export function cloneHourly(hourlyByDay) {
  const out = {};
  for (const [day, hours] of Object.entries(hourlyByDay || {})) {
    if (!dayKey(day) || !plainObject(hours)) continue;
    const dayOut = {};
    for (let hour = 0; hour < 24; hour += 1) {
      const bucket = hours[hour] ?? hours[String(hour)];
      if (!plainObject(bucket)) continue;
      const books = {};
      for (const [bookId, seconds] of Object.entries(bucket)) {
        const id = safeBookId(bookId);
        const value = nonNegativeInt(seconds);
        if (id && value > 0) books[id] = value;
      }
      if (Object.keys(books).length) dayOut[String(hour)] = books;
    }
    if (Object.keys(dayOut).length) out[day] = dayOut;
  }
  return out;
}

export function cloneBookMeta(bookMeta) {
  const out = {};
  for (const [bookId, raw] of Object.entries(bookMeta || {})) {
    const id = safeBookId(bookId);
    if (!id || !plainObject(raw)) continue;
    const meta = { firstOpenedAt: finiteTimestamp(raw.firstOpenedAt) };
    if (finiteTimestamp(raw.completedAt)) meta.completedAt = finiteTimestamp(raw.completedAt);
    if (Number.isFinite(Number(raw.maxProgress))) {
      meta.maxProgress = Math.max(0, Math.min(1, Number(raw.maxProgress)));
    }
    if (finiteTimestamp(raw.lastReadAt)) meta.lastReadAt = finiteTimestamp(raw.lastReadAt);
    out[id] = meta;
  }
  return out;
}

export function emptyOrganizationView() {
  return {
    categories: [],
    bookCategories: {},
    bookCategoriesUpdatedAt: {},
    blockedTags: [],
    removedBlockedTags: [],
    series: [],
    recentSearches: [],
    updatedAt: 0,
  };
}

export function organizationView(profile) {
  ensureProfile(profile);
  const org = profile.organization;
  const bookCategories = {};
  const bookCategoriesUpdatedAt = {};
  for (const [bookId, entry] of Object.entries(org.bookCategories)) {
    if (!plainObject(entry)) continue;
    const id = safeBookId(bookId);
    if (!id) continue;
    bookCategories[id] = String(entry.value ?? '');
    bookCategoriesUpdatedAt[id] = Number(entry.updatedAt) || 0;
  }
  const blockedTags = [];
  const removedBlockedTags = [];
  for (const [tag, entry] of Object.entries(org.blockedTags)) {
    if (!plainObject(entry)) continue;
    if (entry.removed === true) removedBlockedTags.push({ tag, updatedAt: Number(entry.updatedAt) || 0 });
    else blockedTags.push(tag);
  }
  blockedTags.sort((a, b) => a.localeCompare(b, 'zh'));
  removedBlockedTags.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return {
    categories: org.categories.map((category) => ({ ...category })),
    bookCategories,
    bookCategoriesUpdatedAt,
    blockedTags,
    removedBlockedTags,
    series: Object.values(org.series).map((entry) => ({ ...entry.data })),
    recentSearches: org.recentSearches.map((entry) => ({ ...entry })).sort((a, b) => (b.at || 0) - (a.at || 0)),
    updatedAt: Number(org.updatedAt) || 0,
  };
}

export function activityView(profile) {
  ensureProfile(profile);
  const completions = Object.entries(profile.activity.completions)
    .map(([bookId, snapshot]) => ({ bookId, ...snapshot }))
    .sort((a, b) => (Number(b.completedAt) || 0) - (Number(a.completedAt) || 0));
  let firstOpenedAt = Number(profile.activity.firstOpenedAt) || 0;
  for (const meta of Object.values(profile.stats.bookMeta)) {
    const at = finiteTimestamp(meta.firstOpenedAt);
    if (at && (!firstOpenedAt || at < firstOpenedAt)) firstOpenedAt = at;
  }
  return {
    daily: cloneDaily(profile.stats.daily),
    hourlyByDay: cloneHourly(profile.stats.hourlyByDay),
    sessions: profile.stats.statsSessions.map((session) => ({ ...session })),
    bookMeta: cloneBookMeta(profile.stats.bookMeta),
    firstOpenedAt,
    completions,
    updatedAt: Math.max(Number(profile.activity.updatedAt) || 0, Number(profile.stats.updatedAt) || 0),
  };
}

export function momentsView(profile) {
  ensureProfile(profile);
  return {
    moments: Object.fromEntries(Object.entries(profile.moments.moments).map(([id, moment]) => [id, { ...moment }])),
    presented: Object.keys(profile.moments.presented),
    startedAt: Number(profile.moments.startedAt) || 0,
    updatedAt: Number(profile.moments.updatedAt) || 0,
  };
}

export function illustrationsView(profile) {
  ensureProfile(profile);
  const books = {};
  for (const [bookId, bucket] of Object.entries(profile.illustrations.books)) {
    if (!plainObject(bucket)) continue;
    const placements = Object.values(plainObject(bucket.items) ? bucket.items : {})
      .filter((item) => plainObject(item) && item.removed !== true)
      .map((item) => ({ ...item }));
    const removed = Object.entries(plainObject(bucket.removed) ? bucket.removed : {}).map(([id, updatedAt]) => ({
      id,
      updatedAt: Number(updatedAt) || 0,
    }));
    if (placements.length || removed.length) books[bookId] = { placements, removed };
  }
  return { books, placements: flattenIllustrationPlacements(books), updatedAt: Number(profile.illustrations.updatedAt) || 0 };
}

export function flattenIllustrationPlacements(books) {
  const placements = {};
  for (const [bookId, bucket] of Object.entries(books)) {
    placements[bookId] = bucket.placements;
  }
  return placements;
}

export function prefsView(profile) {
  ensureProfile(profile);
  const prefs = {};
  const prefsAt = {};
  for (const [key, entry] of Object.entries(profile.prefs.values)) {
    if (!plainObject(entry)) continue;
    prefs[key] = entry.value;
    prefsAt[key] = Number(entry.updatedAt) || 0;
  }
  return { prefs, prefsAt, updatedAt: Number(profile.prefs.updatedAt) || 0 };
}

