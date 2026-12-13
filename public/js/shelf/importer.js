// Browser EPUB/TXT/server file importer and import queue UI.
import { openSubroute } from '../pages.js';
import { openTxtChapterSheet, TXT_DEFAULT_CHAPTER_RULE, TXT_DEFAULT_VOLUME_RULE } from '../sheets.js';
import { haptics } from '../haptics.js';
import { esc } from './shared.js';

export function createImporterModule({ state, toast, isAdminMode, requireAdminForWrite, load, openBook }) {
  /* ---------------- 导入 ---------------- */

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('脚本加载失败：' + src));
      document.head.appendChild(s);
    });
  }

  async function ensureEpub() {
    if (!window.JSZip) await loadScript('/vendor/jszip.min.js');
    if (!window.ePub) await loadScript('/vendor/epub.min.js');
  }

  /* ---------------- epub.js 实例释放（B1 内存泄漏收尾） ----------------
   * 根因：Book.open() 里 `resources.replacements().then(() => replaceCss())` 是
   * “打开后仍挂起”的异步链，book.ready 只等 loading.* 的 resolve，不等这条链；
   * 此时 destroy() 会把 book.resources / resources.replacementUrls 置空，
   * 挂起回调再去读 replaceCss / replacementUrls 就报 TypeError。
   * 处理：先 await book.opened 让替换链自然跑完；再给实例装一个“销毁后惰性
   * resources 门面”，让任何漏网回调落到 no-op 而不是炸控制台；最后 destroy()
   * 并回收 epub.js 自己没销掉的 Blob URL（其 archive.destroy 误把 key 当 URL 撤销）。
   */
  const epubReleaseLog = [];

  function collectBlobUrls(book, out) {
    const push = (v) => {
      if (typeof v === 'string' && v.startsWith('blob:')) out.add(v);
    };
    try {
      Object.values(book?.archive?.urlCache || {}).forEach(push);
    } catch {}
    try {
      (book?.resources?.replacementUrls || []).forEach(push);
    } catch {}
    try {
      (book?.resources?.urlCache ? Object.values(book.resources.urlCache) : []).forEach(push);
    } catch {}
  }

  function releaseEpubBook(book, info = {}) {
    if (!book || book.__wkReleased) return null;
    book.__wkReleased = true;
    const started = performance.now();
    const blobUrls = new Set();
    collectBlobUrls(book, blobUrls);

    let released = false;
    let lateCallbacks = 0;
    let resources = null;
    try {
      resources = book.resources;
    } catch {}
    // 销毁后仍被 epub.js 内部回调拿到的 resources：换成惰性门面（只计数，不抛错）。
    const inertResources = {
      settings: {},
      replaceCss() {
        lateCallbacks += 1;
        return Promise.resolve([]);
      },
      replacements() {
        lateCallbacks += 1;
        return Promise.resolve([]);
      },
      destroy() {},
      substitute(text) {
        return text;
      },
      createUrl() {
        return Promise.resolve('');
      },
      relativeTo() {
        return [];
      },
      get() {
        return Promise.resolve('');
      },
    };
    try {
      Object.defineProperty(book, 'resources', {
        configurable: true,
        enumerable: true,
        get() {
          return released ? inertResources : resources;
        },
        set(v) {
          if (v) resources = v;
        },
      });
    } catch {}

    let destroyed = false;
    try {
      book.destroy();
      destroyed = true;
    } catch (err) {
      console.warn('[epub] destroy failed:', err?.message || err);
    } finally {
      released = true;
      try {
        book.isDestroyed = true;
      } catch {}
    }
    // 即使 destroy 提前抛错，也把实例标记为不可再用，避免重复释放。
    if (!destroyed) {
      try {
        book.isOpen = false;
      } catch {}
    }

    let revoked = 0;
    for (const url of blobUrls) {
      try {
        URL.revokeObjectURL(url);
        revoked += 1;
      } catch {}
    }
    const entry = {
      title: info.title || '',
      waitMs: Math.round(info.waitMs || 0),
      timedOut: !!info.timedOut,
      destroyed,
      isDestroyed: !!book.isDestroyed,
      isOpen: book.isOpen,
      resourcesDetached: book.resources !== resources,
      archiveGone: book.archive === undefined || book.archive === null,
      spineGone: book.spine === undefined || book.spine === null,
      blobsRevoked: revoked,
      blobsTracked: blobUrls.size,
      lateCallbacks,
      ms: Math.round(performance.now() - started),
    };
    epubReleaseLog.push(entry);
    if (epubReleaseLog.length > 30) epubReleaseLog.shift();
    return entry;
  }

  /** 等 epub.js 的 open 链（replacements + replaceCss）结束；超时兜底避免坏书卡死导入。 */
  function waitEpubOpened(book, timeoutMs = 4000) {
    const started = performance.now();
    const opened = Promise.resolve(book?.opened).catch(() => {});
    let timer = 0;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    return Promise.race([opened.then(() => 'opened'), timeout]).then((state) => {
      clearTimeout(timer);
      return { state, waitMs: performance.now() - started, timedOut: state === 'timeout' };
    });
  }

  /* ---------------- TXT：读取 / 自定义章节正则 / 浏览器内转 EPUB ---------------- */

  function decodeTxt(buf) {
    let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    const bad = (text.match(/\uFFFD/g) || []).length;
    if (bad > Math.max(8, text.length * 0.002)) {
      try {
        text = new TextDecoder('gbk', { fatal: false }).decode(buf);
      } catch {}
    }
    return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  }

  const TXT_PREVIEW_LINES = 20000;
  const TXT_HEADING_MAX_CHARS = 90;

  function readTxtSource(file) {
    return file.arrayBuffer().then((raw) => {
      const text = decodeTxt(raw);
      const title = (file.name.replace(/\.[^.]+$/, '') || '未命名').trim().slice(0, 120);
      const author = (text.slice(0, 4000).match(/作者\s*[:：]\s*([^\n]{1,40})/)?.[1] || '佚名').trim();
      const lines = text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      return { text, title, author, lines };
    });
  }

  /** 按用户确认的章节正则切章；无命中时沿用 1.2 万字分节兜底。 */
  function splitTxtChapters(text, chapterRule) {
    const re = new RegExp(chapterRule, 'i');
    const chapters = [];
    let cur = { title: '开始', paras: [] };
    const flush = () => {
      if (cur.paras.some((p) => p.trim())) chapters.push(cur);
    };
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (t.length <= TXT_HEADING_MAX_CHARS && re.test(t)) {
        flush();
        cur = { title: t, paras: [] };
      } else {
        cur.paras.push(t);
      }
    }
    flush();

    // 第一节标题之前只可能有书名/作者等题头：很短时并入正文而不单独成章，
    // 这样「命中 N 条标题」与生成的章节数一致（长序言仍保留为「开始」章）。
    if (chapters.length > 1 && chapters[0].title === '开始' && chapters[0].paras.join('').length <= 60) {
      const head = chapters.shift();
      chapters[0].paras = [...head.paras, ...chapters[0].paras];
    }

    // 没有章节标记：按约 1.2 万字切节，避免一本 100 万字挤成一页
    if (chapters.length <= 1) {
      const all = text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const chunkSize = 12000;
      chapters.length = 0;
      let buf = [];
      let size = 0;
      for (const line of all) {
        buf.push(line);
        size += line.length;
        if (size >= chunkSize) {
          chapters.push({ title: `第 ${chapters.length + 1} 节`, paras: buf });
          buf = [];
          size = 0;
        }
      }
      if (buf.length) chapters.push({ title: `第 ${chapters.length + 1} 节`, paras: buf });
    }
    if (!chapters.length) throw new Error('TXT 里没有可读取的正文');
    return chapters;
  }

  async function txtToEpub(src, chapterRule) {
    const { text, title, author } = src;
    const chapters = splitTxtChapters(text, chapterRule);

    const escXml = (s = '') =>
      String(s).replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
      );

    const chapterXhtml = (c) =>
      `<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-CN"><head><meta charset="utf-8"/><title>${escXml(
        c.title
      )}</title><link rel="stylesheet" href="../style.css"/></head><body>${c.paras
        .map((p) => `<p>${escXml(p)}</p>`)
        .join('')}</body></html>`;

    const nav = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><meta charset="utf-8"/><title>目录</title></head>
