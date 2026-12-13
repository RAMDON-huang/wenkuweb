// Cloud bridge for the web edition: WebDAV browsing/download, S3 object
// browsing (list/fetch) and S3 backup/restore. Mounted by server.js via
// `handle(req, res, url, ctx)`.
//
// Zero npm dependencies on purpose. Everything below is admin-only, every
// response is no-store, and remote URLs pass through an SSRF gate before a
// socket is opened. Secrets are never logged and never echoed in errors.
//
// ctx contract (provided by server.js / E-1):
//   { isAdmin(req), requireAdmin, readBody(req, limit), json(res, code, obj),
//     noStore(res), dataDir }
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { lookup as dnsLookup } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from './atomic.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.join(MODULE_DIR, '..', 'data');

const LIMITS = Object.freeze({
  body: 64 * 1024,
  list: 2 * 1024 * 1024,
  fetch: 200 * 1024 * 1024,
  backup: 50 * 1024 * 1024,
  restore: 50 * 1024 * 1024,
  profiles: 5000,
  s3Error: 32 * 1024,
  // ListObjectsV2 XML cap. A 1000-key page is ~200 KiB; 50 MiB leaves ample
  // headroom while still bounding a hostile/broken upstream.
  s3List: 50 * 1024 * 1024,
});

const S3_LIST_MAX_ENTRIES = 5000;

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 5;
const USER_AGENT = 'Wenku8/0.3 WebDAV';
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/>' +
  '<d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

class CloudError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'CloudError';
    this.status = status;
    /** @type {string | undefined} */
    this.code = undefined;
  }
}

function timeoutMs() {
  // Test hook only; production stays at the specified 30 s.
  const raw = Number(process.env.WENKUWEB_CLOUD_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 250 && raw <= 120000 ? raw : DEFAULT_TIMEOUT_MS;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripBrackets(host) {
  return String(host || '')
    .replace(/^\[/, '')
    .replace(/\]$/, '');
}

function localName(name) {
  const index = name.lastIndexOf(':');
  return index >= 0 ? name.slice(index + 1) : name;
}

// ---------------------------------------------------------------------------
// SSRF gate
// ---------------------------------------------------------------------------

const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);
// Cloud metadata endpoints that must stay blocked even for allowPrivate.
const METADATA_IPS = new Set([
  '169.254.169.254', // AWS / GCP / Azure IMDS (the one in the spec)
  '169.254.170.2', // ECS task metadata
  '100.100.100.200', // Alibaba Cloud
  '168.63.129.16', // Azure wire server
  '192.0.0.192', // Oracle Cloud
  'fd00:ec2::254', // AWS IMDS over IPv6
]);

function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

const PRIVATE_V4_RANGES = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(
  /** @param {[string, number]} entry */
  ([base, bits]) => {
    const start = ipv4ToInt(base);
    return [start, start + 2 ** (32 - bits) - 1];
  }
);

function isPrivateV4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  return PRIVATE_V4_RANGES.some(([start, end]) => value >= start && value <= end);
}

