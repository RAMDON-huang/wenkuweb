// Profile sync conflict-resolution & merge helpers across progress, shelf, history, bookmarks, and 5 sync domains.
import {
  MAX_RECENT_SESSIONS,
  MAX_PER_SESSION_SECONDS,
  MAX_PROGRESS_BOOKS,
  MAX_BOOKMARKS,
  MAX_SHELF_ITEMS,
  MAX_SHELF_TOMBSTONES,
  MAX_HISTORY_ITEMS,
  MAX_STATS_DAYS,
  MAX_STATS_DAY_BOOKS,
  MAX_STATS_HOURLY_BOOKS,
  MAX_STATS_SESSIONS,
  MAX_STATS_BOOKS,
  MAX_ACTIVITY_COMPLETIONS,
  MAX_ORG_CATEGORIES,
  MAX_ORG_BOOK_CATEGORIES,
  MAX_ORG_BLOCKED_TAGS,
  MAX_ORG_SERIES,
  MAX_RECENT_SEARCHES,
  MAX_RECENT_SEARCH_CHARS,
  MAX_MOMENT_IDS,
  MAX_MOMENTS,
  MAX_ILLUSTRATION_BOOKS,
  MAX_ILLUSTRATION_PLACEMENTS,
  MAX_PREFS_BYTES,
  MAX_PREFS_KEYS,
  MAX_PREFS_VALUE_BYTES,
  safeBookId,
  nonNegativeInt,
  finiteTimestamp,
  dayKey,
  plainObject,
  stableJson,
  jsonBytes,
  stripControlChars,
  ensureProfile,
  prefsView,
} from './schema.js';

export function normalizeProgressRecord(raw, bookId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cfi = typeof raw.cfi === 'string' ? raw.cfi.slice(0, 1000) : '';
  if (!cfi) return null;
  const updatedAt = Number(raw.updatedAt);
  if (!Number.isFinite(updatedAt)) return null;
  const record = {
    bookId,
    cfi,
    percent: Number.isFinite(Number(raw.percent)) ? Number(raw.percent) : 0,
    updatedAt,
  };
  const chapterIndex = Number(raw.chapterIndex);
  if (Number.isInteger(chapterIndex) && chapterIndex >= 0) record.chapterIndex = chapterIndex;
  if (typeof raw.deviceId === 'string') record.deviceId = raw.deviceId.slice(0, 120);
  return record;
}

export function mergeProgressRecord(profile, bookId, raw) {
  const record = normalizeProgressRecord(raw, bookId);
  if (!record) return false;
  const existing = profile.progress[bookId];
  if (existing) {
    const existingAt = Number(existing.updatedAt);
    if (Number.isFinite(existingAt) && !(record.updatedAt > existingAt)) return false;
  }
  if (!existing && Object.keys(profile.progress).length >= MAX_PROGRESS_BOOKS) return false;
  profile.progress[bookId] = record;
  return true;
}

export const MAX_BOOKMARK_TEXT = 4000;
export const MAX_BOOKMARK_STYLE_BYTES = 2000;
export const MAX_BOOKMARK_RANGES = 500;
// 500 ranges of the reader-marks shape are roughly 55-90 KiB depending on the
// revision strings, so the old 16 KiB ceiling silently Drop-All'd legitimate
// large annotations. Keep a byte bound but make it fit the documented 500.
export const MAX_BOOKMARK_RANGES_BYTES = 128 * 1024;
export const MAX_BOOKMARK_RANGE_REVISION = 80;
export const BOOKMARK_MARK_STYLES = new Set(['underline', 'highlight', 'outline', 'none']);
export const BOOKMARK_MARK_COLORS = new Set(['ink', 'amber', 'mint', 'blue', 'rose', 'violet']);

export function normalizeBookmarkStyle(value) {
  if (typeof value === 'string') return value.slice(0, 500);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object') {
    try {
      const serialized = JSON.stringify(value);
      if (serialized && serialized.length <= MAX_BOOKMARK_STYLE_BYTES) return JSON.parse(serialized);
    } catch {
      /* unserializable style: drop only this extra field */
    }
  }
  return undefined;
}

/**
 * One cross-paragraph range in exactly the field set the client uses
 * (public/js/reader-marks.js + profile-sync.js `_normalizeBookmark`):
 * chapterId / startParagraph / startOffset / endParagraph / endOffset /
 * contentRevision. Unknown keys are dropped so a client cannot grow the
 * profile document through the ranges array.
 */
export function normalizeBookmarkRange(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const offset = (value) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 ? number : 0;
  };
  return {
    chapterId: offset(raw.chapterId),
    startParagraph: offset(raw.startParagraph),
    startOffset: offset(raw.startOffset),
    endParagraph: offset(raw.endParagraph),
    endOffset: offset(raw.endOffset),
    contentRevision:
      typeof raw.contentRevision === 'string' ? raw.contentRevision.slice(0, MAX_BOOKMARK_RANGE_REVISION) : '',
  };
}

