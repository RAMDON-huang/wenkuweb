// Server-side document conversion (md / markdown / html / htm / zip / pdf /
// docx -> chapters + images). Chapters are emitted as safe XHTML fragments so
// the EPUB builder never has to trust raw input markup.
import crypto from 'node:crypto';
import { extractPdfText, extractPdfTextAsync, PdfError } from './pdf.js';
import {
  classifyHeading,
  cleanAuthor,
  cleanBookTitle,
  decodeEntities,
  decodeHtmlBuffer,
  decodeTextBuffer,
  defaultHeadingCandidate,
  escapeXml,
  filenameBase,
  naturalCompare,
  normalizeNewlines,
  paragraphsToHtml,
  splitPlainText,
} from './text.js';
import { readZip, ZipError } from './zip.js';

export class ConvertError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = 'ConvertError';
    this.status = status;
  }
}

const TEXT_EXTENSIONS = new Set(['txt', 'text', 'md', 'markdown', 'html', 'htm', 'xhtml']);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

function extensionOf(name) {
  const base = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop();
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

function stripInlineMarkdown(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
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

class ImageCollector {
  constructor({ maxImages = 300, maxImageBytes = 20 * 1024 * 1024, maxTotalBytes = 80 * 1024 * 1024 } = {}) {
    this.images = [];
    this.maxImages = maxImages;
    this.maxImageBytes = maxImageBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.total = 0;
    this.byHash = new Map();
  }

  addFromBuffer(sourceName, data, alt = '') {
    if (!Buffer.isBuffer(data) || !data.length) return null;
    if (data.length > this.maxImageBytes || this.images.length >= this.maxImages) return null;
    const kind = sniffImage(data);
    if (!kind) return null;
    const hash = crypto.createHash('sha1').update(data).digest('hex');
    if (this.byHash.has(hash)) return this.byHash.get(hash);
    if (this.total + data.length > this.maxTotalBytes) return null;
    const href = `images/img-${String(this.images.length + 1).padStart(3, '0')}.${kind.ext}`;
    this.images.push({ name: href, data, mime: kind.mime, alt, source: sourceName });
    this.byHash.set(hash, href);
    this.total += data.length;
    return href;
  }

  addDataUri(src, alt = '') {
    const match = /^data:image\/(png|jpe?g|gif|webp);base64,([a-z0-9+/=\s]+)$/i.exec(String(src || ''));
    if (!match) return null;
    try {
      const data = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
      return this.addFromBuffer('data-uri', data, alt);
    } catch {
      return null;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Markdown                                                            */
/* ------------------------------------------------------------------ */

function joinMarkdownLines(parts) {
  let out = '';
  for (const part of parts) {
    const value = part.trim();
    if (!value) continue;
    if (!out) {
      out = value;
    } else if (/[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(value)) {
      out += ' ' + value;
    } else {
      out += value;
    }
  }
  return out;
}

function inlineMarkdown(text, resolveImage) {
  const codes = [];
  let value = String(text ?? '');
  value = value.replace(/`([^`]+)`/g, (_whole, code) => {
    codes.push(code);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });
  value = escapeXml(value);
  value = value.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\s*\)/g, (_whole, alt, src) => {
    const href = resolveImage ? resolveImage(decodeEntities(alt), decodeEntities(src)) : null;
    if (!href) return escapeXml(decodeEntities(alt));
    return `<img src="${escapeXml(href)}" alt="${escapeXml(decodeEntities(alt))}"/>`;
  });
  value = value.replace(/\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\s*\)/g, (_whole, label, href) => {
    if (/^https?:\/\//i.test(href)) return `<a href="${href}">${label}</a>`;
    return label;
  });
  value = value.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  value = value.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  value = value.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  value = value.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1<em>$2</em>');
  value = value.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  value = value.replace(/\u0000CODE(\d+)\u0000/g, (_whole, index) => `<code>${escapeXml(codes[Number(index)])}</code>`);
  return value;
}

function parseMarkdown(text, resolveImage) {
  const lines = normalizeNewlines(text).split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      const marker = fence[1];
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'pre', html: `<pre>${escapeXml(code.join('\n'))}</pre>` });
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2], plain: heading[2] });
      i++;
      continue;
    }
    // Setext headings (`Title` + === / ---).
    if (
      i + 1 < lines.length &&
      line.trim() &&
      /^\s{0,3}(=+|-{3,})\s*$/.test(lines[i + 1]) &&
      !/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)
    ) {
      const level = lines[i + 1].trim().startsWith('=') ? 1 : 2;
      blocks.push({ type: 'heading', level, text: line.trim(), plain: line.trim() });
      i += 2;
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }
    const listMatch = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (listMatch) {
      const ordered = Boolean(listMatch[2]);
      const items = [];
      while (i < lines.length) {
        const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(lines[i]);
        if (!item || Boolean(item[2]) !== ordered) break;
        items.push(`<li>${inlineMarkdown(item[3], resolveImage)}</li>`);
        i++;
      }
      blocks.push({
        type: 'list',
        html: `<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`,
      });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const text = joinMarkdownLines(quote);
      blocks.push({ type: 'quote', html: `<blockquote><p>${inlineMarkdown(text, resolveImage)}</p></blockquote>` });
      continue;
    }
    const paragraph = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      if (!next.trim()) break;
      if (/^\s*(```|~~~|#{1,6}\s|>|(?:[-*+]|\d+[.)])\s+)/.test(next)) break;
      paragraph.push(next);
      i++;
    }
    const joined = joinMarkdownLines(paragraph);
    blocks.push({
      type: 'p',
      html: `<p>${inlineMarkdown(joined, resolveImage)}</p>`,
      plain: stripInlineMarkdown(joined),
    });
  }
  return blocks;
}

function renderBlock(block) {
  if (!block) return '';
  switch (block.type) {
    case 'p':
      return block.html || '';
    case 'list':
      return block.html || '';
    case 'quote':
      return block.html || '';
    case 'pre':
      return block.html || '';
    case 'hr':
      return '<hr/>';
    default:
      return '';
  }
}

function buildChaptersFromBlocks(blocks, { fallbackTitle, suggestedTitle, splitLevel = 0, skipIndex = -1 }) {
  const chapters = [];
  /** @type {{ title: string, parts: string[] } | null} */
  let current = null;
  const start = (title) => {
    current = { title: cleanBookTitle(title, fallbackTitle), parts: [] };
    chapters.push(current);
  };
  const ensure = () => {
    if (!current) start('前言');
  };

  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    if (index === skipIndex) continue;
    let breakTitle = null;
    if (block.type === 'heading') {
      if (splitLevel > 0 && block.level <= splitLevel) {
        breakTitle = block.plain || block.text;
      } else if (splitLevel === 0) {
        // No markdown headings at all: fall back to the author TXT rules.
        breakTitle = null;
      }
    } else if (splitLevel === 0 && block.plain) {
      const kind = classifyHeading(block.plain.trim());
      if (kind) breakTitle = defaultHeadingCandidate(block.plain.trim());
    }

    if (breakTitle) {
      start(breakTitle);
      continue;
    }
    if (block.type === 'heading') {
      ensure();
      current.parts.push(`<h3>${escapeXml(stripInlineMarkdown(block.plain || block.text))}</h3>`);
      continue;
    }
    const html = renderBlock(block);
    if (!html.trim()) continue;
    ensure();
    current.parts.push(html);
  }

  let result = chapters
    .filter((chapter) => chapter.parts.join('').trim())
    .map((chapter) => ({ title: chapter.title, html: chapter.parts.join('\n') }));

  if (!result.length) {
    const all = blocks.map(renderBlock).join('\n').trim();
    if (all) result = [{ title: cleanBookTitle(suggestedTitle || fallbackTitle), html: all }];
  }
  if (result.length > 1000) throw new ConvertError('转换出的章节超过 1000 个，请拆分原书后导入');
  return { title: cleanBookTitle(suggestedTitle || fallbackTitle), chapters: result };
}

/**
 * @param {string} text
 * @param {{ fallbackTitle?: string, resolveImage?: any }} [options]
 */
export function convertMarkdown(text, { fallbackTitle = '正文', resolveImage } = {}) {
  const blocks = parseMarkdown(text, resolveImage);
  const headings = blocks.filter((block) => block.type === 'heading');
  const h1 = headings.filter((block) => block.level === 1);
  const h2 = headings.filter((block) => block.level === 2);
  let suggestedTitle = null;
  let splitLevel = 0;
  let skipIndex = -1;
  if (h1.length === 1 && h2.length >= 1) {
    suggestedTitle = stripInlineMarkdown(h1[0].plain);
    splitLevel = 2;
    skipIndex = blocks.indexOf(h1[0]);
  } else if (h1.length >= 1) {
    splitLevel = 1;
    suggestedTitle = stripInlineMarkdown(h1[0].plain);
  } else if (h2.length >= 1) {
    splitLevel = 2;
  }
  return buildChaptersFromBlocks(blocks, { fallbackTitle, suggestedTitle, splitLevel, skipIndex });
}

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

function htmlAttribute(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = re.exec(tag);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : '';
}

/**
 * @param {string} html
 * @param {{ fallbackTitle?: string, resolveImage?: any }} [options]
 */
export function convertHtml(html, { fallbackTitle = '正文', resolveImage } = {}) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const documentTitle = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  let body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] ?? html;
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|iframe|object|embed|svg|nav)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|noscript|iframe|object|embed)\b[^>]*\/?>/gi, '');

  const images = [];
  body = body.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = htmlAttribute(tag, 'src');
    const alt = htmlAttribute(tag, 'alt');
    if (!src) return '';
    const index = images.length;
    images.push({ src, alt });
    return `\u0000IMG${index}\u0000`;
  });
  body = body.replace(/<h([1-6])\b[^>]*>/gi, (_whole, level) => `\n\u0000H${level}\u0000`);
  body = body.replace(/<\/(h[1-6])>/gi, '\n');
  body = body.replace(/<li\b[^>]*>/gi, '\n\u2022 ');
  body = body.replace(
    /<\/(p|div|section|article|header|footer|main|aside|li|tr|blockquote|figure|figcaption|table|ul|ol|dl|dt|dd|pre)>/gi,
    '\n'
  );
  body = body.replace(/<br\s*\/?>/gi, '\n');
  body = body.replace(/<\/(td|th)>/gi, '\t');
  body = body.replace(/<(td|th)\b[^>]*>/gi, '\t');
  body = body.replace(/<[^>]+>/g, '');
  body = decodeEntities(body).replace(/\u00a0/g, ' ');

  const lineToHtml = (line) => {
    let out = '';
    let last = 0;
    for (const match of line.matchAll(/\u0000IMG(\d+)\u0000/g)) {
      out += escapeXml(line.slice(last, match.index));
      const image = images[Number(match[1])];
      const href = image && resolveImage ? resolveImage(image.alt, image.src) : null;
      if (href) out += `<img src="${escapeXml(href)}" alt="${escapeXml(image.alt)}"/>`;
      last = match.index + match[0].length;
    }
    return out + escapeXml(line.slice(last));
  };

  const blocks = [];
  const lines = body.split(/\n+/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t]+/g, ' ').trim();
    if (!line || line === '\u2022') continue;
    const heading = /^\u0000H([1-6])\u0000(.*)$/.exec(line);
    if (heading) {
      const text = heading[2].trim();
      if (text) blocks.push({ type: 'heading', level: Number(heading[1]), plain: text });
      continue;
    }
    const plain = line.replace(/\u0000IMG\d+\u0000/g, '').trim();
    blocks.push({ type: 'p', html: `<p>${lineToHtml(line)}</p>`, plain: plain.replace(/^[•\u2022]\s*/, '') });
  }

  const headings = blocks.filter((block) => block.type === 'heading');
  const h1 = headings.filter((block) => block.level === 1);
  const h2 = headings.filter((block) => block.level === 2);
  let suggestedTitle = documentTitle || null;
  let splitLevel = 0;
  let skipIndex = -1;
  if (h1.length === 1 && h2.length >= 1) {
    if (!suggestedTitle) suggestedTitle = stripInlineMarkdown(h1[0].plain);
    splitLevel = 2;
    skipIndex = blocks.indexOf(h1[0]);
  } else if (h1.length >= 1) {
    if (!suggestedTitle) suggestedTitle = stripInlineMarkdown(h1[0].plain);
    splitLevel = 1;
  } else if (h2.length >= 1) {
    splitLevel = 2;
  }
  return buildChaptersFromBlocks(blocks, { fallbackTitle, suggestedTitle, splitLevel, skipIndex });
}