function ipv6Words(input) {
  let ip = String(input).toLowerCase().split('%')[0];
  if (ip.includes('.')) {
    const cut = ip.lastIndexOf(':');
    if (cut < 0) return null;
    const v4 = ipv4ToInt(ip.slice(cut + 1));
    if (v4 === null) return null;
    ip = ip.slice(0, cut + 1) + `${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const words = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : null));
  return words.some((word) => word === null) ? null : words;
}

function isPrivateIp(raw) {
  const ip = stripBrackets(raw);
  const family = net.isIP(ip);
  if (family === 4) return isPrivateV4(ip);
  if (family !== 6) return false;
  const words = ipv6Words(ip);
  if (!words) return true; // fail closed on unparseable literals
  if (words.slice(0, 7).every((word) => word === 0) && (words[7] === 0 || words[7] === 1)) {
    return true; // :: and ::1
  }
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((words[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site local
  const embeddedV4 = (high, low) => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  // ::ffff:0:0/96 IPv4-mapped
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return isPrivateV4(embeddedV4(words[6], words[7]));
  }
  // 64:ff9b::/96 NAT64
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0)) {
    return isPrivateV4(embeddedV4(words[6], words[7]));
  }
  return false;
}

function isMetadataIp(raw) {
  return METADATA_IPS.has(stripBrackets(String(raw)).toLowerCase());
}

function isBlockedHostname(host) {
  const value = String(host).toLowerCase().replace(/\.$/, '');
  return value === 'localhost' || value.endsWith('.localhost') || METADATA_HOSTS.has(value);
}

/**
 * Validate an outbound http(s) URL. When allowPrivate is false (the default)
 * literal private IPs, private hostnames and DNS answers pointing into private
 * ranges are rejected. DNS is resolved once and pinned on the socket lookup so
 * a second resolution cannot rebind the request to an internal address.
 */
async function validateTargetUrl(rawUrl, { allowPrivate = false, lookup = dnsLookup } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new CloudError('缺少地址', 400);
  }
  const text = rawUrl.trim();
  if (text.length > 2048) throw new CloudError('地址过长', 400);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new CloudError('地址格式无效', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CloudError('仅支持 http/https 地址', 400);
  }
  if (url.username || url.password) throw new CloudError('地址不能包含账号信息', 400);
  if (url.hash) throw new CloudError('地址不能包含片段', 400);
  const host = stripBrackets(url.hostname).toLowerCase();
  if (!host) throw new CloudError('地址缺少主机名', 400);

  // Cloud metadata is never a legitimate WebDAV/S3 target, even for an admin
  // who explicitly enabled private addresses.
  if (isMetadataIp(host) || METADATA_HOSTS.has(host)) {
    throw new CloudError('不允许访问云元数据地址', 403);
  }

  if (net.isIP(host)) {
    if (!allowPrivate && isPrivateIp(host)) throw new CloudError('不允许访问本机或内网地址', 403);
    return { url, pinned: null };
  }
  if (!allowPrivate && isBlockedHostname(host)) {
    throw new CloudError('不允许访问本机或内网地址', 403);
  }
  let addresses;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new CloudError('无法解析主机名', 502);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new CloudError('无法解析主机名', 502);
  }
  for (const entry of addresses) {
    // A hostname resolving to a cloud metadata endpoint stays forbidden even
    // when private addresses were explicitly allowed.
    if (isMetadataIp(entry.address)) throw new CloudError('不允许访问云元数据地址', 403);
    if (!allowPrivate && isPrivateIp(entry.address)) {
      throw new CloudError('不允许访问本机或内网地址', 403);
    }
  }
  const chosen = addresses.find((entry) => entry.family === 4) || addresses[0];
  return { url, pinned: { address: chosen.address, family: chosen.family, host } };
}

// ---------------------------------------------------------------------------
// Bounded HTTP client
// ---------------------------------------------------------------------------

function normalizePinnedHost(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\.$/, '');
}

function makePinnedLookup(pinned) {
  const expectedHost = normalizePinnedHost(pinned?.host);
  return (hostname, options, callback) => {
    // P0-14: pinning is scoped to the host that was validated. Refusing a
    // different hostname makes a stale/wrong pinned entry loud instead of
    // silently connecting to the wrong virtual host.
    if (expectedHost && normalizePinnedHost(hostname) !== expectedHost) {
      const error = new CloudError('网络请求主机校验失败', 502);
      error.code = 'EPINNEDHOST';
      callback(error);
      return;
    }
    if (options && options.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
    } else {
      callback(null, pinned.address, pinned.family);
    }
  };
}

function mapNetworkError(error) {
  if (error instanceof CloudError) return error;
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (code === 'ETIMEDOUT' || code === 'ERR_SOCKET_CONNECTION_TIMEOUT' || /timed?\s*out/i.test(message)) {
    return new CloudError('请求超时', 504);
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new CloudError('无法解析主机名', 502);
  if (code === 'ECONNREFUSED') return new CloudError('无法连接目标服务', 502);
  if (
    code.startsWith('CERT_') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID'
  ) {
    return new CloudError('HTTPS 证书校验失败', 502);
  }
  if (['ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED'].includes(code)) {
    return new CloudError('网络连接中断', 502);
  }
  return new CloudError('网盘请求失败', 502);
}

/**
 * One HTTP round trip with a hard deadline until response headers arrive and an
 * idle timeout while the body is read. Resolves with the live IncomingMessage;
 * callers own draining/destroying it.
 */
function requestOnce(url, { method = 'GET', headers = {}, body = null, pinned = null } = {}) {
  const deadline = timeoutMs();
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    let request;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        request?.destroy();
      } catch {
        /* already gone */
      }
      reject(error instanceof CloudError ? error : mapNetworkError(error));
    };
    const timer = setTimeout(() => finish(new CloudError('请求超时', 504)), deadline);
    const options = { method, headers };
    if (pinned) options.lookup = makePinnedLookup(pinned);
    try {
      request = transport.request(url, options, (response) => {
        if (settled) {
          response.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        response.setTimeout(deadline, () => {
          try {
            response.destroy(new CloudError('请求超时', 504));
          } catch {
            /* already gone */
          }
        });
        resolve({ res: response, req: request });
      });
    } catch (error) {
      finish(error);
      return;
    }
    request.on('error', finish);
    if (body && body.length) request.end(body);
    else request.end();
  });
}

function readLimited(response, limit, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const chunks = [];
    let size = 0;
    const declared = Number(response.headers['content-length']);
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        try {
          response.destroy();
        } catch {
          /* already gone */
        }
        reject(error instanceof CloudError ? error : mapNetworkError(error));
        return;
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish(new CloudError('请求超时', 504)), timeoutMs());
    const tooLarge = new CloudError(`${label}超过${Math.round(limit / 1024 / 1024)} MiB 限制`, 413);
    if (Number.isFinite(declared) && declared > limit) {
      finish(tooLarge);
      return;
    }
    response.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        finish(tooLarge);
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => finish(null, Buffer.concat(chunks)));
    response.on('error', (error) => finish(error));
    response.on('aborted', () => finish(new CloudError('连接中断', 502)));
    response.on('close', () => {
      if (!response.complete) finish(new CloudError('连接中断', 502));
    });
  });
}

function pumpLimited(source, sink, limit, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    let received = 0;
    const fail = (error) => {
      if (done) return;
      done = true;
      try {
        source.destroy();
      } catch {
        /* already gone */
      }
      try {
        sink.destroy();
      } catch {
        /* already gone */
      }
      reject(error instanceof CloudError ? error : mapNetworkError(error));
    };
    source.on('data', (chunk) => {
      if (done) return;
      received += chunk.length;
      if (received > limit) {
        fail(new CloudError(`${label}超过${Math.round(limit / 1024 / 1024)} MiB 限制`, 413));
        return;
      }
      if (!sink.write(chunk)) source.pause();
    });
    sink.on('drain', () => {
      if (!done) source.resume();
    });
    source.on('end', () => {
      if (done) return;
      done = true;
      sink.end();
      resolve();
    });
    source.on('error', (error) => fail(error));
    source.on('aborted', () => fail(new CloudError('连接中断', 502)));
    sink.on('error', () => {
      if (done) return;
      done = true;
      try {
        source.destroy();
      } catch {
        /* already gone */
      }
      resolve();
    });
    sink.on('close', () => {
      if (done || sink.writableEnded) return;
      done = true;
      try {
        source.destroy();
      } catch {
        /* already gone */
      }
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Minimal XML parser (WebDAV multistatus only; no external entities)
// ---------------------------------------------------------------------------

function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const code =
      entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
    try {
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

function parseXml(text) {
  const document = { name: '#document', attrs: {}, children: [] };
  const stack = [document];
  let index = 0;
  const fail = () => {
    throw new CloudError('WebDAV 返回了无法解析的 XML', 502);
  };
  const appendText = (raw) => {
    if (!raw) return;
    const parent = stack[stack.length - 1];
    parent.children.push({ text: decodeEntities(raw) });
  };

  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open < 0) {
      appendText(text.slice(index));
      break;
    }
    if (open > index) appendText(text.slice(index, open));
    if (text.startsWith('<!--', open)) {
      const end = text.indexOf('-->', open + 4);
      if (end < 0) fail();
      index = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', open)) {
      const end = text.indexOf(']]>', open + 9);
      if (end < 0) fail();
      stack[stack.length - 1].children.push({ text: text.slice(open + 9, end) });
      index = end + 3;
      continue;
    }
    if (text.startsWith('<?', open)) {
      const end = text.indexOf('?>', open + 2);
      if (end < 0) fail();
      index = end + 2;
      continue;
    }
    if (text.startsWith('<!', open)) {
      const end = text.indexOf('>', open + 2);
      if (end < 0) fail();
      index = end + 1;
      continue;
    }
    if (text[open + 1] === '/') {
      const end = text.indexOf('>', open + 2);
      if (end < 0) fail();
      const name = text.slice(open + 2, end).trim();
      const node = stack.pop();
      if (!node || node === document || node.name !== name) fail();
      index = end + 1;
      continue;
    }
    let cursor = open + 1;
    let quote = null;
    while (cursor < text.length) {
      const char = text[cursor];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
      cursor += 1;
    }
    if (cursor >= text.length) fail();
    let raw = text.slice(open + 1, cursor);
    const selfClosing = raw.endsWith('/');
    if (selfClosing) raw = raw.slice(0, -1);
    const match = raw.match(/^([^\s/>]+)([\s\S]*)$/);
    if (!match) fail();
    const name = match[1];
    const attrs = {};
    const attrPattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let attr;
    while ((attr = attrPattern.exec(match[2])) !== null) {
      attrs[attr[1]] = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    const node = { name, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
      if (stack.length > 512) fail();
    }
    index = cursor + 1;
  }
  if (stack.length !== 1) fail();
  return document;
}

function childElements(node, name) {
  if (!node || !Array.isArray(node.children)) return [];
  return node.children.filter((child) => child.name && localName(child.name) === name);
}

function* walkElements(node) {
  for (const child of node.children || []) {
    if (!child.name) continue;
    yield child;
    yield* walkElements(child);
  }
}

function nodeText(node) {
  if (!node) return '';
  let text = '';
  for (const child of node.children || []) {
    if (child.name) text += nodeText(child);
    else if (typeof child.text === 'string') text += child.text;
  }
  return text;
}

function selectedProp(responseNode) {
  for (const propstat of childElements(responseNode, 'propstat')) {
    const status = childElements(propstat, 'status')[0];
    if (status && !/\b200\b/.test(nodeText(status))) continue;
    const prop = childElements(propstat, 'prop')[0];
    if (prop) return prop;
  }
  return null;
}

function parseDavEntries(xmlText, baseUrl) {
  const document = parseXml(xmlText);
  const root = document.children.find((child) => child.name && localName(child.name) === 'multistatus');
  if (!root) throw new CloudError('该地址不是 WebDAV 服务（未返回 multistatus）', 502);
  const base = baseUrl instanceof URL ? baseUrl : new URL(baseUrl);
  const parentPath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const entries = [];
  const seen = new Set();

  for (const responseNode of childElements(root, 'response')) {
    const hrefNode = childElements(responseNode, 'href')[0];
    if (!hrefNode) continue;
    const hrefRaw = nodeText(hrefNode).trim();
    if (!hrefRaw) continue;
    let candidate;
    try {
      candidate = new URL(hrefRaw, base);
    } catch {
      continue;
    }
    if (candidate.origin !== base.origin) continue;
    if (candidate.username || candidate.password) continue;
    if (!candidate.pathname.startsWith(parentPath)) continue;
    let relative = candidate.pathname.slice(parentPath.length);
    if (relative.endsWith('/')) relative = relative.slice(0, -1);
    // Depth: 1 returns the collection itself plus direct children only.
    if (!relative || relative.includes('/')) continue;
    const href = candidate.toString();
    if (seen.has(href)) continue;
    const prop = selectedProp(responseNode);
    if (!prop) continue;
    seen.add(href);
    const displayName = childElements(prop, 'displayname')
      .map((node) => nodeText(node).trim())
      .find((value) => value.length > 0);
    const isDir = [...walkElements(prop)].some((node) => localName(node.name) === 'collection');
    const sizeText = childElements(prop, 'getcontentlength')
      .map((node) => nodeText(node).trim())
      .find(Boolean);
    const modifiedText = childElements(prop, 'getlastmodified')
      .map((node) => nodeText(node).trim())
      .find(Boolean);
    const size = Number.parseInt(sizeText || '', 10);
    entries.push({
      href,
      name: displayName || safeDecode(relative),
      isDir,
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      modified: modifiedText || null,
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return entries;
}

// ---------------------------------------------------------------------------
// WebDAV
// ---------------------------------------------------------------------------

function cleanText(value, label, maxLength) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new CloudError(`${label}格式无效`, 400);
  if (value.length > maxLength) throw new CloudError(`${label}过长`, 400);
  if (/[\r\n\x00]/.test(value)) throw new CloudError(`${label}包含非法字符`, 400);
  return value;
}

function basicAuthorization(username, password) {
  if (!username && !password) return {};
  if (username.includes(':')) throw new CloudError('用户名不能包含冒号', 400);
  return {
    authorization: `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`,
  };
}

async function webdavCredentials(body) {
  const username = cleanText(body.username, '用户名', 256);
  const password = cleanText(body.password, '密码', 8192);
  if (username.includes(':')) throw new CloudError('用户名不能包含冒号', 400);
  return { username, password };
}

function webdavHeaders(credentials, extra) {
  return {
    'user-agent': USER_AGENT,
    ...basicAuthorization(credentials.username, credentials.password),
    ...extra,
  };
}

function webdavStatusError(status) {
  if (status === 401 || status === 403) {
    return new CloudError('WebDAV 鉴权失败或没有访问权限', 502);
  }
  if (status === 404) return new CloudError('WebDAV 文件或目录不存在', 404);
  if (status === 429) return new CloudError('WebDAV 请求过于频繁，请稍后重试', 429);
  return new CloudError(`WebDAV 请求失败（HTTP ${status}）`, 502);
}

async function resolveListTarget(rawUrl, subPath, allowPrivate) {
  const validated = await validateTargetUrl(rawUrl, { allowPrivate });
  const base = validated.url;
  let pathname = base.pathname || '/';
  if (!pathname.endsWith('/')) pathname += '/';
  if (subPath !== undefined && subPath !== null && String(subPath).trim() !== '') {
    const text = String(subPath).trim();
    if (text.length > 1024) throw new CloudError('路径过长', 400);
    if (/[\\\x00-\x1f]/.test(text)) throw new CloudError('路径无效', 400);
    const segments = text.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.some((segment) => segment === '..')) {
      throw new CloudError('路径不能包含上级目录', 400);
    }
    pathname += `${segments.map((segment) => encodeURIComponent(segment)).join('/')}/`;
  }
  const target = new URL(`${base.origin}${pathname}`);
  target.search = base.search;
  return { url: target, pinned: validated.pinned };
}

async function webdavRequest({ target, method, credentials, extraHeaders = {}, body = null, allowPrivate }) {
  let current = target.url;
  let pinned = target.pinned;
  const initialOrigin = target.url.origin;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const sameOrigin = current.origin === initialOrigin;
    let headers;
    if (sameOrigin) {
      headers = webdavHeaders(credentials, extraHeaders);
    } else {
      // Never forward Basic credentials across origins; keep only the headers
      // that describe the request itself.
      headers = { 'user-agent': USER_AGENT };
      for (const name of ['accept', 'content-type', 'content-length', 'depth']) {
        if (extraHeaders[name]) headers[name] = extraHeaders[name];
      }
    }
    const { res } = await requestOnce(current, { method, headers, body, pinned });
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      const location = res.headers.location;
      try {
        res.destroy();
      } catch {
        /* already gone */
      }
      if (!location) throw new CloudError('WebDAV 跳转缺少 Location', 502);
      let nextRaw;
      try {
        nextRaw = new URL(location, current).toString();
      } catch {
        throw new CloudError('WebDAV 跳转地址无效', 502);
      }
      const next = await validateTargetUrl(nextRaw, { allowPrivate });
      if (current.protocol === 'https:' && next.url.protocol === 'http:') {
        throw new CloudError('不允许从 https 跳转到 http', 403);
      }
      current = next.url;
      pinned = next.pinned;
      continue;
    }
    return { res, url: current };
  }
  throw new CloudError('WebDAV 跳转次数过多', 502);
}

async function handleWebdavList(body) {
  const allowPrivate = body.allowPrivate === true;
  const credentials = await webdavCredentials(body);
  const target = await resolveListTarget(body.url, body.path, allowPrivate);
  const xmlBody = Buffer.from(PROPFIND_BODY, 'utf8');
  const { res } = await webdavRequest({
    target,
    method: 'PROPFIND',
    credentials,
    allowPrivate,
    body: xmlBody,
    extraHeaders: {
      depth: '1',
      'content-type': 'application/xml; charset=utf-8',
      'content-length': String(xmlBody.length),
    },
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const status = res.statusCode;
    try {
      res.destroy();
    } catch {
      /* already gone */
    }
    throw webdavStatusError(status);
  }
  const xml = await readLimited(res, LIMITS.list, '目录列表');
  return { entries: parseDavEntries(xml.toString('utf8'), target.url) };
}

async function handleWebdavFetch(res, body, ctx) {
  const allowPrivate = body.allowPrivate === true;
  const credentials = await webdavCredentials(body);
  const target = await validateTargetUrl(body.url, { allowPrivate });
  const { res: upstream } = await webdavRequest({
    target,
    method: 'GET',
    credentials,
    allowPrivate,
    extraHeaders: { accept: '*/*' },
  });
  if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
    const status = upstream.statusCode;
    try {
      upstream.destroy();
    } catch {
      /* already gone */
    }
    throw webdavStatusError(status);
  }
  // A WebDAV session that expired usually answers with a login page; importing
  // that as an EPUB/font would only produce a broken file.
  const upstreamType = String(upstream.headers['content-type'] || '').toLowerCase();
  if (upstreamType.startsWith('text/html') || upstreamType.startsWith('application/xhtml+xml')) {
    try {
      upstream.destroy();
    } catch {
      /* already gone */
    }
    throw new CloudError('网盘返回了网页而不是文件，请检查 WebDAV 地址或登录状态', 502);
  }
  const declared = Number(upstream.headers['content-length']);
  if (Number.isFinite(declared) && declared > LIMITS.fetch) {
    try {
      upstream.destroy();
    } catch {
      /* already gone */
    }
    throw new CloudError('文件超过 200 MiB 限制', 413);
  }
  markNoStore(res, ctx);
  const headers = {
    'content-type': upstream.headers['content-type'] || 'application/octet-stream',
    'cache-control': 'no-store',
  };
  if (Number.isFinite(declared) && declared >= 0) headers['content-length'] = String(declared);
  for (const name of ['content-disposition', 'content-encoding']) {
    if (upstream.headers[name]) headers[name] = upstream.headers[name];
  }
  res.writeHead(200, headers);
  await pumpLimited(upstream, res, LIMITS.fetch, '文件');
}

// ---------------------------------------------------------------------------
// AWS Signature Version 4 / S3
// ---------------------------------------------------------------------------

function s3Encode(value) {
  const bytes = Buffer.from(String(value), 'utf8');
  let out = '';
  for (const byte of bytes) {
    if (
      (byte >= 65 && byte <= 90) ||
      (byte >= 97 && byte <= 122) ||
      (byte >= 48 && byte <= 57) ||
      byte === 45 ||
      byte === 46 ||
      byte === 95 ||
      byte === 126
    ) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function canonicalUriOf(url) {
  return url.pathname
    .split('/')
    .map((segment) => s3Encode(safeDecode(segment)))
    .join('/');
}

function canonicalQueryOf(url) {
  const pairs = [];
  for (const [key, value] of url.searchParams) {
    pairs.push([s3Encode(key), s3Encode(value)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function amzDateOf(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function signingKey(secretKey, date, region) {
  let key = crypto.createHmac('sha256', `AWS4${secretKey}`).update(date).digest();
  for (const part of [region, 's3', 'aws4_request']) {
    key = crypto.createHmac('sha256', key).update(part).digest();
  }
  return key;
}

function normalizeHeaderValue(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * Build a SigV4 Authorization header for one S3 request. `canonicalPath` is the
 * already-encoded absolute path (base path + bucket + key); when omitted the
 * URL path is encoded the same way. Extra headers (e.g. Range) are signed too.
 */
function signS3Request({
  method,
  url,
  canonicalPath = null,
  region,
  accessKey,
  secretKey,
  payloadHash,
  contentType = null,
  extraHeaders = {},
  now = new Date(),
}) {
  const amzDate = amzDateOf(now);
  const date = amzDate.slice(0, 8);
  const headers = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;
  for (const [name, value] of Object.entries(extraHeaders)) {
    headers[String(name).toLowerCase()] = normalizeHeaderValue(value);
  }
  const names = Object.keys(headers).sort();
  const canonicalHeaders = `${names.map((name) => `${name}:${normalizeHeaderValue(headers[name])}`).join('\n')}\n`;
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    method,
    canonicalPath ?? canonicalUriOf(url),
    canonicalQueryOf(url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = crypto
    .createHmac('sha256', signingKey(secretKey, date, region))
    .update(stringToSign)
    .digest('hex');
  return {
    headers: {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    canonicalRequest,
    stringToSign,
    signature,
    amzDate,
  };
}

function normalizePrefix(rawPrefix) {
  if (rawPrefix === undefined || rawPrefix === null || rawPrefix === '') return '';
  if (typeof rawPrefix !== 'string') throw new CloudError('前缀格式无效', 400);
  const value = rawPrefix.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!value) return '';
  if (value.length > 1024) throw new CloudError('前缀过长', 400);
  if (/[\\\x00-\x1f\x7f]/.test(value)) throw new CloudError('前缀包含非法字符', 400);
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new CloudError('前缀路径无效', 400);
  }
  return value;
}

function normalizeObjectKey(rawKey, label = '备份对象') {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new CloudError(`缺少${label}路径`, 400);
  }
  const value = rawKey.trim();
  if (value.length > 1024) throw new CloudError(`${label}路径过长`, 400);
  if (value.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(value)) {
    throw new CloudError(`${label}路径无效`, 400);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new CloudError(`${label}路径无效`, 400);
  }
  return value;
}

function s3ObjectUrl(config, key) {
  const base = config.endpoint;
  const baseSegments = base.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => safeDecode(segment));
  const keySegments = key === '' ? [] : String(key).split('/');
  const pathSegments = [...baseSegments, ...(config.pathStyle ? [config.bucket] : []), ...keySegments];
  const canonicalPath = `/${pathSegments.map((segment) => s3Encode(segment)).join('/')}`;
  const host = config.pathStyle ? base.host : `${config.bucket}.${base.host}`;
  return { url: new URL(`${base.protocol}//${host}${canonicalPath}`), canonicalPath };
}

/**
 * P0-14: validate and pin the host that will actually carry the request. With
 * `pathStyle: false` that is `${bucket}.${base.host}`, not `base.host`; reusing
 * the base pin would connect the virtual-host URL to the wrong endpoint (or
 * fail the TLS handshake).
 * @param {any} config
 * @param {string} key
 * @param {{ lookup?: any }} [options]
 */
async function s3ResolvePinned(config, key, { lookup } = {}) {
  const { url, canonicalPath } = s3ObjectUrl(config, key);
  const validated = await validateTargetUrl(url.toString(), {
    allowPrivate: config.allowPrivate === true,
    lookup,
  });
  return { url, canonicalPath, pinned: validated.pinned };
}

function normalizeListToken(rawToken) {
  if (rawToken === undefined || rawToken === null || rawToken === '') return '';
  if (typeof rawToken !== 'string') throw new CloudError('分页令牌格式无效', 400);
  const value = rawToken.trim();
  if (!value) return '';
  if (value.length > 2048) throw new CloudError('分页令牌过长', 400);
  if (/[\\\x00-\x1f\x7f]/.test(value)) throw new CloudError('分页令牌包含非法字符', 400);
  return value;
}

/**
 * List prefixes are not backup prefixes: a trailing "/" is meaningful for
 * object keys ("books/" must not degrade into "books"), so keep it. Leading
 * slashes, dot segments and control characters stay rejected.
 */
function normalizeListPrefix(rawPrefix) {
  if (rawPrefix === undefined || rawPrefix === null || rawPrefix === '') return '';
  if (typeof rawPrefix !== 'string') throw new CloudError('前缀格式无效', 400);
  const value = rawPrefix.trim();
  if (!value) return '';
  if (value.length > 1024) throw new CloudError('前缀过长', 400);
  if (value.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(value)) {
    throw new CloudError('前缀路径无效', 400);
  }
  const segments = value.split('/');
  const effective = value.endsWith('/') ? segments.slice(0, -1) : segments;
  if (effective.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new CloudError('前缀路径无效', 400);
  }
  return value;
}

function normalizeMaxKeys(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return 1000;
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new CloudError('maxKeys 必须是 1-1000 的整数', 400);
  }
  return value;
}