/** Bounded, whitelisted copy for cross-paragraph character ranges (max 500). */
export function normalizeBookmarkRanges(value) {
  if (!Array.isArray(value)) return undefined;
  const ranges = [];
  for (const raw of value) {
    if (ranges.length >= MAX_BOOKMARK_RANGES) break;
    const range = normalizeBookmarkRange(raw);
    if (range) ranges.push(range);
  }
  try {
    if (JSON.stringify(ranges).length > MAX_BOOKMARK_RANGES_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return ranges;
}

export function normalizeBookmark(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
  if (!id) return null;
  const updatedAt = Number(raw.updatedAt);
  if (!Number.isFinite(updatedAt)) return null;
  const bookmark = { id, updatedAt };
  // Keep the full local bookmark shape: without bookId/bookTitle/chapterLabel
  // a bookmark cannot be attributed to a book after syncing to another device,
  // and quote/note/style are the excerpt/annotation payload itself.
  if (typeof raw.bookId === 'string' && raw.bookId.trim()) {
    bookmark.bookId = raw.bookId.trim().slice(0, 120);
  } else if (typeof raw.bookId === 'number' && Number.isFinite(raw.bookId)) {
    bookmark.bookId = raw.bookId;
  }
  if (typeof raw.bookTitle === 'string') bookmark.bookTitle = raw.bookTitle.slice(0, 300);
  if (typeof raw.chapterLabel === 'string') bookmark.chapterLabel = raw.chapterLabel.slice(0, 300);
  const paragraphIndex = Number(raw.paragraphIndex);
  if (Number.isInteger(paragraphIndex) && paragraphIndex >= 0) bookmark.paragraphIndex = paragraphIndex;
  const textOffset = Number(raw.textOffset);
  if (Number.isInteger(textOffset) && textOffset >= 0) bookmark.textOffset = textOffset;
  // P0-10: endOffset is sent by the client (bookmarkRangesOf falls back to it)
  // but was missing from this whitelist, so the fallback was always lost on sync.
  const endOffset = Number(raw.endOffset);
  if (Number.isInteger(endOffset) && endOffset >= 0) bookmark.endOffset = endOffset;
  if (typeof raw.quote === 'string') bookmark.quote = raw.quote.slice(0, MAX_BOOKMARK_TEXT);
  if (typeof raw.note === 'string') bookmark.note = raw.note.slice(0, MAX_BOOKMARK_TEXT);
  const style = normalizeBookmarkStyle(raw.style);
  if (style !== undefined) bookmark.style = style;
  // Phase 6 bookmark extras (spec 8.2): category + recording-zone offset and
  // the 4 mark styles / 6 palette colors plus cross-paragraph ranges.
  if (typeof raw.category === 'string') bookmark.category = raw.category.slice(0, 30);
  const categoryAt = Number(raw.categoryAt);
  if (Number.isInteger(categoryAt) && categoryAt >= 0) bookmark.categoryAt = categoryAt;
  const createdOffsetMinutes = Number(raw.createdOffsetMinutes);
  if (Number.isInteger(createdOffsetMinutes) && createdOffsetMinutes >= -840 && createdOffsetMinutes <= 840) {
    bookmark.createdOffsetMinutes = createdOffsetMinutes;
  }
  if (typeof raw.markStyle === 'string' && BOOKMARK_MARK_STYLES.has(raw.markStyle)) {
    bookmark.markStyle = raw.markStyle;
  }
  if (typeof raw.markColor === 'string' && BOOKMARK_MARK_COLORS.has(raw.markColor)) {
    bookmark.markColor = raw.markColor;
  }
  const ranges = normalizeBookmarkRanges(raw.ranges);
  if (ranges !== undefined) bookmark.ranges = ranges;
  if (typeof raw.cfi === 'string') bookmark.cfi = raw.cfi.slice(0, 1000);
  if (typeof raw.label === 'string') bookmark.label = raw.label.slice(0, 300);
  if (typeof raw.title === 'string') bookmark.title = raw.title.slice(0, 300);
  if (Number.isFinite(Number(raw.percent))) bookmark.percent = Number(raw.percent);
  const chapterIndex = Number(raw.chapterIndex);
  if (Number.isInteger(chapterIndex) && chapterIndex >= 0) bookmark.chapterIndex = chapterIndex;
  if (Number.isFinite(Number(raw.createdAt))) bookmark.createdAt = Number(raw.createdAt);
  if (raw.deleted === true) bookmark.deleted = true;
  return bookmark;
}

export function mergeBookmarkRecord(profile, bookmark) {
  const existing = profile.bookmarks[bookmark.id];
  if (existing) {
    const existingAt = Number(existing.updatedAt);
    if (Number.isFinite(existingAt) && !(bookmark.updatedAt > existingAt)) return false;
  }
  if (!existing && Object.keys(profile.bookmarks).length >= MAX_BOOKMARKS) return false;
  profile.bookmarks[bookmark.id] = bookmark;
  return true;
}

export function addTombstone(profile, id) {
  const existing = profile.bookmarks[id];
  if (existing?.deleted === true) return false;
  const updatedAt = Math.max(Date.now(), (Number(existing?.updatedAt) || 0) + 1);
  profile.bookmarks[id] = { id, updatedAt, deleted: true };
  return true;
}

export function bookmarksView(profile) {
  return Object.values(profile.bookmarks)
    .filter((bookmark) => bookmark && typeof bookmark.id === 'string')
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

/* ------------------------------ shelf sync ------------------------------ */

/** Active shelf ids, oldest addition first; tombstones never appear here. */
export function activeShelfIds(profile) {
  const ids = profile.shelf.ids;
  const removed = profile.shelf.removed;
  return Object.keys(ids)
    .filter((id) => {
      if (!safeBookId(id)) return false;
      const removedAt = Number(removed[id]);
      return !Number.isFinite(removedAt) || removedAt < (Number(ids[id]) || 0);
    })
    .sort((a, b) => (Number(ids[a]) || 0) - (Number(ids[b]) || 0) || a.localeCompare(b));
}

export function shelfRemovedView(profile) {
  return Object.entries(profile.shelf.removed)
    .filter(([id]) => Boolean(safeBookId(id)))
    .map(([id, updatedAt]) => ({ id, updatedAt: Number(updatedAt) }))
    .filter((item) => Number.isFinite(item.updatedAt))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function shelfView(profile) {
  ensureProfile(profile);
  return {
    shelfIds: activeShelfIds(profile),
    removed: shelfRemovedView(profile),
    updatedAt: Number(profile.shelf.updatedAt) || 0,
  };
}

export function pruneShelfTombstones(profile) {
  const entries = Object.entries(profile.shelf.removed);
  if (entries.length <= MAX_SHELF_TOMBSTONES) return;
  entries
    .sort((a, b) => (Number(a[1]) || 0) - (Number(b[1]) || 0))
    .slice(0, entries.length - MAX_SHELF_TOMBSTONES)
    .forEach(([id]) => delete profile.shelf.removed[id]);
}

/**
 * Per-book LWW shelf merge. Additions carry the request timestamp, removals
 * carry their own; tombstones win ties so a deletion cannot be resurrected by
 * a device that still has the book in its older snapshot.
 */
export function mergeShelf(profile, incomingIds, incomingRemoved, requestAt) {
  ensureProfile(profile);
  let changed = false;

  const adds = new Map();
  for (const raw of incomingIds) {
    let id = null;
    let at = requestAt;
    if (typeof raw === 'string') {
      id = safeBookId(raw);
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      id = safeBookId(raw.id);
      const value = Number(raw.updatedAt);
      if (Number.isFinite(value)) at = value;
    }
    if (!id) continue;
    const previous = adds.get(id);
    if (previous === undefined || at > previous) adds.set(id, at);
  }

  const removes = new Map();
  for (const raw of incomingRemoved) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = safeBookId(raw.id);
    const at = Number(raw.updatedAt);
    if (!id || !Number.isFinite(at)) continue;
    const previous = removes.get(id);
    if (previous === undefined || at > previous) removes.set(id, at);
  }

  const previousUpdatedAt = Number(profile.shelf.updatedAt) || 0;
  const appliedTimes = [];

  // Removals first: a same-payload add only overrides when it is strictly newer.
  for (const [id, removeAt] of removes) {
    const addAt = adds.get(id);
    if (addAt !== undefined && addAt > removeAt) continue;
    const activeAt = Number(profile.shelf.ids[id]);
    if (Number.isFinite(activeAt) && removeAt < activeAt) continue; // stale removal
    const tombstoneAt = Number(profile.shelf.removed[id]) || 0;
    profile.shelf.removed[id] = Math.max(removeAt, tombstoneAt);
    if (profile.shelf.ids[id] !== undefined) delete profile.shelf.ids[id];
    appliedTimes.push(removeAt);
    changed = true;
  }

  for (const [id, addAt] of adds) {
    const removeAt = removes.get(id);
    if (removeAt !== undefined && removeAt >= addAt) continue; // removal wins
    const tombstoneAt = Number(profile.shelf.removed[id]);
    if (Number.isFinite(tombstoneAt) && addAt <= tombstoneAt) continue; // stale add rejected
    const activeAt = Number(profile.shelf.ids[id]);
    if (!Number.isFinite(activeAt)) {
      if (Object.keys(profile.shelf.ids).length >= MAX_SHELF_ITEMS) continue;
      profile.shelf.ids[id] = addAt;
      changed = true;
    } else if (addAt > activeAt) {
      profile.shelf.ids[id] = addAt;
      changed = true;
    }
    if (profile.shelf.removed[id] !== undefined) {
      delete profile.shelf.removed[id];
      changed = true;
    }
    appliedTimes.push(addAt);
  }

  const nextUpdatedAt = Math.max(previousUpdatedAt, requestAt, ...(appliedTimes.length ? appliedTimes : [0]));
  if (nextUpdatedAt > previousUpdatedAt) {
    profile.shelf.updatedAt = nextUpdatedAt;
    changed = true;
  }
  pruneShelfTombstones(profile);
  return { changed, view: shelfView(profile) };
}

/* ----------------------------- history sync ----------------------------- */

export function historyView(profile) {
  ensureProfile(profile);
  return {
    history: profile.history.items.map((item) => ({ ...item })),
    updatedAt: Number(profile.history.updatedAt) || 0,
  };
}

export function normalizeHistoryEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const bookId = safeBookId(raw.bookId);
  if (!bookId) return null;
  const visitedAt = Number(raw.visitedAt);
  if (!Number.isFinite(visitedAt)) return null;
  const entry = { bookId, visitedAt };
  if (typeof raw.title === 'string') entry.title = raw.title.slice(0, 300);
  if (typeof raw.author === 'string') entry.author = raw.author.slice(0, 120);
  if (typeof raw.chapterLabel === 'string') entry.chapterLabel = raw.chapterLabel.slice(0, 300);
  if (Number.isFinite(Number(raw.percent))) entry.percent = Number(raw.percent);
  if (typeof raw.cfi === 'string') entry.cfi = raw.cfi.slice(0, 1000);
  const chapterIndex = Number(raw.chapterIndex);
  if (Number.isInteger(chapterIndex) && chapterIndex >= 0) entry.chapterIndex = chapterIndex;
  return entry;
}

/** Merge by bookId keeping the newest visitedAt, then keep only 10 entries. */
export function mergeHistory(profile, incoming, requestAt) {
  ensureProfile(profile);
  const byBook = new Map(profile.history.items.map((item) => [item.bookId, item]));
  let changed = false;
  let maxVisitedAt = 0;
  for (const raw of incoming) {
    const entry = normalizeHistoryEntry(raw);
    if (!entry) continue;
    if (entry.visitedAt > maxVisitedAt) maxVisitedAt = entry.visitedAt;
    const previous = byBook.get(entry.bookId);
    if (!previous || entry.visitedAt > (Number(previous.visitedAt) || 0)) {
      byBook.set(entry.bookId, entry);
      changed = true;
    }
  }
  const items = [...byBook.values()]
    .sort((a, b) => (Number(b.visitedAt) || 0) - (Number(a.visitedAt) || 0))
    .slice(0, MAX_HISTORY_ITEMS);
  if (items.length !== profile.history.items.length) changed = true;
  profile.history.items = items;
  const previousUpdatedAt = Number(profile.history.updatedAt) || 0;
  const nextUpdatedAt = Math.max(previousUpdatedAt, requestAt, maxVisitedAt);
  if (nextUpdatedAt > previousUpdatedAt) {
    profile.history.updatedAt = nextUpdatedAt;
    changed = true;
  }
  return { changed, view: historyView(profile) };
}

export function mergeStatsTotals(profile, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  ensureProfile(profile);
  let changed = false;
  const totalSeconds = nonNegativeInt(raw.totalSeconds);
  if (totalSeconds > profile.stats.totalSeconds) {
    profile.stats.totalSeconds = totalSeconds;
    changed = true;
  }
  const totalTurns = nonNegativeInt(raw.totalTurns);
  if (totalTurns > profile.stats.totalTurns) {
    profile.stats.totalTurns = totalTurns;
    changed = true;
  }
  const perBook = raw.perBook && typeof raw.perBook === 'object' ? raw.perBook : {};
  for (const [bookId, value] of Object.entries(perBook).slice(0, MAX_PROGRESS_BOOKS)) {
    const id = safeBookId(bookId);
    if (!id) continue;
    const seconds = nonNegativeInt(value);
    if (seconds > (Number(profile.stats.perBook[id]) || 0)) {
      profile.stats.perBook[id] = seconds;
      changed = true;
    }
  }
  return changed;
}

export function applyStatsDelta(profile, raw) {
  ensureProfile(profile);
  const sessionId = typeof raw?.sessionId === 'string' ? raw.sessionId.trim().slice(0, 120) : '';
  if (!sessionId) return { applied: false, error: 'sessionId required' };
  if (profile.stats.sessions.includes(sessionId)) return { applied: false };
  const seconds = nonNegativeInt(raw.deltaSeconds, MAX_PER_SESSION_SECONDS);
  const turns = nonNegativeInt(raw.deltaTurns);
  profile.stats.totalSeconds += seconds;
  profile.stats.totalTurns += turns;
  const perBookDelta =
    raw.perBookDelta && typeof raw.perBookDelta === 'object' && !Array.isArray(raw.perBookDelta)
      ? raw.perBookDelta
      : {};
  for (const [bookId, value] of Object.entries(perBookDelta).slice(0, MAX_PROGRESS_BOOKS)) {
    const id = safeBookId(bookId);
    if (!id) continue;
    const delta = nonNegativeInt(value, MAX_PER_SESSION_SECONDS);
    if (delta > 0) profile.stats.perBook[id] = (Number(profile.stats.perBook[id]) || 0) + delta;
  }
  profile.stats.sessions.push(sessionId);
  if (profile.stats.sessions.length > MAX_RECENT_SESSIONS) {
    profile.stats.sessions.splice(0, profile.stats.sessions.length - MAX_RECENT_SESSIONS);
  }
  return { applied: true };
}

/* ------------------------------------------------------------------ */
/* P2-10: stats detail + five lightweight sync domain merge helpers    */
/* ------------------------------------------------------------------ */

export function pruneDaily(target) {
  const days = Object.keys(target).sort();
  while (days.length > MAX_STATS_DAYS) delete target[days.shift()];
}

export function mergeDailyInto(target, incoming) {
  if (!plainObject(incoming)) return false;
  let changed = false;
  for (const [rawDay, raw] of Object.entries(incoming).slice(-MAX_STATS_DAYS)) {
    const day = dayKey(rawDay);
    if (!day || !plainObject(raw)) continue;
    const current = plainObject(target[day]) ? target[day] : { seconds: 0, turns: 0, books: {} };
    if (!plainObject(current.books)) current.books = {};
    const previous = stableJson(current);
    current.seconds = Math.max(nonNegativeInt(current.seconds), nonNegativeInt(raw.seconds));
    current.turns = Math.max(nonNegativeInt(current.turns), nonNegativeInt(raw.turns));
    const books = plainObject(raw.books) ? raw.books : {};
    for (const [rawBookId, seconds] of Object.entries(books).slice(0, MAX_STATS_DAY_BOOKS)) {
      const bookId = safeBookId(rawBookId);
      const value = nonNegativeInt(seconds);
      if (!bookId || value <= 0) continue;
      if (value > nonNegativeInt(current.books[bookId])) current.books[bookId] = value;
    }
    const firstAt = finiteTimestamp(raw.firstAt);
    if (firstAt && (!finiteTimestamp(current.firstAt) || firstAt < finiteTimestamp(current.firstAt))) {
      current.firstAt = firstAt;
    }
    const lastAt = finiteTimestamp(raw.lastAt);
    if (lastAt > finiteTimestamp(current.lastAt)) current.lastAt = lastAt;
    if (stableJson(current) !== previous) {
      target[day] = current;
      changed = true;
    }
  }
  pruneDaily(target);
  return changed;
}

export function mergeHourlyInto(target, incoming) {
  if (!plainObject(incoming)) return false;
  let changed = false;
  for (const [rawDay, hours] of Object.entries(incoming).slice(-MAX_STATS_DAYS)) {
    const day = dayKey(rawDay);
    if (!day || !plainObject(hours)) continue;
    const dayTarget = plainObject(target[day]) ? target[day] : {};
    for (let hour = 0; hour < 24; hour += 1) {
      const bucket = hours[hour] ?? hours[String(hour)];
      if (!plainObject(bucket)) continue;
      const hourKey = String(hour);
      const hourTarget = plainObject(dayTarget[hourKey]) ? dayTarget[hourKey] : {};
      for (const [rawBookId, seconds] of Object.entries(bucket).slice(0, MAX_STATS_HOURLY_BOOKS)) {
        const bookId = safeBookId(rawBookId);
        const value = nonNegativeInt(seconds);
        if (!bookId || value <= 0) continue;
        if (value > nonNegativeInt(hourTarget[bookId])) {
          hourTarget[bookId] = value;
          changed = true;
        }
      }
      if (Object.keys(hourTarget).length) dayTarget[hourKey] = hourTarget;
    }
    if (Object.keys(dayTarget).length) target[day] = dayTarget;
  }
  const days = Object.keys(target).sort();
  while (days.length > MAX_STATS_DAYS) delete target[days.shift()];
  return changed;
}

export function normalizeStatsSession(raw) {
  if (!plainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
  if (!id) return null;
  const session = {
    id,
    seconds: nonNegativeInt(raw.seconds, MAX_PER_SESSION_SECONDS),
    turns: nonNegativeInt(raw.turns),
  };
  const startedAt = finiteTimestamp(raw.startedAt);
  if (startedAt) session.startedAt = startedAt;
  const endedAt = finiteTimestamp(raw.endedAt);
  if (endedAt) session.endedAt = endedAt;
  const nightSeconds = nonNegativeInt(raw.nightSeconds, MAX_PER_SESSION_SECONDS);
  if (nightSeconds) session.nightSeconds = nightSeconds;
  if (Array.isArray(raw.bookIds)) {
    const ids = [...new Set(raw.bookIds.map((item) => safeBookId(item)).filter(Boolean))].slice(0, 50);
    if (ids.length) session.bookIds = ids;
  }
  if (typeof raw.bookId === 'string' && safeBookId(raw.bookId)) {
    session.bookIds = [...new Set([...(session.bookIds || []), safeBookId(raw.bookId)])];
  }
  return session;
}

export function mergeStatsSessionsInto(target, incoming) {
  if (!Array.isArray(incoming)) return false;
  let changed = false;
  const byId = new Map(target.map((session) => [session.id, session]));
  for (const raw of incoming.slice(0, MAX_STATS_SESSIONS * 2)) {
    const session = normalizeStatsSession(raw);
    if (!session) continue;
    const existing = byId.get(session.id);
    if (!existing) {
      byId.set(session.id, session);
      changed = true;
      continue;
    }
    const previous = stableJson(existing);
    existing.seconds = Math.max(nonNegativeInt(existing.seconds), session.seconds);
    existing.turns = Math.max(nonNegativeInt(existing.turns), session.turns);
    if (session.nightSeconds) {
      existing.nightSeconds = Math.max(nonNegativeInt(existing.nightSeconds), session.nightSeconds);
    }
    if (session.startedAt && (!existing.startedAt || session.startedAt < existing.startedAt)) {
      existing.startedAt = session.startedAt;
    }
    if (session.endedAt && session.endedAt > (existing.endedAt || 0)) existing.endedAt = session.endedAt;
    if (session.bookIds) {
      existing.bookIds = [...new Set([...(existing.bookIds || []), ...session.bookIds])].slice(0, 50);
    }
    if (stableJson(existing) !== previous) changed = true;
  }
  const sessions = [...byId.values()]
    .sort((a, b) => (Number(a.startedAt) || Number(a.endedAt) || 0) - (Number(b.startedAt) || Number(b.endedAt) || 0))
    .slice(-MAX_STATS_SESSIONS);
  if (sessions.length !== target.length) changed = true;
  if (changed) {
    target.splice(0, target.length, ...sessions);
  }
  return changed;
}

export function mergeBookMetaInto(target, incoming) {
  if (!plainObject(incoming)) return false;
  let changed = false;
  for (const [rawBookId, raw] of Object.entries(incoming).slice(0, MAX_PROGRESS_BOOKS)) {
    const bookId = safeBookId(rawBookId);
    if (!bookId || !plainObject(raw)) continue;
    const current = plainObject(target[bookId]) ? target[bookId] : {};
    const previous = stableJson(current);
    const firstOpenedAt = finiteTimestamp(raw.firstOpenedAt);
    if (
      firstOpenedAt &&
      (!finiteTimestamp(current.firstOpenedAt) || firstOpenedAt < finiteTimestamp(current.firstOpenedAt))
    ) {
      current.firstOpenedAt = firstOpenedAt;
    }
    const completedAt = finiteTimestamp(raw.completedAt);
    if (completedAt && (!finiteTimestamp(current.completedAt) || completedAt < finiteTimestamp(current.completedAt))) {
      current.completedAt = completedAt;
    }
    const maxProgress = Number(raw.maxProgress);
    if (Number.isFinite(maxProgress) && maxProgress >= 0) {
      const next = Math.max(0, Math.min(1, maxProgress));
      if (next > Number(current.maxProgress || 0)) current.maxProgress = next;
    }
    const lastReadAt = finiteTimestamp(raw.lastReadAt);
    if (lastReadAt > finiteTimestamp(current.lastReadAt)) current.lastReadAt = lastReadAt;
    if (stableJson(current) !== previous) {
      target[bookId] = current;
      changed = true;
    }
  }
  return changed;
}

export function normalizeCompletion(raw, fallbackId) {
  if (!plainObject(raw)) return null;
  const bookId = safeBookId(raw.bookId ?? raw.id ?? fallbackId);
  if (!bookId) return null;
  const completedAt = finiteTimestamp(raw.completedAt ?? raw.at);
  if (!completedAt) return null;
  const completion = { bookId, completedAt };
  if (typeof raw.title === 'string') completion.title = raw.title.slice(0, 300);
  if (typeof raw.author === 'string') completion.author = raw.author.slice(0, 120);
  if (typeof raw.cover === 'string') completion.cover = raw.cover.slice(0, 500);
  if (Number.isFinite(Number(raw.seconds))) completion.seconds = nonNegativeInt(raw.seconds);
  if (Number.isFinite(Number(raw.percent))) completion.percent = Math.max(0, Math.min(1, Number(raw.percent)));
  return completion;
}

export function mergeCompletionsInto(target, incoming) {
  if (!plainObject(incoming) && !Array.isArray(incoming)) return false;
  const entries = Array.isArray(incoming)
    ? incoming
    : Object.entries(incoming).map(([id, value]) => ({ bookId: id, ...value }));
  let changed = false;
  for (const raw of entries.slice(0, MAX_ACTIVITY_COMPLETIONS * 2)) {
    const completion = normalizeCompletion(raw);
    if (!completion) continue;
    const existing = target[completion.bookId];
    if (!existing) {
      target[completion.bookId] = completion;
      changed = true;
      continue;
    }
    const previous = stableJson(existing);
    if (completion.completedAt < existing.completedAt) {
      existing.completedAt = completion.completedAt;
      for (const key of ['title', 'author', 'cover', 'seconds', 'percent']) {
        if (completion[key] !== undefined) existing[key] = completion[key];
      }
    } else {
      for (const key of ['title', 'author', 'cover', 'seconds', 'percent']) {
        if (completion[key] !== undefined && existing[key] === undefined) existing[key] = completion[key];
      }
    }
    if (stableJson(existing) !== previous) changed = true;
  }
  const keys = Object.keys(target).sort((a, b) => (target[b].completedAt || 0) - (target[a].completedAt || 0));
  while (keys.length > MAX_ACTIVITY_COMPLETIONS) delete target[keys.pop()];
  return changed;
}

export function mergeActivityExtras(profile, body, requestAt) {
  let changed = false;
  const firstOpenedAt = finiteTimestamp(body?.firstOpenedAt);
  if (
    firstOpenedAt &&
    (!Number(profile.activity.firstOpenedAt) || firstOpenedAt < Number(profile.activity.firstOpenedAt))
  ) {
    profile.activity.firstOpenedAt = firstOpenedAt;
    changed = true;
  }
  if (body?.completions !== undefined && mergeCompletionsInto(profile.activity.completions, body.completions)) {
    changed = true;
  }
  if (changed) profile.activity.updatedAt = Math.max(Number(profile.activity.updatedAt) || 0, requestAt);
  return changed;
}

export function mergeStatsSnapshot(profile, body, requestAt) {
  ensureProfile(profile);
  let changed = false;
  // Phase-6 totals: an idempotent upward-only merge. A replay (equal values) is
  // a no-op, and a device that only knows a smaller historical total can never
  // roll the accumulated value backwards.
  const totalSeconds = nonNegativeInt(body?.totalSeconds);
  if (totalSeconds > profile.stats.totalSeconds) {
    profile.stats.totalSeconds = totalSeconds;
    changed = true;
  }
  const totalTurns = nonNegativeInt(body?.totalTurns);
  if (totalTurns > profile.stats.totalTurns) {
    profile.stats.totalTurns = totalTurns;
    changed = true;
  }
  const perBook = plainObject(body?.perBook) ? body.perBook : plainObject(body?.bookSeconds) ? body.bookSeconds : null;
  if (perBook) {
    for (const [rawBookId, rawSeconds] of Object.entries(perBook).slice(0, MAX_STATS_BOOKS)) {
      const bookId = safeBookId(rawBookId);
      const seconds = nonNegativeInt(rawSeconds);
      if (!bookId || !seconds || seconds <= nonNegativeInt(profile.stats.perBook[bookId])) continue;
      profile.stats.perBook[bookId] = seconds;
      changed = true;
    }
  }
  if (mergeDailyInto(profile.stats.daily, body?.daily)) changed = true;
  if (mergeHourlyInto(profile.stats.hourlyByDay, body?.hourlyByDay)) changed = true;
  if (mergeStatsSessionsInto(profile.stats.statsSessions, body?.sessions)) changed = true;
  if (mergeBookMetaInto(profile.stats.bookMeta, body?.bookMeta)) changed = true;
  if (body?.session !== undefined && mergeStatsSessionsInto(profile.stats.statsSessions, [body.session]))
    changed = true;
  if (changed) profile.stats.updatedAt = Math.max(Number(profile.stats.updatedAt) || 0, requestAt);
  return changed;
}

export function normalizeOrganizationCategory(raw) {
  if (!plainObject(raw)) return null;
  const id = String(raw.id ?? '')
    .trim()
    .slice(0, 60);
  const name = stripControlChars(raw.name).replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!id || !name) return null;
  const category = { id, name };
  const updatedAt = finiteTimestamp(raw.updatedAt);
  if (updatedAt) category.updatedAt = updatedAt;
  return category;
}

export function mergeOrganization(profile, body, requestAt) {
  ensureProfile(profile);
  const org = profile.organization;
  let changed = false;

  if (Array.isArray(body?.categories)) {
    const byId = new Map(org.categories.map((category) => [category.id, category]));
    for (const raw of body.categories.slice(0, MAX_ORG_CATEGORIES)) {
      const category = normalizeOrganizationCategory(raw);
      if (!category) continue;
      const existing = byId.get(category.id);
      const at = finiteTimestamp(category.updatedAt) || requestAt;
      if (existing) {
        if (stableJson({ ...existing, updatedAt: undefined }) === stableJson({ ...category, updatedAt: undefined }))
          continue;
        if (at < (finiteTimestamp(existing.updatedAt) || 0)) continue;
      }
      byId.set(category.id, { id: category.id, name: category.name, updatedAt: at });
      changed = true;
    }
    org.categories = [...byId.values()]
      .sort((a, b) => (finiteTimestamp(a.updatedAt) || 0) - (finiteTimestamp(b.updatedAt) || 0))
      .slice(-MAX_ORG_CATEGORIES)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (plainObject(body?.bookCategories)) {
    for (const [rawBookId, raw] of Object.entries(body.bookCategories).slice(0, MAX_ORG_BOOK_CATEGORIES)) {
      const bookId = safeBookId(rawBookId);
      if (!bookId) continue;
      const value =
        typeof raw === 'string'
          ? raw.trim().slice(0, 60)
          : plainObject(raw)
            ? String(raw.value ?? raw.categoryId ?? raw.category ?? '')
                .trim()
                .slice(0, 60)
            : null;
      if (value === null) continue;
      const at = finiteTimestamp(plainObject(raw) ? raw.updatedAt : 0) || requestAt;
      const existing = plainObject(org.bookCategories[bookId]) ? org.bookCategories[bookId] : null;
      if (existing) {
        if (existing.value === value) continue;
        if (at < (finiteTimestamp(existing.updatedAt) || 0)) continue;
      }
      org.bookCategories[bookId] = { value, updatedAt: at };
      changed = true;
    }
  }

  const blockedEntries = Array.isArray(body?.blockedTags) ? body.blockedTags : [];
  for (const raw of blockedEntries.slice(0, MAX_ORG_BLOCKED_TAGS)) {
    const tag = stripControlChars(typeof raw === 'string' ? raw : raw?.tag)
      .trim()
      .slice(0, 80);
    if (!tag) continue;
    const at = finiteTimestamp(plainObject(raw) ? raw.updatedAt : 0) || requestAt;
    const existing = org.blockedTags[tag];
    if (existing && existing.removed !== true && at < (finiteTimestamp(existing.updatedAt) || 0)) continue;
    if (existing && existing.removed !== true) continue;
    org.blockedTags[tag] = { updatedAt: at, removed: false };
    changed = true;
  }
  const removedTags = Array.isArray(body?.removedBlockedTags) ? body.removedBlockedTags : [];
  for (const raw of removedTags.slice(0, MAX_ORG_BLOCKED_TAGS)) {
    const tag = stripControlChars(typeof raw === 'string' ? raw : raw?.tag)
      .trim()
      .slice(0, 80);
    if (!tag) continue;
    const at = finiteTimestamp(plainObject(raw) ? raw.updatedAt : 0) || requestAt;
    const existing = org.blockedTags[tag];
    if (existing && at < (finiteTimestamp(existing.updatedAt) || 0)) continue;
    org.blockedTags[tag] = { updatedAt: at, removed: true };
    changed = true;
  }

  if (Array.isArray(body?.series)) {
    for (const raw of body.series.slice(0, MAX_ORG_SERIES)) {
      if (!plainObject(raw)) continue;
      const id = String(raw.id ?? raw.key ?? '')
        .trim()
        .slice(0, 120);
      if (!id) continue;
      const at = finiteTimestamp(raw.updatedAt) || requestAt;
      const existing = org.series[id];
      if (existing) {
        if (stableJson(existing.data) === stableJson(raw) || at <= (finiteTimestamp(existing.updatedAt) || 0)) continue;
      }
      org.series[id] = { data: JSON.parse(JSON.stringify(raw)), updatedAt: at };
      changed = true;
    }
    const keys = Object.keys(org.series);
    if (keys.length > MAX_ORG_SERIES) {
      keys
        .sort(
          (a, b) => (finiteTimestamp(org.series[a].updatedAt) || 0) - (finiteTimestamp(org.series[b].updatedAt) || 0)
        )
        .slice(0, keys.length - MAX_ORG_SERIES)
        .forEach((key) => delete org.series[key]);
      changed = true;
    }
  }

  if (Array.isArray(body?.recentSearches)) {
    const byQuery = new Map(org.recentSearches.map((entry) => [entry.query, entry]));
    for (const raw of body.recentSearches.slice(0, MAX_RECENT_SEARCHES * 2)) {
      const query = stripControlChars(typeof raw === 'string' ? raw : raw?.query)
        .trim()
        .slice(0, MAX_RECENT_SEARCH_CHARS);
      if (!query) continue;
      const at = finiteTimestamp(plainObject(raw) ? (raw.at ?? raw.updatedAt) : 0) || requestAt;
      const existing = byQuery.get(query);
      if (existing && at <= (finiteTimestamp(existing.at) || 0)) continue;
      byQuery.set(query, { query, at });
      changed = true;
    }
    org.recentSearches = [...byQuery.values()]
      .sort((a, b) => (finiteTimestamp(b.at) || 0) - (finiteTimestamp(a.at) || 0))
      .slice(0, MAX_RECENT_SEARCHES);
  }

  if (changed) org.updatedAt = Math.max(Number(org.updatedAt) || 0, requestAt);
  return changed;
}

export function normalizeMoment(raw) {
  if (!plainObject(raw)) return null;
  const moment = {};
  if (typeof raw.kind === 'string') moment.kind = raw.kind.slice(0, 40);
  if (Number.isFinite(Number(raw.value))) moment.value = Number(raw.value);
  const earnedAt = finiteTimestamp(raw.earnedAt);
  if (earnedAt) moment.earnedAt = earnedAt;
  if (plainObject(raw.completion)) {
    moment.completion = {};
    for (const key of ['bookId', 'title', 'author', 'cover', 'completedAt', 'seconds', 'percent']) {
      if (raw.completion[key] !== undefined) {
        moment.completion[key] =
          typeof raw.completion[key] === 'string'
            ? raw.completion[key].slice(0, 500)
            : Number.isFinite(Number(raw.completion[key]))
              ? Number(raw.completion[key])
              : raw.completion[key];
      }
    }
  }
  return Object.keys(moment).length ? moment : null;
}

export function mergeMoments(profile, body, requestAt) {
  ensureProfile(profile);
  const target = profile.moments;
  let changed = false;
  if (plainObject(body?.moments)) {
    for (const [id, raw] of Object.entries(body.moments).slice(0, MAX_MOMENTS * 2)) {
      const key = String(id).slice(0, 120);
      const moment = normalizeMoment(raw);
      if (!key || !moment) continue;
      const existing = target.moments[key];
      if (!existing) {
        target.moments[key] = moment;
        changed = true;
        continue;
      }
      const previous = stableJson(existing);
      if (moment.earnedAt && (!existing.earnedAt || moment.earnedAt < existing.earnedAt))
        existing.earnedAt = moment.earnedAt;
      if (moment.kind && !existing.kind) existing.kind = moment.kind;
      if (moment.value !== undefined && !Number.isFinite(Number(existing.value))) existing.value = moment.value;
      if (moment.completion) {
        existing.completion = { ...(existing.completion || {}), ...moment.completion };
      }
      if (stableJson(existing) !== previous) changed = true;
    }
    const ids = Object.keys(target.moments);
    if (ids.length > MAX_MOMENTS) {
      ids
        .sort(
          (a, b) =>
            (finiteTimestamp(target.moments[a].earnedAt) || 0) - (finiteTimestamp(target.moments[b].earnedAt) || 0)
        )
        .slice(0, ids.length - MAX_MOMENTS)
        .forEach((id) => delete target.moments[id]);
      changed = true;
    }
  }
  const presented = body?.presentedIds ?? body?.presented;
  if (Array.isArray(presented)) {
    for (const raw of presented.slice(0, MAX_MOMENT_IDS)) {
      const id =
        typeof raw === 'string'
          ? raw.trim().slice(0, 120)
          : plainObject(raw)
            ? String(raw.id ?? '')
                .trim()
                .slice(0, 120)
            : '';
      if (!id) continue;
      if (target.presented[id]) continue;
      target.presented[id] = finiteTimestamp(plainObject(raw) ? raw.at : 0) || requestAt;
      changed = true;
    }
    const ids = Object.keys(target.presented);
    if (ids.length > MAX_MOMENT_IDS) {
      ids
        .sort((a, b) => (finiteTimestamp(target.presented[a]) || 0) - (finiteTimestamp(target.presented[b]) || 0))
        .slice(0, ids.length - MAX_MOMENT_IDS)
        .forEach((id) => delete target.presented[id]);
      changed = true;
    }
  }
  const startedAt = finiteTimestamp(body?.startedAt);
  if (startedAt && (!Number(target.startedAt) || startedAt < Number(target.startedAt))) {
    target.startedAt = startedAt;
    changed = true;
  }
  if (changed) target.updatedAt = Math.max(Number(target.updatedAt) || 0, requestAt);
  return changed;
}

export function normalizePlacement(raw, fallbackBookId) {
  if (!plainObject(raw)) return null;
  const bookId = safeBookId(raw.bookId ?? fallbackBookId);
  const id = String(raw.id ?? '')
    .trim()
    .slice(0, 120);
  if (!bookId || !id) return null;
  const placement = { id, bookId };
  for (const key of ['chapterId', 'paragraphIndex', 'imageIndex', 'occurrence']) {
    const value = Number(raw[key]);
    if (Number.isInteger(value) && value >= 0) placement[key] = value;
  }
  for (const key of ['imageKey', 'src', 'title', 'align', 'width']) {
    if (typeof raw[key] === 'string') placement[key] = raw[key].slice(0, key === 'src' ? 1000 : 200);
  }
  const updatedAt = finiteTimestamp(raw.updatedAt) || Date.now();
  placement.updatedAt = updatedAt;
  return placement;
}

export function mergeIllustrations(profile, body, requestAt) {
  ensureProfile(profile);
  const target = profile.illustrations;
  let changed = false;
  const source = plainObject(body?.books) ? body.books : plainObject(body?.placements) ? body.placements : {};
  for (const [rawBookId, rawBucket] of Object.entries(source).slice(0, MAX_ILLUSTRATION_BOOKS)) {
    const bookId = safeBookId(rawBookId);
    if (!bookId) continue;
    const bucket = plainObject(target.books[bookId]) ? target.books[bookId] : { items: {}, removed: {} };
    if (!plainObject(bucket.items)) bucket.items = {};
    if (!plainObject(bucket.removed)) bucket.removed = {};
    const placements = Array.isArray(rawBucket)
      ? rawBucket
      : Array.isArray(rawBucket?.placements)
        ? rawBucket.placements
        : [];
    const removed = Array.isArray(rawBucket?.removed) ? rawBucket.removed : [];
    for (const raw of placements.slice(0, MAX_ILLUSTRATION_PLACEMENTS)) {
      const placement = normalizePlacement(raw, bookId);
      if (!placement) continue;
      const existing = bucket.items[placement.id];
      const removedAt = finiteTimestamp(bucket.removed[placement.id]);
      if (removedAt && placement.updatedAt <= removedAt) continue;
      if (existing && placement.updatedAt <= (finiteTimestamp(existing.updatedAt) || 0)) continue;
      bucket.items[placement.id] = placement;
      delete bucket.removed[placement.id];
      changed = true;
    }
    for (const raw of removed.slice(0, MAX_ILLUSTRATION_PLACEMENTS)) {
      const id =
        typeof raw === 'string'
          ? raw.trim().slice(0, 120)
          : plainObject(raw)
            ? String(raw.id ?? '')
                .trim()
                .slice(0, 120)
            : '';
      if (!id) continue;
      const at = finiteTimestamp(plainObject(raw) ? raw.updatedAt : 0) || requestAt;
      const removedAt = finiteTimestamp(bucket.removed[id]) || 0;
      if (at < removedAt) continue;
      const existing = bucket.items[id];
      if (at === removedAt && !existing) continue;
      bucket.removed[id] = at;
      if (existing) delete bucket.items[id];
      changed = true;
    }
    const ids = Object.keys(bucket.items);
    if (ids.length > MAX_ILLUSTRATION_PLACEMENTS) {
      ids
        .sort(
          (a, b) =>
            (finiteTimestamp(bucket.items[a].updatedAt) || 0) - (finiteTimestamp(bucket.items[b].updatedAt) || 0)
        )
        .slice(0, ids.length - MAX_ILLUSTRATION_PLACEMENTS)
        .forEach((id) => delete bucket.items[id]);
      changed = true;
    }
    if (Object.keys(bucket.items).length || Object.keys(bucket.removed).length) target.books[bookId] = bucket;
  }
  if (changed) target.updatedAt = Math.max(Number(target.updatedAt) || 0, requestAt);
  return changed;
}

export function mergePrefs(profile, body, requestAt) {
  ensureProfile(profile);
  if (!plainObject(body?.prefs)) return false;
  const target = profile.prefs;
  const prefsAt = plainObject(body.prefsAt) ? body.prefsAt : {};
  let changed = false;
  for (const [key, value] of Object.entries(body.prefs).slice(0, MAX_PREFS_KEYS)) {
    if (!key || key.length > 120) continue;
    if (jsonBytes(value) > MAX_PREFS_VALUE_BYTES) continue;
    const existing = target.values[key];
    if (existing && stableJson(existing.value) === stableJson(value)) continue;
    const at = finiteTimestamp(prefsAt[key]) || requestAt;
    if (existing && at < (finiteTimestamp(existing.updatedAt) || 0)) continue;
    target.values[key] = { value, updatedAt: at };
    changed = true;
  }
  if (Object.keys(target.values).length > MAX_PREFS_KEYS) {
    const keys = Object.keys(target.values).sort(
      (a, b) => (finiteTimestamp(target.values[a].updatedAt) || 0) - (finiteTimestamp(target.values[b].updatedAt) || 0)
    );
    while (keys.length > MAX_PREFS_KEYS) delete target.values[keys.shift()];
    changed = true;
  }
  if (jsonBytes(prefsView(profile).prefs) > MAX_PREFS_BYTES) {
    const keys = Object.keys(target.values).sort(
      (a, b) => (finiteTimestamp(target.values[a].updatedAt) || 0) - (finiteTimestamp(target.values[b].updatedAt) || 0)
    );
    while (keys.length && jsonBytes(prefsView(profile).prefs) > MAX_PREFS_BYTES) delete target.values[keys.shift()];
    changed = true;
  }
  if (changed) target.updatedAt = Math.max(Number(target.updatedAt) || 0, requestAt);
  return changed;
}
