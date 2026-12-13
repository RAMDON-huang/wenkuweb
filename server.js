import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createFontService } from './server/fonts.js';
import { createImportService } from './server/import-service.js';
import { atomicWrite } from './server/atomic.js';
import {
  appendSetCookie,
  isSecureRequest,
  json,
  noStore,
  readBody,
  readJsonBody,
  sendFile,
  serializedCookie,
} from './server/http-util.js';
import { createAuth, loadOrCreateSecret } from './server/auth.js';
import { createActivityLog } from './server/activity.js';
import { createAdminService } from './server/admin.js';
import { createProfileService } from './server/profile-store.js';
import { createLocalBooksService, normalizeBookPatch } from './server/local-books.js';
import { createSiteConfig } from './server/site-config.js';
import { sha256Buffer } from './server/epub-meta.js';
import { parseEpubToDisk } from './server/chapter-parser.js';
import { clearCoverThumbs } from './server/cover-thumbs.js';
import { extractToc } from './server/toc.js';
import { createProgressStore } from './server/progress-store.js';
import { createBooksRoutes } from './server/routes/books.js';
import { createProgressRoutes } from './server/routes/progress.js';
import { createStaticRoutes } from './server/routes/static.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const EPUB_DIR = path.join(DATA, 'epub');
const COVER_DIR = path.join(DATA, 'covers');
const PROGRESS_DIR = path.join(DATA, 'progress');
const LIB_FILE = path.join(DATA, 'library.json');
const ACTIVITY_FILE = path.join(DATA, 'activity-log.jsonl');
const CACHE_DIR = path.join(DATA, 'cache');
const TOC_CACHE_DIR = path.join(CACHE_DIR, 'toc');
const PARSED_DIR = path.join(DATA, 'parsed');
const WARM_ON_IMPORT = process.env.WARM_ON_IMPORT === '1' || process.env.WARM_ON_IMPORT === 'true';
const WARM_INCLUDE_FILE = process.env.WARM_INCLUDE_FILE === '1' || process.env.WARM_INCLUDE_FILE === 'true';
const INBOX_DIR = process.env.INBOX_DIR ? path.resolve(process.env.INBOX_DIR) : path.join(DATA, 'inbox');

const {
  loadProgress,
  saveProgress,
  withProgress,
  exportAnonymousProgress,
  restoreAnonymousProgress,
  purgeProgressForBook,
} = createProgressStore({ progressDir: PROGRESS_DIR });

const STARTED_AT = Date.now();
const activityLog = createActivityLog({ file: ACTIVITY_FILE });
const RECENT_ERRORS = [];
function recordServerError(method, pathname, message) {
  RECENT_ERRORS.unshift({
    at: Date.now(),
    method: String(method || ''),
    pathname: String(pathname || ''),
    message: String(message || '').slice(0, 400),
  });
  if (RECENT_ERRORS.length > 50) RECENT_ERRORS.length = 50;
}

const PORT = Number(process.env.PORT || 4321);
// '::' = 双栈：同一端口同时接受 IPv4（IPv4-mapped）与 IPv6，Windows/Linux 均可。
const HOST = process.env.HOST || '::';

let APP_VERSION = '0.5.0';
try {
  APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || APP_VERSION;
} catch {}

function walkPublicFiles(dir, base = dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkPublicFiles(full, base, out);
    } else if (ent.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function computeBuildId() {
  if (process.env.BUILD_ID) return String(process.env.BUILD_ID).trim();
  const hash = crypto.createHash('sha256');
  hash.update(APP_VERSION);
  for (const rel of walkPublicFiles(PUB)) {
    hash.update('\0');
    hash.update(rel);
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(path.join(PUB, rel)));
    } catch {}
  }
  return `${APP_VERSION}-${hash.digest('hex').slice(0, 10)}`;
}
const BUILD_ID = computeBuildId();

await fsp.mkdir(EPUB_DIR, { recursive: true });
await fsp.mkdir(COVER_DIR, { recursive: true });
await fsp.mkdir(PROGRESS_DIR, { recursive: true });
await fsp.mkdir(TOC_CACHE_DIR, { recursive: true });
await fsp.mkdir(PARSED_DIR, { recursive: true });
await fsp.mkdir(INBOX_DIR, { recursive: true });

let library = [];
try {
  library = JSON.parse(await fsp.readFile(LIB_FILE, 'utf8'));
  if (!Array.isArray(library)) library = [];
} catch {
  library = [];
}

