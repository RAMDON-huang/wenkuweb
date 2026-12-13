import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '../atomic.js';
import { assetMimeType, padChapterIndex } from '../chapter-parser.js';
import { clearCoverThumbs, ensureCoverThumb, normalizeCoverWidth } from '../cover-thumbs.js';
import { extractEpubMeta, parseSeriesFromTitle, sha256Buffer } from '../epub-meta.js';
import { json, readBody, sendFile } from '../http-util.js';
import { extractToc } from '../toc.js';
import { readZip } from '../zip.js';

/**
 * 书库列表、图书上传/编辑/删除、预解析分章、目录缓存与封面缩略图路由。
 * @param {{
 *   epubDir: string,
 *   coverDir: string,
 *   parsedDir: string,
 *   cacheDir: string,
 *   tocCacheDir: string,
 *   uploadLimitBytes: number,
 *   readLib: () => Array<Record<string, any>>,
 *   saveLibrary: () => Promise<any>,
 *   storeBook: (input: any) => Promise<any>,
 *   writeCover: (bookId: string, buffer: Buffer) => Promise<any>,
 *   deleteBookById: (id: string) => Promise<any>,
 *   patchPublicBook: (req: any, res: any, book: any) => Promise<any>,
 *   scheduleParseAndWarm: (book: any, epubBuffer?: Buffer | null) => void,
 *   ensureReader: (req: any, res: any) => string,
 *   loadProgress: (readerId: string) => Promise<Record<string, any>>,
 *   withProgress: (books: Array<Record<string, any>>, progress: Record<string, any>) => Array<Record<string, any>>,
 *   siteConfig: any,
 *   auth: any,
 *   localBooksService: any,
 *   activityLog: any,
 * }} deps
 */
