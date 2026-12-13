// Per-profile private local-book library (server side).
//
// Every book belongs to exactly one profile (`wk_profile` signed cookie) and
// lives under data/local-books/<profileId>/. The public `/api/library` view is
// never touched here: ordinary readers can upload/edit/delete their own books
// without admin rights, while an admin without that profile cookie cannot read
// another reader's original file (401/403).
//
// Book ids embed the owning profile id: `local-<profile-uuid>-<random>`.
// That makes authorization a pure string comparison and guarantees a public
// library uuid can never collide with a private id.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomic.js';
import { cleanAuthor, cleanBookTitle } from './text.js';

const MiB = 1024 * 1024;
const LOCAL_ID_RE = /^local-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([a-z0-9]{8,16})$/i;
const PROFILE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export const LOCAL_BOOK_FORMATS = Object.freeze([
  'epub',
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'xhtml',
  'pdf',
  'docx',
  'doc',
  'rtf',
  'fb2',
  'mobi',
  'azw',
  'azw3',
  'prc',
  'zip',
]);

// Mirrors the author app's book_import_limits.dart (Kindle 256 MiB,
// EPUB/PDF/DOCX/ZIP 512 MiB, TXT/FB2/RTF/DOC 128 MiB, HTML/Markdown 32 MiB).
const FORMAT_LIMITS = Object.freeze({
  epub: 512 * MiB,
  pdf: 512 * MiB,
  docx: 512 * MiB,
  zip: 512 * MiB,
  mobi: 256 * MiB,
  azw: 256 * MiB,
  azw3: 256 * MiB,
  prc: 256 * MiB,
  txt: 128 * MiB,
  fb2: 128 * MiB,
  rtf: 128 * MiB,
  doc: 128 * MiB,
  html: 32 * MiB,
  htm: 32 * MiB,
  xhtml: 32 * MiB,
  md: 32 * MiB,
  markdown: 32 * MiB,
});

const MIME_BY_FORMAT = Object.freeze({
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml; charset=utf-8',
  fb2: 'application/x-fictionbook+xml; charset=utf-8',
  rtf: 'application/rtf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  mobi: 'application/x-mobipocket-ebook',
  azw: 'application/vnd.amazon.ebook',
  azw3: 'application/vnd.amazon.ebook',
  prc: 'application/x-mobipocket-ebook',
  zip: 'application/zip',
});

const COVER_MAX_BYTES = 8 * MiB;
const PATCH_JSON_LIMIT = 12 * MiB;
const MAX_TAG_COUNT = 100;
const MAX_TAG_CHARS = 160;
const MAX_SUMMARY_CHARS = 4000;
const MAX_CATEGORY_CHARS = 60;
const LOCAL_MARKERS = new Set(['轻小说', '本地导入', '本地合订本']);

export class LocalBookError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'LocalBookError';
    this.status = status;
  }
}

