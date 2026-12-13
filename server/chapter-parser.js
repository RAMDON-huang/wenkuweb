/**
 * server/chapter-parser.js — 服务端 EPUB 预解析为按章静态产物
 *
 * 目录布局：
 *   <DATA_DIR>/parsed/<bookId>/
 *   ├── meta.json             # { v, title, author, chapters:[{i,label,href,words,assets}], groups, source:{size,sha256} }
 *   ├── ch/000.json           # { v, i, label, href, blocks:[...] }
 *   ├── ch/001.json
 *   └── assets/<sha1>.<ext>   # 优先转码 .webp（无 cwebp 时自动降级复制原图）
 *
 * 零第三方依赖：复用 server/zip.js（readZip）与 server/atomic.js（atomicWrite）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readZip } from './zip.js';
import { atomicWrite } from './atomic.js';

export const PARSE_VERSION = 1;

let _cwebpAvailable = null;
export function hasCwebp() {
  if (_cwebpAvailable !== null) return _cwebpAvailable;
  try {
    execFileSync('cwebp', ['-version'], { stdio: 'ignore', timeout: 2000 });
    _cwebpAvailable = true;
  } catch {
    _cwebpAvailable = false;
  }
  return _cwebpAvailable;
}

const MIME_BY_EXT = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

export function assetMimeType(filename) {
  const ext = path
    .extname(String(filename || ''))
    .slice(1)
    .toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function padChapterIndex(i) {
  return String(Math.max(0, Number(i) || 0)).padStart(3, '0');
}

function sha1Hex(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normZipPath(p) {
  const parts = String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function resolveRelative(baseDir, href) {
  const clean = String(href || '')
    .split('#')[0]
    .split('?')[0]
    .trim();
  if (!clean) return '';
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {}
  if (decoded.startsWith('/')) return normZipPath(decoded);
  return normZipPath(baseDir ? `${baseDir}/${decoded}` : decoded);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html) {
  return decodeXmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function getAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tagStr);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? m[3] ?? '') : '';
}

/** 零依赖读取 PNG / JPEG / GIF / WEBP 原始宽高，失败返回 null。 */
export function probeImageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  try {
    // PNG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    // GIF
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf.length >= 10) {
      return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    }
    // WEBP
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.length >= 30) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { w, h };
      }
      if (chunk === 'VP8 ' && buf.length >= 30) {
        return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    // JPEG
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        if (marker === 0xd9 || marker === 0xda) break;
        const len = buf.readUInt16BE(off + 2);
        if (len < 2) break;
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          return { h: buf.readUInt16BE(off + 5), w: buf.readUInt16BE(off + 7) };
        }
        off += 2 + len;
      }
    }
  } catch {}
  return null;
}

/** 将原图按需转码为 WebP；无 cwebp 或转码失败则降级原样保存。 */
async function materializeAsset(rawBuf, origExt, assetsDir, assetMemo) {
  const hash = sha1Hex(rawBuf);
  if (assetMemo.has(hash)) return assetMemo.get(hash);

  const dims = probeImageSize(rawBuf);
  const cleanExt = (origExt || '').replace(/^\./, '').toLowerCase();
  const safeExt = MIME_BY_EXT[cleanExt] ? cleanExt : 'jpg';
  const canTranscode =
    hasCwebp() && (safeExt === 'jpg' || safeExt === 'jpeg' || safeExt === 'png' || safeExt === 'bmp');

  let finalExt = safeExt;
  let finalBuf = rawBuf;

  if (canTranscode) {
    const tmpBase = path.join(os.tmpdir(), `wk-cwebp-${hash}-${process.pid}`);
    const tmpIn = `${tmpBase}.${safeExt}`;
    const tmpOut = `${tmpBase}.webp`;
    try {
      await fsp.writeFile(tmpIn, rawBuf);
      execFileSync('cwebp', ['-q', '82', '-quiet', tmpIn, '-o', tmpOut], { stdio: 'ignore', timeout: 15000 });
      const converted = await fsp.readFile(tmpOut);
      if (converted.length > 0 && converted.length < rawBuf.length * 1.15) {
        finalBuf = converted;
        finalExt = 'webp';
      }
    } catch {
      // 降级原图
      finalBuf = rawBuf;
      finalExt = safeExt;
    } finally {
      fsp.rm(tmpIn, { force: true }).catch(() => {});
      fsp.rm(tmpOut, { force: true }).catch(() => {});
    }
  }

  const name = `${hash}.${finalExt}`;
  const dest = path.join(assetsDir, name);
  if (!fs.existsSync(dest)) {
    await atomicWrite(dest, finalBuf);
  }
  const info = { name, w: dims?.w || 0, h: dims?.h || 0 };
  assetMemo.set(hash, info);
  return info;
}