let writeChain = Promise.resolve();
function saveLibrary() {
  const body = JSON.stringify(library, null, 2);
  // Recover the chain after a failed write so one transient error cannot
  // permanently stop every future library save.
  writeChain = writeChain
    .catch((error) => console.error('[library] previous save failed:', error?.message || error))
    .then(() => atomicWrite(LIB_FILE, body, 'utf8'));
  return writeChain;
}

/**
 * Shared by POST /api/books (EPUB upload), POST /api/import, and NAS inbox scan.
 * @param {{ title: any, author: any, summary?: any, series?: any, volume?: any, tags?: any, buffer: any, hasCover?: boolean, sha256?: any }} input
 */
async function storeBook({ title, author, summary, series, volume, tags, buffer, hasCover = false, sha256 }) {
  const id = crypto.randomUUID();
  await atomicWrite(path.join(EPUB_DIR, `${id}.epub`), buffer);
  const book = {
    id,
    title,
    author,
    size: buffer.length,
    sha256: sha256 || sha256Buffer(buffer),
    hasCover,
    hidden: false,
    addedAt: Date.now(),
  };
  if (typeof summary === 'string' && summary.trim()) book.summary = summary.trim().slice(0, 2000);
  if (typeof series === 'string' && series.trim()) book.series = series.trim().slice(0, 80);
  if (typeof volume === 'string' && volume.trim()) book.volume = volume.trim().slice(0, 40);
  if (Array.isArray(tags) && tags.length) book.tags = tags.slice(0, 30);
  library.push(book);
  await saveLibrary();
  // 异步预解析按章静态产物：失败不阻塞入库，失败时标记 parsed:false 让阅读器自动回退整本模式
  scheduleParseAndWarm(book, buffer);
  return book;
}

function warmParsedEndpoints(bookId) {
  if (!WARM_ON_IMPORT) return;
  const host = HOST === '::' || HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  const paths = [`/api/books/${encodeURIComponent(bookId)}/structure`, `/api/books/${encodeURIComponent(bookId)}/ch/0`];
  if (WARM_INCLUDE_FILE) paths.push(`/api/books/${encodeURIComponent(bookId)}/file`);
  for (const reqPath of paths) {
    try {
      const req = http.get({ hostname: host, port: PORT, path: reqPath, timeout: 15000 }, (res) => {
        res.resume();
      });
      req.on('error', (err) => {
        console.warn(`[warm] ${reqPath} failed:`, err?.message || err);
      });
    } catch (err) {
      console.warn(`[warm] ${reqPath} error:`, err?.message || err);
    }
  }
}

const pendingParseIds = new Set();

async function parseBookNow(book, epubBuffer = null) {
  if (!book?.id || pendingParseIds.has(book.id)) return false;
  pendingParseIds.add(book.id);
  try {
    const buf = epubBuffer || (await fsp.readFile(path.join(EPUB_DIR, `${book.id}.epub`)));
    const res = await parseEpubToDisk({
      bookId: book.id,
      epubBuffer: buf,
      parsedRoot: PARSED_DIR,
      bookMeta: book,
    });
    const live = library.find((b) => b.id === book.id);
    if (live && live.parsed !== true) {
      live.parsed = true;
      await saveLibrary().catch(() => {});
    }
    if (res.ok) warmParsedEndpoints(book.id);
    return Boolean(res.ok);
  } catch (err) {
    console.error(`[parsed] ${book.id} (${book.title}) 解析失败，回退旧路径:`, err?.message || err);
    const live = library.find((b) => b.id === book.id);
    if (live && live.parsed !== false) {
      live.parsed = false;
      await saveLibrary().catch(() => {});
    }
    return false;
  } finally {
    pendingParseIds.delete(book.id);
  }
}

function scheduleParseAndWarm(book, epubBuffer = null) {
  if (!book?.id || pendingParseIds.has(book.id)) return;
  setImmediate(() => {
    void parseBookNow(book, epubBuffer);
  });
}

function scheduleStartupPreparse() {
  setTimeout(async () => {
    try {
      const todo = library.filter((b) => {
        if (!b?.id) return false;
        const metaFile = path.join(PARSED_DIR, b.id, 'meta.json');
        const epubFile = path.join(EPUB_DIR, `${b.id}.epub`);
        return !fs.existsSync(metaFile) && fs.existsSync(epubFile);
      });
      if (!todo.length) return;
      console.log(`[parsed] 后台预解析队列启动：共 ${todo.length} 本待解析书籍`);
      let okCount = 0;
      for (const b of todo) {
        const ok = await parseBookNow(b);
        if (ok) okCount += 1;
        await new Promise((r) => setTimeout(r, 250));
      }
      console.log(`[parsed] 后台预解析完成：${okCount}/${todo.length} 本`);
    } catch (err) {
      console.error('[parsed] 后台预解析队列异常:', err?.message || err);
    }
  }, 8000);
}

