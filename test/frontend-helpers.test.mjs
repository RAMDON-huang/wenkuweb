import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampPercent,
  mergeBookMetaLocal,
  mergeDailyLocal,
  mergeHourlyLocal,
  mergeSessionsLocal,
  normalizePending,
  parseJson,
  sanitizeHistoryRecord,
  sanitizeStatsDetail,
  sanitizeStatsSnapshot,
  shelfEntriesFromMap,
  shelfEntryId,
  stableStringify,
} from '../public/js/profile-sync-helpers.js';
import {
  backupMergeSecondsMap,
  backupMergeStats,
  buildVoiceRequest,
  normalizeVoiceAuthorization,
  parseVoiceParams,
} from '../public/js/settings-helpers.js';

test('public/js/profile-sync-helpers: stats sanitization and monotonic local merges', () => {
  assert.equal(clampPercent(1.5), 1);
  assert.equal(clampPercent(-0.2), 0);
  assert.equal(clampPercent('bad'), 0);

  const snap = sanitizeStatsSnapshot({
    totalSeconds: 123.9,
    totalTurns: -5,
    bookSeconds: { 'valid-book': 88.4, '../bad': 999, zero: 0 },
  });
  assert.deepEqual(snap, { totalSeconds: 123, totalTurns: 0, bookSeconds: { 'valid-book': 88 } });

  const daily = mergeDailyLocal(
    { '2026-12-01': { seconds: 100, turns: 5, books: { b1: 100 }, firstAt: 2000, lastAt: 3000 } },
    { '2026-12-01': { seconds: 180, turns: 4, books: { b1: 80, b2: 90 }, firstAt: 1500, lastAt: 4000 } }
  );
  assert.equal(daily['2026-12-01'].seconds, 180);
  assert.equal(daily['2026-12-01'].turns, 5);
  assert.deepEqual(daily['2026-12-01'].books, { b1: 100, b2: 90 });
  assert.equal(daily['2026-12-01'].firstAt, 1500);
  assert.equal(daily['2026-12-01'].lastAt, 4000);

  const hourly = mergeHourlyLocal({ '2026-12-01': { 9: { b1: 50 } } }, { '2026-12-01': { 9: { b1: 80, b2: 20 } } });
  assert.deepEqual(hourly['2026-12-01']['9'], { b1: 80, b2: 20 });

  const sessions = mergeSessionsLocal(
    [{ id: 's1', seconds: 60, turns: 3, startedAt: 2000, endedAt: 2500, bookIds: ['b1'] }],
    [{ id: 's1', seconds: 90, turns: 5, startedAt: 1800, endedAt: 3000, bookIds: ['b2'] }]
  );
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].seconds, 90);
  assert.equal(sessions[0].startedAt, 1800);
  assert.deepEqual(sessions[0].bookIds, ['b1', 'b2']);

  const meta = mergeBookMetaLocal(
    { b1: { firstOpenedAt: 3000, maxProgress: 0.3, lastReadAt: 4000 } },
    { b1: { firstOpenedAt: 2000, completedAt: 5000, maxProgress: 1, lastReadAt: 5000 } }
  );
  assert.deepEqual(meta.b1, { firstOpenedAt: 2000, completedAt: 5000, maxProgress: 1, lastReadAt: 5000 });

  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.deepEqual(parseJson('bad-json', { fallback: true }), { fallback: true });
  assert.equal(normalizePending({ sessionId: 's1', deltaSeconds: 0, deltaTurns: 0 }), null);
  assert.equal(normalizePending({ sessionId: 's1', deltaSeconds: 30 })?.deltaSeconds, 30);

  assert.equal(shelfEntryId({ id: 'book_1' }), 'book_1');
  assert.equal(shelfEntryId('../bad'), '');
  const { ids, removed } = shelfEntriesFromMap(
    new Map([['b1', 2000]]),
    new Map([
      ['b1', 1000],
      ['b2', 3000],
    ])
  );
  assert.deepEqual(ids, [{ id: 'b1', updatedAt: 2000 }]);
  assert.deepEqual(removed, [{ id: 'b2', updatedAt: 3000 }]);

  assert.equal(sanitizeHistoryRecord({ bookId: 'b1', visitedAt: 100, percent: 0.5 })?.bookId, 'b1');
  assert.equal(sanitizeHistoryRecord({ bookId: 'b1', visitedAt: 0 }), null);
  assert.ok(sanitizeStatsDetail({ daily: {}, hourlyByDay: {}, sessions: [], bookMeta: {} }));
});

test('public/js/settings-helpers: backupMergeStats strips touch privacy fields and voice helpers validate input', () => {
  assert.deepEqual(backupMergeSecondsMap({ a: 10 }, { a: 5, b: 20 }), { a: 10, b: 20 });

  const merged = backupMergeStats(
    {
      totalSeconds: 200,
      daily: { '2026-12-01': { seconds: 100, turns: 10, books: { b1: 100 }, firstAt: 500, lastAt: 900 } },
      taps: [1, 2, 3],
      touchMap: { x: 1 },
    },
    {
      totalSeconds: 350,
      perBook: { b1: 350 },
      daily: { '2026-12-01': { seconds: 150, turns: 8, books: { b1: 150 }, firstAt: 400, lastAt: 1200 } },
      sessions: [{ id: 's1', seconds: 50, startedAt: 400, endedAt: 450, bookIds: ['b1'] }],
      bookMeta: { b1: { firstOpenedAt: 400, completedAt: 1200, maxProgress: 1, lastReadAt: 1200 } },
    }
  );
  assert.equal(merged.totalSeconds, 350);
  assert.equal(merged.bookSeconds.b1, 350);
  assert.equal(merged.daily['2026-12-01'].firstAt, 400);
  assert.equal('taps' in merged, false);
  assert.equal('touchMap' in merged, false);

  assert.deepEqual(parseVoiceParams('{"speed":1.2,"hd":true,"lang":"zh"}'), { speed: 1.2, hd: true, lang: 'zh' });
  assert.throws(() => parseVoiceParams('[1,2]'), /JSON 对象/);
  assert.throws(() => parseVoiceParams('{"bad key":1}'), /参数名不合法/);

  assert.equal(normalizeVoiceAuthorization('my-secret-key'), 'Bearer my-secret-key');
  assert.equal(normalizeVoiceAuthorization('Token abc'), 'Token abc');
  assert.throws(() => normalizeVoiceAuthorization('line1\nline2'), /换行/);

  const req = buildVoiceRequest(
    {
      url: 'https://example.com/tts',
      voice: 'v1',
      textField: 'input',
      authorization: 'Bearer k',
      params: { pitch: 1 },
    },
    '你好'
  );
  assert.equal(req.url, '/api/tts/custom');
  assert.equal(req.body.textField, 'input');
  assert.equal(req.body.authorization, 'Bearer k');
});
