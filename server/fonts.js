// Font catalogue + user-upload storage. Fonts live in data/fonts; the built-in
// catalogue is server/font-catalog.json and is fetched only on explicit user
// request, then validated (size, optional sha256, SFNT structure) and cached.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomic.js';
import { readZip } from './zip.js';

const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_CUSTOM_FONTS = 20;
const DOWNLOAD_TIMEOUT_MS = 90000;
const FONT_EXTENSIONS = new Set(['ttf', 'otf', 'ttc']);

export class FontDownloadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FontDownloadError';
    this.status = 502;
  }
}

function mimeForExtension(ext) {
  if (ext === 'otf') return 'font/otf';
  if (ext === 'ttc') return 'font/collection';
  return 'font/ttf';
}

function validId(id) {
  return /^[A-Za-z0-9_-]{1,80}$/.test(String(id || ''));
}

/** Validate the SFNT header well enough to reject truncated/HTML uploads. */
function inspectSfnt(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  const magic = buffer.readUInt32BE(0);
  if (magic === 0x74746366) return { ext: 'ttc', mime: 'font/collection', collection: true };
  let ext;
  let mime;
  if (magic === 0x00010000 || magic === 0x74727565) {
    ext = 'ttf';
    mime = 'font/ttf';
  } else if (magic === 0x4f54544f) {
    ext = 'otf';
    mime = 'font/otf';
  } else {
    return null;
  }
  const tableCount = buffer.readUInt16BE(4);
  if (tableCount < 1 || tableCount > 4096) return null;
  const tableDirEnd = 12 + tableCount * 16;
  if (tableDirEnd > buffer.length) return null;
  for (let i = 0; i < tableCount; i++) {
    const offset = buffer.readUInt32BE(12 + i * 16 + 8);
    const length = buffer.readUInt32BE(12 + i * 16 + 12);
    if (offset < tableDirEnd || offset + length > buffer.length) return null;
  }
  return { ext, mime, collection: false };
}