async function writeCover(bookId, buffer) {
  await atomicWrite(path.join(COVER_DIR, `${bookId}.jpg`), buffer);
  await clearCoverThumbs(CACHE_DIR, bookId);
}

async function deleteBookById(id) {
  const before = library.length;
  library = library.filter((b) => b.id !== id);
  if (library.length === before) return null;
  await saveLibrary();
  const cleaned = await purgeProgressForBook(id);
  booksRoutes.invalidateTocMemory(id);
  await fsp.rm(path.join(EPUB_DIR, `${id}.epub`), { force: true });
  await fsp.rm(path.join(COVER_DIR, `${id}.jpg`), { force: true });
  await fsp.rm(path.join(TOC_CACHE_DIR, `${id}.json`), { force: true });
  await fsp.rm(path.join(PARSED_DIR, id), { recursive: true, force: true });
  await clearCoverThumbs(CACHE_DIR, id);
  if (cleaned) console.log(`[books] 删除 ${id}：清理 ${cleaned} 个 progress 文件中的该书进度`);
  return { progressEntriesRemoved: cleaned };
}

const PATCH_JSON_LIMIT = 12 * 1024 * 1024;

/**
 * PATCH /api/books/:id for a book in the public library: admin-only (checked
 * by the route), field whitelist + length validation, then an atomic rewrite
 * of data/library.json. A cover payload is written through the same atomic
 * writer and rolled back if the library save fails.
 */
async function patchPublicBook(req, res, book) {
  let body;
  try {
    body = await readJsonBody(req, PATCH_JSON_LIMIT);
  } catch (error) {
    return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
  }

  let fields;
  try {
    ({ fields } = normalizeBookPatch(body, { titleMax: 120, authorMax: 80, emptyAuthor: '佚名' }));
  } catch (error) {
    return json(res, error.status || 400, { error: error?.message || '参数不合法' });
  }

  const cover = Object.hasOwn(fields, 'cover') ? fields.cover : undefined;
  delete fields.cover;

  const position = library.indexOf(book);
  if (position < 0) return json(res, 404, { error: 'not found' });

  const coverFile = path.join(COVER_DIR, `${book.id}.jpg`);
  let previousCover = null;
  if (cover !== undefined) {
    try {
      previousCover = await fsp.readFile(coverFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (cover === null) await fsp.rm(coverFile, { force: true });
    else await atomicWrite(coverFile, cover.data);
    await clearCoverThumbs(CACHE_DIR, book.id);
  }

  const next = { ...book, ...fields, updatedAt: Date.now() };
  if (cover !== undefined) next.hasCover = cover !== null;
  library[position] = next;
  try {
    await saveLibrary();
  } catch (error) {
    library[position] = book;
    if (cover !== undefined) {
      try {
        if (previousCover) await atomicWrite(coverFile, previousCover);
        else await fsp.rm(coverFile, { force: true });
        await clearCoverThumbs(CACHE_DIR, book.id);
      } catch (restoreError) {
        console.error('[books] 封面回滚失败:', restoreError?.message || restoreError);
      }
    }
    throw error;
  }
  return json(res, 200, { ok: true, book: next });
}

const READER_COOKIE = 'wk_reader';
const READER_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

function cookieReader(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)wk_reader=([A-Za-z0-9_-]{6,64})/);
  return m ? m[1] : null;
}

function newReaderId() {
  return crypto.randomBytes(9).toString('base64url');
}

/**
 * Lazy visitor identity: wk_reader is only issued by the dynamic endpoints
 * that actually read/write it (/api/reader, /api/library, /api/progress/*).
 * Static assets, covers, fonts and EPUB files must never carry Set-Cookie,
 * otherwise an ESA/CDN edge cache can hand one reader's id to another.
 * Secure follows isSecureRequest (TLS socket or X-Forwarded-Proto: https).
 */
function ensureReader(req, res) {
  const existing = cookieReader(req);
  if (existing) return existing;
  const readerId = newReaderId();
  appendSetCookie(
    res,
    serializedCookie(READER_COOKIE, readerId, {
      maxAge: READER_COOKIE_MAX_AGE,
      secure: isSecureRequest(req),
    })
  );
  return readerId;
}

