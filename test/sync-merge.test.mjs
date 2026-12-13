import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureProfile } from '../server/profile/schema.js';
import {
  activeShelfIds,
  addTombstone,
  applyStatsDelta,
  bookmarksView,
  historyView,
  mergeBookmarkRecord,
  mergeHistory,
  mergeProgressRecord,
  mergeShelf,
} from '../server/profile/sync-merge.js';

function freshProfile() {
  return ensureProfile({ id: 'p-test', nickname: '测试读者', createdAt: 1000 });
}

test('server/profile/sync-merge: progress LWW keeps newer updatedAt and rejects stale updates', () => {
  const profile = freshProfile();
  const r1 = mergeProgressRecord(profile, 'book-1', {
    cfi: 'ch:1:100',
    percent: 25,
    updatedAt: 2000,
  });
  assert.equal(r1, true);
  assert.equal(profile.progress['book-1'].cfi, 'ch:1:100');

  const stale = mergeProgressRecord(profile, 'book-1', {
    cfi: 'ch:0:10',
    percent: 5,
    updatedAt: 1500,
  });
  assert.equal(stale, false);
  assert.equal(profile.progress['book-1'].cfi, 'ch:1:100');

  const newer = mergeProgressRecord(profile, 'book-1', {
    cfi: 'ch:2:200',
    percent: 60,
    updatedAt: 3000,
  });
  assert.equal(newer, true);
  assert.equal(profile.progress['book-1'].percent, 60);
});

test('server/profile/sync-merge: bookmarks union and tombstone deletion honour LWW timestamps', () => {
  const profile = freshProfile();
  mergeBookmarkRecord(profile, {
    id: 'bm-1',
    bookId: 'book-1',
    cfi: 'ch:1:50',
    quote: '经典摘录',
    createdAt: 1000,
    updatedAt: 2000,
  });
  assert.equal(bookmarksView(profile).length, 1);

  // Delete via tombstone
  assert.equal(addTombstone(profile, 'bm-1'), true);
  assert.equal(bookmarksView(profile).filter((b) => !b.deleted).length, 0);

  // Re-merging an older bookmark must not resurrect the tombstone
  const resurrected = mergeBookmarkRecord(profile, {
    id: 'bm-1',
    bookId: 'book-1',
    cfi: 'ch:1:50',
    quote: '经典摘录',
    createdAt: 1000,
    updatedAt: 2500,
  });
  assert.equal(resurrected, false);
  assert.equal(bookmarksView(profile).filter((b) => !b.deleted).length, 0);
});

test('server/profile/sync-merge: shelf merge honours tombstones and history keeps latest per book', () => {
  const profile = freshProfile();
  mergeShelf(profile, ['book-a', 'book-b'], [], 1000);
  assert.deepEqual(activeShelfIds(profile).sort(), ['book-a', 'book-b']);

  // Remove book-a at t=2000
  mergeShelf(profile, ['book-b'], [{ id: 'book-a', updatedAt: 2000 }], 2000);
  assert.deepEqual(activeShelfIds(profile), ['book-b']);

  // History merges and deduplicates by bookId keeping latest timestamp
  mergeHistory(
    profile,
    [
      { bookId: 'book-a', visitedAt: 1000, title: '旧记录' },
      { bookId: 'book-b', visitedAt: 1500, title: '书B' },
    ],
    1500
  );
  mergeHistory(profile, [{ bookId: 'book-a', visitedAt: 2500, title: '新记录' }], 2500);
  const { history: hist } = historyView(profile);
  assert.equal(hist[0].bookId, 'book-a');
  assert.equal(hist[0].visitedAt, 2500);
});

test('server/profile/sync-merge: applyStatsDelta deduplicates by sessionId', () => {
  const profile = freshProfile();
  const first = applyStatsDelta(profile, {
    sessionId: 'sess-1',
    deltaSeconds: 120,
    deltaTurns: 15,
    perBookDelta: { 'book-1': 120 },
  });
  const dup = applyStatsDelta(profile, {
    sessionId: 'sess-1',
    deltaSeconds: 120,
    deltaTurns: 15,
    perBookDelta: { 'book-1': 120 },
  });
  assert.equal(first.applied, true);
  assert.equal(dup.applied, false);
  assert.equal(profile.stats.totalSeconds, 120);
  assert.equal(profile.stats.totalTurns, 15);
  assert.equal(profile.stats.perBook['book-1'], 120);
});