export function createBooksRoutes(deps) {
  const {
    epubDir,
    coverDir,
    parsedDir,
    cacheDir,
    tocCacheDir,
    uploadLimitBytes,
    readLib,
    saveLibrary,
    storeBook,
    writeCover,
    deleteBookById,
    patchPublicBook,
    scheduleParseAndWarm,
    ensureReader,
    loadProgress,
    withProgress,
    siteConfig,
    auth,
    localBooksService,
    activityLog,
  } = deps;

  const tocMemory = new Map(); // bookId -> { stamp, source, chapters }

  /** @param {any} book */
  function isPrivateBookResponse(book) {
    return book?.hidden === true || siteConfig.getConfig().inviteGateEnabled === true;
  }

  /**
   * @param {any} book
   * @param {string} publicPolicy
   */
  function bookCacheControl(book, publicPolicy) {
    return isPrivateBookResponse(book) ? 'private, no-store' : publicPolicy;
  }

  /**
   * @param {string} bookId
   * @param {import('node:fs').Stats} st
   */
  async function loadTocCacheFile(bookId, st) {
    const file = path.join(tocCacheDir, `${bookId}.json`);
    try {
      const record = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (
        record &&
        record.bookId === bookId &&
        record.size === st.size &&
        record.mtimeMs === Math.floor(st.mtimeMs) &&
        Array.isArray(record.chapters)
      ) {
        return record;
      }
    } catch {
      /* 未命中或损坏：忽略，走实时解析 */
    }
    return null;
  }

  /**
   * @param {string} bookId
   * @param {import('node:fs').Stats} st
   * @param {string} source
   * @param {Array<any>} chapters
   */
  async function saveTocCacheFile(bookId, st, source, chapters) {
    const record = {
      bookId,
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      source,
      parsedAt: Date.now(),
      chapters,
    };
    await atomicWrite(path.join(tocCacheDir, `${bookId}.json`), JSON.stringify(record), 'utf8');
    return record;
  }

  /** @param {string} id */
  function invalidateTocMemory(id) {
    tocMemory.delete(id);
  }

  /**
   * 命中图书/书库路由时处理并返回 true，否则返回 false。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string} pathname
   */
  async function handle(req, res, url, pathname) {
    const library = readLib();

    if (pathname === '/api/library' && req.method === 'GET') {
      if (!siteConfig.requireAccess(req, res)) return true;
      const readerId = ensureReader(req, res);
      const progress = await loadProgress(readerId);
      const books = library.filter((b) => b.hidden !== true).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      json(res, 200, { books: withProgress(books, progress), reader: readerId });
      return true;
    }

    if (pathname === '/api/books' && req.method === 'POST') {
      const rawTitle = (url.searchParams.get('title') || '').trim().slice(0, 120);
      const rawAuthor = (url.searchParams.get('author') || '').trim().slice(0, 80);
      const rawSeries = (url.searchParams.get('series') || '').trim().slice(0, 80);
      const rawVolume = (url.searchParams.get('volume') || '').trim().slice(0, 40);
      const rawSummary = (url.searchParams.get('summary') || '').trim().slice(0, 2000);
      const extractMetaFlag = url.searchParams.get('extractMeta') === '1' || !rawTitle;
      const skipDuplicate = url.searchParams.get('skipDuplicate') === '1';
      const autoSeriesFlag = url.searchParams.get('autoSeries') === '1';
      const body = await readBody(req, uploadLimitBytes);
      if (!body.length) {
        json(res, 400, { error: 'empty body' });
        return true;
      }
      if (body.subarray(0, 2).toString() !== 'PK') {
        json(res, 400, { error: 'not an epub/zip' });
        return true;
      }
      const hash = sha256Buffer(body);
      if (skipDuplicate) {
        const existing = library.find((b) => b.sha256 === hash);
        if (existing) {
          json(res, 200, { ...existing, duplicate: true });
          return true;
        }
      }
      let title = rawTitle || '未命名书籍';
      let author = rawAuthor || '佚名';
      let summary = rawSummary;
      let coverBuffer = null;
      if (extractMetaFlag) {
        const meta = extractEpubMeta(body, rawTitle);
        if (meta.ok) {
          if (!rawTitle && meta.title) title = meta.title;
          if (!rawAuthor && meta.author) author = meta.author;
          if (!rawSummary && meta.summary) summary = meta.summary;
          if (meta.coverBuffer) coverBuffer = meta.coverBuffer;
        }
      }
      let series = rawSeries;
      let volume = rawVolume;
      if (!series && autoSeriesFlag) {
        const parsed = parseSeriesFromTitle(title);
        series = parsed.series;
        if (!volume) volume = parsed.volume;
      }
      const book = await storeBook({
        title,
        author,
        summary,
        series,
        volume,
        buffer: body,
        hasCover: Boolean(coverBuffer),
        sha256: hash,
      });
      if (coverBuffer) await writeCover(book.id, coverBuffer);
      activityLog.append({
        type: 'import',
        source: 'upload',
        title: book.title,
        author: book.author,
        series: book.series || '',
        volume: book.volume || '',
        detail: 'EPUB 直接上传入库',
        meta: { id: book.id, size: book.size },
      });
      json(res, 200, book);
      return true;
    }

    const parsedMatch = pathname.match(
      /^\/api\/books\/([A-Za-z0-9-]{8,64})\/(structure|ch\/(\d{1,5})|assets\/([a-f0-9]{16,40}\.[a-z0-9]{2,5}))$/
    );
    if (parsedMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const [, id, sub, chIdxStr, assetName] = parsedMatch;
      if (!siteConfig.requireAccess(req, res)) return true;
      const book = library.find((b) => b.id === id);
      if (!book) {
        json(res, 404, { error: 'not found' });
        return true;
      }
      if (book.hidden === true && !auth.isAdmin(req)) {
        json(res, 404, { error: 'not found' });
        return true;
      }

      if (sub === 'structure') {
        const metaFile = path.join(parsedDir, id, 'meta.json');
        if (!fs.existsSync(metaFile)) {
          // 首次点开未解析的老书时，顺手在后台触发预解析，保证下次秒开
          scheduleParseAndWarm(book);
          json(res, 404, { error: 'not parsed' });
          return true;
        }
        await sendFile(res, metaFile, {
          type: 'application/json; charset=utf-8',
          cache: bookCacheControl(book, 'no-cache'),
        });
        return true;
      }
      if (chIdxStr !== undefined) {
        const chFile = path.join(parsedDir, id, 'ch', `${padChapterIndex(chIdxStr)}.json`);
        if (!fs.existsSync(chFile)) {
          json(res, 404, { error: 'chapter not found' });
          return true;
        }
        const hasVersion = Boolean((url.searchParams.get('v') || '').trim());
        await sendFile(res, chFile, {
          type: 'application/json; charset=utf-8',
          cache: bookCacheControl(book, hasVersion ? 'public, max-age=31536000, immutable' : 'public, max-age=3600'),
        });
        return true;
      }
      if (assetName) {
        const assetFile = path.join(parsedDir, id, 'assets', assetName);
        if (!fs.existsSync(assetFile)) {
          json(res, 404, { error: 'asset not found' });
          return true;
        }
        await sendFile(res, assetFile, {
          type: assetMimeType(assetName),
          cache: bookCacheControl(book, 'public, max-age=31536000, immutable'),
        });
        return true;
      }
    }

    const bookMatch = pathname.match(/^\/api\/books\/([A-Za-z0-9-]{8,64})(?:\/(cover|file|toc|reparse))?$/);
    if (bookMatch) {
      const [, id, part] = bookMatch;

      // Private local books live under the reader's wk_profile identity, not
      // the admin-managed public library.
      if (!part && req.method === 'PATCH') {
        if (localBooksService.isLocalBookId(id)) {
          await localBooksService.handleBooksPatch(req, res, id);
          return true;
        }
        if (!auth.requireAdmin(req, res)) return true;
        const target = library.find((b) => b.id === id);
        if (!target) {
          json(res, 404, { error: 'not found' });
          return true;
        }
        await patchPublicBook(req, res, target);
        return true;
      }

      const isGetLike = req.method === 'GET' || req.method === 'HEAD';
      if (isGetLike && !siteConfig.requireAccess(req, res)) return true;
      const book = library.find((b) => b.id === id);
      if (!book) {
        json(res, 404, { error: 'not found' });
        return true;
      }
      if (isGetLike && book.hidden === true && !auth.isAdmin(req)) {
        json(res, 404, { error: 'not found' });
        return true;
      }

      if (!part && isGetLike) {
        json(res, 200, book);
        return true;
      }
      if (!part && req.method === 'DELETE') {
        const result = await deleteBookById(id);
        json(res, 200, { ok: true, progressEntriesRemoved: result?.progressEntriesRemoved || 0 });
        return true;
      }

      if (part === 'file' && isGetLike) {
        const file = path.join(epubDir, `${id}.epub`);
        if (!fs.existsSync(file)) {
          json(res, 404, { error: 'file missing' });
          return true;
        }
        await sendFile(res, file, {
          type: 'application/epub+zip',
          cache: bookCacheControl(book, 'public, max-age=3600'),
        });
        return true;
      }

      if (part === 'file' && (req.method === 'PUT' || req.method === 'POST')) {
        const refreshCover = url.searchParams.get('refreshCover') === '1';
        const refreshMeta = url.searchParams.get('refreshMeta') === '1';
        const body = await readBody(req, uploadLimitBytes);
        if (!body.length) {
          json(res, 400, { error: 'empty body' });
          return true;
        }
        if (body.subarray(0, 2).toString() !== 'PK') {
          json(res, 400, { error: 'not an epub/zip' });
          return true;
        }
        const hash = sha256Buffer(body);
        await atomicWrite(path.join(epubDir, `${id}.epub`), body);
        book.size = body.length;
        book.sha256 = hash;
        book.updatedAt = Date.now();

        let coverUpdated = false;
        let metaUpdated = false;
        if (refreshCover || refreshMeta) {
          const meta = extractEpubMeta(body, book.title);
          if (meta.ok) {
            if (refreshMeta) {
              if (meta.title) {
                book.title = meta.title;
                metaUpdated = true;
              }
              if (meta.author) {
                book.author = meta.author;
                metaUpdated = true;
              }
              if (meta.summary) {
                book.summary = meta.summary;
                metaUpdated = true;
              }
            }
            if (refreshCover && meta.coverBuffer) {
              await writeCover(book.id, meta.coverBuffer);
              book.hasCover = true;
              coverUpdated = true;
            }
          }
        }

        tocMemory.delete(id);
        await fsp.rm(path.join(tocCacheDir, `${id}.json`), { force: true });
        await fsp.rm(path.join(parsedDir, id), { recursive: true, force: true });
        await clearCoverThumbs(cacheDir, id);
        await saveLibrary();
        scheduleParseAndWarm(book, body);

        activityLog.append({
          type: 'import',
          source: 'replace',
          title: book.title,
          author: book.author,
          series: book.series || '',
          volume: book.volume || '',
          detail: `替换 EPUB 文件（保留进度，${coverUpdated ? '已更新封面' : '保留原封面'}）`,
          meta: { id: book.id, size: book.size },
        });
        json(res, 200, { ok: true, book, size: body.length, coverUpdated, metaUpdated });
        return true;
      }

      if (part === 'reparse' && req.method === 'POST') {
        const file = path.join(epubDir, `${id}.epub`);
        if (!fs.existsSync(file)) {
          json(res, 404, { error: 'file missing' });
          return true;
        }
        const body = await fsp.readFile(file);
        tocMemory.delete(id);
        await fsp.rm(path.join(tocCacheDir, `${id}.json`), { force: true });
        await fsp.rm(path.join(parsedDir, id), { recursive: true, force: true });
        scheduleParseAndWarm(book, body);
        json(res, 200, { ok: true, id });
        return true;
      }

      if (part === 'toc' && isGetLike) {
        const file = path.join(epubDir, `${id}.epub`);
        let st;
        try {
          st = await fsp.stat(file);
        } catch {
          json(res, 404, { error: 'file missing' });
          return true;
        }
        if (!st.isFile()) {
          json(res, 404, { error: 'file missing' });
          return true;
        }
        const stamp = `${st.size}:${Math.floor(st.mtimeMs)}`;

        let cached = null;
        let cacheHit = false;
        const hot = tocMemory.get(id);
        if (hot && hot.stamp === stamp) {
          cached = hot;
          cacheHit = true;
        } else {
          const disk = await loadTocCacheFile(id, st);
          if (disk) {
            cached = { stamp, source: disk.source, chapters: disk.chapters };
            tocMemory.set(id, cached);
            cacheHit = true;
          }
        }

        if (!cached) {
          const started = Date.now();
          let parsed;
          try {
            const buffer = await fsp.readFile(file);
            const entries = readZip(buffer, {
              maxEntries: 6000,
              maxEntryBytes: 64 * 1024 * 1024,
              maxTotalBytes: 180 * 1024 * 1024,
            });
            parsed = extractToc(entries);
          } catch (error) {
            console.error('[toc]', id, '解析失败:', error?.message || error);
            json(res, 422, { error: `EPUB 目录解析失败：${error?.message || error}` });
            return true;
          }
          if (!parsed.chapters.length) {
            json(res, 422, { error: 'EPUB 目录为空' });
            return true;
          }
          cached = { stamp, source: parsed.source, chapters: parsed.chapters };
          tocMemory.set(id, cached);
          await saveTocCacheFile(id, st, parsed.source, parsed.chapters);
          console.log(
            `[toc] ${id} parsed source=${parsed.source} chapters=${parsed.chapters.length} ${Date.now() - started}ms`
          );
        } else {
          console.log(`[toc] ${id} cache hit chapters=${cached.chapters.length}`);
        }

        const tocPrivate = isPrivateBookResponse(book);
        json(
          res,
          200,
          {
            bookId: id,
            source: cached.source,
            chapters: cached.chapters,
            cached: cacheHit,
          },
          {
            'x-toc-cache': cacheHit ? 'hit' : 'miss',
            ...(tocPrivate ? {} : { 'cache-control': 'public, max-age=86400' }),
          },
          { cacheable: !tocPrivate }
        );
        return true;
      }

      if (part === 'cover' && req.method === 'POST') {
        const body = await readBody(req, 12 * 1024 * 1024);
        if (!body.length) {
          json(res, 400, { error: 'empty' });
          return true;
        }
        await atomicWrite(path.join(coverDir, `${id}.jpg`), body);
        await clearCoverThumbs(cacheDir, id);
        book.hasCover = true;
        await saveLibrary();
        json(res, 200, { ok: true, size: body.length });
        return true;
      }

      if (part === 'cover' && req.method === 'DELETE') {
        await fsp.rm(path.join(coverDir, `${id}.jpg`), { force: true });
        await clearCoverThumbs(cacheDir, id);
        if (book.hasCover) {
          book.hasCover = false;
          await saveLibrary();
        }
        json(res, 200, { ok: true });
        return true;
      }

      if (part === 'cover' && isGetLike) {
        const file = path.join(coverDir, `${id}.jpg`);
        if (!fs.existsSync(file)) {
          json(res, 404, { error: 'no cover' });
          return true;
        }
        const width = normalizeCoverWidth(url.searchParams.get('w'));
        if (width) {
          const thumb = await ensureCoverThumb({ id, width, srcFile: file, cacheDir }).catch((error) => {
            console.error('[cover-thumb]', id, error?.message || error);
            return null;
          });
          if (thumb) {
            await sendFile(res, thumb, {
              cache: bookCacheControl(book, 'public, max-age=86400'),
              type: 'image/webp',
            });
            return true;
          }
        }
        await sendFile(res, file, {
          cache: bookCacheControl(book, 'public, max-age=86400'),
          type: 'image/jpeg',
        });
        return true;
      }
    }

    return false;
  }

  return { handle, invalidateTocMemory };
}