/** 解析 OPF 的 spine、manifest 与 TOC 标题映射。 */
function parseOpfStructure(entries) {
  const byLower = new Map();
  for (const [k, v] of entries) byLower.set(k.toLowerCase(), { key: k, buf: v });
  const getEntry = (p) => {
    const n = normZipPath(p);
    if (entries.has(n)) return entries.get(n);
    const hit = byLower.get(n.toLowerCase());
    return hit ? hit.buf : null;
  };

  let opfPath = '';
  const containerBuf = getEntry('META-INF/container.xml');
  if (containerBuf) {
    const m = /full-path\s*=\s*["']([^"']+)["']/i.exec(containerBuf.toString('utf8'));
    if (m) opfPath = normZipPath(m[1]);
  }
  if (!opfPath) {
    for (const k of entries.keys()) {
      if (k.toLowerCase().endsWith('.opf')) {
        opfPath = k;
        break;
      }
    }
  }
  if (!opfPath) throw new Error('OPF not found in EPUB');

  const opfBuf = getEntry(opfPath);
  if (!opfBuf) throw new Error(`OPF missing: ${opfPath}`);
  const opfXml = opfBuf.toString('utf8');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

  const titleMatch = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opfXml);
  const authorMatch = /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opfXml);
  const title = titleMatch ? stripTags(titleMatch[1]) : '';
  const author = authorMatch ? stripTags(authorMatch[1]) : '';

  const manifest = new Map();
  let navHref = '';
  let ncxHref = '';
  const itemRe = /<item\b([^>]+?)\/?\s*>/gi;
  let im;
  while ((im = itemRe.exec(opfXml))) {
    const attrs = im[1];
    const id = getAttr(attrs, 'id');
    const href = getAttr(attrs, 'href');
    const mediaType = getAttr(attrs, 'media-type').toLowerCase();
    const props = getAttr(attrs, 'properties').toLowerCase();
    if (!id || !href) continue;
    const full = resolveRelative(opfDir, href);
    manifest.set(id, { id, href, full, mediaType, props });
    if (props.split(/\s+/).includes('nav')) navHref = full;
    if (mediaType === 'application/x-dtbncx+xml') ncxHref = full;
  }

  // 解析 TOC 映射：href(normalized) -> label
  const tocLabels = new Map();
  const addTocLabel = (fullPath, label) => {
    const clean = normZipPath(fullPath);
    const txt = String(label || '').trim();
    if (clean && txt && !tocLabels.has(clean.toLowerCase())) {
      tocLabels.set(clean.toLowerCase(), txt);
    }
  };

  if (navHref) {
    const navBuf = getEntry(navHref);
    if (navBuf) {
      const navDir = navHref.includes('/') ? navHref.slice(0, navHref.lastIndexOf('/')) : '';
      const navHtml = navBuf.toString('utf8');
      const aRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let am;
      while ((am = aRe.exec(navHtml))) {
        addTocLabel(resolveRelative(navDir, am[1]), stripTags(am[2]));
      }
    }
  }
  if (ncxHref) {
    const ncxBuf = getEntry(ncxHref);
    if (ncxBuf) {
      const ncxDir = ncxHref.includes('/') ? ncxHref.slice(0, ncxHref.lastIndexOf('/')) : '';
      const ncxXml = ncxBuf.toString('utf8');
      const npRe =
        /<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
      let nm;
      while ((nm = npRe.exec(ncxXml))) {
        addTocLabel(resolveRelative(ncxDir, nm[2]), stripTags(nm[1]));
      }
    }
  }

  const spine = [];
  const spineRe = /<itemref\b([^>]+?)\/?\s*>/gi;
  let sm;
  while ((sm = spineRe.exec(opfXml))) {
    const idref = getAttr(sm[1], 'idref');
    const linear = getAttr(sm[1], 'linear').toLowerCase();
    if (linear === 'no') continue;
    const item = manifest.get(idref);
    if (!item) continue;
    spine.push({
      id: item.id,
      href: item.full,
      label: tocLabels.get(item.full.toLowerCase()) || '',
    });
  }

  return { title, author, spine, getEntry };
}

