/**
 * local-db.js —— 浏览器私有本地书库（IndexedDB）
 *
 * 对照：Wenku8_Flutter v0.5.6 `local_books.dart` / `local_library_page.dart` /
 * `local_import_page.dart` / `local_import_review.dart` / `local_maintenance_page.dart`。
 *
 * 归属层级（spec 8.2 C）：普通读者无需管理员身份即可导入/编辑/合订本；
 * 书籍文件、封面与解析结果只存在本机 IndexedDB，**绝不写入服务端公共库**，
 * 也**不进入 /api/profile 云同步的正文**（云同步只同步元数据，见 profile-sync.js）。
 *
 * 设计要点：
 *   - 元数据（books）与正文（contents）、文件（files）、封面（covers）分表存储，
 *     列表页只读元数据，不把 EPUB 二进制读进内存；
 *   - 章节正文在导入时预解析（EPUB 读 spine，TXT 按章节/分卷规则切分，PDF 只存原件）；
 *   - 所有写入都生成 `updatedAt`，删除写墓碑（deletedAt）以便云同步 merge 幂等；
 *   - 浏览器不支持 IndexedDB / 未授权存储时抛明确错误，不静默造假。
 *
 * 对外 API（named exports + window.wkLocalDB）：
 *   localDB.init() / listBooks() / getBook() / getContent() / getCoverBlob()
 *   localDB.importFiles(files, {options,onProgress}) / importFile(file, options)
 *   localDB.updateBook(id, patch) / deleteBook(id) / setCover(id, blob) / setProgress(id, progress)
 *   localDB.usage() / checkSpace(bytes) / clearAll() / sweepOrphans()
 *   localDB.metadataSnapshot() / syncMetadataCache() / applyRemoteMetadata(list)
 *   mergeLocalBookMetadata(localList, remoteList)  // 纯函数，Node 可直接测试
 */
'use strict';

/* ------------------------------------------------------------------ */
/* 常量与工具                                                          */
/* ------------------------------------------------------------------ */

export const LOCAL_DB_NAME = 'wk-local-library';
export const LOCAL_DB_VERSION = 1;
export const LOCAL_STORE = Object.freeze({
  books: 'books',
  contents: 'contents',
  files: 'files',
  covers: 'covers',
  meta: 'meta',
});
/** 服务端 bookId 契约（profile-sync 的 SAFE_BOOK_ID 同构），本地书 id 必须满足。 */
export const LOCAL_BOOK_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const LOCAL_FORMATS = Object.freeze(['epub', 'txt', 'md', 'pdf']);
/** 单文件上限（与 spec 5.3 的可配置 MAX_IMPORT_MB 精神一致，浏览器侧先按 512 MiB 挡住）。 */
export const LOCAL_MAX_FILE_BYTES = 512 * 1024 * 1024;
/** 预解析正文预算：防止单本书把 IndexedDB 撑爆（超出会在 issues 里明确记录）。 */
export const LOCAL_MAX_CONTENT_CHARS = 12_000_000;
export const LOCAL_MAX_BOOKS = 2000;
export const LOCAL_SYNC_CACHE_KEY = 'wk.localBooks';

const DEFAULT_CHAPTER_RULE =
  '^(第[零〇一二三四五六七八九十百千万萬两兩0-9０-９]+[章节節回幕话話]|chapter\\s+\\d+|序章|序言|楔子|尾声|尾聲|后记|後記|番外)';
const DEFAULT_VOLUME_RULE = '^(第[零〇一二三四五六七八九十百千万萬两兩0-9０-９]+[卷部]|volume\\s+\\d+)';
export const LOCAL_CHAPTER_RULE = DEFAULT_CHAPTER_RULE;
export const LOCAL_VOLUME_RULE = DEFAULT_VOLUME_RULE;

export const LOCAL_IMPORT_DEFAULTS = Object.freeze({
  storageMode: 'copy', // copy=复制入库 / link=关联原文件（File System Access）
  encoding: 'auto', // auto | UTF-8 | GB18030 | Big5 | Big5-HKSCS | UTF-16LE | UTF-16BE
  tocMode: 'auto', // auto | custom
  chapterRule: DEFAULT_CHAPTER_RULE,
  volumeRule: DEFAULT_VOLUME_RULE,
  autoTitles: true, // 原书未提供标题时：true=补齐章名 / false=标为正文片段
});

const STORAGE_MODES = new Set(['copy', 'link']);
const ENCODINGS = new Set(['auto', 'UTF-8', 'GB18030', 'Big5', 'Big5-HKSCS', 'UTF-16LE', 'UTF-16BE']);
const FORMAT_SET = new Set(LOCAL_FORMATS);

export function isIndexedDbAvailable() {
  return typeof indexedDB !== 'undefined' && indexedDB && typeof indexedDB.open === 'function';
}

function nowMs() {
  return Date.now();
}

function clampText(value, max) {
  const text = value === null || value === undefined ? '' : String(value);
  return [...text.trim()].slice(0, max).join('');
}

function cleanString(value, max) {
  return clampText(value, max);
}

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, finite(value, 0)));
}

export function makeLocalBookId() {
  const bytes = new Uint8Array(10);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `lb${hex}`;
}

export function normalizeTags(input) {
  const list = [];
  const seen = new Set();
  const push = (raw) => {
    if (Array.isArray(raw)) {
      raw.forEach(push);
      return;
    }
    const text = cleanString(raw, 30);
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(text);
  };
  push(input);
  return list.slice(0, 20);
}

/** 统一的元数据归一：同时用于本地写入与云同步记录，字段不多不少。 */
export function sanitizeLocalBook(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanString(raw.id, 64);
  if (!LOCAL_BOOK_ID_RE.test(id)) return null;
  const format = FORMAT_SET.has(String(raw.format)) ? String(raw.format) : 'txt';
  const title = cleanString(raw.title, 300) || '未命名书籍';
  const tags = normalizeTags(raw.tags);
  const seriesName = cleanString(raw.seriesName, 120);
  const volumeLabel = cleanString(raw.volumeLabel, 40);
  const chapterCount = Math.max(0, Math.floor(finite(raw.chapterCount)));
  const chars = Math.max(0, Math.floor(finite(raw.chars)));
  const progress = raw.progress && typeof raw.progress === 'object' ? raw.progress : null;
  const addedAt = Math.max(0, Math.floor(finite(raw.addedAt, nowMs())));
  const updatedAt = Math.max(addedAt, Math.floor(finite(raw.updatedAt, addedAt)));
  const deletedAt = Math.max(0, Math.floor(finite(raw.deletedAt)));
  const book = {
    id,
    kind: 'local',
    source: 'local',
    format,
    title,
    author: cleanString(raw.author, 120) || '佚名',
    description: cleanString(raw.description, 4000),
    tags,
    seriesName,
    volumeLabel,
    chapterCount,
    chars,
    hasCover: raw.hasCover === true,
    fileName: cleanString(raw.fileName, 260),
    fileSize: Math.max(0, Math.floor(finite(raw.fileSize))),
    fileType: cleanString(raw.fileType, 120),
    storageMode: STORAGE_MODES.has(String(raw.storageMode)) ? String(raw.storageMode) : 'copy',
    linked: raw.linked === true,
    fileMissing: raw.fileMissing === true,
    issues: sanitizeIssues(raw.issues),
    ignoredIssues: sanitizeIssues(raw.ignoredIssues),
    progress: progress
      ? {
          percent: clamp01(progress.percent),
          chapterIndex: Math.max(0, Math.floor(finite(progress.chapterIndex))),
          chapterTitle: cleanString(progress.chapterTitle, 300),
          locator: cleanString(progress.locator, 500),
          updatedAt: Math.max(0, Math.floor(finite(progress.updatedAt))),
        }
      : null,
    addedAt,
    updatedAt,
    deletedAt,
    lastReadAt: Math.max(0, Math.floor(finite(raw.lastReadAt))),
  };
  return book;
}

function sanitizeIssues(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const raw of input.slice(0, 50)) {
    if (!raw) continue;
    if (typeof raw === 'string') {
      const text = cleanString(raw, 300);
      if (text) out.push({ code: text.split(':')[0].slice(0, 40), message: text });
      continue;
    }
    if (typeof raw === 'object') {
      const message = cleanString(raw.message, 300);
      if (!message) continue;
      out.push({
        code: cleanString(raw.code, 40) || 'issue',
        message,
        count: Math.max(0, Math.floor(finite(raw.count))),
        ignored: raw.ignored === true,
      });
    }
  }
  return out;
}