/* ------------------------------------------------------------------ */
/* DOCX                                                                */
/* ------------------------------------------------------------------ */

function docxParagraphText(xml) {
  let text = '';
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br)\b[^>]*\/>/g;
  for (const match of xml.matchAll(re)) {
    if (match[1] !== undefined) text += decodeEntities(match[1]);
    else if (match[2] === 'tab') text += '\t';
    else text += ' ';
  }
  return text.replace(/[ \t]+/g, ' ').trim();
}

function docxParagraphs(xml) {
  const paragraphs = [];
  for (const match of xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)) {
    const inner = match[1];
    const text = docxParagraphText(inner);
    if (!text) continue;
    const style = /<w:pStyle\s+w:val="([^"]+)"/i.exec(inner)?.[1] || '';
    let level = 0;
    const heading = /^(?:heading|标题)\s*([1-6])$/i.exec(style) || /^Heading([1-6])$/i.exec(style);
    if (heading) level = Number(heading[1]);
    else if (/^Title$/i.test(style)) level = 1;
    else {
      const outline = /<w:outlineLvl\s+w:val="(\d)"/i.exec(inner)?.[1];
      if (outline !== undefined && Number(outline) <= 5) level = Number(outline) + 1;
    }
    paragraphs.push({ text, level });
  }
  return paragraphs;
}

