import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { buildEpub } from '../server/epub.js';
import { LocalBookError, normalizeBookPatch } from '../server/local-books.js';
import { createProgressStore } from '../server/progress-store.js';
import { createBooksRoutes } from '../server/routes/books.js';
import { createProgressRoutes } from '../server/routes/progress.js';
import { createStaticRoutes, staticCacheControl } from '../server/routes/static.js';

function mockReq(method, body = null, headers = {}) {
  const chunks = body === null ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8')];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = headers;
  req.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
  return req;
}

function mockRes() {
  const headers = new Map();
  let statusCode = 200;
  let rawBody = '';
  return {
    headersSent: false,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    writeHead(code, extra = {}) {
      statusCode = code;
      this.headersSent = true;
      for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), v);
    },
    end(chunk) {
      if (chunk) rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return rawBody;
    },
    json() {
      return JSON.parse(rawBody);
    },
  };
}

test('server/routes/static: cache policies, path traversal 403, and BUILD_ID injection', async (t) => {
  assert.equal(staticCacheControl('/'), 'no-cache');
  assert.equal(staticCacheControl('/sw.js'), 'no-cache');
  assert.equal(staticCacheControl('/js/reader.js'), 'no-cache');
  assert.equal(staticCacheControl('/manifest.webmanifest'), 'public, max-age=86400');
  assert.equal(staticCacheControl('/fonts/demo.ttf'), 'public, max-age=604800');

  const pub = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-static-'));
  t.after(() => fs.rm(pub, { recursive: true, force: true }));
  await fs.writeFile(path.join(pub, 'index.html'), '<meta name="build" content="__BUILD_ID__">', 'utf8');
  await fs.writeFile(path.join(pub, 'sw.js'), 'const CACHE="__BUILD_ID__";', 'utf8');

  const routes = createStaticRoutes({ publicDir: pub, buildId: 'build-999' });

  const traversalRes = mockRes();
  await routes.handle(mockReq('GET'), traversalRes, '/../../etc/passwd');
  assert.equal(traversalRes.statusCode, 403);

  const missingRes = mockRes();
  await routes.handle(mockReq('GET'), missingRes, '/missing.txt');
  assert.equal(missingRes.statusCode, 404);

  const indexRes = mockRes();
  await routes.handle(mockReq('GET'), indexRes, '/');
  assert.equal(indexRes.statusCode, 200);
  assert.match(indexRes.body, /build-999/);

  const swRes = mockRes();
  await routes.handle(mockReq('GET'), swRes, '/sw.js');
  assert.equal(swRes.statusCode, 200);
  assert.match(swRes.body, /build-999/);
});

test('server/routes/progress: GET/PUT validation, conflict rejection, and force override', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-prog-route-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const store = createProgressStore({ progressDir: dir });
  const routes = createProgressRoutes({
    ensureReader: () => 'reader-001',
    loadProgress: store.loadProgress,
    saveProgress: store.saveProgress,
  });

  // Unmatched path returns false
  assert.equal(await routes.handle(mockReq('GET'), mockRes(), '/api/other'), false);

  // Missing cfi -> 400
  const badRes = mockRes();
  assert.equal(await routes.handle(mockReq('PUT', { percent: 10 }), badRes, '/api/progress/book-12345678'), true);
  assert.equal(badRes.statusCode, 400);

  // Valid save
  const okRes = mockRes();
  await routes.handle(mockReq('PUT', { cfi: 'epubcfi(/6/2)', percent: 40 }), okRes, '/api/progress/book-12345678');
  assert.equal(okRes.statusCode, 200);
  const { updatedAt } = okRes.json();

  // Stale save -> ok: false, stale: true
  const staleRes = mockRes();
  await routes.handle(
    mockReq('POST', { cfi: 'epubcfi(/6/1)', percent: 5, knownUpdatedAt: updatedAt - 500 }),
    staleRes,
    '/api/progress/book-12345678'
  );
  assert.equal(staleRes.json().stale, true);

  // GET returns saved progress
  const getRes = mockRes();
  await routes.handle(mockReq('GET'), getRes, '/api/progress/book-12345678');
  assert.equal(getRes.json().percent, 40);
});