/** 稳定序列化：merge 平局时用它做确定性比较（键顺序不同不影响结果）。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/** 云同步记录：只同步元数据，绝不含文件/正文/封面二进制。 */
export function toSyncRecord(book) {
  const safe = sanitizeLocalBook(book);
  if (!safe) return null;
  return {
    id: safe.id,
    title: safe.title,
    author: safe.author,
    description: safe.description,
    tags: safe.tags,
    seriesName: safe.seriesName,
    volumeLabel: safe.volumeLabel,
    format: safe.format,
    chapterCount: safe.chapterCount,
    chars: safe.chars,
    hasCover: safe.hasCover,
    addedAt: safe.addedAt,
    updatedAt: safe.deletedAt > 0 ? Math.max(safe.updatedAt, safe.deletedAt) : safe.updatedAt,
    deletedAt: safe.deletedAt,
    percent: safe.progress ? safe.progress.percent : 0,
  };
}

/**
 * 合并两份本地书元数据（本机 + 云同步），按 `updatedAt` LWW、删除墓碑优先，
 * 平局用稳定序列化比较保证结果确定。**幂等**：merge(merge(a,b),b) === merge(a,b)。
 * 纯函数：Node / 浏览器均可调用，不依赖 IndexedDB。
 */
export function mergeLocalBookMetadata(localList = [], remoteList = []) {
  const byId = new Map();
  const put = (raw) => {
    const record = recordFromSyncInput(raw);
    if (!record) return;
    const previous = byId.get(record.id);
    if (!previous) {
      byId.set(record.id, record);
      return;
    }
    byId.set(record.id, pickNewerRecord(previous, record));
  };
  for (const raw of Array.isArray(localList) ? localList : []) put(raw);
  for (const raw of Array.isArray(remoteList) ? remoteList : []) put(raw);
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function recordFromSyncInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanString(raw.id, 64);
  if (!LOCAL_BOOK_ID_RE.test(id)) return null;
  const updatedAt = Math.max(0, Math.floor(finite(raw.updatedAt)));
  const addedAt = Math.max(0, Math.floor(finite(raw.addedAt, updatedAt)));
  const deletedAt = Math.max(0, Math.floor(finite(raw.deletedAt)));
  const record = {
    id,
    title: cleanString(raw.title, 300) || '未命名书籍',
    author: cleanString(raw.author, 120) || '佚名',
    description: cleanString(raw.description, 4000),
    tags: normalizeTags(raw.tags),
    seriesName: cleanString(raw.seriesName, 120),
    volumeLabel: cleanString(raw.volumeLabel, 40),
    format: FORMAT_SET.has(String(raw.format)) ? String(raw.format) : 'txt',
    chapterCount: Math.max(0, Math.floor(finite(raw.chapterCount))),
    chars: Math.max(0, Math.floor(finite(raw.chars))),
    hasCover: raw.hasCover === true,
    addedAt,
    updatedAt: Math.max(updatedAt, deletedAt),
    deletedAt,
    percent: clamp01(raw.percent !== undefined ? raw.percent : raw.progress?.percent),
  };
  return record;
}

function pickNewerRecord(left, right) {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt ? left : right;
  if (left.deletedAt > 0 !== right.deletedAt > 0) return left.deletedAt > 0 ? left : right;
  const leftText = stableStringify(left);
  const rightText = stableStringify(right);
  if (leftText === rightText) return left;
  return rightText > leftText ? right : left;
}

/* ------------------------------------------------------------------ */
/* ZIP / EPUB 解析                                                     */
/* ------------------------------------------------------------------ */

let jszipPromise = null;

function loadJSZip() {
  if (typeof window !== 'undefined' && window.JSZip) return Promise.resolve(window.JSZip);
  if (jszipPromise) return jszipPromise;
  jszipPromise = new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('当前环境不支持 ZIP 解析'));
      return;
    }
    const existing = document.querySelector('script[data-wk-jszip]');
    const done = () => {
      if (window.JSZip) resolve(window.JSZip);
      else reject(new Error('JSZip 加载失败'));
    };
    if (existing) {
      existing.addEventListener('load', done, { once: true });
      existing.addEventListener('error', () => reject(new Error('JSZip 加载失败')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = '/vendor/jszip.min.js';
    script.async = true;
    script.dataset.wkJszip = '1';
    script.addEventListener('load', done, { once: true });
    script.addEventListener('error', () => reject(new Error('JSZip 加载失败（/vendor/jszip.min.js）')), {
      once: true,
    });
    document.head.appendChild(script);
  });
  return jszipPromise;
}