/** 从单章 XHTML 提取轻量块数组（文字 + 图片占位，不含 base64）。 */
async function extractChapterBlocks(html, { bookId, chDir, getEntry, assetsDir, assetMemo }) {
  const assetsUsed = new Set();
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let body = bodyMatch ? bodyMatch[1] : html;
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '');

  const resolveImgTag = async (rawSrc, alt = '') => {
    const src = String(rawSrc || '').trim();
    if (!src || /^data:|^blob:|^https?:/i.test(src)) return null;
    const zipPath = resolveRelative(chDir, src);
    const imgBuf = getEntry(zipPath);
    if (!imgBuf) return null;
    const ext = path.extname(zipPath);
    const info = await materializeAsset(imgBuf, ext, assetsDir, assetMemo);
    assetsUsed.add(info.name);
    return {
      type: 'img',
      src: `/api/books/${encodeURIComponent(bookId)}/assets/${encodeURIComponent(info.name)}`,
      alt: String(alt || '').trim(),
      w: info.w,
      h: info.h,
    };
  };

  // 先把 <svg>...<image href/xlink:href="...">...</svg> 转为标准占位标记
  const tokens = [];
  const tokenMap = new Map();
  let tokenSeq = 0;

  const asyncReplace = async (input, regex, replacer) => {
    const parts = [];
    let last = 0;
    let m;
    while ((m = regex.exec(input))) {
      parts.push(input.slice(last, m.index));
      parts.push(await replacer(m));
      last = m.index + m[0].length;
    }
    parts.push(input.slice(last));
    return parts.join('');
  };

  body = await asyncReplace(body, /<svg\b[\s\S]*?<\/svg>/gi, async (m) => {
    const imgM = /<image\b([^>]+?)\/?\s*>/i.exec(m[0]);
    if (!imgM) return '';
    const href = getAttr(imgM[1], 'xlink:href') || getAttr(imgM[1], 'href');
    const imgBlock = await resolveImgTag(href, '');
    if (!imgBlock) return '';
    const key = `__WK_IMG_TOKEN_${++tokenSeq}__`;
    tokenMap.set(key, imgBlock);
    return `\n<p>${key}</p>\n`;
  });

  body = await asyncReplace(body, /<img\b([^>]+?)\/?\s*>/gi, async (m) => {
    const src = getAttr(m[1], 'src');
    const alt = getAttr(m[1], 'alt');
    const imgBlock = await resolveImgTag(src, alt);
    if (!imgBlock) return '';
    const key = `__WK_IMG_TOKEN_${++tokenSeq}__`;
    tokenMap.set(key, imgBlock);
    return key;
  });

  // 切分为语义块
  const blocks = [];
  const blockRe = /<(h[1-6]|p|blockquote|li|pre|figcaption|hr)\b([^>]*)>([\s\S]*?)<\/\1>|<hr\b[^>]*\/?>/gi;
  let bm;
  let matchedAny = false;
  while ((bm = blockRe.exec(body))) {
    matchedAny = true;
    const rawTag = (bm[1] || 'hr').toLowerCase();
    if (rawTag === 'hr') {
      blocks.push({ type: 'hr' });
      continue;
    }
    const inner = bm[3] || '';
    const trimmed = inner.trim();
    if (!trimmed) continue;

    // 段落内包含图片占位符：拆分文字与独立图片块
    const imgTokenRe = /__WK_IMG_TOKEN_\d+__/g;
    if (imgTokenRe.test(trimmed)) {
      const pieces = trimmed.split(/(__WK_IMG_TOKEN_\d+__)/g);
      for (const piece of pieces) {
        if (!piece) continue;
        if (tokenMap.has(piece)) {
          blocks.push(tokenMap.get(piece));
          continue;
        }
        const text = stripTags(piece);
        if (text) {
          blocks.push({
            type: rawTag.startsWith('h') ? 'h' : rawTag === 'blockquote' ? 'quote' : 'p',
            tag: rawTag,
            text,
            html: sanitizeInlineHtml(piece),
          });
        }
      }
      continue;
    }

    const text = stripTags(trimmed);
    if (!text) continue;
    blocks.push({
      type: rawTag.startsWith('h') ? 'h' : rawTag === 'blockquote' ? 'quote' : 'p',
      tag: rawTag,
      text,
      html: sanitizeInlineHtml(trimmed),
    });
  }

  // 兜底：若整章全用 <div> 或裸文本排版（未命中 <p>/<h*>），按块级标签或换行切段
  if (!matchedAny || blocks.length === 0) {
    const fallbackPieces = body.replace(/<\/?(div|section|article|br)\b[^>]*>/gi, '\n').split(/\n+/);
    for (const raw of fallbackPieces) {
      const t = raw.trim();
      if (!t) continue;
      if (tokenMap.has(t)) {
        blocks.push(tokenMap.get(t));
        continue;
      }
      const imgParts = t.split(/(__WK_IMG_TOKEN_\d+__)/g);
      for (const piece of imgParts) {
        if (!piece) continue;
        if (tokenMap.has(piece)) {
          blocks.push(tokenMap.get(piece));
          continue;
        }
        const text = stripTags(piece);
        if (text) blocks.push({ type: 'p', tag: 'p', text, html: sanitizeInlineHtml(piece) });
      }
    }
  }

  // 统计字数
  let words = 0;
  for (const b of blocks) {
    if (b.text) words += b.text.replace(/\s+/g, '').length;
  }

  return { blocks, words, assets: [...assetsUsed] };
}