function cleanUploadName(name, extension) {
  let base = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f]/g, '')
    .trim();
  if (!base) base = `导入字体.${extension}`;
  return (base.replace(/\.(ttf|otf|ttc)$/i, '').trim() || '导入字体').slice(0, 160);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function fetchWithLimit(url, maxBytes) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    headers: {
      'accept-encoding': 'identity',
      'user-agent': 'wenkuweb-font-fetch/1.0',
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.body) throw new Error('响应没有内容');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore cancel failures */
      }
      throw new Error(`响应超过 ${Math.floor(maxBytes / 1024 / 1024)}MiB 上限`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function createFontService({ rootDir, dataDir, readBody, json }) {
  const fontDir = path.join(dataDir, 'fonts');
  const customIndexFile = path.join(fontDir, 'fonts.json');
  const catalogStateFile = path.join(fontDir, 'catalog-state.json');
  const catalogFile = path.join(rootDir, 'server', 'font-catalog.json');

  await fsp.mkdir(fontDir, { recursive: true });

  const rawCatalog = JSON.parse(await fsp.readFile(catalogFile, 'utf8'));
  const catalog = Array.isArray(rawCatalog) ? rawCatalog : rawCatalog.fonts;
  if (!Array.isArray(catalog) || !catalog.length) throw new Error('font-catalog.json 为空');
  const catalogById = new Map();
  for (const font of catalog) {
    if (!font.id || !validId(font.id) || catalogById.has(font.id)) {
      throw new Error(`font-catalog.json 中存在无效或重复的 id: ${font?.id}`);
    }
    if (!font.name || !font.family || !Array.isArray(font.sourceUrls) || !font.sourceUrls.length) {
      throw new Error(`font-catalog.json 条目缺少 name/family/sourceUrls: ${font.id}`);
    }
    if (!Number.isFinite(font.bytes) || font.bytes <= 0)
      throw new Error(`font-catalog.json 条目缺少 bytes: ${font.id}`);
    if (font.bytes > MAX_DOWNLOAD_BYTES) throw new Error(`目录字体超过大小上限: ${font.id}`);
    const extension = path
      .extname(font.file || '')
      .slice(1)
      .toLowerCase();
    if (!FONT_EXTENSIONS.has(extension)) throw new Error(`目录字体 file 扩展名无效: ${font.id}`);
    font.source = font.sourceUrls[0];
    font.localFile = font.file;
    catalogById.set(font.id, font);
  }

  let custom = [];
  let catalogState = {};
  const downloads = new Map();

  async function loadState() {
    const index = await readJson(customIndexFile, []);
    if (Array.isArray(index)) {
      custom = index
        .filter(
          (item) =>
            item &&
            validId(item.id) &&
            typeof item.name === 'string' &&
            FONT_EXTENSIONS.has(item.ext) &&
            typeof item.file === 'string'
        )
        .slice(0, MAX_CUSTOM_FONTS)
        .map((item) => ({
          id: item.id,
          name: String(item.name).slice(0, 160),
          family: `WenkuUser_${item.id}`,
          file: item.file,
          ext: item.ext,
          size: Number(item.size) || 0,
          addedAt: Number(item.addedAt) || Date.now(),
        }));
    }
    const state = await readJson(catalogStateFile, {});
    catalogState = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  }

  async function fontView(font) {
    const file = path.join(fontDir, font.localFile);
    let size = font.bytes;
    let downloaded = false;
    try {
      const stat = await fsp.stat(file);
      if (stat.isFile()) {
        downloaded = stat.size === font.bytes;
        if (downloaded) size = stat.size;
      }
    } catch {
      /* not downloaded */
    }
    return {
      id: font.id,
      name: font.name,
      family: font.family,
      source: font.source,
      license: font.license || 'SIL Open Font License 1.1',
      size,
      builtin: true,
      downloaded,
      custom: false,
    };
  }

  async function customView(font) {
    let size = font.size;
    try {
      const stat = await fsp.stat(path.join(fontDir, font.file));
      if (stat.isFile()) size = stat.size;
    } catch {
      /* stale record; still listed below so the client can remove it */
    }
    return {
      id: font.id,
      name: font.name,
      family: font.family,
      source: 'upload',
      license: '用户上传 · 仅本地使用',
      size,
      builtin: false,
      downloaded: false,
      custom: true,
    };
  }

  async function listFonts() {
    const fonts = [];
    for (const font of catalog) fonts.push(await fontView(font));
    for (const font of [...custom].sort((a, b) => a.addedAt - b.addedAt)) fonts.push(await customView(font));
    return fonts;
  }

  async function saveCustomIndex() {
    await atomicWrite(
      customIndexFile,
      JSON.stringify(
        custom.map((font) => ({
          id: font.id,
          name: font.name,
          family: font.family,
          file: font.file,
          ext: font.ext,
          size: font.size,
          addedAt: font.addedAt,
        })),
        null,
        2
      ),
      'utf8'
    );
  }

  async function saveCatalogState() {
    await atomicWrite(catalogStateFile, JSON.stringify(catalogState, null, 2), 'utf8');
  }

  function fontFileFor(id) {
    if (catalogById.has(id)) {
      const font = catalogById.get(id);
      return {
        file: path.join(fontDir, font.localFile),
        ext: path.extname(font.localFile).slice(1).toLowerCase(),
        font,
      };
    }
    const customFont = custom.find((item) => item.id === id);
    if (customFont) {
      return { file: path.join(fontDir, customFont.file), ext: customFont.ext, font: customFont, custom: true };
    }
    return null;
  }

  async function uploadFont(req, res, url) {
    let body;
    try {
      body = await readBody(req, MAX_UPLOAD_BYTES);
    } catch (error) {
      return json(res, error.status || 400, { error: error.message || '读取上传内容失败' });
    }
    if (!body.length) return json(res, 400, { error: '字体内容为空' });
    const sfnt = inspectSfnt(body);
    if (!sfnt) return json(res, 422, { error: '不是有效的 TTF / OTF 字体（magic 或 SFNT 表结构不正确）' });
    if (custom.length >= MAX_CUSTOM_FONTS) {
      return json(res, 422, { error: `最多保留 ${MAX_CUSTOM_FONTS} 款上传字体，请先删除不用的字体` });
    }

    const id = `font_${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const name = cleanUploadName(url.searchParams.get('name'), sfnt.ext);
    const family = `WenkuUser_${id}`;
    const file = `${id}.${sfnt.ext}`;
    const destination = path.join(fontDir, file);
    const record = {
      id,
      name,
      family,
      file,
      ext: sfnt.ext,
      size: body.length,
      addedAt: Date.now(),
    };
    try {
      await fsp.writeFile(destination, body);
      custom.push(record);
      await saveCustomIndex();
    } catch (error) {
      custom = custom.filter((item) => item.id !== id);
      await fsp.rm(destination, { force: true });
      return json(res, 500, { error: `字体保存失败：${error.message}` });
    }
    return json(res, 200, { id, name, family, size: body.length });
  }

  async function deleteFont(res, id) {
    if (!validId(id)) return json(res, 400, { error: '字体 id 格式不正确' });
    const found = fontFileFor(id);
    if (!found) return json(res, 404, { error: '字体不存在' });
    if (found.font && catalogById.has(id)) {
      await fsp.rm(found.file, { force: true });
      delete catalogState[id];
      await saveCatalogState();
      return json(res, 200, { ok: true });
    }
    custom = custom.filter((item) => item.id !== id);
    await saveCustomIndex();
    await fsp.rm(found.file, { force: true });
    return json(res, 200, { ok: true });
  }

  async function sendFontFile(res, id) {
    if (!validId(id)) return json(res, 400, { error: '字体 id 格式不正确' });
    const found = fontFileFor(id);
    if (!found) return json(res, 404, { error: '字体不存在' });
    let stat;
    try {
      stat = await fsp.stat(found.file);
    } catch {
      stat = null;
    }
    if (!stat?.isFile()) {
      return json(res, 404, {
        error: catalogById.has(id) ? '这款字体尚未下载' : '字体文件不存在',
      });
    }
    res.writeHead(200, {
      'content-type': mimeForExtension(found.ext),
      'content-length': stat.size,
      'cache-control': 'public, max-age=31536000, immutable',
    });
    const stream = fs.createReadStream(found.file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  async function performDownload(font) {
    const errors = [];
    for (const source of font.sourceUrls) {
      try {
        const raw = await fetchWithLimit(source, MAX_DOWNLOAD_BYTES);
        /** @type {Buffer} */
        let data = raw;
        if (font.archiveEntry) {
          let entries;
          try {
            entries = readZip(raw, { maxEntries: 200, maxEntryBytes: MAX_DOWNLOAD_BYTES });
          } catch (error) {
            throw new Error(`字体压缩包解析失败：${error.message}`);
          }
          const entry =
            entries.find((item) => item.name === font.archiveEntry) ||
            entries.find((item) => item.name.toLowerCase() === font.archiveEntry.toLowerCase());
          if (!entry) throw new Error(`压缩包中缺少字体文件 ${font.archiveEntry}`);
          data = entry.data;
        }
        if (data.length !== font.bytes) {
          throw new Error(`字体大小不符：期望 ${font.bytes} 字节，实际 ${data.length} 字节`);
        }
        const sha256 = crypto.createHash('sha256').update(data).digest('hex');
        const expectedHash = font.sha256 || catalogState[font.id]?.sha256;
        if (expectedHash && expectedHash.toLowerCase() !== sha256) {
          throw new Error('字体 SHA-256 校验不通过');
        }
        const destination = path.join(fontDir, font.localFile);
        await atomicWrite(destination, data);
        catalogState[font.id] = {
          sha256,
          bytes: data.length,
          source,
          savedAt: Date.now(),
        };
        await saveCatalogState();
        return sha256;
      } catch (error) {
        errors.push(`${new URL(source).host}: ${error?.message || error}`);
      }
    }
    throw new FontDownloadError(`字体下载失败：${errors.slice(-2).join('；') || '没有可用来源'}`);
  }

  async function downloadCatalogFont(res, id) {
    if (!validId(id)) return json(res, 400, { error: '字体 id 格式不正确' });
    const font = catalogById.get(id);
    if (!font) return json(res, 404, { error: '这款字体不在下载目录中' });
    if (downloads.has(id)) {
      try {
        const sha256 = await downloads.get(id);
        return json(res, 200, { ok: true, font: await fontView(font), sha256 });
      } catch (error) {
        return json(res, error.status || 502, { error: error.message || '字体下载失败' });
      }
    }
    const job = performDownload(font);
    downloads.set(id, job);
    try {
      const sha256 = await job;
      return json(res, 200, { ok: true, font: await fontView(font), sha256 });
    } catch (error) {
      return json(res, error.status || 502, { error: error.message || '字体下载失败' });
    } finally {
      downloads.delete(id);
    }
  }

  async function handle(req, res, pathname, url) {
    if (pathname === '/api/fonts') {
      if (req.method === 'GET') return json(res, 200, { fonts: await listFonts() });
      if (req.method === 'POST') return uploadFont(req, res, url);
      res.setHeader('allow', 'GET, POST');
      return json(res, 405, { error: 'method not allowed' });
    }
    const downloadMatch = pathname.match(/^\/api\/fonts\/catalog\/([A-Za-z0-9_-]{1,80})\/download$/);
    if (downloadMatch) {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      return downloadCatalogFont(res, downloadMatch[1]);
    }
    const fileMatch = pathname.match(/^\/api\/fonts\/([A-Za-z0-9_-]{1,80})\/file$/);
    if (fileMatch) {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      return sendFontFile(res, fileMatch[1]);
    }
    const itemMatch = pathname.match(/^\/api\/fonts\/([A-Za-z0-9_-]{1,80})$/);
    if (itemMatch) {
      if (req.method !== 'DELETE') {
        res.setHeader('allow', 'DELETE');
        return json(res, 405, { error: 'method not allowed' });
      }
      return deleteFont(res, itemMatch[1]);
    }
    return json(res, 404, { error: 'not found' });
  }

  await loadState();

  return {
    handle,
    listFonts,
    catalog,
    get fontDir() {
      return fontDir;
    },
  };
}