function joinPath(dir, href) {
  const cleanHref = String(href || '')
    .split('#')[0]
    .split('?')[0];
  if (!cleanHref) return '';
  if (/^[a-z]+:/i.test(cleanHref)) return cleanHref; // 外链
  const parts = `${dir || ''}/${cleanHref}`.split('/');
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

function dirOf(path) {
  const index = String(path || '').lastIndexOf('/');
  return index >= 0 ? path.slice(0, index) : '';
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function safeFromCodePoint(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function parseXml(text) {
  if (typeof DOMParser === 'undefined') throw new Error('当前环境不支持 XML 解析');
  return new DOMParser().parseFromString(String(text || ''), 'application/xml');
}

function parseHtml(text) {
  if (typeof DOMParser === 'undefined') throw new Error('当前环境不支持 HTML 解析');
  return new DOMParser().parseFromString(String(text || ''), 'text/html');
}

function elements(doc, localName) {
  if (!doc) return [];
  return [...doc.getElementsByTagName('*')].filter((el) => el.localName === localName);
}

function childElements(parent, localName) {
  if (!parent) return [];
  return [...(parent.children || [])].filter((el) => el.localName === localName);
}

function elementText(el) {
  return String(el?.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function htmlToText(html) {
  const doc = parseHtml(html);
  doc.querySelectorAll('script,style,noscript,svg,head').forEach((el) => el.remove());
  const blocks = doc.body ? [...doc.body.querySelectorAll('p,div,h1,h2,h3,h4,h5,h6,li,blockquote,pre,tr')] : [];
  const lines = [];
  if (blocks.length) {
    for (const el of blocks) {
      // 只取最内层块，避免父 div 重复吞掉子段落
      if (el.querySelector?.('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,tr')) continue;
      const text = String(el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (text) lines.push(text);
      const src = el.querySelector?.('img[src],image');
      if (src) {
        const href = src.getAttribute?.('src') || src.getAttribute?.('xlink:href') || '';
        if (href) lines.push(`[插图] ${href.split('/').pop() || href}`);
      }
    }
  }
  if (!lines.length) {
    const text = String(doc.body?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) lines.push(text);
  }
  return lines.join('\n\n');
}

function countTextChars(text) {
  return [...String(text || '').replace(/\s+/g, '')].length;
}

function chapterTitleFromHtml(html, fallback) {
  try {
    const doc = parseHtml(html);
    const heading = doc.querySelector('h1,h2,h3,h4');
    const text = String(heading?.textContent || '').trim();
    if (text) return cleanString(text, 300);
    const title = doc.querySelector('title')?.textContent;
    if (title && String(title).trim()) return cleanString(title, 300);
  } catch {
    /* 解析失败时回落到目录标题 */
  }
  return fallback;
}

async function readEpub(buffer, base) {
  const zip = await (await loadJSZip()).loadAsync(buffer);
  const issues = [];
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) throw new Error('不是有效的 EPUB：缺少 META-INF/container.xml');
  const container = parseXml(await containerFile.async('string'));
  const rootfile = elements(container, 'rootfile').find((el) => el.getAttribute('full-path'));
  if (!rootfile) throw new Error('不是有效的 EPUB：container.xml 未声明 OPF 路径');
  const opfPath = rootfile.getAttribute('full-path');
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error(`EPUB 缺少 OPF 文件：${opfPath}`);
  const opf = parseXml(await opfFile.async('string'));

  const metadataEl = elements(opf, 'metadata')[0] || opf;
  const pickMeta = (localName) => elementText(elements(metadataEl, localName)[0]);
  const title = pickMeta('title') || base.title;
  const author = pickMeta('creator') || base.author;
  const description = pickMeta('description');

  const manifestEl = elements(opf, 'manifest')[0];
  const spineEl = elements(opf, 'spine')[0];
  const items = new Map();
  if (manifestEl) {
    for (const item of elements(manifestEl, 'item')) {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (!id || !href) continue;
      items.set(id, {
        id,
        href,
        path: joinPath(dirOf(opfPath), href),
        type: item.getAttribute('media-type') || '',
        properties: item.getAttribute('properties') || '',
      });
    }
  }
  const spine = [];
  if (spineEl) {
    for (const itemref of elements(spineEl, 'itemref')) {
      const ref = items.get(itemref.getAttribute('idref'));
      if (ref) spine.push(ref);
    }
  }
  if (!spine.length) {
    for (const item of items.values()) {
      if (/html|xhtml/i.test(item.type)) spine.push(item);
    }
  }
  if (!spine.length) issues.push({ code: 'epub-spine', message: 'EPUB 未声明可读正文（spine 为空）' });

  // ---- 目录：nav.xhtml 优先，其次 NCX ----
  let toc = [];
  const navItem = [...items.values()].find((item) => /\bnav\b/.test(item.properties));
  if (navItem) {
    try {
      const navFile = zip.file(navItem.path);
      if (!navFile) throw new Error('nav 文件缺失');
      const navDoc = parseHtml(await navFile.async('string'));
      const nav =
        [...navDoc.querySelectorAll('nav')].find((el) =>
          /toc/i.test(el.getAttribute('epub:type') || el.getAttribute('type') || '')
        ) || navDoc.querySelector('nav');
      const anchors = nav ? [...nav.querySelectorAll('a[href]')] : [];
      toc = anchors.map((anchor) => ({
        title: cleanString(anchor.textContent, 300) || '未命名章节',
        href: joinPath(dirOf(navItem.path), anchor.getAttribute('href')),
      }));
    } catch {
      issues.push({ code: 'epub-nav', message: 'EPUB 导航文件读取失败，目录按正文标题生成' });
    }
  }
  if (!toc.length) {
    const ncxItem =
      [...items.values()].find((item) => /dtbncx/i.test(item.type)) ||
      [...items.values()].find((item) => /\.ncx$/i.test(item.path));
    if (ncxItem) {
      try {
        const ncxFile = zip.file(ncxItem.path);
        if (ncxFile) {
          const ncx = parseXml(await ncxFile.async('string'));
          const walkPoints = (parent) => {
            const list = [];
            for (const point of childElements(parent, 'navPoint')) {
              const label = elementText(childElements(point, 'text')[0]);
              const content = childElements(point, 'content')[0];
              const src = content?.getAttribute('src') || '';
              if (label || src) {
                list.push({
                  title: cleanString(label, 300) || '未命名章节',
                  href: joinPath(dirOf(ncxItem.path), src),
                });
              }
              list.push(...walkPoints(point));
            }
            return list;
          };
          const navMap = childElements(ncx.documentElement, 'navMap')[0] || elements(ncx, 'navMap')[0];
          if (navMap) toc = walkPoints(navMap);
        }
      } catch {
        issues.push({ code: 'epub-ncx', message: 'EPUB NCX 目录读取失败，目录按正文标题生成' });
      }
    }
  }
  const tocByHref = new Map();
  for (const entry of toc) {
    const key = String(entry.href || '').split('#')[0];
    if (key && !tocByHref.has(key)) tocByHref.set(key, entry.title);
  }
  if (!toc.length) issues.push({ code: 'epub-toc', message: 'EPUB 无内置目录，已按 spine 顺序生成章节' });

  // ---- 封面 ----
  let coverBlob = null;
  let coverType = '';
  const coverMeta = elements(opf, 'meta').find((el) => el.getAttribute('name') === 'cover');
  const coverItem =
    (coverMeta && items.get(coverMeta.getAttribute('content'))) ||
    [...items.values()].find((item) => /\bcover-image\b/.test(item.properties));
  if (coverItem) {
    const coverFile = zip.file(coverItem.path);
    if (coverFile) {
      try {
        const data = await coverFile.async('arraybuffer');
        coverType = coverItem.type || blobTypeForPath(coverItem.path);
        coverBlob = new Blob([data], { type: coverType });
      } catch {
        issues.push({ code: 'epub-cover', message: 'EPUB 封面读取失败' });
      }
    } else {
      issues.push({ code: 'epub-cover', message: 'EPUB 封面文件缺失' });
    }
  }

  // ---- 正文 ----
  const chapters = [];
  let totalChars = 0;
  let truncated = false;
  const seenHrefs = new Set();
  let order = 0;
  for (const item of spine) {
    if (!/html|xhtml|xml/i.test(item.type) && !/\.(x?html?)$/i.test(item.path)) continue;
    if (seenHrefs.has(item.path)) continue;
    seenHrefs.add(item.path);
    const file = zip.file(item.path);
    const fallbackTitle = tocByHref.get(item.path) || `第 ${order + 1} 章`;
    if (!file) {
      issues.push({ code: 'epub-chapter-missing', message: `章节文件缺失：${item.path}` });
      chapters.push({ index: order, title: fallbackTitle, href: item.path, text: '', chars: 0, missing: true });
      order += 1;
      continue;
    }
    let html = '';
    try {
      html = await file.async('string');
    } catch {
      issues.push({ code: 'epub-chapter-read', message: `章节读取失败：${item.path}` });
      continue;
    }
    const text = htmlToText(html);
    const chars = countTextChars(text);
    if (!text.trim()) {
      issues.push({ code: 'epub-chapter-empty', message: `章节正文为空：${item.path}` });
    }
    if (totalChars + chars > LOCAL_MAX_CONTENT_CHARS) {
      truncated = true;
      chapters.push({
        index: order,
        title: tocByHref.get(item.path) || chapterTitleFromHtml(html, fallbackTitle),
        href: item.path,
        text: text.slice(0, Math.max(0, LOCAL_MAX_CONTENT_CHARS - totalChars)),
        chars: Math.max(0, LOCAL_MAX_CONTENT_CHARS - totalChars),
      });
      totalChars = LOCAL_MAX_CONTENT_CHARS;
      break;
    }
    totalChars += chars;
    chapters.push({
      index: order,
      title: tocByHref.get(item.path) || chapterTitleFromHtml(html, fallbackTitle),
      href: item.path,
      text,
      chars,
    });
    order += 1;
  }
  if (truncated) {
    issues.push({ code: 'content-truncated', message: `正文超过 ${LOCAL_MAX_CONTENT_CHARS} 字符，已截断缓存` });
  }
  // 外部资源提示（不阻断导入）
  let externalRefs = 0;
  for (const item of items.values()) {
    if (/^https?:/i.test(item.href)) externalRefs += 1;
  }
  if (externalRefs) {
    issues.push({
      code: 'epub-external',
      message: `${externalRefs} 个外部资源引用（离线阅读可能缺失插图）`,
      count: externalRefs,
    });
  }
  if (!chapters.some((chapter) => chapter.chars > 0)) {
    issues.push({ code: 'epub-empty', message: 'EPUB 未解析出可读正文（可能是纯图片或加密书籍）' });
  }
  return {
    metadata: {
      format: 'epub',
      title: cleanString(title, 300) || base.title,
      author: cleanString(author, 120) || base.author,
      description: cleanString(description, 4000),
      chapterCount: chapters.length,
      chars: totalChars,
      hasCover: !!coverBlob,
    },
    coverBlob,
    chapters,
    issues,
  };
}

function blobTypeForPath(path) {
  const ext = String(path || '')
    .toLowerCase()
    .split('.')
    .pop();
  return (
    {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      svg: 'image/svg+xml',
      bmp: 'image/bmp',
    }[ext] || 'image/jpeg'
  );
}

/* ------------------------------------------------------------------ */
/* TXT / PDF 解析                                                      */
/* ------------------------------------------------------------------ */

function decodeWith(buffer, encoding) {
  try {
    return new TextDecoder(encoding, { fatal: false }).decode(buffer);
  } catch {
    return null;
  }
}

function hasBom(buffer) {
  if (buffer.byteLength < 2) return null;
  const [a, b, c, d] = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  if (a === 0xef && b === 0xbb && c === 0xbf) return 'UTF-8';
  if (a === 0xff && b === 0xfe) return 'UTF-16LE';
  if (a === 0xfe && b === 0xff) return 'UTF-16BE';
  return null;
}

export function decodeTextBuffer(buffer, encoding = 'auto') {
  const declared = ENCODINGS.has(encoding) && encoding !== 'auto' ? encoding : '';
  if (declared) {
    const text = decodeWith(buffer, declared);
    if (text !== null) return { text, encoding: declared };
    throw new Error(`浏览器不支持 ${declared} 解码`);
  }
  const bom = hasBom(buffer);
  if (bom) {
    const text = decodeWith(buffer, bom);
    if (text !== null) return { text, encoding: bom };
  }
  const utf8 = decodeWith(buffer, 'utf-8');
  if (utf8 !== null && !utf8.includes('\uFFFD')) return { text: utf8, encoding: 'UTF-8' };
  for (const candidate of ['GB18030', 'Big5', 'Big5-HKSCS']) {
    const text = decodeWith(buffer, candidate);
    if (text !== null && !text.includes('\uFFFD')) return { text, encoding: candidate };
  }
  return { text: utf8 || '', encoding: 'UTF-8' };
}

function safeRegExp(source, fallback) {
  try {
    return new RegExp(source, 'u');
  } catch {
    return new RegExp(fallback, 'u');
  }
}

function splitTxtChapters(text, options, inheritVolume = '') {
  const chapterRule = safeRegExp(
    options.tocMode === 'custom' && options.chapterRule ? options.chapterRule : DEFAULT_CHAPTER_RULE,
    DEFAULT_CHAPTER_RULE
  );
  const volumeRule = safeRegExp(
    options.tocMode === 'custom' && options.volumeRule ? options.volumeRule : DEFAULT_VOLUME_RULE,
    DEFAULT_VOLUME_RULE
  );
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const chapters = [];
  let current = null;
  let volumeTitle = inheritVolume;
  let matched = 0;
  const flush = () => {
    if (!current) return;
    const body = current.lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const full = `${current.title}\n\n${body}`.trim();
    chapters.push({
      index: chapters.length,
      title: current.title,
      volumeTitle,
      text: full,
      chars: countTextChars(full),
    });
    current = null;
  };
  for (const rawLine of lines) {
    const line = rawLine.replace(/\u3000/g, ' ').trim();
    if (!line) {
      if (current) current.lines.push('');
      continue;
    }
    const shortLine = line.length <= 120;
    let isVolume = false;
    let isChapter = false;
    if (shortLine && volumeRule.test(line)) isVolume = true;
    else if (shortLine && chapterRule.test(line)) isChapter = true;
    if (isVolume) {
      flush();
      volumeTitle = cleanString(line, 120);
      continue;
    }
    if (isChapter) {
      flush();
      current = { title: cleanString(line, 300), lines: [] };
      matched += 1;
      continue;
    }
    if (!current) current = { title: '', lines: [] };
    current.lines.push(line);
  }
  flush();

  if (matched === 0) {
    // 原书没有可识别章节：按 autoTitles 决定补齐章名还是标为正文片段
    const paragraphs = String(text || '')
      .replace(/\r\n?/g, '\n')
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (options.autoTitles === false) {
      const body = paragraphs.join('\n\n');
      return {
        chapters: [
          {
            index: 0,
            title: '正文片段',
            volumeTitle,
            text: body,
            chars: countTextChars(body),
          },
        ],
        matchedChapters: 0,
        detectedVolumes: volumeTitle ? 1 : 0,
      };
    }
    const chunks = [];
    let bufferText = '';
    const target = 6000;
    for (const para of paragraphs) {
      if (bufferText && countTextChars(bufferText) + countTextChars(para) > target) {
        chunks.push(bufferText);
        bufferText = '';
      }
      bufferText += (bufferText ? '\n\n' : '') + para;
    }
    if (bufferText) chunks.push(bufferText);
    return {
      chapters: chunks.map((chunk, index) => ({
        index,
        title: `正文 · ${index + 1}`,
        volumeTitle,
        text: chunk,
        chars: countTextChars(chunk),
      })),
      matchedChapters: 0,
      detectedVolumes: volumeTitle ? 1 : 0,
    };
  }
  // 匹配到章节但首个章节前的内容可能缺失：确认章节按顺序编号
  chapters.forEach((chapter, index) => {
    chapter.index = index;
  });
  return {
    chapters,
    matchedChapters: matched,
    detectedVolumes: chapters.filter((chapter) => chapter.volumeTitle).length ? 1 : 0,
  };
}

function readTxt(buffer, base, options) {
  const issues = [];
  const { text, encoding } = decodeTextBuffer(buffer, options.encoding);
  if (!String(text || '').trim()) throw new Error('TXT 内容为空或无法解码');
  const split = splitTxtChapters(text, options);
  const chapters = split.chapters.filter((chapter) => chapter.chars > 0);
  if (!chapters.length) throw new Error('TXT 未解析出任何正文');
  if (!split.matchedChapters) {
    issues.push({
      code: 'txt-no-heading',
      message: '未识别到章节标题，已按段落拆分正文（可在导入设置中调整正则）',
    });
  }
  if (encoding !== 'UTF-8' && options.encoding === 'auto') {
    issues.push({ code: 'txt-encoding', message: `自动识别编码：${encoding}` });
  }
  const totalChars = chapters.reduce((sum, chapter) => sum + chapter.chars, 0);
  const firstVolume = chapters.find((chapter) => chapter.volumeTitle)?.volumeTitle || '';
  return {
    metadata: {
      format: base.format === 'md' ? 'md' : 'txt',
      title: cleanString(base.title, 300),
      author: cleanString(base.author, 120),
      description: '',
      chapterCount: chapters.length,
      chars: totalChars,
      hasCover: false,
      volumeLabel: cleanString(firstVolume, 40),
    },
    coverBlob: null,
    chapters: chapters.map((chapter) => ({
      index: chapter.index,
      title: chapter.title,
      volumeTitle: chapter.volumeTitle || '',
      href: '',
      text: chapter.text,
      chars: chapter.chars,
    })),
    issues,
  };
}

function readPdf(buffer, base) {
  // 只扫描前 2 MiB 的 PDF 结构（/Type /Page 计数、/Encrypt 标记），避免把大文件整体转成字符串。
  const scan = buffer.byteLength > 2 * 1024 * 1024 ? buffer.slice(0, 2 * 1024 * 1024) : buffer;
  const text = new TextDecoder('latin1').decode(scan);
  const pages = (text.match(/\/Type\s*\/Page[^s]/g) || []).length || 1;
  const issues = [
    {
      code: 'pdf-text',
      message: 'PDF 仅保存原件与页数，正文需在阅读器中直接渲染（浏览器端不做 OCR）',
    },
  ];
  if (/\/Encrypt\b/.test(text)) issues.push({ code: 'pdf-encrypted', message: 'PDF 已加密，可能需要密码' });
  return {
    metadata: {
      format: 'pdf',
      title: cleanString(base.title, 300),
      author: cleanString(base.author, 120),
      description: '',
      chapterCount: 0,
      chars: 0,
      hasCover: false,
    },
    coverBlob: null,
    chapters: [],
    issues,
    pageCount: pages,
  };
}

/* ------------------------------------------------------------------ */
/* 封面生成（TXT / 缺失封面时）                                        */
/* ------------------------------------------------------------------ */

/** 用 Canvas 生成一张真实封面：纸色底 + 书名/作者排版，返回 PNG Blob。 */
export async function renderFallbackCover({ title = '未命名书籍', author = '', seed = '' } = {}) {
  if (typeof document === 'undefined') throw new Error('当前环境不支持 Canvas');
  const width = 360;
  const height = 512;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 不可用');
  let hash = 0;
  for (const ch of String(seed || title || 'wk')) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  const hue = hash;
  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, `hsl(${hue}, 26%, 93%)`);
  bg.addColorStop(1, `hsl(${(hue + 24) % 360}, 30%, 82%)`);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = 'rgba(24,24,24,.22)';
  ctx.lineWidth = 2;
  ctx.strokeRect(16, 16, width - 32, height - 32);
  ctx.fillStyle = 'rgba(24,24,24,.78)';
  ctx.font = '600 30px "ReadingSerifDisplay", "Songti SC", serif';
  const lines = [];
  const chars = [...String(title || '未命名书籍')];
  let line = '';
  for (const ch of chars) {
    if (countTextChars(line + ch) > 7) {
      lines.push(line);
      line = '';
    }
    line += ch;
  }
  if (line) lines.push(line);
  lines.slice(0, 5).forEach((text, index) => {
    ctx.fillText(text, 48, 150 + index * 46);
  });
  ctx.font = '400 18px "ReadingSerifDisplay", "Songti SC", serif';
  ctx.fillStyle = 'rgba(24,24,24,.55)';
  ctx.fillText(String(author || '未知作者').slice(0, 18), 48, height - 84);
  ctx.fillStyle = 'rgba(24,24,24,.35)';
  ctx.fillRect(48, 118, 64, 3);
  return await new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('封面生成失败'))), 'image/png');
  });
}

