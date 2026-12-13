import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ConvertError,
  convertBuffer,
  convertMarkdown,
  convertHtml,
  convertFb2,
  convertRtf,
} from '../server/convert.js';
import { writeZip } from '../server/zip.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

test('server/convert: TXT, Markdown (with data-URI image), HTML, ZIP, FB2, and RTF conversions', () => {
  // 1. TXT multi-chapter split
  const txtBuf = Buffer.from(
    '第一章 起点\n\n这是第一段正文内容。\n\n第二章 远行\n\n这是第二章的正文内容。',
    'utf8'
  );
  const txtRes = convertBuffer({ name: '测试小说.txt', buffer: txtBuf });
  assert.equal(txtRes.title, '测试小说');
  assert.ok(txtRes.chapters.length >= 2);
  assert.match(txtRes.chapters[0].html, /第一段正文内容/);

  // 2. Markdown with headings & inline PNG data URI
  const md = [
    '# 星海物语',
    '',
    '## 第一章 相遇',
    '',
    '正文段落一。',
    '',
    `![封面图](data:image/png;base64,${TINY_PNG_BASE64})`,
    '',
    '## 第二章 启程',
    '',
    '正文段落二。',
  ].join('\n');
  const mdRes = convertBuffer({ name: 'story.md', buffer: Buffer.from(md, 'utf8') });
  assert.equal(mdRes.title, '星海物语');
  assert.ok(mdRes.chapters.length >= 2);
  assert.equal(mdRes.images.length, 1);
  assert.equal(mdRes.images[0].mime, 'image/png');

  // 3. HTML strips dangerous <script> tags and extracts title/author
  const html = `<!doctype html><html><head><title>网页小说</title><meta name="author" content="测试作者"><script>alert(1)</script></head><body><h1>序章</h1><p>安全正文内容。</p></body></html>`;
  const htmlRes = convertBuffer({ name: 'book.html', buffer: Buffer.from(html, 'utf8') });
  assert.equal(htmlRes.title, '网页小说');
  assert.ok(htmlRes.chapters.length >= 1);
  const combinedHtml = htmlRes.chapters.map((c) => c.html).join('\n');
  assert.match(combinedHtml, /安全正文内容/);
  assert.doesNotMatch(combinedHtml, /<script/i);

  // 4. ZIP archive containing chapter text files
  const zipBuf = writeZip([
    { name: '01-ch1.txt', data: Buffer.from('第一章 内容A\n\n段落一', 'utf8') },
    { name: '02-ch2.txt', data: Buffer.from('第二章 内容B\n\n段落二', 'utf8') },
  ]);
  const zipRes = convertBuffer({ name: '合集.zip', buffer: zipBuf });
  assert.equal(zipRes.title, '合集');
  assert.ok(zipRes.chapters.length >= 2);

  // 5. FB2 minimal valid XML
  const fb2 = `<?xml version="1.0" encoding="utf-8"?>
  <FictionBook>
    <description><title-info><book-title>FB2 测试书</book-title><author><first-name>A</first-name><last-name>B</last-name></author></title-info></description>
    <body><section><title><p>第一章</p></title><p>FB2 正文内容。</p></section></body>
  </FictionBook>`;
  const fb2Res = convertFb2(Buffer.from(fb2, 'utf8'), { fallbackTitle: 'fallback' });
  assert.equal(fb2Res.title, 'FB2 测试书');
  assert.ok(fb2Res.chapters.length >= 1);
  assert.match(fb2Res.chapters[0].html, /FB2 正文内容/);

  // 6. RTF minimal valid document
  const rtf = String.raw`{\rtf1\ansi\deff0 Hello WenkuWeb RTF body paragraph.\par Second line here.}`;
  const rtfRes = convertRtf(Buffer.from(rtf, 'utf8'), { fallbackTitle: 'RTF 书' });
  assert.ok(rtfRes.chapters.length >= 1);
  assert.match(rtfRes.chapters[0].html, /Hello WenkuWeb RTF body paragraph/);

  // Direct helper smoke
  assert.ok(convertMarkdown('hello world', { fallbackTitle: 'M' }).chapters.length >= 1);
  assert.ok(convertHtml('<p>hello html</p>', { fallbackTitle: 'H' }).chapters.length >= 1);
});

test('server/convert: rejects unsupported extensions, empty buffers, malformed binaries, and chapter overflow', () => {
  // Unsupported extension / missing extension
  assert.throws(
    () => convertBuffer({ name: 'malware.exe', buffer: Buffer.from('abc') }),
    (err) => err instanceof ConvertError && /不支持的格式/.test(err.message)
  );
  assert.throws(
    () => convertBuffer({ name: 'noext', buffer: Buffer.from('abc') }),
    ConvertError
  );

  // Empty or non-Buffer input
  assert.throws(
    () => convertBuffer({ name: 'empty.txt', buffer: Buffer.alloc(0) }),
    (err) => err instanceof ConvertError && /上传内容为空/.test(err.message)
  );
  assert.throws(
    () => convertBuffer({ name: 'empty.txt', buffer: 'not-a-buffer' }),
    ConvertError
  );

  // Whitespace-only / empty content
  assert.throws(
    () => convertBuffer({ name: 'blank.txt', buffer: Buffer.from('   \n\t  ', 'utf8') }),
    ConvertError
  );
  assert.throws(
    () => convertBuffer({ name: 'blank.html', buffer: Buffer.from('<html><body>   </body></html>', 'utf8') }),
    ConvertError
  );

  // Corrupted binary formats must throw ConvertError cleanly
  const garbage = Buffer.from('NOT_A_VALID_BINARY_ARCHIVE_OR_DOCUMENT');
  for (const name of ['broken.zip', 'broken.docx', 'broken.mobi', 'broken.fb2']) {
    assert.throws(
      () => convertBuffer({ name, buffer: garbage }),
      ConvertError,
      `expected ConvertError for malformed ${name}`
    );
  }

  // Chapter overflow (> 1000 chapters)
  const hugeMd = Array.from({ length: 1005 }, (_, i) => `## Chapter ${i + 1}\n\nParagraph ${i + 1}.`).join('\n\n');
  assert.throws(
    () => convertBuffer({ name: 'too-many.md', buffer: Buffer.from(hugeMd, 'utf8') }),
    (err) => err instanceof ConvertError && /1000/.test(err.message)
  );
});
