import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMonetTokens, hexToHue, solveHct } from '../public/js/monet.js';
import {
  bookTagList,
  clampInt,
  collectRegionDynamicChips,
  densityCoverWidth,
  esc,
  formatBytes,
  formatDuration,
  gridDensityClassP2,
  normalizeGridDensity,
  wkCode,
} from '../public/js/pages/formatters.js';
import { resolveTapDirection } from '../public/js/reader/tap-zones.js';

test('public/js/reader/tap-zones: center toggles toolbar and both sides turn pages across layouts', () => {
  const std = { tapPaging: true, tapLayout: 'standard', writingMode: 'horizontal', tapBothSidesNext: false };
  // Standard horizontal: left < 28% prev, center 28..72% toolbar (0), right > 72% next
  assert.equal(resolveTapDirection(100, 400, 1000, 800, std), -1);
  assert.equal(resolveTapDirection(500, 400, 1000, 800, std), 0);
  assert.equal(resolveTapDirection(500, 790, 1000, 800, std), 0); // bottom center also toggles toolbar
  assert.equal(resolveTapDirection(900, 790, 1000, 800, std), 1); // bottom right turns next page
  assert.equal(resolveTapDirection(100, 790, 1000, 800, std), -1); // bottom left turns prev page

  // Vertical writing mode reverses left/right in standard mode
  const vert = { ...std, writingMode: 'vertical' };
  assert.equal(resolveTapDirection(100, 400, 1000, 800, vert), 1);
  assert.equal(resolveTapDirection(500, 400, 1000, 800, vert), 0);
  assert.equal(resolveTapDirection(900, 400, 1000, 800, vert), -1);

  // Both sides next
  const both = { ...std, tapBothSidesNext: true };
  assert.equal(resolveTapDirection(100, 400, 1000, 800, both), 1);
  assert.equal(resolveTapDirection(500, 400, 1000, 800, both), 0);
  assert.equal(resolveTapDirection(900, 400, 1000, 800, both), 1);

  // Right-hand & left-hand layouts + disabled tapPaging
  assert.equal(resolveTapDirection(600, 100, 1000, 800, { ...std, tapLayout: 'rightHand' }), -1);
  assert.equal(resolveTapDirection(600, 500, 1000, 800, { ...std, tapLayout: 'rightHand' }), 1);
  assert.equal(resolveTapDirection(200, 500, 1000, 800, { ...std, tapLayout: 'leftHand' }), 1);
  assert.equal(resolveTapDirection(100, 400, 1000, 800, { ...std, tapPaging: false }), 0);
});

test('public/js/pages/formatters: escaping, codes, bytes, durations, density aliases, and dynamic chips', () => {
  assert.equal(esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(wkCode('1234-abcd-ef'), 'WK-1234A');
  assert.equal(formatBytes(512), '1 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
  assert.equal(formatDuration(45), '45 秒');
  assert.equal(formatDuration(180), '3 分钟');
  assert.equal(formatDuration(5400), '1.5 小时');

  assert.equal(normalizeGridDensity('compact'), 'small');
  assert.equal(normalizeGridDensity('comfortable'), 'medium');
  assert.equal(normalizeGridDensity('spacious'), 'large');
  assert.equal(normalizeGridDensity('unknown'), 'auto');
  assert.equal(gridDensityClassP2('compact'), 'book-grid--small');
  assert.equal(densityCoverWidth('large'), 196);
  assert.equal(densityCoverWidth('auto'), 0);
  assert.equal(clampInt('120', 1, 100, 50), 100);
  assert.equal(clampInt('bad', 1, 100, 50), 50);

  const books = [
    { author: '支仓冻砂', tags: ['奇幻', '旅行'], category: '轻小说' },
    { author: '支仓冻砂', tags: ['奇幻'] },
    { author: '佚名', tags: ['科幻'] },
  ];
  assert.deepEqual(bookTagList(books[0]), ['奇幻', '旅行', '轻小说']);
  const chips = collectRegionDynamicChips(books);
  assert.equal(chips.authors.length, 1);
  assert.equal(chips.authors[0].label, '支仓冻砂');
  assert.equal(chips.authors[0].count, 2);
  assert.equal(chips.tags[0].label, '奇幻');
});

test('public/js/monet: HCT solver and light/dark Monet tokens produce valid hex colors', () => {
  const hue = hexToHue('#547D98');
  assert.ok(hue >= 0 && hue < 360);
  const rgb = solveHct(hue, 36, 40);
  assert.equal(rgb.length, 3);
  for (const ch of rgb) assert.ok(ch >= 0 && ch <= 255);

  const light = buildMonetTokens('#547D98', false);
  const dark = buildMonetTokens('#547D98', true);
  assert.match(light['--wk-primary'], /^#[0-9A-F]{6}$/);
  assert.match(dark['--wk-surface'], /^#[0-9A-F]{6}$/);
  assert.notEqual(light['--wk-surface'], dark['--wk-surface']);
});
