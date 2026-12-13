// POST /api/import?name=&title=&author=
// Raw document bytes -> converted EPUB -> the same library record shape as
// POST /api/books. Unsupported formats/tool failures are 422 with { error }.
import { convertBufferAsync, ConvertError } from './convert.js';
import { buildEpub } from './epub.js';
import { cleanAuthor, cleanBookTitle } from './text.js';

export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

function extensionOf(name) {
  const base = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop();
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

export function createImportService({ json, readBody, saveBook, logger = console }) {
  async function handle(req, res, url) {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return json(res, 405, { error: 'method not allowed' });
    }
    const name = String(url.searchParams.get('name') || '').trim();
    if (!name) return json(res, 422, { error: '缺少文件名（name 参数）' });
    if (name.length > 300) return json(res, 422, { error: '文件名过长' });

    let body;
    try {
      body = await readBody(req, MAX_IMPORT_BYTES);
    } catch (error) {
      return json(res, error.status || 400, { error: error.message || '读取上传内容失败' });
    }
    if (!body.length) return json(res, 422, { error: '上传内容为空' });

    const started = Date.now();
    let converted;
    try {
      converted = await convertBufferAsync({ name, buffer: body });
    } catch (error) {
      if (error instanceof ConvertError) return json(res, error.status || 422, { error: error.message });
      logger.error('[import] conversion failed:', name, error);
      return json(res, 500, { error: `转换失败：${error?.message || error}` });
    }

    const title = cleanBookTitle(url.searchParams.get('title') || converted.title, '未命名书籍');
    const author = cleanAuthor(url.searchParams.get('author') || converted.author || '') || '佚名';
    let epub;
    try {
      epub = buildEpub({
        title,
        author,
        chapters: converted.chapters,
        images: converted.images,
      });
    } catch (error) {
      logger.error('[import] epub build failed:', name, error);
      return json(res, 500, { error: `生成 EPUB 失败：${error?.message || error}` });
    }

    let book;
    try {
      book = await saveBook({ title, author, buffer: epub, hasCover: false });
    } catch (error) {
      logger.error('[import] save failed:', name, error);
      return json(res, 500, { error: `入库失败：${error?.message || error}` });
    }
    logger.log(
      `[import] ${extensionOf(name) || '?'} ${JSON.stringify(name)} -> ${book.id} 章=${converted.chapters.length} 图=${converted.images.length} epub=${epub.length}B tool=${
        converted.tool || 'text'
      } ${Date.now() - started}ms`
    );
    return json(res, 200, book);
  }

  return { handle };
}
