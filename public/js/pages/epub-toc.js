// Detail-page EPUB table-of-contents parser (structure API + JSZip fallback).
const tocCache = new Map();
const legacyTocCache = new Map();

/* ---------------- 详情页真实 EPUB 目录解析（JSZip） ---------------- */

function loadVendorScript(src) {
  return new Promise((resolve, reject) => {
    if ([...document.scripts].some((s) => s.src.endsWith(src))) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`加载 ${src} 失败`));
    document.head.appendChild(s);
  });
}

function resolveZipRel(baseDir, href) {
  const clean = decodeURIComponent(String(href || '').split('#')[0]);
  const parts = (baseDir ? baseDir + clean : clean).split('/');
  const stack = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  return stack.join('/');
}

/**
 * 服务端目录接口：GET /api/books/:id/toc（S 组同步实现）
 * 契约：{ chapters: [{ title, href, level }] }
 */
async function fetchServerToc(bookId) {
  // 优先读取与阅读器同源的 /structure（严格按 spine 索引 1:1 对齐，彻底杜绝详情页点目录串章）
  try {
    const structRes = await fetch(`/api/books/${encodeURIComponent(bookId)}/structure`, {
      credentials: 'same-origin',
    });
    if (structRes.ok) {
      const structData = await structRes.json();
      if (Array.isArray(structData?.chapters) && structData.chapters.length > 0) {
        return structData.chapters.map((ch, idx) => ({
          index: Number.isInteger(ch?.i) ? ch.i : idx,
          label: String(ch?.label ?? ch?.title ?? `第 ${idx + 1} 章`),
          href: String(ch?.href || ''),
          level: 1,
        }));
      }
    }
  } catch {}
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/toc`, {
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.chapters) ? data.chapters : Array.isArray(data) ? data : [];
  return list.map((ch, idx) => ({
    index: idx,
    label: String(ch?.title ?? ch?.label ?? `第 ${idx + 1} 节`),
    href: String(ch?.href || ''),
    level: Number(ch?.level) || 0,
  }));
}

/**
 * 详情页目录：只请求 /api/books/:id/toc，禁止进详情就下载整本 EPUB。
 * 失败时抛错，由详情页给出「手动解析目录」入口（用户显式点击才走旧 ZIP 解析）。
 */
export async function parseBookChapters(bookId) {
  if (tocCache.has(bookId)) return tocCache.get(bookId);
  const chapters = await fetchServerToc(bookId);
  tocCache.set(bookId, chapters);
  return chapters;
}

/** 旧版解析：下载并解包整本 EPUB 读 NCX/nav。仅在 /toc 不可用且用户显式点击时调用。 */
export async function parseBookChaptersFromFile(bookId) {
  if (tocCache.has(bookId)) return tocCache.get(bookId);
  await loadVendorScript('/vendor/jszip.min.js');
  const buf = await fetch(`/api/books/${encodeURIComponent(bookId)}/file`).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.arrayBuffer();
  });
  const zip = await window.JSZip.loadAsync(buf);
  const parser = new DOMParser();

  const containerXml = await zip.file('META-INF/container.xml')?.async('string');
  if (!containerXml) return [];
  const cDoc = parser.parseFromString(containerXml, 'application/xml');
  const opfPath = cDoc.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) return [];
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opfXml = await zip.file(opfPath)?.async('string');
  if (!opfXml) return [];
  const opfDoc = parser.parseFromString(opfXml, 'application/xml');

  const manifestMap = new Map();
  let ncxPath = '';
  let navPath = '';
  opfDoc.querySelectorAll('manifest > item').forEach((item) => {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const props = item.getAttribute('properties') || '';
    const media = item.getAttribute('media-type') || '';
    if (!id || !href) return;
    const full = resolveZipRel(opfDir, href);
    manifestMap.set(id, full);
    if (props.split(/\s+/).includes('nav')) navPath = full;
    if (media === 'application/x-dtbncx+xml' || full.endsWith('.ncx')) ncxPath = full;
  });

  const labelByHref = new Map();
  if (navPath) {
    const navStr = await zip.file(navPath)?.async('string');
    if (navStr) {
      const nDoc = parser.parseFromString(navStr, 'text/html');
      const navDir = navPath.includes('/') ? navPath.slice(0, navPath.lastIndexOf('/') + 1) : '';
      nDoc.querySelectorAll('nav a[href]').forEach((a) => {
        const path = resolveZipRel(navDir, a.getAttribute('href'));
        const txt = a.textContent.trim();
        if (path && txt && !labelByHref.has(path)) labelByHref.set(path, txt);
      });
    }
  }
  if (!labelByHref.size && ncxPath) {
    const ncxStr = await zip.file(ncxPath)?.async('string');
    if (ncxStr) {
      const xDoc = parser.parseFromString(ncxStr, 'application/xml');
      const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/') + 1) : '';
      xDoc.querySelectorAll('navPoint').forEach((np) => {
        const src = np.querySelector('content')?.getAttribute('src');
        const txt = np.querySelector('navLabel > text')?.textContent?.trim();
        if (src && txt) {
          const path = resolveZipRel(ncxDir, src);
          if (!labelByHref.has(path)) labelByHref.set(path, txt);
        }
      });
    }
  }

  const spineIds = [...opfDoc.querySelectorAll('spine > itemref')]
    .map((el) => el.getAttribute('idref'))
    .filter(Boolean);
  const chapters = spineIds.map((idref, idx) => {
    const fullPath = manifestMap.get(idref) || '';
    const label = labelByHref.get(fullPath) || `第 ${idx + 1} 节`;
    return { index: idx, label, href: fullPath, level: 0 };
  });

  legacyTocCache.set(bookId, chapters);
  tocCache.set(bookId, chapters);
  return chapters;
}