export function convertDocx(buffer, { fallbackTitle = '正文' } = {}) {
  let entries;
  try {
    entries = readZip(buffer);
  } catch (error) {
    throw new ConvertError(`DOCX 解析失败：${error.message}`);
  }
  const documentEntry = entries.find((entry) => entry.name.toLowerCase() === 'word/document.xml');
  if (!documentEntry) throw new ConvertError('DOCX 中缺少 word/document.xml');
  const core = entries.find((entry) => entry.name.toLowerCase() === 'docprops/core.xml');
  let coreTitle = '';
  let coreAuthor = '';
  if (core) {
    const xml = core.data.toString('utf8');
    coreTitle = decodeEntities(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(xml)?.[1] || '').trim();
    coreAuthor = decodeEntities(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(xml)?.[1] || '').trim();
  }
  const paragraphs = docxParagraphs(documentEntry.data.toString('utf8'));
  if (!paragraphs.length) throw new ConvertError('DOCX 中没有可读取的段落');

  const blocks = paragraphs.map((paragraph) =>
    paragraph.level
      ? { type: 'heading', level: paragraph.level, plain: paragraph.text }
      : { type: 'p', html: `<p>${escapeXml(paragraph.text)}</p>`, plain: paragraph.text }
  );
  const headings = blocks.filter((block) => block.type === 'heading');
  const h1 = headings.filter((block) => block.level === 1);
  const h2 = headings.filter((block) => block.level === 2);
  let suggestedTitle = coreTitle || null;
  let splitLevel = 0;
  let skipIndex = -1;
  if (h1.length === 1 && h2.length >= 1) {
    if (!suggestedTitle) suggestedTitle = h1[0].plain;
    splitLevel = 2;
    skipIndex = blocks.indexOf(h1[0]);
  } else if (h1.length >= 1) {
    if (!suggestedTitle) suggestedTitle = h1[0].plain;
    splitLevel = 1;
  } else if (h2.length >= 1) {
    splitLevel = 2;
  }
  const converted = buildChaptersFromBlocks(blocks, { fallbackTitle, suggestedTitle, splitLevel, skipIndex });
  return { ...converted, author: cleanAuthor(coreAuthor) };
}

/* ------------------------------------------------------------------ */
/* ZIP archive                                                         */
/* ------------------------------------------------------------------ */

function makeArchiveImageResolver(imageEntries, collector, used) {
  const byPath = new Map();
  const byBase = new Map();
  for (const entry of imageEntries) {
    const path = entry.name.toLowerCase();
    byPath.set(path, entry);
    const base = path.split('/').pop();
    if (!byBase.has(base)) byBase.set(base, entry);
  }
  return (alt, src) => {
    let value = String(src || '').trim();
    if (!value || /^(?:javascript|vbscript):/i.test(value)) return null;
    if (/^data:/i.test(value)) return collector.addDataUri(value, alt);
    if (/^(?:[a-z]+:)?\/\//i.test(value)) return null;
    value = value.split('#')[0].split('?')[0];
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep undecodable raw path */
    }
    value = value.replace(/^\.?\//, '').toLowerCase();
    const entry = byPath.get(value) || byBase.get(value.split('/').pop());
    if (!entry) return null;
    const href = collector.addFromBuffer(entry.name, entry.data, alt);
    if (href) used.add(entry.name);
    return href;
  };
}

function imageFigure(href, alt) {
  const caption = alt ? `<figcaption>${escapeXml(alt)}</figcaption>` : '';
  return `<figure><img src="${escapeXml(href)}" alt="${escapeXml(alt || '')}"/>${caption}</figure>`;
}

function convertArchiveTextEntry(entry, resolver) {
  const extension = extensionOf(entry.name);
  const fallbackTitle = filenameBase(entry.name);
  if (extension === 'txt' || extension === 'text') {
    const text = decodeTextBuffer(entry.data);
    const chapters = splitPlainText(text, fallbackTitle);
    return { title: fallbackTitle, chapters };
  }
  if (extension === 'md' || extension === 'markdown') {
    return convertMarkdown(decodeTextBuffer(entry.data), { fallbackTitle, resolveImage: resolver });
  }
  if (extension === 'html' || extension === 'htm' || extension === 'xhtml') {
    return convertHtml(decodeHtmlBuffer(entry.data), { fallbackTitle, resolveImage: resolver });
  }
  return null;
}

export function convertZip(buffer, { fallbackTitle = '正文' } = {}) {
  let entries;
  try {
    entries = readZip(buffer);
  } catch (error) {
    throw new ConvertError(`ZIP 解析失败：${error.message}`);
  }
  const mimetype = entries.find((entry) => entry.name.toLowerCase() === 'mimetype');
  if (mimetype && mimetype.data.toString('latin1').trim() === 'application/epub+zip') {
    throw new ConvertError('这是 EPUB 压缩包，请直接按 EPUB 导入');
  }

  const texts = [];
  const images = [];
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (lower.startsWith('__macosx/') || lower.split('/').some((part) => part.startsWith('._'))) continue;
    const extension = extensionOf(lower);
    if (TEXT_EXTENSIONS.has(extension)) texts.push(entry);
    else if (IMAGE_EXTENSIONS.has(extension) && entry.data.length <= 20 * 1024 * 1024) images.push(entry);
  }
  texts.sort((a, b) => naturalCompare(a.name, b.name));
  images.sort((a, b) => naturalCompare(a.name, b.name));

  const collector = new ImageCollector();
  const used = new Set();
  const resolver = makeArchiveImageResolver(images, collector, used);
  const chapters = [];
  let suggestedTitle = '';
  const failures = [];

  for (const entry of texts) {
    try {
      const converted = convertArchiveTextEntry(entry, resolver);
      if (!converted?.chapters?.length) continue;
      chapters.push(...converted.chapters);
    } catch (error) {
      failures.push(`${entry.name}: ${error.message}`);
    }
  }

  if (!chapters.length && !images.length) {
    throw new ConvertError(
      failures.length
        ? `ZIP 中的文本无法转换：${failures.slice(0, 2).join('；')}`
        : 'ZIP 中没有可识别的 txt/html/md 或图片'
    );
  }

  const unused = images.filter((entry) => !used.has(entry.name));
  const figures = [];
  for (const entry of unused) {
    const href = collector.addFromBuffer(entry.name, entry.data, filenameBase(entry.name));
    if (href) figures.push(imageFigure(href, filenameBase(entry.name)));
  }

  if (!chapters.length) {
    // Image-only archive: one chapter per picture (bounded), like a scan set.
    if (figures.length > 300) figures.length = 300;
    const pictures = figures.map((html, index) => ({
      title: figures.length === 1 ? filenameBase(unused[0]?.name || '插图') : `插图 ${index + 1}`,
      html,
    }));
    return {
      title: cleanBookTitle(suggestedTitle || fallbackTitle),
      chapters: pictures,
      images: collector.images,
      author: '',
    };
  }
  if (figures.length) {
    if (figures.length <= 6) {
      chapters[chapters.length - 1].html += '\n' + figures.join('\n');
    } else {
      for (let start = 0, part = 1; start < figures.length && chapters.length < 1000; start += 24, part++) {
        chapters.push({ title: `插图 ${part}`, html: figures.slice(start, start + 24).join('\n') });
      }
    }
  }
  if (!suggestedTitle) suggestedTitle = fallbackTitle;

  return {
    title: cleanBookTitle(suggestedTitle),
    chapters: chapters.slice(0, 1000),
    images: collector.images,
    author: '',
  };
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

export function convertPdf(buffer, { fallbackTitle = '正文' } = {}) {
  let extracted;
  try {
    extracted = extractPdfText(buffer);
  } catch (error) {
    if (error instanceof PdfError) throw new ConvertError(error.message);
    throw error;
  }
  const text = normalizeNewlines(extracted.text);
  const chapters = splitPlainText(text, fallbackTitle, { maxChapters: 1000 });
  if (!chapters.length) throw new ConvertError('PDF 中没有可提取的正文');
  return {
    title: cleanBookTitle(fallbackTitle),
    chapters,
    images: [],
    author: '',
    tool: extracted.tool,
  };
}

export async function convertPdfAsync(buffer, { fallbackTitle = '正文' } = {}) {
  let extracted;
  try {
    extracted = await extractPdfTextAsync(buffer);
  } catch (error) {
    if (error instanceof PdfError) throw new ConvertError(error.message);
    throw error;
  }
  const text = normalizeNewlines(extracted.text);
  const chapters = splitPlainText(text, fallbackTitle, { maxChapters: 1000 });
  if (!chapters.length) throw new ConvertError('PDF 中没有可提取的正文');
  return {
    title: cleanBookTitle(fallbackTitle),
    chapters,
    images: [],
    author: '',
    tool: extracted.tool,
  };
}

/* ------------------------------------------------------------------ */
/* FB2                                                                 */
/* ------------------------------------------------------------------ */

function decodeXmlBuffer(buffer) {
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');
  const declared = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1]?.toLowerCase();
  const labels = {
    'utf-8': 'utf-8',
    utf8: 'utf-8',
    'utf-16': 'utf-16le',
    'utf-16le': 'utf-16le',
    'utf-16be': 'utf-16be',
    'windows-1251': 'windows-1251',
    cp1251: 'windows-1251',
    'koi8-r': 'koi8-r',
    'windows-1252': 'windows-1252',
    cp1252: 'windows-1252',
    gb2312: 'gb18030',
    gbk: 'gb18030',
    gb18030: 'gb18030',
    big5: 'big5',
  };
  const label = labels[declared];
  if (label) {
    try {
      return new TextDecoder(label, { fatal: false }).decode(buffer);
    } catch {
      /* fall through to the generic decoder */
    }
  }
  return decodeTextBuffer(buffer);
}