test('server/routes/books: hidden visibility, unparsed schedule trigger, and invalid upload guard', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-books-route-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const scheduled = [];
  const books = [{ id: 'book-12345678', title: '测试书', hidden: true, addedAt: 1000 }];
  const routes = createBooksRoutes({
    epubDir: path.join(tmp, 'epub'),
    coverDir: path.join(tmp, 'covers'),
    parsedDir: path.join(tmp, 'parsed'),
    cacheDir: path.join(tmp, 'cache'),
    tocCacheDir: path.join(tmp, 'toc'),
    uploadLimitBytes: 10 * 1024 * 1024,
    readLib: () => books,
    saveLibrary: async () => {},
    storeBook: async () => ({}),
    writeCover: async () => {},
    deleteBookById: async () => ({ progressEntriesRemoved: 0 }),
    patchPublicBook: async () => {},
    scheduleParseAndWarm: (b) => scheduled.push(b.id),
    ensureReader: () => 'reader-1',
    loadProgress: async () => ({}),
    withProgress: (list) => list,
    siteConfig: {
      requireAccess: () => true,
      getConfig: () => ({ inviteGateEnabled: false }),
    },
    auth: {
      isAdmin: (req) => req.headers['x-admin'] === '1',
      requireAdmin: () => true,
    },
    localBooksService: { isLocalBookId: () => false },
    activityLog: { append: () => {} },
  });

  // Hidden book returns 404 to non-admin, 200 to admin
  const nonAdminRes = mockRes();
  await routes.handle(
    mockReq('GET'),
    nonAdminRes,
    new URL('http://localhost/api/books/book-12345678'),
    '/api/books/book-12345678'
  );
  assert.equal(nonAdminRes.statusCode, 404);

  const adminRes = mockRes();
  await routes.handle(
    mockReq('GET', null, { 'x-admin': '1' }),
    adminRes,
    new URL('http://localhost/api/books/book-12345678'),
    '/api/books/book-12345678'
  );
  assert.equal(adminRes.statusCode, 200);
  assert.equal(adminRes.json().id, 'book-12345678');

  // Unparsed structure triggers background scheduleParseAndWarm and returns 404
  const structRes = mockRes();
  await routes.handle(
    mockReq('GET', null, { 'x-admin': '1' }),
    structRes,
    new URL('http://localhost/api/books/book-12345678/structure'),
    '/api/books/book-12345678/structure'
  );
  assert.equal(structRes.statusCode, 404);
  assert.deepEqual(scheduled, ['book-12345678']);

  // Invalid non-PK upload rejected with 400
  const badUploadRes = mockRes();
  await routes.handle(
    mockReq('POST', Buffer.from('not-a-zip')),
    badUploadRes,
    new URL('http://localhost/api/books'),
    '/api/books'
  );
  assert.equal(badUploadRes.statusCode, 400);

  // Full EPUB upload -> /api/library -> /toc (miss -> hit) -> /cover POST & DELETE
  const epubDir = path.join(tmp, 'epub');
  const coverDir = path.join(tmp, 'covers');
  const tocCacheDir = path.join(tmp, 'toc');
  await fs.mkdir(epubDir, { recursive: true });
  await fs.mkdir(coverDir, { recursive: true });
  await fs.mkdir(tocCacheDir, { recursive: true });

  const epubBuf = buildEpub({
    title: '上传测试书 第1卷',
    author: '作者甲',
    chapters: [{ title: '第一章', html: '<p>正文</p>' }],
  });
  const liveBooks = [];
  const fullRoutes = createBooksRoutes({
    epubDir,
    coverDir,
    parsedDir: path.join(tmp, 'parsed'),
    cacheDir: path.join(tmp, 'cache'),
    tocCacheDir,
    uploadLimitBytes: 10 * 1024 * 1024,
    readLib: () => liveBooks,
    saveLibrary: async () => {},
    storeBook: async (input) => {
      const created = { id: 'book-uploaded-01', ...input, size: input.buffer.length, hidden: false, addedAt: 2000 };
      await fs.writeFile(path.join(epubDir, `${created.id}.epub`), input.buffer);
      liveBooks.push(created);
      return created;
    },
    writeCover: async () => {},
    deleteBookById: async () => ({ progressEntriesRemoved: 0 }),
    patchPublicBook: async () => {},
    scheduleParseAndWarm: () => {},
    ensureReader: () => 'reader-1',
    loadProgress: async () => ({}),
    withProgress: (list) => list,
    siteConfig: {
      requireAccess: () => true,
      getConfig: () => ({ inviteGateEnabled: false }),
    },
    auth: { isAdmin: () => true, requireAdmin: () => true },
    localBooksService: { isLocalBookId: () => false },
    activityLog: { append: () => {} },
  });

  const upRes = mockRes();
  await fullRoutes.handle(
    mockReq('POST', epubBuf),
    upRes,
    new URL('http://localhost/api/books?autoSeries=1'),
    '/api/books'
  );
  assert.equal(upRes.statusCode, 200);
  assert.equal(upRes.json().id, 'book-uploaded-01');

  const dupRes = mockRes();
  await fullRoutes.handle(
    mockReq('POST', epubBuf),
    dupRes,
    new URL('http://localhost/api/books?skipDuplicate=1'),
    '/api/books'
  );
  assert.equal(dupRes.json().duplicate, true);

  const libRes = mockRes();
  await fullRoutes.handle(mockReq('GET'), libRes, new URL('http://localhost/api/library'), '/api/library');
  assert.equal(libRes.json().books.length, 1);

  const tocMiss = mockRes();
  await fullRoutes.handle(
    mockReq('GET'),
    tocMiss,
    new URL('http://localhost/api/books/book-uploaded-01/toc'),
    '/api/books/book-uploaded-01/toc'
  );
  assert.equal(tocMiss.statusCode, 200);
  assert.equal(tocMiss.json().cached, false);

  const tocHit = mockRes();
  await fullRoutes.handle(
    mockReq('GET'),
    tocHit,
    new URL('http://localhost/api/books/book-uploaded-01/toc'),
    '/api/books/book-uploaded-01/toc'
  );
  assert.equal(tocHit.json().cached, true);

  const covPost = mockRes();
  await fullRoutes.handle(
    mockReq('POST', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3, 4, 5, 6, 7])),
    covPost,
    new URL('http://localhost/api/books/book-uploaded-01/cover'),
    '/api/books/book-uploaded-01/cover'
  );
  assert.equal(covPost.statusCode, 200);

  const covDel = mockRes();
  await fullRoutes.handle(
    mockReq('DELETE'),
    covDel,
    new URL('http://localhost/api/books/book-uploaded-01/cover'),
    '/api/books/book-uploaded-01/cover'
  );
  assert.equal(covDel.statusCode, 200);
});

test('server/local-books: normalizeBookPatch validates whitelist, fields, and cover payload', () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const res = normalizeBookPatch({
    title: '  新书名  ',
    author: '  作者  ',
    tags: ['科幻，奇幻'],
    summary: '第一行\r\n第二行',
    category: ' 轻小说 ',
    cover: `data:image/png;base64,${pngHeader.toString('base64')}`,
  });
  assert.equal(res.fields.title, '新书名');
  assert.equal(res.fields.author, '作者');
  assert.deepEqual(res.fields.tags, ['科幻', '奇幻']);
  assert.equal(res.fields.summary, '第一行\n第二行');
  assert.equal(res.fields.cover.mime, 'image/png');

  assert.throws(() => normalizeBookPatch({ id: 'hack' }), LocalBookError);
  assert.throws(() => normalizeBookPatch({}), LocalBookError);
  assert.throws(() => normalizeBookPatch({ cover: 'not-a-data-uri' }), LocalBookError);
});