/* ------------------------------------------------------------------ */
/* 数据库                                                              */
/* ------------------------------------------------------------------ */

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result), { once: true });
    request.addEventListener('error', () => reject(request.error || new Error('IndexedDB 请求失败')), {
      once: true,
    });
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.addEventListener('complete', () => resolve(true), { once: true });
    tx.addEventListener('abort', () => reject(tx.error || new Error('IndexedDB 事务中止')), { once: true });
    tx.addEventListener('error', () => reject(tx.error || new Error('IndexedDB 事务失败')), { once: true });
  });
}

export class LocalBookDB extends EventTarget {
  constructor() {
    super();
    this._db = null;
    this._opening = null;
    this._coverUrls = new Map();
    // FIX-P2-01：原始 EPUB zip 句柄 LRU（只保留最近 2 本，避免多卷合订时内存翻倍）。
    this._epubArchives = new Map();
    this._epubArchiveLimit = 2;
  }

  async open() {
    if (this._db) return this._db;
    if (this._opening) return this._opening;
    if (!isIndexedDbAvailable()) throw new Error('当前浏览器不支持 IndexedDB，无法保存本地书籍');
    this._opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
      request.addEventListener('upgradeneeded', () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(LOCAL_STORE.books)) {
          const store = db.createObjectStore(LOCAL_STORE.books, { keyPath: 'id' });
          store.createIndex('addedAt', 'addedAt');
          store.createIndex('updatedAt', 'updatedAt');
          store.createIndex('seriesName', 'seriesName');
          store.createIndex('format', 'format');
        }
        if (!db.objectStoreNames.contains(LOCAL_STORE.contents)) {
          db.createObjectStore(LOCAL_STORE.contents, { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains(LOCAL_STORE.files)) {
          db.createObjectStore(LOCAL_STORE.files, { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains(LOCAL_STORE.covers)) {
          db.createObjectStore(LOCAL_STORE.covers, { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains(LOCAL_STORE.meta)) {
          db.createObjectStore(LOCAL_STORE.meta, { keyPath: 'key' });
        }
      });
      request.addEventListener('success', () => {
        const db = request.result;
        db.addEventListener('versionchange', () => db.close());
        this._db = db;
        resolve(db);
      });
      request.addEventListener('error', () => reject(request.error || new Error('IndexedDB 打开失败')));
      request.addEventListener('blocked', () =>
        reject(new Error('本地书库正在被另一个页面升级，请关闭其它标签页后重试'))
      );
    }).finally(() => {
      this._opening = null;
    });
    return this._opening;
  }

  async _store(name, mode) {
    const db = await this.open();
    return db.transaction(name, mode).objectStore(name);
  }

  async _all(name) {
    const store = await this._store(name, 'readonly');
    return await idbRequest(store.getAll());
  }

  async _get(name, key) {
    const store = await this._store(name, 'readonly');
    return (await idbRequest(store.get(key))) || null;
  }

  async _put(name, value) {
    const db = await this.open();
    const tx = db.transaction(name, 'readwrite');
    tx.objectStore(name).put(value);
    await txDone(tx);
    return value;
  }

  async _delete(name, key) {
    const db = await this.open();
    const tx = db.transaction(name, 'readwrite');
    tx.objectStore(name).delete(key);
    await txDone(tx);
  }

  _emit(type, detail = {}) {
    const payload = { type, at: nowMs(), ...detail };
    this.dispatchEvent(new CustomEvent('change', { detail: payload }));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('wk:local-db-change', { detail: payload }));
    }
  }