/**
 * Encode a ListObjectsV2 query string exactly once, in RFC 3986 form. The URL
 * is assigned the encoded string (not URLSearchParams) so a space travels as
 * %20, matching what the SigV4 canonical query signs.
 */
function s3ListSearch({ prefix, token, maxKeys }) {
  const pairs = [
    ['list-type', '2'],
    ['max-keys', String(maxKeys)],
  ];
  if (prefix) pairs.push(['prefix', prefix]);
  if (token) pairs.push(['continuation-token', token]);
  return pairs.map(([key, value]) => `${s3Encode(key)}=${s3Encode(value)}`).join('&');
}

async function s3Config(body, { restore = false } = {}) {
  const allowPrivate = body.allowPrivate === true;
  const endpointText = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  const validated = await validateTargetUrl(endpointText, { allowPrivate });
  if (validated.url.search) throw new CloudError('S3 Endpoint 不能包含查询参数', 400);

  const bucket = typeof body.bucket === 'string' ? body.bucket.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(bucket) || bucket.includes('..')) {
    throw new CloudError('存储桶名称无效', 400);
  }
  const region = typeof body.region === 'string' ? body.region.trim() || 'us-east-1' : 'us-east-1';
  if (!/^[A-Za-z0-9-]{1,64}$/.test(region)) throw new CloudError('区域格式无效', 400);
  const accessKey = cleanText(body.accessKey, 'Access Key', 256).trim();
  const secretKey = cleanText(body.secretKey, 'Secret Key', 512);
  if (!accessKey) throw new CloudError('缺少 Access Key', 400);
  if (!secretKey) throw new CloudError('缺少 Secret Key', 400);
  const config = {
    endpoint: validated.url,
    pinned: validated.pinned,
    allowPrivate,
    bucket,
    region,
    accessKey,
    secretKey,
    prefix: normalizePrefix(body.prefix),
    pathStyle: body.pathStyle !== false,
  };
  if (restore) config.key = normalizeObjectKey(body.key);
  return config;
}