function envInt(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

const MAX_BOOKS = envInt('LOCAL_BOOK_MAX', 200, 1, 5000);
const RAW_QUOTA_MB = envInt('LOCAL_BOOK_QUOTA_MB', 512, 1, 8192);
const QUOTA_BYTES = RAW_QUOTA_MB * MiB;
// P0-11: one disk budget shared by every profile. PUBLIC registration means N
// accounts would otherwise each be able to fill their own 512 MiB slice.
const RAW_GLOBAL_QUOTA_MB = envInt('LOCAL_BOOKS_GLOBAL_QUOTA_MB', 4096, 1, 1_048_576);
const GLOBAL_QUOTA_BYTES = RAW_GLOBAL_QUOTA_MB * MiB;
// Re-scan the per-profile indexes at most this often; the in-memory counter is
// authoritative between scans (it is also adjusted by this service's writes).
const GLOBAL_USAGE_REFRESH_MS = 30 * 1000;

function charLength(value) {
  return Array.from(String(value ?? '')).length;
}

function stripControls(value, { keepNewlines = false } = {}) {
  const pattern = keepNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
  return String(value ?? '').replace(pattern, '');
}

function halfWidth(value) {
  return String(value).replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** Server mirror of Dart normalizeBookTags: split, full-width fold, dedupe. */
export function normalizeBookTags(value) {
  if (!Array.isArray(value)) throw new LocalBookError('tags 必须是字符串数组');
  if (value.length > MAX_TAG_COUNT) throw new LocalBookError(`标签最多 ${MAX_TAG_COUNT} 个`);
  const seen = new Set();
  const tags = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw new LocalBookError('tags 中的每一项都必须是字符串');
    if (charLength(raw) > MAX_TAG_CHARS) throw new LocalBookError(`单个标签最长 ${MAX_TAG_CHARS} 字`);
    for (const part of halfWidth(raw).split(/[\s\u3000·,，、;；|/]+/)) {
      const tag = part.trim();
      if (!tag || LOCAL_MARKERS.has(tag)) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
    }
  }
  if (tags.length > MAX_TAG_COUNT) throw new LocalBookError(`标签最多 ${MAX_TAG_COUNT} 个`);
  return tags;
}

function sniffImage(data) {
  if (!Buffer.isBuffer(data) || data.length < 12) return null;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function decodeCoverValue(value) {
  if (value === null) return { cover: null };
  if (typeof value !== 'string') throw new LocalBookError('cover 必须是 data:image/...;base64 字符串或 null');
  const match = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([a-z0-9+/=\s]+)$/i.exec(value.trim());
  if (!match) throw new LocalBookError('cover 必须是 data:image/png|jpeg|gif|webp;base64,... 或 null');
  let data;
  try {
    data = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  } catch {
    throw new LocalBookError('cover base64 不合法');
  }
  if (!data.length) throw new LocalBookError('cover 内容为空');
  if (data.length > COVER_MAX_BYTES) {
    throw new LocalBookError(`封面不能超过 ${COVER_MAX_BYTES / MiB} MiB`, 413);
  }
  const kind = sniffImage(data);
  if (!kind) throw new LocalBookError('cover 不是受支持的图片（png/jpeg/gif/webp）');
  return { cover: { data, mime: kind.mime } };
}

/**
 * Validate a `PATCH /api/books/:id` JSON body. Only whitelisted keys are
 * accepted; unknown keys are rejected instead of silently ignored so a client
 * cannot smuggle `id` / `hasCover` / filesystem-ish fields through.
 *
 * Returns `{ fields }` or throws LocalBookError.
 */
export function normalizeBookPatch(body, options = {}) {
  const {
    titleMax = 120,
    authorMax = 80,
    summaryMax = MAX_SUMMARY_CHARS,
    categoryMax = MAX_CATEGORY_CHARS,
    emptyAuthor = null,
  } = options;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new LocalBookError('请求体必须是 JSON 对象');
  }
  const allowed = new Set(['title', 'author', 'tags', 'summary', 'category', 'cover']);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) throw new LocalBookError(`不支持的字段：${unknown.join('、')}`);
  if (!Object.keys(body).length) throw new LocalBookError('没有需要修改的字段');

  const fields = {};
  if (Object.prototype.hasOwnProperty.call(body, 'title')) {
    if (typeof body.title !== 'string') throw new LocalBookError('title 必须是字符串');
    const title = stripControls(body.title).replace(/\s+/g, ' ').trim();
    const length = charLength(title);
    if (length < 1 || length > titleMax) throw new LocalBookError(`书名需为 1–${titleMax} 个字符`);
    fields.title = cleanBookTitle(title, '未命名书籍', titleMax);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'author')) {
    if (typeof body.author !== 'string') throw new LocalBookError('author 必须是字符串');
    const author = stripControls(body.author).replace(/\s+/g, ' ').trim();
    if (charLength(author) > authorMax) throw new LocalBookError(`作者最长 ${authorMax} 个字符`);
    fields.author = author || emptyAuthor || '';
  }
  if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
    fields.tags = normalizeBookTags(body.tags);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'summary')) {
    if (typeof body.summary !== 'string') throw new LocalBookError('summary 必须是字符串');
    const summary = stripControls(body.summary, { keepNewlines: true }).replace(/\r\n?/g, '\n').trim();
    if (charLength(summary) > summaryMax) throw new LocalBookError(`简介最长 ${summaryMax} 个字符`);
    fields.summary = summary;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'category')) {
    if (typeof body.category !== 'string') throw new LocalBookError('category 必须是字符串');
    const category = stripControls(body.category).replace(/\s+/g, ' ').trim();
    if (charLength(category) > categoryMax) throw new LocalBookError(`分类最长 ${categoryMax} 个字符`);
    fields.category = category;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'cover')) {
    fields.cover = decodeCoverValue(body.cover).cover;
  }
  return { fields };
}

