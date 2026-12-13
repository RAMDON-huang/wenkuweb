/**
 * cloud-ui.js — D-3 UI：设置页「云同步」子页 + 管理员 / WebDAV / S3 面板
 *
 * 约束：
 *   - 只做 UI 与路由壳，网络全部走 window.wkCloud（cloud-sync.js 暴露的客户端库）；
 *   - 不动 pages.js / reader*.js / app.css；样式只在本文件注入 <style>；
 *   - 失败一律把服务端 {error} 显示在对应卡片的行内错误区，不只 toast。
 *
 * 路由：设置 hub → 「云同步」入口 → openCloudSettings()；
 *       URL 记为 #settings/cloud。pages.js 不认识该路由，所以本文件在设置页之上
 *       叠加一层 .subpage（与 settings/xxx 子页同构），返回时移除并还原 hash。
 */

import { hydrateArchiveIcons } from './archive-icons.js';
import { playSubpageEnter, playSubpageExit } from './motion.js';
import { localDB, readImportOptions } from './local-db.js';

const CLOUD_ROUTE = 'settings/cloud';
const PREV_HASH_FALLBACK = '#settings';
const ALLOWED_IMPORT_EXT = new Set([
  'epub',
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'zip',
  'pdf',
  'docx',
]);

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------------ */
/* 样式（只由本文件注入，覆盖 cloud 子页；不改 app.css）               */
/* ------------------------------------------------------------------ */

const STYLE_ID = 'wk-cloud-ui-style';

const STYLE_TEXT = `
.wk-cloud-page .wk-cloud-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(176px,1fr));gap:10px 12px;}
.wk-cloud-page .wk-cloud-field{display:flex;flex-direction:column;gap:5px;font-size:11px;line-height:1.3;color:var(--wk-on-surface-variant);min-width:0;}
.wk-cloud-page .wk-cloud-input{width:100%;box-sizing:border-box;height:34px;padding:0 10px;border-radius:4px;border:0.7px solid var(--wk-outline-variant);background:var(--wk-surface);color:var(--wk-on-surface);font-size:13px;outline:none;}
.wk-cloud-page .wk-cloud-input:focus{border-color:var(--wk-primary);}
.wk-cloud-page .wk-cloud-input:disabled{opacity:.55;}
.wk-cloud-page .wk-cloud-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.wk-cloud-page .wk-cloud-row .wk-cloud-input{flex:1 1 160px;min-width:140px;}
.wk-cloud-page .wk-cloud-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.wk-cloud-page .wk-cloud-check{display:flex;align-items:center;gap:8px;font-size:12px;line-height:1.45;color:var(--wk-on-surface-variant);}
.wk-cloud-page .wk-cloud-check input[type="checkbox"]{accent-color:var(--wk-primary);flex:0 0 auto;}
.wk-cloud-page .wk-cloud-hint{margin:0;font-size:11.5px;line-height:1.55;color:var(--wk-on-surface-variant);}
.wk-cloud-page .wk-cloud-status{font-size:12px;line-height:1.45;color:var(--wk-on-surface-variant);white-space:pre-wrap;}
.wk-cloud-page .wk-cloud-status.is-ok{color:var(--wk-primary);}
.wk-cloud-page .wk-cloud-status.is-error{color:#b8322f;}
.wk-cloud-page .wk-cloud-error{padding:8px 10px;border-radius:4px;border:0.7px solid rgba(184,50,47,.35);background:rgba(184,50,47,.07);color:#b8322f;font-size:12.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word;}
.wk-cloud-page .wk-cloud-note{padding:10px;border-radius:4px;border:0.7px solid var(--wk-outline-variant);background:color-mix(in srgb, var(--wk-primary-container) 38%, var(--wk-surface));color:var(--wk-on-surface);font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;}
.wk-cloud-page .wk-cloud-note code,.wk-cloud-page .wk-cloud-key{font-family:var(--wk-mono);font-size:11px;word-break:break-all;}
.wk-cloud-page .wk-cloud-progress{height:4px;border-radius:2px;background:rgba(0,0,0,.09);overflow:hidden;}
.wk-cloud-page .wk-cloud-progress>i{display:block;height:100%;width:0%;background:var(--wk-primary);transition:width 160ms linear;}
.wk-cloud-page .wk-cloud-list{display:flex;flex-direction:column;gap:6px;}
.wk-cloud-page .wk-cloud-entry{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:4px;border:0.7px solid var(--wk-outline-variant);background:var(--wk-surface);min-width:0;}
.wk-cloud-page .wk-cloud-entry--dir{cursor:pointer;}
.wk-cloud-page .wk-cloud-entry--dir:active{transform:scale(.995);}
.wk-cloud-page .wk-cloud-entry__icon{flex:0 0 auto;width:18px;height:18px;color:var(--wk-on-surface-variant);display:inline-flex;align-items:center;justify-content:center;}
.wk-cloud-page .wk-cloud-entry__icon svg{width:18px;height:18px;}
.wk-cloud-page .wk-cloud-entry__copy{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px;}
.wk-cloud-page .wk-cloud-entry__name{font-size:13px;line-height:1.3;color:var(--wk-on-surface);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.wk-cloud-page .wk-cloud-entry__meta{font-size:11px;line-height:1.3;color:var(--wk-on-surface-variant);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.wk-cloud-page .wk-cloud-entry__action{flex:0 0 auto;font-size:11px;color:var(--wk-on-surface-variant);}
.wk-cloud-page .wk-cloud-empty{font-size:12px;color:var(--wk-on-surface-variant);padding:4px 0;margin:0;}
.wk-cloud-page .wk-cloud-confirm{display:flex;flex-direction:column;gap:9px;padding:10px;border-radius:4px;border:0.7px solid rgba(184,50,47,.4);background:rgba(184,50,47,.06);color:var(--wk-on-surface);font-size:12.5px;line-height:1.6;}
.wk-cloud-page .wk-cloud-confirm p{margin:0;}
.wk-cloud-page .wk-cloud-restart{padding:10px 11px;border-radius:4px;border:0.7px solid #b8322f;background:rgba(184,50,47,.1);color:#8f2420;font-size:13px;font-weight:600;line-height:1.6;white-space:pre-wrap;}
.wk-cloud-page .wk-glass-text-btn:disabled{opacity:.45;pointer-events:none;cursor:not-allowed;}
.wk-cloud-page .wk-cloud-section-title{font-size:13px;font-weight:600;color:var(--wk-on-surface);margin:2px 0 0;}
.wk-cloud-page .wk-cloud-browse-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.wk-cloud-page .wk-cloud-browse-head .wk-cloud-input{flex:1 1 200px;}
.wk-cloud-page .wk-cloud-s3-list{display:flex;flex-direction:column;gap:5px;max-height:300px;overflow:auto;overscroll-behavior:contain;}
.wk-cloud-page .wk-cloud-s3-row{display:flex;align-items:center;gap:9px;padding:7px 9px;border-radius:4px;border:0.7px solid var(--wk-outline-variant);background:var(--wk-surface);min-width:0;font-size:12px;}
.wk-cloud-page .wk-cloud-s3-row input[type="checkbox"]{accent-color:var(--wk-primary);flex:0 0 auto;}
.wk-cloud-page .wk-cloud-s3-row__key{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--wk-mono);font-size:11px;}
.wk-cloud-page .wk-cloud-s3-row__meta{flex:0 0 auto;font-size:10.5px;color:var(--wk-on-surface-variant);font-variant-numeric:tabular-nums;}
.wk-cloud-page .wk-cloud-s3-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px;}
.wk-cloud-page .wk-cloud-hit{outline:2px solid var(--wk-primary);outline-offset:3px;transition:outline-color .3s ease;}
@media (max-width:520px){
  .wk-cloud-page .wk-cloud-grid{grid-template-columns:1fr 1fr;}
  .wk-cloud-page .wk-cloud-field--wide{grid-column:1 / -1;}
}
`;

function ensureStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLE_TEXT;
  document.head.appendChild(style);
}

ensureStyle();

/* ------------------------------------------------------------------ */
/* 客户端库：优先用已存在的 window.wkCloud，否则动态载入 cloud-sync.js  */
/* ------------------------------------------------------------------ */

let cloudLoadPromise = null;

async function loadCloud() {
  if (typeof window === 'undefined') throw new Error('当前环境没有 window');
  if (window.wkCloud) return window.wkCloud;
  if (!cloudLoadPromise) {
    cloudLoadPromise = import('./cloud-sync.js')
      .then((mod) => {
        const instance = mod?.cloudSync || mod?.default || null;
        if (instance && !window.wkCloud) window.wkCloud = instance;
        if (!window.wkCloud) throw new Error('cloud-sync.js 未导出客户端实例');
        return window.wkCloud;
      })
      .catch((error) => {
        cloudLoadPromise = null;
        throw new Error(`云同步客户端未加载：${error?.message || error}`);
      });
  }
  return cloudLoadPromise;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function shortDate(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return text.slice(0, 24);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}`;
}

function extensionOf(name) {
  const base = String(name || '').replace(/\\/g, '/').split('/').pop() || '';
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

/** 统一把 CloudSyncError / 网络错误 / 断言错误转成行内文案 */
function describeError(error) {
  const status = Number(error?.status) || 0;
  const message = String(error?.error || error?.message || error || '未知错误');
  const parts = [];
  if (status > 0) parts.push(`服务端返回 ${status}`);
  parts.push(message);
  let text = parts.join('：');
  if (Number.isFinite(error?.retryAfter) && error.retryAfter > 0) {
    text += `（约 ${Math.ceil(error.retryAfter)} 秒后重试）`;
  }
  return text;
}

function setError(host, error) {
  const box = host.querySelector('[data-cloud-error]');
  if (!box) return;
  if (!error) {
    box.textContent = '';
    box.hidden = true;
    return;
  }
  box.textContent = typeof error === 'string' ? error : describeError(error);
  box.hidden = false;
}

function setStatus(host, text, kind = '') {
  const el = host.querySelector('[data-cloud-status]');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-ok', kind === 'ok');
  el.classList.toggle('is-error', kind === 'error');
}

function setProgress(host, percent) {
  const bar = host.querySelector('[data-cloud-progress]');
  if (!bar) return;
  const value = Number(percent);
  if (!Number.isFinite(value)) {
    bar.hidden = false;
    const fill = bar.querySelector('i');
    if (fill) fill.style.width = '35%';
    return;
  }
  bar.hidden = false;
  const fill = bar.querySelector('i');
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, value))}%`;
}

function hideProgress(host) {
  const bar = host.querySelector('[data-cloud-progress]');
  if (!bar) return;
  bar.hidden = true;
  const fill = bar.querySelector('i');
  if (fill) fill.style.width = '0%';
}

function progressText(detail) {
  const stage = detail?.stage || '';
  const loaded = Number(detail?.loaded) || 0;
  const total = Number.isFinite(detail?.total) ? Number(detail.total) : null;
  const percent = Number.isFinite(detail?.percent) ? ` · ${detail.percent}%` : '';
  if (stage === 'fetch') {
    return total && total > 0
      ? `下载中 ${formatSize(loaded)} / ${formatSize(total)}${percent}`
      : `下载中 ${formatSize(loaded)}${percent}`;
  }
  if (stage === 'upload') return `写入书库${percent}`;
  if (stage === 'start') return '准备中…';
  if (stage === 'done') return '已完成';
  return stage ? `处理中（${stage}）` : '处理中…';
}

/* ------------------------------------------------------------------ */
/* 页面壳                                                              */
/* ------------------------------------------------------------------ */

/** @type {HTMLElement|null} */
let pageEl = null;
let previousHash = PREV_HASH_FALLBACK;
/** @type {{admin:boolean, via:string|null, tokenConfigured:boolean}} */
let adminState = { admin: false, via: null, tokenConfigured: false };
let adminLoaded = false;
/** @type {Array<object>} */
let davEntries = [];
let davBusy = false;
let restorePreview = null;
let restoreBusy = false;
/** S3 单本浏览状态：source = server | browser，失败时 browser 直连兜底。 */
let s3Objects = [];
let s3ObjectsSource = '';
let s3ListPrefix = '';
let s3ListNextToken = '';
let s3ListBusy = false;
let s3ServerListSupport = null; // null 未探测 / true 可用 / false 不可用

const isCloudRoute = () => typeof location !== 'undefined' && location.hash === `#${CLOUD_ROUTE}`;

/** 从 loopback 打开站点时（本机自托管 / 隔离自测），默认允许本机+内网地址；
 *  经局域网 IP / 公网域名访问时默认关闭，保持服务端 SSRF 白名单的保守默认。 */