  /* ---------------------------- 查询 ---------------------------- */

  async listBooks({ includeDeleted = false } = {}) {
    const rows = await this._all(LOCAL_STORE.books);
    const list = rows.map((row) => sanitizeLocalBook(row)).filter((row) => row && (includeDeleted || !row.deletedAt));
    list.sort((left, right) => right.addedAt - left.addedAt || left.title.localeCompare(right.title, 'zh-CN'));
    return list;
  }

  async countBooks() {
    const store = await this._store(LOCAL_STORE.books, 'readonly');
    return await idbRequest(store.count());
  }

  async getBook(id) {
    if (!LOCAL_BOOK_ID_RE.test(String(id || ''))) return null;
    const row = await this._get(LOCAL_STORE.books, String(id));
    return row ? sanitizeLocalBook(row) : null;
  }

  async getContent(id) {
    if (!LOCAL_BOOK_ID_RE.test(String(id || ''))) return null;
    const row = await this._get(LOCAL_STORE.contents, String(id));
    if (!row) return { bookId: String(id), chapters: [], toc: [] };
    return {
      bookId: row.bookId,
      chapters: Array.isArray(row.chapters) ? row.chapters : [],
      toc: Array.isArray(row.toc) ? row.toc : [],
    };
  }

  async getToc(id) {
    const content = await this.getContent(id);
    return content ? content.toc : [];
  }

  async getFile(id) {
    const row = await this._get(LOCAL_STORE.files, String(id));
    if (!row) return null;
    return row;
  }

  async getFileBlob(id) {
    const row = await this.getFile(id);
    if (!row) return null;
    if (row.blob instanceof Blob) return row.blob;
    if (row.handle) {
      try {
        const file = await row.handle.getFile();
        return file;
      } catch {
        return null;
      }
    }
    return null;
  }

  /* --------------------- FIX-P2-01：原始 EPUB zip 读取 --------------------- */

  /**
   * 本机书是否还保留可读的原始 EPUB 二进制（复制入库或关联句柄可用）。
   * 仅做元数据判断，不读文件内容。
   */
  async hasRawEpub(id) {
    const key = String(id || '');
    if (!LOCAL_BOOK_ID_RE.test(key)) return false;
    const book = await this.getBook(key);
    if (!book || book.deletedAt || book.fileMissing || book.format !== 'epub') return false;
    const row = await this.getFile(key);
    return !!(row && (row.blob instanceof Blob || row.handle));
  }

  /** 原始 EPUB 二进制（ArrayBuffer）；TXT/PDF/纯元数据占位返回 null。 */
  async getEpubArrayBuffer(id) {
    const key = String(id || '');
    if (!(await this.hasRawEpub(key))) return null;
    const blob = await this.getFileBlob(key);
    if (!blob) return null;
    const buffer = await blob.arrayBuffer();
    if (!buffer || buffer.byteLength < 4) return null;
    const head = new Uint8Array(buffer, 0, 4);
    // 只接受 ZIP（PK\x03\x04 / 空档 PK\x05\x06）；伪造扩展名的文件不冒充 EPUB。
    const isZip =
      (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) ||
      (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x05 && head[3] === 0x06);
    return isZip ? buffer : null;
  }

  /**
   * 加载原始 zip 条目（复用导入时的 JSZip），返回：
   *   { bookId, zip, bufferSize, opfPath, opfDir, entries, read(path, as) }
   * 这是「本地 EPUB 保留/读取原始 zip 条目」的唯一入口：正文、样式表、插图
   * 都从原始条目按需读取，不从预解析的纯文本回读。
   */
  async getEpubArchive(id) {
    const key = String(id || '');
    if (!LOCAL_BOOK_ID_RE.test(key)) return null;
    if (this._epubArchives.has(key)) {
      const hit = this._epubArchives.get(key);
      // LRU：命中后移到队尾
      this._epubArchives.delete(key);
      this._epubArchives.set(key, hit);
      return hit;
    }
    const buffer = await this.getEpubArrayBuffer(key);
    if (!buffer) return null;
    const JSZip = await loadJSZip();
    const zip = await JSZip.loadAsync(buffer);
    let opfPath = '';
    const containerFile = zip.file('META-INF/container.xml');
    if (containerFile) {
      try {
        const container = parseXml(await containerFile.async('string'));
        const rootfile = elements(container, 'rootfile').find((el) => el.getAttribute('full-path'));
        if (rootfile) opfPath = rootfile.getAttribute('full-path') || '';
      } catch {
        /* container 损坏时退回按扩展名找 OPF */
      }
    }
    if (!opfPath) {
      opfPath = Object.keys(zip.files).find((p) => /\.opf$/i.test(p)) || '';
    }
    const entries = Object.keys(zip.files).filter((p) => !zip.files[p].dir);
    const findEntry = (entryPath) => {
      const clean = String(entryPath || '').replace(/^\/+/, '');
      if (!clean) return '';
      if (zip.files[clean] && !zip.files[clean].dir) return clean;
      const lower = clean.toLowerCase();
      return Object.keys(zip.files).find((p) => p.toLowerCase() === lower && !zip.files[p].dir) || '';
    };
    const archive = {
      bookId: key,
      zip,
      bufferSize: buffer.byteLength,
      opfPath,
      opfDir: opfPath ? dirOf(opfPath) : '',
      entries,
      findEntry,
      read: async (entryPath, as = 'blob') => {
        const hit = findEntry(entryPath);
        if (!hit) return null;
        if (as === 'text') return await zip.files[hit].async('string');
        if (as === 'arraybuffer') return await zip.files[hit].async('arraybuffer');
        return await zip.files[hit].async('blob');
      },
    };
    while (this._epubArchives.size >= Math.max(1, this._epubArchiveLimit)) {
      const oldest = this._epubArchives.keys().next().value;
      this._epubArchives.delete(oldest);
    }
    this._epubArchives.set(key, archive);
    return archive;
  }

  /** 列出原始 zip 条目（验收/调试用，只回元数据，不吐内容）。 */
  async listEpubEntries(id) {
    const archive = await this.getEpubArchive(id);
    if (!archive) return null;
    return {
      bookId: archive.bookId,
      bufferSize: archive.bufferSize,
      opfPath: archive.opfPath,
      opfDir: archive.opfDir,
      count: archive.entries.length,
      entries: archive.entries.map((entryPath) => ({
        path: entryPath,
        dir: false,
        compressedSize: Number(archive.zip.files[entryPath]?._data?.compressedSize || 0),
        uncompressedSize: Number(archive.zip.files[entryPath]?._data?.uncompressedSize || 0),
      })),
    };
  }

  /** 读取单个原始 zip 条目：as = blob | text | arraybuffer。 */
  async readEpubEntry(id, entryPath, as = 'blob') {
    const archive = await this.getEpubArchive(id);
    if (!archive) return null;
    return await archive.read(entryPath, as);
  }

  /** 释放某本机书的内存 zip 句柄（不影响 IndexedDB 里的原始文件）。 */
  releaseEpubArchive(id) {
    const key = String(id || '');
    return this._epubArchives.delete(key);
  }