function fbText(fragment) {
  return decodeEntities(String(fragment || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function xmlAttribute(attrs, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(String(attrs || ''));
  return match ? decodeEntities(match[2] ?? match[3] ?? '') : '';
}

/**
 * FB2 (FictionBook 2) is XML. Body sections become chapters, title/subtitle
 * become headings, and <binary> payloads (cover/illustrations) are decoded and
 * embedded through the same image collector as every other importer.
 */
export function convertFb2(buffer, { fallbackTitle = '正文' } = {}) {
  const xml = decodeXmlBuffer(buffer).replace(/^\uFEFF/, '');
  if (!/<FictionBook[\s>]/i.test(xml)) {
    throw new ConvertError('不是有效的 FB2（缺少 FictionBook 根元素）');
  }

  const binaries = new Map();
  const binaryRe = /<binary\b([^>]*)>([\s\S]*?)<\/binary\s*>/gi;
  let binaryMatch;
  while ((binaryMatch = binaryRe.exec(xml))) {
    const id = xmlAttribute(binaryMatch[1], 'id');
    if (!id) continue;
    const base64 = binaryMatch[2].replace(/\s+/g, '');
    if (!base64 || base64.length > 40 * 1024 * 1024) continue;
    try {
      const data = Buffer.from(base64, 'base64');
      if (data.length) binaries.set(id, data);
    } catch {
      /* corrupt binary: drop only that illustration */
    }
  }

  const collector = new ImageCollector();
  const resolveImage = (alt, src) => {
    const id = String(src || '')
      .replace(/^fb2img:/i, '')
      .replace(/^#/, '');
    const data = binaries.get(id);
    if (!data) return null;
    return collector.addFromBuffer(`fb2:${id}`, data, alt);
  };

  const description = /<description\b[^>]*>([\s\S]*?)<\/description\s*>/i.exec(xml)?.[1] || '';
  const titleInfo = /<title-info\b[^>]*>([\s\S]*?)<\/title-info\s*>/i.exec(description)?.[1] || '';
  const bookTitle = fbText(/<book-title\b[^>]*>([\s\S]*?)<\/book-title\s*>/i.exec(titleInfo)?.[1] || '');
  const authorBlock = /<author\b[^>]*>([\s\S]*?)<\/author\s*>/i.exec(titleInfo)?.[1] || '';
  const authorName = ['first-name', 'middle-name', 'last-name', 'nickname']
    .map((field) =>
      fbText(new RegExp(`<${field}\\b[^>]*>([\\s\\S]*?)</${field}\\s*>`, 'i').exec(authorBlock)?.[1] || '')
    )
    .filter(Boolean)
    .join(' ');
  let coverId = '';
  const coverPage = /<coverpage\b[^>]*>([\s\S]*?)<\/coverpage\s*>/i.exec(description)?.[1] || '';
  const coverImageTag = /<image\b([^>]*?)\/?>/i.exec(coverPage)?.[1] || '';
  coverId =
    xmlAttribute(coverImageTag, 'l:href') ||
    xmlAttribute(coverImageTag, 'xlink:href') ||
    xmlAttribute(coverImageTag, 'href');
  coverId = coverId.replace(/^#/, '');

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(xml);
  if (!bodyMatch) throw new ConvertError('FB2 缺少 body 正文');
  const body = bodyMatch[1]
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi, (_whole, inner) => `<h2>${escapeXml(fbText(inner))}</h2>`)
    .replace(/<subtitle\b[^>]*>([\s\S]*?)<\/subtitle\s*>/gi, (_whole, inner) => `<h3>${escapeXml(fbText(inner))}</h3>`)
    .replace(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi, (_whole, inner) => `<p>${escapeXml(fbText(inner))}</p>`)
    .replace(/<v\b[^>]*>([\s\S]*?)<\/v\s*>/gi, (_whole, inner) => `<p>${escapeXml(fbText(inner))}</p>`)
    .replace(/<image\b([^>]*?)\/?>/gi, (_whole, attrs) => {
      const href = xmlAttribute(attrs, 'l:href') || xmlAttribute(attrs, 'xlink:href') || xmlAttribute(attrs, 'href');
      if (!href) return '';
      return `<img src="fb2img:${escapeXml(href.replace(/^#/, ''))}" alt="插图"/>`;
    })
    .replace(
      /<\/?(?:section|body|epigraph|cite|poem|stanza|annotation|text-author|date|publisher|empty-line|emphasis|strong|style|a|sup|sub|code)\b[^>]*>/gi,
      '\n'
    )
    // Keep the HTML tags we just generated; drop every other FB2 element so no
    // raw XML reaches the EPUB. convertHtml escapes all text afterwards.
    .replace(/<\/?(?!(?:p|h2|h3|img|figure|blockquote)\b)[a-zA-Z][^>]*>/gi, ' ');

  let coverHref = '';
  if (coverId && binaries.has(coverId)) {
    coverHref = collector.addFromBuffer(`fb2-cover:${coverId}`, binaries.get(coverId), '封面') || '';
  }

  const html = `<!DOCTYPE html><html><head><title>${escapeXml(
    bookTitle || fallbackTitle
  )}</title></head><body>${body}</body></html>`;
  const converted = convertHtml(html, { fallbackTitle, resolveImage });
  if (!converted.chapters.length) throw new ConvertError('FB2 中没有可读取的正文');
  // Attach the extracted cover to the first real chapter instead of creating a
  // separate image-only "前言" chapter.
  if (coverHref) {
    converted.chapters[0].html = `<figure><img src="${escapeXml(coverHref)}" alt="封面"/></figure>\n${converted.chapters[0].html}`;
  }
  converted.author = cleanAuthor(authorName);
  converted.images = collector.images;
  return converted;
}

/* ------------------------------------------------------------------ */
/* RTF                                                                 */
/* ------------------------------------------------------------------ */

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'headerl',
  'headerr',
  'headerf',
  'footer',
  'footerl',
  'footerr',
  'footerf',
  'footnote',
  'annotation',
  'field',
  'fldinst',
  'themedata',
  'colorschememapping',
  'datastore',
  'latentstyles',
  'listtable',
  'listoverridetable',
  'rsidtbl',
  'generator',
  'xmlnstbl',
  'mmathpr',
]);

function rtfCharset(codepage) {
  if (codepage === 936 || codepage === 54936) return 'gb18030';
  if (codepage === 950) return 'big5';
  if (codepage === 65001) return 'utf-8';
  if (codepage === 1251) return 'windows-1251';
  return 'windows-1252';
}

function skipRtfGroup(raw, start) {
  let depth = 0;
  let index = start;
  while (index < raw.length) {
    const ch = raw[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      index += 1;
      if (depth === 0) return index;
      continue;
    }
    index += 1;
  }
  return index;
}

/**
 * RTF text extraction without any dependency: skip font/color/picture/style
 * destinations, honour \par/\line/\tab, decode \'hh byte runs with the declared
 * ANSI code page (Chinese 936 -> GB18030), and \uN Unicode escapes.
 */
export function convertRtf(buffer, { fallbackTitle = '正文' } = {}) {
  const raw = buffer.toString('latin1');
  if (!/^\s*\{\\rtf/i.test(raw)) throw new ConvertError('不是有效的 RTF 文档');
  const codePage = Number(/\\ansicpg(\d+)/.exec(raw)?.[1] || 1252);
  const charset = rtfCharset(codePage);

  let output = '';
  let pendingBytes = [];
  const flushBytes = () => {
    if (!pendingBytes.length) return;
    try {
      output += new TextDecoder(charset, { fatal: false }).decode(Buffer.from(pendingBytes));
    } catch {
      output += Buffer.from(pendingBytes).toString('latin1');
    }
    pendingBytes = [];
  };
  const emitText = (value) => {
    if (!value) return;
    flushBytes();
    output += value;
  };
  const emitByte = (byte) => {
    pendingBytes.push(byte);
  };

  let index = 0;
  let ucSkip = 1;
  while (index < raw.length) {
    const ch = raw[index];

    if (ch === '{') {
      if (raw.startsWith('\\*', index + 1)) {
        index = skipRtfGroup(raw, index);
        continue;
      }
      const first = /^\\([a-zA-Z]+)/.exec(raw.slice(index + 1, index + 48));
      if (first && RTF_SKIP_DESTINATIONS.has(first[1].toLowerCase())) {
        index = skipRtfGroup(raw, index);
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === '}') {
      index += 1;
      continue;
    }
    if (ch === '\\') {
      const next = raw[index + 1];
      if (next === undefined) break;
      if (!/[a-zA-Z]/.test(next)) {
        if (next === "'") {
          const hex = raw.slice(index + 2, index + 4);
          if (/^[0-9a-f]{2}$/i.test(hex)) {
            emitByte(Number.parseInt(hex, 16));
            index += 4;
          } else {
            index += 2;
          }
          continue;
        }
        if (next === '\\' || next === '{' || next === '}') {
          emitText(next);
          index += 2;
          continue;
        }
        if (next === '~') {
          emitText('\u00a0');
          index += 2;
          continue;
        }
        if (next === '_') {
          emitText('-');
          index += 2;
          continue;
        }
        if (next === '-') {
          index += 2;
          continue;
        }
        if (next === '\r' || next === '\n') {
          index += 2;
          continue;
        }
        index += 2;
        continue;
      }

      const control = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(raw.slice(index));
      if (!control) {
        index += 1;
        continue;
      }
      const word = control[1].toLowerCase();
      const parameter = control[2] !== undefined ? Number(control[2]) : null;
      index += control[0].length;

      if (word === 'par' || word === 'line' || word === 'sect' || word === 'page' || word === 'row') {
        emitText('\n');
      } else if (word === 'tab') {
        emitText('\t');
      } else if (word === 'uc' && parameter !== null) {
        ucSkip = Math.max(0, Math.min(parameter, 8));
      } else if (word === 'u' && parameter !== null) {
        const code = parameter < 0 ? parameter + 65536 : parameter;
        try {
          emitText(String.fromCharCode(code));
        } catch {
          /* out-of-range surrogate: skip */
        }
        // Consume the ANSI fallback character(s) after \uN.
        let skip = ucSkip;
        while (skip > 0 && index < raw.length) {
          if (raw[index] === '\\' && raw[index + 1] === "'") {
            index += 4;
          } else if (raw[index] === '\\' && /[a-zA-Z]/.test(raw[index + 1] || '')) {
            break;
          } else {
            index += 1;
          }
          skip -= 1;
        }
      } else if (word === 'bin' && parameter !== null) {
        index += Math.max(0, parameter);
      }
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      index += 1;
      continue;
    }
    emitText(ch);
    index += 1;
  }
  flushBytes();

  const text = output
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) throw new ConvertError('RTF 中没有可提取的正文');
  const chapters = splitPlainText(text, fallbackTitle);
  if (!chapters.length) throw new ConvertError('RTF 中没有可读取的章节');
  return { title: cleanBookTitle(fallbackTitle), chapters, images: [], author: '' };
}

/* ------------------------------------------------------------------ */
/* DOC (legacy binary Word, OLE/CFB + piece table)                     */
/* ------------------------------------------------------------------ */

function readU16LE(buffer, offset) {
  return offset >= 0 && offset + 2 <= buffer.length ? buffer.readUInt16LE(offset) : 0;
}

function readU32LE(buffer, offset) {
  return offset >= 0 && offset + 4 <= buffer.length ? buffer.readUInt32LE(offset) : 0;
}

function readBigU16(buffer, offset) {
  return offset >= 0 && offset + 2 <= buffer.length ? buffer.readUInt16BE(offset) : 0;
}

function readBigU32(buffer, offset) {
  return offset >= 0 && offset + 4 <= buffer.length ? buffer.readUInt32BE(offset) : 0;
}

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const END_OF_CHAIN = 0xfffffffe;

/** Minimal OLE/CFB reader: enough to pull WordDocument and 0Table/1Table. */
function readCfbStreams(buffer) {
  if (buffer.length < 512 || !buffer.subarray(0, 8).equals(CFB_MAGIC)) {
    throw new Error('不是 OLE 复合文档');
  }
  const sectorSize = 1 << readU16LE(buffer, 0x1e);
  const miniSectorSize = 1 << readU16LE(buffer, 0x20);
  const fatSectorCount = readU32LE(buffer, 0x2c);
  const firstDirSector = readU32LE(buffer, 0x30);
  const miniCutoff = readU32LE(buffer, 0x38);
  const firstMiniFatSector = readU32LE(buffer, 0x3c);
  const miniFatSectorCount = readU32LE(buffer, 0x40);
  const firstDifatSector = readU32LE(buffer, 0x44);
  const difatSectorCount = readU32LE(buffer, 0x48);
  if (![512, 4096].includes(sectorSize) || ![64, 4096].includes(miniSectorSize)) {
    throw new Error('OLE 扇区大小异常');
  }

  const sectorData = (sector) => {
    const start = (sector + 1) * sectorSize;
    return start < buffer.length
      ? buffer.subarray(start, Math.min(buffer.length, start + sectorSize))
      : Buffer.alloc(0);
  };

  const difat = [];
  for (let i = 0; i < 109; i += 1) difat.push(readU32LE(buffer, 0x4c + i * 4));
  let difatSector = firstDifatSector;
  const seenDifat = new Set();
  for (let i = 0; i < difatSectorCount && difatSector < END_OF_CHAIN && !seenDifat.has(difatSector); i += 1) {
    seenDifat.add(difatSector);
    const data = sectorData(difatSector);
    for (let off = 0; off + 4 <= data.length - 4; off += 4) difat.push(readU32LE(data, off));
    difatSector = readU32LE(data, Math.max(0, data.length - 4));
  }

  const fat = [];
  const seenFat = new Set();
  for (const sector of difat.slice(0, fatSectorCount)) {
    if (!Number.isInteger(sector) || sector >= END_OF_CHAIN || seenFat.has(sector)) continue;
    seenFat.add(sector);
    const data = sectorData(sector);
    for (let off = 0; off + 4 <= data.length; off += 4) fat.push(readU32LE(data, off));
  }
  if (!fat.length) throw new Error('OLE FAT 为空');

  const chain = (start) => {
    const result = [];
    const seen = new Set();
    let current = start;
    while (current !== END_OF_CHAIN && current !== 0xffffffff && current < fat.length && !seen.has(current)) {
      seen.add(current);
      result.push(current);
      current = fat[current];
      if (result.length > 1_000_000) break;
    }
    return result;
  };
  const readChain = (start, size) => {
    const chunks = chain(start).map((sector) => sectorData(sector));
    const all = Buffer.concat(chunks);
    return Number.isFinite(size) && size >= 0 ? all.subarray(0, Math.min(size, all.length)) : all;
  };

  const directory = readChain(firstDirSector, Number.MAX_SAFE_INTEGER);
  const entries = [];
  for (let offset = 0; offset + 128 <= directory.length; offset += 128) {
    const nameLength = readU16LE(directory, offset + 0x40);
    const type = directory[offset + 0x42];
    if (!type) continue;
    const name = directory
      .subarray(offset, offset + Math.max(0, Math.min(64, nameLength - 2)))
      .toString('utf16le')
      .replace(/\u0000+$/, '');
    const size = Number(directory.readBigUInt64LE(offset + 0x78));
    entries.push({ name, type, start: readU32LE(directory, offset + 0x74), size: Number.isFinite(size) ? size : 0 });
  }
  const root = entries.find((entry) => entry.type === 5);
  const miniStream = root ? readChain(root.start, root.size) : Buffer.alloc(0);

  const miniFat = [];
  if (miniFatSectorCount && firstMiniFatSector < END_OF_CHAIN) {
    const data = readChain(firstMiniFatSector, Number.MAX_SAFE_INTEGER);
    for (let offset = 0; offset + 4 <= data.length; offset += 4) miniFat.push(readU32LE(data, offset));
  }
  const readMiniChain = (start, size) => {
    const chunks = [];
    const seen = new Set();
    let current = start;
    while (current !== END_OF_CHAIN && current !== 0xffffffff && current < miniFat.length && !seen.has(current)) {
      seen.add(current);
      const offset = current * miniSectorSize;
      chunks.push(miniStream.subarray(offset, Math.min(miniStream.length, offset + miniSectorSize)));
      current = miniFat[current];
      if (chunks.length > 1_000_000) break;
    }
    const all = Buffer.concat(chunks);
    return Number.isFinite(size) && size >= 0 ? all.subarray(0, Math.min(size, all.length)) : all;
  };

  const streams = new Map();
  for (const entry of entries) {
    if (entry.type !== 2) continue;
    const data = entry.size < miniCutoff ? readMiniChain(entry.start, entry.size) : readChain(entry.start, entry.size);
    if (data.length) streams.set(entry.name.toLowerCase(), data);
  }
  return streams;
}

function docCodePage(languageId) {
  // LANGID: 0x0804 zh-CN, 0x0404/0x0c04/0x1004 zh-TW/HK/SG.
  if (languageId === 0x0804 || languageId === 0x1004) return 'gb18030';
  if (languageId === 0x0404 || languageId === 0x0c04) return 'big5';
  return 'windows-1252';
}

function decodeDocAnsi(bytes, languageId) {
  try {
    return new TextDecoder(docCodePage(languageId), { fatal: false }).decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

function readDocPieceTable(word, table, fcClx, lcbClx, languageId) {
  if (fcClx + lcbClx > table.length || lcbClx < 5) return '';
  const clx = table.subarray(fcClx, fcClx + lcbClx);
  let position = 0;
  while (position < clx.length && clx[position] === 1) {
    if (position + 3 > clx.length) return '';
    const size = readU16LE(clx, position + 1);
    position += 3 + size;
  }
  if (clx[position] !== 2) return '';
  const plcSize = readU32LE(clx, position + 1);
  if (plcSize < 4 || position + 5 + plcSize > clx.length) return '';
  const plc = clx.subarray(position + 5, position + 5 + plcSize);
  const pieces = Math.floor((plcSize - 4) / 12);
  if (pieces <= 0 || pieces > 1_000_000) return '';

  let text = '';
  for (let i = 0; i < pieces; i += 1) {
    const cpStart = readU32LE(plc, i * 4);
    const cpEnd = readU32LE(plc, (i + 1) * 4);
    const count = cpEnd - cpStart;
    if (!Number.isFinite(count) || count <= 0 || count > 20_000_000) continue;
    const pcdOffset = (pieces + 1) * 4 + i * 8;
    let fc = readU32LE(plc, pcdOffset + 2);
    const compressed = (fc & 0x40000000) !== 0;
    fc &= 0x3fffffff;
    if (compressed) fc = Math.floor(fc / 2);
    if (fc < 0 || fc >= word.length) continue;
    if (compressed) {
      text += decodeDocAnsi(word.subarray(fc, fc + count), languageId);
    } else {
      text += word.subarray(fc, fc + count * 2).toString('utf16le');
    }
  }
  return text;
}

function cleanWordText(raw) {
  let output = '';
  let inFieldInstruction = false;
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code === 0x13) {
      inFieldInstruction = true;
      continue;
    }
    if (code === 0x14) {
      inFieldInstruction = false;
      continue;
    }
    if (code === 0x15) {
      inFieldInstruction = false;
      continue;
    }
    if (inFieldInstruction) continue;
    if (code === 0x0d || code === 0x07 || code === 0x0b || code === 0x0c) {
      output += '\n';
      continue;
    }
    if (code === 0x1e) {
      output += '-';
      continue;
    }
    if (code === 0x1f || code === 0x00) continue;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) continue;
    output += code === 0xa0 ? ' ' : ch;
  }
  return output
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeDocFallback(slice, languageId, flags) {
  const ansi = decodeDocAnsi(slice, languageId);
  const utf16 = slice.subarray(0, slice.length - (slice.length % 2)).toString('utf16le');
  const score = (value) => (value.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  if ((flags & 0x1000) !== 0) return score(utf16) >= score(ansi) ? utf16 : ansi;
  return score(utf16) > score(ansi) ? utf16 : ansi;
}

/**
 * Legacy .doc: OLE/CFB container -> WordDocument + table stream -> FIB piece
 * table (compressed ANSI or UTF-16LE pieces). Files saved as RTF/DOCX/HTML with
 * a .doc extension are transparently routed to the matching converter.
 */
export function convertDoc(buffer, { fallbackTitle = '正文' } = {}) {
  const head = buffer.subarray(0, Math.min(buffer.length, 8 * 1024)).toString('latin1');
  if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
    return convertDocx(buffer, { fallbackTitle });
  }
  if (/^\s*\{\\rtf/i.test(head)) return convertRtf(buffer, { fallbackTitle });
  if (/^\s*<(!doctype|html|xml)/i.test(head)) {
    return convertHtml(decodeHtmlBuffer(buffer), { fallbackTitle });
  }

  let streams;
  try {
    streams = readCfbStreams(buffer);
  } catch (error) {
    throw new ConvertError(`DOC 解析失败：${error.message}`);
  }
  const word = streams.get('worddocument');
  if (!word || word.length < 0x20) throw new ConvertError('DOC 缺少 WordDocument 流');
  if (readU16LE(word, 0) !== 0xa5ec) throw new ConvertError('DOC FIB 标识不匹配，不是 Word 文档');

  const flags = readU16LE(word, 0x0a);
  if ((flags & 0x0100) !== 0) throw new ConvertError('DOC 文档已加密，无法导入');
  const languageId = readU16LE(word, 0x06);
  const table = (flags & 0x0200) !== 0 ? streams.get('1table') : streams.get('0table');
  const tableStream = table || streams.get('0table') || streams.get('1table');

  let text = '';
  if (tableStream) {
    try {
      const csw = readU16LE(word, 0x20);
      let offset = 0x22 + csw * 2;
      const cslw = readU16LE(word, offset);
      offset += 2 + cslw * 4;
      offset += 2; // cbRgFcLcb
      const fcClx = readU32LE(word, offset + 33 * 8);
      const lcbClx = readU32LE(word, offset + 33 * 8 + 4);
      if (fcClx > 0 && lcbClx > 0) {
        text = readDocPieceTable(word, tableStream, fcClx, lcbClx, languageId);
      }
    } catch {
      text = '';
    }
  }
  if (!text) {
    const fcMin = readU32LE(word, 0x18);
    const fcMac = readU32LE(word, 0x1c);
    if (fcMin < fcMac && fcMac <= word.length) {
      text = decodeDocFallback(word.subarray(fcMin, fcMac), languageId, flags);
    }
  }
  text = cleanWordText(text);
  if (!text) throw new ConvertError('DOC 中没有可提取的正文（可能是图片型或损坏文档）');
  const chapters = splitPlainText(text, fallbackTitle);
  if (!chapters.length) throw new ConvertError('DOC 中没有可读取的章节');
  return { title: cleanBookTitle(fallbackTitle), chapters, images: [], author: '' };
}

/* ------------------------------------------------------------------ */
/* MOBI / AZW / AZW3 / PRC (PalmDB + PalmDOC)                          */
/* ------------------------------------------------------------------ */

function parsePalmDb(buffer) {
  if (buffer.length < 78) throw new ConvertError('不是有效的 PalmDB/MOBI 容器（文件过短）');
  const name = buffer
    .subarray(0, 32)
    .toString('latin1')
    .replace(/\u0000.*$/, '');
  const type = buffer.subarray(60, 64).toString('latin1');
  const creator = buffer.subarray(64, 68).toString('latin1');
  const recordCount = readBigU16(buffer, 76);
  if (!recordCount || 78 + recordCount * 8 > buffer.length) {
    throw new ConvertError('不是有效的 PalmDB/MOBI 容器（记录表损坏）');
  }
  const starts = [];
  for (let i = 0; i < recordCount; i += 1) starts.push(readBigU32(buffer, 78 + i * 8));
  const records = [];
  for (let i = 0; i < recordCount; i += 1) {
    const start = starts[i];
    const end = i + 1 < recordCount ? starts[i + 1] : buffer.length;
    if (start > buffer.length || end < start) records.push(Buffer.alloc(0));
    else records.push(buffer.subarray(start, Math.min(end, buffer.length)));
  }
  return { name, type, creator, records };
}

/** PalmDOC LZ77 decompression (compression type 2). */
function palmDocDecompress(input) {
  const output = [];
  let index = 0;
  while (index < input.length) {
    const byte = input[index];
    index += 1;
    if (byte === 0x00) {
      output.push(0);
      continue;
    }
    if (byte <= 0x08) {
      const count = byte;
      for (let i = 0; i < count && index < input.length; i += 1) output.push(input[index++]);
      continue;
    }
    if (byte <= 0x7f) {
      output.push(byte);
      continue;
    }
    if (index >= input.length) break;
    const next = input[index];
    index += 1;
    const pair = (byte << 8) | next;
    const distance = (pair >> 3) & 0x7ff;
    const length = (pair & 0x07) + 3;
    if (byte >= 0xc0) output.push(0x20);
    if (!distance || distance > output.length) continue;
    let from = output.length - distance;
    for (let i = 0; i < length; i += 1) {
      output.push(output[from]);
      from += 1;
    }
  }
  return Buffer.from(output);
}

function mobiEncodingLabel(encoding) {
  switch (encoding) {
    case 65001:
      return 'utf-8';
    case 936:
      return 'gb18030';
    case 950:
      return 'big5';
    case 932:
      return 'shift_jis';
    case 949:
      return 'euc-kr';
    case 1251:
      return 'windows-1251';
    case 1250:
      return 'windows-1250';
    default:
      return 'windows-1252';
  }
}

function decodeMobiText(buffer, encoding) {
  try {
    return new TextDecoder(mobiEncodingLabel(encoding), { fatal: false })
      .decode(buffer)
      .replace(/^\uFEFF/, '')
      .replace(/\u0000+$/g, '')
      .replace(/\u0000/g, ' ');
  } catch {
    return buffer.toString('utf8');
  }
}

function parseMobiExth(record0) {
  if (record0.length < 20 || record0.subarray(16, 20).toString('latin1') !== 'MOBI') return {};
  const headerLength = readBigU32(record0, 20);
  const start = 16 + headerLength;
  if (headerLength < 8 || start + 12 > record0.length) return {};
  if (record0.subarray(start, start + 4).toString('latin1') !== 'EXTH') return {};
  const count = readBigU32(record0, start + 8);
  const result = {};
  let offset = start + 12;
  for (let i = 0; i < count && offset + 8 <= record0.length; i += 1) {
    const type = readBigU32(record0, offset);
    const length = readBigU32(record0, offset + 4);
    if (length < 8 || offset + length > record0.length) break;
    const payload = record0.subarray(offset + 8, offset + length);
    if (type === 100 && !result.author) result.author = payload.toString('utf8').replace(/\u0000+$/, '');
    if (type === 503 && !result.title) result.title = payload.toString('utf8').replace(/\u0000+$/, '');
    offset += length;
  }
  return result;
}

function htmlToPlainText(html) {
  return decodeEntities(
    String(html)
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/**
 * MOBI/AZW/AZW3/PRC container:
 *  - PalmDOC (compression 1) and PalmDOC-LZ77 (compression 2) are decoded for
 *    real, then HTML is converted through the normal HTML importer.
 *  - HUFF/CDIC (17480) needs a CDIC dictionary implementation; instead of
 *    pretending success this returns a clear 422. DRM/encrypted files do the
 *    same. AZW3 (KF8) is recognised by the container/version and follows the
 *    same path; when its text records cannot be decoded, the error says so.
 */
export function convertMobi(buffer, { fallbackTitle = '正文' } = {}) {
  const palm = parsePalmDb(buffer);
  if (!palm.records.length) throw new ConvertError('MOBI 容器没有记录');
  if (!['BOOK', 'TEXt'].includes(palm.type) && !['MOBI', 'REAd'].includes(palm.creator)) {
    throw new ConvertError(`不是有效的 MOBI/AZW 容器（type=${palm.type || '?'}, creator=${palm.creator || '?'}）`);
  }

  const record0 = palm.records[0];
  if (record0.length < 16) throw new ConvertError('MOBI 头不完整');
  const compression = readBigU16(record0, 0);
  const textLength = readBigU32(record0, 4);
  const declaredRecords = readBigU16(record0, 8);
  const encryption = readBigU16(record0, 12);
  if (encryption !== 0) {
    throw new ConvertError('该 MOBI/AZW 文件带 DRM 加密，无法导入（服务端未生成任何书籍）');
  }
  if (compression === 17480) {
    throw new ConvertError(
      'MOBI/AZW3 使用 HUFF/CDIC 压缩，当前不依赖第三方库无法解压；请先转换为 EPUB/TXT 或未压缩 MOBI 再导入（服务端未生成任何书籍）'
    );
  }
  if (compression !== 1 && compression !== 2) {
    throw new ConvertError(`不支持的 MOBI 压缩类型 ${compression}（已知 1=未压缩、2=PalmDOC、17480=HUFF/CDIC）`);
  }

  const hasMobiHeader = record0.subarray(16, 20).toString('latin1') === 'MOBI';
  const encoding = hasMobiHeader ? readBigU32(record0, 28) : 1252;
  const version = hasMobiHeader ? readBigU32(record0, 36) : 0;
  const recordCount = Math.min(
    declaredRecords > 0 ? declaredRecords : palm.records.length - 1,
    palm.records.length - 1
  );
  const chunks = [];
  for (let i = 1; i <= recordCount; i += 1) {
    const record = palm.records[i] || Buffer.alloc(0);
    chunks.push(compression === 1 ? record : palmDocDecompress(record));
  }
  let rawText = Buffer.concat(chunks);
  if (textLength > 0 && textLength < rawText.length) rawText = rawText.subarray(0, textLength);
  const text = decodeMobiText(rawText, encoding);
  if (!text.trim()) {
    throw new ConvertError(
      version >= 8
        ? 'AZW3(KF8) 容器已识别，但未找到可解码的 PalmDOC 文本记录；请转换为 EPUB 后导入（服务端未生成任何书籍）'
        : 'MOBI 中没有可提取的正文（可能是封面/图片型文件）'
    );
  }

  const exth = parseMobiExth(record0);
  let title = cleanBookTitle(exth.title || '', '');
  const author = cleanAuthor(exth.author || '');
  if (!title && hasMobiHeader) {
    const fullNameOffset = readBigU32(record0, 16 + 0x44);
    const fullNameLength = readBigU32(record0, 16 + 0x48);
    if (fullNameLength > 0 && fullNameOffset + fullNameLength <= record0.length) {
      title = cleanBookTitle(
        decodeMobiText(record0.subarray(fullNameOffset, fullNameOffset + fullNameLength), encoding),
        ''
      );
    }
  }
  const resolvedTitle = cleanBookTitle(title || fallbackTitle);

  const looksHtml = /<[a-z!/][^>]*>/i.test(text);
  if (looksHtml) {
    const converted = convertHtml(text, { fallbackTitle: resolvedTitle });
    if (converted.chapters.length) {
      return { ...converted, title: resolvedTitle, author, images: [], tool: `mobi-v${version || 0}` };
    }
  }
  const plain = looksHtml ? htmlToPlainText(text) : text;
  const chapters = splitPlainText(plain, resolvedTitle);
  if (!chapters.length) throw new ConvertError('MOBI 中没有可读取的章节');
  return { title: resolvedTitle, chapters, images: [], author, tool: `mobi-v${version || 0}` };
}

/* ------------------------------------------------------------------ */
/* Dispatch                                                            */
/* ------------------------------------------------------------------ */

const SUPPORTED = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'html',
  'htm',
  'xhtml',
  'zip',
  'pdf',
  'docx',
  'fb2',
  'rtf',
  'doc',
  'mobi',
  'azw',
  'azw3',
  'prc',
]);

const SUPPORTED_LABEL = 'txt/md/markdown/html/htm/xhtml/zip/pdf/docx/fb2/rtf/doc/mobi/azw/azw3/prc';

/** filenameBase() only strips the legacy extension list; extend it locally. */
function fallbackTitleFromName(name) {
  const base = filenameBase(name)
    .replace(/\.(?:text|fb2|rtf|doc|mobi|azw3?|prc|xhtml)$/i, '')
    .trim();
  return base || '未命名书籍';
}

export function convertBuffer({ name, buffer }) {
  const extension = extensionOf(name);
  if (!SUPPORTED.has(extension)) {
    throw new ConvertError(`不支持的格式 ${extension ? `“.${extension}”` : ''}；支持 ${SUPPORTED_LABEL}`);
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new ConvertError('上传内容为空');
  const fallbackTitle = fallbackTitleFromName(name);

  let result;
  if (extension === 'txt' || extension === 'text') {
    const chapters = splitPlainText(decodeTextBuffer(buffer), fallbackTitle);
    result = { title: fallbackTitle, chapters, images: [], author: '' };
  } else if (extension === 'md' || extension === 'markdown') {
    const collector = new ImageCollector();
    result = convertMarkdown(decodeTextBuffer(buffer), {
      fallbackTitle,
      resolveImage: (alt, src) => collector.addDataUri(src, alt),
    });
    result.images = collector.images;
  } else if (extension === 'html' || extension === 'htm' || extension === 'xhtml') {
    const collector = new ImageCollector();
    result = convertHtml(decodeHtmlBuffer(buffer), {
      fallbackTitle,
      resolveImage: (alt, src) => collector.addDataUri(src, alt),
    });
    result.images = collector.images;
  } else if (extension === 'zip') {
    result = convertZip(buffer, { fallbackTitle });
  } else if (extension === 'pdf') {
    result = convertPdf(buffer, { fallbackTitle });
  } else if (extension === 'docx') {
    result = convertDocx(buffer, { fallbackTitle });
  } else if (extension === 'fb2') {
    result = convertFb2(buffer, { fallbackTitle });
  } else if (extension === 'rtf') {
    result = convertRtf(buffer, { fallbackTitle });
  } else if (extension === 'doc') {
    result = convertDoc(buffer, { fallbackTitle });
  } else if (extension === 'mobi' || extension === 'azw' || extension === 'azw3' || extension === 'prc') {
    result = convertMobi(buffer, { fallbackTitle });
  }

  if (!result?.chapters?.length) throw new ConvertError('没有可阅读的正文');
  if (result.chapters.length > 1000) throw new ConvertError('章节超过 1000 个，请拆分原书后导入');
  for (const chapter of result.chapters) {
    if (typeof chapter.title !== 'string' || typeof chapter.html !== 'string') {
      throw new ConvertError('转换结果不完整');
    }
    chapter.title = cleanBookTitle(chapter.title, '正文');
  }
  return {
    title: cleanBookTitle(result.title || fallbackTitle),
    author: cleanAuthor(result.author || ''),
    chapters: result.chapters,
    images: result.images || [],
    tool: result.tool,
  };
}

export async function convertBufferAsync({ name, buffer }) {
  const extension = extensionOf(name);
  if (extension !== 'pdf') {
    return convertBuffer({ name, buffer });
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new ConvertError('上传内容为空');
  const fallbackTitle = fallbackTitleFromName(name);
  const result = await convertPdfAsync(buffer, { fallbackTitle });
  if (!result?.chapters?.length) throw new ConvertError('没有可阅读的正文');
  if (result.chapters.length > 1000) throw new ConvertError('章节超过 1000 个，请拆分原书后导入');
  for (const chapter of result.chapters) {
    if (typeof chapter.title !== 'string' || typeof chapter.html !== 'string') {
      throw new ConvertError('转换结果不完整');
    }
    chapter.title = cleanBookTitle(chapter.title, '正文');
  }
  return {
    title: cleanBookTitle(result.title || fallbackTitle),
    author: cleanAuthor(result.author || ''),
    chapters: result.chapters,
    images: result.images || [],
    tool: result.tool,
  };
}