function defaultAllowPrivate() {
  try {
    const host = String(location.hostname || '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function pageMarkup() {
  return `
    <header class="archive-header-bar">
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-cloud-back data-arch-icon="chev-l" aria-label="返回">
        <svg><use href="#i-chev-l"/></svg>
      </button>
      <div class="archive-header-bar__copy">
        <h1 class="archive-route-title">云同步</h1>
        <span class="archive-code">SYSTEM / CLOUD</span>
      </div>
      <div style="min-width:40px;display:flex;justify-content:flex-end;"></div>
    </header>
    <div class="subpage-body">
      <div class="settings-stack">

        <div class="wk-panel settings-card archive-registration" data-cloud-admin-card>
          <div class="wk-sheet-subhead">管理员会话 / ADMIN</div>
          <div class="wk-cloud-status" data-cloud-admin-state>状态：检查中…</div>
          <div class="wk-cloud-row">
            <input class="wk-cloud-input" data-cloud-field="token" type="password" autocomplete="off" spellcheck="false" placeholder="ADMIN_TOKEN">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-cloud-action="login">登录</button>
            <button class="wk-glass-text-btn" data-cloud-action="logout" hidden>退出</button>
          </div>
          <p class="wk-cloud-hint" data-cloud-admin-hint></p>
          <div class="wk-cloud-error" data-cloud-error hidden></div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">WEBDAV / 网盘</div>
          <div class="wk-cloud-grid">
            <label class="wk-cloud-field wk-cloud-field--wide"><span>服务器地址</span>
              <input class="wk-cloud-input" data-cloud-field="davUrl" placeholder="https://dav.example.com/remote.php/dav/files/me/" autocomplete="off" spellcheck="false">
            </label>
            <label class="wk-cloud-field"><span>账号（可选）</span>
              <input class="wk-cloud-input" data-cloud-field="davUser" autocomplete="off" spellcheck="false">
            </label>
            <label class="wk-cloud-field"><span>密码（可选）</span>
              <input class="wk-cloud-input" data-cloud-field="davPass" type="password" autocomplete="off">
            </label>
            <label class="wk-cloud-field"><span>子目录（可选）</span>
              <input class="wk-cloud-input" data-cloud-field="davPath" placeholder="留空浏览根目录" autocomplete="off" spellcheck="false">
            </label>
          </div>
          <label class="wk-cloud-check">
            <input type="checkbox" data-cloud-field="davPrivate"${defaultAllowPrivate() ? ' checked' : ''}> 允许访问本机 / 内网地址（自建 NAS 需要，仅管理员可用）
          </label>
          <div class="wk-cloud-actions">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-cloud-action="dav-list" data-admin-only>浏览目录</button>
            <span class="wk-cloud-status" data-cloud-status></span>
          </div>
          <div class="wk-cloud-progress" data-cloud-progress hidden><i></i></div>
          <div class="wk-cloud-error" data-cloud-error hidden></div>
          <div class="wk-cloud-list" data-cloud-dav-list></div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">S3 / 对象存储</div>
          <div class="wk-cloud-grid">
            <label class="wk-cloud-field wk-cloud-field--wide"><span>Endpoint</span>
              <input class="wk-cloud-input" data-cloud-field="s3Endpoint" placeholder="https://s3.example.com" autocomplete="off" spellcheck="false">
            </label>
            <label class="wk-cloud-field"><span>Bucket</span>
              <input class="wk-cloud-input" data-cloud-field="s3Bucket" autocomplete="off" spellcheck="false">
            </label>
            <label class="wk-cloud-field"><span>Region</span>
              <input class="wk-cloud-input" data-cloud-field="s3Region" placeholder="us-east-1" autocomplete="off" spellcheck="false">
            </label>
            <label class="wk-cloud-field"><span>Access Key</span>
              <input class="wk-cloud-input" data-cloud-field="s3Ak" autocomplete="off" spellcheck="false">
            </label>
            <label class="wk-cloud-field"><span>Secret Key</span>
              <input class="wk-cloud-input" data-cloud-field="s3Sk" type="password" autocomplete="off">
            </label>
            <label class="wk-cloud-field"><span>前缀 Prefix（可选）</span>
              <input class="wk-cloud-input" data-cloud-field="s3Prefix" placeholder="wenkuweb" autocomplete="off" spellcheck="false">
            </label>
          </div>
          <label class="wk-cloud-check">
            <input type="checkbox" data-cloud-field="s3Private"${defaultAllowPrivate() ? ' checked' : ''}> 允许访问本机 / 内网地址（自建 MinIO 需要，仅管理员可用）
          </label>
          <div class="wk-cloud-actions">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-cloud-action="s3-backup" data-admin-only>备份到 S3</button>
            <span class="wk-cloud-status" data-cloud-status></span>
          </div>
          <div class="wk-cloud-progress" data-cloud-progress hidden><i></i></div>
          <div class="wk-cloud-error" data-cloud-error hidden></div>
          <div class="wk-cloud-note" data-cloud-backup-result hidden></div>

          <div class="wk-sheet-divider" data-cloud-s3-browse></div>
          <div class="wk-cloud-section-title">浏览对象并导入</div>
          <label class="wk-cloud-field wk-cloud-field--wide" style="margin-top:6px;"><span>前缀 Prefix（留空浏览根目录）</span>
            <input class="wk-cloud-input" data-cloud-field="s3BrowsePrefix" placeholder="books/2026/" autocomplete="off" spellcheck="false">
          </label>
          <div class="wk-cloud-actions">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-cloud-action="s3-list">浏览对象</button>
            <span class="wk-cloud-status" data-cloud-s3-status></span>
          </div>
          <div class="wk-cloud-error" data-cloud-s3-error hidden></div>
          <div class="wk-cloud-list" data-cloud-s3-list></div>
          <div class="wk-cloud-s3-tools" data-cloud-s3-tools hidden>
            <label class="wk-cloud-check"><input type="checkbox" data-cloud-s3-selectall> 全选</label>
            <span class="wk-cloud-status" data-cloud-s3-count></span>
            <span style="flex:1 1 auto;"></span>
            <label class="wk-cloud-check"><input type="checkbox" data-cloud-field="s3Public" checked> 导入公共书库（取消则导入本机私有书库）</label>
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-cloud-action="s3-import-selected">导入选中</button>
            <button class="wk-glass-text-btn" data-cloud-action="s3-more" hidden>加载更多</button>
          </div>
          <p class="wk-cloud-hint">对象存储单本浏览：管理员优先走服务端 <code>/api/cloud/s3/list</code> 代理；未提供时自动尝试浏览器直连（需要 Bucket 允许 CORS）。普通读者只导入到本机 IndexedDB，不写公共库。</p>

          <div class="wk-sheet-divider"></div>
          <div class="wk-cloud-section-title">从 S3 恢复</div>
          <label class="wk-cloud-field"><span>备份对象 Key</span>
            <input class="wk-cloud-input" data-cloud-field="s3Key" placeholder="先备份会自动填入；也可粘贴已有备份 key" autocomplete="off" spellcheck="false">
          </label>
          <div class="wk-cloud-actions">
            <button class="wk-glass-text-btn" data-cloud-action="s3-preview" data-admin-only>预览备份（不改书库）</button>
            <button class="wk-glass-text-btn wk-glass-text-btn--danger" data-cloud-action="s3-apply" data-admin-only disabled>应用恢复（覆盖书库）</button>
            <span class="wk-cloud-status" data-cloud-status></span>
          </div>
          <div class="wk-cloud-progress" data-cloud-progress hidden><i></i></div>
          <div class="wk-cloud-error" data-cloud-error hidden></div>
          <div class="wk-cloud-note" data-cloud-restore-info hidden></div>
          <div class="wk-cloud-confirm" data-cloud-confirm hidden>
            <p data-cloud-confirm-text>即将用该备份覆盖当前书库，覆盖后无法撤销。确认继续？</p>
            <div class="wk-cloud-actions">
              <button class="wk-glass-text-btn wk-glass-text-btn--danger" data-cloud-action="s3-apply-confirm">确认应用恢复</button>
              <button class="wk-glass-text-btn" data-cloud-action="s3-apply-cancel">取消</button>
            </div>
          </div>
          <div class="wk-cloud-restart" data-cloud-restart hidden></div>
        </div>

      </div>
    </div>
  `;
}

function q(field) {
  return pageEl?.querySelector(`[data-cloud-field="${field}"]`) || null;
}

function fieldValue(field) {
  const el = q(field);
  return el && typeof el.value === 'string' ? el.value : '';
}

function fieldChecked(field) {
  const el = q(field);
  return !!(el && el.checked);
}

function readDavConfig() {
  return {
    url: fieldValue('davUrl').trim(),
    username: fieldValue('davUser'),
    password: fieldValue('davPass'),
    path: fieldValue('davPath').trim(),
    allowPrivate: fieldChecked('davPrivate'),
  };
}

function readS3Config() {
  return {
    endpoint: fieldValue('s3Endpoint').trim(),
    bucket: fieldValue('s3Bucket').trim(),
    region: fieldValue('s3Region').trim() || undefined,
    accessKey: fieldValue('s3Ak').trim(),
    secretKey: fieldValue('s3Sk'),
    prefix: fieldValue('s3Prefix').trim(),
    allowPrivate: fieldChecked('s3Private'),
  };
}

function validateDavConfig(config) {
  if (!config.url) return '请填写 WebDAV 服务器地址';
  if (!/^https?:\/\//i.test(config.url)) return 'WebDAV 地址需以 http:// 或 https:// 开头';
  return '';
}

function validateS3Config(config) {
  if (!config.endpoint) return '请填写 S3 Endpoint';
  if (!/^https?:\/\//i.test(config.endpoint)) return 'S3 Endpoint 需以 http:// 或 https:// 开头';
  if (!config.bucket) return '请填写 Bucket';
  if (!config.accessKey) return '请填写 Access Key';
  if (!config.secretKey) return '请填写 Secret Key';
  return '';
}

/* ------------------------------- 管理员 ------------------------------- */

function paintAdmin() {
  if (!pageEl) return;
  const logged = !!adminState.admin;
  const stateEl = pageEl.querySelector('[data-cloud-admin-state]');
  if (stateEl) {
    const via =
      adminState.via === 'loopback' ? '本机 loopback 直通' : adminState.via === 'session' ? '管理员会话' : '';
    stateEl.textContent = logged ? `状态：已登录${via ? `（${via}）` : ''}` : '状态：未登录';
    stateEl.classList.toggle('is-ok', logged);
    stateEl.classList.toggle('is-error', !logged && adminLoaded);
  }
  const hint = pageEl.querySelector('[data-cloud-admin-hint]');
  if (hint) {
    if (logged) {
      hint.textContent = '写操作（浏览 / 导入 / 备份 / 恢复）已解锁。Cookie 由服务端 HttpOnly 下发，退出后立即失效。';
    } else if (!adminLoaded) {
      hint.textContent = '正在检查管理员会话…';
    } else if (adminState.tokenConfigured) {
      hint.textContent = '输入服务端启动时的 ADMIN_TOKEN 登录后，才能浏览网盘、导入书籍与备份 / 恢复。';
    } else {
      hint.textContent =
        '服务端未设置 ADMIN_TOKEN：只有本机 loopback 可直接写；公网 / 局域网访问需设置 ADMIN_TOKEN 后在此登录。';
    }
  }
  const token = q('token');
  const login = pageEl.querySelector('[data-cloud-action="login"]');
  const logout = pageEl.querySelector('[data-cloud-action="logout"]');
  if (token) token.disabled = logged;
  if (login) login.disabled = logged;
  if (logout) logout.hidden = !logged;

  pageEl.querySelectorAll('[data-admin-only]').forEach((button) => {
    button.disabled = !logged;
  });
  const publicBox = pageEl.querySelector('[data-cloud-field="s3Public"]');
  if (publicBox) {
    publicBox.disabled = !logged;
    if (!logged) publicBox.checked = false;
  }
  // 恢复应用按钮必须先预览成功，paintAdmin 之后再按预览状态收一次。
  syncApplyButton();
}

function syncApplyButton() {
  if (!pageEl) return;
  const apply = pageEl.querySelector('[data-cloud-action="s3-apply"]');
  if (!apply) return;
  apply.disabled = !adminState.admin || !restorePreview || restoreBusy;
}

function adminCard() {
  return pageEl?.querySelector('[data-cloud-admin-card]') || pageEl;
}

async function refreshAdmin({ quiet = false } = {}) {
  if (!pageEl) return;
  try {
    const client = await loadCloud();
    const snapshot = await client.adminStatus();
    adminState = {
      admin: !!(snapshot && snapshot.admin),
      via: snapshot && typeof snapshot.via === 'string' ? snapshot.via : null,
      tokenConfigured: !!(snapshot && snapshot.tokenConfigured),
    };
    adminLoaded = true;
    if (!quiet) setError(adminCard(), null);
    paintAdmin();
    renderDavList();
  } catch (error) {
    adminLoaded = true;
    adminState = { admin: false, via: null, tokenConfigured: adminState.tokenConfigured };
    paintAdmin();
    renderDavList();
    setError(adminCard(), error);
  }
}

async function handleAdminLogin() {
  if (!pageEl) return;
  const tokenEl = q('token');
  const token = tokenEl ? tokenEl.value.trim() : '';
  const button = pageEl.querySelector('[data-cloud-action="login"]');
  setError(adminCard(), null);
  if (!token) {
    setError(adminCard(), '请输入 ADMIN_TOKEN');
    tokenEl?.focus?.();
    return;
  }
  if (button) button.disabled = true;
  const stateEl = pageEl.querySelector('[data-cloud-admin-state]');
  if (stateEl) stateEl.textContent = '状态：正在登录…';
  try {
    const client = await loadCloud();
    await client.adminLogin(token);
    adminState = { admin: true, via: 'session', tokenConfigured: true };
    adminLoaded = true;
    if (tokenEl) tokenEl.value = '';
    paintAdmin();
    renderDavList();
    setError(adminCard(), null);
  } catch (error) {
    setError(adminCard(), error);
    await refreshAdmin({ quiet: true });
  } finally {
    if (button) button.disabled = !!adminState.admin;
  }
}

async function handleAdminLogout() {
  if (!pageEl) return;
  const button = pageEl.querySelector('[data-cloud-action="logout"]');
  if (button) button.disabled = true;
  try {
    const client = await loadCloud();
    await client.adminLogout();
  } catch (error) {
    setError(adminCard(), error);
  } finally {
    adminState = { admin: false, via: null, tokenConfigured: adminState.tokenConfigured };
    paintAdmin();
    renderDavList();
    restorePreview = null;
    paintRestoreState();
    if (button) button.disabled = false;
  }
}

/* ------------------------------- WebDAV ------------------------------- */

function davStatus(text, kind = '') {
  const card = pageEl?.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel');
  if (card) setStatus(card, text, kind);
}

function davError(error) {
  const card = pageEl?.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel');
  if (card) setError(card, error);
}

function davProgress(detail) {
  const card = pageEl?.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel');
  if (!card) return;
  setProgress(card, detail?.percent);
  davStatus(progressText(detail));
}

function hideDavProgress() {
  const card = pageEl?.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel');
  if (card) hideProgress(card);
}

function renderDavList() {
  const host = pageEl?.querySelector('[data-cloud-dav-list]');
  if (!host) return;
  if (!davEntries.length) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = davEntries
    .map((entry, index) => {
      const isDir = !!entry.isDir;
      const importable = !isDir && ALLOWED_IMPORT_EXT.has(extensionOf(entry.name));
      const meta = isDir ? '目录' : `${formatSize(entry.size)}${entry.modified ? ` · ${esc(shortDate(entry.modified))}` : ''}`;
      if (isDir) {
        return `
          <div class="wk-cloud-entry wk-cloud-entry--dir" data-dav-dir="${index}" role="button" tabindex="0" aria-label="进入目录 ${esc(entry.name)}">
            <span class="wk-cloud-entry__icon" data-arch-icon="folder"><svg></svg></span>
            <span class="wk-cloud-entry__copy">
              <span class="wk-cloud-entry__name">${esc(entry.name)}</span>
              <span class="wk-cloud-entry__meta">${meta}</span>
            </span>
            <span class="wk-cloud-entry__action">进入 ›</span>
          </div>`;
      }
      const action = importable
        ? `<button class="wk-glass-text-btn" data-dav-import="${index}"${adminState.admin ? '' : ' disabled'}>下载并导入</button>`
        : `<span class="wk-cloud-entry__action">不支持该格式</span>`;
      return `
        <div class="wk-cloud-entry">
          <span class="wk-cloud-entry__icon" data-arch-icon="archive"><svg></svg></span>
          <span class="wk-cloud-entry__copy">
            <span class="wk-cloud-entry__name">${esc(entry.name)}</span>
            <span class="wk-cloud-entry__meta">${meta}</span>
          </span>
          ${action}
        </div>`;
    })
    .join('');
  hydrateArchiveIcons(host);

  host.querySelectorAll('[data-dav-import]').forEach((button) => {
    button.addEventListener('click', () => importDavEntry(Number(button.dataset.davImport)));
  });
  host.querySelectorAll('[data-dav-dir]').forEach((row) => {
    const go = () => {
      const entry = davEntries[Number(row.dataset.davDir)];
      if (!entry) return;
      const urlInput = q('davUrl');
      if (urlInput) urlInput.value = entry.href;
      const pathInput = q('davPath');
      if (pathInput) pathInput.value = '';
      davEntries = [];
      renderDavList();
      handleDavList();
    };
    row.addEventListener('click', go);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        go();
      }
    });
  });
}

async function handleDavList() {
  if (!pageEl || davBusy) return;
  const config = readDavConfig();
  const problem = validateDavConfig(config);
  davError(null);
  if (problem) {
    davError(problem);
    return;
  }
  const button = pageEl.querySelector('[data-cloud-action="dav-list"]');
  davBusy = true;
  if (button) button.disabled = true;
  davStatus('正在浏览目录…');
  setProgress(pageEl.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel'), NaN);
  try {
    const client = await loadCloud();
    const entries = await client.webdavList(config);
    davEntries = Array.isArray(entries) ? entries : [];
    renderDavList();
    davStatus(
      davEntries.length ? `已列出 ${davEntries.length} 个条目` : '目录为空',
      'ok'
    );
  } catch (error) {
    davEntries = [];
    renderDavList();
    davStatus('浏览失败', 'error');
    davError(error);
    if (error?.status === 401 || error?.status === 403) await refreshAdmin({ quiet: true });
  } finally {
    davBusy = false;
    hideDavProgress();
    if (button) button.disabled = !adminState.admin;
  }
}

async function importDavEntry(index) {
  if (!pageEl || davBusy) return;
  const entry = davEntries[index];
  if (!entry) return;
  const config = readDavConfig();
  const problem = validateDavConfig(config);
  davError(null);
  if (problem) {
    davError(problem);
    return;
  }
  if (!adminState.admin) {
    davError('需要管理员登录后才能导入。');
    return;
  }
  const button = pageEl.querySelector(`[data-dav-import="${index}"]`);
  davBusy = true;
  if (button) button.disabled = true;
  davStatus('正在下载…');
  setProgress(pageEl.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel'), 0);
  try {
    const client = await loadCloud();
    const book = await client.importFromWebdav(entry, {
      url: config.url,
      username: config.username,
      password: config.password,
      allowPrivate: config.allowPrivate,
      onProgress: davProgress,
    });
    const title =
      (book && typeof book.title === 'string' && book.title) ||
      (book && book.book && typeof book.book.title === 'string' && book.book.title) ||
      entry.name;
    davStatus(`已导入《${title}》${book && book.id ? ` · 入库编号 ${book.id}` : ''}`, 'ok');
    setProgress(pageEl.querySelector('[data-cloud-action="dav-list"]')?.closest('.wk-panel'), 100);
    window.wkRefreshLibrary?.();
  } catch (error) {
    davStatus('导入失败', 'error');
    davError(error);
    if (error?.status === 401 || error?.status === 403) await refreshAdmin({ quiet: true });
  } finally {
    davBusy = false;
    hideDavProgress();
    if (button) button.disabled = false;
    if (pageEl) pageEl.querySelectorAll('[data-dav-import]').forEach((b) => (b.disabled = !adminState.admin));
  }
}

/* --------------------------------- S3 --------------------------------- */

function s3Card() {
  return pageEl?.querySelector('[data-cloud-action="s3-backup"]')?.closest('.wk-panel') || pageEl;
}

function s3Status(text, kind = '') {
  const card = s3Card();
  if (card) setStatus(card, text, kind);
}

function s3Error(error) {
  const card = s3Card();
  if (card) setError(card, error);
}

function backupResult(text) {
  const card = s3Card();
  const box = card?.querySelector('[data-cloud-backup-result]');
  if (!box) return;
  if (!text) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.innerHTML = text;
  box.hidden = false;
}

function paintRestoreState() {
  if (!pageEl) return;
  const info = pageEl.querySelector('[data-cloud-restore-info]');
  const apply = pageEl.querySelector('[data-cloud-action="s3-apply"]');
  const confirm = pageEl.querySelector('[data-cloud-confirm]');
  const restart = pageEl.querySelector('[data-cloud-restart]');
  const preview = restorePreview;
  if (!preview) {
    if (info) {
      info.hidden = true;
      info.textContent = '';
    }
    if (apply) {
      apply.disabled = true;
      apply.hidden = false;
    }
    if (confirm) confirm.hidden = true;
    if (restart) {
      restart.hidden = true;
      restart.textContent = '';
    }
    return;
  }
  if (info) {
    const backup = preview.backup || {};
    const library = Array.isArray(backup.library) ? backup.library : [];
    const titles = library
      .slice(0, 6)
      .map((book) => `《${esc(book && book.title ? book.title : '未命名')}》`)
      .join('、');
    const more = library.length > 6 ? ` 等 ${library.length} 本` : '';
    info.innerHTML = `备份校验通过：<code class="wk-cloud-key">${esc(preview.key || fieldValue('s3Key'))}</code> · ${formatSize(
      preview.size
    )} · 生成于 ${esc(shortDate(backup.createdAt))}<br>书库 ${library.length} 本${titles ? `：${titles}${more}` : ''}`;
    info.hidden = false;
  }
  if (apply) apply.hidden = false;
  syncApplyButton();
}

async function handleS3Backup() {
  if (!pageEl) return;
  const config = readS3Config();
  const problem = validateS3Config(config);
  s3Error(null);
  if (problem) {
    s3Error(problem);
    return;
  }
  const button = pageEl.querySelector('[data-cloud-action="s3-backup"]');
  if (button) button.disabled = true;
  backupResult('');
  s3Status('正在打包并上传备份…');
  setProgress(s3Card(), 0);
  try {
    const client = await loadCloud();
    const result = await client.s3Backup({
      ...config,
      onProgress: (detail) => {
        setProgress(s3Card(), detail?.percent ?? (detail?.stage === 'done' ? 100 : 35));
        s3Status(progressText(detail));
      },
    });
    const key = result && result.key ? String(result.key) : '';
    const size = Number(result && result.size) || 0;
    backupResult(
      `备份完成<br>Key：<code class="wk-cloud-key">${esc(key)}</code><br>大小：${formatSize(size)}（${size} 字节）`
    );
    const keyInput = q('s3Key');
    if (keyInput && key) keyInput.value = key;
    restorePreview = null;
    paintRestoreState();
    s3Status('备份完成', 'ok');
    setProgress(s3Card(), 100);
  } catch (error) {
    s3Status('备份失败', 'error');
    s3Error(error);
    if (error?.status === 401 || error?.status === 403) await refreshAdmin({ quiet: true });
  } finally {
    hideProgress(s3Card());
    if (button) button.disabled = !adminState.admin;
  }
}

async function handleS3Preview() {
  if (!pageEl || restoreBusy) return;
  const config = readS3Config();
  const problem = validateS3Config(config);
  const key = fieldValue('s3Key').trim();
  s3Error(null);
  if (problem) {
    s3Error(problem);
    return;
  }
  if (!key) {
    s3Error('请填写备份对象 Key（可先执行一次备份自动填入）');
    return;
  }
  const button = pageEl.querySelector('[data-cloud-action="s3-preview"]');
  const card = s3Card();
  restoreBusy = true;
  restorePreview = null;
  paintRestoreState();
  if (button) button.disabled = true;
  s3Status('正在读取备份…');
  setProgress(card, 0);
  try {
    const client = await loadCloud();
    const result = await client.s3Restore(
      { ...config, key },
      {
        apply: false,
        onProgress: (detail) => {
          setProgress(card, detail?.percent ?? (detail?.stage === 'done' ? 100 : 35));
          s3Status(progressText(detail));
        },
      }
    );
    restorePreview = {
      key: (result && result.key) || key,
      size: Number(result && result.size) || 0,
      backup: (result && result.backup) || {},
    };
    paintRestoreState();
    s3Status('备份内容已取回，尚未修改书库', 'ok');
    setProgress(card, 100);
  } catch (error) {
    s3Status('预览失败', 'error');
    s3Error(error);
    if (error?.status === 401 || error?.status === 403) await refreshAdmin({ quiet: true });
  } finally {
    restoreBusy = false;
    hideProgress(card);
    if (button) button.disabled = !adminState.admin;
    syncApplyButton();
  }
}

function openApplyConfirm() {
  if (!pageEl || !restorePreview || !adminState.admin) return;
  const confirm = pageEl.querySelector('[data-cloud-confirm]');
  const text = pageEl.querySelector('[data-cloud-confirm-text]');
  const library = Array.isArray(restorePreview.backup?.library) ? restorePreview.backup.library : [];
  const restart = pageEl.querySelector('[data-cloud-restart]');
  if (restart) {
    restart.hidden = true;
    restart.textContent = '';
  }
  if (text) {
    text.textContent = `即将用备份覆盖当前 data/library.json（备份内 ${library.length} 本书）。该操作会替换磁盘上的书库文件，且无法撤销；运行中的服务需要重启后才会加载新书库。确认继续？`;
  }
  if (confirm) confirm.hidden = false;
}

async function handleS3ApplyConfirm() {
  if (!pageEl || !restorePreview || restoreBusy) return;
  const config = readS3Config();
  const key = restorePreview.key || fieldValue('s3Key').trim();
  const card = s3Card();
  const button = pageEl.querySelector('[data-cloud-action="s3-apply-confirm"]');
  const cancel = pageEl.querySelector('[data-cloud-action="s3-apply-cancel"]');
  const confirm = pageEl.querySelector('[data-cloud-confirm]');
  const restart = pageEl.querySelector('[data-cloud-restart]');
  restoreBusy = true;
  s3Error(null);
  if (button) button.disabled = true;
  if (cancel) cancel.disabled = true;
  s3Status('正在写回书库…');
  setProgress(card, 35);
  try {
    const client = await loadCloud();
    const result = await client.s3Restore({ ...config, key }, { apply: true });
    if (confirm) confirm.hidden = true;
    const books = Number(result?.books) || 0;
    const restartRequired = result?.restartRequired === true;
    if (restart && restartRequired) {
      restart.textContent =
        '书库文件已写回，但运行中的服务仍持有旧书库：请重启服务器（node server.js）后再刷新页面，否则下一次保存可能覆盖恢复结果。';
      restart.hidden = false;
    }
    s3Status(
      restartRequired ? '恢复已应用 · 需重启服务' : `恢复已应用 · 书库 ${books} 本`,
      restartRequired ? 'error' : 'ok'
    );
    setProgress(card, 100);
    window.wkRefreshLibrary?.();
  } catch (error) {
    s3Status('应用恢复失败', 'error');
    s3Error(error);
    if (error?.status === 401 || error?.status === 403) await refreshAdmin({ quiet: true });
  } finally {
    restoreBusy = false;
    if (button) button.disabled = false;
    if (cancel) cancel.disabled = false;
    hideProgress(card);
    syncApplyButton();
  }
}

/* --------------------------- S3 单本浏览 --------------------------- */

function s3BrowseStatus(text, kind = '') {
  const el = pageEl?.querySelector('[data-cloud-s3-status]');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-ok', kind === 'ok');
  el.classList.toggle('is-error', kind === 'error');
}

function s3BrowseError(error) {
  const el = pageEl?.querySelector('[data-cloud-s3-error]');
  if (!el) return;
  if (!error) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = typeof error === 'string' ? error : describeError(error);
}

function s3BrowsePrefixValue() {
  const raw = String(fieldValue('s3BrowsePrefix') || '').trim();
  if (raw) return raw;
  return String(fieldValue('s3Prefix') || '').trim();
}

function renderS3List() {
  if (!pageEl) return;
  const host = pageEl.querySelector('[data-cloud-s3-list]');
  const tools = pageEl.querySelector('[data-cloud-s3-tools]');
  if (!host) return;
  if (!s3Objects.length) {
    host.innerHTML = `<p class="wk-cloud-empty">没有对象。请确认 Bucket / 前缀 / 凭据，或改用 WebDAV 浏览。</p>`;
    if (tools) tools.hidden = true;
    return;
  }
  host.innerHTML = s3Objects
    .map(
      (item) => `
      <label class="wk-cloud-s3-row">
        <input type="checkbox" data-s3-key="${esc(item.key)}">
        <span class="wk-cloud-s3-row__key" title="${esc(item.key)}">${esc(item.key)}</span>
        <span class="wk-cloud-s3-row__meta">${formatSize(item.size)}${item.lastModified ? ` · ${esc(shortDate(item.lastModified))}` : ''}</span>
      </label>`
    )
    .join('');
  if (tools) tools.hidden = false;
  const count = pageEl.querySelector('[data-cloud-s3-count]');
  if (count) count.textContent = `共 ${s3Objects.length} 个对象 · 来源：${s3ObjectsSource === 'server' ? '服务端代理' : '浏览器直连'}${s3ListNextToken ? ' · 可继续加载' : ''}`;
  const more = pageEl.querySelector('[data-cloud-action="s3-more"]');
  if (more) more.hidden = !s3ListNextToken;
  const selectAll = pageEl.querySelector('[data-cloud-s3-selectall]');
  if (selectAll) selectAll.checked = false;
  const publicBox = pageEl.querySelector('[data-cloud-field="s3Public"]');
  if (publicBox) {
    publicBox.disabled = !adminState.admin;
    if (!adminState.admin) publicBox.checked = false;
  }
}

/* --------------------------- 浏览器直连 SigV4 --------------------------- */

const S3_ENC_ALLOWED = /[A-Za-z0-9\-._~]/;

function s3Encode(value) {
  let out = '';
  for (const ch of String(value)) {
    if (S3_ENC_ALLOWED.test(ch)) out += ch;
    else {
      for (const byte of new TextEncoder().encode(ch)) out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function safeDecodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function canonicalUri(pathname) {
  return String(pathname || '/')
    .split('/')
    .map((segment) => s3Encode(safeDecodeSegment(segment)))
    .join('/');
}

function canonicalQuery(url) {
  const pairs = [...url.searchParams].map(([key, value]) => [s3Encode(key), s3Encode(value)]);
  pairs.sort((left, right) =>
    left[0] === right[0] ? (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0) : left[0] < right[0] ? -1 : 1
  );
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256(keyBytes, text) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}

async function s3SigningKey(secretKey, dateStamp, region) {
  let key = await hmacSha256(new TextEncoder().encode(`AWS4${secretKey}`), dateStamp);
  key = await hmacSha256(key, region);
  key = await hmacSha256(key, 's3');
  return await hmacSha256(key, 'aws4_request');
}

function s3EndpointBase(config) {
  const endpoint = new URL(config.endpoint);
  if (!/^https?:$/.test(endpoint.protocol)) throw new Error('S3 Endpoint 需以 http:// 或 https:// 开头');
  const basePath = endpoint.pathname.replace(/\/+$/, '');
  return { origin: endpoint.origin, basePath };
}

function s3ObjectUrl(config, { key = '', query = null } = {}) {
  const { origin, basePath } = s3EndpointBase(config);
  const bucket = s3Encode(config.bucket);
  const path = key
    ? `${basePath}/${bucket}/${String(key)
        .split('/')
        .map((segment) => s3Encode(segment))
        .join('/')}`
    : `${basePath}/${bucket}`;
  const url = new URL(origin + path);
  if (query) for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return url;
}

/** 对任意 S3 请求做 SigV4 签名（path-style，与 server/cloud.js 同算法）。 */
async function s3SignedRequest(config, { method = 'GET', key = '', query = null, signal = null } = {}) {
  const url = s3ObjectUrl(config, { key, query });
  const region = config.region || 'us-east-1';
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = method === 'GET' ? await sha256Hex(new Uint8Array(0)) : await sha256Hex(new Uint8Array(0));
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const canonicalRequest = [
    method,
    canonicalUri(url.pathname),
    canonicalQuery(url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  const signingKey = await s3SigningKey(config.secretKey, dateStamp, region);
  const signature = [...(await hmacSha256(signingKey, stringToSign))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return await fetch(url.toString(), {
    method,
    headers: {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      authorization,
    },
    mode: 'cors',
    credentials: 'omit',
    signal,
  });
}

async function s3DirectList(config, prefix, token) {
  const query = { 'list-type': '2', 'max-keys': '200' };
  if (prefix) query.prefix = prefix;
  if (token) query['continuation-token'] = token;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await s3SignedRequest(config, { method: 'GET', query, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) {
      let detail = text.slice(0, 300);
      try {
        const xml = new DOMParser().parseFromString(text, 'application/xml');
        const code = xml.querySelector('Code')?.textContent;
        const message = xml.querySelector('Message')?.textContent;
        if (code || message) detail = `${code || ''}${code && message ? ' · ' : ''}${message || ''}`;
      } catch {
        /* 保留原始文本 */
      }
      throw new Error(`S3 返回 HTTP ${response.status}：${detail || response.statusText}`);
    }
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    const items = [...xml.getElementsByTagName('Contents')].map((node) => {
      const value = (name) => node.getElementsByTagName(name)[0]?.textContent || '';
      return {
        key: value('Key'),
        size: Number(value('Size')) || 0,
        lastModified: value('LastModified'),
        etag: value('ETag'),
      };
    });
    const truncated = (xml.getElementsByTagName('IsTruncated')[0]?.textContent || '').toLowerCase() === 'true';
    const nextToken = truncated ? xml.getElementsByTagName('NextContinuationToken')[0]?.textContent || '' : '';
    return { items, nextToken };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('S3 直连超时（20s）');
    if (/Failed to fetch|NetworkError|Load failed/i.test(error?.message || '')) {
      throw new Error(
        '浏览器直连对象存储被拦截（通常是 Bucket 未允许 CORS）：请为 Bucket 配置 CORS，或使用管理员服务端代理 / WebDAV。'
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function s3DirectObject(config, key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await s3SignedRequest(config, { method: 'GET', key, signal: controller.signal });
    if (!response.ok) {
      let detail = '';
      try {
        const text = await response.text();
        detail = text.slice(0, 200);
      } catch {
        /* 忽略 */
      }
      throw new Error(`S3 对象读取失败 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
    }
    const blob = await response.blob();
    return { blob, type: response.headers.get('content-type') || blob.type || '' };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('S3 对象读取超时（30s）');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* --------------------------- S3 列表与导入流程 --------------------------- */

async function handleS3List() {
  if (!pageEl || s3ListBusy) return;
  const config = readS3Config();
  const problem = validateS3Config(config);
  s3BrowseError(null);
  if (problem) {
    s3BrowseError(problem);
    return;
  }
  const prefix = s3BrowsePrefixValue();
  const button = pageEl.querySelector('[data-cloud-action="s3-list"]');
  s3ListBusy = true;
  s3Objects = [];
  s3ObjectsSource = '';
  s3ListNextToken = '';
  s3ListPrefix = prefix;
  renderS3List();
  if (button) button.disabled = true;
  s3BrowseStatus('正在读取对象列表…');
  const failReasons = [];
  try {
    // 1) 管理员：优先服务端代理（服务端持凭据、无 CORS 限制）
    if (adminState.admin) {
      try {
        const response = await fetch('/api/cloud/s3/list', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ ...config, prefix, maxKeys: 200 }),
        });
        const text = await response.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        if (response.ok && data && Array.isArray(data.items)) {
          s3Objects = data.items
            .filter((item) => item && typeof item.key === 'string')
            .map((item) => ({
              key: item.key,
              size: Number(item.size) || 0,
              lastModified: item.lastModified || '',
              etag: item.etag || '',
            }));
          s3ObjectsSource = 'server';
          s3ListNextToken = typeof data.nextToken === 'string' ? data.nextToken : '';
          s3ServerListSupport = true;
          s3BrowseStatus(`服务端代理返回 ${s3Objects.length} 个对象`, 'ok');
          renderS3List();
          if (!s3Objects.length) s3BrowseStatus('没有匹配的对象，可清空前缀或检查 Bucket', '');
          return;
        }
        s3ServerListSupport = false;
        failReasons.push(
          response.status === 404 || response.status === 405
            ? `服务端未提供 /api/cloud/s3/list（HTTP ${response.status}）`
            : `服务端列表失败 HTTP ${response.status}${data && data.error ? `：${data.error}` : ''}`
        );
      } catch (error) {
        s3ServerListSupport = false;
        failReasons.push(`服务端代理不可用：${error?.message || error}`);
      }
    } else {
      failReasons.push('未登录管理员，改用浏览器直连');
    }

    // 2) 浏览器直连兜底（普通读者 / 服务端未实现）
    s3BrowseStatus('服务端代理不可用，正在尝试浏览器直连…');
    try {
      const direct = await s3DirectList(config, prefix, '');
      s3Objects = direct.items;
      s3ObjectsSource = 'browser';
      s3ListNextToken = direct.nextToken || '';
      s3BrowseStatus(
        `浏览器直连返回 ${s3Objects.length} 个对象${failReasons.length ? `（${failReasons.join('；')}）` : ''}`,
        'ok'
      );
      renderS3List();
      if (!s3Objects.length) s3BrowseStatus('没有匹配的对象', '');
    } catch (error) {
      s3BrowseError([...failReasons, `浏览器直连失败：${error?.message || error}`].join('\n'));
      s3BrowseStatus('列表获取失败', 'error');
      renderS3List();
    }
  } finally {
    s3ListBusy = false;
    if (button) button.disabled = false;
  }
}

async function handleS3LoadMore() {
  if (!pageEl || s3ListBusy || !s3ListNextToken) return;
  const config = readS3Config();
  const problem = validateS3Config(config);
  if (problem) {
    s3BrowseError(problem);
    return;
  }
  s3ListBusy = true;
  s3BrowseStatus('正在加载更多对象…');
  try {
    if (s3ObjectsSource === 'browser') {
      const direct = await s3DirectList(config, s3ListPrefix, s3ListNextToken);
      s3Objects = [...s3Objects, ...direct.items];
      s3ListNextToken = direct.nextToken || '';
    } else {
      const response = await fetch('/api/cloud/s3/list', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ...config, prefix: s3ListPrefix, token: s3ListNextToken, maxKeys: 200 }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !Array.isArray(data.items)) {
        throw new Error(data?.error || `HTTP ${response.status}`);
      }
      s3Objects = [...s3Objects, ...data.items];
      s3ListNextToken = data.nextToken || '';
    }
    s3BrowseStatus(`已加载 ${s3Objects.length} 个对象`, 'ok');
    renderS3List();
  } catch (error) {
    s3BrowseError(`加载更多失败：${error?.message || error}`);
  } finally {
    s3ListBusy = false;
  }
}

async function fetchS3ObjectBytes(config, key) {
  const reason = [];
  if (adminState.admin) {
    try {
      const response = await fetch('/api/cloud/s3/fetch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: '*/*' },
        body: JSON.stringify({ ...config, key }),
      });
      if (response.ok) {
        const blob = await response.blob();
        return { blob, type: response.headers.get('content-type') || blob.type || '' };
      }
      const text = await response.text().catch(() => '');
      reason.push(`服务端对象下载 HTTP ${response.status}${text ? `：${text.slice(0, 120)}` : ''}`);
    } catch (error) {
      reason.push(`服务端对象下载失败：${error?.message || error}`);
    }
  }
  return await s3DirectObject(config, key);
}

function inferTypeFromKey(key) {
  const lower = String(key || '').toLowerCase();
  if (lower.endsWith('.epub')) return 'application/epub+zip';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  return 'application/octet-stream';
}

async function importS3ToPublicLibrary(file) {
  const name = file.name || '未命名书籍';
  const base = name.replace(/\.[^.]+$/, '').trim() || '未命名书籍';
  const isEpub = /\.epub$/i.test(name);
  const url = isEpub
    ? `/api/books?title=${encodeURIComponent(base)}&author=${encodeURIComponent('佚名')}`
    : `/api/import?name=${encodeURIComponent(name)}&title=${encodeURIComponent(base)}&author=${encodeURIComponent('佚名')}`;
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
  return data && data.book ? data.book : data;
}

async function handleS3ImportSelected() {
  if (!pageEl || restoreBusy) return;
  const selected = [...pageEl.querySelectorAll('[data-s3-key]:checked')].map((el) => el.dataset.s3Key).filter(Boolean);
  if (!selected.length) {
    s3BrowseStatus('请先勾选要导入的对象', 'error');
    return;
  }
  const config = readS3Config();
  const problem = validateS3Config(config);
  if (problem) {
    s3BrowseError(problem);
    return;
  }
  const targetPublic = fieldChecked('s3Public') && adminState.admin;
  const button = pageEl.querySelector('[data-cloud-action="s3-import-selected"]');
  if (button) button.disabled = true;
  s3BrowseError(null);
  let imported = 0;
  const failures = [];
  try {
    for (const [index, key] of selected.entries()) {
      s3BrowseStatus(`正在导入 ${index + 1}/${selected.length}：${key.split('/').pop() || key}`);
      try {
        const { blob, type } = await fetchS3ObjectBytes(config, key);
        const fileName = key.split('/').pop() || `s3-object-${index + 1}`;
        const file = new File([blob], fileName, { type: type || inferTypeFromKey(key) });
        if (targetPublic) {
          await importS3ToPublicLibrary(file);
        } else {
          await localDB.importFile(file, { options: readImportOptions() });
        }
        imported += 1;
      } catch (error) {
        failures.push(`${key}：${error?.message || error}`);
      }
    }
    s3BrowseStatus(`导入完成：成功 ${imported} 个${failures.length ? `，失败 ${failures.length} 个` : ''}`, failures.length ? 'error' : 'ok');
    if (failures.length) s3BrowseError(failures.join('\n'));
    if (imported) {
      if (targetPublic) window.wkRefreshLibrary?.();
      window.wkToast?.(
        targetPublic ? `已导入 ${imported} 本到公共书库` : `已导入 ${imported} 本到本机私有书库`,
        3000
      );
    }
  } finally {
    if (button) button.disabled = false;
  }
}

/* ------------------------------ 事件绑定 ------------------------------ */

function bindEvents(section) {
  section.addEventListener('click', (event) => {
    const back = event.target.closest('[data-cloud-back]');
    if (back) {
      event.preventDefault();
      closeCloudSettings();
      return;
    }
    const action = event.target.closest('[data-cloud-action]');
    if (!action) return;
    const name = action.dataset.cloudAction;
    if (name === 'login') handleAdminLogin();
    else if (name === 'logout') handleAdminLogout();
    else if (name === 'dav-list') handleDavList();
    else if (name === 's3-backup') handleS3Backup();
    else if (name === 's3-preview') handleS3Preview();
    else if (name === 's3-apply') openApplyConfirm();
    else if (name === 's3-apply-confirm') handleS3ApplyConfirm();
    else if (name === 's3-apply-cancel') {
      const confirm = section.querySelector('[data-cloud-confirm]');
      if (confirm) confirm.hidden = true;
    }
    else if (name === 's3-list') handleS3List();
    else if (name === 's3-more') handleS3LoadMore();
    else if (name === 's3-import-selected') handleS3ImportSelected();
  });

  section.querySelector('[data-cloud-field="token"]')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleAdminLogin();
    }
  });

  section.querySelector('[data-cloud-s3-selectall]')?.addEventListener('change', (event) => {
    const checked = !!event.target.checked;
    section.querySelectorAll('[data-s3-key]').forEach((box) => {
      box.checked = checked;
    });
  });
}

/* ------------------------------ 路由/开合 ------------------------------ */

export function closeCloudSettings() {
  const section = pageEl;
  if (!section) return;
  const standalone = section.dataset.cloudStandalone === '1';
  pageEl = null;
  section.dataset.cloudClosing = '1';
  if (standalone && typeof window.wkNavigate === 'function') {
    // 深链接直接打开时没有设置页兜底：交给 pages.js 打开设置 hub，
    // 它会把当前 .subpage 当前页按 swap 转场移除。
    window.wkNavigate('settings');
    return;
  }
  playSubpageExit(section, { onDone: () => section.remove() });
  const target = previousHash && previousHash !== `#${CLOUD_ROUTE}` ? previousHash : PREV_HASH_FALLBACK;
  try {
    history.replaceState(null, '', target);
  } catch {
    /* 忽略 */
  }
}

export function openCloudSettings({ standalone = false, section: focusSection = '' } = {}) {
  if (typeof document === 'undefined') return false;
  const host = document.getElementById('subpageHost');
  if (!host) return false;
  if (pageEl && pageEl.isConnected) {
    if (focusSection) focusCloudSection(focusSection);
    return true;
  }
  const existing = host.querySelector('.wk-cloud-page');
  if (existing) {
    if (existing.dataset.cloudClosing === '1') {
      // 上一轮退场动画尚未结束，丢弃旧节点重新开一页，避免 pageEl 指向将被移除的元素
      existing.remove();
    } else {
      pageEl = existing;
      if (focusSection) focusCloudSection(focusSection);
      return true;
    }
  }
  const basePage = host.querySelector('.subpage[data-route="settings"]');
  const asStandalone = standalone || !basePage;
  previousHash = location.hash && location.hash !== `#${CLOUD_ROUTE}` ? location.hash : PREV_HASH_FALLBACK;

  const section = document.createElement('section');
  section.className = 'subpage wk-cloud-page';
  section.dataset.route = CLOUD_ROUTE;
  if (asStandalone) section.dataset.cloudStandalone = '1';
  section.innerHTML = pageMarkup();
  host.appendChild(section);
  pageEl = section;

  bindEvents(section);
  hydrateArchiveIcons(section);
  paintAdmin();
  renderDavList();
  renderS3List();
  paintRestoreState();
  try {
    history.replaceState(null, '', `#${CLOUD_ROUTE}`);
  } catch {
    /* 忽略 */
  }
  playSubpageEnter(section);
  refreshAdmin();
  if (focusSection) setTimeout(() => focusCloudSection(focusSection), 60);
  return true;
}

/** 从设置 hub「云端来源」直接定位到 S3 浏览卡。 */
function focusCloudSection(name) {
  if (!pageEl || name !== 's3-list') return;
  const card = pageEl.querySelector('[data-cloud-action="s3-list"]')?.closest('.wk-panel') || null;
  if (!card) return;
  card.classList.add('wk-cloud-hit');
  card.scrollIntoView({ block: 'start', behavior: 'smooth' });
  pageEl.querySelector('[data-cloud-field="s3BrowsePrefix"]')?.focus({ preventScroll: true });
  setTimeout(() => card.classList.remove('wk-cloud-hit'), 2200);
}

function ensureCloudVisible() {
  if (typeof document === 'undefined') return;
  if (!isCloudRoute()) return;
  if (pageEl && pageEl.isConnected) return;
  const host = document.getElementById('subpageHost');
  if (!host) return;
  const basePage = host.querySelector('.subpage[data-route="settings"]');
  openCloudSettings({ standalone: !basePage });
}

/** pages.js 的 openSubroute() 不认 settings/cloud；hook pushState 以便 wkNavigate 也能打开 */
function hookHistory() {
  if (typeof window === 'undefined' || window.__wkCloudHistoryHooked) return;
  window.__wkCloudHistoryHooked = true;
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    if (typeof original !== 'function') continue;
    history[method] = function patched(state, title, url) {
      const result = original.call(history, state, title, url);
      try {
        if (typeof url === 'string' && url.includes(`#${CLOUD_ROUTE}`)) {
          setTimeout(ensureCloudVisible, 0);
        }
      } catch {
        /* 忽略 */
      }
      return result;
    };
  }
}

function onHashChange() {
  if (isCloudRoute()) {
    ensureCloudVisible();
    return;
  }
  if (pageEl) {
    const section = pageEl;
    pageEl = null;
    section.dataset.cloudClosing = '1';
    playSubpageExit(section, { onDone: () => section.remove() });
  }
}

function initFromDeepLink() {
  if (typeof document === 'undefined') return;
  if (!isCloudRoute()) return;
  // 等到 pages.js / shelf boot 就绪（最多轮询 40 次）；提前打开也可以，
  // .subpage 是 fixed 覆盖层，不依赖底层页面。
  let tries = 0;
  const tick = () => {
    tries += 1;
    ensureCloudVisible();
    if (!pageEl && tries < 40) setTimeout(tick, 250);
  };
  tick();
}

hookHistory();
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', onHashChange);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initFromDeepLink, { once: true });
  } else {
    initFromDeepLink();
  }
  // 供 pages.js / 控制台 / 验收脚本调用
  window.wkCloudUI = {
    open: openCloudSettings,
    close: closeCloudSettings,
    isOpen: () => !!(pageEl && pageEl.isConnected),
    version: 'd3ui-1',
  };

  // 预加载客户端库：不阻塞首屏，但保证打开云同步前 window.wkCloud 已就绪。
  const preloadCloud = () => {
    if (!window.wkCloud) loadCloud().catch(() => {});
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(preloadCloud, { timeout: 2000 });
  } else {
    setTimeout(preloadCloud, 300);
  }
}
