// HTTP route handler for /api/profile/* endpoints.
import {
  appendSetCookie,
  clearCookie,
  isSecureRequest,
  json,
  readJsonBody,
} from '../http-util.js';
import { PROFILE_COOKIE } from '../auth.js';
import {
  MAX_JSON_BODY,
  MAX_PROGRESS_BOOKS,
  MAX_BOOKMARKS,
  MAX_DELETED_IDS,
  MAX_SHELF_PAYLOAD,
  MAX_HISTORY_PAYLOAD,
  MAX_LOCAL_BOOK_META,
  methodNotAllowed,
  safeBookId,
  finiteTimestamp,
  localBooksView,
  mergeLocalBooks,
  profileView,
  statsView,
  organizationView,
  activityView,
  momentsView,
  illustrationsView,
  prefsView,
} from './schema.js';
import {
  normalizeProgressRecord,
  mergeProgressRecord,
  normalizeBookmark,
  mergeBookmarkRecord,
  addTombstone,
  bookmarksView,
  shelfView,
  mergeShelf,
  historyView,
  mergeHistory,
  mergeStatsTotals,
  applyStatsDelta,
  mergeActivityExtras,
  mergeStatsSnapshot,
  mergeOrganization,
  mergeMoments,
  mergeIllustrations,
  mergePrefs,
} from './sync-merge.js';

