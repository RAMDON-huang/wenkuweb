import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PARSE_VERSION, parseEpubToDisk } from '../server/chapter-parser.js';
import { buildEpub } from '../server/epub.js';

test('server/chapter-parser: parses EPUB to disk, strips unsafe HTML, and supports idempotent vs force reparse', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wk-ch-parser-'));
  t.after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const epubBuf = buildEpub({
    title: '解析器测试卷',
    author: '测试作者',
    chapters: [
      {
        title: '第一章 序幕',
        html:
          '<h1>第一章 序幕</h1>' +
          '<p>第一段<strong>加粗</strong>与<em>斜体</em>内容。</p>' +
          '<script>window.__xss=1</script>' +
          '<iframe src="https://evil.example"></iframe>' +
          '<p onclick="alert(1)">第二段安全正文</p>',
      },
      {
        title: '第二章 尾声',
        html: '<p>尾声段落内容。</p>',
      },
    ],
  });

  const bookId = 'test-book-0001';
  const first = await parseEpubToDisk({
    bookId,
    epubBuffer: epubBuf,
    parsedRoot: tmpDir,
    bookMeta: { title: '解析器测试卷', author: '测试作者' },
  });

  assert.equal(first.ok, true);
  assert.equal(first.skipped, false);
  assert.equal(first.meta.v, PARSE_VERSION);
  assert.equal(first.meta.chapters.length, 2);
  assert.ok(typeof first.meta.source.sha256 === 'string' && first.meta.source.sha256.length === 64);
  assert.ok(Number(first.meta.parsedAt) > 0);

  const ch0Path = path.join(tmpDir, bookId, 'ch', '000.json');
  assert.equal(fs.existsSync(ch0Path), true);
  const ch0 = JSON.parse(await fsp.readFile(ch0Path, 'utf8'));
  const combinedHtml = ch0.blocks.map((b) => b.html || b.text || '').join('\n');
  assert.match(combinedHtml, /第一段/);
  assert.match(combinedHtml, /第二段安全正文/);
  assert.doesNotMatch(combinedHtml, /<script/i);
  assert.doesNotMatch(combinedHtml, /<iframe/i);
  assert.doesNotMatch(combinedHtml, /onclick=/i);

  // Idempotent second run with same buffer skips reparsing
  const second = await parseEpubToDisk({
    bookId,
    epubBuffer: epubBuf,
    parsedRoot: tmpDir,
    bookMeta: { title: '解析器测试卷', author: '测试作者' },
  });
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);

  // Force reparse regenerates meta.json
  const forced = await parseEpubToDisk({
    bookId,
    epubBuffer: epubBuf,
    parsedRoot: tmpDir,
    bookMeta: { title: '解析器测试卷', author: '测试作者' },
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.skipped, false);
});
