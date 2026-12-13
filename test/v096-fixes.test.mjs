import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertBufferAsync } from '../server/convert.js';
import { buildEpub } from '../server/epub.js';
import { extractPdfTextAsync } from '../server/pdf.js';
import { __test__ as ttsTest, handle as handleTts } from '../server/tts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

async function waitReady(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`server did not become ready at ${baseUrl}`);
}

function mockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = '';
  return {
    headersSent: false,
    writableEnded: false,
    req: { method: 'POST', headers: {} },
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) {
        headers.set(String(k).toLowerCase(), v);
      }
    },
    end(chunk) {
      if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.writableEnded = true;
    },
    on() {},
    once() {},
    destroy() {
      this.writableEnded = true;
    },
    get result() {
      return { statusCode, headers: Object.fromEntries(headers), body };
    },
  };
}

test('v0.9.6 fix #1: Dockerfile HEALTHCHECK targets /api/health instead of /api/library', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/api\/health/);
  assert.doesNotMatch(dockerfile, /HEALTHCHECK[\s\S]*\/api\/library/);
});

test('v0.9.6 fix #2: server/tts enforces invite gate, per-IP rate limits, and custom endpoint auth', async () => {
  ttsTest.resetRateLimits();

  // 1. Invite gate blocks anonymous access to /api/tts/voices
  {
    const res = mockRes();
    const handled = await handleTts(
      { method: 'GET', socket: { remoteAddress: '203.0.113.10' }, headers: {} },
      res,
      new URL('http://localhost/api/tts/voices'),
      {
        requireAccess(_req, r) {
          r.writeHead(403, { 'content-type': 'application/json' });
          r.end(JSON.stringify({ error: 'invite_required' }));
          return false;
        },
      }
    );
    assert.equal(handled, true);
    assert.equal(res.result.statusCode, 403);
  }

  // 2. /api/tts/custom blocks anonymous callers without admin or bound profile
  {
    const res = mockRes();
    const handled = await handleTts(
      { method: 'POST', socket: { remoteAddress: '203.0.113.11' }, headers: {} },
      res,
      new URL('http://localhost/api/tts/custom'),
      {
        requireAccess: () => true,
        isAdmin: () => false,
        hasProfile: () => false,
        readBody: async () => Buffer.from('{}'),
      }
    );
    assert.equal(handled, true);
    assert.equal(res.result.statusCode, 403);
  }

  // 3. Per-IP rate limit triggers 429 + Retry-After on POST /api/tts
  const prevLimit = process.env.TTS_RATE_LIMIT_PER_MIN;
  const prevForce = process.env.TTS_TEST_FORCE_503;
  process.env.TTS_RATE_LIMIT_PER_MIN = '2';
  process.env.TTS_TEST_FORCE_503 = '1';
  ttsTest.resetRateLimits();
  try {
    for (let i = 0; i < 2; i += 1) {
      const res = mockRes();
      await handleTts(
        { method: 'POST', socket: { remoteAddress: '203.0.113.20' }, headers: {} },
        res,
        new URL('http://localhost/api/tts'),
        { requireAccess: () => true }
      );
      assert.equal(res.result.statusCode, 503);
    }
    const limited = mockRes();
    await handleTts(
      { method: 'POST', socket: { remoteAddress: '203.0.113.20' }, headers: {} },
      limited,
      new URL('http://localhost/api/tts'),
      { requireAccess: () => true }
    );
    assert.equal(limited.result.statusCode, 429);
    assert.ok(Number(limited.result.headers['retry-after']) >= 1);
  } finally {
    if (prevLimit === undefined) delete process.env.TTS_RATE_LIMIT_PER_MIN;
    else process.env.TTS_RATE_LIMIT_PER_MIN = prevLimit;
    if (prevForce === undefined) delete process.env.TTS_TEST_FORCE_503;
    else process.env.TTS_TEST_FORCE_503 = prevForce;
    ttsTest.resetRateLimits();
  }
});

