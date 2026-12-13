/**
 * profile-sync.js — 同步客户端库（E-2 核心 + E-4 新身份/书架/历史）
 *
 * 封装 E-3 的 /api/profile* 契约（见 re/sc/agent-e3/API.md），不接 UI、
 * 不改阅读器原有 localStorage 逻辑。浏览器中通过 <script type="module"> 加载后
 * 使用 window.wkProfileSync；同时是标准 ES module，可被其它模块 import。
 *
 * E-4 新语义：
 *   - create(nickname)：POST /api/profile/create，服务端随机 6 位码只在响应出现一次。
 *   - claim(code, nickname)：昵称必填且必须与服务端完全一致，不再自动建号。
 *   - 书架：pullShelf / pushShelf / mergeShelf；本地 wk.syncState.shelf 保存上次
 *     快照（含每本书加入时间）与 removed 墓碑，本地改动节流推送、失败重试。
 *   - 历史：pullHistory / pushHistory / mergeHistory，只同步最近 60 条（与服务端/本机一致）。
 *   - 绑定后启动（init）会拉取并合并服务端书架/历史，然后回推。
 *
 * 事件（标准 EventTarget）：
 *   addEventListener('change',   (e) => e.detail)  // 绑定态 / 数据同步成功
 *   addEventListener('conflict', (e) => e.detail)  // 进度 LWW 被服务端拒绝
 *   addEventListener('error',    (e) => e.detail)  // { error, status, ... }
 *
 * 约定：
 *   - 所有请求 credentials: 'same-origin'。
 *   - 错误不吞：网络/非 2xx 统一派发 error 并 throw（Error 上带 error/status/body）。
 *   - 未绑定（guest）时所有 sync* 直接 no-op，不产生网络请求，书架/历史保持纯本地。
 *   - 本地阅读数据键沿用 store.js：wk.history / wk.anchors / wk.bookmarks /
 *     wk.stats / wk.shelfIds；同步快照写在 wk.syncState。
 *   - P6-L 新增私有本地书元数据同步域：GET/PUT /api/profile/local-books，
 *     只同步书名/作者/标签/系列/卷名/进度等元数据，**绝不含文件正文或封面二进制**；
 *     本地事实来源是 IndexedDB（wkLocalDB），wk.localBooks 只是镜像缓存。
 *     服务端未提供该接口（404/405/501）时明确标为 unsupported，不影响其它同步域。
 */

import { mergeLocalBookMetadata } from './local-db.js';

const API = '/api/profile';

const LS = {
  history: 'wk.history',
  anchors: 'wk.anchors',
  bookmarks: 'wk.bookmarks',
  stats: 'wk.stats',
  shelf: 'wk.shelfIds',
  syncState: 'wk.syncState',
  localBooks: 'wk.localBooks',
  // P2-10 lightweight domains.
  collections: 'wk.collections',
  series: 'wk.series',
  recentSearches: 'wk.recentSearches',
  moments: 'reading_moments_v1',
  illustrations: 'wk.illustrationPlacements',
  appPrefs: 'wk.appPrefs',
  reader: 'wk.settings',
  reportOptions: 'reading_report_options_v1',
  statsRange: 'reading_statistics_range_v1',
  statsView: 'reading_statistics_view_v1',
  quoteCard: 'reading_quote_card_v1',
  illustLayout: 'wk.illustrationLayoutV1',
  spread: 'wk.spread',
};

const SAFE_BOOK_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_SESSION_ID = 120;
// FIX-P0-09：必须与 server/profile-store.js 的 MAX_HISTORY_ITEMS(60) 和 store.js
// recordHistory 的 `slice(0, 60)` 完全一致。旧值 10 会把服务端 60 条与本机 wk.history
// 一起硬截回 10 条（每次 merge/adopt 都在丢历史）。
const MAX_SYNC_HISTORY = 60;
const SHELF_PUSH_DELAY_MS = 450;
const HISTORY_PUSH_DELAY_MS = 900;
const PUSH_RETRIES = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function nonNegativeInt(value, cap = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(Math.floor(number), cap);
}

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(1, number));
}

function sanitizeSecondsMap(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [bookId, seconds] of Object.entries(input)) {
    if (!SAFE_BOOK_ID.test(bookId)) continue;
    const value = nonNegativeInt(seconds);
    if (value > 0) out[bookId] = value;
  }
  return out;
}

function sanitizeStatsSnapshot(input) {
  const snapshot = isPlainObject(input) ? input : {};
  return {
    totalSeconds: nonNegativeInt(snapshot.totalSeconds),
    totalTurns: nonNegativeInt(snapshot.totalTurns),
    bookSeconds: sanitizeSecondsMap(snapshot.bookSeconds),
  };
}

function cloneStatsSnapshot(snapshot) {
  return sanitizeStatsSnapshot(snapshot);
}

/* ---------------- P2-10: stats detail + domain sanitizers ---------------- */

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDayKey(value) {
  return typeof value === 'string' && DAY_KEY_RE.test(value);
}

function sanitizeDaily(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [day, bucket] of Object.entries(input).slice(-800)) {
    if (!isDayKey(day) || !isPlainObject(bucket)) continue;
    const row = {
      seconds: nonNegativeInt(bucket.seconds),
      turns: nonNegativeInt(bucket.turns),
      books: sanitizeSecondsMap(bucket.books),
    };
    if (Number.isFinite(Number(bucket.firstAt)) && Number(bucket.firstAt) > 0)
      row.firstAt = nonNegativeInt(bucket.firstAt);
    if (Number.isFinite(Number(bucket.lastAt)) && Number(bucket.lastAt) > 0) row.lastAt = nonNegativeInt(bucket.lastAt);
    out[day] = row;
  }
  return out;
}

function sanitizeHourly(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [day, hours] of Object.entries(input).slice(-800)) {
    if (!isDayKey(day) || !isPlainObject(hours)) continue;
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

function sanitizeStatsSessions(input) {
  if (!Array.isArray(input)) return [];
  const byId = new Map();
  for (const raw of input.slice(-800)) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
    if (!id) continue;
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

function sanitizeBookMeta(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [bookId, raw] of Object.entries(input).slice(-5000)) {
    if (!SAFE_BOOK_ID.test(bookId) || !isPlainObject(raw)) continue;
    const meta = {};
    if (Number(raw.firstOpenedAt) > 0) meta.firstOpenedAt = nonNegativeInt(raw.firstOpenedAt);
    if (Number(raw.completedAt) > 0) meta.completedAt = nonNegativeInt(raw.completedAt);
    if (Number.isFinite(Number(raw.maxProgress))) meta.maxProgress = Math.max(0, Math.min(1, Number(raw.maxProgress)));
    if (Number(raw.lastReadAt) > 0) meta.lastReadAt = nonNegativeInt(raw.lastReadAt);
    out[bookId] = meta;
  }
  return out;
}

function sanitizeStatsDetail(input) {
  const snapshot = isPlainObject(input) ? input : {};
  return {
    daily: sanitizeDaily(snapshot.daily),
    hourlyByDay: sanitizeHourly(snapshot.hourlyByDay),
    sessions: sanitizeStatsSessions(snapshot.statsSessions ?? snapshot.sessions),
    bookMeta: sanitizeBookMeta(snapshot.bookMeta),
  };
}

function mergeDailyLocal(local, remote) {
  const out = sanitizeDaily(local);
  for (const [day, bucket] of Object.entries(sanitizeDaily(remote))) {
    const current = out[day] || { seconds: 0, turns: 0, books: {} };
    current.seconds = Math.max(current.seconds || 0, bucket.seconds || 0);
    current.turns = Math.max(current.turns || 0, bucket.turns || 0);
    current.books = { ...(current.books || {}) };
    for (const [bookId, seconds] of Object.entries(bucket.books || {})) {
      current.books[bookId] = Math.max(current.books[bookId] || 0, seconds);
    }
    const firstAt = Number(bucket.firstAt) || 0;
    if (firstAt && (!Number(current.firstAt) || firstAt < Number(current.firstAt))) current.firstAt = firstAt;
    const lastAt = Number(bucket.lastAt) || 0;
    if (lastAt > Number(current.lastAt || 0)) current.lastAt = lastAt;
    out[day] = current;
  }
  return out;
}

function mergeHourlyLocal(local, remote) {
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

function mergeSessionsLocal(local, remote) {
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

function mergeBookMetaLocal(local, remote) {
  const out = sanitizeBookMeta(local);
  for (const [bookId, meta] of Object.entries(sanitizeBookMeta(remote))) {
    const current = out[bookId] || {};
    if (meta.firstOpenedAt && (!current.firstOpenedAt || meta.firstOpenedAt < current.firstOpenedAt))
      current.firstOpenedAt = meta.firstOpenedAt;
    if (meta.completedAt && (!current.completedAt || meta.completedAt < current.completedAt))
      current.completedAt = meta.completedAt;
    current.maxProgress = Math.max(Number(current.maxProgress) || 0, Number(meta.maxProgress) || 0);
    if (meta.lastReadAt && meta.lastReadAt > (current.lastReadAt || 0)) current.lastReadAt = meta.lastReadAt;
    out[bookId] = current;
  }
  return out;
}

function stableStringify(value) {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (!isPlainObject(item)) return item;
      return Object.keys(item)
        .sort()
        .reduce((acc, key) => {
          acc[key] = item[key];
          return acc;
        }, {});
    });
  } catch {
    return '';
  }
}

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function makeSessionId() {
  const random = Math.random().toString(36).slice(2, 10);
  return `s_${Date.now().toString(36)}_${random}`;
}

