// Shared HTTP helpers used by server.js and the auth/profile/admin modules.
// Kept dependency-free so the service stays a single `node server.js` process.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ttc': 'font/collection',
  '.woff2': 'font/woff2',
  '.epub': 'application/epub+zip',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export const MAX_UPLOAD = 120 * 1024 * 1024;

// Text-like assets we are willing to gzip on the fly. Fonts and images are
// already compressed containers, so re-compressing them only burns CPU.
const COMPRESSIBLE_EXT = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml', '.webmanifest']);
const GZIP_MIN_BYTES = 1024;

export function acceptsGzip(req) {
  return /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
}

function canCompress(req, ext, size) {
  if (!COMPRESSIBLE_EXT.has(ext)) return false;
  if (size < GZIP_MIN_BYTES) return false;
  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'HEAD') return false;
  // Range requests must keep byte offsets aligned with the uncompressed file.
  if (req?.headers?.range) return false;
  return acceptsGzip(req);
}

/**
 * Merge tokens into the response's Vary header without duplicating any token
 * (case-insensitive). A prior Vary set by the caller and an optional extra
 * value are both folded in, so "Vary: Cookie" can never appear twice.
 */
export function appendVary(res, token, extra) {
  const tokens = [];
  const push = (value) => {
    if (value === undefined || value === null) return;
    const text = Array.isArray(value) ? value.join(',') : String(value);
    for (const piece of text.split(',')) {
      const trimmed = piece.trim();
      if (trimmed) tokens.push(trimmed);
    }
  };
  push(res.getHeader('vary'));
  push(extra);
  if (!tokens.some((value) => value.toLowerCase() === String(token).toLowerCase())) {
    tokens.push(String(token));
  }
  const seen = new Set();
  const unique = [];
  for (const value of tokens) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(value);
  }
  const merged = unique.join(', ');
  res.setHeader('vary', merged);
  return merged;
}

/** Mark a response as non-cacheable and per-user private. */
export function noStore(res) {
  if (res.headersSent) return res;
  res.setHeader('cache-control', 'no-store, private');
  // ESA / CDN 专用缓存头：绝不缓存依赖 wk_reader / wk_profile Cookie 的响应。
  res.setHeader('cdn-cache-control', 'no-store');
  appendVary(res, 'Cookie');
  return res;
}

/**
 * JSON response. Every API response is no-store/private and varies on the
 * wk_* cookies; callers may add headers (e.g. Retry-After) through the last
 * argument. `options.cacheable` opts a public payload (e.g. book TOC) into a
 * shared cache while still declaring the Cookie variance.
 */
export function json(res, code, obj, headers = {}, { cacheable = false } = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const raw = JSON.stringify(obj);
  const extra = {};
  let explicitCacheControl = null;
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (lower === 'cache-control') {
      explicitCacheControl = value;
      continue;
    }
    if (lower === 'vary') {
      appendVary(res, 'Cookie', String(value));
      continue;
    }
    extra[key] = value;
  }
  const cacheControl =
    explicitCacheControl ||
    (cacheable ? 'public, max-age=86400' : 'private, no-store, no-cache, must-revalidate, max-age=0');
  if (!cacheable && !explicitCacheControl) {
    extra['CDN-Cache-Control'] = 'no-store';
    extra['Pragma'] = 'no-cache';
  }
  // 任何 JSON 响应都可能依赖读取/签发 wk_* Cookie，共享缓存必须按 Cookie 分键；
  // 非公开数据同时补 CDN-Cache-Control: no-store，避免 ESA 边缘缓存串台。
  appendVary(res, 'Cookie');
  res.setHeader('cache-control', cacheControl);
  res.setHeader('cdn-cache-control', cacheable ? cacheControl : 'no-store');
  const isHead = String(res.req?.method || '').toUpperCase() === 'HEAD';
  const headersOut = {
    'content-type': 'application/json; charset=utf-8',
    ...extra,
  };
  /** @type {string | Buffer} */
  let body = raw;
  if (raw.length >= GZIP_MIN_BYTES && acceptsGzip(res.req)) {
    body = zlib.gzipSync(raw, { level: 6 });
    headersOut['content-encoding'] = 'gzip';
    appendVary(res, 'Accept-Encoding');
  } else {
    headersOut['content-length'] = Buffer.byteLength(raw);
  }
  res.writeHead(code, headersOut);
  res.end(isHead ? undefined : body);
}

