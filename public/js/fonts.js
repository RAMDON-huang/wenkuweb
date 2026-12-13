/**
 * 字体目录、动态注入与 App/阅读器字体运行时（fonts.js）
 * 对照：font_catalog.dart / font_download.dart / user_fonts.dart / app_typography.dart
 *
 * 服务端契约（A-1）：
 *   GET    /api/fonts                        -> { fonts:[{id,name,family,source,license,size,builtin,downloaded,custom}] }
 *   POST   /api/fonts?name=<文件名>          <- 原始 TTF/OTF 字节，返回 { id,name,family,size }
 *   GET    /api/fonts/:id/file               -> 字体字节
 *   DELETE /api/fonts/:id                    -> { ok:true }（目录项只删缓存，上传项彻底删除）
 *   POST   /api/fonts/catalog/:id/download   -> 一次性 JSON { ok:true, font }；失败 { error }
 *
 * 设计要点：
 * 1. 服务端目录项自带 family（WenkuFont_<id> / WenkuUser_<id>），前端只做 FontFace 注入；
 * 2. 已注入 family 用 Map 缓存，重复选择/重绘不会重复下载字体字节；
 * 3. 目录列表写入 localStorage 缓存，刷新时可先按缓存的 family 应用字体，再后台刷新；
 * 4. App 字体写 --wk-app-font（--wk-ui 跟随它），阅读器字体由 reader-engine 读取同一解析器。
 */
import { getAppPrefs, getReaderSettings, saveAppPrefs, saveReaderSettings } from './store.js';

export const MAX_FONT_BYTES = 32 * 1024 * 1024;

/** 客户端内置的 3 个基础字形选项（服务端不返回它们，见 app_typography.dart）。 */
export const SYSTEM_STACK = "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif";
export const SANS_STACK = "'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif";
export const SERIF_STACK =
  "'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', 'NSimSun', 'FangSong', Georgia, serif";

export const BUILTIN_CHOICES = [
  {
    id: 'system',
    name: '系统默认',
    kind: 'builtin',
    sub: '跟随系统推荐的无衬线/衬线混排',
    sample: '春日的光，落在书页上。A quiet page in the morning.',
  },
  {
    id: 'serif',
    name: '阅读衬线',
    kind: 'builtin',
    sub: '纸面阅读的经典衬线体',
    sample: '雨声敲打着图书馆的旧玻璃窗，书脊背面的编号泛着柔和光泽。',
  },
  {
    id: 'sans',
    name: '无衬线',
    kind: 'builtin',
    sub: '清晰锐利，适合长时间高密度浏览',
    sample: '深夜的台灯下，纸页的微光沿着书架缓慢移动。',
  },
];

export const FOLLOW_APP = 'followApp';

const BUILTIN_IDS = new Set(BUILTIN_CHOICES.map((f) => f.id));
const CATALOG_CACHE_KEY = 'wk.fontCatalog.v1';
const FONT_FILE_ACCEPT = '.ttf,.otf,font/ttf,font/otf';
const SFNT_MAGIC = [0x00010000, 0x4f54544f, 0x74727565]; // TrueType / OTTO / 'true'
const TABLE_HEAD = 0x68656164;
const TABLE_CMAP = 0x636d6170;
const TABLE_MAXP = 0x6d617870;
const GLYPH_TABLES = [0x676c7966, 0x43464620, 0x43464632]; // glyf / CFF / CFF2

export class FontsError extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.name = 'FontsError';
    this.status = status;
    this.code = code;
  }
}

const catalogState = {
  fonts: [],
  at: 0,
  // 最近一次成功的 /api/fonts 对账时间：只有 >0 时才允许注入字体文件，
  // 避免 localStorage 里已失效的字体缓存直接触发 /file 404。
  validatedAt: 0,
  loading: false,
  error: null,
  source: 'empty', // 'empty' | 'cache' | 'network'
};

let catalogRequest = null;
const injectedFaces = new Map(); // family -> FontFace
const injectingFaces = new Map(); // family -> Promise<FontFace>
let lastRuntimeError = '';

/* ---------------- 基础工具 ---------------- */

