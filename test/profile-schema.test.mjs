import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanNickname,
  dayKey,
  finiteTimestamp,
  nicknameChars,
  nonNegativeInt,
  nonNegativeNumber,
  normalizeLocalBookMeta,
  normalizeLocalBookTags,
  plainObject,
  safeBookId,
  stableJson,
  stripControlChars,
} from '../server/profile/schema.js';

test('server/profile/schema: basic sanitizers and validators preserve current behavior', () => {
  assert.equal(safeBookId('book_01-ABC'), 'book_01-ABC');
  assert.equal(safeBookId('../etc/passwd'), null);
  assert.equal(safeBookId(''), null);

  assert.equal(cleanNickname('  小明\u0007\n  '), '小明');
  assert.equal(nicknameChars('A中'), 2);

  assert.equal(nonNegativeInt(-5), 0);
  assert.equal(nonNegativeInt(12.9, 10), 10);
  assert.equal(nonNegativeNumber(3.5, 10), 3.5);
  assert.equal(finiteTimestamp(1700000000.8), 1700000000);
  assert.equal(finiteTimestamp(-1), 0);

  assert.equal(dayKey('2026-12-13'), '2026-12-13');
  assert.equal(dayKey('2026/12/13'), null);

  assert.equal(plainObject({ a: 1 }), true);
  assert.equal(plainObject([]), false);
  assert.equal(plainObject(null), false);

  assert.equal(stableJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  assert.equal(stripControlChars('a\u0000\nb'), 'ab');
  assert.equal(stripControlChars('a\u0000\nb', { keepNewlines: true }), 'a\nb');
});

test('server/profile/schema: normalizeLocalBookTags and normalizeLocalBookMeta', () => {
  assert.deepEqual(normalizeLocalBookTags(['ａｂｃ，轻小说、科幻', 'ABC']), ['abc', '科幻']);
  assert.equal(normalizeLocalBookTags('not-an-array'), null);

  const meta = normalizeLocalBookMeta(
    {
      id: 'local_1',
      title: '  测试\n书名  ',
      author: ' 作者 ',
      summary: '第一行\n第二行',
      tags: ['奇幻', '本地导入'],
      category: ' 轻小说 ',
      at: 12345.9,
    },
    'fallback'
  );
  assert.deepEqual(meta, {
    id: 'local_1',
    title: '测试书名',
    author: '作者',
    summary: '第一行\n第二行',
    tags: ['奇幻'],
    category: '轻小说',
    at: 12345,
  });

  assert.equal(normalizeLocalBookMeta({ title: '   ', at: 1 }, 'id1'), null);
});