/** 仅保留安全内联排版标签（ruby/rt/rb/rp/em/strong/b/i/u/sup/sub/br/span/a），剥离事件与危险属性。 */
function sanitizeInlineHtml(html) {
  const out = String(html || '')
    .replace(/<(\/?)([a-z0-9]+)\b([^>]*)>/gi, (m, slash, tag, attrs) => {
      const t = tag.toLowerCase();
      const allowed = new Set([
        'ruby',
        'rt',
        'rb',
        'rp',
        'em',
        'strong',
        'b',
        'i',
        'u',
        's',
        'sup',
        'sub',
        'br',
        'span',
      ]);
      if (!allowed.has(t)) return '';
      if (slash) return `</${t}>`;
      if (t === 'br') return '<br>';
      if (t === 'span') {
        const cls = getAttr(attrs, 'class');
        return cls ? `<span class="${cls.replace(/[^A-Za-z0-9 _-]/g, '')}">` : '<span>';
      }
      return `<${t}>`;
    })
    .trim();
  // 如果没有内联标签，返回空字符串以省 JSON 体积（客户端直接用 text）
  if (!/<[a-z]/i.test(out)) return '';
  return out;
}

/**
 * 解析单本 EPUB 到 <parsedRoot>/<bookId>/
 * 幂等：若已存在同 sha256 且同 PARSE_VERSION 的有效产物，直接跳过。
 * @param {{ bookId: string, epubBuffer?: Buffer | null, epubPath?: string, parsedRoot: string, bookMeta?: any, force?: boolean }} options
 */