async function s3SignedRequest(config, { method, key, body = null, contentType = null, search = '' }) {
  // P0-14: pin the actual request host (virtual-host bucket or path-style base
  // host), never blindly the endpoint host parsed at config time.
  const target = await s3ResolvePinned(config, key);
  const { url, canonicalPath } = target;
  if (search) url.search = search.startsWith('?') ? search : `?${search}`;
  const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
  const signed = signS3Request({
    method,
    url,
    canonicalPath,
    region: config.region,
    accessKey: config.accessKey,
    secretKey: config.secretKey,
    payloadHash,
    contentType,
  });
  const headers = { ...signed.headers };
  if (body) headers['content-length'] = String(body.length);
  const { res } = await requestOnce(url, {
    method,
    headers,
    body,
    pinned: target.pinned,
  });
  if (res.statusCode >= 300 && res.statusCode < 400) {
    try {
      res.destroy();
    } catch {
      /* already gone */
    }
    throw new CloudError('S3 地址发生跳转，请检查 Endpoint 与 Region', 502);
  }
  return { res, signed };
}

async function s3Failure(response, action) {
  const status = response.statusCode;
  let text = '';
  try {
    text = (await readLimited(response, LIMITS.s3Error, 'S3 响应')).toString('utf8');
  } catch {
    try {
      response.destroy();
    } catch {
      /* already gone */
    }
  }
  const codeMatch = /<Code>([^<]{1,100})<\/Code>/.exec(text);
  const code = codeMatch ? `，${codeMatch[1]}` : '';
  const auth = status === 401 || status === 403;
  const message = auth ? `S3 鉴权失败或没有权限（HTTP ${status}${code}）` : `S3 ${action}失败（HTTP ${status}${code}）`;
  throw new CloudError(message, status === 404 ? 404 : 502);
}

