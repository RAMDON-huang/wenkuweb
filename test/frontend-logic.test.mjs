import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChapterVersionToken } from '../public/js/chapter-cache.js';
import { autoSpreadGeometry, resolveLineMetrics } from '../public/js/reader-layout.js';
import {
  createSeriesDefinition,
  globalProgressFromVolumes,
  groupBooks,
  locateGlobalChapter,
  mergeSeriesDefinitions,
  parseVolume,
  stitchSeriesChapters,
} from '../public/js/series-groups.js';
import { computeReleaseVelocity, createShelfSimulation, rubberBand } from '../public/js/shelf/physics.js';

test('public/js/chapter-cache: buildChapterVersionToken tracks schema, sha256, and parsedAt', () => {
  assert.equal(
    buildChapterVersionToken({ v: 1, source: { sha256: 'abcdef1234567890' }, parsedAt: 1700000000000 }),
    '1-abcdef123456-1700000000000'
  );
  assert.equal(buildChapterVersionToken({ v: 2, source: { sha256: 'fedcba9876543210' } }), '2-fedcba987654');
  assert.equal(buildChapterVersionToken({ v: 1 }), '1');
});

test('public/js/series-groups: parseVolume, groupBooks, stitchSeriesChapters, and progress mapping', () => {
  const v1 = parseVolume('狼与香辛料 第一卷');
  assert.equal(v1.matched, true);
  assert.equal(v1.prefix, '狼与香辛料');
  assert.equal(v1.order, 1);

  const books = [
    { id: 'b2', title: '狼与香辛料 第2卷', author: '支仓冻砂', chapters: [{ label: '序' }, { label: '一' }] },
    {
      id: 'b1',
      title: '狼与香辛料 第1卷',
      author: '支仓冻砂',
      chapters: [{ label: '序' }, { label: '一' }, { label: '二' }],
    },
    { id: 'b3', title: '独立短篇集', author: '其他作者' },
  ];
  const grouped = groupBooks(books);
  assert.ok(Array.isArray(grouped.groups));
  const seriesEntry = grouped.groups.find((g) => Array.isArray(g.books) && g.books.length === 2);
  assert.ok(seriesEntry, 'should auto-group multi-volume series');
  assert.equal(seriesEntry.books[0].id, 'b1');
  assert.equal(seriesEntry.books[1].id, 'b2');

  const def = createSeriesDefinition({ id: 's-1', name: '狼与香辛料', bookIds: ['b1', 'b2'] }, 1000);
  const bundle = stitchSeriesChapters(def, books);
  assert.equal(bundle.totalChapters, 5);
  const loc = locateGlobalChapter(bundle, 3);
  assert.equal(loc.volumeIndex, 1);
  assert.equal(loc.localIndex, 0);

  const progress = globalProgressFromVolumes(bundle, { b1: 1, b2: 0.5 });
  assert.ok(progress.percent > 0.6 && progress.percent < 0.9);

  // Merge local & remote series definitions cleanly
  const merged = mergeSeriesDefinitions(
    [createSeriesDefinition({ id: 's-1', name: '旧名', bookIds: ['b1'] }, 1000)],
    [createSeriesDefinition({ id: 's-1', name: '新名', bookIds: ['b1', 'b2'] }, 2000)]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].name, '新名');
});

test('public/js/shelf/physics: rubberBand damping, velocity regression, and fling simulation converge', () => {
  assert.equal(rubberBand(0), 0);
  assert.equal(rubberBand(-4), 0);
  assert.ok(rubberBand(4) > 0 && rubberBand(4) < 4);

  const vel = computeReleaseVelocity(
    [
      { x: 0, t: 0 },
      { x: 100, t: 50 },
      { x: 200, t: 100 },
    ],
    100
  );
  assert.ok(vel > 1500 && vel < 2500);

  const sim = createShelfSimulation({ position: 0, velocity: 400, pitch: 80, count: 10, repeatFill: true });
  const endSec = sim.endTime();
  assert.ok(endSec > 0 && endSec <= 6);
  const samples = sim.sample([0, Math.ceil(endSec * 1000) + 50]);
  assert.equal(samples[0].done, false);
  assert.equal(samples[1].done, true);
  assert.ok(Number.isFinite(samples[1].focus));
});

test('public/js/reader-layout: resolveLineMetrics and autoSpreadGeometry produce valid bounds', () => {
  const metrics = resolveLineMetrics({ fontSize: 19, lineHeight: 1.72, availableHeight: 700 });
  assert.ok(metrics.pitch > 25 && metrics.pitch < 40);
  assert.ok(metrics.lines >= 15);
  assert.ok(metrics.usable <= 700);

  const narrow = autoSpreadGeometry({ width: 390, height: 844 });
  assert.equal(narrow.active, false);

  const wide = autoSpreadGeometry({ width: 1280, height: 800 });
  assert.equal(wide.active, true);
  assert.ok(wide.colW > 300);
});
