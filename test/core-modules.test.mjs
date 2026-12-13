import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  timingSafeEqualText,
  hashWithPepper,
  signToken,
  verifyToken,
} from '../server/auth.js';
import { atomicWrite } from '../server/atomic.js';
import { crc32, readZip, writeZip, ZipError } from '../server/zip.js';
import { buildEpub } from '../server/epub.js';
import {
  sha256Buffer,
  parseSeriesFromTitle,
  extractEpubMeta,
} from '../server/epub-meta.js';
import {
  normalizeNewlines,
  escapeXml,
  decodeEntities,
  classifyHeading,
  splitPlainText,
} from '../server/text.js';
import { normalizeBookTags, LocalBookError } from '../server/local-books.js';
import { __test as cloudTest } from '../server/cloud.js';
import { __test__ as ttsTest } from '../server/tts.js';

test('server/auth: timingSafeEqualText, hashWithPepper, signToken/verifyToken', () => {
  assert.equal(timingSafeEqualText('secret-123', 'secret-123'), true);
  assert.equal(timingSafeEqualText('secret-123', 'secret-124'), false);
  assert.equal(timingSafeEqualText('short', 'much-longer-string'), false);

  const h1 = hashWithPepper('123456', 'pepper-a');
  const h2 = hashWithPepper('123456', 'pepper-a');
  const h3 = hashWithPepper('123456', 'pepper-b');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 64);

  const secret = 'unit-test-hmac-secret';
  const now = Date.now();
  const token = signToken({ sub: 'user-1', iat: now }, secret);
  const decoded = verifyToken(token, secret, 60_000);
  assert.equal(decoded?.sub, 'user-1');

  // Tampered payload or wrong secret must be rejected
  assert.equal(verifyToken(`${token}x`, secret, 60_000), null);
  assert.equal(verifyToken(token, 'wrong-secret', 60_000), null);
  assert.equal(verifyToken('not-a-valid-token', secret, 60_000), null);

  // Expired token must be rejected
  const oldToken = signToken({ sub: 'user-1', iat: now - 120_000 }, secret);
  assert.equal(verifyToken(oldToken, secret, 60_000), null);
});

test('server/atomic: atomicWrite creates file atomically without leftover temp files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-atomic-'));
  try {
    const target = path.join(dir, 'nested', 'state.json');
    await atomicWrite(target, JSON.stringify({ step: 1 }), 'utf8');
    assert.equal(await fs.readFile(target, 'utf8'), '{"step":1}');

    await atomicWrite(target, JSON.stringify({ step: 2 }), 'utf8');
    assert.equal(await fs.readFile(target, 'utf8'), '{"step":2}');

    const entries = await fs.readdir(path.dirname(target));
    assert.deepEqual(entries, ['state.json']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('server/zip: writeZip/readZip round-trip and malformed zip rejection', () => {
  const payload = Buffer.from('hello wenkuweb zip', 'utf8');
  assert.equal(typeof crc32(payload), 'number');

  const archive = writeZip([
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'utf8'), store: true },
    { name: 'META-INF/hello.txt', data: payload },
  ]);
  const entries = readZip(archive);
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  assert.equal(byName.get('mimetype').toString('utf8'), 'application/epub+zip');
  assert.equal(byName.get('META-INF/hello.txt').toString('utf8'), 'hello wenkuweb zip');

  assert.throws(() => readZip(Buffer.from('not a zip file')), ZipError);
});

test('server/epub + server/epub-meta: buildEpub -> extractEpubMeta & parseSeriesFromTitle', () => {
  assert.equal(sha256Buffer(Buffer.from('abc')).length, 64);

  const s1 = parseSeriesFromTitle('刀剑神域 第03卷');
  assert.equal(s1.series, '刀剑神域');
  assert.equal(s1.volume, '第03卷');

  const s2 = parseSeriesFromTitle('无职转生 Vol.12');
  assert.equal(s2.series, '无职转生');
  assert.equal(s2.volume, 'Vol.12');

  const epubBuf = buildEpub({
    title: '测试轻小说 第01卷',
    author: '测试作者',
    chapters: [{ title: '第一章 序幕', html: '<p>正文内容</p>' }],
  });
  const meta = extractEpubMeta(epubBuf, 'fallback.epub');
  assert.equal(meta.ok, true);
  assert.equal(meta.title, '测试轻小说 第01卷');
  assert.equal(meta.author, '测试作者');

  const parsed = parseSeriesFromTitle(meta.title);
  assert.equal(parsed.series, '测试轻小说');
  assert.equal(parsed.volume, '第01卷');
});

test('server/text: normalizeNewlines, escapeXml, decodeEntities, classifyHeading, splitPlainText', () => {
  assert.equal(normalizeNewlines('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(escapeXml('<tag a="1">&\'</tag>'), '&lt;tag a=&quot;1&quot;&gt;&amp;&apos;&lt;/tag&gt;');
  assert.equal(decodeEntities('&lt;hello&gt; &amp; &#65;'), '<hello> & A');
  assert.equal(classifyHeading('第一卷 序章'), 1);
  assert.equal(classifyHeading('第一章 起始'), 2);
  assert.equal(classifyHeading('普通正文段落'), 0);

  const chapters = splitPlainText('第一章 初遇\n\n这是第一段。\n\n第二章 重逢\n\n这是第二段。');
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].title, '第一章 初遇');
  assert.equal(chapters[1].title, '第二章 重逢');
});

test('server/local-books: normalizeBookTags folds full-width, dedupes, and rejects invalid input', () => {
  assert.deepEqual(normalizeBookTags(['奇幻，冒险', '冒险', 'ＳｃｉＦｉ']), ['奇幻', '冒险', 'SciFi']);
  assert.throws(() => normalizeBookTags('not-an-array'), LocalBookError);
});

test('server/cloud (__test): SSRF private IP detection blocks loopback/RFC1918/link-local', () => {
  assert.equal(cloudTest.isPrivateIp('127.0.0.1'), true);
  assert.equal(cloudTest.isPrivateIp('10.0.0.5'), true);
  assert.equal(cloudTest.isPrivateIp('192.168.1.1'), true);
  assert.equal(cloudTest.isPrivateIp('169.254.169.254'), true);
  assert.equal(cloudTest.isPrivateIp('::1'), true);
  assert.equal(cloudTest.isPrivateIp('93.184.216.34'), false);
});

test('server/tts (__test__): privateAddress guard, normalizeText, and buildSsml XML escaping', () => {
  assert.equal(ttsTest.privateAddress('127.0.0.1'), true);
  assert.equal(ttsTest.privateAddress('10.1.2.3'), true);
  assert.equal(ttsTest.privateAddress('8.8.8.8'), false);

  const voice = ttsTest.VOICES[0];
  assert.ok(voice?.id && voice?.locale);
  const ssml = ttsTest.buildSsml({
    text: '你好 <世界> & "测试"',
    voice,
    rate: '+0%',
    pitch: '+0Hz',
  });
  assert.match(ssml, /&lt;世界&gt;/);
  assert.match(ssml, /&amp;/);
});