function normalizePending(input) {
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

/* ------------------------- 书架 / 历史归一化 ------------------------- */

function shelfEntryId(raw) {
  const value = isPlainObject(raw) ? raw.id : raw;
  const text = typeof value === 'string' ? value.trim() : '';
  return SAFE_BOOK_ID.test(text) ? text : '';
}

function shelfEntriesFromMap(idMap, removedMap) {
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

function sanitizeHistoryRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const bookId = typeof raw.bookId === 'string' ? raw.bookId.trim() : '';
  if (!SAFE_BOOK_ID.test(bookId)) return null;
  const visitedAt = finiteNumber(raw.visitedAt, 0);
  if (visitedAt <= 0) return null;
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

/* ------------------------------------------------------------------ */
/* 主类                                                                */
/* ------------------------------------------------------------------ */

export class ProfileSync extends EventTarget {
  constructor(options = {}) {
    super();
    this._fetch = typeof options.fetch === 'function' ? options.fetch : (...args) => globalThis.fetch(...args);
    // storage 显式传入时（含 null）用它；否则每次访问时惰性取 localStorage，
    // 这样 Node 里 import 这个模块不会因为缺 localStorage 而炸。
    this._autoStorage = options.storage === undefined;
    this._storage = options.storage ?? null;
    this._bound = false;
    this._profile = null;
    this._stats = null;
    // E-2 UI 用的同步状态：idle / syncing / ok / offline / error / conflict
    this._status = 'idle';
    this._lastError = null;
    this._lastSyncedAt = 0;
    this._inflight = 0;
    // 书架 / 历史推送：节流定时器、进行中的 promise、飞行中再次改动标记。
    this._shelfPushTimer = 0;
    this._shelfPushPromise = null;
    this._shelfPushInFlight = null;
    this._shelfPushAgain = false;
    this._shelfLastResult = null;
    this._historyPushTimer = 0;
    this._historyPushPromise = null;
    this._historyPushInFlight = null;
    this._historyPushAgain = false;
    this._historyLastResult = null;
    this._librarySyncPromise = null;
    // P2-10: five lightweight domains (activity/organization/moments/
    // illustrations/prefs) share one debounced sync pass. `_lastRequests`
    // keeps a bounded, payload-key-only audit trail for CDP acceptance.
    this._lastRequests = [];
    this._domainSyncPromise = null;
    this._autoSyncTimer = 0;
    this._autoSyncStarted = false;
    this._domainFingerprints = {};
    this._lastDomainSync = null;
    this._pendingDomainPush = null;
  }

  get bound() {
    return this._bound;
  }

  get profile() {
    return this._profile;
  }

  get stats() {
    return this._stats;
  }

  get status() {
    return this._status;
  }

  get lastError() {
    return this._lastError;
  }

  get lastSyncedAt() {
    return this._lastSyncedAt;
  }

  get shelfLastResult() {
    return this._shelfLastResult;
  }

  get historyLastResult() {
    return this._historyLastResult;
  }

  /** P2-10: last extended-domain pass (activity/organization/moments/illustrations/prefs). */
  get lastDomainSync() {
    return this._lastDomainSync;
  }

  /** Bounded audit trail: method/path/payload keys only, never full private text. */
  get recentRequests() {
    return this._lastRequests.map((entry) => ({ ...entry }));
  }

  /** 绑定成功后缓存的码后 4 位（用于「我的」页展示；不参与认证）。 */
  get codeHint() {
    const hint = this._syncState().codeHint;
    return typeof hint === 'string' ? hint : '';
  }

  /**
   * 本机是否留有绑定痕迹（上次 claim 成功后写入 wk.syncState.profile）。
   * 游客页面据此跳过 /api/profile/me，避免必然的 401 在 console 里留网络错误；
   * 注意：Cookie 可能已过期，真正联网时仍以 me()/sync* 的结果为准。
   */
  hasCachedBinding() {
    const profile = this._syncState().profile;
    return Boolean(profile && typeof profile.id === 'string' && profile.id);
  }

  /* ------------------------------ 基础 ------------------------------ */

  _store() {
    if (!this._autoStorage) return this._storage;
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch {
      /* 隐私模式下访问 localStorage 可能抛错 */
    }
    return null;
  }

  _read(key, fallback) {
    const storage = this._store();
    if (!storage) return fallback;
    try {
      return parseJson(storage.getItem(key), fallback);
    } catch {
      return fallback;
    }
  }

  _write(key, value) {
    const storage = this._store();
    if (!storage) return false;
    try {
      storage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  _remove(key) {
    const storage = this._store();
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
  }

  _emit(type, detail) {
    let event;
    try {
      if (typeof CustomEvent === 'function') {
        event = new CustomEvent(type, { detail });
      } else {
        event = new Event(type);
        event.detail = detail;
      }
    } catch {
      event = new Event(type);
      try {
        event.detail = detail;
      } catch {
        /* ignore */
      }
    }
    try {
      this.dispatchEvent(event);
    } catch (error) {
      // 监听器自身抛错不应反向破坏同步流程；按浏览器习惯报出来。
      try {
        console.error('[profile-sync] event listener failed:', error);
      } catch {
        /* ignore */
      }
    }
  }

  _makeError(message, status, body, cause) {
    const error = new Error(message);
    error.name = 'ProfileSyncError';
    error.error = message;
    error.status = status;
    error.body = body ?? null;
    if (cause) error.cause = cause;
    return error;
  }

  _setStatus(status, detail = {}) {
    const previous = this._status;
    this._status = status;
    if (status === 'ok') this._lastSyncedAt = Date.now();
    if (status === 'offline' || status === 'error') {
      this._lastError = {
        message: detail.message || detail.error || '',
        status: Number(detail.status) || 0,
        at: Date.now(),
      };
    } else if (status === 'ok') {
      this._lastError = null;
    }
    if (status !== previous || detail.force) {
      this._emit('status', {
        status,
        previous,
        error: this._lastError,
        lastSyncedAt: this._lastSyncedAt,
        ...detail,
      });
    }
    return status;
  }

  _beginRequest() {
    this._inflight += 1;
    if (this._inflight === 1 && this._status !== 'conflict') this._setStatus('syncing');
  }

  _endRequest(failure) {
    this._inflight = Math.max(0, this._inflight - 1);
    if (this._inflight > 0) return;
    if (failure) {
      const offline = !failure.status || failure.status === 0;
      this._setStatus(offline ? 'offline' : 'error', {
        error: failure.message,
        status: failure.status || 0,
      });
    } else if (this._status !== 'conflict') {
      this._setStatus('ok');
    }
  }

  _setAuth(bound, profile, stats, { emit = true } = {}) {
    const previousBound = this._bound;
    const previousId = this._profile?.id || null;
    this._bound = Boolean(bound);
    this._profile = bound ? profile : null;
    this._stats = bound ? stats : null;
    const changed = this._bound !== previousBound || (this._bound && (this._profile?.id || null) !== previousId);
    if (changed && emit) {
      this._emit('change', { type: 'auth', bound: this._bound, profile: this._profile });
    }
    return changed;
  }

  async _request(path, options = {}) {
    this._beginRequest();
    let failure = null;
    try {
      return await this._requestInner(path, options);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this._endRequest(failure);
    }
  }

  async _requestInner(path, options = {}) {
    const { method = 'GET', body, keepalive = false, allowStatuses = null } = options;
    const init = {
      method,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (keepalive) init.keepalive = true;

    let response;
    try {
      response = await this._fetch(`${API}${path}`, init);
    } catch (cause) {
      const error = this._makeError(`网络请求失败：${cause?.message || cause}`, 0, null, cause);
      this._emit('error', { error: error.message, status: 0, path, cause });
      throw error;
    }

    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    this._trackRequest(path, method, body, response.status);
    if (!response.ok) {
      if (Array.isArray(allowStatuses) && allowStatuses.includes(response.status)) {
        return { ok: false, status: response.status, data };
      }
      // 会话过期：本地同步态降级为 guest，但错误照样上抛。
      if (response.status === 401) this._setAuth(false, null, null);
      const message =
        isPlainObject(data) && typeof data.error === 'string' && data.error ? data.error : `HTTP ${response.status}`;
      const error = this._makeError(message, response.status, data);
      this._emit('error', { error: message, status: response.status, path, body: data });
      throw error;
    }

    return { ok: true, status: response.status, data };
  }

  /**
   * P2-10 acceptance audit: record only method/path/field keys and counts.
   * The full body is never retained so private excerpts/quotes cannot leak
   * into the debug hook. `privacyLeak` guards the hard "no taps/touchMap" rule.
   */
  _trackRequest(path, method, body, status) {
    let bytes = 0;
    let leak = false;
    let text = '';
    if (body !== undefined) {
      try {
        text = JSON.stringify(body);
        bytes = text.length;
        leak = /"taps"|touchMap/.test(text);
      } catch {
        bytes = -1;
      }
    }
    const info = {
      path,
      method,
      status,
      at: Date.now(),
      bytes,
      bodyKeys: isPlainObject(body) ? Object.keys(body).slice(0, 40) : [],
      privacyLeak: leak,
    };
    if (isPlainObject(body?.daily)) info.dailyDays = Object.keys(body.daily).length;
    if (isPlainObject(body?.hourlyByDay)) info.hourlyDays = Object.keys(body.hourlyByDay).length;
    if (Array.isArray(body?.sessions)) info.sessions = body.sessions.length;
    if (isPlainObject(body?.bookMeta)) info.bookMetaBooks = Object.keys(body.bookMeta).length;
    if (Array.isArray(body?.bookmarks)) info.bookmarks = body.bookmarks.length;
    if (Array.isArray(body?.deletedIds)) info.deletedIds = body.deletedIds.length;
    if (Array.isArray(body?.shelfIds)) info.shelfIds = body.shelfIds.length;
    if (Array.isArray(body?.removed)) info.removed = body.removed.length;
    if (Array.isArray(body?.history)) info.historyItems = body.history.length;
    if (Array.isArray(body?.books)) info.books = body.books.length;
    if (isPlainObject(body?.momentIds) || isPlainObject(body?.moments))
      info.moments = Object.keys(body.moments || {}).length;
    if (Array.isArray(body?.presentedIds)) info.presented = body.presentedIds.length;
    if (isPlainObject(body?.prefs)) info.prefKeys = Object.keys(body.prefs).length;
    if (isPlainObject(body?.organization)) info.organizationKeys = Object.keys(body.organization).length;
    if (isPlainObject(body?.categories)) info.categories = body.categories.length;
    if (Array.isArray(body?.blockedTags)) info.blockedTags = body.blockedTags.length;
    this._lastRequests.push(info);
    if (this._lastRequests.length > 48) this._lastRequests.splice(0, this._lastRequests.length - 48);
    if (leak) {
      try {
        console.warn('[profile-sync] blocked touch data in', method, path);
      } catch {
        /* ignore */
      }
    }
    return info;
  }

  /* ---------------------------- 本地数据 ---------------------------- */

  _localHistory() {
    const value = this._read(LS.history, []);
    return Array.isArray(value) ? value : [];
  }

  _localAnchors() {
    const value = this._read(LS.anchors, {});
    return isPlainObject(value) ? value : {};
  }

  _localBookmarks() {
    const value = this._read(LS.bookmarks, []);
    return Array.isArray(value) ? value : [];
  }

  _localStats() {
    const empty = {
      totalSeconds: 0,
      totalTurns: 0,
      dailySeconds: {},
      hourlySeconds: new Array(24).fill(0),
      bookSeconds: {},
      taps: [],
    };
    const parsed = this._read(LS.stats, null);
    if (!isPlainObject(parsed)) return empty;
    return {
      ...empty,
      ...parsed,
      totalSeconds: nonNegativeInt(parsed.totalSeconds),
      totalTurns: nonNegativeInt(parsed.totalTurns),
      dailySeconds: isPlainObject(parsed.dailySeconds) ? { ...parsed.dailySeconds } : {},
      hourlySeconds:
        Array.isArray(parsed.hourlySeconds) && parsed.hourlySeconds.length === 24
          ? parsed.hourlySeconds.slice()
          : empty.hourlySeconds,
      bookSeconds: sanitizeSecondsMap(parsed.bookSeconds),
      taps: Array.isArray(parsed.taps) ? parsed.taps.slice() : [],
    };
  }

  _guestSnapshot() {
    return {
      history: this._localHistory(),
      anchors: this._localAnchors(),
      bookmarks: this._localBookmarks(),
      stats: this._localStats(),
      shelfIds: this._localShelfIds(),
    };
  }

  /** Per-day/per-hour/session/bookMeta detail (never contains taps/touchMap). */
  _localStatsDetail() {
    const raw = this._read(LS.stats, null);
    if (!isPlainObject(raw)) {
      return { daily: {}, hourlyByDay: {}, sessions: [], bookMeta: {} };
    }
    return sanitizeStatsDetail({
      daily: raw.daily,
      hourlyByDay: raw.hourlyByDay,
      statsSessions: raw.sessions,
      bookMeta: raw.bookMeta,
    });
  }

  /**
   * Merge the remote stats domain into `wk.stats`.
   * P2-10 detail (daily/hourlyByDay/sessions/bookMeta) and the Phase-6 totals
   * (totalSeconds/totalTurns/perBook) are both max-merged, so a second device
   * restores the whole stats domain without ever double counting. Adopting the
   * server totals also advances this device's sync baseline to the same amount,
   * otherwise the next session would report server-known seconds as a new delta.
   */
  _mergeStatsDetailIntoLocal(remote) {
    const raw = this._read(LS.stats, null);
    const current = isPlainObject(raw) ? raw : {};
    const local = sanitizeStatsDetail({
      daily: current.daily,
      hourlyByDay: current.hourlyByDay,
      statsSessions: current.sessions,
      bookMeta: current.bookMeta,
    });
    const next = {
      daily: mergeDailyLocal(local.daily, remote?.daily),
      hourlyByDay: mergeHourlyLocal(local.hourlyByDay, remote?.hourlyByDay),
      sessions: mergeSessionsLocal(local.sessions, remote?.sessions),
      bookMeta: mergeBookMetaLocal(local.bookMeta, remote?.bookMeta),
    };
    const hasTotals =
      remote &&
      (Number.isFinite(Number(remote.totalSeconds)) ||
        Number.isFinite(Number(remote.totalTurns)) ||
        isPlainObject(remote.perBook) ||
        isPlainObject(remote.bookSeconds));
    const currentTotals = this._localStats();
    const remoteBookSeconds = sanitizeSecondsMap(isPlainObject(remote?.perBook) ? remote.perBook : remote?.bookSeconds);
    const totals = {
      totalSeconds: Math.max(currentTotals.totalSeconds, nonNegativeInt(remote?.totalSeconds)),
      totalTurns: Math.max(currentTotals.totalTurns, nonNegativeInt(remote?.totalTurns)),
      bookSeconds: { ...currentTotals.bookSeconds },
    };
    for (const [bookId, seconds] of Object.entries(remoteBookSeconds)) {
      totals.bookSeconds[bookId] = Math.max(totals.bookSeconds[bookId] || 0, seconds);
    }
    const totalsChanged =
      hasTotals &&
      (totals.totalSeconds !== currentTotals.totalSeconds ||
        totals.totalTurns !== currentTotals.totalTurns ||
        stableStringify(totals.bookSeconds) !== stableStringify(currentTotals.bookSeconds));
    const changed = totalsChanged || stableStringify(local) !== stableStringify(next);
    if (changed) {
      const merged = {
        ...current,
        ...next,
        ...(hasTotals ? totals : {}),
      };
      // Hard privacy rule: never write taps/touchMap back into any stats shape.
      delete merged.taps;
      delete merged.touchMap;
      this._write(LS.stats, merged);
      // The baseline must never move past what the server already knows: adopt
      // the server-side amount, but keep any larger local unsynced baseline.
      if (hasTotals) {
        this._updateSyncState((state) => {
          const base = sanitizeStatsSnapshot(state.stats);
          const baseBooks = { ...base.bookSeconds };
          for (const [bookId, seconds] of Object.entries(remoteBookSeconds)) {
            baseBooks[bookId] = Math.max(baseBooks[bookId] || 0, seconds);
          }
          state.stats = {
            totalSeconds: Math.max(base.totalSeconds, nonNegativeInt(remote?.totalSeconds)),
            totalTurns: Math.max(base.totalTurns, nonNegativeInt(remote?.totalTurns)),
            bookSeconds: baseBooks,
          };
        });
      }
      this._emit('change', {
        type: 'stats-detail',
        source: 'merge',
        days: Object.keys(next.daily).length,
        totals: hasTotals,
      });
    }
    return { ...next, ...(hasTotals ? totals : {}), changed };
  }

  /** Totals + detail snapshot for the stats sync domain (idempotent max merge). */
  _statsPushSnapshot() {
    const detail = this._localStatsDetail();
    const totals = this._localStats();
    return {
      totalSeconds: totals.totalSeconds,
      totalTurns: totals.totalTurns,
      perBook: { ...totals.bookSeconds },
      daily: detail.daily,
      hourlyByDay: detail.hourlyByDay,
      sessions: detail.sessions,
      bookMeta: detail.bookMeta,
    };
  }

  /* ---------------------------- 本地书架 ---------------------------- */

  _localShelfIds() {
    const value = this._read(LS.shelf, []);
    if (!Array.isArray(value)) return [];
    const list = [];
    const seen = new Set();
    for (const raw of value) {
      const id = shelfEntryId(raw);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push(id);
    }
    return list;
  }

  _writeLocalShelfIds(ids) {
    const list = [];
    const seen = new Set();
    for (const raw of Array.isArray(ids) ? ids : []) {
      const id = shelfEntryId(raw);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push(id);
    }
    this._write(LS.shelf, list);
    return list;
  }

  /** 上次成功推送的书架快照（每本书加入时间 + 墓碑）。 */
  _shelfSnapshot() {
    const raw = this._syncState().shelf;
    const ids = [];
    const removed = [];
    const seen = new Set();
    for (const entry of Array.isArray(raw?.ids) ? raw.ids : []) {
      const id = shelfEntryId(entry);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push({ id, updatedAt: finiteNumber(isPlainObject(entry) ? entry.updatedAt : 0, 0) });
    }
    for (const entry of Array.isArray(raw?.removed) ? raw.removed : []) {
      const id = shelfEntryId(entry);
      if (!id) continue;
      const updatedAt = finiteNumber(isPlainObject(entry) ? entry.updatedAt : 0, 0);
      if (updatedAt <= 0) continue;
      removed.push({ id, updatedAt });
    }
    return { ids, removed, updatedAt: finiteNumber(raw?.updatedAt, 0) };
  }

  _writeShelfSnapshot(snapshot = {}) {
    const idMap = new Map();
    for (const entry of Array.isArray(snapshot.ids) ? snapshot.ids : []) {
      const id = shelfEntryId(entry);
      if (!id) continue;
      idMap.set(id, finiteNumber(isPlainObject(entry) ? entry.updatedAt : 0, 0));
    }
    const removedMap = new Map();
    for (const entry of Array.isArray(snapshot.removed) ? snapshot.removed : []) {
      const id = shelfEntryId(entry);
      const updatedAt = finiteNumber(isPlainObject(entry) ? entry.updatedAt : 0, 0);
      if (!id || updatedAt <= 0) continue;
      removedMap.set(id, updatedAt);
    }
    const clean = shelfEntriesFromMap(idMap, removedMap);
    this._updateSyncState((state) => {
      state.shelf = {
        ids: clean.ids,
        removed: clean.removed,
        updatedAt: finiteNumber(snapshot.updatedAt, Date.now()),
      };
    });
    return clean;
  }

  /**
   * 把「本地 wk.shelfIds 相对上次快照」的变化（新增/删除）折算成带时间的快照事件。
   * UI 的收藏/取消只需改 localStorage 再调 pushShelf，节流窗口内的多次操作会被
   * 一次性折算；同一次推送里删除总是携带 now 作为墓碑时间。
   */
  _collectShelfEvents(now = Date.now()) {
    const snapshot = this._shelfSnapshot();
    const localIds = this._localShelfIds();
    const localSet = new Set(localIds);
    const idMap = new Map(snapshot.ids.map((entry) => [entry.id, entry.updatedAt || 0]));
    const removedMap = new Map(snapshot.removed.map((entry) => [entry.id, entry.updatedAt || 0]));
    let changed = false;
    for (const id of localIds) {
      if (!idMap.has(id)) {
        idMap.set(id, now);
        if (removedMap.delete(id)) changed = true;
        changed = true;
      }
    }
    for (const id of [...idMap.keys()]) {
      if (localSet.has(id)) continue;
      idMap.delete(id);
      removedMap.set(id, now);
      changed = true;
    }
    if (changed) {
      this._writeShelfSnapshot({
        ids: [...idMap].map(([id, updatedAt]) => ({ id, updatedAt })),
        removed: [...removedMap].map(([id, updatedAt]) => ({ id, updatedAt })),
        updatedAt: now,
      });
    }
    return changed;
  }

  /**
   * 把服务端书架并入本地：服务端墓碑优先（时间不早于本地加入时间时生效），
   * 本地新增取并集；本地待推送的墓碑不会被旧服务端快照复活。合并结果写回
   * wk.shelfIds 与 wk.syncState.shelf，并返回合并后的本地视图。
   */
  mergeShelf(remote = {}) {
    const now = Date.now();
    this._collectShelfEvents(now);
    const snapshot = this._shelfSnapshot();
    const localIds = this._localShelfIds();
    const idMap = new Map(snapshot.ids.map((entry) => [entry.id, entry.updatedAt || 0]));
    const removedMap = new Map(snapshot.removed.map((entry) => [entry.id, entry.updatedAt || 0]));
    const remoteUpdatedAt = finiteNumber(remote?.updatedAt, 0);
    const remoteIds = Array.isArray(remote?.shelfIds) ? remote.shelfIds : [];
    const remoteRemoved = Array.isArray(remote?.removed) ? remote.removed : [];
    const remoteOrder = [];

    for (const raw of remoteIds) {
      const id = shelfEntryId(raw);
      if (id && !remoteOrder.includes(id)) remoteOrder.push(id);
    }

    // 1) 服务端墓碑：同一时间戳也以墓碑为准。
    for (const raw of remoteRemoved) {
      const id = shelfEntryId(raw);
      if (!id) continue;
      const at = finiteNumber(isPlainObject(raw) ? raw.updatedAt : 0, 0);
      if (at <= 0) continue;
      const addAt = Number(idMap.get(id)) || 0;
      const tombstoneAt = Number(removedMap.get(id)) || 0;
      if (at >= addAt) {
        idMap.delete(id);
        if (at > tombstoneAt) removedMap.set(id, at);
      }
    }

    // 2) 服务端有效书架：只做并集；本地尚未推送的墓碑仍优先，避免被旧快照复活。
    for (const id of remoteOrder) {
      if (idMap.has(id)) continue;
      if (Number(removedMap.get(id)) > 0) continue;
      idMap.set(id, remoteUpdatedAt || now);
    }

    const ordered = [];
    for (const id of localIds) {
      if (idMap.has(id) && !ordered.includes(id)) ordered.push(id);
    }
    for (const id of remoteOrder) {
      if (idMap.has(id) && !ordered.includes(id)) ordered.push(id);
    }
    for (const id of idMap.keys()) {
      if (!ordered.includes(id)) ordered.push(id);
    }

    const previousLocal = this._localShelfIds();
    const localChanged =
      previousLocal.length !== ordered.length || previousLocal.some((id, index) => id !== ordered[index]);
    this._writeLocalShelfIds(ordered);
    const clean = this._writeShelfSnapshot({
      ids: [...idMap].map(([id, updatedAt]) => ({ id, updatedAt })),
      removed: [...removedMap].map(([id, updatedAt]) => ({ id, updatedAt })),
      updatedAt: Math.max(snapshot.updatedAt, remoteUpdatedAt, now),
    });
    this._shelfLastResult = {
      at: now,
      count: ordered.length,
      removed: clean.removed.length,
      source: 'merge',
      updatedAt: finiteNumber(remote?.updatedAt, 0),
    };
    this._emit('change', {
      type: 'shelf',
      shelfIds: ordered,
      removed: clean.removed,
      updatedAt: finiteNumber(remote?.updatedAt, 0),
      source: 'merge',
      localChanged,
    });
    return {
      bound: this._bound,
      shelfIds: ordered,
      removed: clean.removed,
      updatedAt: finiteNumber(remote?.updatedAt, 0),
      localChanged,
    };
  }

  /* --------------------------- 同步快照 ---------------------------- */

  _syncState() {
    const value = this._read(LS.syncState, {});
    return isPlainObject(value) ? value : {};
  }

  _updateSyncState(mutator) {
    const state = this._syncState();
    mutator(state);
    state.updatedAt = Date.now();
    this._write(LS.syncState, state);
    return state;
  }

  _statsSnapshot() {
    return sanitizeStatsSnapshot(this._syncState().stats);
  }

  _cacheProfile(profile) {
    if (!profile?.id) return;
    this._updateSyncState((state) => {
      state.profile = { id: profile.id, nickname: profile.nickname || '' };
    });
  }

  _cacheCodeHint(code) {
    const text = String(code ?? '').trim();
    if (!/^\d{6}$/.test(text)) return;
    this._updateSyncState((state) => {
      state.codeHint = text.slice(-4);
    });
  }

  _resetStatsBaseline() {
    const local = this._localStats();
    this._updateSyncState((state) => {
      state.stats = {
        totalSeconds: local.totalSeconds,
        totalTurns: local.totalTurns,
        bookSeconds: { ...local.bookSeconds },
      };
      delete state.pending;
      delete state.lastStatsSession;
    });
  }

  /* -------------------------- 本机数据组装 -------------------------- */

  _bookmarkCfi(raw) {
    if (!isPlainObject(raw)) return '';
    const hasChapter = Number.isFinite(Number(raw.chapterIndex));
    const hasParagraph = Number.isFinite(Number(raw.paragraphIndex));
    if (!hasChapter && !hasParagraph) return '';
    const chapterIndex = nonNegativeInt(raw.chapterIndex);
    const paragraphIndex = nonNegativeInt(raw.paragraphIndex);
    const textOffset = nonNegativeInt(raw.textOffset);
    return `wk:${chapterIndex}:${paragraphIndex}:${textOffset}`;
  }

  _normalizeBookmark(raw) {
    if (!isPlainObject(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
    if (!id) return null;
    const createdAt = nonNegativeInt(raw.createdAt);
    let updatedAt = Number(raw.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) updatedAt = createdAt || 1;
    const bookmark = { id, updatedAt };
    const cfi = typeof raw.cfi === 'string' && raw.cfi ? raw.cfi.slice(0, 1000) : this._bookmarkCfi(raw);
    if (cfi) bookmark.cfi = cfi;
    // E-1 服务端白名单会保留完整书签字段：跨设备要能看到摘录/批注/归属书的定位，
    // 只发 title/label 会丢正文（store.js 本地形状 quote/note/style/bookId 等）。
    const bookId = typeof raw.bookId === 'string' ? raw.bookId.trim().slice(0, 120) : '';
    if (bookId) bookmark.bookId = bookId;
    else if (typeof raw.bookId === 'number' && Number.isFinite(raw.bookId)) bookmark.bookId = raw.bookId;
    if (typeof raw.bookTitle === 'string' && raw.bookTitle) bookmark.bookTitle = raw.bookTitle.slice(0, 300);
    if (typeof raw.chapterLabel === 'string' && raw.chapterLabel) {
      bookmark.chapterLabel = raw.chapterLabel.slice(0, 300);
    }
    const paragraphIndex = Number(raw.paragraphIndex);
    if (Number.isInteger(paragraphIndex) && paragraphIndex >= 0) bookmark.paragraphIndex = paragraphIndex;
    const textOffset = Number(raw.textOffset);
    if (Number.isInteger(textOffset) && textOffset >= 0) bookmark.textOffset = textOffset;
    if (typeof raw.quote === 'string') bookmark.quote = raw.quote.slice(0, 4000);
    if (typeof raw.note === 'string') bookmark.note = raw.note.slice(0, 4000);
    if (typeof raw.style === 'string') bookmark.style = raw.style.slice(0, 500);
    else if (typeof raw.style === 'number' && Number.isFinite(raw.style)) bookmark.style = raw.style;
    else if (typeof raw.style === 'boolean') bookmark.style = raw.style;
    // FIX-P0-10：与 server/profile-store.js normalizeBookmark 字段白名单逐项一致：
    //   category ≤ 30 字符、categoryAt / createdOffsetMinutes 原样透传、ranges ≤ 500 条。
    if (typeof raw.category === 'string') bookmark.category = raw.category.slice(0, 30);
    const categoryAt = Number(raw.categoryAt);
    if (Number.isInteger(categoryAt) && categoryAt >= 0) bookmark.categoryAt = categoryAt;
    const createdOffsetMinutes = Number(raw.createdOffsetMinutes);
    if (Number.isInteger(createdOffsetMinutes) && createdOffsetMinutes >= -840 && createdOffsetMinutes <= 840) {
      bookmark.createdOffsetMinutes = createdOffsetMinutes;
    }
    if (typeof raw.markStyle === 'string') bookmark.markStyle = raw.markStyle.slice(0, 40);
    if (typeof raw.markColor === 'string') bookmark.markColor = raw.markColor.slice(0, 40);
    if (Array.isArray(raw.ranges)) {
      bookmark.ranges = raw.ranges
        .filter(isPlainObject)
        .slice(0, 500)
        .map((range) => ({
          chapterId: Number.isFinite(Number(range.chapterId)) ? Number(range.chapterId) : 0,
          startParagraph: nonNegativeInt(range.startParagraph),
          startOffset: nonNegativeInt(range.startOffset),
          endParagraph: nonNegativeInt(range.endParagraph),
          endOffset: nonNegativeInt(range.endOffset),
          contentRevision: typeof range.contentRevision === 'string' ? range.contentRevision.slice(0, 80) : '',
        }));
    }
    const endOffset = Number(raw.endOffset);
    if (Number.isInteger(endOffset) && endOffset >= 0) bookmark.endOffset = endOffset;
    const title = raw.title || raw.bookTitle;
    if (typeof title === 'string' && title) bookmark.title = title.slice(0, 300);
    const label = raw.label || raw.chapterLabel || raw.quote;
    if (typeof label === 'string' && label) bookmark.label = label.slice(0, 300);
    const percent = Number(raw.percent);
    if (Number.isFinite(percent)) bookmark.percent = percent;
    const chapterIndex = Number(raw.chapterIndex);
    if (Number.isInteger(chapterIndex) && chapterIndex >= 0) bookmark.chapterIndex = chapterIndex;
    if (createdAt > 0) bookmark.createdAt = createdAt;
    if (raw.deleted === true) bookmark.deleted = true;
    return bookmark;
  }

  _buildMergePayload() {
    const history = this._localHistory();
    const anchors = this._localAnchors();

    // 同一本书可能有多条历史，只取最新一条的 percent 作为全书进度。
    const historyByBook = new Map();
    for (const entry of history) {
      if (!isPlainObject(entry) || typeof entry.bookId !== 'string') continue;
      const previous = historyByBook.get(entry.bookId);
      if (!previous || finiteNumber(entry.visitedAt) >= finiteNumber(previous.visitedAt)) {
        historyByBook.set(entry.bookId, entry);
      }
    }

    const progress = {};
    for (const [bookId, anchor] of Object.entries(anchors)) {
      if (!SAFE_BOOK_ID.test(bookId) || !isPlainObject(anchor)) continue;
      const chapterIndex = nonNegativeInt(anchor.chapterIndex);
      const paragraphIndex = nonNegativeInt(anchor.paragraphIndex);
      const textOffset = nonNegativeInt(anchor.textOffset);
      const cfi =
        typeof anchor.cfi === 'string' && anchor.cfi
          ? anchor.cfi.slice(0, 1000)
          : `wk:${chapterIndex}:${paragraphIndex}:${textOffset}`;
      const historyEntry = historyByBook.get(bookId);
      const percent = Number(historyEntry?.percent);
      const updatedAt = finiteNumber(anchor.updatedAt, finiteNumber(historyEntry?.visitedAt, 0));
      progress[bookId] = {
        cfi,
        percent: Number.isFinite(percent) ? clampPercent(percent) : 0,
        chapterIndex,
        updatedAt,
      };
    }

    const bookmarks = [];
    for (const raw of this._localBookmarks()) {
      const bookmark = this._normalizeBookmark(raw);
      if (bookmark && bookmark.deleted !== true) bookmarks.push(bookmark);
    }

    const localStats = this._localStats();
    const perBook = {};
    for (const [bookId, seconds] of Object.entries(localStats.bookSeconds)) {
      if (!SAFE_BOOK_ID.test(bookId)) continue;
      const value = nonNegativeInt(seconds);
      if (value > 0) perBook[bookId] = value;
    }

    return {
      progress,
      bookmarks: { bookmarks },
      stats: {
        totalSeconds: localStats.totalSeconds,
        totalTurns: localStats.totalTurns,
        perBook,
      },
    };
  }

  _hasMergeData(payload) {
    return (
      Object.keys(payload.progress).length > 0 ||
      payload.bookmarks.bookmarks.length > 0 ||
      payload.stats.totalSeconds > 0 ||
      payload.stats.totalTurns > 0 ||
      Object.keys(payload.stats.perBook).length > 0
    );
  }

  async _mergeLocalData() {
    const payload = this._buildMergePayload();
    if (!this._hasMergeData(payload)) {
      return { skipped: true, merged: { progress: 0, bookmarks: 0, stats: false } };
    }
    const result = await this._request('/merge', { method: 'POST', body: payload });
    return {
      skipped: false,
      merged: isPlainObject(result.data?.merged) ? result.data.merged : null,
    };
  }

  /* ---------------------------- 公共 API ---------------------------- */

  /**
   * 读取服务端绑定态，并附带本机 guest 数据（history/anchors/bookmarks/stats/shelfIds）。
   * 已绑定时在后台拉取并合并服务端书架/历史（不阻塞调用方）。
   * @returns {{bound:boolean, profile:object|null, stats:object|null, status:number, guest:object}}
   */
  async init() {
    const guest = this._guestSnapshot();
    const state = await this.me();
    if (state.bound) {
      this.startAutoSync();
      this._kickLibrarySync();
    }
    return { ...state, guest };
  }

  /**
   * GET /api/profile/me。401 视为 guest 状态返回，不抛错；其它错误照常上抛。
   */
  async me() {
    const result = await this._request('/me', { allowStatuses: [401] });
    if (result.status === 401) {
      this._setAuth(false, null, null);
      return { bound: false, profile: null, stats: null, status: 401 };
    }
    const profile = result.data?.profile || null;
    const stats = result.data?.stats || null;
    this._setAuth(true, profile, stats);
    return { bound: true, profile, stats, status: 200 };
  }

  /**
   * POST /api/profile/create {nickname}：服务端随机生成 6 位同步码，
   * 明文只在本次响应出现一次。成功即把本机绑定到新身份。
   *
   * @param {string} nickname 1–24 个字符（按码点计数）
   * @param {{mergeLocal?:boolean}} [options] 是否把本机旧进度/书签/统计/书架/历史并入
   * @returns {Promise<{profile:object, code:string, merged:object|null}>}
   */
  async create(nickname, options = {}) {
    const name = String(nickname ?? '').trim();
    const length = [...name].length;
    if (length < 1 || length > 24) {
      throw this._makeError('昵称需为 1–24 个字符', 400, null);
    }
    const mergeLocal = options.mergeLocal !== false;
    const result = await this._request('/create', { method: 'POST', body: { nickname: name } });
    const profile = result.data?.profile;
    const code = String(result.data?.code ?? '');
    if (!isPlainObject(profile) || typeof profile.id !== 'string' || !profile.id) {
      throw this._makeError('create 响应缺少 profile', 500, result.data);
    }
    if (!/^\d{6}$/.test(code)) {
      throw this._makeError('create 响应缺少 6 位同步码', 500, result.data);
    }

    this._setAuth(true, profile, null, { emit: false });
    this._cacheProfile(profile);
    this._updateSyncState((state) => {
      delete state.codeHint;
    });
    this._resetStatsBaseline();

    let merged = null;
    if (mergeLocal) {
      try {
        merged = await this._mergeLocalData();
      } catch (cause) {
        this._emit('change', { type: 'create', bound: true, profile: this._profile, merged: null });
        const error = this._makeError(
          `身份已创建，但合并本机数据失败：${cause?.message || cause}`,
          cause?.status ?? 0,
          cause?.body ?? null,
          cause
        );
        error.stage = 'merge';
        error.profile = profile;
        error.code = code;
        this._emit('error', { error: error.message, status: error.status, stage: 'merge', profile });
        throw error;
      }
    }

    const refreshed = await this.me().catch((cause) => {
      this._emit('change', { type: 'create', bound: true, profile: this._profile, merged });
      const error = this._makeError(
        `身份已创建，但刷新 profile 失败：${cause?.message || cause}`,
        cause?.status ?? 0,
        cause?.body ?? null,
        cause
      );
      error.stage = 'refresh';
      error.profile = profile;
      error.code = code;
      throw error;
    });
    if (!refreshed.bound) {
      const error = this._makeError('创建后 /api/profile/me 仍返回未绑定', 401, null);
      error.stage = 'refresh';
      error.profile = profile;
      error.code = code;
      throw error;
    }

    this._emit('change', {
      type: 'create',
      bound: true,
      profile: this._profile || profile,
      merged,
    });
    // 新身份创建后按复选框语义同步本机书架/历史：勾选则并入，未勾选则以服务端为准。
    this._kickLibrarySync({ ignoreLocal: !mergeLocal });
    return { profile: this._profile || profile, code, merged };
  }

  /** create 的语义化别名。 */
  createIdentity(nickname, options = {}) {
    return this.create(nickname, options);
  }

  /**
   * POST /api/profile/claim：昵称 + 6 位码必须与服务端保存值精确一致；不再自动建号。
   * 成功后按需把本机旧数据并入（POST /api/profile/merge + 书架/历史同步）。
   *
   * @param {string} code 6 位数字同步码
   * @param {string} nickname 创建该身份时的昵称（必填）
   * @param {{mergeLocal?:boolean}} [options]
   */
  async claim(code, nickname, options = {}) {
    const mergeLocal = options.mergeLocal !== false;
    const codeText = String(code ?? '').trim();
    if (!/^\d{6}$/.test(codeText)) {
      throw this._makeError('同步码必须是 6 位数字（允许前导 0）', 400, null);
    }
    const name = String(nickname ?? '').trim();
    const length = [...name].length;
    if (length < 1 || length > 24) {
      throw this._makeError('请输入创建该身份时的昵称', 400, null);
    }

    const result = await this._request('/claim', {
      method: 'POST',
      body: { code: codeText, nickname: name },
    });
    const profile = result.data?.profile;
    if (!isPlainObject(profile) || typeof profile.id !== 'string' || !profile.id) {
      throw this._makeError('claim 响应缺少 profile', 500, result.data);
    }
    const created = result.data?.created === true;

    // 先落到绑定态（不单独发 change），merge/me 完成后统一派发一次。
    this._setAuth(true, profile, null, { emit: false });
    this._cacheProfile(profile);
    this._cacheCodeHint(codeText);
    // 无论是否合并，claim 之后都把统计基线对齐到本机当前总量：
    // 旧数据不会在后续 syncStats 里被当成“增量”重复上报；合并失败时也不会双计。
    this._resetStatsBaseline();

    let merged = null;
    if (mergeLocal) {
      try {
        merged = await this._mergeLocalData();
      } catch (cause) {
        // 绑定已经生效；本机数据合并失败时保留绑定、照常报错，并让调用方仍能拿到 profile。
        this._emit('change', { type: 'claim', bound: true, profile: this._profile, created, merged: null });
        const error = this._makeError(
          `绑定成功，但合并本机数据失败：${cause?.message || cause}`,
          cause?.status ?? 0,
          cause?.body ?? null,
          cause
        );
        error.stage = 'merge';
        error.profile = profile;
        this._emit('error', { error: error.message, status: error.status, stage: 'merge', profile });
        throw error;
      }
    }

    const refreshed = await this.me().catch((cause) => {
      this._emit('change', { type: 'claim', bound: true, profile: this._profile, created, merged });
      const error = this._makeError(
        `绑定成功，但刷新 profile 失败：${cause?.message || cause}`,
        cause?.status ?? 0,
        cause?.body ?? null,
        cause
      );
      error.stage = 'refresh';
      error.profile = profile;
      throw error;
    });

    if (!refreshed.bound) {
      const error = this._makeError('绑定后 /api/profile/me 仍返回未绑定', 401, null);
      error.stage = 'refresh';
      error.profile = profile;
      throw error;
    }

    this._emit('change', {
      type: 'claim',
      bound: true,
      profile: this._profile || profile,
      created,
      merged,
    });
    // 绑定后按复选框语义同步本机书架/历史：勾选则并入，未勾选则采用服务端数据。
    this._kickLibrarySync({ ignoreLocal: !mergeLocal });
    return this._profile || profile;
  }

  /** POST /api/profile/logout，清本地绑定态（保留本机书库/阅读数据）。 */
  async logout() {
    this._setAuth(false, null, null);
    this._setStatus('idle');
    this._emit('change', { type: 'auth', bound: false, profile: null });
    await this._request('/logout', { method: 'POST' });
    this._setAuth(false, null, null);
    this._updateSyncState((state) => {
      delete state.profile;
      delete state.pending;
      delete state.lastStatsSession;
      delete state.codeHint;
      // 换绑另一个身份时，本地书架/历史应重新作为“本机数据”参与合并。
      delete state.shelf;
      delete state.history;
      delete state.organization;
      delete state.prefsAt;
    });
    clearTimeout(this._pendingDomainPush);
    this._pendingDomainPush = null;
    this._lastDomainSync = null;
    this._domainFingerprints = {};
    this._setStatus('idle');
    this._emit('change', { type: 'auth', bound: false, profile: null });
    return { ok: true };
  }

  /**
   * 手动同步一轮：先 POST /merge 推本机旧数据，再拉取服务端 progress/bookmarks/stats，
   * 并拉取/合并/回推书架与历史。用于「我的」页「立即同步」。
   */
  async syncNow(options = {}) {
    if (!this._bound) {
      const state = await this.me().catch(() => ({ bound: false }));
      if (!state.bound) return { bound: false, skipped: true };
    }
    let mergeError = null;
    let merged = null;
    if (options.merge !== false) {
      try {
        const outcome = await this._mergeLocalData();
        merged = outcome.merged;
      } catch (error) {
        // 合并失败不阻塞拉取；调用方可以从 mergeError 拿到原因。
        mergeError = error;
      }
    }
    const pulled = await this.pullAll();
    const localBookmarks = this.mergeServerBookmarks(pulled?.bookmarks || []);
    let library = null;
    let libraryError = null;
    try {
      library = await this.syncShelfAndHistory({ force: true });
    } catch (error) {
      libraryError = error;
    }
    // P6-L：私有本地书元数据域（不含正文）。服务端未实现时 supported=false，不影响整体同步。
    let localBooks = null;
    let localBooksError = null;
    try {
      localBooks = await this.syncLocalBooks();
    } catch (error) {
      localBooksError = error;
    }
    // P2-10: the five lightweight domains ride along on every manual sync.
    let domains = null;
    let domainsError = null;
    try {
      domains = await this.syncExtendedDomains({ reason: 'syncNow', force: true });
    } catch (error) {
      domainsError = error;
    }
    this._setStatus('ok');
    return {
      bound: true,
      merged,
      mergeError,
      progress: pulled?.progress || {},
      bookmarks: pulled?.bookmarks || [],
      localBookmarks,
      stats: pulled?.stats || null,
      shelf: library?.shelf || null,
      shelfIds: library?.shelfIds || this._localShelfIds(),
      history: library?.history || this._localHistoryForSync(),
      libraryError: libraryError || library?.shelfError || library?.historyError || null,
      localBooks,
      localBooksError,
      domains,
      domainsError,
    };
  }

  /** GET /api/profile/progress/:bookId（未绑定返回 progress:null，不产生请求）。 */
  async remoteProgress(bookId) {
    if (!this._bound) return { bound: false, progress: null };
    const id = String(bookId ?? '').trim();
    if (!SAFE_BOOK_ID.test(id)) throw this._makeError('bookId 格式不正确', 400, null);
    const result = await this._request(`/progress/${encodeURIComponent(id)}`);
    return { bound: true, progress: isPlainObject(result.data?.progress) ? result.data.progress : null };
  }

  /** GET /api/profile/bookmarks（未绑定返回空数组，不产生请求）。 */
  async remoteBookmarks() {
    if (!this._bound) return { bound: false, bookmarks: [] };
    const result = await this._request('/bookmarks');
    return {
      bound: true,
      bookmarks: Array.isArray(result.data?.bookmarks) ? result.data.bookmarks : [],
    };
  }

  /**
   * 把服务端书签并入本机 wk.bookmarks：同 id 取 updatedAt 更新的一方；
   * deleted:true 的墓碑从本机删除。返回合并后的本机数组。
   */
  mergeServerBookmarks(remoteList) {
    if (!Array.isArray(remoteList) || !remoteList.length) return this._localBookmarks();
    const stored = this._localBookmarks();
    const byId = new Map();
    for (const item of stored) {
      if (isPlainObject(item) && typeof item.id === 'string' && item.id) byId.set(item.id, item);
    }
    let changed = 0;
    for (const raw of remoteList) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      const remoteAt = Number(raw.updatedAt) || 0;
      if (raw.deleted === true) {
        if (byId.delete(raw.id)) changed += 1;
        continue;
      }
      const current = byId.get(raw.id);
      const currentAt = Number(current?.updatedAt) || Number(current?.createdAt) || 0;
      if (current && currentAt >= remoteAt) continue;
      const next = { ...raw };
      delete next.deleted;
      if (!next.updatedAt) next.updatedAt = remoteAt;
      byId.set(raw.id, next);
      changed += 1;
    }
    if (!changed) return stored;
    const merged = [...byId.values()].sort((left, right) => {
      const leftAt = Number(left?.updatedAt) || Number(left?.createdAt) || 0;
      const rightAt = Number(right?.updatedAt) || Number(right?.createdAt) || 0;
      return rightAt - leftAt;
    });
    this._write(LS.bookmarks, merged.slice(0, 1000));
    return merged.slice(0, 1000);
  }

  /** UI 处理完冲突后调用，把状态从 conflict 恢复为 ok。 */
  acknowledgeConflict() {
    if (this._status === 'conflict') this._setStatus('ok');
    return this._status;
  }

  /**
   * 并行拉取 progress/bookmarks/stats。
   * @returns {{progress:object, bookmarks:Array, stats:object|null}}
   */
  async pullAll() {
    if (!this._bound) return { bound: false, skipped: true };
    const [progressResult, bookmarksResult, statsResult] = await Promise.all([
      this._request('/progress'),
      this._request('/bookmarks'),
      this._request('/stats'),
    ]);
    const progress = isPlainObject(progressResult.data?.progress) ? progressResult.data.progress : {};
    const bookmarks = Array.isArray(bookmarksResult.data?.bookmarks) ? bookmarksResult.data.bookmarks : [];
    const stats = statsResult.data?.stats || null;
    this._stats = stats;
    if (stats) this._mergeStatsDetailIntoLocal(stats);
    this._emit('change', { type: 'pull', progress, bookmarks, stats });
    return { progress, bookmarks, stats };
  }

  /* --------------------------- 书架同步 API --------------------------- */

  /** GET /api/profile/shelf（未绑定直接返回空，不产生请求）。 */
  async pullShelf() {
    if (!this._bound) return { bound: false, shelfIds: [], removed: [], updatedAt: 0 };
    const result = await this._request('/shelf');
    const shelfIds = Array.isArray(result.data?.shelfIds) ? result.data.shelfIds : [];
    const removed = Array.isArray(result.data?.removed) ? result.data.removed : [];
    return {
      bound: true,
      shelfIds,
      removed,
      updatedAt: finiteNumber(result.data?.updatedAt, 0),
    };
  }

  /**
   * 推送本地书架（节流 + 失败重试）。
   * 默认 450ms 内合并多次调用；options.immediate=true 立即发送（「立即同步」/启动）。
   * 未绑定时 no-op，书架保持纯本地。
   */
  pushShelf(options = {}) {
    if (!this._bound) return Promise.resolve({ bound: false, skipped: true });
    this._collectShelfEvents();
    if (options.immediate === true) {
      clearTimeout(this._shelfPushTimer);
      this._shelfPushTimer = 0;
      this._shelfPushPromise = null;
      return this._runShelfPush(options);
    }
    if (this._shelfPushInFlight) {
      this._shelfPushAgain = true;
      return this._shelfPushInFlight;
    }
    if (this._shelfPushTimer) return this._shelfPushPromise;
    this._shelfPushPromise = new Promise((resolve, reject) => {
      this._shelfPushTimer = setTimeout(
        () => {
          this._shelfPushTimer = 0;
          this._runShelfPush().then(resolve, reject);
        },
        options.delay === undefined ? SHELF_PUSH_DELAY_MS : finiteNumber(options.delay, SHELF_PUSH_DELAY_MS)
      );
    });
    return this._shelfPushPromise;
  }

  async _runShelfPush(options = {}) {
    if (this._shelfPushInFlight) {
      this._shelfPushAgain = true;
      return this._shelfPushInFlight;
    }
    const run = (async () => {
      const sentLocal = this._localShelfIds();
      const snapshot = this._shelfSnapshot();
      const body = {
        shelfIds: snapshot.ids.map((entry) => ({ id: entry.id, updatedAt: entry.updatedAt || Date.now() })),
        removed: snapshot.removed.map((entry) => ({ id: entry.id, updatedAt: entry.updatedAt })),
        updatedAt: Date.now(),
      };
      let lastError = null;
      for (let attempt = 0; attempt < PUSH_RETRIES; attempt += 1) {
        try {
          const result = await this._request('/shelf', {
            method: 'PUT',
            body,
            keepalive: options.keepalive === true,
          });
          return {
            bound: true,
            ok: true,
            ...this._applyShelfView(result.data || {}, sentLocal),
          };
        } catch (error) {
          lastError = error;
          if ([400, 401, 410, 422].includes(Number(error?.status))) break;
          if (attempt < PUSH_RETRIES - 1) await sleep(500 * (attempt + 1));
        }
      }
      throw lastError || this._makeError('书架同步失败', 0, null);
    })();
    this._shelfPushInFlight = run;
    try {
      return await run;
    } finally {
      this._shelfPushInFlight = null;
      this._shelfPushPromise = null;
      if (this._shelfPushAgain) {
        this._shelfPushAgain = false;
        this.pushShelf({ delay: 120 }).catch(() => {});
      }
    }
  }

  /** 用 PUT 响应刷新本地书架；请求飞行期间的新改动会重放并再推一次。 */
  _applyShelfView(view = {}, sentLocal = null) {
    const now = Date.now();
    const previous = this._shelfSnapshot();
    const previousAt = new Map(previous.ids.map((entry) => [entry.id, entry.updatedAt || 0]));
    const viewIds = [];
    const viewRemoved = [];
    for (const raw of Array.isArray(view.shelfIds) ? view.shelfIds : []) {
      const id = shelfEntryId(raw);
      if (id && !viewIds.includes(id)) viewIds.push(id);
    }
    for (const raw of Array.isArray(view.removed) ? view.removed : []) {
      const id = shelfEntryId(raw);
      const updatedAt = finiteNumber(isPlainObject(raw) ? raw.updatedAt : 0, 0);
      if (id && updatedAt > 0) viewRemoved.push({ id, updatedAt });
    }

    const currentLocal = this._localShelfIds();
    const base = Array.isArray(sentLocal) ? sentLocal : currentLocal;
    const baseSet = new Set(base);
    const currentSet = new Set(currentLocal);
    const addedDuring = currentLocal.filter((id) => !baseSet.has(id));
    const removedDuring = base.filter((id) => !currentSet.has(id));

    const idMap = new Map();
    for (const id of viewIds) idMap.set(id, previousAt.get(id) ?? finiteNumber(view.updatedAt, now));
    const removedMap = new Map(viewRemoved.map((entry) => [entry.id, entry.updatedAt]));
    for (const id of addedDuring) {
      idMap.set(id, now);
      removedMap.delete(id);
    }
    for (const id of removedDuring) {
      idMap.delete(id);
      removedMap.set(id, now);
    }

    const ordered = [];
    for (const id of currentLocal) if (idMap.has(id) && !ordered.includes(id)) ordered.push(id);
    for (const id of idMap.keys()) if (!ordered.includes(id)) ordered.push(id);

    this._writeLocalShelfIds(ordered);
    const clean = this._writeShelfSnapshot({
      ids: [...idMap].map(([id, updatedAt]) => ({ id, updatedAt })),
      removed: [...removedMap].map(([id, updatedAt]) => ({ id, updatedAt })),
      updatedAt: Math.max(finiteNumber(view.updatedAt, now), now),
    });
    this._shelfLastResult = {
      at: now,
      count: ordered.length,
      removed: clean.removed.length,
      source: 'push',
      updatedAt: finiteNumber(view.updatedAt, 0),
    };
    if (addedDuring.length || removedDuring.length) this._shelfPushAgain = true;
    this._emit('change', {
      type: 'shelf',
      shelfIds: ordered,
      removed: clean.removed,
      updatedAt: finiteNumber(view.updatedAt, 0),
      source: 'push',
      localChanged: true,
    });
    return {
      shelfIds: ordered,
      removed: clean.removed,
      updatedAt: finiteNumber(view.updatedAt, 0),
      hasPending: addedDuring.length > 0 || removedDuring.length > 0,
    };
  }

  /* --------------------------- 历史同步 API --------------------------- */

  _localHistoryForSync() {
    const byBook = new Map();
    for (const raw of this._localHistory()) {
      const entry = sanitizeHistoryRecord(raw);
      if (!entry) continue;
      const previous = byBook.get(entry.bookId);
      if (!previous || entry.visitedAt > previous.visitedAt) byBook.set(entry.bookId, entry);
    }
    return [...byBook.values()].sort((left, right) => right.visitedAt - left.visitedAt).slice(0, MAX_SYNC_HISTORY);
  }

  /** GET /api/profile/history（只返回最近 60 条）。 */
  async pullHistory() {
    if (!this._bound) return { bound: false, history: [], updatedAt: 0 };
    const result = await this._request('/history');
    const history = [];
    for (const raw of Array.isArray(result.data?.history) ? result.data.history : []) {
      const entry = sanitizeHistoryRecord(raw);
      if (entry) history.push(entry);
    }
    return {
      bound: true,
      history: history.sort((left, right) => right.visitedAt - left.visitedAt).slice(0, MAX_SYNC_HISTORY),
      updatedAt: finiteNumber(result.data?.updatedAt, 0),
    };
  }

  /** 把服务端历史与本地按 bookId+visitedAt 合并，保留最近 60 条并写回 wk.history。 */
  mergeHistory(remote = {}) {
    const now = Date.now();
    const byBook = new Map(this._localHistoryForSync().map((entry) => [entry.bookId, entry]));
    for (const raw of Array.isArray(remote?.history) ? remote.history : []) {
      const entry = sanitizeHistoryRecord(raw);
      if (!entry) continue;
      const previous = byBook.get(entry.bookId);
      if (!previous || entry.visitedAt > previous.visitedAt) byBook.set(entry.bookId, entry);
    }
    const merged = [...byBook.values()]
      .sort((left, right) => right.visitedAt - left.visitedAt)
      .slice(0, MAX_SYNC_HISTORY);
    this._write(LS.history, merged);
    this._updateSyncState((state) => {
      state.history = {
        items: merged.map((entry) => ({ ...entry })),
        updatedAt: Math.max(finiteNumber(remote?.updatedAt, 0), now),
      };
    });
    this._historyLastResult = {
      at: now,
      count: merged.length,
      updatedAt: finiteNumber(remote?.updatedAt, 0),
      source: 'merge',
    };
    this._emit('change', { type: 'history', history: merged, source: 'merge' });
    return merged;
  }

  /** 推送最近 60 条历史（节流 + 重试）。recordHistory 后调用即可。 */
  pushHistory(options = {}) {
    if (!this._bound) return Promise.resolve({ bound: false, skipped: true });
    if (options.immediate === true) {
      clearTimeout(this._historyPushTimer);
      this._historyPushTimer = 0;
      this._historyPushPromise = null;
      return this._runHistoryPush(options);
    }
    if (this._historyPushInFlight) {
      this._historyPushAgain = true;
      return this._historyPushInFlight;
    }
    if (this._historyPushTimer) return this._historyPushPromise;
    this._historyPushPromise = new Promise((resolve, reject) => {
      this._historyPushTimer = setTimeout(
        () => {
          this._historyPushTimer = 0;
          this._runHistoryPush().then(resolve, reject);
        },
        options.delay === undefined ? HISTORY_PUSH_DELAY_MS : finiteNumber(options.delay, HISTORY_PUSH_DELAY_MS)
      );
    });
    return this._historyPushPromise;
  }

  /** 离页时立即冲刷积压的历史推送（可配合 keepalive）。 */
  flushHistoryPush(options = {}) {
    clearTimeout(this._historyPushTimer);
    this._historyPushTimer = 0;
    this._historyPushPromise = null;
    return this.pushHistory({ ...options, immediate: true });
  }

  async _runHistoryPush(options = {}) {
    if (this._historyPushInFlight) {
      this._historyPushAgain = true;
      return this._historyPushInFlight;
    }
    const run = (async () => {
      const sent = this._localHistoryForSync();
      const body = { history: sent, updatedAt: Date.now() };
      let lastError = null;
      for (let attempt = 0; attempt < PUSH_RETRIES; attempt += 1) {
        try {
          const result = await this._request('/history', {
            method: 'PUT',
            body,
            keepalive: options.keepalive === true,
          });
          return {
            bound: true,
            ok: true,
            ...this._applyHistoryView(result.data || {}, sent),
          };
        } catch (error) {
          lastError = error;
          if ([400, 401, 410, 422].includes(Number(error?.status))) break;
          if (attempt < PUSH_RETRIES - 1) await sleep(500 * (attempt + 1));
        }
      }
      throw lastError || this._makeError('历史同步失败', 0, null);
    })();
    this._historyPushInFlight = run;
    try {
      return await run;
    } finally {
      this._historyPushInFlight = null;
      this._historyPushPromise = null;
      if (this._historyPushAgain) {
        this._historyPushAgain = false;
        this.pushHistory({ delay: 120 }).catch(() => {});
      }
    }
  }

  _applyHistoryView(view = {}, sent = []) {
    const now = Date.now();
    const byBook = new Map();
    for (const raw of Array.isArray(view?.history) ? view.history : []) {
      const entry = sanitizeHistoryRecord(raw);
      if (entry) byBook.set(entry.bookId, entry);
    }
    const sentKey = JSON.stringify((sent || []).map((entry) => [entry.bookId, entry.visitedAt]));
    const current = this._localHistoryForSync();
    const currentKey = JSON.stringify(current.map((entry) => [entry.bookId, entry.visitedAt]));
    for (const entry of current) {
      const previous = byBook.get(entry.bookId);
      if (!previous || entry.visitedAt > previous.visitedAt) byBook.set(entry.bookId, entry);
    }
    const merged = [...byBook.values()]
      .sort((left, right) => right.visitedAt - left.visitedAt)
      .slice(0, MAX_SYNC_HISTORY);
    if (currentKey !== sentKey) this._historyPushAgain = true;
    this._write(LS.history, merged);
    this._updateSyncState((state) => {
      state.history = {
        items: merged.map((entry) => ({ ...entry })),
        updatedAt: Math.max(finiteNumber(view?.updatedAt, now), now),
      };
    });
    this._historyLastResult = {
      at: now,
      count: merged.length,
      updatedAt: finiteNumber(view?.updatedAt, 0),
      source: 'push',
    };
    this._emit('change', { type: 'history', history: merged, source: 'push' });
    return {
      history: merged,
      updatedAt: finiteNumber(view?.updatedAt, 0),
      hasPending: currentKey !== sentKey,
    };
  }

  /**
   * 启动 / 换绑后的书架 + 历史同步：拉取服务端 → 与本地合并 → 回推。
   * 未绑定时不请求；失败不抛出（返回 errors），由状态事件统一反馈。
   * options.ignoreLocal=true 用于「创建/绑定时不勾选并入本机旧数据」：
   * 以服务端为准重置本地书架/历史，不把本机旧数据推给新身份。
   */
  async syncShelfAndHistory(options = {}) {
    if (!this._bound) {
      const state = await this.me().catch(() => ({ bound: false }));
      if (!state?.bound) return { bound: false, skipped: true };
    }
    if (this._librarySyncPromise && options.force !== true) return this._librarySyncPromise;
    const run = (async () => {
      let shelfError = null;
      let historyError = null;
      let shelf = null;
      let history = null;
      const [remoteShelf, remoteHistory] = await Promise.all([
        this.pullShelf().catch((error) => {
          shelfError = error;
          return null;
        }),
        this.pullHistory().catch((error) => {
          historyError = error;
          return null;
        }),
      ]);

      if (options.ignoreLocal === true) {
        if (remoteShelf) shelf = this._adoptRemoteShelf(remoteShelf);
        if (remoteHistory) history = this._adoptRemoteHistory(remoteHistory);
        return {
          bound: true,
          shelf,
          history,
          shelfIds: shelf?.shelfIds || this._localShelfIds(),
          shelfError,
          historyError,
          adoptedRemote: true,
        };
      }

      if (remoteShelf) {
        shelf = this.mergeShelf(remoteShelf);
      }
      if (remoteHistory) {
        history = this.mergeHistory(remoteHistory);
      }
      const [pushedShelf, pushedHistory] = await Promise.all([
        this.pushShelf({ immediate: true }).catch((error) => {
          shelfError = shelfError || error;
          return null;
        }),
        this.pushHistory({ immediate: true }).catch((error) => {
          historyError = historyError || error;
          return null;
        }),
      ]);
      if (pushedShelf) shelf = pushedShelf;
      if (pushedHistory) history = pushedHistory;
      return {
        bound: true,
        shelf,
        history,
        shelfIds: shelf?.shelfIds || this._localShelfIds(),
        shelfError,
        historyError,
      };
    })();
    this._librarySyncPromise = run;
    try {
      return await run;
    } finally {
      if (this._librarySyncPromise === run) this._librarySyncPromise = null;
    }
  }

  /* --------------------- 私有本地书元数据同步域 --------------------- */

  /** 读取本机元数据：IndexedDB 与 wk.localBooks 镜像的并集（镜像可能是刚登录时拉到的）。 */
  async _collectLocalBooks() {
    const cached = this._read(LS.localBooks, null);
    const cachedList = Array.isArray(cached?.books) ? cached.books : Array.isArray(cached) ? cached : [];
    let idbList = null;
    try {
      if (
        typeof window !== 'undefined' &&
        window.wkLocalDB &&
        typeof window.wkLocalDB.metadataSnapshot === 'function'
      ) {
        const list = await window.wkLocalDB.metadataSnapshot();
        if (Array.isArray(list)) idbList = list;
      }
    } catch {
      /* IndexedDB 不可用时退回镜像 */
    }
    return mergeLocalBookMetadata(cachedList, idbList || []);
  }

  _localBooksCache(books) {
    const payload = { version: 1, updatedAt: Date.now(), books };
    this._write(LS.localBooks, payload);
    return payload;
  }

  /**
   * GET /api/profile/local-books → 合并进本机（LWW + 墓碑，幂等）。
   * 服务端尚未实现该域时返回 { supported:false, status }，不抛错、不影响其它同步域。
   */
  async pullLocalBooks() {
    if (!this._bound) return { bound: false, supported: false, skipped: true, books: [] };
    const result = await this._request('/local-books', { allowStatuses: [404, 405, 501] });
    if (!result.ok) {
      return {
        bound: true,
        supported: false,
        status: result.status,
        reason:
          isPlainObject(result.data) && typeof result.data.error === 'string'
            ? result.data.error
            : `HTTP ${result.status}`,
        books: [],
      };
    }
    const remote = Array.isArray(result.data?.books) ? result.data.books : [];
    const merged = mergeLocalBookMetadata(await this._collectLocalBooks(), remote);
    await this._applyLocalBooks(merged);
    return {
      bound: true,
      supported: true,
      remoteCount: remote.length,
      books: merged,
      updatedAt: finiteNumber(result.data?.updatedAt, 0),
    };
  }

  /** 把合并结果写回镜像缓存，并交给 IndexedDB 更新元数据（不创建正文）。 */
  async _applyLocalBooks(books) {
    const merged = mergeLocalBookMetadata([], books);
    this._localBooksCache(merged);
    this._updateSyncState((state) => {
      state.localBooks = { updatedAt: Date.now(), count: merged.length };
    });
    if (
      typeof window !== 'undefined' &&
      window.wkLocalDB &&
      typeof window.wkLocalDB.applyRemoteMetadata === 'function'
    ) {
      try {
        await window.wkLocalDB.applyRemoteMetadata(merged);
      } catch {
        /* IndexedDB 写入失败不回滚内存镜像：下次同步会重试 */
      }
    }
    this._emit('change', { type: 'local-books', count: merged.length, source: 'merge' });
    return merged;
  }

  /**
   * PUT /api/profile/local-books，推送本机元数据（含墓碑）。
   * 幂等：重复推送同一批记录不会改变服务端结果。
   */
  async pushLocalBooks(options = {}) {
    if (!this._bound) return { bound: false, supported: false, skipped: true };
    const books = await this._collectLocalBooks();
    const body = { version: 1, books, updatedAt: Date.now() };
    const result = await this._request('/local-books', {
      method: 'PUT',
      body,
      keepalive: options.keepalive === true,
      allowStatuses: [404, 405, 501],
    });
    if (!result.ok) {
      return {
        bound: true,
        supported: false,
        status: result.status,
        reason:
          isPlainObject(result.data) && typeof result.data.error === 'string'
            ? result.data.error
            : `HTTP ${result.status}`,
        pushed: 0,
      };
    }
    this._localBooksCache(books);
    this._updateSyncState((state) => {
      state.localBooks = { updatedAt: Date.now(), count: books.length, pushed: true };
    });
    this._emit('change', { type: 'local-books', count: books.length, source: 'push' });
    return {
      bound: true,
      supported: true,
      pushed: books.length,
      books: Array.isArray(result.data?.books) ? result.data.books : books,
    };
  }

  /**
   * 一轮完整的本地书元数据同步：先拉取合并，再回推合并视图。
   * 返回 { supported, pulled, pushed, books }；接口缺失时 supported=false。
   */
  async syncLocalBooks(options = {}) {
    if (!this._bound) return { bound: false, supported: false, skipped: true, books: [] };
    const pulled = await this.pullLocalBooks();
    if (!pulled.supported) {
      // 仍把本机元数据镜像写入 wk.localBooks，便于未绑定/旧服务端时本地使用。
      const local = await this._collectLocalBooks();
      this._localBooksCache(local);
      return {
        bound: true,
        supported: false,
        status: pulled.status,
        reason: pulled.reason,
        pulled: 0,
        pushed: 0,
        books: local,
      };
    }
    const pushed = await this.pushLocalBooks(options);
    return {
      bound: true,
      supported: pushed.supported !== false,
      pulled: pulled.remoteCount || 0,
      pushed: pushed.pushed || 0,
      books: pushed.books || pulled.books || [],
      status: pushed.supported === false ? pushed.status : 200,
    };
  }

  /** 合并远端元数据到本机镜像并写回 IndexedDB；纯本地调用用于测试/导入后。 */
  async mergeLocalBooks(remote = []) {
    const merged = mergeLocalBookMetadata(await this._collectLocalBooks(), remote);
    await this._applyLocalBooks(merged);
    return merged;
  }

  /** 不合并本机旧数据时：以服务端书架为准重置本地展示与快照。 */
  _adoptRemoteShelf(remote = {}) {
    const now = Date.now();
    const remoteIds = [];
    for (const raw of Array.isArray(remote.shelfIds) ? remote.shelfIds : []) {
      const id = shelfEntryId(raw);
      if (id && !remoteIds.includes(id)) remoteIds.push(id);
    }
    const removed = [];
    for (const raw of Array.isArray(remote.removed) ? remote.removed : []) {
      const id = shelfEntryId(raw);
      const updatedAt = finiteNumber(isPlainObject(raw) ? raw.updatedAt : 0, 0);
      if (id && updatedAt > 0) removed.push({ id, updatedAt });
    }
    const updatedAt = finiteNumber(remote.updatedAt, now);
    this._writeLocalShelfIds(remoteIds);
    const clean = this._writeShelfSnapshot({
      ids: remoteIds.map((id) => ({ id, updatedAt })),
      removed,
      updatedAt,
    });
    this._shelfLastResult = {
      at: now,
      count: remoteIds.length,
      removed: clean.removed.length,
      source: 'adopt',
      updatedAt,
    };
    this._emit('change', { type: 'shelf', shelfIds: remoteIds, removed: clean.removed, updatedAt, source: 'adopt' });
    return { bound: this._bound, shelfIds: remoteIds, removed: clean.removed, updatedAt };
  }

  /** 不合并本机旧数据时：以服务端最近 60 条历史为准重置本地。 */
  _adoptRemoteHistory(remote = {}) {
    const now = Date.now();
    const history = [];
    for (const raw of Array.isArray(remote.history) ? remote.history : []) {
      const entry = sanitizeHistoryRecord(raw);
      if (entry) history.push(entry);
    }
    history.sort((left, right) => right.visitedAt - left.visitedAt);
    const trimmed = history.slice(0, MAX_SYNC_HISTORY);
    this._write(LS.history, trimmed);
    const updatedAt = Math.max(finiteNumber(remote.updatedAt, 0), now);
    this._updateSyncState((state) => {
      state.history = { items: trimmed.map((entry) => ({ ...entry })), updatedAt };
    });
    this._historyLastResult = { at: now, count: trimmed.length, updatedAt, source: 'adopt' };
    this._emit('change', { type: 'history', history: trimmed, source: 'adopt' });
    return trimmed;
  }

  _kickLibrarySync(options = {}) {
    if (!this._bound) return null;
    // 本地书元数据域与书架/历史并行；接口缺失时 supported=false，不产生错误事件。
    this.syncLocalBooks().catch(() => null);
    this._kickExtendedSync({ reason: 'library', mergeLocal: options.ignoreLocal !== true });
    return this.syncShelfAndHistory(options).catch(() => null);
  }

  /* ------------------------------------------------------------------ */
  /* P2-10: activity / organization / moments / illustrations / prefs    */
  /* ------------------------------------------------------------------ */

  /** Local organized profile data (collections + blocked tags + series + searches). */
  _localOrganization() {
    const collections = this._read(LS.collections, {});
    const categories = Array.isArray(collections?.categories)
      ? collections.categories
          .filter((item) => isPlainObject(item) && typeof item.id === 'string' && item.id)
          .slice(0, 300)
          .map((item) => ({ id: item.id.slice(0, 60), name: String(item.name || item.id).slice(0, 60) }))
      : [];
    const bookCategories = {};
    if (isPlainObject(collections?.bookCategories)) {
      for (const [bookId, value] of Object.entries(collections.bookCategories).slice(0, 5000)) {
        if (!SAFE_BOOK_ID.test(bookId)) continue;
        const text = String(value ?? '')
          .trim()
          .slice(0, 60);
        if (text) bookCategories[bookId] = text;
      }
    }
    const blocked = new Set();
    for (const scope of ['discover', 'shelf', 'local']) {
      for (const tag of collections?.[scope]?.blockedTags || []) {
        const text = String(tag ?? '')
          .trim()
          .slice(0, 80);
        if (text) blocked.add(text);
      }
    }
    const seriesRaw = this._read(LS.series, []);
    const series = Array.isArray(seriesRaw)
      ? seriesRaw
          .filter((item) => isPlainObject(item) && typeof item.id === 'string' && item.id)
          .slice(0, 1000)
          .map((item) => ({ ...item }))
      : [];
    const recentRaw = this._read(LS.recentSearches, []);
    const recentSearches = [];
    for (const raw of Array.isArray(recentRaw) ? recentRaw : []) {
      const query = String(isPlainObject(raw) ? (raw.query ?? raw.text ?? '') : (raw ?? ''))
        .trim()
        .slice(0, 120);
      if (!query) continue;
      const at = nonNegativeInt(isPlainObject(raw) ? (raw.at ?? raw.updatedAt) : 0);
      recentSearches.push({ query, at: at || 1 });
    }
    recentSearches.sort((a, b) => (b.at || 0) - (a.at || 0));
    return {
      categories,
      bookCategories,
      blockedTags: [...blocked].sort((a, b) => a.localeCompare(b, 'zh')),
      series,
      recentSearches: recentSearches.slice(0, 20),
    };
  }

  /** Merge the server organization view into local storage (union + LWW). */
  _applyOrganizationLocal(remote = {}) {
    const now = Date.now();
    const state = this._syncState();
    const orgState = isPlainObject(state.organization) ? state.organization : {};
    const categoryAt = isPlainObject(orgState.categoryAt) ? orgState.categoryAt : {};
    const bookCategoryAt = isPlainObject(orgState.bookCategoryAt) ? orgState.bookCategoryAt : {};
    const seriesAt = isPlainObject(orgState.seriesAt) ? orgState.seriesAt : {};
    const blockedAt = isPlainObject(orgState.blockedAt) ? orgState.blockedAt : {};
    const local = this._localOrganization();
    const collections = this._read(LS.collections, {});
    const nextCollections = isPlainObject(collections) ? collections : {};

    // categories: union by id; remote fills missing ids.
    const categoryMap = new Map(local.categories.map((item) => [item.id, item]));
    for (const raw of Array.isArray(remote.categories) ? remote.categories : []) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string') continue;
      if (!categoryMap.has(raw.id))
        categoryMap.set(raw.id, { id: raw.id.slice(0, 60), name: String(raw.name || raw.id).slice(0, 60) });
    }
    nextCollections.categories = [...categoryMap.values()];

    // bookCategories: remote wins only when its updatedAt is newer than our push.
    const nextBookCategories = {
      ...(isPlainObject(nextCollections.bookCategories) ? nextCollections.bookCategories : {}),
    };
    const remoteBookAt = isPlainObject(remote.bookCategoriesUpdatedAt) ? remote.bookCategoriesUpdatedAt : {};
    for (const [bookId, value] of Object.entries(isPlainObject(remote.bookCategories) ? remote.bookCategories : {})) {
      if (!SAFE_BOOK_ID.test(bookId)) continue;
      const at = nonNegativeInt(remoteBookAt[bookId]);
      if (!nextBookCategories[bookId] || at > nonNegativeInt(bookCategoryAt[bookId])) {
        if (value) nextBookCategories[bookId] = value;
        else delete nextBookCategories[bookId];
      }
    }
    nextCollections.bookCategories = nextBookCategories;

    // blocked tags: union active tags, remote removals only win when newer.
    const blocked = new Set(local.blockedTags);
    for (const tag of Array.isArray(remote.blockedTags) ? remote.blockedTags : []) {
      const text = String(tag ?? '')
        .trim()
        .slice(0, 80);
      if (text) blocked.add(text);
    }
    for (const raw of Array.isArray(remote.removedBlockedTags) ? remote.removedBlockedTags : []) {
      const tag = String(isPlainObject(raw) ? raw.tag : (raw ?? ''))
        .trim()
        .slice(0, 80);
      if (!tag) continue;
      const at = nonNegativeInt(isPlainObject(raw) ? raw.updatedAt : 0);
      if (at > nonNegativeInt(blockedAt[tag])) blocked.delete(tag);
    }
    const blockedList = [...blocked].sort((a, b) => a.localeCompare(b, 'zh'));
    for (const scope of ['discover', 'shelf', 'local']) {
      if (!isPlainObject(nextCollections[scope])) nextCollections[scope] = {};
      nextCollections[scope].blockedTags = blockedList;
    }
    this._write(LS.collections, nextCollections);

    // series: union by id.
    const seriesRaw = this._read(LS.series, []);
    const seriesMap = new Map();
    for (const raw of Array.isArray(seriesRaw) ? seriesRaw : []) {
      if (isPlainObject(raw) && typeof raw.id === 'string' && raw.id) seriesMap.set(raw.id, raw);
    }
    for (const raw of Array.isArray(remote.series) ? remote.series : []) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      const existing = seriesMap.get(raw.id);
      const remoteAt = nonNegativeInt(raw.updatedAt);
      if (!existing || remoteAt > nonNegativeInt(seriesAt[raw.id])) seriesMap.set(raw.id, { ...raw });
    }
    this._write(LS.series, [...seriesMap.values()]);

    // recent searches: newest per query, cap 20.
    const searchMap = new Map();
    for (const entry of local.recentSearches) searchMap.set(entry.query, entry);
    for (const raw of Array.isArray(remote.recentSearches) ? remote.recentSearches : []) {
      const query = String(isPlainObject(raw) ? raw.query : (raw ?? ''))
        .trim()
        .slice(0, 120);
      if (!query) continue;
      const at = nonNegativeInt(isPlainObject(raw) ? raw.at : 0);
      const previous = searchMap.get(query);
      if (!previous || at > (previous.at || 0)) searchMap.set(query, { query, at: at || now });
    }
    const recentSearches = [...searchMap.values()].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 20);
    this._write(LS.recentSearches, recentSearches);

    return {
      ...local,
      categories: nextCollections.categories,
      bookCategories: nextBookCategories,
      blockedTags: blockedList,
      series: [...seriesMap.values()],
      recentSearches,
    };
  }

  async pullOrganization() {
    if (!this._bound) return { bound: false, skipped: true };
    const result = await this._request('/organization', { allowStatuses: [404, 405, 501] });
    if (!result.ok)
      return { bound: true, supported: false, status: result.status, organization: this._localOrganization() };
    const merged = this._applyOrganizationLocal(
      isPlainObject(result.data?.organization) ? result.data.organization : {}
    );
    return {
      bound: true,
      supported: true,
      organization: merged,
      updatedAt: nonNegativeInt(result.data?.organization?.updatedAt),
    };
  }

  /** PUT /api/profile/organization with blocked-tag tombstones for unblocked tags. */
  async pushOrganization(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const local = this._localOrganization();
    const state = this._syncState();
    const orgState = isPlainObject(state.organization) ? state.organization : {};
    const previousBlocked = Array.isArray(orgState.blocked) ? orgState.blocked : [];
    const now = Date.now();
    const removedBlockedTags = previousBlocked
      .filter((tag) => !local.blockedTags.includes(tag))
      .map((tag) => ({ tag, updatedAt: now }));
    const body = {
      categories: local.categories.map((item) => ({ ...item, updatedAt: now })),
      bookCategories: Object.fromEntries(
        Object.entries(local.bookCategories).map(([bookId, value]) => [bookId, { value, updatedAt: now }])
      ),
      blockedTags: local.blockedTags.map((tag) => ({ tag, updatedAt: now })),
      removedBlockedTags,
      series: local.series.map((item) => ({ ...item, updatedAt: now })),
      recentSearches: local.recentSearches.map((item) => ({ query: item.query, at: item.at || now })),
      updatedAt: now,
    };
    const result = await this._request('/organization', {
      method: 'PUT',
      body,
      keepalive: options.keepalive === true,
      allowStatuses: [404, 405, 501],
    });
    if (!result.ok) return { bound: true, supported: false, status: result.status, pushed: 0 };
    this._updateSyncState((current) => {
      current.organization = {
        blocked: local.blockedTags.slice(),
        bookCategories: { ...local.bookCategories },
        blockedAt: Object.fromEntries(local.blockedTags.map((tag) => [tag, now])),
        bookCategoryAt: Object.fromEntries(Object.keys(local.bookCategories).map((bookId) => [bookId, now])),
        seriesAt: Object.fromEntries(local.series.map((item) => [item.id, now])),
        pushedAt: now,
      };
    });
    return {
      bound: true,
      supported: true,
      pushed: local.categories.length,
      changed: result.data?.changed === true,
      organization: result.data?.organization || null,
    };
  }

  /* -------- moments -------- */

  _localMoments() {
    const raw = this._read(LS.moments, {});
    const moments = {};
    let presented = [];
    if (isPlainObject(raw?.moments)) {
      for (const [id, moment] of Object.entries(raw.moments).slice(0, 800)) {
        if (isPlainObject(moment)) moments[id] = { ...moment };
      }
    }
    if (Array.isArray(raw?.presented)) presented = raw.presented.filter((id) => typeof id === 'string');
    const startedAt = nonNegativeInt(raw?.startedAt);
    return { moments, presented, startedAt };
  }

  _applyMomentsLocal(remote = {}) {
    const raw = this._read(LS.moments, {});
    const local = this._localMoments();
    const moments = { ...local.moments };
    const remoteMoments = isPlainObject(remote.moments) ? remote.moments : {};
    for (const [id, moment] of Object.entries(remoteMoments)) {
      if (!isPlainObject(moment)) continue;
      const existing = moments[id];
      if (!existing) {
        moments[id] = { ...moment };
        continue;
      }
      if (moment.earnedAt && (!existing.earnedAt || moment.earnedAt < existing.earnedAt))
        existing.earnedAt = moment.earnedAt;
      if (moment.kind && !existing.kind) existing.kind = moment.kind;
      if (moment.value !== undefined && existing.value === undefined) existing.value = moment.value;
      if (isPlainObject(moment.completion))
        existing.completion = { ...(existing.completion || {}), ...moment.completion };
    }
    const presented = [
      ...new Set([
        ...local.presented,
        ...(Array.isArray(remote.presented) ? remote.presented.filter((id) => typeof id === 'string') : []),
      ]),
    ];
    const startedAt =
      [local.startedAt, nonNegativeInt(remote.startedAt)].filter((value) => value > 0).sort((a, b) => a - b)[0] || 0;
    const next = {
      ...(isPlainObject(raw) ? raw : {}),
      version: 1,
      startedAt: startedAt || null,
      moments,
      presented,
    };
    if (isPlainObject(raw?.prefs)) next.prefs = raw.prefs;
    this._write(LS.moments, next);
    return { moments, presented, startedAt };
  }

  async pullMoments() {
    if (!this._bound) return { bound: false, skipped: true };
    const result = await this._request('/moments', { allowStatuses: [404, 405, 501] });
    if (!result.ok) return { bound: true, supported: false, status: result.status, moments: this._localMoments() };
    const merged = this._applyMomentsLocal(isPlainObject(result.data?.moments) ? result.data.moments : {});
    this._emit('change', { type: 'moments', count: Object.keys(merged.moments).length, source: 'merge' });
    return { bound: true, supported: true, moments: merged };
  }

  async pushMoments(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const local = this._localMoments();
    const result = await this._request('/moments', {
      method: 'PUT',
      body: {
        moments: local.moments,
        presentedIds: local.presented,
        startedAt: local.startedAt || undefined,
        updatedAt: Date.now(),
      },
      keepalive: options.keepalive === true,
      allowStatuses: [404, 405, 501],
    });
    if (!result.ok) return { bound: true, supported: false, status: result.status, pushed: 0 };
    return {
      bound: true,
      supported: true,
      pushed: Object.keys(local.moments).length,
      changed: result.data?.changed === true,
    };
  }

  /* -------- illustrations -------- */

  _localIllustrations() {
    const raw = this._read(LS.illustrations, null);
    const books = {};
    const add = (bookId, bucket) => {
      if (!SAFE_BOOK_ID.test(bookId)) return;
      const placements = Array.isArray(bucket) ? bucket : Array.isArray(bucket?.placements) ? bucket.placements : [];
      const removed = Array.isArray(bucket?.removed) ? bucket.removed : [];
      const items = {};
      for (const item of placements) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id) continue;
        items[item.id] = { ...item, bookId, updatedAt: nonNegativeInt(item.updatedAt) || 1 };
      }
      const removals = {};
      for (const item of removed) {
        const id = typeof item === 'string' ? item : isPlainObject(item) ? String(item.id || '') : '';
        if (!id) continue;
        removals[id] = nonNegativeInt(isPlainObject(item) ? item.updatedAt : 0) || 1;
      }
      if (Object.keys(items).length || Object.keys(removals).length) books[bookId] = { items, removals };
    };
    if (isPlainObject(raw?.books)) {
      for (const [bookId, bucket] of Object.entries(raw.books)) add(bookId, bucket);
    } else if (isPlainObject(raw?.placements)) {
      for (const [bookId, bucket] of Object.entries(raw.placements)) add(bookId, bucket);
    }
    return books;
  }

  _applyIllustrationsLocal(remote = {}) {
    const local = this._localIllustrations();
    const remoteBooks = isPlainObject(remote.books)
      ? remote.books
      : isPlainObject(remote.placements)
        ? remote.placements
        : {};
    for (const [bookId, bucket] of Object.entries(remoteBooks)) {
      if (!SAFE_BOOK_ID.test(bookId)) continue;
      const target = local[bookId] || { items: {}, removals: {} };
      const placements = Array.isArray(bucket) ? bucket : Array.isArray(bucket?.placements) ? bucket.placements : [];
      for (const item of placements) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id) continue;
        const at = nonNegativeInt(item.updatedAt) || 1;
        if ((target.removals[item.id] || 0) && at <= target.removals[item.id]) continue;
        if ((target.items[item.id]?.updatedAt || 0) >= at) continue;
        target.items[item.id] = { ...item, bookId, updatedAt: at };
        delete target.removals[item.id];
      }
      for (const item of Array.isArray(bucket?.removed) ? bucket.removed : []) {
        const id = typeof item === 'string' ? item : isPlainObject(item) ? String(item.id || '') : '';
        if (!id) continue;
        const at = nonNegativeInt(isPlainObject(item) ? item.updatedAt : 0) || 1;
        if (at < (target.removals[id] || 0)) continue;
        target.removals[id] = at;
        delete target.items[id];
      }
      if (Object.keys(target.items).length || Object.keys(target.removals).length) local[bookId] = target;
    }
    const books = {};
    for (const [bookId, bucket] of Object.entries(local)) {
      books[bookId] = {
        placements: Object.values(bucket.items || {}),
        removed: Object.entries(bucket.removals || {}).map(([id, updatedAt]) => ({ id, updatedAt })),
      };
    }
    this._write(LS.illustrations, { version: 1, updatedAt: Date.now(), books });
    return { books };
  }

  async pullIllustrations() {
    if (!this._bound) return { bound: false, skipped: true };
    const result = await this._request('/illustrations', { allowStatuses: [404, 405, 501] });
    if (!result.ok)
      return {
        bound: true,
        supported: false,
        status: result.status,
        illustrations: { books: this._localIllustrations() },
      };
    const merged = this._applyIllustrationsLocal(
      isPlainObject(result.data?.illustrations) ? result.data.illustrations : {}
    );
    return { bound: true, supported: true, illustrations: merged };
  }

  async pushIllustrations(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const books = {};
    for (const [bookId, bucket] of Object.entries(this._localIllustrations())) {
      books[bookId] = {
        placements: Object.values(bucket.items || {}),
        removed: Object.entries(bucket.removals || {}).map(([id, updatedAt]) => ({ id, updatedAt })),
      };
    }
    const result = await this._request('/illustrations', {
      method: 'PUT',
      body: { books, updatedAt: Date.now() },
      keepalive: options.keepalive === true,
      allowStatuses: [404, 405, 501],
    });
    if (!result.ok) return { bound: true, supported: false, status: result.status, pushed: 0 };
    return { bound: true, supported: true, pushed: Object.keys(books).length, changed: result.data?.changed === true };
  }

  /* -------- activity -------- */

  _localActivity() {
    const detail = this._localStatsDetail();
    const meta = detail.bookMeta;
    const history = this._localHistoryForSync();
    const completions = [];
    let firstOpenedAt = 0;
    for (const [bookId, item] of Object.entries(meta)) {
      const first = nonNegativeInt(item.firstOpenedAt);
      if (first && (!firstOpenedAt || first < firstOpenedAt)) firstOpenedAt = first;
      const completedAt = nonNegativeInt(item.completedAt);
      if (!completedAt) continue;
      const historyItem = history.find((entry) => entry.bookId === bookId);
      completions.push({
        bookId,
        completedAt,
        ...(historyItem?.title ? { title: historyItem.title } : {}),
        ...(historyItem?.author ? { author: historyItem.author } : {}),
      });
    }
    return {
      daily: detail.daily,
      hourlyByDay: detail.hourlyByDay,
      sessions: detail.sessions,
      bookMeta: meta,
      firstOpenedAt,
      completions,
    };
  }

  /** GET /stats detail + PUT the full stats snapshot (no double-counted seconds). */
  async pullStatsDetail() {
    if (!this._bound) return { bound: false, skipped: true };
    const result = await this._request('/stats');
    const stats = result.data?.stats || null;
    if (stats) this._mergeStatsDetailIntoLocal(stats);
    return { bound: true, stats, detail: this._localStatsDetail() };
  }

  async pushStatsSnapshot(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const detail = this._statsPushSnapshot();
    const result = await this._request('/stats', {
      method: 'PUT',
      body: {
        // Zero-delta session id keeps a unique audit record while the snapshot
        // itself is max-merged by the server (retries can never double count).
        sessionId: `snap_${makeSessionId()}`,
        deltaSeconds: 0,
        deltaTurns: 0,
        perBookDelta: {},
        ...detail,
        updatedAt: Date.now(),
      },
      keepalive: options.keepalive === true,
    });
    if (result.data?.stats) this._mergeStatsDetailIntoLocal(result.data.stats);
    return {
      bound: true,
      pushed: Object.keys(detail.daily).length,
      snapshotMerged: result.data?.snapshotMerged === true,
    };
  }

  async pullActivity() {
    if (!this._bound) return { bound: false, skipped: true };
    const result = await this._request('/activity', { allowStatuses: [404, 405, 501] });
    if (!result.ok) return { bound: true, supported: false, status: result.status, activity: this._localActivity() };
    const activity = isPlainObject(result.data?.activity) ? result.data.activity : {};
    const merged = this._mergeStatsDetailIntoLocal({
      daily: activity.daily,
      hourlyByDay: activity.hourlyByDay,
      sessions: activity.sessions,
      bookMeta: activity.bookMeta,
    });
    const stored = this._read('wk.activity', {});
    const nextActivity = {
      ...(isPlainObject(stored) ? stored : {}),
      version: 1,
      firstOpenedAt:
        Math.min(
          ...[Number(stored?.firstOpenedAt) || 0, nonNegativeInt(activity.firstOpenedAt)].filter((value) => value > 0)
        ) || 0,
      completions: Array.isArray(activity.completions)
        ? activity.completions.slice(0, 2000)
        : stored?.completions || [],
      updatedAt: Date.now(),
    };
    this._write('wk.activity', nextActivity);
    return {
      bound: true,
      supported: true,
      activity: { ...this._localActivity(), ...nextActivity },
      merged,
    };
  }

  async pushActivity(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const local = this._localActivity();
    const stored = this._read('wk.activity', {});
    const completions =
      Array.isArray(stored?.completions) && stored.completions.length ? stored.completions : local.completions;
    const body = {
      daily: local.daily,
      hourlyByDay: local.hourlyByDay,
      sessions: local.sessions,
      bookMeta: local.bookMeta,
      firstOpenedAt: local.firstOpenedAt || undefined,
      completions,
      updatedAt: Date.now(),
    };
    const result = await this._request('/activity', {
      method: 'PUT',
      body,
      keepalive: options.keepalive === true,
      allowStatuses: [404, 405, 501],
    });
    if (!result.ok) return { bound: true, supported: false, status: result.status, pushed: 0 };
    return {
      bound: true,
      supported: true,
      pushed: Object.keys(local.daily).length,
      changed: result.data?.changed === true,
    };
  }

  /* -------- prefs -------- */

  _localPrefs() {
    const prefs = {};
    const appPrefs = this._read(LS.appPrefs, null);
    if (isPlainObject(appPrefs)) {
      // Hardware/effects prefs stay on-device; only reading/appearance/usage sync.
      prefs[LS.appPrefs] = {
        ...(isPlainObject(appPrefs.appearance) ? { appearance: appPrefs.appearance } : {}),
        ...(isPlainObject(appPrefs.usage) ? { usage: appPrefs.usage } : {}),
      };
    }
    for (const key of [LS.reader, LS.reportOptions, LS.statsRange, LS.statsView, LS.quoteCard, LS.illustLayout]) {
      const value = this._read(key, undefined);
      if (value !== undefined) prefs[key] = value;
    }
    const spread = this._read(LS.spread, null);
    if (spread !== null) prefs[LS.spread] = spread;
    return prefs;
  }

  _applyPrefsLocal(remote = {}) {
    const incoming = isPlainObject(remote.prefs) ? remote.prefs : {};
    const remoteAt = isPlainObject(remote.prefsAt) ? remote.prefsAt : {};
    const state = this._syncState();
    const pushed = isPlainObject(state.prefsPushed) ? state.prefsPushed : {};
    const appliedAt = isPlainObject(state.prefsAt) ? state.prefsAt : {};
    const currentAll = this._localPrefs();
    const applied = [];
    const skippedDirty = [];
    for (const [key, value] of Object.entries(incoming)) {
      const localValue = currentAll[key];
      const dirty = localValue !== undefined && stableStringify(localValue) !== stableStringify(pushed[key]);
      const at = nonNegativeInt(remoteAt[key]);
      if (dirty || (localValue !== undefined && at <= nonNegativeInt(appliedAt[key]))) {
        skippedDirty.push(key);
        continue;
      }
      if (key === LS.appPrefs) {
        const current = this._read(LS.appPrefs, null);
        const next = isPlainObject(current) ? { ...current } : {};
        if (isPlainObject(value?.appearance)) next.appearance = { ...(next.appearance || {}), ...value.appearance };
        if (isPlainObject(value?.usage)) next.usage = { ...(next.usage || {}), ...value.usage };
        this._write(LS.appPrefs, next);
      } else if (
        ![LS.reader, LS.reportOptions, LS.statsRange, LS.statsView, LS.quoteCard, LS.illustLayout, LS.spread].includes(
          key
        )
      ) {
        continue;
      } else {
        const current = this._read(key, undefined);
        if (key === LS.reader && isPlainObject(current) && isPlainObject(value)) {
          this._write(key, { ...current, ...value });
        } else if (key === LS.illustLayout && isPlainObject(current) && isPlainObject(value)) {
          this._write(key, { ...current, ...value });
        } else {
          this._write(key, value);
        }
      }
      appliedAt[key] = at;
      applied.push(key);
    }
    if (applied.length) {
      this._updateSyncState((current) => {
        current.prefsAt = {
          ...(isPlainObject(current.prefsAt) ? current.prefsAt : {}),
          ...Object.fromEntries(applied.map((key) => [key, appliedAt[key]])),
        };
      });
      this._emit('change', { type: 'prefs', keys: applied, skippedDirty, source: 'merge' });
    }
    return { prefs: this._localPrefs(), applied, skippedDirty };
  }

  async pullPrefs() {
    if (!this._bound) return { bound: false, skipped: true };
    const result = await this._request('/prefs', { allowStatuses: [404, 405, 501] });
    if (!result.ok) return { bound: true, supported: false, status: result.status, prefs: this._localPrefs() };
    const merged = this._applyPrefsLocal(isPlainObject(result.data?.prefs) ? result.data.prefs : {});
    return { bound: true, supported: true, ...merged };
  }

  async pushPrefs(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const prefs = this._localPrefs();
    const result = await this._request('/prefs', {
      method: 'PUT',
      body: { prefs, updatedAt: Date.now() },
      keepalive: options.keepalive === true,
      allowStatuses: [404, 405, 501],
    });
    if (!result.ok) return { bound: true, supported: false, status: result.status, pushed: 0 };
    const now = Date.now();
    this._updateSyncState((state) => {
      state.prefsPushed = JSON.parse(JSON.stringify(prefs));
      state.prefsAt = Object.fromEntries(Object.keys(prefs).map((key) => [key, now]));
    });
    return {
      bound: true,
      supported: true,
      pushed: Object.keys(prefs).length,
      changed: result.data?.changed === true,
      prefs,
    };
  }

  /* -------- orchestration -------- */

  _domainFingerprint() {
    return stableStringify({
      stats: this._localStatsDetail(),
      organization: this._localOrganization(),
      moments: this._localMoments(),
      illustrations: this._localIllustrations(),
      prefs: this._localPrefs(),
    });
  }

  /**
   * One pass over the five lightweight domains: pull → merge local → push.
   * Never throws; per-domain failures are collected in `lastDomainSync.errors`.
   */
  async syncExtendedDomains(options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    if (this._domainSyncPromise && options.force !== true) return this._domainSyncPromise;
    const run = (async () => {
      const at = Date.now();
      const errors = [];
      const domains = {};
      const runDomain = async (name, task) => {
        try {
          domains[name] = await task();
        } catch (error) {
          errors.push({ domain: name, error: error?.message || String(error), status: Number(error?.status) || 0 });
          domains[name] = { error: error?.message || String(error), status: Number(error?.status) || 0 };
        }
      };
      const pullOnly = options.pushOnly !== true ? false : true;
      await Promise.all([
        runDomain('bookmarks', async () => {
          const local = this._localBookmarks();
          if (!local.length) return { bound: true, pushed: 0, skipped: true };
          const result = await this.syncBookmarks(local, []);
          return { bound: true, supported: true, pushed: local.length, merged: result.merged };
        }),
        runDomain('stats', async () => {
          const pulled = await this.pullStatsDetail();
          if (!pullOnly) await this.pushStatsSnapshot({ keepalive: options.keepalive === true });
          return pulled;
        }),
        runDomain('activity', async () => {
          const pulled = await this.pullActivity();
          if (!pullOnly) await this.pushActivity({ keepalive: options.keepalive === true });
          return pulled;
        }),
        runDomain('organization', async () => {
          const pulled = await this.pullOrganization();
          if (!pullOnly) await this.pushOrganization({ keepalive: options.keepalive === true });
          return pulled;
        }),
        runDomain('moments', async () => {
          const pulled = await this.pullMoments();
          if (!pullOnly) await this.pushMoments({ keepalive: options.keepalive === true });
          return pulled;
        }),
        runDomain('illustrations', async () => {
          const pulled = await this.pullIllustrations();
          if (!pullOnly) await this.pushIllustrations({ keepalive: options.keepalive === true });
          return pulled;
        }),
        runDomain('prefs', async () => {
          const pulled = await this.pullPrefs();
          if (!pullOnly) await this.pushPrefs({ keepalive: options.keepalive === true });
          return pulled;
        }),
      ]);
      const leaks = this._lastRequests.filter((entry) => entry.privacyLeak).length;
      this._lastDomainSync = {
        at,
        reason: options.reason || 'manual',
        domains,
        errors,
        privacyLeak: leaks,
        requestPaths: this._lastRequests.slice(-12).map((entry) => `${entry.method} ${entry.path}`),
      };
      this._domainFingerprints.auto = this._domainFingerprint();
      this._emit('change', { type: 'domains', ...this._lastDomainSync });
      return this._lastDomainSync;
    })();
    this._domainSyncPromise = run;
    try {
      return await run;
    } finally {
      if (this._domainSyncPromise === run) this._domainSyncPromise = null;
    }
  }

  /** Debounced push after a local change (900ms). */
  _kickExtendedSync(options = {}) {
    if (!this._bound) return null;
    if (typeof setTimeout !== 'function') return null;
    clearTimeout(this._pendingDomainPush);
    this._pendingDomainPush = setTimeout(() => {
      this._pendingDomainPush = null;
      this.syncExtendedDomains({ reason: options.reason || 'debounced', ...options }).catch(() => null);
    }, 900);
    return this._pendingDomainPush;
  }

  /** Start the bound-session auto sync (fingerprint polling + pagehide flush). */
  startAutoSync() {
    if (this._autoSyncStarted || typeof window === 'undefined') return;
    this._autoSyncStarted = true;
    const tick = () => {
      if (!this._bound) return;
      const fingerprint = this._domainFingerprint();
      if (fingerprint === this._domainFingerprints.auto) return;
      this._domainFingerprints.auto = fingerprint;
      this.syncExtendedDomains({ reason: 'auto' }).catch(() => null);
    };
    this._autoSyncTimer = setInterval(tick, 12000);
    this._domainFingerprints.auto = this._domainFingerprint();
    const flush = () => {
      if (!this._bound) return;
      this.flushDomains();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush();
    });
    window.addEventListener('pagehide', flush);
  }

  /** Immediate push flush for pagehide / manual "sync now". */
  flushDomains() {
    if (!this._bound) return Promise.resolve({ bound: false, skipped: true });
    return this.syncExtendedDomains({ reason: 'flush', keepalive: true }).catch(() => null);
  }

  /**
   * PUT /api/profile/progress/:bookId（LWW）。
   * accepted:false 时派发 conflict 事件，并把服务端当前版本放在返回值里。
   */
  async syncProgress(bookId, progress = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const id = String(bookId ?? '').trim();
    if (!SAFE_BOOK_ID.test(id)) {
      throw this._makeError('bookId 格式不正确', 400, null);
    }
    const cfi = typeof progress.cfi === 'string' ? progress.cfi : '';
    if (!cfi) throw this._makeError('进度需要 cfi 字符串', 400, null);
    const updatedAt = finiteNumber(progress.updatedAt, Date.now());
    const body = {
      cfi: cfi.slice(0, 1000),
      percent: clampPercent(progress.percent),
      updatedAt,
    };
    const chapterIndex = Number(progress.chapterIndex);
    if (Number.isInteger(chapterIndex) && chapterIndex >= 0) body.chapterIndex = chapterIndex;
    if (typeof progress.deviceId === 'string' && progress.deviceId) {
      body.deviceId = progress.deviceId.slice(0, 120);
    }

    const result = await this._request(`/progress/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body,
      keepalive: true,
    });
    const accepted = result.data?.accepted === true;
    const serverProgress = result.data?.progress || null;
    if (!accepted) {
      this._setStatus('conflict', { bookId: id, server: serverProgress, local: body });
      this._emit('conflict', {
        type: 'progress',
        bookId: id,
        local: body,
        server: serverProgress,
      });
    } else {
      this._emit('change', { type: 'progress', bookId: id, progress: serverProgress || body, accepted: true });
    }
    return {
      ok: result.data?.ok !== false,
      accepted,
      bookId: id,
      progress: serverProgress,
    };
  }

  /**
   * PUT /api/profile/bookmarks：并集 + 墓碑。
   * bookmarks 接受本地 store.js 形状（bookTitle/chapterLabel/quote 等）或服务端形状。
   */
  async syncBookmarks(bookmarks = [], deletedIds = []) {
    if (!this._bound) return { bound: false, skipped: true };
    const incoming = [];
    for (const raw of Array.isArray(bookmarks) ? bookmarks : []) {
      const bookmark = this._normalizeBookmark(raw);
      if (bookmark && bookmark.deleted !== true) incoming.push(bookmark);
    }
    const deleted = [];
    for (const raw of Array.isArray(deletedIds) ? deletedIds : []) {
      const id = String(isPlainObject(raw) ? (raw.id ?? '') : (raw ?? '')).trim();
      if (SAFE_BOOK_ID.test(id)) deleted.push(id);
    }
    if (!incoming.length && !deleted.length) {
      return { ok: true, merged: 0, bookmarks: null, skipped: true };
    }

    const result = await this._request('/bookmarks', {
      method: 'PUT',
      body: { bookmarks: incoming, deletedIds: deleted },
    });
    const merged = nonNegativeInt(result.data?.merged);
    const list = Array.isArray(result.data?.bookmarks) ? result.data.bookmarks : [];
    this._emit('change', { type: 'bookmarks', merged, bookmarks: list });
    return { ok: result.data?.ok !== false, merged, bookmarks: list };
  }

  /**
   * PUT /api/profile/stats：sessionId 去重累加。
   * 成功后把本机统计快照推进到“上次基线 + 本次增量”，并清掉 pending。
   */
  async syncStats(delta = {}, options = {}) {
    if (!this._bound) return { bound: false, skipped: true };
    const sessionId = typeof delta.sessionId === 'string' ? delta.sessionId.trim().slice(0, MAX_SESSION_ID) : '';
    if (!sessionId) throw this._makeError('sessionId required', 400, null);
    const payload = {
      sessionId,
      deltaSeconds: nonNegativeInt(delta.deltaSeconds),
      deltaTurns: nonNegativeInt(delta.deltaTurns),
      perBookDelta: sanitizeSecondsMap(delta.perBookDelta),
      // P2-10: the stats domain also carries the per-day/per-book detail. The
      // server max-merges this snapshot, so a retry is idempotent and can never
      // double-count seconds.
      ...(options.includeSnapshot === false ? {} : this._statsPushSnapshot()),
    };

    const result = await this._request('/stats', {
      method: 'PUT',
      body: payload,
      keepalive: options.keepalive === true,
    });
    const applied = result.data?.applied === true;
    const snapshotMerged = result.data?.snapshotMerged === true;
    if (result.data?.stats) this._mergeStatsDetailIntoLocal(result.data.stats);

    const state = this._syncState();
    const pending = normalizePending(state.pending);
    const pendingMatches = Boolean(pending && pending.sessionId === sessionId);
    // 同一 sessionId 服务端可能已收过（applied:false）：只有本机也有对应 pending
    // 时才说明是“上次响应丢失后的重试”，可以安全推进快照；纯重复调用不再推进。
    const alreadyRecorded = state.lastStatsSession === sessionId;
    if (!alreadyRecorded && (applied || pendingMatches)) {
      const base = pendingMatches ? pending.baseline : this._statsSnapshot();
      const next = {
        totalSeconds: base.totalSeconds + payload.deltaSeconds,
        totalTurns: base.totalTurns + payload.deltaTurns,
        bookSeconds: { ...base.bookSeconds },
      };
      for (const [bookId, seconds] of Object.entries(payload.perBookDelta)) {
        next.bookSeconds[bookId] = (next.bookSeconds[bookId] || 0) + seconds;
      }
      this._updateSyncState((current) => {
        current.stats = next;
        current.lastStatsSession = sessionId;
        if (pendingMatches) delete current.pending;
      });
    } else if (pendingMatches && alreadyRecorded) {
      this._updateSyncState((current) => {
        delete current.pending;
      });
    }

    this._emit('change', { type: 'stats', applied, snapshotMerged, stats: result.data?.stats || null });
    return {
      ok: result.data?.ok !== false,
      applied,
      snapshotMerged,
      stats: result.data?.stats || null,
    };
  }

  /**
   * 读取本机 wk.stats 相对上次同步快照的增量；同一批增量在同步成功前复用同一个
   * sessionId，重试不会重复累加。未绑定或没有增量时返回 hasDelta:false。
   *
   * @returns {{sessionId:string|null, deltaSeconds:number, deltaTurns:number, perBookDelta:object, hasDelta:boolean, bound:boolean}}
   */
  markLocalStatsDelta() {
    if (!this._bound) {
      return {
        sessionId: null,
        deltaSeconds: 0,
        deltaTurns: 0,
        perBookDelta: {},
        hasDelta: false,
        bound: false,
      };
    }

    const state = this._syncState();
    let pending = normalizePending(state.pending);
    // 换了 profile 的 pending 不能带给新 profile。
    if (pending && pending.profileId && this._profile?.id && pending.profileId !== this._profile.id) {
      pending = null;
      this._updateSyncState((current) => {
        delete current.pending;
      });
    }
    if (pending) {
      return {
        sessionId: pending.sessionId,
        deltaSeconds: pending.deltaSeconds,
        deltaTurns: pending.deltaTurns,
        perBookDelta: { ...pending.perBookDelta },
        hasDelta: true,
        bound: true,
      };
    }

    const local = this._localStats();
    const snapshot = this._statsSnapshot();
    let baselineChanged = false;

    // 本地统计被清空/回退（换浏览器、清数据、删书）时把基线拉回本地值，
    // 避免之后读的时长永远小于过高的旧基线而同步不出去。
    if (local.totalSeconds < snapshot.totalSeconds) {
      snapshot.totalSeconds = local.totalSeconds;
      baselineChanged = true;
    }
    if (local.totalTurns < snapshot.totalTurns) {
      snapshot.totalTurns = local.totalTurns;
      baselineChanged = true;
    }
    for (const bookId of Object.keys(snapshot.bookSeconds)) {
      const localSeconds = local.bookSeconds[bookId] || 0;
      if (localSeconds < snapshot.bookSeconds[bookId]) {
        if (localSeconds > 0) snapshot.bookSeconds[bookId] = localSeconds;
        else delete snapshot.bookSeconds[bookId];
        baselineChanged = true;
      }
    }
    if (baselineChanged) {
      this._updateSyncState((current) => {
        current.stats = cloneStatsSnapshot(snapshot);
      });
    }

    const deltaSeconds = Math.max(0, local.totalSeconds - snapshot.totalSeconds);
    const deltaTurns = Math.max(0, local.totalTurns - snapshot.totalTurns);
    const perBookDelta = {};
    for (const [bookId, seconds] of Object.entries(local.bookSeconds)) {
      const baseline = snapshot.bookSeconds[bookId] || 0;
      if (seconds > baseline) perBookDelta[bookId] = seconds - baseline;
    }

    if (!deltaSeconds && !deltaTurns && !Object.keys(perBookDelta).length) {
      return {
        sessionId: null,
        deltaSeconds: 0,
        deltaTurns: 0,
        perBookDelta: {},
        hasDelta: false,
        bound: true,
      };
    }

    const nextPending = {
      sessionId: makeSessionId(),
      profileId: this._profile?.id || null,
      deltaSeconds,
      deltaTurns,
      perBookDelta,
      baseline: cloneStatsSnapshot(snapshot),
      createdAt: Date.now(),
    };
    this._updateSyncState((current) => {
      current.pending = nextPending;
    });
    return {
      sessionId: nextPending.sessionId,
      deltaSeconds: nextPending.deltaSeconds,
      deltaTurns: nextPending.deltaTurns,
      perBookDelta: { ...nextPending.perBookDelta },
      hasDelta: true,
      bound: true,
    };
  }
}

/** 浏览器全局单例（Node 里 import 不会创建 localStorage 依赖）。 */
export const profileSync = new ProfileSync();
export default profileSync;

if (typeof window !== 'undefined') {
  window.wkProfileSync = profileSync;
  // P2-10 acceptance hook: request audit + domain results, never full payloads.
  window.__wkProfileSyncDebug = {
    get lastRequests() {
      return profileSync.recentRequests;
    },
    get lastDomainSync() {
      return profileSync.lastDomainSync;
    },
    domains() {
      return {
        activity: profileSync._localActivity(),
        organization: profileSync._localOrganization(),
        moments: profileSync._localMoments(),
        illustrations: profileSync._localIllustrations(),
        prefs: profileSync._localPrefs(),
        stats: profileSync._localStatsDetail(),
      };
    },
    statsPayloadKeys() {
      const snapshot = profileSync._statsPushSnapshot();
      return {
        daily: Object.keys(snapshot.daily).length,
        hourlyByDay: Object.keys(snapshot.hourlyByDay).length,
        sessions: snapshot.sessions.length,
        bookMeta: Object.keys(snapshot.bookMeta).length,
        forbidden: /"taps"|touchMap/.test(JSON.stringify(snapshot)),
      };
    },
  };
}