// Configurable upload ceiling for converted imports: MAX_IMPORT_MB (1–512),
// defaulting to the historical 100 MiB. import-service keeps its own compile
// time constant for safety; the injected readBody is what actually enforces
// the runtime value, so no edit to that out-of-scope module is needed.
const MAX_IMPORT_MB = (() => {
  const value = Number(process.env.MAX_IMPORT_MB);
  if (!Number.isFinite(value)) return 100;
  return Math.min(512, Math.max(1, Math.floor(value)));
})();
const IMPORT_LIMIT_BYTES = MAX_IMPORT_MB * 1024 * 1024;
const UPLOAD_LIMIT_BYTES = Math.max(120 * 1024 * 1024, IMPORT_LIMIT_BYTES);

const fontService = await createFontService({
  rootDir: ROOT,
  dataDir: DATA,
  readBody,
  json,
});
const importService = createImportService({
  json,
  readBody: (req) => readBody(req, IMPORT_LIMIT_BYTES),
  saveBook: storeBook,
});

// Identity: persistent HMAC pepper/cookie secret + in-memory admin sessions.
const secret = await loadOrCreateSecret(DATA);
const auth = createAuth({ adminToken: process.env.ADMIN_TOKEN, dataDir: DATA });
const profileService = await createProfileService({ dataDir: DATA, secret });
const siteConfig = await createSiteConfig({ dataDir: DATA, secret, auth, profileStore: profileService });
const adminService = createAdminService({
  auth,
  profileStore: profileService,
  siteConfig,
  appVersion: APP_VERSION,
  buildId: BUILD_ID,
  startedAt: STARTED_AT,
  dataDir: DATA,
  epubDir: EPUB_DIR,
  coverDir: COVER_DIR,
  cacheDir: path.join(DATA, 'cache'),
  progressDir: PROGRESS_DIR,
  inboxDir: INBOX_DIR,
  getLibrary: () => library,
  setLibrary: (next) => {
    library = next;
  },
  saveLibrary,
  storeBook,
  deleteBookById,
  writeCover,
  extractTocFromEntries: extractToc,
  exportAnonymousProgress,
  restoreAnonymousProgress,
  getRecentErrors: () => [...RECENT_ERRORS],
  activityLog,
});
// Private per-profile local books. Kept completely separate from `library`:
// /api/library must stay the public (admin-managed) collection only.
const localBooksService = await createLocalBooksService({
  dataDir: DATA,
  requireProfile: profileService.requireProfile,
  readBody,
  readJsonBody,
  json,
  sendFile,
});

// TTS/Cloud modules are optional sibling files written by other tracks. Each is
// imported at most once; absence or a module crash never takes the core down.
const OPTIONAL_MODULES = [
  { name: 'tts', spec: './server/tts.js' },
  { name: 'cloud', spec: './server/cloud.js' },
];
const optionalCache = new Map();
const moduleCtx = {
  isAdmin: (req) => auth.isAdmin(req),
  requireAdmin: (req, res) => auth.requireAdmin(req, res),
  requireAccess: (req, res) => siteConfig.requireAccess(req, res),
  hasProfile: (req) => Boolean(profileService.currentProfile(req)),
  readBody,
  json,
  noStore,
  sendFile,
  dataDir: DATA,
};

const booksRoutes = createBooksRoutes({
  epubDir: EPUB_DIR,
  coverDir: COVER_DIR,
  parsedDir: PARSED_DIR,
  cacheDir: CACHE_DIR,
  tocCacheDir: TOC_CACHE_DIR,
  uploadLimitBytes: UPLOAD_LIMIT_BYTES,
  readLib: () => library,
  saveLibrary,
  storeBook,
  writeCover,
  deleteBookById,
  patchPublicBook,
  scheduleParseAndWarm,
  ensureReader,
  loadProgress,
  withProgress,
  siteConfig,
  auth,
  localBooksService,
  activityLog,
});

const progressRoutes = createProgressRoutes({
  ensureReader,
  loadProgress,
  saveProgress,
});

const staticRoutes = createStaticRoutes({
  publicDir: PUB,
  buildId: BUILD_ID,
});

async function loadOptionalModule(entry) {
  if (optionalCache.has(entry.name)) return optionalCache.get(entry.name);
  let mod = null;
  const file = path.join(ROOT, entry.spec);
  if (!fs.existsSync(file)) {
    console.log(`[modules] ${entry.spec} 不存在，已跳过（文件出现后重启生效）`);
  } else {
    try {
      const imported = await import(entry.spec);
      if (imported && typeof imported.handle === 'function') {
        mod = imported;
      } else {
        console.error(`[modules] ${entry.spec} 未导出 handle，已跳过`);
      }
    } catch (error) {
      console.error(`[modules] ${entry.spec} 加载失败:`, error?.stack || error);
    }
  }
  optionalCache.set(entry.name, mod);
  return mod;
}