function s3ChildElements(node, name) {
  const wanted = String(name).toLowerCase();
  if (!node || !Array.isArray(node.children)) return [];
  return node.children.filter((child) => child.name && localName(child.name).toLowerCase() === wanted);
}

function s3ChildText(node, name) {
  return (
    s3ChildElements(node, name)
      .map((child) => nodeText(child).trim())
      .find((value) => value.length > 0) || ''
  );
}

/**
 * Parse a ListObjectsV2 response. Element names are matched case-insensitively
 * by local name so both AWS (`ListBucketResult`) and MinIO variants work.
 */
function parseS3ListXml(xmlText) {
  let document;
  try {
    document = parseXml(xmlText);
  } catch {
    throw new CloudError('S3 返回了无法解析的对象列表 XML', 502);
  }
  const root = (document.children || []).find(
    (child) => child.name && localName(child.name).toLowerCase() === 'listbucketresult'
  );
  if (!root) throw new CloudError('该地址不是 S3 服务（未返回 ListBucketResult）', 502);
  const entries = [];
  for (const node of s3ChildElements(root, 'Contents')) {
    if (entries.length >= S3_LIST_MAX_ENTRIES) break;
    const key = s3ChildText(node, 'Key');
    if (!key) continue;
    const sizeText = s3ChildText(node, 'Size');
    const size = Number.parseInt(sizeText || '', 10);
    const etag = s3ChildText(node, 'ETag').replace(/^"|"$/g, '');
    const entry = {
      key,
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      lastModified: s3ChildText(node, 'LastModified'),
    };
    if (etag) entry.etag = etag;
    entries.push(entry);
  }
  const truncated = s3ChildText(root, 'IsTruncated').toLowerCase() === 'true';
  const nextToken = truncated ? s3ChildText(root, 'NextContinuationToken') : '';
  return { entries, truncated, nextToken };
}