function extensionOf(name) {
  const base = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop();
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

function cleanFileName(value) {
  const raw = String(value ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!raw) return '';
  return Array.from(raw).slice(-220).join('');
}

function titleFromName(name) {
  const base = String(name)
    .replace(/\.[A-Za-z0-9]{1,10}$/, '')
    .trim();
  return cleanBookTitle(base, '未命名书籍', 160);
}

function ownerOfLocalId(id) {
  const match = LOCAL_ID_RE.exec(String(id || ''));
  return match ? match[1] : null;
}

function isLocalBookId(id) {
  return String(id || '').startsWith('local-');
}

function newLocalBookId(profileId) {
  return `local-${profileId}-${crypto.randomBytes(5).toString('hex')}`;
}

function formatLimit(extension) {
  const limit = FORMAT_LIMITS[extension] || 128 * MiB;
  return Math.min(limit, QUOTA_BYTES);
}

function looksLikeFormat(extension, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  const startsWith = (bytes) => buffer.subarray(0, bytes.length).equals(Buffer.from(bytes));
  const isZip = () =>
    buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 3 || buffer[2] === 5);
  const head = buffer.subarray(0, Math.min(buffer.length, 16 * 1024)).toString('latin1');
  switch (extension) {
    case 'epub':
    case 'docx':
    case 'zip':
      return isZip();
    case 'pdf':
      return startsWith('%PDF-');
    case 'rtf':
      return /^\s*\{\\rtf/i.test(head);
    case 'doc':
      return (
        startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) ||
        /^\s*\{\\rtf/i.test(head) ||
        isZip() ||
        /<[a-z!?]/i.test(head)
      );
    case 'fb2':
      return /<FictionBook[\s>]/i.test(head);
    case 'html':
    case 'htm':
    case 'xhtml':
      return /<[a-z!?]/i.test(head);
    case 'mobi':
    case 'azw':
    case 'azw3':
    case 'prc': {
      if (buffer.length < 78) return false;
      const type = buffer.subarray(60, 64).toString('latin1');
      const creator = buffer.subarray(64, 68).toString('latin1');
      return type === 'BOOK' || type === 'TEXt' || creator === 'MOBI' || creator === 'REAd';
    }
    case 'txt':
    case 'md':
    case 'markdown':
      return true;
    default:
      return false;
  }
}

function emptyIndex(profileId) {
  return { version: 1, profileId, updatedAt: 0, books: [] };
}

function normalizeRecord(raw, profileId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id || '');
  if (ownerOfLocalId(id) !== profileId) return null;
  const format = String(raw.format || '').toLowerCase();
  if (!LOCAL_BOOK_FORMATS.includes(format)) return null;
  const title = typeof raw.title === 'string' ? stripControls(raw.title).trim() : '';
  if (!title || charLength(title) > 160) return null;
  const size = Number(raw.size);
  if (!Number.isFinite(size) || size < 0) return null;
  return {
    id,
    title,
    author: typeof raw.author === 'string' ? stripControls(raw.author).slice(0, 160) : '',
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === 'string').slice(0, MAX_TAG_COUNT) : [],
    summary:
      typeof raw.summary === 'string'
        ? stripControls(raw.summary, { keepNewlines: true }).slice(0, MAX_SUMMARY_CHARS)
        : '',
    category: typeof raw.category === 'string' ? stripControls(raw.category).slice(0, MAX_CATEGORY_CHARS) : '',
    fileName: typeof raw.fileName === 'string' ? stripControls(raw.fileName).slice(-220) : `${id}.${format}`,
    format,
    mime: MIME_BY_FORMAT[format] || 'application/octet-stream',
    size,
    digest: typeof raw.digest === 'string' ? raw.digest.slice(0, 64) : '',
    hasCover: raw.hasCover === true,
    addedAt: Number.isFinite(Number(raw.addedAt)) ? Number(raw.addedAt) : Date.now(),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Number(raw.addedAt) || Date.now(),
  };
}