  async getCoverMaybe(id) {
    return await this._get(LOCAL_STORE.covers, String(id));
  }

  async getCoverBlob(id) {
    const row = await this.getCoverMaybe(id);
    return row?.blob instanceof Blob ? row.blob : null;
  }

  /** 封面 objectURL（按 bookId 缓存，删除时 revoke）。 */
  async coverUrl(id) {
    const key = String(id || '');
    if (!key) return '';
    if (this._coverUrls.has(key)) return this._coverUrls.get(key);
    const blob = await this.getCoverBlob(key);
    if (!blob) return '';
    const url = URL.createObjectURL(blob);
    this._coverUrls.set(key, url);
    return url;
  }

  _revokeCover(id) {
    const key = String(id || '');
    const url = this._coverUrls.get(key);
    if (url) {
      this._coverUrls.delete(key);
      // 延迟 revoke：正在显示的 <img> 需要一点时间卸载，否则控制台会出现 blob 资源 404。
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* 忽略 */
        }
      }, 1500);
    }
  }

  /* ---------------------------- 导入 ---------------------------- */

  /**
   * 批量导入：逐个文件独立成败，一本失败不影响其它本。
   * @param {FileList|File[]} files
   * @param {{options?:object, onProgress?:(detail:object)=>void}} config
   */
  async importFiles(files, config = {}) {
    const list = Array.from(files || []);
    const options = normalizeImportOptions(config.options);
    const added = [];
    const failures = [];
    const notices = [];
    const total = list.length;
    for (let index = 0; index < list.length; index += 1) {
      const file = list[index];
      config.onProgress?.({ stage: 'reading', index, total, name: file?.name || '' });
      try {
        const result = await this.importFile(file, options);
        added.push(result.book);
        notices.push(...result.issues.map((issue) => ({ fileName: file.name, ...issue })));
      } catch (error) {
        failures.push({ name: file?.name || '未命名文件', error: error?.message || String(error) });
      }
      config.onProgress?.({ stage: 'parsed', index: index + 1, total, name: file?.name || '' });
    }
    this._emit('import', { added: added.length, failures: failures.length });
    await this.syncMetadataCache();
    return { added, failures, notices, total };
  }

  async importFile(file, options = {}) {
    const normalized = normalizeImportOptions(options);
    if (!file || typeof file.arrayBuffer !== 'function') throw new Error('无法读取文件');
    if (file.size > LOCAL_MAX_FILE_BYTES) {
      throw new Error(`文件超过 ${Math.round(LOCAL_MAX_FILE_BYTES / 1048576)} MiB 上限`);
    }
    const count = await this.countBooks();
    if (count >= LOCAL_MAX_BOOKS) throw new Error(`本地书库最多 ${LOCAL_MAX_BOOKS} 本，请先删除不用的书`);
    await this.checkSpace(file.size);
    const name = String(file.name || '未命名文件');
    const format = detectFormat(name, file.type);
    if (!format) {
      throw new Error('不支持的格式（支持 EPUB / TXT / MD / PDF）');
    }
    const baseTitle = name.replace(/\.[^.]+$/, '').trim() || '未命名书籍';
    const base = { title: baseTitle, author: '佚名', format };
    const buffer = await file.arrayBuffer();
    let parsed;
    if (format === 'epub') parsed = await readEpub(buffer, base);
    else if (format === 'pdf') parsed = readPdf(buffer, base);
    else parsed = readTxt(buffer, base, normalized);

    const id = makeLocalBookId();
    const addedAt = nowMs();
    const chapters = parsed.chapters || [];
    const meta = sanitizeLocalBook({
      id,
      format: parsed.metadata.format || format,
      title: parsed.metadata.title || baseTitle,
      author: parsed.metadata.author || '佚名',
      description: parsed.metadata.description || '',
      tags: [],
      seriesName: '',
      volumeLabel: parsed.metadata.volumeLabel || '',
      chapterCount: chapters.length,
      chars: parsed.metadata.chars || chapters.reduce((sum, chapter) => sum + countTextChars(chapter.text), 0),
      hasCover: !!parsed.coverBlob,
      fileName: name,
      fileSize: file.size,
      fileType: file.type || '',
      storageMode: normalized.storageMode,
      linked: false,
      fileMissing: false,
      issues: parsed.issues || [],
      addedAt,
      updatedAt: addedAt,
    });
    const fileRecord = {
      bookId: id,
      blob:
        normalized.storageMode === 'link'
          ? null
          : new Blob([buffer], { type: file.type || 'application/octet-stream' }),
      handle: null,
      name,
      size: file.size,
      type: file.type || '',
      addedAt,
    };
    if (normalized.storageMode === 'link' && file.__wkHandle) fileRecord.handle = file.__wkHandle;
    const contentRecord = {
      bookId: id,
      chapters,
      toc: chapters.map((chapter) => ({
        title: chapter.title,
        level: chapter.volumeTitle ? 1 : 2,
        volumeTitle: chapter.volumeTitle || '',
        href: chapter.href || '',
        chapterIndex: chapter.index,
        chars: chapter.chars,
      })),
      parsedAt: addedAt,
      parser: `${meta.format}-1`,
      ...(parsed.pageCount ? { pageCount: parsed.pageCount } : {}),
    };
    const db = await this.open();
    const tx = db.transaction(
      [LOCAL_STORE.books, LOCAL_STORE.files, LOCAL_STORE.contents, LOCAL_STORE.covers],
      'readwrite'
    );
    tx.objectStore(LOCAL_STORE.books).put(meta);
    tx.objectStore(LOCAL_STORE.files).put(fileRecord);
    tx.objectStore(LOCAL_STORE.contents).put(contentRecord);
    if (parsed.coverBlob) {
      tx.objectStore(LOCAL_STORE.covers).put({
        bookId: id,
        blob: parsed.coverBlob,
        width: 0,
        height: 0,
        updatedAt: addedAt,
        source: 'epub',
      });
    }
    await txDone(tx);
    if (!parsed.coverBlob && meta.format !== 'pdf') {
      // 导入后没有封面：仅在用户打开维护页时批量重建，这里不偷偷生成。
    }
    this._emit('import-book', { id });
    return { book: meta, issues: parsed.issues || [] };
  }

  /** 目录扫描：showDirectoryPicker → 递归收集书籍文件。 */
  async importDirectory(directoryHandle, config = {}) {
    if (!directoryHandle || typeof directoryHandle.values !== 'function') {
      throw new Error('浏览器不支持目录扫描（showDirectoryPicker 不可用）');
    }
    const files = [];
    const walk = async (handle) => {
      for await (const entry of handle.values()) {
        if (entry.kind === 'file' && detectFormat(entry.name, '')) {
          try {
            files.push(await entry.getFile());
          } catch {
            /* 单个文件读取失败不阻断整目录 */
          }
        } else if (entry.kind === 'directory') {
          await walk(entry);
        }
      }
    };
    await walk(directoryHandle);
    if (!files.length) throw new Error('目录中没有可导入的 EPUB / TXT / MD / PDF');
    return await this.importFiles(files, config);
  }

  /* ---------------------------- 编辑 ---------------------------- */

  async updateBook(id, patch = {}) {
    const book = await this.getBook(id);
    if (!book) throw new Error('本地书籍不存在');
    const merged = sanitizeLocalBook({
      ...book,
      ...patch,
      id: book.id,
      addedAt: book.addedAt,
      updatedAt: nowMs(),
    });
    await this._put(LOCAL_STORE.books, merged);
    if (patch.coverBlob instanceof Blob) {
      await this.setCover(id, patch.coverBlob);
    }
    this._emit('update', { id: merged.id });
    await this.syncMetadataCache();
    return await this.getBook(id);
  }

  async setCover(id, blob) {
    const book = await this.getBook(id);
    if (!book) throw new Error('本地书籍不存在');
    if (!(blob instanceof Blob)) throw new Error('封面必须是图片 Blob');
    if (!/^image\//i.test(blob.type || '')) throw new Error('封面必须是图片文件');
    if (blob.size > 8 * 1024 * 1024) throw new Error('封面图片不能超过 8 MiB');
    this._revokeCover(id);
    const db = await this.open();
    const tx = db.transaction([LOCAL_STORE.books, LOCAL_STORE.covers], 'readwrite');
    tx.objectStore(LOCAL_STORE.covers).put({
      bookId: String(id),
      blob,
      width: 0,
      height: 0,
      updatedAt: nowMs(),
      source: 'user',
    });
    tx.objectStore(LOCAL_STORE.books).put({
      ...book,
      hasCover: true,
      updatedAt: nowMs(),
    });
    await txDone(tx);
    this._emit('cover', { id });
    return true;
  }

  async removeCover(id) {
    const book = await this.getBook(id);
    if (!book) throw new Error('本地书籍不存在');
    this._revokeCover(id);
    const db = await this.open();
    const tx = db.transaction([LOCAL_STORE.books, LOCAL_STORE.covers], 'readwrite');
    tx.objectStore(LOCAL_STORE.covers).delete(String(id));
    tx.objectStore(LOCAL_STORE.books).put({ ...book, hasCover: false, updatedAt: nowMs() });
    await txDone(tx);
    this._emit('cover', { id });
    return true;
  }

  async setProgress(id, progress = {}) {
    const book = await this.getBook(id);
    if (!book) return null;
    const next = sanitizeLocalBook({
      ...book,
      progress: {
        percent: clamp01(progress.percent),
        chapterIndex: progress.chapterIndex,
        chapterTitle: progress.chapterTitle,
        locator: progress.locator,
        updatedAt: nowMs(),
      },
      lastReadAt: nowMs(),
      updatedAt: nowMs(),
    });
    // 进度写入不推送云同步缓存（只同步元数据；进度另有 profile sync 域）。
    await this._put(LOCAL_STORE.books, next);
    this._emit('progress', { id });
    return next;
  }

  /** 删除本地书：清理正文/文件/封面并返回释放字节数。 */
  async deleteBook(id) {
    const book = await this.getBook(id);
    if (!book) throw new Error('本地书籍不存在');
    const file = await this.getFile(id);
    const cover = await this.getCoverMaybe(id);
    let freed = Number(file?.size || 0) + Number(cover?.blob?.size || 0);
    this._revokeCover(id);
    this._epubArchives.delete(String(id));
    const db = await this.open();
    const tx = db.transaction(
      [LOCAL_STORE.books, LOCAL_STORE.contents, LOCAL_STORE.files, LOCAL_STORE.covers],
      'readwrite'
    );
    // 写墓碑而不是直接删记录：云同步的另一台设备能收到删除，不会复活旧书。
    tx.objectStore(LOCAL_STORE.books).put(sanitizeLocalBook({ ...book, deletedAt: nowMs(), updatedAt: nowMs() }));
    tx.objectStore(LOCAL_STORE.contents).delete(String(id));
    tx.objectStore(LOCAL_STORE.files).delete(String(id));
    tx.objectStore(LOCAL_STORE.covers).delete(String(id));
    await txDone(tx);
    this._emit('delete', { id, freed });
    await this.syncMetadataCache();
    return { id, freed };
  }

  /** 彻底清理墓碑（维护页 / 用户明确“清空”时才调用）。 */
  async purgeDeleted() {
    const rows = await this._all(LOCAL_STORE.books);
    const deleted = rows.filter((row) => Number(row?.deletedAt) > 0);
    if (!deleted.length) return { purged: 0 };
    const db = await this.open();
    const tx = db.transaction(LOCAL_STORE.books, 'readwrite');
    const store = tx.objectStore(LOCAL_STORE.books);
    for (const row of deleted) store.delete(row.id);
    await txDone(tx);
    this._emit('purge', { purged: deleted.length });
    await this.syncMetadataCache();
    return { purged: deleted.length };
  }

  async setIgnoredIssues(id, codes) {
    const book = await this.getBook(id);
    if (!book) throw new Error('本地书籍不存在');
    const ignored = normalizeIgnored(codes);
    const issues = book.issues.map((issue) => ({ ...issue, ignored: ignored.includes(issue.code) }));
    await this._put(
      LOCAL_STORE.books,
      sanitizeLocalBook({ ...book, issues, ignoredIssues: ignored, updatedAt: nowMs() })
    );
    this._emit('issues', { id });
    return ignored;
  }

  /* ---------------------------- 容量 / 维护 ---------------------------- */

  async usage() {
    const [files, covers, books] = await Promise.all([
      this._all(LOCAL_STORE.files),
      this._all(LOCAL_STORE.covers),
      this._all(LOCAL_STORE.books),
    ]);
    let fileBytes = 0;
    let coverBytes = 0;
    for (const row of files) fileBytes += Number(row?.size || 0);
    for (const row of covers) coverBytes += Number(row?.blob?.size || 0);
    let quota = 0;
    let usage = 0;
    let persisted = false;
    try {
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        quota = Number(estimate.quota) || 0;
        usage = Number(estimate.usage) || 0;
      }
      if (navigator.storage?.persisted) persisted = await navigator.storage.persisted();
    } catch {
      /* 浏览器不支持估算 */
    }
    return {
      bookCount: books.filter((row) => !Number(row?.deletedAt)).length,
      tombstoneCount: books.filter((row) => Number(row?.deletedAt) > 0).length,
      fileBytes,
      coverBytes,
      totalBytes: fileBytes + coverBytes,
      quota,
      usage,
      persisted,
      percent: quota > 0 ? Math.min(1, usage / quota) : 0,
    };
  }

  /** 导入前检查剩余空间：浏览器不保证配额，先做保守拦截。 */
  async checkSpace(bytes = 0) {
    try {
      if (!navigator.storage?.estimate) return { ok: true };
      const estimate = await navigator.storage.estimate();
      const quota = Number(estimate.quota) || 0;
      const usage = Number(estimate.usage) || 0;
      if (quota > 0 && usage + Number(bytes || 0) > quota * 0.95) {
        throw new Error('本机浏览器存储空间不足，请清理离线缓存后再导入');
      }
      return { ok: true, quota, usage };
    } catch (error) {
      if (error && /空间不足/.test(error.message || '')) throw error;
      return { ok: true };
    }
  }

  async requestPersist() {
    try {
      if (!navigator.storage?.persist) return false;
      if (navigator.storage.persisted && (await navigator.storage.persisted())) return true;
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }

  /** 维护：清理孤立文件/封面（没有元数据记录的碎片），返回释放字节。 */
  async sweepOrphans() {
    const [books, files, covers, contents] = await Promise.all([
      this._all(LOCAL_STORE.books),
      this._all(LOCAL_STORE.files),
      this._all(LOCAL_STORE.covers),
      this._all(LOCAL_STORE.contents),
    ]);
    const known = new Set(books.map((row) => String(row.id)));
    const orphanFiles = files.filter((row) => !known.has(String(row.bookId)));
    const orphanCovers = covers.filter((row) => !known.has(String(row.bookId)));
    const orphanContents = contents.filter((row) => !known.has(String(row.bookId)));
    let freed = 0;
    for (const row of orphanFiles) freed += Number(row?.size || 0);
    for (const row of orphanCovers) freed += Number(row?.blob?.size || 0);
    if (orphanFiles.length || orphanCovers.length || orphanContents.length) {
      const db = await this.open();
      const tx = db.transaction([LOCAL_STORE.files, LOCAL_STORE.covers, LOCAL_STORE.contents], 'readwrite');
      for (const row of orphanFiles) tx.objectStore(LOCAL_STORE.files).delete(row.bookId);
      for (const row of orphanCovers) tx.objectStore(LOCAL_STORE.covers).delete(row.bookId);
      for (const row of orphanContents) tx.objectStore(LOCAL_STORE.contents).delete(row.bookId);
      await txDone(tx);
    }
    return {
      orphanFiles: orphanFiles.length,
      orphanCovers: orphanCovers.length,
      orphanContents: orphanContents.length,
      freed,
    };
  }

  /** 维护：为缺失封面的本地书重建真实封面（Canvas 生成）。 */
  async rebuildMissingCovers(onProgress) {
    const books = await this.listBooks();
    const results = [];
    for (const book of books) {
      if (book.hasCover) continue;
      try {
        const blob = await renderFallbackCover({
          title: book.title,
          author: book.author,
          seed: book.id,
        });
        await this.setCover(book.id, blob);
        results.push({ id: book.id, title: book.title, size: blob.size, ok: true });
      } catch (error) {
        results.push({ id: book.id, title: book.title, ok: false, error: error?.message || String(error) });
      }
      onProgress?.({ id: book.id, title: book.title, total: books.length });
    }
    return results;
  }

  /** 维护：重算排版索引（章节字符数 / 总字数 / 目录镜像）。 */
  async reindexBooks(onProgress) {
    const books = await this.listBooks();
    const results = [];
    for (const book of books) {
      const content = await this.getContent(book.id);
      const chapters = Array.isArray(content?.chapters) ? content.chapters : [];
      const chars = chapters.reduce((sum, chapter) => sum + countTextChars(chapter.text), 0);
      const next = sanitizeLocalBook({
        ...book,
        chapterCount: chapters.length,
        chars,
        updatedAt: nowMs(),
      });
      await this._put(LOCAL_STORE.books, next);
      await this._put(LOCAL_STORE.contents, {
        bookId: book.id,
        chapters,
        toc: chapters.map((chapter, index) => ({
          title: chapter.title,
          level: chapter.volumeTitle ? 1 : 2,
          volumeTitle: chapter.volumeTitle || '',
          href: chapter.href || '',
          chapterIndex: index,
          chars: countTextChars(chapter.text),
        })),
        parsedAt: nowMs(),
        parser: `${book.format}-reindex`,
      });
      results.push({ id: book.id, title: book.title, chapters: chapters.length, chars });
      onProgress?.({ id: book.id, title: book.title, total: books.length });
    }
    await this.syncMetadataCache();
    return results;
  }

  async clearAll() {
    const db = await this.open();
    const names = [LOCAL_STORE.books, LOCAL_STORE.contents, LOCAL_STORE.files, LOCAL_STORE.covers];
    const tx = db.transaction(names, 'readwrite');
    for (const name of names) tx.objectStore(name).clear();
    await txDone(tx);
    for (const key of [...this._coverUrls.keys()]) this._revokeCover(key);
    this._epubArchives.clear();
    this._emit('clear');
    await this.syncMetadataCache();
    return true;
  }

  /* ---------------------------- 云同步元数据 ---------------------------- */

  /** 元数据快照（含墓碑），只用于 /api/profile/local-books，不含任何正文。 */
  async metadataSnapshot() {
    const rows = await this._all(LOCAL_STORE.books);
    const records = [];
    for (const row of rows) {
      const record = toSyncRecord(row);
      if (record) records.push(record);
    }
    records.sort((left, right) => left.id.localeCompare(right.id));
    return records;
  }

  /** 把元数据镜像到 localStorage，供 profile-sync / 跨标签页快速读取。 */
  async syncMetadataCache() {
    const records = await this.metadataSnapshot();
    const payload = { version: 1, updatedAt: nowMs(), books: records };
    try {
      localStorage.setItem(LOCAL_SYNC_CACHE_KEY, JSON.stringify(payload));
    } catch {
      /* 隐私模式 / 配额不足时忽略：IndexedDB 才是事实来源 */
    }
    return payload;
  }

  /**
   * 合并云端元数据：
   *   - 本机没有的书 → 生成 fileMissing 的占位记录（可在书库中看到“仅云端元数据”并提示重新导入）；
   *   - 云端墓碑 → 本机写 deletedAt（不物理删除，等待 purgeDeleted）；
   *   - 其它按 LWW。
   */
  async applyRemoteMetadata(remoteList = []) {
    const localRecords = await this.metadataSnapshot();
    const merged = mergeLocalBookMetadata(localRecords, remoteList);
    let changed = 0;
    for (const record of merged) {
      const local = await this.getBook(record.id);
      const localUpdatedAt = local ? local.updatedAt : 0;
      const localDeletedAt = local ? local.deletedAt : 0;
      if (local && record.updatedAt <= localUpdatedAt && record.deletedAt <= localDeletedAt) continue;
      if (!local) {
        const placeholder = sanitizeLocalBook({
          id: record.id,
          format: record.format,
          title: record.title,
          author: record.author,
          description: record.description,
          tags: record.tags,
          seriesName: record.seriesName,
          volumeLabel: record.volumeLabel,
          chapterCount: record.chapterCount,
          chars: record.chars,
          hasCover: record.hasCover,
          fileMissing: true,
          issues: [{ code: 'remote-only', message: '此书的文件在另一台设备，本机只有元数据，需重新导入正文' }],
          addedAt: record.addedAt,
          updatedAt: record.updatedAt,
          deletedAt: record.deletedAt,
          progress: record.percent ? { percent: record.percent, updatedAt: record.updatedAt } : null,
        });
        await this._put(LOCAL_STORE.books, placeholder);
        changed += 1;
        continue;
      }
      const next = sanitizeLocalBook({
        ...local,
        title: record.title,
        author: record.author,
        description: record.description,
        tags: record.tags,
        seriesName: record.seriesName,
        volumeLabel: record.volumeLabel,
        chapterCount: Math.max(local.chapterCount, record.chapterCount),
        chars: Math.max(local.chars, record.chars),
        hasCover: local.hasCover || record.hasCover,
        updatedAt: record.updatedAt,
        deletedAt: record.deletedAt,
        progress: record.percent
          ? { ...(local.progress || {}), percent: record.percent, updatedAt: record.updatedAt }
          : local.progress,
      });
      await this._put(LOCAL_STORE.books, next);
      changed += 1;
    }
    if (changed) {
      this._emit('remote-merge', { changed });
      await this.syncMetadataCache();
    }
    return { changed, books: merged };
  }
}

