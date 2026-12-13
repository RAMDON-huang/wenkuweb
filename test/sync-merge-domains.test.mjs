import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activityView,
  ensureProfile,
  illustrationsView,
  localBooksView,
  mergeLocalBooks,
  momentsView,
  organizationView,
  prefsView,
  statsView,
} from '../server/profile/schema.js';
import {
  mergeActivityExtras,
  mergeIllustrations,
  mergeMoments,
  mergeOrganization,
  mergePrefs,
  mergeStatsSnapshot,
  normalizeBookmark,
  normalizeBookmarkRanges,
  normalizeBookmarkStyle,
} from '../server/profile/sync-merge.js';

function freshProfile() {
  return ensureProfile({ id: 'p-domain', nickname: '域同步测试', createdAt: 1000 });
}

test('server/profile/sync-merge: bookmark style, ranges, and full normalizeBookmark', () => {
  assert.deepEqual(normalizeBookmarkStyle({ markStyle: 'highlight', color: 'amber', note: '重点' }), {
    markStyle: 'highlight',
    color: 'amber',
    note: '重点',
  });
  assert.equal(normalizeBookmarkStyle(null), undefined);
  assert.equal(normalizeBookmarkStyle('underline'), 'underline');

  const ranges = normalizeBookmarkRanges([
    { chapterId: 2, startParagraph: 1, startOffset: 10, endParagraph: 1, endOffset: 25, contentRevision: 'v1' },
    null,
    [],
  ]);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].chapterId, 2);
  assert.equal(ranges[0].endOffset, 25);

  const bm = normalizeBookmark({
    id: 'bm-rich',
    bookId: 'book-1',
    cfi: 'epubcfi(/6/4)',
    text: '摘录文本',
    style: { markStyle: 'outline', color: 'blue' },
    ranges,
    updatedAt: 2000,
  });
  assert.equal(bm?.id, 'bm-rich');
  assert.equal(bm?.ranges?.length, 1);
});

test('server/profile/sync-merge: mergeStatsSnapshot & mergeActivityExtras keep monotonic maxima and earliest opens', () => {
  const profile = freshProfile();
  const changed = mergeStatsSnapshot(
    profile,
    {
      totalSeconds: 600,
      totalTurns: 40,
      perBook: { book1: 600 },
      daily: {
        '2026-12-10': { seconds: 300, turns: 20, books: { book1: 300 }, firstAt: 2000, lastAt: 3000 },
      },
      hourlyByDay: {
        '2026-12-10': { 21: { book1: 300 } },
      },
      sessions: [{ id: 's1', seconds: 300, turns: 20, startedAt: 2000, endedAt: 3000, bookIds: ['book1'] }],
      bookMeta: { book1: { firstOpenedAt: 2000, maxProgress: 0.4, lastReadAt: 3000 } },
    },
    5000
  );
  assert.equal(changed, true);

  // Stale / smaller totals must not roll back; newer daily/bookMeta maxima merge upward
  mergeStatsSnapshot(
    profile,
    {
      totalSeconds: 100,
      totalTurns: 5,
      daily: {
        '2026-12-10': { seconds: 450, turns: 25, books: { book1: 450 }, firstAt: 1500, lastAt: 4000 },
      },
      bookMeta: { book1: { firstOpenedAt: 1500, completedAt: 4500, maxProgress: 1, lastReadAt: 4500 } },
    },
    6000
  );

  const view = statsView(profile);
  assert.equal(view.totalSeconds, 600);
  assert.equal(view.daily['2026-12-10'].seconds, 450);
  assert.equal(view.daily['2026-12-10'].firstAt, 1500);
  assert.equal(view.bookMeta.book1.completedAt, 4500);

  assert.equal(
    mergeActivityExtras(
      profile,
      {
        firstOpenedAt: 1200,
        completions: { book1: { completedAt: 4500, title: '测试书' } },
      },
      7000
    ),
    true
  );
  const act = activityView(profile);
  assert.equal(act.firstOpenedAt, 1200);
  assert.equal(act.completions[0].bookId, 'book1');
  assert.equal(act.completions[0].completedAt, 4500);
});

test('server/profile/sync-merge: mergeOrganization, mergeMoments, mergeIllustrations, mergePrefs, and mergeLocalBooks', () => {
  const profile = freshProfile();

  assert.equal(
    mergeOrganization(
      profile,
      {
        categories: [{ id: 'cat1', name: '收藏', updatedAt: 2000 }],
        bookCategories: { book1: { value: 'cat1', updatedAt: 2000 } },
        blockedTags: ['剧透'],
        recentSearches: ['狼与香辛料'],
      },
      2000
    ),
    true
  );
  const org = organizationView(profile);
  assert.equal(org.categories.length, 1);
  assert.equal(org.bookCategories.book1, 'cat1');

  assert.equal(
    mergeMoments(
      profile,
      {
        startedAt: 1500,
        moments: { first_night: { kind: 'night', earnedAt: 2500, value: 1 } },
        presentedIds: ['first_night'],
      },
      2500
    ),
    true
  );
  const mom = momentsView(profile);
  assert.equal(mom.startedAt, 1500);
  assert.ok(mom.moments.first_night);
  assert.ok(mom.presented.includes('first_night'));

  assert.equal(
    mergeIllustrations(
      profile,
      {
        books: {
          book1: {
            placements: [{ id: 'ill-1', chapterId: 0, paragraphIndex: 3, src: 'img/1.jpg', updatedAt: 3000 }],
          },
        },
      },
      3000
    ),
    true
  );
  assert.equal(illustrationsView(profile).books.book1.placements.length, 1);

  // Tombstone removal wins with newer timestamp
  assert.equal(
    mergeIllustrations(profile, { books: { book1: { removed: [{ id: 'ill-1', updatedAt: 4000 }] } } }, 4000),
    true
  );
  assert.equal(illustrationsView(profile).books.book1.placements.length, 0);

  assert.equal(mergePrefs(profile, { prefs: { theme: 'night', fontSize: 18 }, prefsAt: { theme: 2000 } }, 2000), true);
  // Stale pref update ignored
  assert.equal(mergePrefs(profile, { prefs: { theme: 'day' }, prefsAt: { theme: 1000 } }, 3000), false);
  assert.equal(prefsView(profile).prefs.theme, 'night');

  const localMerged = mergeLocalBooks(
    profile,
    [{ id: 'loc1', title: '本机书', author: '作者', summary: '简介', tags: ['科幻'], at: 5000 }],
    5000
  );
  assert.equal(localMerged.changed, true);
  assert.equal(localMerged.applied, 1);
  assert.equal(localBooksView(profile).books.length, 1);
  assert.equal(localBooksView(profile).books[0].title, '本机书');
});