/**
 * POST /api/cloud/s3/list — SigV4 ListObjectsV2 through the server-side proxy.
 * `entries` is the documented contract; `items` is the alias cloud-ui.js reads.
 */
async function handleS3List(body) {
  const config = await s3Config(body);
  const prefix = normalizeListPrefix(body.prefix);
  const token = normalizeListToken(body.token ?? body.continuationToken);
  const maxKeys = normalizeMaxKeys(body.maxKeys);
  const search = s3ListSearch({ prefix, token, maxKeys });
  const { res } = await s3SignedRequest(config, { method: 'GET', key: '', search });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    await s3Failure(res, '列出对象');
  }
  const xml = await readLimited(res, LIMITS.s3List, '对象列表');
  const list = parseS3ListXml(xml.toString('utf8'));
  return {
    ok: true,
    prefix,
    maxKeys,
    count: list.entries.length,
    entries: list.entries,
    items: list.entries,
    truncated: list.truncated,
    nextToken: list.nextToken,
  };
}

/**
 * POST /api/cloud/s3/fetch — SigV4 GetObject streamed to the admin browser.
 * Headers are only flushed after the upstream status and declared size pass,
 * so every failure is still a JSON error instead of a truncated download.
 */
async function handleS3Fetch(res, body, ctx) {
  const config = await s3Config(body);
  config.key = normalizeObjectKey(body.key, '对象');
  const { res: upstream } = await s3SignedRequest(config, {
    method: 'GET',
    key: config.key,
  });
  if (upstream.statusCode === 404) {
    try {
      upstream.destroy();
    } catch {
      /* already gone */
    }
    throw new CloudError('对象不存在', 404);
  }
  if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
    await s3Failure(upstream, '读取');
  }
  const declared = Number(upstream.headers['content-length']);
  if (Number.isFinite(declared) && declared > LIMITS.fetch) {
    try {
      upstream.destroy();
    } catch {
      /* already gone */
    }
    throw new CloudError('文件超过 200 MiB 限制', 413);
  }
  markNoStore(res, ctx);
  const headers = {
    'content-type': upstream.headers['content-type'] || 'application/octet-stream',
    'cache-control': 'no-store',
  };
  if (Number.isFinite(declared) && declared >= 0) headers['content-length'] = String(declared);
  for (const name of ['etag', 'last-modified', 'content-disposition', 'content-encoding']) {
    if (upstream.headers[name]) headers[name] = upstream.headers[name];
  }
  res.writeHead(200, headers);
  await pumpLimited(upstream, res, LIMITS.fetch, '文件');
}

