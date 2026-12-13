/**
 * cloud-sync.js — D-3 核心云同步客户端库
 *
 * 只封装既有服务端契约，不接 UI、不改任何页面/阅读器文件：
 *   - E-1 管理员：POST /api/admin/login、GET /api/admin/session、POST /api/admin/logout
 *   - D-1 云桥：  POST /api/cloud/webdav/list、/webdav/fetch、/s3/backup、/s3/restore
 *                 （见 re/sc/agent-d1/README.md，全部要求管理员）
 *   - A-1 导入：  POST /api/import?name=&title=&author=（文档转换）
 *                 POST /api/books?title=&author=（EPUB 原样入库）
 *
 * 浏览器里作为 ES module 加载后使用 window.wkCloud（EventTarget 单例）。
 *
 * 事件（标准 EventTarget，可用 addEventListener）：
 *   'admin'    e.detail = { admin, via, tokenConfigured, changed }
 *   'progress' e.detail = { operation, stage, loaded, total, percent }
 *   'error'    e.detail = { operation, error, status, body }
 *
 * 约定：
 *   - 所有请求 credentials: 'same-origin'，Cookie（HttpOnly 的 wk_admin）自动带上。
 *   - 失败统一抛 CloudSyncError：error.error = 文案，error.status = HTTP 状态，
 *     error.body = 服务端响应体（JSON 对象/字符串/null）。不做占位 toast。
 *   - 写操作（导入 / S3 备份 / S3 恢复）先 adminStatus() 自检；未登录本地抛 401，
 *     不发无效请求。读接口（list/fetch）不预检，直接透传服务端 403。
 *   - 服务端错误原样透传：400 坏地址、403 SSRF/未授权、404 不存在、413 超限、
 *     429 登录限速、502 网盘/S3 失败都不改写文案。
 *
 * 在 Node 里 import 不会炸（无 window/localStorage 顶层依赖），便于脚本验收：
 *   const { CloudSync } = await import('./public/js/cloud-sync.js');
 */

const API = Object.freeze({
  adminLogin: '/api/admin/login',
  adminSession: '/api/admin/session',
  adminLogout: '/api/admin/logout',
  cloudHealth: '/api/cloud/health',
  webdavList: '/api/cloud/webdav/list',
  webdavFetch: '/api/cloud/webdav/fetch',
  s3Backup: '/api/cloud/s3/backup',
  s3Restore: '/api/cloud/s3/restore',
  importDoc: '/api/import',
  books: '/api/books',
});