function dispatch(name, detail) {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch {}
}

function cssQuote(name) {
  return `"${String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function normalizeChoiceValue(value) {
  return String(value == null ? '' : value).trim();
}

export function isBuiltinChoice(id) {
  return BUILTIN_IDS.has(normalizeChoiceValue(id));
}

export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = normalizeChoiceValue(raw.id);
  if (!id) return null;
  const custom = raw.custom === true || raw.custom === 'true' || id.startsWith('font_');
  const builtin = raw.builtin === true || raw.builtin === 'true';
  const downloaded = raw.downloaded === true || raw.downloaded === 'true' || raw.cached === true;
  const source = Array.isArray(raw.source) ? raw.source[0] : raw.source;
  return {
    id,
    name: normalizeChoiceValue(raw.name || raw.label || id) || id,
    family: normalizeChoiceValue(raw.family),
    source: normalizeChoiceValue(source),
    license: normalizeChoiceValue(raw.license || raw.licenseName),
    description: normalizeChoiceValue(raw.description),
    size: Math.max(0, Number(raw.size) || 0),
    builtin,
    custom,
    downloaded,
    // 目录项（服务端 builtin:true）与客户端内置字形是两类东西，这里显式区分
    kind: custom ? 'custom' : isBuiltinChoice(id) ? 'builtin' : 'catalog',
  };
}

function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const entry = normalizeEntry(raw);
    if (!entry || seen.has(entry.id) || isBuiltinChoice(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

function readCache() {
  if (typeof localStorage === 'undefined') return { fonts: [], at: 0 };
  try {
    const raw = JSON.parse(localStorage.getItem(CATALOG_CACHE_KEY) || 'null');
    if (!raw || !Array.isArray(raw.fonts)) return { fonts: [], at: 0 };
    return { fonts: normalizeList(raw.fonts), at: Number(raw.at) || 0 };
  } catch {
    return { fonts: [], at: 0 };
  }
}

function writeCache() {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ v: 1, at: catalogState.at, fonts: catalogState.fonts }));
  } catch {}
}

const cached = readCache();
catalogState.fonts = cached.fonts;
catalogState.at = cached.at;
if (cached.fonts.length) catalogState.source = 'cache';

/* ---------------- 目录加载 ---------------- */

function parseApiError(status, body, fallback) {
  const raw = body && (body.error || body.message);
  const message = typeof raw === 'string' ? raw : raw && typeof raw.message === 'string' ? raw.message : '';
  if (status === 404) {
    return new FontsError('字体服务暂不可用（接口未就绪）', { status });
  }
  if (status === 413) return new FontsError('字体文件过大，请选择 32 MiB 以内的字体', { status });
  if (status === 422) return new FontsError(message || '不是有效的 TTF / OTF 字体', { status });
  if (status >= 500) return new FontsError(message || '字体服务暂时不可用，请稍后重试', { status });
  return new FontsError(message || fallback, { status });
}

function readerSelectionValue(settings = getReaderSettings()) {
  const source = settings || {};
  return normalizeChoiceValue(source.fontFamily != null && source.fontFamily !== '' ? source.fontFamily : source.font);
}

/**
 * 用服务端最新目录对账选中态：
 * - 选中项不在服务端目录（或未下载）时回退（App→system，阅读器→followApp），
 *   避免 localStorage 里留下的“幽灵字体”继续被注入 / 请求文件；
 * - 目录缓存本身由 loadFontCatalog 整体替换，已不存在的 custom 不会留在缓存里。
 */
function reconcileFontSelections(fonts = catalogState.fonts) {
  const valid = new Set(fonts.filter((font) => font.custom || font.downloaded).map((font) => font.id));
  let appChanged = false;
  let readerChanged = false;

  const appPrefs = getAppPrefs() || {};
  const appChoice = normalizeChoiceValue(appPrefs.appearance && appPrefs.appearance.appFont) || 'system';
  if (!isBuiltinChoice(appChoice) && !valid.has(appChoice)) {
    saveAppPrefs({ appearance: { appFont: 'system' } });
    appChanged = true;
  }

  const rawReader = readerSelectionValue();
  if (rawReader && rawReader !== FOLLOW_APP && !isBuiltinChoice(rawReader) && !valid.has(rawReader)) {
    saveReaderSettings({ fontFamily: FOLLOW_APP, font: FOLLOW_APP });
    readerChanged = true;
  }

  if (appChanged) {
    try {
      applyAppFont();
    } catch {}
  }
  if (appChanged || readerChanged) {
    dispatch('wk:font-selection-reset', { appChanged, readerChanged, reason: 'reconcile' });
  }
  return { appChanged, readerChanged };
}

/* 字体文件 404 / 解析失败后的兜底：移除缓存项、回退选中态并静默对账一次 */
let failureRecovery = null;
function recoverFromFontFailure(entry) {
  if (!entry || !entry.id) return;
  catalogState.fonts = catalogState.fonts.filter((font) => font.id !== entry.id);
  writeCache();
  let appChanged = false;
  let readerChanged = false;
  if (appFontChoice() === entry.id) {
    saveAppPrefs({ appearance: { appFont: 'system' } });
    appChanged = true;
  }
  if (readerSelectionValue() === entry.id) {
    saveReaderSettings({ fontFamily: FOLLOW_APP, font: FOLLOW_APP });
    readerChanged = true;
  }
  if (appChanged || readerChanged) {
    try {
      applyAppFont();
    } catch {}
    dispatch('wk:font-selection-reset', { appChanged, readerChanged, reason: 'load-failed' });
  }
  if (!failureRecovery) {
    failureRecovery = reconcileFonts().finally(() => {
      failureRecovery = null;
    });
  }
}

let reconcileRequest = null;

/**
 * 启动对账：强制拉一次 /api/fonts，成功后才允许字体文件注入。
 * 失败时保留缓存用于展示，但不注入任何目录/导入字体，避免 404 噪音。
 */
export function reconcileFonts() {
  if (reconcileRequest) return reconcileRequest;
  reconcileRequest = loadFontCatalog({ force: true }).then(
    (fonts) => ({ ok: true, fonts }),
    (error) => ({ ok: false, error })
  );
  reconcileRequest.finally(() => {
    reconcileRequest = null;
  });
  return reconcileRequest;
}

/**
 * 拉取字体目录。内存/本地缓存命中时仍会再请求一次（force=true 时强制）。
 * 失败不会清掉已缓存列表，保证离线时已下载字体仍能解析 family。
 */
export function loadFontCatalog({ force = false } = {}) {
  if (typeof fetch !== 'function') return Promise.reject(new FontsError('当前环境不支持字体服务'));
  if (catalogRequest) return catalogRequest;
  catalogState.loading = true;
  const request = (async () => {
    let res;
    try {
      res = await fetch('/api/fonts', {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
    } catch {
      const error = new FontsError('无法连接字体服务，请检查网络后重试');
      catalogState.error = error;
      catalogState.loading = false;
      catalogRequest = null;
      dispatch('wk:fonts-changed', { error: error.message, fonts: catalogState.fonts });
      throw error;
    }
    let body = null;
    try {
      body = await res.json();
    } catch {}
    if (!res.ok) {
      const error = parseApiError(res.status, body, '字体目录读取失败');
      catalogState.error = error;
      catalogState.loading = false;
      catalogRequest = null;
      dispatch('wk:fonts-changed', { error: error.message, fonts: catalogState.fonts });
      throw error;
    }
    const fonts = normalizeList(Array.isArray(body) ? body : body && body.fonts);
    catalogState.fonts = fonts;
    catalogState.at = Date.now();
    // 对账成功后才允许注入字体文件（见 ensureFontFace / applyAppFont 的 validatedAt 守卫）
    catalogState.validatedAt = Date.now();
    catalogState.error = null;
    catalogState.loading = false;
    catalogState.source = 'network';
    catalogRequest = null;
    writeCache();
    reconcileFontSelections(fonts);
    publishDebugApi();
    dispatch('wk:fonts-changed', { fonts });
    return fonts;
  })();
  catalogRequest = request;
  // force 只是语义参数：并发请求始终合并，失败后下一次调用会重新发起
  return request;
}

export function getCatalogSync() {
  return catalogState.fonts;
}

export function getCatalogState() {
  return {
    fonts: catalogState.fonts.slice(),
    at: catalogState.at,
    validatedAt: catalogState.validatedAt,
    loading: catalogState.loading,
    error: catalogState.error ? catalogState.error.message : null,
    source: catalogState.source,
  };
}

export function invalidateCatalog() {
  catalogRequest = null;
}

export function findFont(id, list = catalogState.fonts) {
  const key = normalizeChoiceValue(id);
  return list.find((font) => font.id === key) || null;
}

export function getCatalogCacheKey() {
  return CATALOG_CACHE_KEY;
}

/* ---------------- family / CSS 栈 ---------------- */

function fallbackForEntry(entry) {
  const hay = `${entry?.name || ''} ${entry?.id || ''} ${entry?.description || ''}`;
  if (/黑|sans|gothic|marker|漫黑|圆|huninn|粉圆/i.test(hay)) return SANS_STACK;
  return SERIF_STACK;
}

/** 仅返回 family 名（不带引号），用于 FontFace 注册与显示。 */
export function familyOf(choice, list = catalogState.fonts) {
  const id = normalizeChoiceValue(choice);
  if (!id) return '';
  if (id === 'system' || id === 'sans' || id === 'serif') return '';
  const entry = findFont(id, list);
  if (entry && entry.family) return entry.family;
  if (id.startsWith('font_')) return `WenkuUser_${id}`;
  return '';
}

/** 解析为可直接写入 CSS font-family 的栈。 */
export function fontCssStack(choice, list = catalogState.fonts) {
  const id = normalizeChoiceValue(choice) || 'system';
  if (id === FOLLOW_APP) return fontCssStack(appFontChoice(), list);
  if (id === 'system') return SYSTEM_STACK;
  if (id === 'sans') return SANS_STACK;
  if (id === 'serif') return SERIF_STACK;
  const entry = findFont(id, list);
  const family = (entry && entry.family) || (id.startsWith('font_') ? `WenkuUser_${id}` : '');
  if (!family) return SYSTEM_STACK;
  return `${cssQuote(family)}, ${entry ? fallbackForEntry(entry) : SERIF_STACK}`;
}

export function appFontChoice() {
  const prefs = getAppPrefs();
  return normalizeChoiceValue(prefs && prefs.appearance && prefs.appearance.appFont) || 'system';
}

/** 阅读器正文字体选择：新键 fontFamily 优先，兼容旧键 font；followApp 解析成 App 选择。 */
export function readerFontChoice(settings = getReaderSettings()) {
  const s = settings || {};
  const raw = s.fontFamily != null && s.fontFamily !== '' ? s.fontFamily : s.font;
  const id = normalizeChoiceValue(raw) || 'serif';
  if (id === FOLLOW_APP) return appFontChoice();
  return id;
}

export function fontChoiceLabel(choice, list = catalogState.fonts) {
  const id = normalizeChoiceValue(choice);
  if (!id) return '系统默认';
  if (id === FOLLOW_APP) return '跟随 App';
  const builtin = BUILTIN_CHOICES.find((f) => f.id === id);
  if (builtin) return builtin.name;
  const entry = findFont(id, list);
  if (entry) return entry.name;
  if (id.startsWith('font_')) return '导入字体';
  return id;
}

export function readerFontLabel(settings = getReaderSettings()) {
  const s = settings || {};
  const raw = s.fontFamily != null && s.fontFamily !== '' ? s.fontFamily : s.font;
  if (normalizeChoiceValue(raw) === FOLLOW_APP) return '跟随 App';
  return fontChoiceLabel(readerFontChoice(s));
}

/** 阅读器正文字体栈（reader-engine 写入 --r-font-family）。 */
export function readerFontStack(settings = getReaderSettings(), list = catalogState.fonts) {
  return fontCssStack(readerFontChoice(settings), list);
}

export function fontChoiceSample(choice, list = catalogState.fonts) {
  const builtin = BUILTIN_CHOICES.find((f) => f.id === normalizeChoiceValue(choice));
  return builtin ? builtin.sample : '春日的光，落在书页上。字体预览 Aa 0123';
}

export function isChoiceAvailable(choice, list = catalogState.fonts) {
  const id = normalizeChoiceValue(choice);
  if (isBuiltinChoice(id) || id === FOLLOW_APP) return true;
  const entry = findFont(id, list);
  return !!entry && (entry.custom || entry.downloaded);
}

/**
 * 字体选项：内置 3 项（阅读器再加“跟随 App”）+ 已下载目录字体 + 已导入字体。
 * 未下载的目录字体不会出现在可选项里（下载失败更不会占位）。
 */
export function fontOptions({ reader = false, list = catalogState.fonts } = {}) {
  const out = [];
  if (reader) {
    out.push({
      id: FOLLOW_APP,
      name: '跟随 App',
      kind: 'follow',
      sub: `与界面字体保持一致（当前：${fontChoiceLabel(appFontChoice(), list)}）`,
    });
  }
  for (const font of BUILTIN_CHOICES) out.push({ ...font });
  for (const entry of list) {
    if (!(entry.custom || entry.downloaded)) continue;
    out.push({
      id: entry.id,
      name: entry.name,
      kind: entry.custom ? 'custom' : 'downloaded',
      sub: entry.custom ? '本地导入字体' : '已下载 · 可离线使用',
      entry,
    });
  }
  return out;
}

/* ---------------- FontFace 动态注入 ---------------- */

function faceFromEntry(entry) {
  return new Promise((resolve, reject) => {
    const family = entry.family || `WenkuUser_${entry.id}`;
    if (!family) {
      reject(new FontsError('字体缺少可用的 family 名称'));
      return;
    }
    fetch(`/api/fonts/${encodeURIComponent(entry.id)}/file`, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) {
          throw new FontsError(
            res.status === 404 ? '字体文件不存在，请重新下载或导入' : `字体文件读取失败（HTTP ${res.status}）`,
            { status: res.status }
          );
        }
        const buffer = await res.arrayBuffer();
        if (!buffer || buffer.byteLength < 12) throw new FontsError('字体文件不完整，请重试');
        const face = new FontFace(family, buffer, { style: 'normal', weight: 'normal', display: 'swap' });
        document.fonts.add(face);
        try {
          const loaded = await face.load();
          injectedFaces.set(family, loaded);
          resolve(loaded);
        } catch (err) {
          try {
            document.fonts.delete(face);
          } catch {}
          reject(new FontsError('字体文件无法解析，请更换字体后重试', { code: 'load-failed' }));
        }
      })
      .catch((err) => {
        reject(err instanceof FontsError ? err : new FontsError('字体文件读取失败，请检查网络后重试'));
      });
  });
}

/** 注入一个字体（按 family 去重；并发调用共享同一个 Promise）。 */
export function ensureFontFace(entry) {
  if (!entry) return Promise.reject(new FontsError('字体不存在'));
  if (typeof document === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return Promise.reject(new FontsError('当前浏览器不支持动态字体'));
  }
  if (!catalogState.validatedAt) {
    return Promise.reject(new FontsError('字体目录尚未与服务端核对，暂不加载', { code: 'unvalidated' }));
  }
  // 以服务端对账后的目录为准：缓存里已被删除的 custom 不再请求文件（避免 404）
  const verified = findFont(entry.id);
  if (!verified) {
    return Promise.reject(new FontsError('字体已不在服务端目录中', { code: 'missing' }));
  }
  const family = verified.family || familyOf(verified.id);
  if (!family) return Promise.reject(new FontsError('字体缺少可用的 family 名称'));
  const existing = injectedFaces.get(family);
  if (existing) return Promise.resolve(existing);
  const pending = injectingFaces.get(family);
  if (pending) return pending;
  const task = faceFromEntry(verified);
  injectingFaces.set(family, task);
  return task.then(
    (face) => {
      injectingFaces.delete(family);
      publishDebugApi();
      return face;
    },
    (err) => {
      injectingFaces.delete(family);
      lastRuntimeError = err && err.message ? err.message : String(err);
      // 404 / 解析失败：移除失效缓存并回退选中态，再静默对账一次
      if (err instanceof FontsError && (err.status === 404 || err.code === 'load-failed')) {
        recoverFromFontFailure(verified);
      }
      publishDebugApi();
      throw err;
    }
  );
}

/**
 * 按字体 id 确保已注入。
 * 注入前必须有一次成功的 /api/fonts 对账（本页内），且该 id 仍在服务端目录中，
 * 否则直接回退而不发 /file 请求——避免陈旧 localStorage 触发 404 控制台错误。
 */
export async function ensureFontFaceForChoice(choice, list = null) {
  const id = normalizeChoiceValue(choice) || appFontChoice();
  if (id === FOLLOW_APP) return ensureFontFaceForChoice(appFontChoice(), list);
  if (isBuiltinChoice(id)) return null;
  if (!catalogState.validatedAt) {
    // 先对账；失败则保持回退，不注入（list 参数只用于旧调用兼容，不再作为可信来源）
    await loadFontCatalog({ force: true });
  }
  const entry = findFont(id);
  if (!entry) throw new FontsError('字体不在服务端目录中，请重新导入或下载', { code: 'missing' });
  if (!entry.custom && !entry.downloaded) throw new FontsError('字体尚未下载，请先生成下载', { code: 'missing' });
  return ensureFontFace(entry);
}

export function injectedFontFaces() {
  return [...injectedFaces.entries()].map(([family, face]) => ({ family, status: face.status }));
}

/* ---------------- App 字体运行时 ---------------- */

/**
 * 把 appPrefs.appearance.appFont 应用到根 CSS 变量与关键选择器。
 * glass.js 的 applyVisualPrefs 也会写 --wk-ui（旧逻辑），因此这里同时
 * 把 --wk-ui 指向 --wk-app-font，并在 installAppFontRuntime 里挂后置钩子。
 */
export function applyAppFont() {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  const choice = appFontChoice();
  const stack = fontCssStack(choice);
  root.setAttribute('data-app-font-choice', choice);
  root.style.setProperty('--wk-app-font', stack);
  root.style.setProperty('--wk-ui', 'var(--wk-app-font)');
  if (!isBuiltinChoice(choice)) {
    if (catalogState.validatedAt) {
      ensureFontFaceForChoice(choice).catch((err) => {
        lastRuntimeError = err && err.message ? err.message : String(err);
      });
    } else {
      // 未对账前不注入任何目录/导入字体：先静默对账，成功后再按最新选择应用
      reconcileFonts().then((result) => {
        if (result.ok) {
          try {
            applyAppFont();
          } catch {}
        }
      });
    }
  }
  publishDebugApi();
  return { choice, stack };
}

let runtimeInstalled = false;

/**
 * 安装 App 字体运行时：接管 glass.js 的 applyVisualPrefs 后置应用，
 * 监听偏好变化，并预热目录（失败静默，页面顶部有独立错误态）。
 */
export function installAppFontRuntime() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (runtimeInstalled) {
    applyAppFont();
    return;
  }
  runtimeInstalled = true;

  const sync = () => {
    try {
      applyAppFont();
    } catch (err) {
      lastRuntimeError = err && err.message ? err.message : String(err);
    }
  };

  const hookVisualPrefs = () => {
    const prev = window.wkApplyVisualPrefs;
    if (!prev || prev.__wkFontHooked) {
      sync();
      return;
    }
    const patched = function patchedVisualPrefs(...args) {
      const result = prev.apply(this, args);
      sync();
      return result;
    };
    patched.__wkFontHooked = true;
    window.wkApplyVisualPrefs = patched;
    sync();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', hookVisualPrefs, { once: true });
  } else {
    hookVisualPrefs();
  }
  sync();
  window.addEventListener('wk:prefs-change', sync);
  window.addEventListener('wk:fonts-changed', sync);
  publishDebugApi();
  // 启动对账：拉真实目录、回退失效选择；成功后才允许注入字体文件
  reconcileFonts().then((result) => {
    if (result.ok) {
      try {
        applyAppFont();
      } catch {}
    }
  });
}

/* ---------------- 上传 / 删除 ---------------- */

function validateSfnt(buffer) {
  const view = new DataView(buffer);
  const size = buffer.byteLength;
  if (size < 12) return { ok: false, reason: '字体文件不完整' };
  const magic = view.getUint32(0);
  const count = view.getUint16(4);
  if (!SFNT_MAGIC.includes(magic)) return { ok: false, reason: '不是有效的 TTF / OTF 字体' };
  if (count < 1 || count > 4096 || 12 + count * 16 > size) {
    return { ok: false, reason: '字体文件目录损坏，不支持字体合集' };
  }
  const tags = new Set();
  for (let i = 0; i < count; i += 1) {
    // 表目录从 12 字节头之后开始：tag(4) / checksum(4) / offset(4) / length(4)
    const base = 12 + i * 16;
    const offset = view.getUint32(base + 8);
    const length = view.getUint32(base + 12);
    if (offset < 12 + count * 16 || offset + length > size) {
      return { ok: false, reason: '字体文件损坏，字形数据不完整' };
    }
    tags.add(view.getUint32(base));
  }
  if (!tags.has(TABLE_HEAD) || !tags.has(TABLE_CMAP) || !tags.has(TABLE_MAXP)) {
    return { ok: false, reason: '字体缺少必要的字形表' };
  }
  if (!GLYPH_TABLES.some((tag) => tags.has(tag))) {
    return { ok: false, reason: '字体缺少必要的字形数据' };
  }
  return { ok: true };
}

export function fontFileExtension(name) {
  return (
    String(name || '')
      .split('.')
      .pop() || ''
  ).toLowerCase();
}

export function fontFileAccept() {
  return FONT_FILE_ACCEPT;
}

/**
 * 上传真实字体文件（原始字节）。先本地校验 SFNT 头再传，服务端 422 作为第二道校验。
 * @param {File|Blob} file
 * @param {{onStage?: (stage: string) => void}} options
 */
export async function uploadFontFile(file, { onStage } = {}) {
  if (!file) throw new FontsError('请选择字体文件');
  const name = String(file.name || '').trim() || 'font.ttf';
  const ext = fontFileExtension(name);
  if (ext !== 'ttf' && ext !== 'otf') throw new FontsError('请选择 TTF 或 OTF 字体');
  if (!file.size) throw new FontsError('字体文件为空');
  if (file.size > MAX_FONT_BYTES) throw new FontsError('字体文件需要在 32 MiB 以内');
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new FontsError('读取字体文件失败，请重试');
  }
  const check = validateSfnt(buffer);
  if (!check.ok) throw new FontsError(check.reason);
  onStage?.('uploading');
  let res;
  try {
    res = await fetch(`/api/fonts?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': ext === 'otf' ? 'font/otf' : 'font/ttf' },
      body: buffer,
    });
  } catch {
    throw new FontsError('无法连接字体服务，请检查网络后重试');
  }
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok) throw parseApiError(res.status, body, '字体导入失败，请重试');
  const raw = (body && (body.font || body.entry)) || body || {};
  const entry = normalizeEntry({
    ...raw,
    name: raw.name || name.replace(/\.[^.]+$/, ''),
    custom: true,
    builtin: false,
    downloaded: false,
    source: 'upload',
  });
  if (!entry) throw new FontsError('字体导入失败：服务端未返回字体信息');
  onStage?.('refreshing');
  const list = await loadFontCatalog({ force: true }).catch(() => catalogState.fonts);
  const merged = findFont(entry.id, list) || entry;
  ensureFontFace(merged).catch(() => {});
  return merged;
}