// ---------------------------------------------------------------------------
// Backup / restore payloads
// ---------------------------------------------------------------------------

function resolveDataDir(ctx) {
  if (ctx && typeof ctx.dataDir === 'string' && ctx.dataDir) return path.resolve(ctx.dataDir);
  return DEFAULT_DATA_DIR;
}

async function readLibrary(dataDir) {
  const file = path.join(dataDir, 'library.json');
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new CloudError('书库数据不存在', 404);
    throw new CloudError('无法读取书库数据', 500);
  }
  if (Buffer.byteLength(raw, 'utf8') > LIMITS.backup) {
    throw new CloudError('书库数据超过备份大小限制', 413);
  }
  try {
    const library = JSON.parse(raw);
    if (!Array.isArray(library)) throw new CloudError('library.json 不是书籍数组', 500);
    return { library, bytes: Buffer.byteLength(raw, 'utf8') };
  } catch (error) {
    if (error instanceof CloudError) throw error;
    throw new CloudError('library.json 不是合法 JSON', 500);
  }
}

async function collectProfiles(directory, budget) {
  const profiles = {};
  let total = 0;
  let count = 0;

  async function walk(absolute, relative, depth) {
    if (depth > 8) return;
    let entries;
    try {
      entries = await fsp.readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new CloudError('无法读取配置数据', 500);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      count += 1;
      if (count > LIMITS.profiles) throw new CloudError('配置文件数量过多', 413);
      const childAbsolute = path.join(absolute, entry.name);
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(childAbsolute, childRelative, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = await fsp.stat(childAbsolute);
      if (!stat.isFile()) continue;
      total += stat.size;
      if (total > budget) throw new CloudError('配置数据超过备份大小限制', 413);
      const buffer = await fsp.readFile(childAbsolute);
      const text = buffer.toString('utf8');
      const validUtf8 = Buffer.from(text, 'utf8').equals(buffer);
      profiles[childRelative] = validUtf8
        ? { encoding: 'utf8', data: text }
        : { encoding: 'base64', data: buffer.toString('base64') };
    }
  }

  await walk(directory, '', 0);
  return profiles;
}

function backupObjectKey(prefix, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '');
  const name = `wenkuweb-backup-${stamp}.json`;
  return prefix ? `${prefix}/${name}` : name;
}

function validateBackup(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CloudError('备份文件格式无效', 422);
  }
  if (!Array.isArray(value.library)) throw new CloudError('备份文件缺少书库数据', 422);
  if (
    value.profiles !== undefined &&
    value.profiles !== null &&
    (typeof value.profiles !== 'object' || Array.isArray(value.profiles))
  ) {
    throw new CloudError('备份文件配置数据格式无效', 422);
  }
}

async function handleS3Backup(body, ctx) {
  const config = await s3Config(body);
  const dataDir = resolveDataDir(ctx);
  const { library, bytes: libraryBytes } = await readLibrary(dataDir);
  const profiles = await collectProfiles(
    path.join(dataDir, 'profiles'),
    Math.max(0, LIMITS.backup - libraryBytes - 4096)
  );
  const payload = Buffer.from(
    JSON.stringify({
      app: 'wenkuweb',
      format: 'wenkuweb-backup',
      version: 1,
      createdAt: new Date().toISOString(),
      library,
      profiles,
    }),
    'utf8'
  );
  if (payload.length > LIMITS.backup) {
    throw new CloudError('备份内容超过 50 MiB 限制', 413);
  }
  const key = backupObjectKey(config.prefix);
  const { res } = await s3SignedRequest(config, {
    method: 'PUT',
    key,
    body: payload,
    contentType: 'application/json',
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    await s3Failure(res, '写入');
  }
  try {
    res.destroy();
  } catch {
    /* already gone */
  }
  return { ok: true, key, size: payload.length };
}

async function handleS3Restore(body, ctx) {
  const config = await s3Config(body, { restore: true });
  const { res } = await s3SignedRequest(config, { method: 'GET', key: config.key });
  if (res.statusCode === 404) {
    try {
      res.destroy();
    } catch {
      /* already gone */
    }
    throw new CloudError('备份文件不存在', 404);
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    await s3Failure(res, '读取');
  }
  const raw = await readLimited(res, LIMITS.restore, '备份文件');
  let backup;
  try {
    backup = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new CloudError('备份文件不是合法 JSON', 422);
  }
  validateBackup(backup);
  const result = { ok: true, key: config.key, size: raw.length };
  if (body.apply === true) {
    const dataDir = resolveDataDir(ctx);
    await atomicWrite(path.join(dataDir, 'library.json'), JSON.stringify(backup.library, null, 2), 'utf8');
    // server.js keeps the library in memory; a running process needs a reload
    // or restart before its next save can overwrite this restored file.
    return { ...result, applied: true, books: backup.library.length, restartRequired: true };
  }
  return { ...result, backup };
}

// ---------------------------------------------------------------------------
// HTTP plumbing / router
// ---------------------------------------------------------------------------

function getPathname(url) {
  try {
    if (url && typeof url === 'object' && typeof url.pathname === 'string') return url.pathname;
    if (typeof url === 'string') return new URL(url, 'http://localhost').pathname;
  } catch {
    /* fall through */
  }
  return null;
}

function markNoStore(res, ctx) {
  try {
    if (res.headersSent) return;
    if (ctx && typeof ctx.noStore === 'function') ctx.noStore(res);
    res.setHeader('cache-control', 'no-store');
  } catch {
    /* headers already flushed */
  }
}

function sendJson(res, ctx, status, payload) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      /* already closed */
    }
    return;
  }
  if (ctx && typeof ctx.json === 'function') {
    try {
      ctx.json(res, status, payload);
      return;
    } catch {
      /* fall back to a local response below */
    }
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': body.length,
    });
    res.end(body);
  } catch {
    try {
      res.destroy();
    } catch {
      /* already gone */
    }
  }
}

