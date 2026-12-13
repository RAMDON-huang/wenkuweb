// EPUB 3 builder. Produces a standards-shaped container so the existing
// epub.js reader can open converted books without any special casing.
import crypto from 'node:crypto';
import { escapeXml } from './text.js';
import { writeZip } from './zip.js';

const STYLE = `html, body { margin: 0; padding: 0; }
body {
  font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", serif;
  line-height: 1.78;
  padding: 1.35em 1.5em 2em;
  word-wrap: break-word;
}
h1.chapter-title {
  font-size: 1.35em;
  line-height: 1.4;
  margin: 0 0 1.1em;
  padding-bottom: .45em;
  border-bottom: 1px solid rgba(120, 110, 90, .28);
  font-weight: 700;
}
h3 { font-size: 1.08em; margin: 1.3em 0 .6em; }
p { margin: 0 0 .82em; text-indent: 2em; }
blockquote { margin: .9em 1.6em; color: #555; }
pre { white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: .88em; }
figure { margin: 1.1em 0; text-align: center; }
figure img, p img { max-width: 100%; height: auto; text-indent: 0; }
figcaption { font-size: .82em; color: #777; margin-top: .4em; }
hr { border: 0; border-top: 1px solid rgba(120, 110, 90, .25); margin: 1.4em 0; }
`;

function chapterDocument(title, body, language) {
  // Chapter files live in OEBPS/text/, images in OEBPS/images/.
  const normalized = String(body || '').replace(/(src|href)="images\//g, '$1="../images/');
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(
    language
  )}">
<head>
<meta charset="utf-8"/>
<title>${escapeXml(title)}</title>
<link rel="stylesheet" type="text/css" href="../style.css"/>
</head>
<body>
<h1 class="chapter-title">${escapeXml(title)}</h1>
${normalized}
</body>
</html>`;
}

function navDocument(bookTitle, chapters, language) {
  const items = chapters
    .map((chapter, index) => {
      const label = escapeXml(chapter.title);
      return `      <li><a href="text/ch-${String(index + 1).padStart(3, '0')}.xhtml">${label}</a></li>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(
    language
  )}">
<head><meta charset="utf-8"/><title>目录</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>${escapeXml(bookTitle)}</h1>
    <ol>
${items}
    </ol>
  </nav>
</body>
</html>`;
}

function ncxDocument(bookTitle, chapters, identifier) {
  const points = chapters
    .map((chapter, index) => {
      const order = index + 1;
      const src = `text/ch-${String(order).padStart(3, '0')}.xhtml`;
      return `    <navPoint id="navPoint-${order}" playOrder="${order}">
      <navLabel><text>${escapeXml(chapter.title)}</text></navLabel>
      <content src="${src}"/>
    </navPoint>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="zh-CN">
  <head>
    <meta name="dtb:uid" content="${escapeXml(identifier)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(bookTitle)}</text></docTitle>
  <navMap>
${points}
  </navMap>
</ncx>`;
}

function safeImageName(image, index) {
  const ext = String(image.name || '')
    .split('.')
    .pop()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const allowed = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
  const normalized = ext === 'jpeg' ? 'jpg' : allowed.includes(ext) ? ext : 'bin';
  return `images/img-${String(index + 1).padStart(3, '0')}.${normalized}`;
}

/**
 * @param {{title:string, author?:string, language?:string,
 *          chapters:{title:string, html:string}[],
 *          images?:{name:string, data:Buffer, mime?:string, alt?:string}[]}} input
 * @returns {Buffer} EPUB bytes
 */
export function buildEpub({ title, author, language = 'zh-CN', chapters, images = [] }) {
  if (!Array.isArray(chapters) || !chapters.length) throw new Error('没有可写入 EPUB 的章节');
  const identifier = `urn:uuid:${crypto.randomUUID()}`;
  const created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const bookTitle = title || '未命名书籍';

  const imageItems = [];
  const imageManifest = [];
  images.forEach((image, index) => {
    if (!image?.data?.length) return;
    const href = safeImageName(image, index);
    imageItems.push({ href, data: image.data });
    imageManifest.push(
      `    <item id="img-${index + 1}" href="${href}" media-type="${escapeXml(image.mime || 'application/octet-stream')}"/>`
    );
  });

  const chapterItems = [];
  const chapterManifest = [];
  const spine = [];
  chapters.forEach((chapter, index) => {
    const order = index + 1;
    const href = `text/ch-${String(order).padStart(3, '0')}.xhtml`;
    const body = chapter.html || '<p></p>';
    chapterItems.push({ href, data: chapterDocument(chapter.title || `第 ${order} 章`, body, language) });
    chapterManifest.push(`    <item id="ch-${order}" href="${href}" media-type="application/xhtml+xml"/>`);
    spine.push(`    <itemref idref="ch-${order}"/>`);
  });

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${escapeXml(
    language
  )}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(identifier)}</dc:identifier>
    <dc:title>${escapeXml(bookTitle)}</dc:title>
    <dc:language>${escapeXml(language)}</dc:language>
    <dc:creator>${escapeXml(author || '佚名')}</dc:creator>
    <meta property="dcterms:modified">${created}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="style" href="style.css" media-type="text/css"/>
${chapterManifest.join('\n')}
${imageManifest.join('\n')}
  </manifest>
  <spine toc="ncx">
${spine.join('\n')}
  </spine>
</package>`;

  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const files = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from(container, 'utf8') },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf, 'utf8') },
    { name: 'OEBPS/nav.xhtml', data: Buffer.from(navDocument(bookTitle, chapters, language), 'utf8') },
    { name: 'OEBPS/toc.ncx', data: Buffer.from(ncxDocument(bookTitle, chapters, identifier), 'utf8') },
    { name: 'OEBPS/style.css', data: Buffer.from(STYLE, 'utf8') },
  ];
  for (const item of chapterItems) files.push({ name: `OEBPS/${item.href}`, data: Buffer.from(item.data, 'utf8') });
  for (const item of imageItems) files.push({ name: `OEBPS/${item.href}`, data: item.data });
  return writeZip(files);
}