export async function parseEpubToDisk({ bookId, epubBuffer, epubPath, parsedRoot, bookMeta = null, force = false }) {
  const bookDir = path.join(parsedRoot, bookId);
  const chDirOut = path.join(bookDir, 'ch');
  const assetsDir = path.join(bookDir, 'assets');
  const metaPath = path.join(bookDir, 'meta.json');

  const buf = epubBuffer || (await fsp.readFile(epubPath));
  const sha256 = bookMeta?.sha256 || sha256Hex(buf);
  const size = buf.length;

  // 幂等检查
  if (!force && fs.existsSync(metaPath)) {
    try {
      const existing = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      if (
        existing &&
        existing.v === PARSE_VERSION &&
        existing.source?.sha256 === sha256 &&
        Array.isArray(existing.chapters) &&
        existing.chapters.length > 0 &&
        fs.existsSync(path.join(chDirOut, `${padChapterIndex(0)}.json`))
      ) {
        return { ok: true, skipped: true, meta: existing };
      }
    } catch {}
  }

  const rawEntries = readZip(buf, {
    maxEntries: 8000,
    maxEntryBytes: 64 * 1024 * 1024,
    maxTotalBytes: 220 * 1024 * 1024,
  });
  const entries = new Map();
  for (const item of rawEntries) {
    if (item && item.name && item.data) entries.set(normZipPath(item.name), item.data);
  }

  const { title: opfTitle, author: opfAuthor, spine, getEntry } = parseOpfStructure(entries);
  if (!spine.length) throw new Error('EPUB spine is empty');

  await fsp.mkdir(chDirOut, { recursive: true });
  await fsp.mkdir(assetsDir, { recursive: true });

  const assetMemo = new Map();
  const chaptersMeta = [];

  for (let i = 0; i < spine.length; i++) {
    const sp = spine[i];
    const raw = getEntry(sp.href);
    const html = raw ? raw.toString('utf8') : '';
    const chDir = sp.href.includes('/') ? sp.href.slice(0, sp.href.lastIndexOf('/')) : '';

    const { blocks, words, assets } = await extractChapterBlocks(html, {
      bookId,
      chDir,
      getEntry,
      assetsDir,
      assetMemo,
    });

    // 若 TOC 无标题，尝试取首个 h1-h3 文本，否则回退「第 N 章」
    let label = sp.label;
    if (!label) {
      const hBlock = blocks.find((b) => b.type === 'h' && b.text);
      label = hBlock ? hBlock.text.slice(0, 80) : `第 ${i + 1} 章`;
    }

    const chPayload = {
      v: PARSE_VERSION,
      i,
      label,
      href: sp.href,
      blocks,
    };
    await atomicWrite(path.join(chDirOut, `${padChapterIndex(i)}.json`), JSON.stringify(chPayload), 'utf8');

    chaptersMeta.push({
      i,
      label,
      href: sp.href,
      words,
      assets,
    });
  }

  const meta = {
    v: PARSE_VERSION,
    title: bookMeta?.title || opfTitle || '未命名书籍',
    author: bookMeta?.author || opfAuthor || '',
    chapters: chaptersMeta,
    groups: [],
    source: { size, sha256 },
    parsedAt: Date.now(),
    webp: hasCwebp(),
  };

  await atomicWrite(metaPath, JSON.stringify(meta), 'utf8');
  return { ok: true, skipped: false, meta };
}