function readBodyLocal(req, limit) {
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
      if (over) reject(Object.assign(new Error('请求体过大'), { status: 413 }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

async function readJsonBody(req, ctx) {
  let raw;
  try {
    raw =
      ctx && typeof ctx.readBody === 'function'
        ? Buffer.from(await ctx.readBody(req, LIMITS.body))
        : await readBodyLocal(req, LIMITS.body);
  } catch (error) {
    if (error?.status === 413) throw new CloudError('请求体过大', 413);
    throw error;
  }
  if (!raw.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new CloudError('请求体不是合法 JSON', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudError('请求体必须是 JSON 对象', 400);
  }
  return parsed;
}

async function adminAllowed(req, ctx) {
  if (!ctx || typeof ctx.isAdmin !== 'function') return false;
  try {
    const verdict = ctx.isAdmin(req);
    return verdict && typeof verdict.then === 'function' ? Boolean(await verdict) : Boolean(verdict);
  } catch {
    return false;
  }
}

function methodNotAllowed(res, ctx, allow) {
  try {
    res.setHeader('allow', allow);
  } catch {
    /* headers already flushed */
  }
  sendJson(res, ctx, 405, { error: 'method not allowed' });
  return true;
}

function toPublicError(error) {
  if (error instanceof CloudError) return { status: error.status || 502, message: error.message };
  const mapped = mapNetworkError(error);
  return { status: mapped.status, message: mapped.message };
}

/**
 * Mount point. Returns false for paths outside /api/cloud/* so server.js can
 * keep routing; every handled path returns true (even on errors).
 */
export async function handle(req, res, url, ctx) {
  const pathname = getPathname(url);
  if (!pathname || (pathname !== '/api/cloud' && !pathname.startsWith('/api/cloud/'))) {
    return false;
  }
  markNoStore(res, ctx);
  try {
    if (!(await adminAllowed(req, ctx))) {
      sendJson(res, ctx, 403, { error: '需要管理员' });
      return true;
    }

    if (pathname === '/api/cloud/health') {
      if (req.method !== 'GET') return methodNotAllowed(res, ctx, 'GET');
      sendJson(res, ctx, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/cloud/webdav/list') {
      if (req.method !== 'POST') return methodNotAllowed(res, ctx, 'POST');
      const body = await readJsonBody(req, ctx);
      sendJson(res, ctx, 200, await handleWebdavList(body));
      return true;
    }

    if (pathname === '/api/cloud/webdav/fetch') {
      if (req.method !== 'POST') return methodNotAllowed(res, ctx, 'POST');
      const body = await readJsonBody(req, ctx);
      await handleWebdavFetch(res, body, ctx);
      return true;
    }

    if (pathname === '/api/cloud/s3/list') {
      if (req.method !== 'POST') return methodNotAllowed(res, ctx, 'POST');
      const body = await readJsonBody(req, ctx);
      sendJson(res, ctx, 200, await handleS3List(body));
      return true;
    }

    if (pathname === '/api/cloud/s3/fetch') {
      if (req.method !== 'POST') return methodNotAllowed(res, ctx, 'POST');
      const body = await readJsonBody(req, ctx);
      await handleS3Fetch(res, body, ctx);
      return true;
    }

    if (pathname === '/api/cloud/s3/backup') {
      if (req.method !== 'POST') return methodNotAllowed(res, ctx, 'POST');
      const body = await readJsonBody(req, ctx);
      sendJson(res, ctx, 200, await handleS3Backup(body, ctx));
      return true;
    }

    if (pathname === '/api/cloud/s3/restore') {
      if (req.method !== 'POST') return methodNotAllowed(res, ctx, 'POST');
      const body = await readJsonBody(req, ctx);
      sendJson(res, ctx, 200, await handleS3Restore(body, ctx));
      return true;
    }

    sendJson(res, ctx, 404, { error: 'not found' });
    return true;
  } catch (error) {
    const publicError = toPublicError(error);
    if (!(error instanceof CloudError)) {
      // Never log URLs, bodies or credentials; just enough to diagnose.
      console.error('[cloud] unexpected', error?.code || error?.name || 'error');
    }
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        /* already gone */
      }
    } else {
      sendJson(res, ctx, publicError.status, { error: publicError.message });
    }
    return true;
  }
}

// Test-only internals (not part of the mounting contract).
export const __test = Object.freeze({
  CloudError,
  signS3Request,
  parseDavEntries,
  parseXml,
  parseS3ListXml,
  normalizePrefix,
  normalizeListPrefix,
  normalizeObjectKey,
  validateTargetUrl,
  isPrivateIp,
  s3Encode,
  s3ObjectUrl,
  s3ResolvePinned,
  makePinnedLookup,
  buildBackupKey: backupObjectKey,
  limits: LIMITS,
});