test('v0.9.6 fix #3 & #1 live HTTP: chapter cache headers respect ?v=, hidden flag, and invite gate; /api/health stays 200 under invite gate', async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wk-v096-http-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminToken = 'v096-test-admin-token-9876543210';

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ADMIN_TOKEN: adminToken,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitReady(baseUrl);

  // Upload a minimal EPUB as admin
  const epubBuf = buildEpub({
    title: '缓存测试书',
    author: '测试作者',
    chapters: [{ title: '第一章', html: '<p>正文内容测试</p>' }],
  });
  const uploadRes = await fetch(`${baseUrl}/api/books?title=${encodeURIComponent('缓存测试书')}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${adminToken}`,
      'content-type': 'application/epub+zip',
    },
    body: epubBuf,
  });
  assert.equal(uploadRes.status, 200);
  const book = await uploadRes.json();
  assert.ok(book.id);

  // Wait for background pre-parse to produce meta.json & ch/000.json
  let structure = null;
  for (let i = 0; i < 40; i += 1) {
    const r = await fetch(`${baseUrl}/api/books/${book.id}/structure`);
    if (r.status === 200) {
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      structure = await r.json();
      break;
    }
    await new Promise((r2) => setTimeout(r2, 100));
  }
  assert.ok(structure && structure.chapters.length > 0, 'book should finish pre-parsing');

  // Unversioned chapter URL must NOT be immutable
  const chNoVer = await fetch(`${baseUrl}/api/books/${book.id}/ch/0`);
  assert.equal(chNoVer.status, 200);
  assert.equal(chNoVer.headers.get('cache-control'), 'public, max-age=3600');

  // Versioned chapter URL gets 1-year immutable cache
  const chWithVer = await fetch(`${baseUrl}/api/books/${book.id}/ch/0?v=1-abc`);
  assert.equal(chWithVer.status, 200);
  assert.equal(chWithVer.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // Enable Invite Gate
  const cfgRes = await fetch(`${baseUrl}/api/admin/config`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${adminToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ inviteGateEnabled: true, inviteCodes: ['WK-TEST-0960'] }),
  });
  assert.equal(cfgRes.status, 200);

  // /api/health MUST remain 200 even when Invite Gate is enabled (Docker HEALTHCHECK)
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);

  // /api/library and /api/tts/voices MUST block anonymous requests with 403
  const libBlocked = await fetch(`${baseUrl}/api/library`);
  assert.equal(libBlocked.status, 403);
  const ttsBlocked = await fetch(`${baseUrl}/api/tts/voices`);
  assert.equal(ttsBlocked.status, 403);

  // Under Invite Gate, even versioned chapter responses for authorized callers MUST be private, no-store
  const chPrivate = await fetch(`${baseUrl}/api/books/${book.id}/ch/0?v=1-abc`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(chPrivate.status, 200);
  assert.equal(chPrivate.headers.get('cache-control'), 'private, no-store');
  assert.equal(chPrivate.headers.get('cdn-cache-control'), 'no-store');
  assert.match(String(chPrivate.headers.get('vary') || ''), /cookie/i);
});

test('v0.9.6 fix #4: extractPdfTextAsync & convertBufferAsync work asynchronously without breaking invalid/valid PDFs', async () => {
  await assert.rejects(() => extractPdfTextAsync(Buffer.from('not a pdf')), /PDF/);

  // Minimal valid PDF with Tj text stream (works even without system pdftotext via zlib fallback)
  const minimalPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj << /Length 44 >> stream\nBT /F1 12 Tf (Hello Async PDF World) Tj ET\nendstream endobj\n%%EOF\n',
    'latin1'
  );
  const res = await extractPdfTextAsync(minimalPdf);
  assert.match(res.text, /Hello Async PDF World/);

  const converted = await convertBufferAsync({ name: 'async-demo.pdf', buffer: minimalPdf });
  assert.equal(converted.title, 'async-demo');
  assert.ok(converted.chapters.length >= 1);
  assert.match(converted.chapters[0].html, /Hello Async PDF World/);
});
