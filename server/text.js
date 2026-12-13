// Text helpers shared by every importer: encoding detection, XML escaping,
// the author app's default TXT directory rules, and safe XHTML rendering.

export const CHAPTER_RULE =
  /^(第[零〇一二三四五六七八九十百千万萬两兩0-9０-９]+[章节節回幕话話]|chapter\s+\d+|序章|序言|楔子|尾声|尾聲|后记|後記|番外)/i;
export const VOLUME_RULE = /^(第[零〇一二三四五六七八九十百千万萬两兩0-9０-９]+[卷部]|volume\s+\d+)/i;
const DECORATED_HEADING = /^(={2,})\s*(.*?)\s*\1$/;

export function defaultHeadingCandidate(line) {
  const match = DECORATED_HEADING.exec(line);
  const candidate = match?.[2]?.trim();
  if (!candidate || candidate.startsWith('=') || candidate.endsWith('=')) return line;
  return candidate;
}

export function classifyHeading(line) {
  if (!line || line.length > 90) return 0;
  const candidate = defaultHeadingCandidate(line);
  if (VOLUME_RULE.test(candidate)) return 1;
  if (CHAPTER_RULE.test(candidate)) return 2;
  return 0;
}

export function normalizeNewlines(text) {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '');
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  ldquo: '\u201c',
  rdquo: '\u201d',
  lsquo: '\u2018',
  rsquo: '\u2019',
  middot: '\u00b7',
};

export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function countReplacements(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) count++;
  return count;
}

function tryDecode(buf, encoding) {
  try {
    return new TextDecoder(encoding, { fatal: false }).decode(buf);
  } catch {
    return null;
  }
}

/** Auto-detect the common novel encodings without extra dependencies. */
export function decodeTextBuffer(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('decodeTextBuffer expects a Buffer');
  if (buf.length === 0) return '';
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder('utf-8').decode(buf.subarray(3));
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));

  const utf8 = tryDecode(buf, 'utf-8') ?? '';
  if (countReplacements(utf8) === 0) return utf8;

  // Legacy Chinese encodings. Pick the decoding with the fewest replacement
  // characters; GB18030 supersedes GBK/GB2312 and is a strict superset.
  const candidates = [utf8, tryDecode(buf, 'gb18030'), tryDecode(buf, 'big5')].filter(Boolean);
  let best = utf8;
  let bestScore = countReplacements(utf8);
  for (const candidate of candidates.slice(1)) {
    const score = countReplacements(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** Detect a declared charset in an HTML head (meta charset / content-type). */
export function detectHtmlCharset(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 8192)).toString('latin1');
  const direct = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(head);
  const http = /content-type[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(head);
  const raw = (direct?.[1] || http?.[1] || '').toLowerCase();
  if (!raw) return null;
  if (/^(gb2312|gbk|gb18030|x-gbk)$/.test(raw)) return 'gb18030';
  if (/^(big5|big5-hkscs)$/.test(raw)) return 'big5';
  if (/^(utf-?8)$/.test(raw)) return 'utf-8';
  if (/^(utf-?16le)$/.test(raw)) return 'utf-16le';
  if (/^(utf-?16be)$/.test(raw)) return 'utf-16be';
  return null;
}

export function decodeHtmlBuffer(buf) {
  const charset = detectHtmlCharset(buf);
  if (charset) {
    const text = tryDecode(buf, charset);
    if (text !== null) return text;
  }
  return decodeTextBuffer(buf);
}

export function filenameBase(name) {
  const clean = String(name ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/\.(txt|md|markdown|html?|xhtml|zip|pdf|docx)$/i, '')
    .trim();
  return clean || '未命名书籍';
}

export function cleanBookTitle(title, fallback = '未命名书籍', max = 120) {
  const value = String(title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return fallback;
  return Array.from(value).slice(0, max).join('');
}

export function cleanAuthor(author, max = 80) {
  const value = String(author ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return '';
  return Array.from(value).slice(0, max).join('');
}

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

/** Natural (digit-aware) path order: 第2章 before 第10章. */
export function naturalCompare(a, b) {
  const result = collator.compare(a, b);
  if (result !== 0) return result;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function paragraphsToHtml(paragraphs) {
  return paragraphs
    .map((paragraph) => String(paragraph ?? '').trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${escapeXml(paragraph)}</p>`)
    .join('\n');
}

function pushChapter(chapters, title, paragraphs, fallbackTitle, volume) {
  const body = paragraphs.filter((paragraph) => String(paragraph ?? '').trim());
  if (!body.length) return;
  const textLength = body.reduce((sum, paragraph) => sum + paragraph.length, 0);
  const displayTitle = cleanBookTitle(title, fallbackTitle);
  let part = 0;
  let buffer = [];
  let length = 0;
  const flush = () => {
    if (!buffer.length) return;
    chapters.push({
      title: part === 0 ? displayTitle : `${displayTitle} · 片段 ${part + 1}`,
      html: paragraphsToHtml(buffer),
      volume,
    });
    part++;
    buffer = [];
    length = 0;
  };
  const cap = 140000;
  for (const paragraph of body) {
    if (length && length + paragraph.length > cap) flush();
    buffer.push(paragraph);
    length += paragraph.length + 2;
  }
  flush();
  void textLength;
}

/**
 * Split plain text into chapters using the author app's default directory
 * rules (volume + chapter + === decorated headings). Long chapters are split
 * into bounded fragments so one 10MB TXT cannot become a single huge XHTML.
 */
export function splitPlainText(text, fallbackTitle = '正文', { maxChapters = 1000 } = {}) {
  const lines = normalizeNewlines(text).split('\n');
  const chapters = [];
  let paragraphs = [];
  let title = fallbackTitle;
  let volume = '';
  let hasHeading = false;

  const flush = () => {
    pushChapter(chapters, title, paragraphs, fallbackTitle, volume);
    paragraphs = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = classifyHeading(line);
    if (heading === 1) {
      flush();
      volume = defaultHeadingCandidate(line);
      title = volume;
      hasHeading = true;
    } else if (heading === 2) {
      flush();
      title = defaultHeadingCandidate(line);
      hasHeading = true;
    } else {
      paragraphs.push(line);
    }
    if (chapters.length >= maxChapters) throw new Error(`章节超过 ${maxChapters} 个，请拆分原书后导入`);
  }
  flush();
  if (!chapters.length) {
    const plain = normalizeNewlines(text).trim();
    if (!plain) return [];
    // No line breaks at all (or nothing worth splitting): make one chapter and
    // let pushChapter handle the fragment cap.
    pushChapter(chapters, fallbackTitle, [plain], fallbackTitle, '');
  }
  if (!hasHeading && chapters.length > 1) {
    // Long text split solely by the fragment cap keeps a predictable title.
    for (let i = 0; i < chapters.length; i++) {
      if (i > 0) chapters[i].title = `${fallbackTitle} · 片段 ${i + 1}`;
    }
  }
  return chapters.slice(0, maxChapters);
}
