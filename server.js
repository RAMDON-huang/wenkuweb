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
import { readZip } from './server/zip.js';
import { createAuth, loadOrCreateSecret } from './server/auth.js';
import { createActivityLog } from './server/activity.js';
import { createAdminService } from './server/admin.js';
import { createProfileService } from './server/profile-store.js';
import { createLocalBooksService, normalizeBookPatch } from './server/local-books.js';
import { createSiteConfig } from './server/site-config.js';
import { extractEpubMeta, parseSeriesFromTitle, sha256Buffer } from './server/epub-meta.js';
import { parseEpubToDisk, assetMimeType, padChapterIndex } from './server/chapter-parser.js';
import { ensureCoverThumb, clearCoverThumbs, normalizeCoverWidth } from './server/cover-thumbs.js';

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

// Browser/CDN cache policy for the static shell. HTML and sw.js must stay
// fresh so a deploy is picked up immediately; versionless JS/CSS must also
// revalidate (the service worker owns long-lived offline caching) so a CDN
// edge can never keep serving a previous deploy for an hour; fonts and images
// rarely change and can be cached for a week.
function staticCacheControl(pathname) {
  if (pathname === '/' || pathname.endsWith('.html') || pathname === '/sw.js') return 'no-cache';
  if (pathname === '/manifest.webmanifest') return 'public, max-age=86400';
  if (pathname.startsWith('/js/') || pathname.startsWith('/css/')) return 'no-cache';
  if (
    pathname.startsWith('/vendor/') ||
    pathname.startsWith('/fonts/') ||
    pathname.startsWith('/branding/') ||
    pathname.startsWith('/assets/')
  ) {
    return 'public, max-age=604800';
  }
  return 'no-cache';
}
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
  tocMemory.delete(id);
  await fsp.rm(path.join(EPUB_DIR, `${id}.epub`), { force: true });
  await fsp.rm(path.join(COVER_DIR, `${id}.jpg`), { force: true });
  await fsp.rm(path.join(TOC_CACHE_DIR, `${id}.json`), { force: true });
  await fsp.rm(path.join(PARSED_DIR, id), { recursive: true, force: true });
  await clearCoverThumbs(CACHE_DIR, id);
  if (cleaned) console.log(`[books] 删除 ${id}：清理 ${cleaned} 个 progress 文件中的该书进度`);
  return { progressEntriesRemoved: cleaned };
}

async function exportAnonymousProgress() {
  const out = {};
  let names = [];
  try {
    names = (await fsp.readdir(PROGRESS_DIR)).filter((n) => n.endsWith('.json'));
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      const id = name.replace(/\.json$/, '');
      out[id] = JSON.parse(await fsp.readFile(path.join(PROGRESS_DIR, name), 'utf8'));
    } catch {}
  }
  return out;
}

async function restoreAnonymousProgress(map) {
  if (!map || typeof map !== 'object') return 0;
  let count = 0;
  for (const [id, data] of Object.entries(map)) {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) continue;
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    await atomicWrite(path.join(PROGRESS_DIR, `${id}.json`), JSON.stringify(data), 'utf8');
    count += 1;
  }
  return count;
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

function isPrivateBookResponse(book) {
  return book?.hidden === true || siteConfig.getConfig().inviteGateEnabled === true;
}

function bookCacheControl(book, publicPolicy) {
  return isPrivateBookResponse(book) ? 'private, no-store' : publicPolicy;
}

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

async function loadProgress(readerId) {
  try {
    return JSON.parse(await fsp.readFile(path.join(PROGRESS_DIR, `${readerId}.json`), 'utf8'));
  } catch {
    return {};
  }
}