/** 删除字体；目录项只清缓存（列表仍在，downloaded 变 false），上传项彻底删除。 */
export async function deleteFont(id) {
  const key = normalizeChoiceValue(id);
  if (!key) throw new FontsError('字体不存在');
  if (isBuiltinChoice(key) || key === FOLLOW_APP) throw new FontsError('内置字体不能删除');
  let res;
  try {
    res = await fetch(`/api/fonts/${encodeURIComponent(key)}`, { method: 'DELETE', cache: 'no-store' });
  } catch {
    throw new FontsError('无法连接字体服务，请检查网络后重试');
  }
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok) throw parseApiError(res.status, body, '删除字体失败，请重试');
  // 先摘掉内存目录项，阻断删除耗时窗口内的重复注入
  catalogState.fonts = catalogState.fonts.filter((font) => font.id !== key);
  writeCache();
  for (const [family, face] of [...injectedFaces.entries()]) {
    if (family === `WenkuUser_${key}` || family === `WenkuFont_${key}`) {
      try {
        document.fonts.delete(face);
      } catch {}
      injectedFaces.delete(family);
    }
  }
  const list = await loadFontCatalog({ force: true }).catch(() => catalogState.fonts);
  dispatch('wk:fonts-changed', { fonts: list });
  return body || { ok: true };
}

