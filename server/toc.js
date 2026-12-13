/**
 * EPUB 目录（TOC）纯解析工具：支持 EPUB3 nav.xhtml、EPUB2 toc.ncx 与 spine 兜底。
 */

/** @param {string} filePath */
export function dirOf(filePath) {
  const index = String(filePath || '').lastIndexOf('/');
  return index < 0 ? '' : filePath.slice(0, index + 1);
}

/**
 * @param {string} attrs
 * @param {string} name
 */
export function readAttr(attrs, name) {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(String(attrs || ''));
  if (!match) return '';
  return match[2] ?? match[3] ?? '';
}

export const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** @param {string} text */
export function decodeEntities(text) {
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

/** @param {string} fragment */
export function plainText(fragment) {
  return decodeEntities(String(fragment || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 把 EPUB 内部相对 href 归一成 zip 根路径（与前端 parseBookChapters 一致）。
 * @param {string} baseDir
 * @param {string} href
 */
export function resolveZipPath(baseDir, href) {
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

/** @param {Array<{ name: string, data: Buffer }>} entries */
export function parseContainerPath(entries) {
  const container = entries.find((entry) => entry.name.toLowerCase() === 'meta-inf/container.xml');
  if (!container) return '';
  const rootfile = /<rootfile\b([^>]*?)\/?>/i.exec(container.data.toString('utf8'));
  return rootfile ? readAttr(rootfile[1], 'full-path') : '';
}

/** @param {string} xml */
export function parseOpf(xml) {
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

/**
 * EPUB3 nav.xhtml：按 <ol>/<ul> 嵌套深度给 level。
 * @param {string} navXml
 * @param {string} navDir
 */
export function parseNavChapters(navXml, navDir) {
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

/**
 * EPUB2 toc.ncx：按 navPoint 嵌套深度给 level。
 * @param {string} ncxXml
 * @param {string} ncxDir
 */
export function parseNcxChapters(ncxXml, ncxDir) {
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

/**
 * 最后兜底：spine 顺序 + 每章 <title>/<h1..h3> 标题。
 * @param {ReturnType<typeof parseOpf>} opf
 * @param {string} opfDir
 * @param {Map<string, { name: string, data: Buffer }>} byName
 */
export function spineChapters(opf, opfDir, byName) {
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

/**
 * 解析顺序：EPUB3 nav -> EPUB2 NCX -> spine 兜底。损坏结构抛错由路由转 JSON。
 * @param {Array<{ name: string, data: Buffer }>} entries
 */
export function extractToc(entries) {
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