// One chain per reader: debounced reader saves and sendBeacon/multi-tab writes
// are serialized so a read-modify-write cannot drop a newer position.
const progressChains = new Map();
function saveProgress(readerId, bookId, cfi, percent, { knownUpdatedAt = 0, force = false } = {}) {
  const previous = progressChains.get(readerId) || Promise.resolve();
  let next;
  next = previous
    .catch(() => {})
    .then(async () => {
      const all = await loadProgress(readerId);
      const prev = all[bookId];
      if (!force && knownUpdatedAt > 0 && prev && Number(prev.updatedAt || 0) > knownUpdatedAt) {
        return { stale: true, progress: prev };
      }
      const saved = { cfi, percent, updatedAt: Date.now() };
      all[bookId] = saved;
      await atomicWrite(path.join(PROGRESS_DIR, `${readerId}.json`), JSON.stringify(all), 'utf8');
      return { stale: false, progress: saved };
    });
  progressChains.set(readerId, next);
  const cleanup = () => {
    if (progressChains.get(readerId) === next) progressChains.delete(readerId);
  };
  next.then(cleanup, cleanup);
  return next;
}

function withProgress(books, progress) {
  return books.map((b) => ({
    ...b,
    progress: progress[b.id] || null,
  }));
}

/* ---------------- EPUB 目录解析 + data/cache/toc 缓存 ---------------- */

const tocMemory = new Map(); // bookId -> { stamp, source, chapters }

function dirOf(filePath) {
  const index = String(filePath || '').lastIndexOf('/');
  return index < 0 ? '' : filePath.slice(0, index + 1);
}

function readAttr(attrs, name) {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(String(attrs || ''));
  if (!match) return '';
  return match[2] ?? match[3] ?? '';
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body.charCodeAt(0) === 35 /* # */) {
      const code =
        body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const known = NAMED_ENTITIES[body.toLowerCase()];
    return known === undefined ? whole : known;
  });
}