function quotaView(index) {
  const usedBytes = index.books.reduce((sum, book) => sum + (Number(book.size) || 0), 0);
  return {
    usedBytes,
    limitBytes: QUOTA_BYTES,
    remainingBytes: Math.max(0, QUOTA_BYTES - usedBytes),
    bookCount: index.books.length,
    maxBooks: MAX_BOOKS,
    formats: [...LOCAL_BOOK_FORMATS],
  };
}

function bookView(record) {
  return { ...record, tags: [...record.tags] };
}

export async function createLocalBooksService({
  dataDir,
  requireProfile,
  readBody,
  readJsonBody,
  json,
  sendFile,
  logger = console,
}) {
  const rootDir = path.join(dataDir, 'local-books');
  await fsp.mkdir(rootDir, { recursive: true });

  // ---- P0-11 global disk quota ------------------------------------------
  // Book bytes are counted across every profile directory. The counter is
  // seeded by scanning the persisted indexes once, kept in sync by this
  // service's own writes, and re-scanned at most every 30s to pick up deletes
  // made outside this module (e.g. admin profile deletion).
  let globalUsedBytes = 0;
  let globalScannedAt = 0;
  let globalChain = Promise.resolve();

  async function scanGlobalUsedBytes() {
    let entries;
    try {
      entries = await fsp.readdir(rootDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return 0;
      throw error;
    }
    let used = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !PROFILE_ID_RE.test(entry.name)) continue;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(rootDir, entry.name, 'index.json'), 'utf8'));
        for (const item of Array.isArray(raw?.books) ? raw.books : []) {
          const size = Number(item?.size);
          if (Number.isFinite(size) && size > 0) used += size;
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          logger.error('[local-books] 全局配额统计跳过损坏索引:', error?.message || error);
        }
      }
    }
    return used;
  }

  function withGlobalLock(task) {
    const run = globalChain.catch(() => {}).then(task);
    globalChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  async function refreshGlobalUsedBytes() {
    if (globalScannedAt && Date.now() - globalScannedAt < GLOBAL_USAGE_REFRESH_MS) {
      return globalUsedBytes;
    }
    globalUsedBytes = await scanGlobalUsedBytes();
    globalScannedAt = Date.now();
    return globalUsedBytes;
  }

  await refreshGlobalUsedBytes();

  const slots = new Map();

  function slotFor(profileId) {
    let slot = slots.get(profileId);
    if (!slot) {
      slot = { index: null, loading: null, chain: Promise.resolve() };
      slots.set(profileId, slot);
    }
    return slot;
  }

  function profileDir(profileId) {
    if (!PROFILE_ID_RE.test(String(profileId || ''))) {
      throw new LocalBookError('profile id 不合法', 500);
    }
    return path.join(rootDir, profileId);
  }

  function bookDir(record) {
    return path.join(profileDir(ownerOfLocalId(record.id)), record.id);
  }

  function originalPath(record) {
    return path.join(bookDir(record), `original.${record.format}`);
  }

  function coverPath(record) {
    return path.join(bookDir(record), 'cover.jpg');
  }

  async function loadIndex(profileId) {
    const file = path.join(profileDir(profileId), 'index.json');
    let raw;
    try {
      raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyIndex(profileId);
      throw new LocalBookError(`本地书库索引损坏：${error?.message || error}`, 500);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new LocalBookError('本地书库索引格式不正确', 500);
    }
    const index = emptyIndex(profileId);
    index.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
    const seen = new Set();
    for (const item of Array.isArray(raw.books) ? raw.books : []) {
      const record = normalizeRecord(item, profileId);
      if (!record || seen.has(record.id)) continue;
      seen.add(record.id);
      index.books.push(record);
    }
    return index;
  }

  async function ensureIndex(profileId) {
    const slot = slotFor(profileId);
    if (slot.index) return slot.index;
    if (!slot.loading) {
      slot.loading = loadIndex(profileId)
        .then((index) => {
          slot.index = index;
          return index;
        })
        .finally(() => {
          slot.loading = null;
        });
    }
    return slot.loading;
  }

  function withProfileLock(profileId, task) {
    const slot = slotFor(profileId);
    const run = slot.chain.catch(() => {}).then(async () => task(await ensureIndex(profileId)));
    slot.chain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  async function saveIndex(index) {
    index.updatedAt = Date.now();
    await atomicWrite(path.join(profileDir(index.profileId), 'index.json'), JSON.stringify(index, null, 2), 'utf8');
  }

  async function readFileIfExists(file) {
    try {
      return await fsp.readFile(file);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  /** First bytes of an image file (magic-byte sniffing); null when missing. */
  async function readHeadIfExists(file, length = 16) {
    let handle;
    try {
      handle = await fsp.open(file, 'r');
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      return buffer.subarray(0, bytesRead);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async function restoreFile(file, data) {
    try {
      if (data) await atomicWrite(file, data);
      else await fsp.rm(file, { force: true });
    } catch (error) {
      logger.error('[local-books] 文件回滚失败:', error?.message || error);
    }
  }

  function cleanupCoverIfNeeded(record, nextHasCover) {
    if (nextHasCover) return Promise.resolve();
    return fsp.rm(coverPath(record), { force: true }).catch(() => {});
  }

  async function listBooks(req, res) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const index = await ensureIndex(profile.id);
    const books = [...index.books].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return json(res, 200, {
      source: 'local',
      books: books.map(bookView),
      quota: quotaView(index),
    });
  }

  async function getBook(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权访问他人的本地书籍' });
    return withProfileLock(profile.id, async (index) => {
      const record = index.books.find((book) => book.id === id);
      if (!record) return json(res, 404, { error: '本地书籍不存在' });
      return json(res, 200, { book: bookView(record), quota: quotaView(index) });
    });
  }

  async function createBook(req, res, url) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const name = cleanFileName(url.searchParams.get('name'));
    if (!name) return json(res, 422, { error: '缺少文件名（name 参数）' });
    const extension = extensionOf(name);
    if (!LOCAL_BOOK_FORMATS.includes(extension)) {
      return json(res, 422, {
        error: `不支持的文件格式${extension ? ` “.${extension}”` : ''}；支持 ${LOCAL_BOOK_FORMATS.join('/')}`,
      });
    }

    const index = await ensureIndex(profile.id);
    const quota = quotaView(index);
    if (index.books.length >= MAX_BOOKS) {
      return json(res, 507, { error: `本地书库最多 ${MAX_BOOKS} 本，请先删除旧书`, quota });
    }

    const perFileLimit = formatLimit(extension);
    const declared = Number(req.headers['content-length']);
    // Quota first: a file bigger than the whole remaining space can never fit,
    // even when it is also bigger than the per-format limit.
    if (Number.isFinite(declared) && declared > quota.remainingBytes) {
      return json(res, 507, { error: '本地书库配额不足，请先删除旧书', quota });
    }
    if (Number.isFinite(declared) && declared > perFileLimit) {
      return json(res, 413, {
        error: `单个 ${extension.toUpperCase()} 不能超过 ${Math.floor(perFileLimit / MiB)} MiB`,
      });
    }
    // P0-11: fail before reading an upload that cannot fit the server-wide
    // budget either (the authoritative check happens again under the lock).
    if (Number.isFinite(declared) && declared > 0) {
      const globalRemaining = await withGlobalLock(async () => {
        await refreshGlobalUsedBytes();
        return Math.max(0, GLOBAL_QUOTA_BYTES - globalUsedBytes);
      });
      if (declared > globalRemaining) {
        return json(res, 507, {
          error: `全站私有书库空间不足（上限 ${RAW_GLOBAL_QUOTA_MB} MiB），请清理后再试`,
          quota,
        });
      }
    }

    let buffer;
    try {
      buffer = await readBody(req, perFileLimit);
    } catch (error) {
      return json(res, error.status || 400, { error: error.message || '读取上传内容失败' });
    }
    if (!buffer.length) return json(res, 422, { error: '上传内容为空' });
    if (buffer.length > quota.remainingBytes) {
      return json(res, 507, { error: '本地书库配额不足，请先删除旧书', quota });
    }
    if (!looksLikeFormat(extension, buffer)) {
      return json(res, 422, { error: `文件内容与 .${extension} 格式不符` });
    }

    let fields = {};
    try {
      const query = {
        title: (url.searchParams.get('title') || '').trim(),
        author: (url.searchParams.get('author') || '').trim(),
        summary: url.searchParams.get('summary') || '',
        category: (url.searchParams.get('category') || '').trim(),
        tags: url.searchParams.getAll('tags'),
      };
      if (query.title) fields.title = cleanBookTitle(query.title, titleFromName(name), 160);
      if (query.author) fields.author = cleanAuthor(query.author, 160);
      if (query.tags.length) {
        const flat = query.tags.flatMap((value) => String(value).split(','));
        fields.tags = normalizeBookTags(flat);
      }
      if (query.summary) fields.summary = String(query.summary).slice(0, MAX_SUMMARY_CHARS);
      if (query.category) fields.category = String(query.category).slice(0, MAX_CATEGORY_CHARS);
    } catch (error) {
      return json(res, error.status || 400, { error: error.message });
    }

    const id = newLocalBookId(profile.id);
    const now = Date.now();
    const record = {
      id,
      title: fields.title || titleFromName(name),
      author: fields.author || '',
      tags: fields.tags || [],
      summary: fields.summary || '',
      category: fields.category || '',
      fileName: name,
      format: extension,
      mime: MIME_BY_FORMAT[extension] || 'application/octet-stream',
      size: buffer.length,
      digest: crypto.createHash('sha256').update(buffer).digest('hex'),
      hasCover: false,
      addedAt: now,
      updatedAt: now,
    };

    return withProfileLock(profile.id, async (lockedIndex) => {
      const lockedQuota = quotaView(lockedIndex);
      if (lockedIndex.books.length >= MAX_BOOKS) {
        return json(res, 507, { error: `本地书库最多 ${MAX_BOOKS} 本，请先删除旧书`, quota: lockedQuota });
      }
      if (buffer.length > lockedQuota.remainingBytes) {
        return json(res, 507, { error: '本地书库配额不足，请先删除旧书', quota: lockedQuota });
      }
      // Hold the shared lock across the write + index save so two profiles can
      // never both pass the last-megabyte check before either is counted.
      return withGlobalLock(async () => {
        await refreshGlobalUsedBytes();
        if (globalUsedBytes + buffer.length > GLOBAL_QUOTA_BYTES) {
          return json(res, 507, {
            error: `全站私有书库空间不足（上限 ${RAW_GLOBAL_QUOTA_MB} MiB），请清理后再试`,
            quota: lockedQuota,
          });
        }
        await atomicWrite(originalPath(record), buffer);
        globalUsedBytes += buffer.length;
        globalScannedAt = Date.now();
        lockedIndex.books.push(record);
        try {
          await saveIndex(lockedIndex);
        } catch (error) {
          globalUsedBytes = Math.max(0, globalUsedBytes - buffer.length);
          lockedIndex.books = lockedIndex.books.filter((book) => book.id !== id);
          await fsp.rm(bookDir(record), { recursive: true, force: true }).catch(() => {});
          throw error;
        }
        return json(res, 200, { ok: true, book: bookView(record), quota: quotaView(lockedIndex) });
      });
    });
  }

  async function patchBook(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    if (!isLocalBookId(id)) return json(res, 404, { error: 'not found' });
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权修改他人的本地书籍' });

    let body;
    try {
      body = await readJsonBody(req, PATCH_JSON_LIMIT);
    } catch (error) {
      return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
    }
    let fields;
    try {
      ({ fields } = normalizeBookPatch(body, { titleMax: 160, authorMax: 160, emptyAuthor: '' }));
    } catch (error) {
      return json(res, error.status || 400, { error: error.message });
    }

    return withProfileLock(profile.id, async (index) => {
      const position = index.books.findIndex((book) => book.id === id);
      if (position < 0) return json(res, 404, { error: '本地书籍不存在' });
      const previous = index.books[position];
      const cover = Object.prototype.hasOwnProperty.call(fields, 'cover') ? fields.cover : undefined;
      const previousCover = cover ? await readFileIfExists(coverPath(previous)) : null;
      const next = { ...previous, updatedAt: Date.now() };
      for (const [key, value] of Object.entries(fields)) {
        if (key === 'cover') continue;
        next[key] = value;
      }
      if (cover === null) {
        next.hasCover = false;
      } else if (cover) {
        await atomicWrite(coverPath(previous), cover.data);
        next.hasCover = true;
      }
      index.books[position] = next;
      try {
        await saveIndex(index);
      } catch (error) {
        index.books[position] = previous;
        if (cover) await restoreFile(coverPath(previous), previousCover);
        throw error;
      }
      if (cover === null) await cleanupCoverIfNeeded(previous, false);
      return json(res, 200, { ok: true, book: bookView(next), quota: quotaView(index) });
    });
  }

  async function deleteBook(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权删除他人的本地书籍' });
    return withProfileLock(profile.id, async (index) => {
      const record = index.books.find((book) => book.id === id);
      if (!record) return json(res, 404, { error: '本地书籍不存在' });
      const previousBooks = index.books;
      index.books = index.books.filter((book) => book.id !== id);
      try {
        await saveIndex(index);
      } catch (error) {
        index.books = previousBooks;
        throw error;
      }
      // The book is gone from the index; release its share of the shared
      // budget without re-scanning (the scan already excludes it now).
      await withGlobalLock(async () => {
        globalUsedBytes = Math.max(0, globalUsedBytes - (Number(record.size) || 0));
        globalScannedAt = Date.now();
      });
      await fsp.rm(bookDir(record), { recursive: true, force: true }).catch((error) => {
        logger.error('[local-books] 删除文件失败:', error?.message || error);
      });
      return json(res, 200, { ok: true, quota: quotaView(index) });
    });
  }

  async function setCover(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权修改他人的本地书籍' });
    let body;
    try {
      body = await readBody(req, COVER_MAX_BYTES);
    } catch (error) {
      return json(res, error.status || 400, { error: error?.message || '读取封面失败' });
    }
    if (!body.length) return json(res, 400, { error: 'empty' });
    if (!sniffImage(body)) return json(res, 422, { error: '封面必须是 png/jpeg/gif/webp 图片' });
    return withProfileLock(profile.id, async (index) => {
      const record = index.books.find((book) => book.id === id);
      if (!record) return json(res, 404, { error: '本地书籍不存在' });
      const previousCover = await readFileIfExists(coverPath(record));
      const previousUpdatedAt = record.updatedAt;
      await atomicWrite(coverPath(record), body);
      record.hasCover = true;
      record.updatedAt = Date.now();
      try {
        await saveIndex(index);
      } catch (error) {
        record.hasCover = previousCover !== null;
        record.updatedAt = previousUpdatedAt;
        await restoreFile(coverPath(record), previousCover);
        throw error;
      }
      return json(res, 200, { ok: true, size: body.length, book: bookView(record) });
    });
  }

  async function deleteCover(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权修改他人的本地书籍' });
    return withProfileLock(profile.id, async (index) => {
      const record = index.books.find((book) => book.id === id);
      if (!record) return json(res, 404, { error: '本地书籍不存在' });
      const previousCover = await readFileIfExists(coverPath(record));
      const previousUpdatedAt = record.updatedAt;
      await fsp.rm(coverPath(record), { force: true });
      if (record.hasCover) {
        record.hasCover = false;
        record.updatedAt = Date.now();
        try {
          await saveIndex(index);
        } catch (error) {
          record.hasCover = previousCover !== null;
          record.updatedAt = previousUpdatedAt;
          await restoreFile(coverPath(record), previousCover);
          throw error;
        }
      }
      return json(res, 200, { ok: true, book: bookView(record) });
    });
  }

  async function sendOriginal(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权读取他人的本地书籍' });
    const index = await ensureIndex(profile.id);
    const record = index.books.find((book) => book.id === id);
    if (!record) return json(res, 404, { error: '本地书籍不存在' });
    const file = originalPath(record);
    // P0-11: an index entry can outlive its file (manual cleanup, failed disk).
    // Answer an explicit 404 instead of letting the streamed response end empty
    // (204) or bubble a 500 from sendFile.
    if (!fs.existsSync(file)) return json(res, 404, { error: '本地书籍原文件不存在' });
    res.setHeader('vary', 'Cookie');
    res.setHeader('cdn-cache-control', 'no-store');
    return await sendFile(res, file, {
      type: record.mime,
      cache: 'private, no-cache',
    });
  }

  async function sendCover(req, res, id) {
    const profile = requireProfile(req, res);
    if (!profile) return;
    const owner = ownerOfLocalId(id);
    if (!owner) return json(res, 400, { error: '本地书籍 id 不合法' });
    if (owner !== profile.id) return json(res, 403, { error: '无权读取他人的本地书籍' });
    const index = await ensureIndex(profile.id);
    const record = index.books.find((book) => book.id === id);
    if (!record) return json(res, 404, { error: '本地书籍不存在' });
    if (!record.hasCover) return json(res, 404, { error: 'no cover' });
    const file = coverPath(record);
    // P0-11: the stored file name is always cover.jpg, so the extension lies
    // for png/gif/webp covers. Sniff the real magic bytes and send that MIME.
    const head = await readHeadIfExists(file);
    if (!head) return json(res, 404, { error: '封面文件不存在' });
    const kind = sniffImage(head);
    res.setHeader('vary', 'Cookie');
    res.setHeader('cdn-cache-control', 'no-store');
    return await sendFile(res, file, {
      type: kind ? kind.mime : 'application/octet-stream',
      cache: 'private, no-cache',
    });
  }

  function methodNotAllowed(res, allow) {
    res.setHeader('allow', allow);
    return json(res, 405, { error: 'method not allowed' });
  }

  async function handle(req, res, url, decodedPathname) {
    const pathname = decodedPathname || url.pathname;
    try {
      if (pathname === '/api/local/books') {
        if (req.method === 'GET') return await listBooks(req, res);
        if (req.method === 'POST') return await createBook(req, res, url);
        return methodNotAllowed(res, 'GET, POST');
      }

      const match = /^\/api\/local\/books\/([^/]+)(?:\/(original|file|cover))?$/.exec(pathname);
      if (match) {
        const [, id, part] = match;
        if (!part) {
          if (req.method === 'GET') return await getBook(req, res, id);
          if (req.method === 'PATCH') return await patchBook(req, res, id);
          if (req.method === 'DELETE') return await deleteBook(req, res, id);
          return methodNotAllowed(res, 'GET, PATCH, DELETE');
        }
        if (part === 'original' || part === 'file') {
          if (req.method === 'GET' || req.method === 'HEAD') return await sendOriginal(req, res, id);
          return methodNotAllowed(res, 'GET, HEAD');
        }
        if (part === 'cover') {
          if (req.method === 'GET' || req.method === 'HEAD') return await sendCover(req, res, id);
          if (req.method === 'POST') return await setCover(req, res, id);
          if (req.method === 'DELETE') return await deleteCover(req, res, id);
          return methodNotAllowed(res, 'GET, HEAD, POST, DELETE');
        }
      }

      if (pathname === '/api/local/quota') {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
        const profile = requireProfile(req, res);
        if (!profile) return;
        const index = await ensureIndex(profile.id);
        return json(res, 200, { quota: quotaView(index) });
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = error instanceof LocalBookError ? error.status : error?.status || 500;
      if (!(error instanceof LocalBookError)) {
        logger.error('[local-books]', req.method, pathname, error?.stack || error);
      }
      return json(res, status, {
        error: status >= 500 ? `本地书库操作失败：${error?.message || error}` : error?.message || '请求不合法',
      });
    }
  }

  return {
    handle,
    handleBooksPatch: patchBook,
    isLocalBookId,
    ownerOfLocalId,
    config: {
      rootDir,
      maxBooks: MAX_BOOKS,
      quotaBytes: QUOTA_BYTES,
      globalQuotaBytes: GLOBAL_QUOTA_BYTES,
      formats: [...LOCAL_BOOK_FORMATS],
    },
  };
}