export function parseCookies(req) {
  const header = req.headers?.cookie;
  const out = Object.create(null);
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out[name] = value;
  }
  return out;
}

export function getCookie(req, name) {
  return parseCookies(req)[name] ?? null;
}

/** Append rather than overwrite: the visitor cookie is set earlier in the request. */
export function appendSetCookie(res, cookie) {
  const existing = res.getHeader('set-cookie');
  if (!existing) res.setHeader('set-cookie', [cookie]);
  else if (Array.isArray(existing)) res.setHeader('set-cookie', [...existing, cookie]);
  else res.setHeader('set-cookie', [String(existing), cookie]);
}

/**
 * @param {string} name
 * @param {string} value
 * @param {{ maxAge?: number, secure?: boolean, httpOnly?: boolean, sameSite?: string, path?: string }} [options]
 */
export function serializedCookie(
  name,
  value,
  { maxAge, secure = false, httpOnly = true, sameSite = 'Lax', path: cookiePath = '/' } = {}
) {
  const parts = [`${name}=${value}`, `Path=${cookiePath}`];
  if (httpOnly) parts.push('HttpOnly');
  parts.push(`SameSite=${sameSite}`);
  if (Number.isFinite(maxAge)) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * @param {string} name
 * @param {{ maxAge?: number, secure?: boolean, httpOnly?: boolean, sameSite?: string, path?: string }} [options]
 */
export function clearCookie(name, options = {}) {
  return serializedCookie(name, '', { ...options, maxAge: 0 });
}

export function isSecureRequest(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https' || Boolean(req.socket?.encrypted);
}

export function normalizeIp(ip) {
  let value = String(ip || '');
  if (value.startsWith('::ffff:')) value = value.slice(7);
  if (value === '::1') return '127.0.0.1';
  return value;
}

export function clientIp(req) {
  return normalizeIp(req.socket?.remoteAddress || req.connection?.remoteAddress || '');
}

export function isLoopback(req) {
  const ip = clientIp(req);
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

export function cleanText(value, maxLength) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

export async function readBody(req, limit = MAX_UPLOAD) {
  // Drain the request even after the limit is crossed so a 413 JSON response
  // can still be delivered (destroying the socket would drop it).
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        return;
      }
      if (!over) chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) {
        /** @type {Error & { status?: number }} */
        const error = new Error(`请求体超过 ${Math.floor(limit / 1024 / 1024)} MiB 限制`);
        error.status = 413;
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
    req.on('aborted', () => reject(Object.assign(new Error('请求已中断'), { status: 400 })));
  });
}