function plainText(fragment) {
  return decodeEntities(String(fragment || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把 EPUB 内部相对 href 归一成 zip 根路径（与前端 parseBookChapters 一致）。 */
function resolveZipPath(baseDir, href) {
  let clean = String(href || '')
    .split('#')[0]
    .trim();
  if (!clean) return '';
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* 保留原始串 */
  }
  const stack = [];
  for (const segment of `${baseDir || ''}${clean}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  return stack.join('/');
}

function parseContainerPath(entries) {
  const container = entries.find((entry) => entry.name.toLowerCase() === 'meta-inf/container.xml');
  if (!container) return '';
  const rootfile = /<rootfile\b([^>]*?)\/?>/i.exec(container.data.toString('utf8'));
  return rootfile ? readAttr(rootfile[1], 'full-path') : '';
}

function parseOpf(xml) {
  const manifest = new Map();
  let navHref = '';
  let ncxHref = '';
  const itemRe = /<item\b([^>]*?)\/?>/gi;
  let match;
  while ((match = itemRe.exec(xml))) {
    const attrs = match[1];
    const id = readAttr(attrs, 'id');
    const href = readAttr(attrs, 'href');
    if (!id || !href) continue;
    const media = readAttr(attrs, 'media-type');
    const props = readAttr(attrs, 'properties');
    manifest.set(id, { id, href, media, props });
    if (!navHref && props.split(/\s+/).includes('nav')) navHref = href;
    if (!ncxHref && (media === 'application/x-dtbncx+xml' || /\.ncx$/i.test(href))) ncxHref = href;
  }
  const spine = [];
  let tocId = '';
  const spineMatch = /<spine\b([^>]*)>([\s\S]*?)<\/spine>/i.exec(xml);
  if (spineMatch) {
    tocId = readAttr(spineMatch[1], 'toc');
    const refRe = /<itemref\b([^>]*?)\/?>/gi;
    let refMatch;
    while ((refMatch = refRe.exec(spineMatch[2]))) {
      const idref = readAttr(refMatch[1], 'idref');
      if (idref) spine.push(idref);
    }
  }
  return { manifest, navHref, ncxHref, spine, tocId };
}

/** EPUB3 nav.xhtml：按 <ol>/<ul> 嵌套深度给 level。 */
function parseNavChapters(navXml, navDir) {
  const navs = [...String(navXml).matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav>/gi)];
  const tocNav = navs.find((nav) => /\btoc\b/i.test(readAttr(nav[1], 'epub:type'))) || navs[0];
  const body = tocNav ? tocNav[2] : String(navXml);
  const chapters = [];
  let depth = 0;
  const tokenRe = /<(?:ol|ul)\b[^>]*>|<\/(?:ol|ul)\s*>|<a\b([^>]*?)>([\s\S]*?)<\/a\s*>/gi;
  let token;
  while ((token = tokenRe.exec(body))) {
    const whole = token[0];
    if (/^<(?:ol|ul)\b/i.test(whole)) {
      depth += 1;
      continue;
    }
    if (/^<\/(?:ol|ul)/i.test(whole)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const href = readAttr(token[1], 'href');
    const title = plainText(token[2]);
    if (!href || !title || /^(?:#|javascript:)/i.test(href.trim())) continue;
    const resolved = resolveZipPath(navDir, href);
    if (!resolved) continue;
    chapters.push({ title, href: resolved, level: Math.max(1, depth) });
  }
  return chapters;
}

/** EPUB2 toc.ncx：按 navPoint 嵌套深度给 level。 */
function parseNcxChapters(ncxXml, ncxDir) {
  const chapters = [];
  let depth = 0;
  let label = '';
  const tokenRe = /<navPoint\b[^>]*>|<\/navPoint\s*>|<navLabel\b[^>]*>[\s\S]*?<\/navLabel\s*>|<content\b([^>]*?)\/?>/gi;
  let token;
  while ((token = tokenRe.exec(String(ncxXml)))) {
    const whole = token[0];
    if (/^<navPoint\b/i.test(whole)) {
      depth += 1;
      label = '';
      continue;
    }
    if (/^<\/navPoint/i.test(whole)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (/^<navLabel\b/i.test(whole)) {
      const text = /<text\b([^>]*)>([\s\S]*?)<\/text\s*>/i.exec(whole);
      label = text ? plainText(text[2]) : '';
      continue;
    }
    const src = readAttr(token[1], 'src');
    if (!src || !label) continue;
    const resolved = resolveZipPath(ncxDir, src);
    if (!resolved) continue;
    chapters.push({ title: label, href: resolved, level: Math.max(1, depth) });
    label = '';
  }
  return chapters;
}

/** 最后兜底：spine 顺序 + 每章 <title>/<h1..h3> 标题。 */
function spineChapters(opf, opfDir, byName) {
  const chapters = [];
  opf.spine.forEach((idref, index) => {
    const item = opf.manifest.get(idref);
    if (!item) return;
    const fullPath = resolveZipPath(opfDir, item.href) || item.href;
    const entry = byName.get(fullPath.toLowerCase());
    let title = '';
    if (entry) {
      const html = entry.data.toString('utf8');
      const heading = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i.exec(html);
      const docTitle = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
      title = plainText(heading ? heading[2] : docTitle ? docTitle[1] : '');
    }
    chapters.push({ title: title || `第 ${index + 1} 节`, href: fullPath, level: 1 });
  });
  return chapters;
}

/** 解析顺序：EPUB3 nav -> EPUB2 NCX -> spine 兜底。损坏结构抛错由路由转 JSON。 */
function extractToc(entries) {
  const byName = new Map();
  for (const entry of entries) byName.set(entry.name.toLowerCase(), entry);

  const declaredOpf = parseContainerPath(entries);
  const fallbackOpf = entries.find((entry) => /\.opf$/i.test(entry.name));
  const opfPath = declaredOpf || (fallbackOpf ? fallbackOpf.name : '');
  if (!opfPath) throw new Error('缺少 OPF（container.xml 与 *.opf 均未找到）');
  const opfEntry = byName.get(opfPath.toLowerCase());
  if (!opfEntry) throw new Error(`OPF 文件缺失：${opfPath}`);

  const opfDir = dirOf(opfPath);
  const opf = parseOpf(opfEntry.data.toString('utf8'));

  if (!opf.navHref || !opf.ncxHref) {
    for (const item of opf.manifest.values()) {
      if (!opf.navHref && item.props.split(/\s+/).includes('nav')) opf.navHref = item.href;
      if (!opf.ncxHref && (item.media === 'application/x-dtbncx+xml' || /\.ncx$/i.test(item.href))) {
        opf.ncxHref = item.href;
      }
    }
  }
  if (!opf.ncxHref && opf.tocId && opf.manifest.has(opf.tocId)) {
    opf.ncxHref = opf.manifest.get(opf.tocId).href;
  }

  if (opf.navHref) {
    const navPath = resolveZipPath(opfDir, opf.navHref);
    const navEntry = byName.get(navPath.toLowerCase());
    if (navEntry) {
      const chapters = parseNavChapters(navEntry.data.toString('utf8'), dirOf(navPath));
      if (chapters.length) return { source: 'nav', chapters };
    }
  }

  const ncxPath = opf.ncxHref
    ? resolveZipPath(opfDir, opf.ncxHref)
    : entries.find((entry) => /(?:^|\/)toc\.ncx$/i.test(entry.name))?.name || '';
  if (ncxPath) {
    const ncxEntry = byName.get(ncxPath.toLowerCase());
    if (ncxEntry) {
      const chapters = parseNcxChapters(ncxEntry.data.toString('utf8'), dirOf(ncxPath));
      if (chapters.length) return { source: 'ncx', chapters };
    }
  }

  const chapters = spineChapters(opf, opfDir, byName);
  if (!chapters.length) throw new Error('spine 为空，无法回退生成目录');
  return { source: 'spine', chapters };
}

async function loadTocCacheFile(bookId, st) {
  const file = path.join(TOC_CACHE_DIR, `${bookId}.json`);
  try {
    const record = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (
      record &&
      record.bookId === bookId &&
      record.size === st.size &&
      record.mtimeMs === Math.floor(st.mtimeMs) &&
      Array.isArray(record.chapters)
    ) {
      return record;
    }
  } catch {
    /* 缓存缺失/损坏：重新解析 */
  }
  return null;
}

async function saveTocCacheFile(bookId, st, source, chapters) {
  const record = {
    bookId,
    size: st.size,
    mtimeMs: Math.floor(st.mtimeMs),
    source,
    parsedAt: Date.now(),
    chapters,
  };
  await atomicWrite(path.join(TOC_CACHE_DIR, `${bookId}.json`), JSON.stringify(record), 'utf8');
  return record;
}

/**
 * 删书级联：从每个 progress/<reader>.json 中删掉该 bookId，只重写有命中的
 * 文件（原子写），其余文件保持原样，避免留下孤儿进度。
 */
async function purgeProgressForBook(bookId) {
  // 先等已排队的阅读进度写入落盘，防止并发 PUT 把刚删掉的键又写回来。
  await Promise.allSettled([...progressChains.values()]);
  let names = [];
  try {
    names = (await fsp.readdir(PROGRESS_DIR)).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  let cleaned = 0;
  for (const name of names) {
    const file = path.join(PROGRESS_DIR, name);
    let data;
    try {
      data = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {
      continue; // 损坏或非对象进度文件：跳过，绝不误删其它书
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (!Object.hasOwn(data, bookId)) continue;
    delete data[bookId];
    await atomicWrite(file, JSON.stringify(data), 'utf8');
    cleaned += 1;
  }
  return cleaned;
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

    if (pathname === '/api/library' && req.method === 'GET') {
      if (!siteConfig.requireAccess(req, res)) return;
      const readerId = ensureReader(req, res);
      const progress = await loadProgress(readerId);
      const books = library.filter((b) => b.hidden !== true).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      return json(res, 200, { books: withProgress(books, progress), reader: readerId });
    }

    if (pathname === '/api/books' && req.method === 'POST') {
      const rawTitle = (url.searchParams.get('title') || '').trim().slice(0, 120);
      const rawAuthor = (url.searchParams.get('author') || '').trim().slice(0, 80);
      const rawSeries = (url.searchParams.get('series') || '').trim().slice(0, 80);
      const rawVolume = (url.searchParams.get('volume') || '').trim().slice(0, 40);
      const rawSummary = (url.searchParams.get('summary') || '').trim().slice(0, 2000);
      const extractMetaFlag = url.searchParams.get('extractMeta') === '1' || !rawTitle;
      const skipDuplicate = url.searchParams.get('skipDuplicate') === '1';
      const autoSeriesFlag = url.searchParams.get('autoSeries') === '1';
      const body = await readBody(req, UPLOAD_LIMIT_BYTES);
      if (!body.length) return json(res, 400, { error: 'empty body' });
      if (body.subarray(0, 2).toString() !== 'PK') return json(res, 400, { error: 'not an epub/zip' });
      const hash = sha256Buffer(body);
      if (skipDuplicate) {
        const existing = library.find((b) => b.sha256 === hash);
        if (existing) return json(res, 200, { ...existing, duplicate: true });
      }
      let title = rawTitle || '未命名书籍';
      let author = rawAuthor || '佚名';
      let summary = rawSummary;
      let coverBuffer = null;
      if (extractMetaFlag) {
        const meta = extractEpubMeta(body, rawTitle);
        if (meta.ok) {
          if (!rawTitle && meta.title) title = meta.title;
          if (!rawAuthor && meta.author) author = meta.author;
          if (!rawSummary && meta.summary) summary = meta.summary;
          if (meta.coverBuffer) coverBuffer = meta.coverBuffer;
        }
      }
      let series = rawSeries;
      let volume = rawVolume;
      if (!series && autoSeriesFlag) {
        const parsed = parseSeriesFromTitle(title);
        series = parsed.series;
        if (!volume) volume = parsed.volume;
      }
      const book = await storeBook({
        title,
        author,
        summary,
        series,
        volume,
        buffer: body,
        hasCover: Boolean(coverBuffer),
        sha256: hash,
      });
      if (coverBuffer) await writeCover(book.id, coverBuffer);
      activityLog.append({
        type: 'import',
        source: 'upload',
        title: book.title,
        author: book.author,
        series: book.series || '',
        volume: book.volume || '',
        detail: 'EPUB 直接上传入库',
        meta: { id: book.id, size: book.size },
      });
      return json(res, 200, book);
    }

    const parsedMatch = pathname.match(
      /^\/api\/books\/([A-Za-z0-9-]{8,64})\/(structure|ch\/(\d{1,5})|assets\/([a-f0-9]{16,40}\.[a-z0-9]{2,5}))$/
    );
    if (parsedMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const [, id, sub, chIdxStr, assetName] = parsedMatch;
      if (!siteConfig.requireAccess(req, res)) return;
      const book = library.find((b) => b.id === id);
      if (!book) return json(res, 404, { error: 'not found' });
      if (book.hidden === true && !auth.isAdmin(req)) return json(res, 404, { error: 'not found' });

      if (sub === 'structure') {
        const metaFile = path.join(PARSED_DIR, id, 'meta.json');
        if (!fs.existsSync(metaFile)) {
          // 首次点开未解析的老书时，顺手在后台触发预解析，保证下次秒开
          scheduleParseAndWarm(book);
          return json(res, 404, { error: 'not parsed' });
        }
        return await sendFile(res, metaFile, {
          type: 'application/json; charset=utf-8',
          cache: bookCacheControl(book, 'no-cache'),
        });
      }
      if (chIdxStr !== undefined) {
        const chFile = path.join(PARSED_DIR, id, 'ch', `${padChapterIndex(chIdxStr)}.json`);
        if (!fs.existsSync(chFile)) return json(res, 404, { error: 'chapter not found' });
        const hasVersion = Boolean((url.searchParams.get('v') || '').trim());
        return await sendFile(res, chFile, {
          type: 'application/json; charset=utf-8',
          cache: bookCacheControl(book, hasVersion ? 'public, max-age=31536000, immutable' : 'public, max-age=3600'),
        });
      }
      if (assetName) {
        const assetFile = path.join(PARSED_DIR, id, 'assets', assetName);
        if (!fs.existsSync(assetFile)) return json(res, 404, { error: 'asset not found' });
        return await sendFile(res, assetFile, {
          type: assetMimeType(assetName),
          cache: bookCacheControl(book, 'public, max-age=31536000, immutable'),
        });
      }
    }

    const bookMatch = pathname.match(/^\/api\/books\/([A-Za-z0-9-]{8,64})(?:\/(cover|file|toc|reparse))?$/);
    if (bookMatch) {
      const [, id, part] = bookMatch;

      // Private local books live under the reader's wk_profile identity, not
      // the admin-managed public library. A local id is recognizable without
      // touching another profile's files (the owner uuid is embedded), so a
      // non-owner gets a deterministic 403 while an admin without that profile
      // still cannot read the book.
      if (!part && req.method === 'PATCH') {
        if (localBooksService.isLocalBookId(id)) {
          return await localBooksService.handleBooksPatch(req, res, id);
        }
        if (!auth.requireAdmin(req, res)) return;
        const target = library.find((b) => b.id === id);
        if (!target) return json(res, 404, { error: 'not found' });
        return await patchPublicBook(req, res, target);
      }

      const isGetLike = req.method === 'GET' || req.method === 'HEAD';
      if (isGetLike && !siteConfig.requireAccess(req, res)) return;
      const book = library.find((b) => b.id === id);
      if (!book) return json(res, 404, { error: 'not found' });
      if (isGetLike && book.hidden === true && !auth.isAdmin(req)) {
        return json(res, 404, { error: 'not found' });
      }

      if (!part && isGetLike) return json(res, 200, book);
      if (!part && req.method === 'DELETE') {
        const result = await deleteBookById(id);
        return json(res, 200, { ok: true, progressEntriesRemoved: result?.progressEntriesRemoved || 0 });
      }

      if (part === 'file' && isGetLike) {
        const file = path.join(EPUB_DIR, `${id}.epub`);
        if (!fs.existsSync(file)) return json(res, 404, { error: 'file missing' });
        return await sendFile(res, file, {
          type: 'application/epub+zip',
          cache: bookCacheControl(book, 'public, max-age=3600'),
        });
      }

      if (part === 'file' && (req.method === 'PUT' || req.method === 'POST')) {
        const refreshCover = url.searchParams.get('refreshCover') === '1';
        const refreshMeta = url.searchParams.get('refreshMeta') === '1';
        const body = await readBody(req, UPLOAD_LIMIT_BYTES);
        if (!body.length) return json(res, 400, { error: 'empty body' });
        if (body.subarray(0, 2).toString() !== 'PK') return json(res, 400, { error: 'not an epub/zip' });
        const hash = sha256Buffer(body);
        await atomicWrite(path.join(EPUB_DIR, `${id}.epub`), body);
        book.size = body.length;
        book.sha256 = hash;
        book.updatedAt = Date.now();

        let coverUpdated = false;
        let metaUpdated = false;
        if (refreshCover || refreshMeta) {
          const meta = extractEpubMeta(body, book.title);
          if (meta.ok) {
            if (refreshMeta) {
              if (meta.title) {
                book.title = meta.title;
                metaUpdated = true;
              }
              if (meta.author) {
                book.author = meta.author;
                metaUpdated = true;
              }
              if (meta.summary) {
                book.summary = meta.summary;
                metaUpdated = true;
              }
            }
            if (refreshCover && meta.coverBuffer) {
              await writeCover(book.id, meta.coverBuffer);
              book.hasCover = true;
              coverUpdated = true;
            }
          }
        }

        tocMemory.delete(id);
        await fsp.rm(path.join(TOC_CACHE_DIR, `${id}.json`), { force: true });
        await fsp.rm(path.join(PARSED_DIR, id), { recursive: true, force: true });
        await clearCoverThumbs(CACHE_DIR, id);
        await saveLibrary();
        scheduleParseAndWarm(book, body);

        activityLog.append({
          type: 'import',
          source: 'replace',
          title: book.title,
          author: book.author,
          series: book.series || '',
          volume: book.volume || '',
          detail: `替换 EPUB 文件（保留进度，${coverUpdated ? '已更新封面' : '保留原封面'}）`,
          meta: { id: book.id, size: book.size },
        });
        return json(res, 200, { ok: true, book, size: body.length, coverUpdated, metaUpdated });
      }

      if (part === 'reparse' && req.method === 'POST') {
        const file = path.join(EPUB_DIR, `${id}.epub`);
        if (!fs.existsSync(file)) return json(res, 404, { error: 'file missing' });
        const body = await fsp.readFile(file);
        tocMemory.delete(id);
        await fsp.rm(path.join(TOC_CACHE_DIR, `${id}.json`), { force: true });
        await fsp.rm(path.join(PARSED_DIR, id), { recursive: true, force: true });
        scheduleParseAndWarm(book, body);
        return json(res, 200, { ok: true, id });
      }

      if (part === 'toc' && isGetLike) {
        const file = path.join(EPUB_DIR, `${id}.epub`);
        let st;
        try {
          st = await fsp.stat(file);
        } catch {
          return json(res, 404, { error: 'file missing' });
        }
        if (!st.isFile()) return json(res, 404, { error: 'file missing' });
        const stamp = `${st.size}:${Math.floor(st.mtimeMs)}`;

        let cached = null;
        let cacheHit = false;
        const hot = tocMemory.get(id);
        if (hot && hot.stamp === stamp) {
          cached = hot;
          cacheHit = true;
        } else {
          const disk = await loadTocCacheFile(id, st);
          if (disk) {
            cached = { stamp, source: disk.source, chapters: disk.chapters };
            tocMemory.set(id, cached);
            cacheHit = true;
          }
        }

        if (!cached) {
          const started = Date.now();
          let parsed;
          try {
            const buffer = await fsp.readFile(file);
            const entries = readZip(buffer, {
              maxEntries: 6000,
              maxEntryBytes: 64 * 1024 * 1024,
              maxTotalBytes: 180 * 1024 * 1024,
            });
            parsed = extractToc(entries);
          } catch (error) {
            console.error('[toc]', id, '解析失败:', error?.message || error);
            return json(res, 422, { error: `EPUB 目录解析失败：${error?.message || error}` });
          }
          if (!parsed.chapters.length) return json(res, 422, { error: 'EPUB 目录为空' });
          cached = { stamp, source: parsed.source, chapters: parsed.chapters };
          tocMemory.set(id, cached);
          await saveTocCacheFile(id, st, parsed.source, parsed.chapters);
          console.log(
            `[toc] ${id} parsed source=${parsed.source} chapters=${parsed.chapters.length} ${Date.now() - started}ms`
          );
        } else {
          console.log(`[toc] ${id} cache hit chapters=${cached.chapters.length}`);
        }

        const tocPrivate = isPrivateBookResponse(book);
        return json(
          res,
          200,
          {
            bookId: id,
            source: cached.source,
            chapters: cached.chapters,
            cached: cacheHit,
          },
          {
            'x-toc-cache': cacheHit ? 'hit' : 'miss',
            ...(tocPrivate ? {} : { 'cache-control': 'public, max-age=86400' }),
          },
          { cacheable: !tocPrivate }
        );
      }

      if (part === 'cover' && req.method === 'POST') {
        const body = await readBody(req, 12 * 1024 * 1024);
        if (!body.length) return json(res, 400, { error: 'empty' });
        await atomicWrite(path.join(COVER_DIR, `${id}.jpg`), body);
        await clearCoverThumbs(CACHE_DIR, id);
        book.hasCover = true;
        await saveLibrary();
        return json(res, 200, { ok: true, size: body.length });
      }

      if (part === 'cover' && req.method === 'DELETE') {
        // "恢复自动封面": drop the user-provided cover, keep the book.
        await fsp.rm(path.join(COVER_DIR, `${id}.jpg`), { force: true });
        await clearCoverThumbs(CACHE_DIR, id);
        if (book.hasCover) {
          book.hasCover = false;
          await saveLibrary();
        }
        return json(res, 200, { ok: true });
      }

      if (part === 'cover' && isGetLike) {
        const file = path.join(COVER_DIR, `${id}.jpg`);
        if (!fs.existsSync(file)) return json(res, 404, { error: 'no cover' });
        const width = normalizeCoverWidth(url.searchParams.get('w'));
        if (width) {
          const thumb = await ensureCoverThumb({ id, width, srcFile: file, cacheDir: CACHE_DIR }).catch((error) => {
            console.error('[cover-thumb]', id, error?.message || error);
            return null;
          });
          if (thumb)
            return await sendFile(res, thumb, {
              cache: bookCacheControl(book, 'public, max-age=86400'),
              type: 'image/webp',
            });
        }
        return await sendFile(res, file, {
          cache: bookCacheControl(book, 'public, max-age=86400'),
          type: 'image/jpeg',
        });
      }
    }

    const progMatch = pathname.match(/^\/api\/progress\/([A-Za-z0-9-]{8,64})$/);
    if (progMatch) {
      const id = progMatch[1];
      if (req.method === 'GET') {
        const readerId = ensureReader(req, res);
        const all = await loadProgress(readerId);
        return json(res, 200, all[id] || {});
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const readerId = ensureReader(req, res);
        const body = await readJsonBody(req);
        const cfi = typeof body.cfi === 'string' ? body.cfi.slice(0, 500) : '';
        const percent = Number(body.percent);
        const knownUpdatedAt = Number(body.knownUpdatedAt || 0);
        const force = body.force === true;
        if (!cfi) return json(res, 400, { error: 'cfi required' });
        const result = await saveProgress(readerId, id, cfi, Number.isFinite(percent) ? percent : 0, {
          knownUpdatedAt,
          force,
        });
        if (result?.stale) return json(res, 200, { ok: false, stale: true, progress: result.progress });
        return json(res, 200, { ok: true, updatedAt: result?.progress?.updatedAt || Date.now() });
      }
    }

    // Optional TTS/Cloud modules registered by sibling tracks.
    if (await handleOptionalModules(req, res, url)) return;

    // static
    const rel =
      pathname === '/' ? '/index.html' : pathname === '/admin' || pathname === '/admin/' ? '/admin.html' : pathname;
    const file = path.normalize(path.join(PUB, rel));
    if (!file.startsWith(PUB + path.sep) && file !== PUB) return json(res, 403, { error: 'forbidden' });
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res, 404, { error: 'not found' });
    // sw.js：注入本次构建号，保证每次部署 SW 内容都变化（浏览器才会更新 SW）。
    if (pathname === '/sw.js') {
      const src = fs.readFileSync(file, 'utf8').replace(/__BUILD_ID__/g, BUILD_ID);
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        Pragma: 'no-cache',
      });
      return res.end(src);
    }
    // index.html / read.html：注入当前 BUILD_ID，供前端自动比对 /api/health 并在命中旧缓存时自清重载。
    if (rel === '/index.html' || rel === '/read.html' || rel === '/admin.html') {
      const html = fs.readFileSync(file, 'utf8').replace(/__BUILD_ID__/g, BUILD_ID);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        Pragma: 'no-cache',
      });
      return res.end(html);
    }
    return await sendFile(res, file, { cache: staticCacheControl(pathname) });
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