/* ------------------------------------------------------------------ */
/* 内部工具（导入选项 / 格式识别）                                      */
/* ------------------------------------------------------------------ */

export function normalizeImportOptions(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    storageMode: STORAGE_MODES.has(String(raw.storageMode)) ? String(raw.storageMode) : 'copy',
    encoding: ENCODINGS.has(String(raw.encoding)) ? String(raw.encoding) : 'auto',
    tocMode: String(raw.tocMode) === 'custom' ? 'custom' : 'auto',
    chapterRule: String(raw.chapterRule || DEFAULT_CHAPTER_RULE).slice(0, 1024),
    volumeRule: String(raw.volumeRule || DEFAULT_VOLUME_RULE).slice(0, 1024),
    autoTitles: raw.autoTitles !== false,
  };
}

export function readImportOptions() {
  const fallback = { ...LOCAL_IMPORT_DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem('wk.localImportOptions') || 'null');
    if (!raw || typeof raw !== 'object') return fallback;
    return normalizeImportOptions({ ...fallback, ...raw });
  } catch {
    return fallback;
  }
}

export function saveImportOptions(patch = {}) {
  const next = normalizeImportOptions({ ...readImportOptions(), ...patch });
  try {
    localStorage.setItem('wk.localImportOptions', JSON.stringify(next));
  } catch {
    /* 忽略存储失败 */
  }
  return next;
}