async function handleOptionalModules(req, res, url) {
  for (const entry of OPTIONAL_MODULES) {
    const mod = await loadOptionalModule(entry);
    if (!mod) continue;
    try {
      const handled = await mod.handle(req, res, url, moduleCtx);
      if (handled) return true;
    } catch (error) {
      console.error(`[modules] ${entry.name} 处理失败:`, error?.stack || error);
      if (!res.headersSent) json(res, 500, { error: `${entry.name} 模块处理失败` });
      else res.end();
      return true;
    }
  }
  return false;
}

/** Every state-changing API is admin-only (loopback fallback without ADMIN_TOKEN). */
function isProtectedWrite(method, pathname) {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  // PATCH /api/books/:id is the one book write that can also target a private
  // local book owned by the current wk_profile reader. The route itself picks
  // `auth.requireAdmin` for public ids and profile ownership for local ids.
  if (method === 'PATCH' && /^\/api\/books\/[A-Za-z0-9-]{8,64}$/.test(pathname)) return false;
  return (
    pathname === '/api/import' ||
    pathname === '/api/books' ||
    pathname.startsWith('/api/books/') ||
    pathname === '/api/fonts' ||
    pathname.startsWith('/api/fonts/')
  );
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return json(res, 400, { error: 'bad path' });
  }

  // 访客身份不再在请求入口无条件签发（静态资源会因此串 Cookie），
  // 只由 /api/reader、/api/library、/api/progress/* 在真正需要时 ensureReader()。

  try {
    if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      return json(res, 200, { ok: true, version: APP_VERSION, buildId: BUILD_ID });
    }

    if (pathname === '/api/reader') {
      return json(res, 200, { id: ensureReader(req, res) });
    }

    if (pathname === '/api/invite/status' || pathname === '/api/invite/verify') {
      return await siteConfig.handlePublicInvite(req, res, pathname);
    }

    if (isProtectedWrite(req.method, pathname) && !auth.requireAdmin(req, res)) {
      return;
    }

    if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
      return await adminService.handle(req, res, url, pathname);
    }

    if (pathname === '/api/profile' || pathname.startsWith('/api/profile/')) {
      return await profileService.handle(req, res, url, pathname);
    }

    if (pathname === '/api/local' || pathname.startsWith('/api/local/')) {
      return await localBooksService.handle(req, res, url, pathname);
    }

    if (pathname === '/api/import') {
      return await importService.handle(req, res, url);
    }

    if (pathname.startsWith('/api/fonts')) {
      return await fontService.handle(req, res, pathname, url);
    }

    if (await booksRoutes.handle(req, res, url, pathname)) return;

    if (await progressRoutes.handle(req, res, pathname)) return;

    // Optional TTS/Cloud modules registered by sibling tracks.
    if (await handleOptionalModules(req, res, url)) return;

    return await staticRoutes.handle(req, res, pathname);
  } catch (err) {
    console.error('[error]', req.method, pathname, err?.message || err);
    recordServerError(req.method, pathname, err?.message || err);
    if (!res.headersSent) {
      json(res, err?.status || 500, { error: String(err?.message || err) });
    } else {
      res.end();
    }
  }
});

function announce(host) {
  const dualStack = host === '::';
  const shown = dualStack ? 'localhost' : host === '0.0.0.0' ? '127.0.0.1' : host;
  const extra = dualStack ? '  （IPv4 127.0.0.1 + IPv6 [::1] 双栈监听）' : '';
  console.log(
    `\n  轻小说文库 · WEB\n  http://${shown}:${PORT}${extra}\n  data: ${DATA}\n  fonts: ${
      fontService.catalog.length
    } 款目录\n  admin: ${auth.tokenConfigured ? 'ADMIN_TOKEN 已启用' : '未设置 ADMIN_TOKEN（仅本机可写）'}\n`
  );
}

// '::' 在 Windows/Linux 上都是双栈（IPv4-mapped + IPv6）。极少数系统禁用了
// IPv6 时回退到 0.0.0.0，保证服务仍能启动而不是直接崩掉。
function startListening(host) {
  const onError = (error) => {
    server.removeListener('error', onError);
    if (host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(error?.code)) {
      console.error(`[listen] '::' 双栈监听失败（${error.code}），回退到 0.0.0.0`);
      startListening('0.0.0.0');
      return;
    }
    console.error('[listen] 启动失败:', error);
    process.exitCode = 1;
  };
  server.once('error', onError);
  server.listen(PORT, host, () => {
    server.removeListener('error', onError);
    announce(host);
    scheduleStartupPreparse();
  });
}

startListening(HOST);