export function createProfileHttpHandler({ create, claim, requireProfile, save }) {
  async function handle(req, res, url, decodedPathname) {
    const pathname = decodedPathname || url.pathname;
    try {
      if (pathname === '/api/profile/create') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        return await create(req, res);
      }

      if (pathname === '/api/profile/claim') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        return await claim(req, res);
      }

      if (pathname === '/api/profile/logout') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        appendSetCookie(
          res,
          clearCookie(PROFILE_COOKIE, { secure: isSecureRequest(req) })
        );
        return json(res, 200, { ok: true });
      }

      if (pathname === '/api/profile/me') {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
        const profile = requireProfile(req, res);
        if (!profile) return;
        return json(res, 200, { profile: profileView(profile), stats: statsView(profile) });
      }

      const progressMatch = pathname.match(/^\/api\/profile\/progress\/([^/]+)$/);
      if (pathname === '/api/profile/progress' || progressMatch) {
        const profile = requireProfile(req, res);
        if (!profile) return;

        if (pathname === '/api/profile/progress') {
          if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
          return json(res, 200, { progress: profile.progress });
        }

        const bookId = safeBookId(progressMatch[1]);
        if (!bookId) return json(res, 400, { error: 'bookId 格式不正确' });

        if (req.method === 'GET') {
          return json(res, 200, { bookId, progress: profile.progress[bookId] || null });
        }
        if (req.method !== 'PUT' && req.method !== 'POST') {
          return methodNotAllowed(res, 'GET, PUT');
        }

        let body;
        try {
          body = await readJsonBody(req, 256 * 1024);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        const record = normalizeProgressRecord(body, bookId);
        if (!record) {
          return json(res, 400, { error: '进度需要 cfi（字符串）与 updatedAt（数字）' });
        }
        const existing = profile.progress[bookId];
        let accepted = true;
        if (existing) {
          const existingAt = Number(existing.updatedAt);
          if (Number.isFinite(existingAt) && !(record.updatedAt > existingAt)) accepted = false;
        }
        if (accepted) {
          if (!existing && Object.keys(profile.progress).length >= MAX_PROGRESS_BOOKS) {
            return json(res, 422, { error: '进度条目过多' });
          }
          profile.progress[bookId] = record;
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, {
          ok: true,
          accepted,
          bookId,
          progress: accepted ? record : profile.progress[bookId],
        });
      }

      if (pathname === '/api/profile/bookmarks') {
        const profile = requireProfile(req, res);
        if (!profile) return;

        if (req.method === 'GET') {
          return json(res, 200, { bookmarks: bookmarksView(profile) });
        }
        if (req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');

        let body;
        try {
          body = await readJsonBody(req, MAX_JSON_BODY);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        const incoming = Array.isArray(body?.bookmarks) ? body.bookmarks : null;
        const deletedIds = Array.isArray(body?.deletedIds) ? body.deletedIds : null;
        if (!incoming && !deletedIds) {
          return json(res, 400, { error: '需要 bookmarks 或 deletedIds 数组' });
        }
        if ((incoming?.length || 0) > MAX_BOOKMARKS || (deletedIds?.length || 0) > MAX_DELETED_IDS) {
          return json(res, 422, { error: '书签数量超过上限' });
        }

        let merged = 0;
        for (const raw of incoming || []) {
          const bookmark = normalizeBookmark(raw);
          if (!bookmark) continue;
          if (mergeBookmarkRecord(profile, bookmark)) merged += 1;
        }
        for (const rawId of deletedIds || []) {
          const id = safeBookId(rawId);
          if (id && addTombstone(profile, id)) merged += 1;
        }
        if (merged > 0) {
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, { ok: true, merged, bookmarks: bookmarksView(profile) });
      }

      if (pathname === '/api/profile/shelf') {
        const profile = requireProfile(req, res);
        if (!profile) return;

        if (req.method === 'GET') return json(res, 200, shelfView(profile));
        if (req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');

        let body;
        try {
          body = await readJsonBody(req, MAX_JSON_BODY);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        const shelfIds = Array.isArray(body?.shelfIds) ? body.shelfIds : null;
        const removed = Array.isArray(body?.removed) ? body.removed : null;
        if (!shelfIds && !removed) {
          return json(res, 400, { error: '需要 shelfIds 或 removed 数组' });
        }
        if ((shelfIds?.length || 0) > MAX_SHELF_PAYLOAD || (removed?.length || 0) > MAX_SHELF_PAYLOAD) {
          return json(res, 422, { error: '书架条目超过上限' });
        }
        const requestAt = Number(body?.updatedAt);
        if (!Number.isFinite(requestAt)) {
          return json(res, 400, { error: '需要 updatedAt（毫秒）' });
        }

        const result = mergeShelf(profile, shelfIds || [], removed || [], requestAt);
        if (result.changed) {
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, result.view);
      }

      if (pathname === '/api/profile/history') {
        const profile = requireProfile(req, res);
        if (!profile) return;

        if (req.method === 'GET') return json(res, 200, historyView(profile));
        if (req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');

        let body;
        try {
          body = await readJsonBody(req, 256 * 1024);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        if (!Array.isArray(body?.history)) {
          return json(res, 400, { error: '需要 history 数组' });
        }
        if (body.history.length > MAX_HISTORY_PAYLOAD) {
          return json(res, 422, { error: '阅读历史条目超过上限' });
        }
        const requestAt = Number(body?.updatedAt);
        if (!Number.isFinite(requestAt)) {
          return json(res, 400, { error: '需要 updatedAt（毫秒）' });
        }

        const result = mergeHistory(profile, body.history, requestAt);
        if (result.changed) {
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, result.view);
      }

      if (pathname === '/api/profile/local-books') {
        const profile = requireProfile(req, res);
        if (!profile) return;

        if (req.method === 'GET') return json(res, 200, localBooksView(profile));
        if (req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');

        let body;
        try {
          body = await readJsonBody(req, MAX_JSON_BODY);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        const incoming = Array.isArray(body)
          ? body
          : body?.books !== undefined
            ? body.books
            : body?.localBooks !== undefined
              ? body.localBooks
              : body;
        if (!incoming || typeof incoming !== 'object') {
          return json(res, 400, { error: '需要 books 数组或 id→元数据对象' });
        }
        if (Array.isArray(incoming) && incoming.length > MAX_LOCAL_BOOK_META) {
          return json(res, 422, { error: '本地书籍元数据条目超过上限' });
        }
        let requestAt = Date.now();
        if (!Array.isArray(body) && body?.updatedAt !== undefined) {
          const parsedAt = Number(body.updatedAt);
          if (!Number.isFinite(parsedAt)) return json(res, 400, { error: 'updatedAt 必须是数字（毫秒）' });
          requestAt = parsedAt;
        }

        const result = mergeLocalBooks(profile, incoming, requestAt);
        if (result.changed) {
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, {
          ok: true,
          merged: result.applied,
          changed: result.changed,
          ...result.view,
        });
      }

      if (pathname === '/api/profile/stats') {
        const profile = requireProfile(req, res);
        if (!profile) return;

        if (req.method === 'GET') {
          return json(res, 200, { stats: statsView(profile) });
        }
        if (req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');

        let body;
        try {
          body = await readJsonBody(req, 512 * 1024);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        const hasSnapshot =
          body?.daily !== undefined ||
          body?.hourlyByDay !== undefined ||
          body?.sessions !== undefined ||
          body?.session !== undefined ||
          body?.bookMeta !== undefined ||
          body?.totalSeconds !== undefined ||
          body?.totalTurns !== undefined ||
          body?.perBook !== undefined ||
          body?.bookSeconds !== undefined;
        if (typeof body?.sessionId !== 'string' && !hasSnapshot) {
          return json(res, 400, { error: 'sessionId required' });
        }
        let applied = false;
        let snapshotMerged = false;
        if (typeof body?.sessionId === 'string' && body.sessionId.trim()) {
          const result = applyStatsDelta(profile, body);
          if (result.error) return json(res, 400, { error: result.error });
          applied = result.applied === true;
        }
        if (hasSnapshot) {
          snapshotMerged = mergeStatsSnapshot(profile, body, Date.now());
        }
        if (applied || snapshotMerged) {
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, {
          ok: true,
          applied,
          snapshotMerged,
          stats: statsView(profile),
        });
      }

      /* -------- P2-10 (spec 8.2): five lightweight sync domains -------- */
      if (
        pathname === '/api/profile/activity' ||
        pathname === '/api/profile/organization' ||
        pathname === '/api/profile/moments' ||
        pathname === '/api/profile/illustrations' ||
        pathname === '/api/profile/prefs'
      ) {
        const profile = requireProfile(req, res);
        if (!profile) return;
        const domain = pathname.slice('/api/profile/'.length);

        if (req.method === 'GET') {
          if (domain === 'activity') return json(res, 200, { activity: activityView(profile) });
          if (domain === 'organization') return json(res, 200, { organization: organizationView(profile) });
          if (domain === 'moments') return json(res, 200, { moments: momentsView(profile) });
          if (domain === 'illustrations') return json(res, 200, { illustrations: illustrationsView(profile) });
          return json(res, 200, { prefs: prefsView(profile) });
        }
        if (req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');

        let body;
        try {
          body = await readJsonBody(req, 512 * 1024);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        const requestAt = finiteTimestamp(body.updatedAt) || Date.now();
        let changed = false;
        if (domain === 'activity') {
          let merged = mergeStatsSnapshot(profile, body, requestAt);
          if (mergeActivityExtras(profile, body, requestAt)) merged = true;
          changed = merged;
        } else if (domain === 'organization') {
          changed = mergeOrganization(profile, body, requestAt);
        } else if (domain === 'moments') {
          changed = mergeMoments(profile, body, requestAt);
        } else if (domain === 'illustrations') {
          changed = mergeIllustrations(profile, body, requestAt);
        } else {
          changed = mergePrefs(profile, body, requestAt);
        }
        if (changed) {
          profile.updatedAt = Date.now();
          await save();
        }
        const view =
          domain === 'activity'
            ? { activity: activityView(profile) }
            : domain === 'organization'
              ? { organization: organizationView(profile) }
              : domain === 'moments'
                ? { moments: momentsView(profile) }
                : domain === 'illustrations'
                  ? { illustrations: illustrationsView(profile) }
                  : { prefs: prefsView(profile) };
        return json(res, 200, { ok: true, changed, ...view });
      }

      if (pathname === '/api/profile/merge') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        const profile = requireProfile(req, res);
        if (!profile) return;

        let body;
        try {
          body = await readJsonBody(req, MAX_JSON_BODY);
        } catch (error) {
          return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
        }

        const merged = { progress: 0, bookmarks: 0, stats: false, localBooks: 0 };
        const progressInput = body?.progress;
        if (Array.isArray(progressInput)) {
          for (const item of progressInput.slice(0, MAX_PROGRESS_BOOKS)) {
            const bookId = safeBookId(item?.bookId);
            if (!bookId) continue;
            if (mergeProgressRecord(profile, bookId, item)) merged.progress += 1;
          }
        } else if (progressInput && typeof progressInput === 'object') {
          for (const [key, value] of Object.entries(progressInput).slice(0, MAX_PROGRESS_BOOKS)) {
            const bookId = safeBookId(key);
            if (!bookId) continue;
            if (mergeProgressRecord(profile, bookId, value)) merged.progress += 1;
          }
        }

        const bookmarkInput = body?.bookmarks;
        const incomingBookmarks = Array.isArray(bookmarkInput)
          ? bookmarkInput
          : Array.isArray(bookmarkInput?.bookmarks)
            ? bookmarkInput.bookmarks
            : [];
        for (const raw of incomingBookmarks.slice(0, MAX_BOOKMARKS)) {
          const bookmark = normalizeBookmark(raw);
          if (!bookmark) continue;
          if (mergeBookmarkRecord(profile, bookmark)) merged.bookmarks += 1;
        }
        const incomingDeleted = [
          ...(Array.isArray(body?.deletedIds) ? body.deletedIds : []),
          ...(Array.isArray(bookmarkInput?.deletedIds) ? bookmarkInput.deletedIds : []),
        ];
        for (const rawId of incomingDeleted.slice(0, MAX_DELETED_IDS)) {
          const id = safeBookId(rawId);
          if (id && addTombstone(profile, id)) merged.bookmarks += 1;
        }

        if (body?.stats && typeof body.stats === 'object') {
          if (typeof body.stats.sessionId === 'string' && body.stats.sessionId.trim()) {
            const result = applyStatsDelta(profile, body.stats);
            merged.stats = result.applied;
          } else {
            merged.stats = mergeStatsTotals(profile, body.stats);
          }
        }

        if (body?.localBooks !== undefined) {
          const localResult = mergeLocalBooks(profile, body.localBooks, Date.now());
          merged.localBooks = localResult.applied;
        }

        if (merged.progress || merged.bookmarks || merged.stats || merged.localBooks) {
          profile.updatedAt = Date.now();
          await save();
        }
        return json(res, 200, { ok: true, merged, stats: statsView(profile) });
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      console.error('[profile]', req.method, pathname, error?.stack || error);
      if (!res.headersSent) {
        json(res, error?.status || 500, { error: String(error?.message || error) });
      } else {
        res.end();
      }
    }
  }

  /** Admin panel: identity + activity only, never the plaintext code. */

  return handle;
}