export async function readJsonBody(req, limit = 64 * 1024) {
  const buf = await readBody(req, limit);
  try {
    return JSON.parse(buf.toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
  }
}

function httpDate(ms) {
  return new Date(Math.floor(ms / 1000) * 1000).toUTCString();
}

/** Strong validator built from size + integer mtime (book ids are UUIDs). */
function fileEtag(st) {
  return `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
}

/** If-None-Match: weak comparison, comma lists and "*" supported. */
function etagMatches(header, etag) {
  if (typeof header !== 'string') return false;
  const raw = header.trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const target = etag.replace(/^W\//, '');
  return raw.split(',').some((part) => part.trim().replace(/^W\//, '') === target);
}

/**
 * Single-range parser. Multiple/non-byte ranges are ignored (a full 200 is a
 * legal response); malformed or out-of-bound ranges report unsatisfiable so
 * the caller can answer 416.
 */
function parseRange(header, size) {
  if (typeof header !== 'string') return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, from, to] = match;
  if (!from && !to) return null;
  if (!from) {
    const suffix = Number(to);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return { unsatisfiable: true };
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(from);
  if (!Number.isSafeInteger(start) || start >= size) return { unsatisfiable: true };
  let end = to ? Number(to) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return { unsatisfiable: true };
  end = Math.min(end, size - 1);
  return { start, end };
}

/**
 * Stream a file with HTTP validators and single-range support.
 *
 * - ETag (size-mtime strong), Last-Modified, Accept-Ranges: bytes
 * - If-None-Match / If-Modified-Since -> 304
 * - `bytes=a-b` -> 206 + Content-Range, bad range -> 416
 * - HEAD returns headers only (no body)
 * @param {import('node:http').ServerResponse} res
 * @param {string} file
 * @param {{ cache?: string, type?: string }} [options]
 */
export function sendFile(res, file, { cache = 'no-cache', type } = {}) {
  const req = res.req;
  const method = String(req?.method || 'GET').toUpperCase();
  return fsp
    .stat(file)
    .then((st) => {
      if (!st.isFile()) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const ext = path.extname(file).toLowerCase();
      const etag = fileEtag(st);
      const compress = canCompress(req, ext, st.size);
      if (COMPRESSIBLE_EXT.has(ext)) appendVary(res, 'Accept-Encoding');
      const cacheStr = String(cache || '');
      const isPrivateCache = cacheStr.startsWith('private');
      if (isPrivateCache) appendVary(res, 'Cookie');
      const validators = {
        etag,
        'last-modified': httpDate(st.mtimeMs),
        'accept-ranges': 'bytes',
        'cache-control': cache,
        ...(cacheStr.startsWith('no-cache') || isPrivateCache ? { 'cdn-cache-control': 'no-store' } : {}),
      };

      if (etagMatches(req?.headers?.['if-none-match'], etag)) {
        res.writeHead(304, validators);
        res.end();
        return;
      }
      const modifiedSince = Date.parse(String(req?.headers?.['if-modified-since'] || ''));
      if (Number.isFinite(modifiedSince) && Math.floor(st.mtimeMs / 1000) * 1000 <= modifiedSince) {
        res.writeHead(304, validators);
        res.end();
        return;
      }

      const range = parseRange(req?.headers?.range, st.size);
      if (range?.unsatisfiable) {
        res.writeHead(416, {
          ...validators,
          'content-range': `bytes */${st.size}`,
          'content-length': 0,
        });
        res.end();
        return;
      }

      const start = range ? range.start : 0;
      const end = range ? range.end : st.size - 1;
      const length = st.size === 0 ? 0 : end - start + 1;
      const headers = {
        ...validators,
        'content-type': type || MIME[ext] || 'application/octet-stream',
      };
      if (!compress) headers['content-length'] = length;
      else headers['content-encoding'] = 'gzip';
      if (range) headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
      res.writeHead(range ? 206 : 200, headers);
      if (method === 'HEAD' || st.size === 0) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(file, { start, end });
      // A file cannot vanish mid-read normally, but an unhandled stream error
      // would crash the process; answer with a destroyed response instead.
      stream.on('error', (error) => {
        console.error('[sendFile]', file, error?.message || error);
        res.destroy();
      });
      if (compress) {
        const gzip = zlib.createGzip({ level: 6 });
        gzip.on('error', (error) => {
          console.error('[sendFile:gzip]', file, error?.message || error);
          res.destroy();
        });
        stream.pipe(gzip).pipe(res);
      } else {
        stream.pipe(res);
      }
    })
    .catch((error) => {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        json(res, 404, { error: 'not found' });
        return;
      }
      throw error;
    });
}