/* ---------------- 目录字体下载（一次性响应 + 阶段文案） ---------------- */

/**
 * 目录字体下载。服务端整包下载+校验完成后才返回（最长约 60s），
 * 因此前端只暴露阶段（downloading / validating / 完成），不做假进度条。
 * @returns {Promise<object|null>} 下载后的目录项
 */
export async function downloadCatalogFont(id, { onStage } = {}) {
  const key = normalizeChoiceValue(id);
  if (!key) throw new FontsError('字体不存在');
  const entry = findFont(key);
  if (!entry) throw new FontsError('这款字体不在下载目录中');
  if (entry.downloaded) return entry;
  onStage?.('downloading');
  let res;
  try {
    res = await fetch(`/api/fonts/catalog/${encodeURIComponent(key)}/download`, {
      method: 'POST',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
  } catch {
    throw new FontsError('无法连接字体服务，请检查网络后重试');
  }
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok) throw parseApiError(res.status, body, '字体下载未完成，请稍后重试');
  if (!body || body.error) {
    throw new FontsError(typeof body?.error === 'string' ? body.error : '字体下载未完成，请稍后重试');
  }
  onStage?.('validating');
  const list = await loadFontCatalog({ force: true }).catch(() => catalogState.fonts);
  const fresh = findFont(key, list) || (body.font ? normalizeEntry(body.font) : null);
  if (!fresh) throw new FontsError('字体下载后未出现在字体目录中，请重试');
  if (!fresh.downloaded) throw new FontsError('字体下载未完成，请稍后重试');
  return fresh;
}

/* ---------------- 调试接口（验收脚本读取 FontFace 状态） ---------------- */

function publishDebugApi() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const api = window.__wkFonts || {};
  api.state = () => ({
    catalogCount: catalogState.fonts.length,
    catalogAt: catalogState.at,
    validatedAt: catalogState.validatedAt,
    catalogSource: catalogState.source,
    catalogError: catalogState.error ? catalogState.error.message : null,
    loading: catalogState.loading,
    appChoice: appFontChoice(),
    appStack: document.documentElement.style.getPropertyValue('--wk-app-font').trim(),
    uiStack: document.documentElement.style.getPropertyValue('--wk-ui').trim(),
    readerChoice: readerFontChoice(),
    readerStack: fontCssStack(readerFontChoice()),
    injected: injectedFontFaces(),
    faces: [...document.fonts].map((face) => ({ family: face.family, status: face.status })),
    lastError: lastRuntimeError,
  });
  api.reload = (force = true) => loadFontCatalog({ force }).then((fonts) => fonts.length);
  api.reconcile = () =>
    reconcileFonts().then((result) => ({ ok: result.ok, count: result.fonts ? result.fonts.length : 0 }));
  api.ensure = (id) => ensureFontFaceForChoice(id).then((face) => (face ? face.status : 'builtin'));
  api.apply = () => applyAppFont();
  api.catalog = () => catalogState.fonts.map((font) => ({ ...font }));
  api.options = (reader = false) => fontOptions({ reader }).map((opt) => ({ ...opt }));
  window.__wkFonts = api;
}