<body><nav epub:type="toc"><h1>目录</h1><ol>${chapters
      .map((c, i) => `<li><a href="text/c${i + 1}.xhtml">${escXml(c.title)}</a></li>`)
      .join('')}</ol></nav></body></html>`;

    const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:uuid:txt-${Date.now()}</dc:identifier><dc:title>${escXml(title)}</dc:title>
<dc:creator>${escXml(author)}</dc:creator><dc:language>zh-CN</dc:language>
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="css" href="style.css" media-type="text/css"/>
${chapters.map((c, i) => `<item id="c${i + 1}" href="text/c${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join('')}
</manifest>
<spine>${chapters.map((c, i) => `<itemref idref="c${i + 1}"/>`).join('')}</spine></package>`;

    const zip = new window.JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file(
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      { compression: 'DEFLATE' }
    );
    zip.file('OEBPS/style.css', 'body{font-family:serif;line-height:1.9;margin:0}p{margin:0 0 1em;text-indent:2em}', {
      compression: 'DEFLATE',
    });
    zip.file('OEBPS/nav.xhtml', nav, { compression: 'DEFLATE' });
    chapters.forEach((c, i) => zip.file(`OEBPS/text/c${i + 1}.xhtml`, chapterXhtml(c), { compression: 'DEFLATE' }));
    zip.file('OEBPS/content.opf', opf, { compression: 'DEFLATE' });

    const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/epub+zip', compression: 'DEFLATE' });
    return { blob, title, author, chapters: chapters.length };
  }

  /* ---------------- 导入队列：解析中 / 失败原因 / 重试 / 成功后刷新书库 ---------------- */

  const IMPORT_SERVER_RE = /\.(md|markdown|html?|xhtml|zip|pdf|docx|fb2|rtf|doc|mobi|azw3?|prc)$/i;
  const importUi = { host: null, timer: 0, rows: new Set() };

  function importKind(name = '') {
    if (/\.epub$/i.test(name)) return 'epub';
    if (/\.txt$/i.test(name)) return 'txt';
    if (IMPORT_SERVER_RE.test(name)) return 'server';
    return '';
  }

  function ensureImportPanel() {
    if (importUi.host?.isConnected) return importUi.host;
    const host = document.createElement('section');
    host.className = 'wk-import-status';
    host.setAttribute('role', 'log');
    host.setAttribute('aria-label', '导入队列');
    host.innerHTML = `
    <div class="wk-import-status__head">
      <span class="archive-code">IMPORT / QUEUE</span>
      <button class="wk-import-status__close" type="button" aria-label="收起导入队列">×</button>
    </div>
    <div class="wk-import-status__rows"></div>`;
    host.querySelector('.wk-import-status__close')?.addEventListener('click', () => closeImportPanel());
    document.body.appendChild(host);
    importUi.host = host;
    return host;
  }

  function closeImportPanel() {
    clearTimeout(importUi.timer);
    importUi.timer = 0;
    importUi.rows.clear();
    importUi.host?.remove();
    importUi.host = null;
  }

  function addImportRow(file) {
    const host = ensureImportPanel();
    clearTimeout(importUi.timer);
    importUi.timer = 0;
    const el = document.createElement('div');
    el.className = 'wk-import-row';
    el.dataset.state = 'pending';
    el.dataset.file = file.name;
    el.innerHTML = `
    <div class="wk-import-row__head">
      <span class="wk-import-row__name">${esc(file.name)}</span>
      <span class="wk-import-row__state" data-role="state">等待导入</span>
    </div>
    <p class="wk-import-row__detail" data-role="detail" hidden></p>
    <button class="wk-import-row__retry" data-role="retry" type="button" hidden>重试</button>`;
    host.querySelector('.wk-import-status__rows')?.appendChild(el);
    importUi.rows.add(el);
    return {
      el,
      setState(state, text, retryFn = null) {
        el.dataset.state = state;
        const stateEl = el.querySelector('[data-role="state"]');
        if (stateEl) stateEl.textContent = text || '';
        const detail = el.querySelector('[data-role="detail"]');
        const retry = el.querySelector('[data-role="retry"]');
        if (state === 'error') {
          if (detail) {
            detail.hidden = false;
            detail.textContent = text || '导入失败';
          }
          if (retry) {
            retry.hidden = !retryFn;
            retry.onclick = null;
            if (retryFn) {
              retry.onclick = () => {
                if (retry.disabled) return;
                retry.disabled = true;
                Promise.resolve(retryFn()).finally(() => {
                  retry.disabled = false;
                });
              };
            }
          }
        } else {
          if (detail) {
            detail.hidden = true;
            detail.textContent = '';
          }
          if (retry) retry.hidden = true;
        }
      },
    };
  }

  function scheduleImportPanelDismiss() {
    const rows = [...importUi.rows];
    if (!rows.length || !importUi.host) return;
    if (rows.some((el) => !['done', 'skipped', 'error'].includes(el.dataset.state))) return;
    if (rows.some((el) => el.dataset.state === 'error')) return;
    clearTimeout(importUi.timer);
    importUi.timer = setTimeout(() => closeImportPanel(), 5000);
  }

  async function uploadEpubBook(payload, title, author, cover) {
    const res = await fetch(`/api/books?title=${encodeURIComponent(title)}&author=${encodeURIComponent(author)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/epub+zip' },
      body: payload,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `上传失败（HTTP ${res.status}）`);
    if (cover) {
      try {
        const coverRes = await fetch(`/api/books/${data.id}/cover`, {
          method: 'POST',
          headers: { 'content-type': cover.type || 'image/jpeg' },
          body: cover,
        });
        if (!coverRes.ok) console.warn('[cover] 导入封面失败', await coverRes.text().catch(() => ''));
      } catch (err) {
        console.warn('[cover] 导入封面失败', err?.message || err);
      }
    }
    return data;
  }

  /** EPUB：保留原有浏览器端解析 + /api/books 入库 + 实例释放（5 本连导清理不回退）。 */
  async function importEpubFile(file, row) {
    let epubBook = null;
    let epubOpen = null;
    let title = '';
    let payload = null;
    let author = '';
    let cover = null;
    try {
      row?.setState('parsing', '解析 EPUB 元数据…');
      const buf = await file.arrayBuffer();
      const book = window.ePub(buf);
      epubBook = book;
      await book.ready;
      const meta = await book.loaded.metadata;
      title = (meta.title || file.name.replace(/\.epub$/i, '')).trim().slice(0, 120);
      author = (meta.creator || '佚名').trim().slice(0, 80);
      payload = buf;
      // 等 open() 里挂起的 replacements → replaceCss 链跑完，再碰 destroy；
      // book.ready 不会等这条链，这是此前 destroy 后 replaceCss 报错的根因。
      epubOpen = await waitEpubOpened(book);
      if (epubOpen.timedOut) {
        console.warn('[epub] open 链超时，仍将安全释放：', title);
      }
      try {
        const url = await book.coverUrl();
        if (url) {
          const r = await fetch(url);
          if (r.ok) cover = await r.blob();
        }
      } catch {}
      row?.setState('saving', '上传入库…');
      return await uploadEpubBook(payload, title, author, cover);
    } finally {
      // 封面 blob 与上传都已完成，此时再释放 epub.js 的 book 实例，避免 Blob URL 泄漏。
      if (epubBook) {
        releaseEpubBook(epubBook, {
          title,
          waitMs: epubOpen?.waitMs || 0,
          timedOut: !!epubOpen?.timedOut,
        });
      }
    }
  }

  /** TXT：先弹「章节识别」（自定义正则 + 实时命中预览），确认后在浏览器内转 EPUB 入库。 */
  async function importTxtFile(file, row) {
    row?.setState('parsing', '读取 TXT…');
    const src = await readTxtSource(file);
    const lines = src.lines.slice(0, TXT_PREVIEW_LINES);
    row?.setState('parsing', '等待确认章节规则…');
    const choice = await openTxtChapterSheet({
      fileName: file.name,
      lines,
      defaultRule: TXT_DEFAULT_CHAPTER_RULE,
      volumeRule: TXT_DEFAULT_VOLUME_RULE,
      truncated: src.lines.length > TXT_PREVIEW_LINES,
    });
    if (!choice) {
      row?.setState('skipped', '已跳过（取消章节识别）');
      return null;
    }
    row?.setState('converting', '按规则切章并生成 EPUB…');
    const conv = await txtToEpub(src, choice.rule);
    row?.setState('saving', `上传 ${conv.chapters} 章…`);
    const created = await uploadEpubBook(conv.blob, conv.title, conv.author, null);
    toast(`《${conv.title}》已转为 EPUB（${conv.chapters} 章）`, 3000);
    return created;
  }

  /** MD / HTML / ZIP / PDF / DOCX：交给服务端 POST /api/import 转换入库。 */
  async function importServerFile(file, row) {
    const title = (file.name.replace(/\.[^.]+$/, '') || '未命名').trim().slice(0, 120);
    row?.setState('parsing', '服务端解析转换中…');
    const res = await fetch(`/api/import?name=${encodeURIComponent(file.name)}&title=${encodeURIComponent(title)}`, {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reason = data && (data.error || data.message);
      throw new Error(reason || `转换失败（HTTP ${res.status}）`);
    }
    if (!data || !data.id) throw new Error('服务端未返回书目信息');
    return data;
  }

  async function importOne(file, row) {
    const kind = importKind(file.name);
    try {
      if (!kind) {
        row?.setState('skipped', '不支持的格式');
        return null;
      }
      let book = null;
      if (kind === 'epub') book = await importEpubFile(file, row);
      else if (kind === 'txt') book = await importTxtFile(file, row);
      else book = await importServerFile(file, row);
      if (!book) {
        scheduleImportPanelDismiss();
        return null;
      }
      row?.setState('done', `已入库${book.title ? ` · 《${book.title}》` : ''}`);
      toast(`已收进书架：《${book.title || file.name}》`);
      scheduleImportPanelDismiss();
      return book;
    } catch (err) {
      console.error('[import]', file.name, err);
      const msg = err?.message || '导入失败';
      row?.setState('error', msg, () => retryImport(file, row));
      toast(`导入失败：${msg}`, 3600);
      return null;
    }
  }

  async function retryImport(file, row) {
    row?.setState('parsing', '重试中…');
    const book = await importOne(file, row);
    if (book) {
      state.firstLoad = false;
      await load();
    }
  }

  async function importFiles(files) {
    // 写操作门控：游客/普通读者不发起任何入库上传（入口本身也会被隐藏）。
    if (!isAdminMode()) {
      toast('导入仅管理员可用（本机 loopback 或 ADMIN_TOKEN 登录）', 3200);
      return;
    }
    const list = [...files].filter((f) => importKind(f.name));
    if (!list.length) {
      toast('支持的格式：EPUB / TXT / MD / HTML / ZIP / PDF / DOCX');
      return;
    }
    if (list.some((f) => importKind(f.name) !== 'server')) await ensureEpub();
    const rows = list.map((file) => addImportRow(file));
    for (let i = 0; i < list.length; i += 1) {
      await importOne(list[i], rows[i]);
    }
    state.firstLoad = false;
    await load();
  }

  return { importFiles, importOne, ensureEpub, releaseEpubBook, closeImportPanel, epubReleaseLog };
}