const DEFAULT_PROGRESS_INTERVAL_MS = 100;
const DEFAULT_BINARY_TYPE = 'application/octet-stream';

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extensionOf(name) {
  const base = String(name || '').replace(/\\/g, '/').split('/').pop() || '';
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

function filenameOf(value) {
  const raw = String(value || '').split('?')[0].split('#')[0];
  const base = raw.replace(/\\/g, '/').split('/').pop() || '';
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/** 把可能的相对 href 解析成绝对地址；无法解析时原样返回（交给服务端报错）。 */
function resolveAgainstBase(raw, base) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (!base) return text;
  try {
    return new URL(text, String(base)).toString();
  } catch {
    return text;
  }
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function exactArrayBuffer(bytes) {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function makeBlob(bytes, type) {
  try {
    if (typeof Blob === 'function') return new Blob([bytes], { type: type || DEFAULT_BINARY_TYPE });
  } catch {
    /* 环境不支持 Blob：调用方拿到 ArrayBuffer */
  }
  return null;
}

async function readBodySafely(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  if (!text) return { text: '', data: null };
  try {
    return { text, data: JSON.parse(text) };
  } catch {
    return { text, data: text };
  }
}

/* ------------------------------------------------------------------ */
/* 错误                                                                */
/* ------------------------------------------------------------------ */

/** 统一错误：兼具 Error 与 { error, status, body } 三个契约字段。 */
export class CloudSyncError extends Error {
  constructor(message, status = 0, body = null, cause = null) {
    super(message);
    this.name = 'CloudSyncError';
    this.error = message;
    this.status = status;
    this.body = body ?? null;
    if (cause) this.cause = cause;
  }
}

/* ------------------------------------------------------------------ */
/* 主类                                                                */
/* ------------------------------------------------------------------ */

export class CloudSync extends EventTarget {
  constructor(options = {}) {
    super();
    this._fetch = typeof options.fetch === 'function' ? options.fetch : (...args) => globalThis.fetch(...args);
    const interval = Number(options.progressIntervalMs);
    this._progressIntervalMs =
      Number.isFinite(interval) && interval >= 0 ? interval : DEFAULT_PROGRESS_INTERVAL_MS;
    /** @type {{admin:boolean, via:string|null, tokenConfigured:boolean}|null} */
    this._admin = null;
  }

  /** 最近一次 adminStatus()/adminLogin() 得到的缓存快照（未请求过为 null）。 */
  get admin() {
    return this._admin ? { ...this._admin } : null;
  }

  get isAdmin() {
    return Boolean(this._admin && this._admin.admin);
  }

  /* ------------------------------ 事件 ------------------------------ */

  _emit(type, detail) {
    let event;
    try {
      if (typeof CustomEvent === 'function') {
        event = new CustomEvent(type, { detail });
      } else {
        event = new Event(type);
        event.detail = detail;
      }
    } catch {
      try {
        event = new Event(type);
        event.detail = detail;
      } catch {
        return;
      }
    }
    try {
      this.dispatchEvent(event);
    } catch (error) {
      // 监听器抛错不应破坏主流程；按浏览器习惯报出来。
      try {
        console.error('[cloud-sync] event listener failed:', error);
      } catch {
        /* ignore */
      }
    }
  }

  _emitError(error, extra = {}) {
    this._emit('error', {
      operation: extra.operation || 'request',
      error: error.message,
      status: error.status || 0,
      body: error.body ?? null,
    });
  }

  /**
   * 生成进度上报函数：'start'/'done' 等非 fetch 阶段必发，'fetch' 阶段按时间片
   * 节流（默认 100ms），保证大文件不刷爆主线程。
   */
  _progressEmitter(operation, onProgress) {
    let last = 0;
    const interval = this._progressIntervalMs;
    return (detail, options = {}) => {
      const now = Date.now();
      const force = options.force === true || detail.stage !== 'fetch';
      if (!force && now - last < interval) return;
      last = now;
      const total = Number.isFinite(detail.total) ? detail.total : null;
      const loaded = Number.isFinite(detail.loaded) ? detail.loaded : 0;
      const payload = {
        operation,
        stage: detail.stage,
        loaded,
        total,
        percent: total && total > 0 ? Math.max(0, Math.min(100, Math.round((loaded / total) * 100))) : null,
      };
      if (detail.key !== undefined) payload.key = detail.key;
      if (detail.book !== undefined) payload.book = detail.book;
      if (detail.name !== undefined) payload.name = detail.name;
      this._emit('progress', payload);
      if (typeof onProgress === 'function') {
        try {
          onProgress(payload);
        } catch (error) {
          try {
            console.error('[cloud-sync] onProgress failed:', error);
          } catch {
            /* ignore */
          }
        }
      }
    };
  }

  /* ------------------------------ 错误 ------------------------------ */

  _error(message, status = 0, body = null, cause = null) {
    return new CloudSyncError(message, status, body, cause);
  }

  /** 服务端失败错误：文案取 {error}，带上 retry-after；401/403 时把管理员缓存打回未登录。 */
  _httpError(status, data, operation, headers) {
    const message =
      isPlainObject(data) && typeof data.error === 'string' && data.error
        ? data.error
        : `HTTP ${status}`;
    const error = this._error(message, status, data);
    const retryHeader = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
    const retryAfter = Number(retryHeader);
    if (retryHeader !== null && Number.isFinite(retryAfter)) error.retryAfter = retryAfter;
    if ((status === 401 || status === 403) && this._admin && this._admin.admin) {
      this._setAdmin({ admin: false, via: null, tokenConfigured: this._admin.tokenConfigured });
    }
    this._emitError(error, { operation });
    return error;
  }

  async _networkError(cause, operation) {
    const aborted =
      cause?.name === 'AbortError' || cause?.code === 'ABORT_ERR' || cause?.name === 'TimeoutError';
    const message = aborted
      ? '请求已取消或超时'
      : `无法连接服务端：${cause?.message || cause}`;
    const error = this._error(message, 0, null, cause);
    this._emitError(error, { operation });
    return error;
  }

  /* ---------------------------- 管理员 ---------------------------- */

  _setAdmin(snapshot, { emit = true } = {}) {
    const previous = this._admin;
    this._admin = {
      admin: Boolean(snapshot.admin),
      via: typeof snapshot.via === 'string' ? snapshot.via : null,
      tokenConfigured: Boolean(snapshot.tokenConfigured),
    };
    if (!emit) return false;
    const changed =
      !previous ||
      previous.admin !== this._admin.admin ||
      previous.via !== this._admin.via ||
      previous.tokenConfigured !== this._admin.tokenConfigured;
    if (changed) this._emit('admin', { ...this._admin, changed: true });
    return changed;
  }

  /**
   * GET /api/admin/session。总是问服务端（Cookie 是 HttpOnly，前端读不到，只能问）。
   * @returns {Promise<{admin:boolean, via:string|null, tokenConfigured:boolean}>}
   */
  async adminStatus() {
    const data = await this._jsonRequest(API.adminSession, { operation: 'adminStatus' });
    const snapshot = {
      admin: Boolean(data && data.admin),
      via: data && typeof data.via === 'string' ? data.via : null,
      tokenConfigured: Boolean(data && data.tokenConfigured),
    };
    this._setAdmin(snapshot);
    return { ...snapshot };
  }

  /**
   * POST /api/admin/login。成功后服务端下发 HttpOnly 的 wk_admin Cookie。
   * 失败透传：401 令牌错误、400 服务端未设 ADMIN_TOKEN、429 限速（error.retryAfter）。
   */
  async adminLogin(token) {
    const value = typeof token === 'string' ? token : '';
    const data = await this._jsonRequest(API.adminLogin, {
      method: 'POST',
      body: { token: value },
      operation: 'adminLogin',
    });
    this._setAdmin({ admin: true, via: 'session', tokenConfigured: true });
    return data || { ok: true, admin: true };
  }

  /** POST /api/admin/logout：清 Cookie + 删内存会话，然后刷新一次管理员状态。 */
  async adminLogout() {
    const previous = this._admin;
    const data = await this._jsonRequest(API.adminLogout, { method: 'POST', operation: 'adminLogout' });
    try {
      await this.adminStatus();
    } catch {
      // 退出本身已成功；状态刷新失败不应把它变成失败。
      this._setAdmin({
        admin: false,
        via: null,
        tokenConfigured: previous ? previous.tokenConfigured : true,
      });
    }
    return data || { ok: true };
  }

  /**
   * 写操作门禁：adminStatus() 未登录时本地抛 401（不发无效请求）。
   * @returns {Promise<{admin:boolean, via:string|null, tokenConfigured:boolean}>}
   */
  async ensureAdmin(operation = 'write') {
    const status = await this.adminStatus();
    if (status.admin) return status;
    const error = this._error(
      '需要管理员登录：请先调用 wkCloud.adminLogin(token)',
      401,
      { error: '需要管理员登录' }
    );
    this._emitError(error, { operation });
    throw error;
  }

  /* ---------------------------- 请求封装 ---------------------------- */

  async _jsonRequest(path, { method = 'GET', body, operation = 'request', signal } = {}) {
    const init = {
      method,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (signal) init.signal = signal;

    let response;
    try {
      response = await this._fetch(path, init);
    } catch (cause) {
      throw await this._networkError(cause, operation);
    }
    const { data } = await readBodySafely(response);
    if (!response.ok) throw this._httpError(response.status, data, operation, response.headers);
    return data;
  }

  /** WebDAV 请求体：只透传契约字段，其余（onProgress/signal/as）留在客户端。 */
  _webdavBody(config = {}) {
    const body = {};
    for (const key of ['url', 'username', 'password', 'path']) {
      if (config[key] !== undefined) body[key] = config[key];
    }
    if (config.allowPrivate === true) body.allowPrivate = true;
    return body;
  }

  /**
   * 拉取远端文件字节并回报进度。读流 → Uint8Array，Content-Type 走响应头。
   * 不负责 done 事件（由各公开方法决定自己的收尾阶段）。
   */
  async _download(config, { operation, progress, signal } = {}) {
    const body = this._webdavBody(config);
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      headers: { accept: '*/*', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    };
    if (signal) init.signal = signal;

    let response;
    try {
      response = await this._fetch(API.webdavFetch, init);
    } catch (cause) {
      throw await this._networkError(cause, operation);
    }
    if (!response.ok) {
      const { data } = await readBodySafely(response);
      throw this._httpError(response.status, data, operation, response.headers);
    }

    const rawType = response.headers.get('content-type') || '';
    const contentType = rawType.split(';')[0].trim() || DEFAULT_BINARY_TYPE;
    // 没有 content-length 时 Number(null) 会变成 0，必须先用 null 判断。
    const rawLength = response.headers.get('content-length');
    const declared = rawLength === null ? Number.NaN : Number(rawLength);
    const declaredTotal = Number.isFinite(declared) && declared >= 0 ? declared : null;

    progress({ stage: 'start', loaded: 0, total: declaredTotal });

    const chunks = [];
    let loaded = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      try {
        while (true) {
          const step = await reader.read();
          if (!step || step.done) break;
          const value = step.value;
          if (!value) continue;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          if (!chunk.byteLength) continue;
          chunks.push(chunk);
          loaded += chunk.byteLength;
          progress({ stage: 'fetch', loaded, total: declaredTotal });
        }
      } catch (cause) {
        try {
          reader.cancel();
        } catch {
          /* 已关闭 */
        }
        throw await this._networkError(cause, operation);
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* 已释放 */
        }
      }
    } else {
      // 老环境没有流式 body：一次性读，进度只有起点和终点。
      let buffer;
      try {
        buffer = await response.arrayBuffer();
      } catch (cause) {
        throw await this._networkError(cause, operation);
      }
      const chunk = new Uint8Array(buffer);
      chunks.push(chunk);
      loaded = chunk.byteLength;
    }

    const bytes = concatBytes(chunks, loaded);
    const total = declaredTotal === null ? loaded : declaredTotal;
    progress({ stage: 'fetch', loaded: bytes.byteLength, total }, { force: true });
    return {
      bytes,
      buffer: exactArrayBuffer(bytes),
      blob: makeBlob(bytes, contentType),
      contentType,
      size: bytes.byteLength,
      total,
    };
  }

  /* ----------------------------- WebDAV ----------------------------- */

  /** GET /api/cloud/health（管理员）；失败照常抛错。 */
  async health() {
    return this._jsonRequest(API.cloudHealth, { operation: 'health' });
  }

  /**
   * POST /api/cloud/webdav/list → 条目数组
   * [{ href, name, isDir, size, modified }]（目录在前、按名字排序，D-1 已排好）
   * @param {{url:string, username?:string, password?:string, path?:string, allowPrivate?:boolean}} config
   */
  async webdavList(config = {}) {
    const data = await this._jsonRequest(API.webdavList, {
      method: 'POST',
      body: this._webdavBody(config),
      operation: 'webdavList',
    });
    return Array.isArray(data && data.entries) ? data.entries : [];
  }

  /**
   * POST /api/cloud/webdav/fetch → Blob（Blob 不可用时 ArrayBuffer）。
   * as: 'auto'（默认，Blob 带上游 Content-Type）| 'blob' | 'arraybuffer' | 'text'。
   * @param {{url:string, username?:string, password?:string, as?:string,
   *          allowPrivate?:boolean, onProgress?:Function, signal?:AbortSignal}} config
   */
  async webdavFetch(config = {}) {
    const { as = 'auto', onProgress = null, signal = null, ...rest } = config;
    const progress = this._progressEmitter('webdavFetch', onProgress);
    const file = await this._download(rest, { operation: 'webdavFetch', progress, signal });
    progress({ stage: 'done', loaded: file.size, total: file.total || file.size }, { force: true });

    if (as === 'arraybuffer') return file.buffer;
    if (as === 'text') return new TextDecoder().decode(file.bytes);
    if (as === 'blob') {
      const blob = makeBlob(file.bytes, file.contentType);
      if (blob) return blob;
      throw this._error('当前浏览器不支持 Blob', 0, null);
    }
    // auto：优先 Blob（带 Content-Type，可直接 URL.createObjectURL 预览）。
    return file.blob || file.buffer;
  }

  /**
   * 网盘文件 → 书库。
   *   - .epub 走 POST /api/books?title=&author=（原样入库，服务端校验 PK 头）
   *   - 其它扩展名走 POST /api/import?name=&title=&author=（服务端转换）
   * @param {object|string} entry webdavList 的条目（用 href/name），或文件地址字符串
   * @param {{url?:string, username?:string, password?:string, title?:string,
   *          author?:string, allowPrivate?:boolean, onProgress?:Function,
   *          signal?:AbortSignal}} options
   * @returns {Promise<object>} 书目记录（同 /api/library 的元素）
   */
  async importFromWebdav(entry, options = {}) {
    const {
      url = '',
      username,
      password,
      title = '',
      author = '',
      allowPrivate = false,
      onProgress = null,
      signal = null,
    } = options;

    // 写操作：先自检管理员会话（未登录直接 401，不发请求）。
    await this.ensureAdmin('importFromWebdav');

    const target = this._entryTarget(entry, url);
    const name = target.name || filenameOf(target.href);
    if (!name || !name.trim()) {
      throw this._error('无法确定导入文件名', 400, { error: '无法确定导入文件名' });
    }
    const extension = extensionOf(name);
    const isEpub = extension === 'epub';
    const fallbackTitle = name.replace(/\.[^.]+$/, '') || '未命名书籍';

    const progress = this._progressEmitter('importFromWebdav', onProgress);
    const file = await this._download(
      { url: target.href, username, password, allowPrivate },
      { operation: 'importFromWebdav', progress, signal }
    );

    const params = new URLSearchParams();
    params.set('title', String(title || '').trim() || fallbackTitle);
    const authorText = String(author || '').trim();
    if (authorText) params.set('author', authorText);
    let endpoint;
    let uploadType;
    if (isEpub) {
      endpoint = `${API.books}?${params.toString()}`;
      uploadType = 'application/epub+zip';
    } else {
      params.set('name', name);
      endpoint = `${API.importDoc}?${params.toString()}`;
      uploadType = file.contentType || DEFAULT_BINARY_TYPE;
    }

    progress({ stage: 'upload', loaded: 0, total: file.size }, { force: true });
    let response;
    try {
      response = await this._fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': uploadType },
        body: file.bytes,
        ...(signal ? { signal } : {}),
      });
    } catch (cause) {
      throw await this._networkError(cause, 'importFromWebdav');
    }
    // fetch 无法上报上传字节进度：只给 0% 和 100% 两个点，别假装有中间值。
    progress({ stage: 'upload', loaded: file.size, total: file.size }, { force: true });

    const { data } = await readBodySafely(response);
    if (!response.ok) throw this._httpError(response.status, data, 'importFromWebdav', response.headers);
    progress(
      { stage: 'done', loaded: file.size, total: file.size, name, book: data },
      { force: true }
    );
    return data;
  }

  /** 把 list 条目/字符串/相对 href 归一成 { href, name }。 */
  _entryTarget(entry, base) {
    if (typeof entry === 'string') {
      return { href: resolveAgainstBase(entry, base), name: filenameOf(entry) };
    }
    if (!isPlainObject(entry)) {
      throw this._error('缺少要导入的条目', 400, { error: '缺少要导入的条目' });
    }
    if (entry.isDir === true) {
      throw this._error('不能导入目录', 400, { error: '不能导入目录' });
    }
    const rawHref = typeof entry.href === 'string' && entry.href ? entry.href : entry.url;
    if (!rawHref && !(base && entry.name)) {
      throw this._error('缺少要导入的文件地址', 400, { error: '缺少要导入的文件地址' });
    }
    const href = resolveAgainstBase(rawHref || entry.name, base);
    const name =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : filenameOf(href || rawHref);
    return { href, name };
  }

  /* ------------------------------- S3 ------------------------------- */

  _s3Body(config = {}) {
    const body = {};
    for (const key of ['endpoint', 'bucket', 'region', 'accessKey', 'secretKey', 'prefix', 'pathStyle']) {
      if (config[key] !== undefined) body[key] = config[key];
    }
    if (config.allowPrivate === true) body.allowPrivate = true;
    return body;
  }

  /**
   * POST /api/cloud/s3/backup → { ok, key, size }
   * @param {{endpoint:string, bucket:string, accessKey:string, secretKey:string,
   *          region?:string, prefix?:string, pathStyle?:boolean,
   *          allowPrivate?:boolean, onProgress?:Function}} config
   */
  async s3Backup(config = {}) {
    await this.ensureAdmin('s3Backup');
    const progress = this._progressEmitter('s3Backup', config.onProgress);
    progress({ stage: 'start', loaded: 0, total: null }, { force: true });
    const data = await this._jsonRequest(API.s3Backup, {
      method: 'POST',
      body: this._s3Body(config),
      operation: 's3Backup',
    });
    const size = isPlainObject(data) && Number.isFinite(Number(data.size)) ? Number(data.size) : 0;
    progress({ stage: 'done', loaded: size, total: size, key: data?.key ?? null }, { force: true });
    return data;
  }

  /**
   * POST /api/cloud/s3/restore。
   * apply:true 会把备份里的 library 原子写回库文件（服务端返回 restartRequired:true）；
   * 默认 apply:false 只取回 JSON，不动库（返回体带 backup 字段）。
   * @param {{endpoint:string, bucket:string, accessKey:string, secretKey:string, key:string,
   *          region?:string, prefix?:string, pathStyle?:boolean,
   *          allowPrivate?:boolean, onProgress?:Function}} config
   * @param {{apply?:boolean, onProgress?:Function}} [options]
   */
  async s3Restore(config = {}, options = {}) {
    await this.ensureAdmin('s3Restore');
    const apply = options.apply === true;
    const onProgress = options.onProgress || config.onProgress || null;
    const progress = this._progressEmitter('s3Restore', onProgress);
    progress({ stage: 'start', loaded: 0, total: null }, { force: true });

    const body = this._s3Body(config);
    if (config.key !== undefined) body.key = config.key;
    body.apply = apply;

    const data = await this._jsonRequest(API.s3Restore, {
      method: 'POST',
      body,
      operation: 's3Restore',
    });
    const size = isPlainObject(data) && Number.isFinite(Number(data.size)) ? Number(data.size) : 0;
    progress({ stage: 'done', loaded: size, total: size, key: data?.key ?? body.key }, { force: true });
    return data;
  }
}

/** 浏览器全局单例；Node 里 import 不会碰 window。 */
export const cloudSync = new CloudSync();
export default cloudSync;

if (typeof window !== 'undefined') {
  window.wkCloud = cloudSync;
}
