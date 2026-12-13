// Lightweight EPUB metadata, cover extraction, and series/volume auto-detection.
// Uses server/zip.js (zero external dependencies).
import crypto from 'node:crypto';
import { readZip } from './zip.js';

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body.charCodeAt(0) === 35) {
      const code =
        body[1] === 'x' || body[1] === 'X'
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const known = NAMED_ENTITIES[body.toLowerCase()];
    return known === undefined ? whole : known;
  });
}

function cleanText(raw) {
  return decodeEntities(String(raw || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function readAttr(attrs, name) {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(String(attrs || ''));
  if (!match) return '';
  return match[2] ?? match[3] ?? '';
}

function dirOf(filePath) {
  const index = String(filePath || '').lastIndexOf('/');
  return index < 0 ? '' : filePath.slice(0, index + 1);
}

function resolveZipPath(baseDir, href) {
  let clean = String(href || '').split('#')[0].trim();
  if (!clean) return '';
  try {
    clean = decodeURIComponent(clean);
  } catch {}
  const stack = [];
  for (const segment of `${baseDir || ''}${clean}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  return stack.join('/');
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Auto-detect series name & volume label from a light-novel title.
 * Examples:
 *  - "刀剑神域 第03卷" -> { series: "刀剑神域", volume: "第03卷" }
 *  - "无职转生 Vol.12" -> { series: "无职转生", volume: "Vol.12" }
 *  - "狼与香辛料 05"   -> { series: "狼与香辛料", volume: "05" }
 *  - "春物（下）"      -> { series: "春物", volume: "下" }
 */
export function parseSeriesFromTitle(title) {
  const raw = String(title || '').trim();
  if (!raw) return { series: '', volume: '' };

  const patterns = [
    /^(.+?)[\s\-_:：·]+(第\s*[0-9一二三四五六七八九十百千万两〇零.]+\s*[卷册部话章集篇].*)$/,
    /^(.+?)\s*(第\s*\d+\s*[卷册部话章集篇])$/,
    /^(.+?)[\s\-_:：·]+((?:vol\.?|volume|v)\s*\d+(?:\.\d+)?(?:\s*[-~]\s*\d+)?.*)$/i,
    /^(.+?)[\s\-_:：·]+([0-9]{1,3}(?:\.[0-9])?(?:\s*(?:上|中|下|前|后|完))?)$/,
    /^(.+?)\s*[（(\[【]\s*(第?\s*[0-9一二三四五六七八九十]+(?:\s*[卷册部话集])?|上|中|下|前篇|后篇|外传|短篇集|番外)\s*[）)\]】]$/,
  ];

  for (const re of patterns) {
    const m = raw.match(re);
    if (m) {
      const series = m[1].replace(/[\s\-_:：·]+$/, '').trim();
      const volume = m[2].trim();
      if (series.length >= 2) {
        return { series: series.slice(0, 80), volume: volume.slice(0, 40) };
      }
    }
  }
  return { series: '', volume: '' };
}

/**
 * Extract OPF metadata (title, author, summary) and cover image bytes from an EPUB buffer.
 */
export function extractEpubMeta(buffer, fallbackFilename = '') {
  const fallbackTitle = String(fallbackFilename || '')
    .replace(/\.epub$/i, '')
    .trim()
    .slice(0, 120) || '未命名书籍';

  let entries;
  try {
    entries = readZip(buffer, {
      maxEntries: 6000,
      maxEntryBytes: 64 * 1024 * 1024,
      maxTotalBytes: 180 * 1024 * 1024,
    });
  } catch (err) {
    return {
      ok: false,
      error: `EPUB 解压失败: ${err?.message || err}`,
      title: fallbackTitle,
      author: '佚名',
      summary: '',
      coverBuffer: null,
    };
  }

  const byName = new Map();
  for (const e of entries) byName.set(e.name.toLowerCase(), e);

  let opfPath = '';
  const container = byName.get('meta-inf/container.xml');
  if (container) {
    const rootfile = /<rootfile\b([^>]*?)\/?>/i.exec(container.data.toString('utf8'));
    if (rootfile) opfPath = readAttr(rootfile[1], 'full-path');
  }
  if (!opfPath) {
    const found = entries.find((e) => /\.opf$/i.test(e.name));
    if (found) opfPath = found.name;
  }

  let title = fallbackTitle;
  let author = '佚名';
  let summary = '';
  let coverBuffer = null;

  if (opfPath) {
    const opfEntry = byName.get(opfPath.toLowerCase());
    if (opfEntry) {
      const xml = opfEntry.data.toString('utf8');
      const opfDir = dirOf(opfPath);

      const titleMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(xml);
      if (titleMatch) {
        const t = cleanText(titleMatch[1]).slice(0, 120);
        if (t) title = t;
      }

      const authorMatch = /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(xml);
      if (authorMatch) {
        const a = cleanText(authorMatch[1]).slice(0, 80);
        if (a) author = a;
      }

      const descMatch = /<dc:description\b[^>]*>([\s\S]*?)<\/dc:description>/i.exec(xml);
      if (descMatch) {
        summary = cleanText(descMatch[1]).slice(0, 2000);
      }

      // Find cover item: EPUB3 properties="cover-image" OR EPUB2 <meta name="cover" content="id">
      let coverMetaId = '';
      const metaRe = /<meta\b([^>]*?)\/?>/gi;
      let m;
      while ((m = metaRe.exec(xml))) {
        if (readAttr(m[1], 'name').toLowerCase() === 'cover') {
          coverMetaId = readAttr(m[1], 'content');
          break;
        }
      }

      let coverHref = '';
      const itemRe = /<item\b([^>]*?)\/?>/gi;
      while ((m = itemRe.exec(xml))) {
        const attrs = m[1];
        const id = readAttr(attrs, 'id');
        const href = readAttr(attrs, 'href');
        const media = readAttr(attrs, 'media-type').toLowerCase();
        const props = readAttr(attrs, 'properties').toLowerCase();
        if (!href) continue;
        if (props.split(/\s+/).includes('cover-image')) {
          coverHref = href;
          break;
        }
        if (coverMetaId && id === coverMetaId && media.startsWith('image/')) {
          coverHref = href;
        }
        if (!coverHref && media.startsWith('image/') && /cover/i.test(id + ' ' + href)) {
          coverHref = href;
        }
      }

      if (coverHref) {
        const resolved = resolveZipPath(opfDir, coverHref);
        const coverEntry = byName.get(resolved.toLowerCase());
        if (coverEntry && coverEntry.data && coverEntry.data.length > 0 && coverEntry.data.length <= 12 * 1024 * 1024) {
          coverBuffer = coverEntry.data;
        }
      }
    }
  }

  return { ok: true, title, author, summary, coverBuffer };
}