function normalizeIgnored(codes) {
  if (!Array.isArray(codes)) return [];
  const out = [];
  for (const code of codes.slice(0, 50)) {
    const text = cleanString(code, 40);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

export function detectFormat(name, mime = '') {
  const lower = String(name || '').toLowerCase();
  if (/\.epub$/.test(lower) || /epub\+zip/i.test(mime)) return 'epub';
  if (/\.pdf$/i.test(lower) || /application\/pdf/i.test(mime)) return 'pdf';
  if (/\.txt$/i.test(lower) || /text\/plain/i.test(mime)) return 'txt';
  if (/\.(md|markdown)$/i.test(lower)) return 'md';
  return '';
}

/**
 * 导入设置页的实时分章树预览（不落库）：
 * 输入一段原文 + 规则，返回 { items:[{title, volume, chars}], chapters, volumes }。
 */
export function previewTxtToc(text, options = {}) {
  const normalized = normalizeImportOptions(options);
  const split = splitTxtChapters(String(text || ''), normalized);
  const chapters = split.chapters;
  return {
    chapters,
    chapterCount: chapters.length,
    volumeCount: new Set(chapters.map((chapter) => chapter.volumeTitle).filter(Boolean)).size,
    matchedChapters: split.matchedChapters,
    items: chapters.slice(0, 200).map((chapter) => ({
      title: chapter.title,
      volume: chapter.volumeTitle || '',
      chars: chapter.chars,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* 单例与全局挂载                                                      */
/* ------------------------------------------------------------------ */

export const localDB = new LocalBookDB();

export const LOCAL_DB_API = {
  version: 'p6l-1',
  dbName: LOCAL_DB_NAME,
  maxFileBytes: LOCAL_MAX_FILE_BYTES,
  maxBooks: LOCAL_MAX_BOOKS,
  makeLocalBookId,
  detectFormat,
  normalizeTags,
  sanitizeLocalBook,
  mergeLocalBookMetadata,
  toSyncRecord,
  decodeTextBuffer,
  renderFallbackCover,
  readImportOptions,
  saveImportOptions,
  defaults: LOCAL_IMPORT_DEFAULTS,
  ...Object.fromEntries(
    [
      'open',
      'init',
      'listBooks',
      'countBooks',
      'getBook',
      'getContent',
      'getToc',
      'getFile',
      'getFileBlob',
      'hasRawEpub',
      'getEpubArrayBuffer',
      'getEpubArchive',
      'listEpubEntries',
      'readEpubEntry',
      'releaseEpubArchive',
      'getCoverBlob',
      'coverUrl',
      'importFile',
      'importFiles',
      'importDirectory',
      'updateBook',
      'setCover',
      'removeCover',
      'setProgress',
      'deleteBook',
      'purgeDeleted',
      'setIgnoredIssues',
      'usage',
      'checkSpace',
      'requestPersist',
      'sweepOrphans',
      'rebuildMissingCovers',
      'reindexBooks',
      'clearAll',
      'metadataSnapshot',
      'syncMetadataCache',
      'applyRemoteMetadata',
    ].map((name) => [name, (...args) => localDB[name](...args)])
  ),
};

// init 是 open 的别名（与 dictionary.js 的 API 习惯一致）。
LOCAL_DB_API.init = () => localDB.open();

if (typeof window !== 'undefined' && window && typeof window === 'object') {
  window.wkLocalDB = LOCAL_DB_API;
}
