// WenkuWeb Admin Studio (/admin) Controller — v0.9
const $ = (id) => document.getElementById(id);

const TAB_META = {
  overview: { code: '01 / OVERVIEW', title: '总览仪表盘' },
  books: { code: '02 / LIBRARY', title: '书库管理' },
  ingest: { code: '03 / INGEST', title: '入库中心' },
  inspect: { code: '04 / SERIES WATCH', title: '系列巡检' },
  health: { code: '05 / DIAGNOSTICS', title: '健康体检' },
  users: { code: '06 / ACCESS & USERS', title: '读者与门禁' },
  ops: { code: '07 / SYSTEM & API', title: '备份、日志与 API' },
};

const LOG_TYPE_LABEL = { import: '录入', scan: '扫描', inspect: '巡检', delete: '删除', note: '备注' };

let activeTab = 'overview';
let allBooks = [];
const selectedBookIds = new Set();
let booksViewMode = 'flat'; // 'flat' | 'grouped'
let pendingUploadFiles = [];
let allInspectSeries = [];
let inspectFilter = 'all';
let allProfiles = [];
let allLogs = [];
let logFilterType = 'all';
let currentConfig = { inviteGateEnabled: false, inviteCodes: [] };
let lastStatus = null;
let cmdActiveIdx = 0;
const coverVersions = new Map();
let drawerBookId = null;
let drawerBookTags = [];
let lastCheckedBookId = null;
let booksPage = 1;
let booksPageSize = 50; // 50 | 100 | 0 (all)

function coverUrl(id) {
  const v = coverVersions.get(id);
  return `/api/books/${encodeURIComponent(id)}/cover${v ? `?t=${v}` : ''}`;
}

function getAllLibraryTags() {
  const counts = new Map();
  for (const b of allBooks) {
    if (!Array.isArray(b.tags)) continue;
    for (const raw of b.tags) {
      const t = String(raw || '').trim();
      if (t) counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  return counts;
}

/* ---------------- Utilities ---------------- */
function showToast(msg, ms = 2800) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时 ${m} 分`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${s % 60} 秒`;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyText(text, okMsg = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(String(text));
    showToast(okMsg);
    return true;
  } catch {
    showToast(`复制失败，请手动复制：${text}`, 4500);
    return false;
  }
}

async function api(url, opts = {}) {
  const res = await fetch(url, { credentials: 'same-origin', ...opts });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------------- Theme Toggle ---------------- */
function syncThemeLabel() {
  const isDark = document.documentElement.dataset.theme === 'dark';
  const btn = $('btn-theme-toggle');
  if (btn) btn.textContent = isDark ? '浅色' : '深色';
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('wk.admin.theme', next);
  } catch {}
  syncThemeLabel();
}

/* ---------------- In-App Dialogs (No native alert/confirm/prompt) ---------------- */
function openDialog({ code = 'ACTION', title = '确认操作', bodyHtml = '', buttons = [] }) {
  return new Promise((resolve) => {
    const wrap = $('app-dialog');
    $('dialog-code').textContent = code;
    $('dialog-title').textContent = title;
    $('dialog-body').innerHTML = bodyHtml;
    const foot = $('dialog-foot');
    foot.innerHTML = '';

    let settled = false;
    const close = (val) => {
      if (settled) return;
      settled = true;
      wrap.hidden = true;
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
    };
    document.addEventListener('keydown', onKey);
    $('dialog-close').onclick = () => close(null);
    wrap.onclick = (e) => {
      if (e.target === wrap) close(null);
    };

    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn ${b.cls || 'btn-ghost'}`;
      btn.textContent = b.label;
      btn.addEventListener('click', () => {
        if (typeof b.onClick === 'function') {
          const out = b.onClick(close);
          if (out !== false) close(out);
        } else {
          close(b.value);
        }
      });
      foot.appendChild(btn);
    });

    wrap.hidden = false;
    const firstInput = wrap.querySelector('input, textarea');
    if (firstInput) setTimeout(() => firstInput.focus(), 40);
  });
}

async function confirmDialog({ title, message, confirmLabel = '确定', danger = false }) {
  const res = await openDialog({
    code: danger ? 'CONFIRM / DANGER' : 'CONFIRM',
    title,
    bodyHtml: `<p style="margin:0;line-height:1.6;">${esc(message)}</p>`,
    buttons: [
      { label: '取消', cls: 'btn-ghost', value: false },
      { label: confirmLabel, cls: danger ? 'btn-danger' : 'btn-primary', value: true },
    ],
  });
  return res === true;
}

async function promptDialog({
  code = 'INPUT',
  title,
  message = '',
  placeholder = '',
  defaultValue = '',
  datalistId = '',
  confirmLabel = '确定',
}) {
  const listAttr = datalistId ? ` list="${esc(datalistId)}"` : '';
  const res = await openDialog({
    code,
    title,
    bodyHtml: `
      ${message ? `<p class="muted" style="margin:0 0 10px;">${esc(message)}</p>` : ''}
      <input type="text" id="dialog-prompt-input" class="input" value="${esc(defaultValue)}" placeholder="${esc(placeholder)}"${listAttr} />
    `,
    buttons: [
      { label: '取消', cls: 'btn-ghost', value: null },
      {
        label: confirmLabel,
        cls: 'btn-primary',
        onClick: () => ($('dialog-prompt-input')?.value ?? '').trim(),
      },
    ],
  });
  return res;
}

/* ---------------- Navigation & Mobile Sidebar ---------------- */
function setMobileSidebar(open) {
  $('admin-sidebar')?.classList.toggle('is-open', open);
  const bd = $('sidebar-backdrop');
  if (bd) bd.hidden = !open;
}

function switchTab(name, { updateHash = true } = {}) {
  const valid = TAB_META[name] ? name : 'overview';
  activeTab = valid;
  setMobileSidebar(false);

  document.querySelectorAll('.nav-item').forEach((btn) => {
    const on = btn.dataset.tab === valid;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.panel').forEach((panel) => {
    const on = panel.id === `panel-${valid}`;
    panel.classList.toggle('active', on);
    panel.hidden = !on;
  });

  const meta = TAB_META[valid];
  if ($('topbar-kicker')) $('topbar-kicker').textContent = meta.code;
  if ($('topbar-title')) $('topbar-title').textContent = meta.title;
  if (updateHash && location.hash !== `#${valid}`) {
    history.replaceState(null, '', `#${valid}`);
  }
  updateBulkBar();

  if (valid === 'overview') {
    loadStatus();
    loadLogs();
  }
  if (valid === 'books') loadBooks();
  if (valid === 'ingest') loadInbox();
  if (valid === 'inspect') loadInspect();
  if (valid === 'users') {
    loadConfig();
    loadProfiles();
  }
  if (valid === 'ops') {
    renderPasswordCard();
    loadLogs();
    renderAgentApiCards();
  }
}

/* ---------------- Overview & Status ---------------- */
async function loadStatus() {
  try {
    const st = await api('/api/admin/status');
    lastStatus = st;
    $('topbar-meta').textContent = `v${st.version} · Build ${st.buildId} · 运行 ${fmtUptime(st.uptimeSeconds)}`;
    if ($('sidebar-meta')) $('sidebar-meta').textContent = `v${st.version} · ${st.books.total} 本书`;

    const navBooks = $('nav-books-count');
    if (navBooks) {
      navBooks.textContent = String(st.books.total);
      navBooks.hidden = false;
    }
    const navUsers = $('nav-users-count');
    if (navUsers) {
      navUsers.textContent = String(st.profiles.total);
      navUsers.hidden = false;
    }

    const inboxBadge = $('inbox-badge');
    if (inboxBadge) {
      inboxBadge.textContent = String(st.inbox.pendingCount || 0);
      inboxBadge.hidden = !st.inbox.pendingCount;
    }
    if ($('quick-inbox-sub')) {
      $('quick-inbox-sub').textContent = st.inbox.pendingCount
        ? `当前有 ${st.inbox.pendingCount} 本待入库，点击立即扫描`
        : '收件箱当前为空，可点击检测';
    }

    $('status-kpis').innerHTML = `
      <div class="kpi-card archive-reg">
        <div class="kpi-label">书库总数 · BOOKS</div>
        <div class="kpi-val">${st.books.total}</div>
        <div class="kpi-sub">公开 ${st.books.visible} · 隐藏 ${st.books.hidden} · ${st.books.seriesCount} 个系列</div>
      </div>
      <div class="kpi-card archive-reg">
        <div class="kpi-label">读者档案 · READERS</div>
        <div class="kpi-val">${st.profiles.total}</div>
        <div class="kpi-sub">近 7 天活跃 ${st.profiles.activeLast7d} · 已禁用 ${st.profiles.disabled}</div>
      </div>
      <div class="kpi-card archive-reg">
        <div class="kpi-label">数据占用 · STORAGE</div>
        <div class="kpi-val">${fmtBytes(st.disk.totalBytes)}</div>
        <div class="kpi-sub">EPUB ${fmtBytes(st.disk.epubBytes)} · 封面 ${fmtBytes(st.disk.coverBytes)}</div>
      </div>
      <div class="kpi-card archive-reg">
        <div class="kpi-label">访问门禁 · GATE</div>
        <div class="kpi-val kpi-val--sm" style="margin-top:6px;">${st.inviteGate.enabled ? '邀请码已开启' : '公网直读'}</div>
        <div class="kpi-sub">有效码 ${st.inviteGate.codeCount} 个 · 收件箱待入库 ${st.inbox.pendingCount} 本</div>
      </div>
    `;

    // Disk visual breakdown bar
    const total = Math.max(1, Number(st.disk.totalBytes) || 0);
    const epubPct = ((st.disk.epubBytes || 0) / total) * 100;
    const coverPct = ((st.disk.coverBytes || 0) / total) * 100;
    const cachePct = ((st.disk.cacheBytes || 0) / total) * 100;
    const otherBytes = Math.max(
      0,
      total - (st.disk.epubBytes || 0) - (st.disk.coverBytes || 0) - (st.disk.cacheBytes || 0)
    );
    const otherPct = (otherBytes / total) * 100;
    $('status-disk-bar').innerHTML = `
      <div class="disk-bar">
        <div class="disk-seg disk-seg--epub" style="width:${epubPct.toFixed(1)}%" title="EPUB ${fmtBytes(st.disk.epubBytes)}"></div>
        <div class="disk-seg disk-seg--cover" style="width:${coverPct.toFixed(1)}%" title="封面 ${fmtBytes(st.disk.coverBytes)}"></div>
        <div class="disk-seg disk-seg--cache" style="width:${cachePct.toFixed(1)}%" title="缓存 ${fmtBytes(st.disk.cacheBytes)}"></div>
        <div class="disk-seg disk-seg--other" style="width:${otherPct.toFixed(1)}%" title="其他 ${fmtBytes(otherBytes)}"></div>
      </div>
      <div class="disk-legend">
        <span><i class="disk-dot disk-seg--epub"></i>EPUB ${fmtBytes(st.disk.epubBytes)}</span>
        <span><i class="disk-dot disk-seg--cover"></i>封面 ${fmtBytes(st.disk.coverBytes)}</span>
        <span><i class="disk-dot disk-seg--cache"></i>缓存 ${fmtBytes(st.disk.cacheBytes)}</span>
        <span><i class="disk-dot disk-seg--other"></i>档案/其他 ${fmtBytes(otherBytes)}</span>
      </div>
    `;

    $('status-env').innerHTML = [
      ['版本 / Build ID', `v${st.version} (${st.buildId})`],
      ['Node 运行时', st.nodeVersion],
      ['已运行时长', fmtUptime(st.uptimeSeconds)],
      ['NAS 收件箱路径', st.inbox.dir],
      ['进度与用户档案占用', fmtBytes((st.disk.progressBytes || 0) + (st.disk.profilesBytes || 0))],
    ]
      .map(
        ([k, v]) => `<div class="kv-row"><span class="kv-k">${esc(k)}</span><span class="kv-v">${esc(v)}</span></div>`
      )
      .join('');

    const errs = st.recentErrors || [];
    $('error-count-label').textContent = String(errs.length);
    $('status-errors').innerHTML = errs.length
      ? errs
          .map(
            (e) =>
              `<div class="log-item"><strong>${esc(e.method)} ${esc(e.pathname)}</strong> · ${fmtTime(e.at)}<br>${esc(e.message)}</div>`
          )
          .join('')
      : '<div class="empty-state">暂无服务端错误记录，运行健康</div>';
  } catch (err) {
    showToast(`加载状态失败：${err.message}`);
  }
}

/* ---------------- Books Library ---------------- */
async function loadBooks() {
  try {
    const q = $('book-search')?.value?.trim() || '';
    const data = await api(`/api/admin/books${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    allBooks = data.books || [];
    syncSeriesSelectAndDatalist();
    renderBooksTable();
  } catch (err) {
    showToast(`加载书库失败：${err.message}`);
  }
}

function syncSeriesSelectAndDatalist() {
  const counts = new Map();
  for (const b of allBooks) {
    const s = (b.series || '').trim();
    if (s) counts.set(s, (counts.get(s) || 0) + 1);
  }
  const names = [...counts.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'));

  const dl = $('series-datalist');
  if (dl) {
    dl.innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join('');
  }

  const sel = $('book-filter-series');
  if (sel) {
    const prev = sel.value;
    sel.innerHTML =
      `<option value="">全部系列 (${names.length})</option>` +
      names.map((n) => `<option value="${esc(n)}">${esc(n)} (${counts.get(n)} 卷)</option>`).join('');
    if (prev && counts.has(prev)) sel.value = prev;
  }

  const tagSel = $('book-filter-tag');
  if (tagSel) {
    const tagCounts = getAllLibraryTags();
    const tagNames = [...tagCounts.keys()].sort(
      (a, b) => tagCounts.get(b) - tagCounts.get(a) || a.localeCompare(b, 'zh-CN')
    );
    const prevTag = tagSel.value;
    tagSel.innerHTML =
      `<option value="">全部标签 (${tagNames.length})</option>` +
      tagNames.map((t) => `<option value="${esc(t)}">#${esc(t)} (${tagCounts.get(t)})</option>`).join('');
    if (prevTag && tagCounts.has(prevTag)) tagSel.value = prevTag;
  }
}

function getFilteredSortedBooks() {
  const statusF = $('book-filter-status')?.value || 'all';
  const seriesF = $('book-filter-series')?.value || '';
  const tagF = $('book-filter-tag')?.value || '';
  const sortKey = $('book-sort')?.value || 'addedDesc';

  let list = allBooks.filter((b) => {
    if (statusF === 'visible' && b.hidden) return false;
    if (statusF === 'hidden' && !b.hidden) return false;
    if (statusF === 'nocover' && b.hasCover) return false;
    if (statusF === 'nosummary' && (b.summary || '').trim()) return false;
    if (statusF === 'multi' && (Number(b.seriesVolumeCount) || 0) < 2) return false;
    if (statusF === 'single' && (Number(b.seriesVolumeCount) || 0) >= 2) return false;
    if (seriesF && (b.series || '').trim() !== seriesF) return false;
    if (tagF && !(Array.isArray(b.tags) && b.tags.includes(tagF))) return false;
    return true;
  });

  const cmpStr = (a, b) => String(a || '').localeCompare(String(b || ''), 'zh-CN', { numeric: true });
  list = list.slice().sort((a, b) => {
    if (sortKey === 'titleAsc') return cmpStr(a.title, b.title);
    if (sortKey === 'authorAsc') return cmpStr(a.author, b.author) || cmpStr(a.title, b.title);
    if (sortKey === 'sizeDesc') return (Number(b.size) || 0) - (Number(a.size) || 0);
    if (sortKey === 'seriesAsc') {
      return cmpStr(a.series || 'zzz', b.series || 'zzz') || cmpStr(a.volume || a.title, b.volume || b.title);
    }
    return (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0);
  });
  return list;
}

function bookRowHtml(b) {
  const checked = selectedBookIds.has(b.id) ? 'checked' : '';
  const coverInner = b.hasCover
    ? `<img class="book-thumb" src="${coverUrl(b.id)}" alt="" loading="lazy" />`
    : `<div class="book-thumb">NO IMG</div>`;
  const coverHtml = `<div class="book-thumb-wrap" data-edit="${esc(b.id)}" title="${b.hasCover ? '点击编辑书籍与封面' : '缺失封面，点击上传'}">${coverInner}</div>`;
  const statusHtml = b.hidden ? '<span class="tag tag-warn">已隐藏</span>' : '<span class="tag tag-ok">公开</span>';
  const seriesVolumeCount = Number(b.seriesVolumeCount) || 0;
  const showVolume = Boolean(b.volume) && seriesVolumeCount >= 2;
  const seriesText = b.series
    ? `<span>${esc(b.series)}${showVolume ? ` · ${esc(b.volume)}` : ''}</span>`
    : '<span class="muted">—</span>';
  const tags = Array.isArray(b.tags) ? b.tags.filter(Boolean) : [];
  const tagsHtml = tags.length
    ? `<div class="book-tags-inline">${tags
        .slice(0, 3)
        .map((t) => `<span class="book-tag-pill">#${esc(t)}</span>`)
        .join('')}${tags.length > 3 ? `<span class="book-tag-pill">+${tags.length - 3}</span>` : ''}</div>`
    : '';

  return `
    <tr>
      <td><input type="checkbox" class="book-chk" data-id="${esc(b.id)}" ${checked} /></td>
      <td>
        <div class="book-cell">
          ${coverHtml}
          <div>
            <div class="book-title" data-edit="${esc(b.id)}">${esc(b.title)}</div>
            <div class="book-id">${esc(b.id.slice(0, 8))} · ${fmtTime(b.addedAt)}</div>
            ${tagsHtml}
          </div>
        </div>
      </td>
      <td>${esc(b.author || '佚名')}</td>
      <td>${seriesText}</td>
      <td>${statusHtml}</td>
      <td style="font-family:var(--wk-mono);font-size:12px;">${fmtBytes(b.size)}</td>
      <td>
        <div class="toolbar-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-edit="${esc(b.id)}">编辑</button>
          <a class="btn btn-ghost btn-sm" href="/read.html?id=${encodeURIComponent(b.id)}" target="_blank" rel="noreferrer">阅读</a>
          <button type="button" class="btn btn-ghost btn-sm" data-toggle-hide="${esc(b.id)}">${b.hidden ? '显示' : '隐藏'}</button>
        </div>
      </td>
    </tr>
  `;
}

function renderBooksTable() {
  const tbody = $('books-tbody');
  if (!tbody) return;
  const filtered = getFilteredSortedBooks();

  const hasFilter = Boolean(
    ($('book-search')?.value || '').trim() ||
      ($('book-filter-status')?.value || 'all') !== 'all' ||
      $('book-filter-series')?.value ||
      '' ||
      $('book-filter-tag')?.value ||
      ''
  );
  if ($('btn-reset-filters')) $('btn-reset-filters').hidden = !hasFilter;
  if ($('books-summary-label')) {
    $('books-summary-label').textContent = hasFilter
      ? `匹配 ${filtered.length} / 共 ${allBooks.length} 本（提示：按住 Shift 可区间连选）`
      : `共 ${allBooks.length} 本书（按住 Shift 点击复选框可区间连选）`;
  }

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">暂无匹配书籍</div></td></tr>';
    updateBulkBar();
    return;
  }

  const totalPages = booksPageSize > 0 ? Math.max(1, Math.ceil(filtered.length / booksPageSize)) : 1;
  if (booksPage > totalPages) booksPage = totalPages;
  if (booksPage < 1) booksPage = 1;
  const pageItems =
    booksPageSize > 0 ? filtered.slice((booksPage - 1) * booksPageSize, booksPage * booksPageSize) : filtered;

  if (booksViewMode === 'grouped') {
    const groups = new Map();
    for (const b of pageItems) {
      const key = (b.series || '').trim() || '未归类单卷';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(b);
    }
    const keys = [...groups.keys()].sort((a, b) => {
      if (a === '未归类单卷') return 1;
      if (b === '未归类单卷') return -1;
      return a.localeCompare(b, 'zh-CN');
    });
    tbody.innerHTML = keys
      .map((k) => {
        const items = groups.get(k);
        const allSeriesIds =
          k !== '未归类单卷'
            ? allBooks.filter((x) => (x.series || '').trim() === k).map((x) => x.id)
            : items.map((x) => x.id);
        const idsAttr = esc(allSeriesIds.join(','));
        const seriesActions =
          k !== '未归类单卷'
            ? `<button type="button" class="btn btn-ghost btn-sm" data-organize-series="${esc(k)}" data-group-ids="${idsAttr}">整理分卷</button>
           <button type="button" class="btn btn-ghost btn-sm" data-rename-series="${esc(k)}" data-group-ids="${idsAttr}">重命名系列</button>`
            : '';
        return `
        <tr class="series-group-row">
          <td></td>
          <td colspan="4">${esc(k)} <span class="tag tag-neutral" style="margin-left:6px;">${items.length} 卷</span></td>
          <td colspan="2">
            <div class="toolbar-actions" style="justify-content:flex-end;">
              <button type="button" class="btn btn-ghost btn-sm" data-select-group="${idsAttr}">勾选本组</button>
              ${seriesActions}
            </div>
          </td>
        </tr>
        ${items.map(bookRowHtml).join('')}
      `;
      })
      .join('');
  } else {
    tbody.innerHTML = pageItems.map(bookRowHtml).join('');
  }

  const pagEl = $('books-pagination');
  if (pagEl) {
    if (filtered.length <= 50 && booksPageSize === 50) {
      pagEl.hidden = true;
    } else {
      pagEl.hidden = false;
      pagEl.innerHTML = `
        <span class="muted">显示第 ${booksPageSize > 0 ? (booksPage - 1) * booksPageSize + 1 : 1}–${booksPageSize > 0 ? Math.min(booksPage * booksPageSize, filtered.length) : filtered.length} 本，共 ${filtered.length} 本</span>
        <div class="toolbar-actions">
          <select id="books-pagesize-sel" class="select" aria-label="每页显示数量">
            <option value="50" ${booksPageSize === 50 ? 'selected' : ''}>50 本 / 页</option>
            <option value="100" ${booksPageSize === 100 ? 'selected' : ''}>100 本 / 页</option>
            <option value="0" ${booksPageSize === 0 ? 'selected' : ''}>显示全部</option>
          </select>
          ${
            booksPageSize > 0
              ? `
            <button type="button" class="btn btn-ghost btn-sm" id="btn-page-prev" ${booksPage <= 1 ? 'disabled' : ''}>上一页</button>
            <span class="muted" style="font-family:var(--wk-mono);">${booksPage} / ${totalPages}</span>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-page-next" ${booksPage >= totalPages ? 'disabled' : ''}>下一页</button>
          `
              : ''
          }
        </div>
      `;
    }
  }

  const checkAll = $('books-check-all');
  if (checkAll) {
    checkAll.checked = pageItems.length > 0 && pageItems.every((b) => selectedBookIds.has(b.id));
  }
  updateBulkBar();
}

function updateBulkBar() {
  const bar = $('bulk-bar');
  if (!bar) return;
  const count = selectedBookIds.size;
  if ($('bulk-count')) $('bulk-count').textContent = String(count);
  bar.hidden = activeTab !== 'books' || count === 0;
}

async function runBatchBooks(action, extra = {}) {
  const ids = [...selectedBookIds];
  if (action !== 'auto-series' && !ids.length) {
    showToast('请先勾选要操作的书籍');
    return;
  }
  if (action === 'delete') {
    const ok = await confirmDialog({
      title: '永久删除选中书籍',
      message: `确定永久删除选中的 ${ids.length} 本书及其封面与阅读进度？此操作不可撤销。`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const res = await api('/api/admin/books/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ids, ...extra }),
    });
    selectedBookIds.clear();
    if ($('books-check-all')) $('books-check-all').checked = false;
    showToast(`操作完成，影响 ${res.affected} 本书`);
    await loadBooks();
    if (activeTab === 'overview') await loadStatus();
  } catch (err) {
    showToast(`批量操作失败：${err.message}`);
  }
}

/* ---------------- Slide-Over Book Drawer (with Cover Editor, Tags & Prev/Next) ---------------- */
async function prepareCoverJpegBlob(file) {
  const MAX_EDGE = 1200;
  try {
    const bmp = typeof createImageBitmap === 'function' ? await createImageBitmap(file) : null;
    if (bmp) {
      const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
      if (scale === 1 && file.type === 'image/jpeg' && file.size <= 1.2 * 1024 * 1024) {
        bmp.close?.();
        return file;
      }
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close?.();
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
      if (blob) return blob;
    }
  } catch {}
  return file;
}

async function uploadBookCover(bookId, file) {
  if (!bookId || !file) return;
  if (!file.type.startsWith('image/')) {
    showToast('请选择图片文件（JPG / PNG / WebP）');
    return;
  }
  const box = $('drawer-cover-box');
  if (box) {
    box.classList.add('is-uploading');
    const ov = box.querySelector('.drawer-cover-overlay');
    if (ov) ov.textContent = '上传中…';
  }
  try {
    const blob = await prepareCoverJpegBlob(file);
    const res = await api(`/api/books/${encodeURIComponent(bookId)}/cover`, {
      method: 'POST',
      headers: { 'content-type': blob.type || 'image/jpeg' },
      body: blob,
    });
    coverVersions.set(bookId, Date.now());
    const book = allBooks.find((b) => b.id === bookId);
    if (book) book.hasCover = true;
    showToast(`封面已更新（${fmtBytes(res?.size || blob.size)}）`);
    renderDrawerPreview(book || allBooks.find((b) => b.id === bookId));
    renderBooksTable();
  } catch (err) {
    showToast(`封面上传失败：${err.message}`);
    const book = allBooks.find((b) => b.id === bookId);
    if (book) renderDrawerPreview(book);
  }
}

async function removeBookCover(bookId) {
  if (!bookId) return;
  const ok = await confirmDialog({
    code: 'COVER / REMOVE',
    title: '移除当前封面',
    message: '确定移除此书封面？移除后前台将显示默认占位封面。',
    confirmLabel: '确认移除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/books/${encodeURIComponent(bookId)}/cover`, { method: 'DELETE' });
    coverVersions.set(bookId, Date.now());
    const book = allBooks.find((b) => b.id === bookId);
    if (book) book.hasCover = false;
    showToast('已移除封面');
    if (book) renderDrawerPreview(book);
    renderBooksTable();
  } catch (err) {
    showToast(`移除封面失败：${err.message}`);
  }
}

async function clearSystemCache() {
  const ok = await confirmDialog({
    code: 'CACHE / CLEAR',
    title: '清理缩略图与目录缓存',
    message:
      '将清空服务端生成的所有封面缩略图与目录缓存（不影响原 EPUB 文件、原封面、书库元数据与读者进度），首次访问时会自动重建。确定清理？',
    confirmLabel: '立即清理',
  });
  if (!ok) return;
  try {
    const res = await api('/api/admin/cache/clear', { method: 'POST' });
    showToast(`缓存已清理，释放 ${fmtBytes(res.freedBytes || 0)}`);
    await loadStatus();
  } catch (err) {
    showToast(`清理缓存失败：${err.message}`);
  }
}

async function reparseBook(book) {
  if (!book) return;
  try {
    await api(`/api/books/${encodeURIComponent(book.id)}/reparse`, { method: 'POST' });
    showToast(`已触发《${book.title}》后台重新解析`);
  } catch (err) {
    showToast(`触发重新解析失败：${err.message}`);
  }
}

async function openReplaceEpubDialog(book) {
  if (!book) return;
  let pickedFile = null;
  const result = await openDialog({
    code: 'BOOK / REPLACE EPUB',
    title: `替换 EPUB 文件（保留进度与书签）`,
    bodyHtml: `
      <p class="muted" style="margin:0 0 10px;">将覆盖 <strong>《${esc(book.title)}》</strong> 的原 EPUB 文件，书 ID、阅读链接及所有读者的进度与书签全部保留，并自动重建解析缓存。</p>
      <div style="margin-bottom:12px;">
        <input type="file" id="dlg-replace-epub-file" accept=".epub,application/epub+zip" class="input" />
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        <label class="chk"><input type="checkbox" id="dlg-replace-cover" /> 同时从新 EPUB 提取封面（覆盖当前封面）</label>
        <label class="chk"><input type="checkbox" id="dlg-replace-meta" /> 同时从新 EPUB 覆盖书名、作者与简介</label>
      </div>
    `,
    buttons: [
      { label: '取消', cls: 'btn-ghost', value: null },
      {
        label: '开始替换',
        cls: 'btn-primary',
        onClick: () => {
          const f = $('dlg-replace-epub-file')?.files?.[0];
          if (!f) {
            showToast('请先选择新的 .epub 文件');
            return false;
          }
          pickedFile = f;
          return {
            file: f,
            refreshCover: Boolean($('dlg-replace-cover')?.checked),
            refreshMeta: Boolean($('dlg-replace-meta')?.checked),
          };
        },
      },
    ],
  });
  if (!result || !result.file) return;
  showToast('正在上传替换 EPUB，请稍候…', 4000);
  try {
    const qs = `?refreshCover=${result.refreshCover ? '1' : '0'}&refreshMeta=${result.refreshMeta ? '1' : '0'}`;
    const res = await api(`/api/books/${encodeURIComponent(book.id)}/file${qs}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/epub+zip' },
      body: result.file,
    });
    if (res.coverUpdated) coverVersions.set(book.id, Date.now());
    showToast(`EPUB 已替换（${fmtBytes(res.size || result.file.size)}），后台预解析已启动`);
    await loadBooks();
    if (drawerBookId === book.id) openBookDrawer(book.id);
  } catch (err) {
    showToast(`替换失败：${err.message}`);
  }
}

function normalizeVolumeLabel(book, fallbackIdx) {
  const src = String(book.volume || '').trim() || String(book.title || '');
  // Preserve explicit special labels without pure volume numbers
  if (/(外传|短篇集|番外|设定集|画集)/.test(src) && !/\d+/.test(src)) {
    return src.match(/(外传|短篇集|番外|设定集|画集)/)[1];
  }
  const m =
    src.match(/(?:第\s*|vol\.?\s*|v\.?\s*|#)(\d{1,3}(?:\.\d+)?)/i) ||
    src.match(/(?:^|\s|[-_·])(\d{1,3})(?:\s*(?:卷|册|部|话|集)|$)/);
  if (m) {
    const rawNum = m[1];
    if (rawNum.includes('.')) return `第${rawNum}卷`;
    const n = Number(rawNum);
    return `第${String(n).padStart(2, '0')}卷`;
  }
  return `第${String(fallbackIdx + 1).padStart(2, '0')}卷`;
}

function extractVolumeNum(book) {
  const src = String(book.volume || '').trim() || String(book.title || '');
  const m =
    src.match(/(?:第\s*|vol\.?\s*|v\.?\s*|#)(\d{1,3}(?:\.\d+)?)/i) ||
    src.match(/(?:^|\s|[-_·])(\d{1,3})(?:\s*(?:卷|册|部|话|集)|$)/);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
}

async function openOrganizeSeriesDialog(seriesName, ids) {
  const items = allBooks
    .filter((b) => ids.includes(b.id))
    .slice()
    .sort((a, b) => {
      const na = extractVolumeNum(a);
      const nb = extractVolumeNum(b);
      if (na !== nb) return na - nb;
      return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN', { numeric: true });
    });
  if (!items.length) return;

  const card = $('app-dialog')?.querySelector('.modal-card');
  card?.classList.add('modal-card--wide');

  const bodyHtml = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
      <span class="muted">共 ${items.length} 卷，可直接修改或点击右侧一键规范卷号：</span>
      <button type="button" class="btn btn-ghost btn-sm" id="dlg-auto-norm-vol">一键规范为 第01卷…</button>
    </div>
    <div class="vol-org-list">
      ${items
        .map(
          (b, i) => `
        <div class="vol-org-row">
          <span class="vol-org-idx">${String(i + 1).padStart(2, '0')}</span>
          <span class="vol-org-title" title="${esc(b.title)}">${esc(b.title)}</span>
          <input type="text" class="input vol-org-input" data-vol-id="${esc(b.id)}" value="${esc(b.volume || '')}" placeholder="第${String(i + 1).padStart(2, '0')}卷" />
        </div>
      `
        )
        .join('')}
    </div>
  `;

  // Wire auto-normalize button right after dialog mounts
  setTimeout(() => {
    $('dlg-auto-norm-vol')?.addEventListener('click', () => {
      items.forEach((b, i) => {
        const inp = document.querySelector(`[data-vol-id="${CSS.escape(b.id)}"]`);
        if (inp) inp.value = normalizeVolumeLabel(b, i);
      });
      showToast('已按规则生成规范卷号，确认无误后点击保存');
    });
  }, 0);

  const updates = await openDialog({
    code: 'SERIES / VOLUMES',
    title: `整理分卷 · ${seriesName}`,
    bodyHtml,
    buttons: [
      { label: '取消', cls: 'btn-ghost', value: null },
      {
        label: '保存全部分卷',
        cls: 'btn-primary',
        onClick: () => {
          const out = [];
          for (const b of items) {
            const inp = document.querySelector(`[data-vol-id="${CSS.escape(b.id)}"]`);
            const nextVol = (inp?.value || '').trim();
            if (nextVol !== (b.volume || '').trim()) {
              out.push({ id: b.id, volume: nextVol });
            }
          }
          return out;
        },
      },
    ],
  });
  card?.classList.remove('modal-card--wide');
  if (!updates || !updates.length) return;
  try {
    for (const u of updates) {
      await api('/api/admin/books/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'update', ids: [u.id], patch: { volume: u.volume } }),
      });
    }
    showToast(`已更新 ${updates.length} 卷的分卷名`);
    await loadBooks();
  } catch (err) {
    showToast(`保存分卷失败：${err.message}`);
  }
}

function renderDrawerPreview(book) {
  if (!book) return;
  const preview = $('drawer-preview');
  if (!preview) return;
  const safeName = `${(book.title || book.id).replace(/[\\/:*?"<>|]/g, '_')}.epub`;
  preview.innerHTML = `
    <div id="drawer-cover-box" class="drawer-cover-box ${book.hasCover ? 'has-cover' : ''}" role="button" tabindex="0" title="点击选择、拖拽图片或 Ctrl+V 粘贴更换封面">
      ${
        book.hasCover
          ? `<img src="${coverUrl(book.id)}" alt="" />`
          : `<div class="drawer-cover-empty">NO IMG<br>点击上传</div>`
      }
      <div class="drawer-cover-overlay"><span>更换封面</span></div>
    </div>
    <div style="min-width:0;flex:1;">
      <div style="font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(book.title)}</div>
      <div class="book-id">${fmtBytes(book.size)} · 入库 ${fmtTime(book.addedAt)}</div>
      <div class="toolbar-actions" style="margin-top:8px;">
        <button type="button" class="btn btn-primary btn-sm" id="btn-drawer-upload-cover">${book.hasCover ? '更换封面' : '上传封面'}</button>
        ${book.hasCover ? `<button type="button" class="btn btn-danger-ghost btn-sm" id="btn-drawer-remove-cover">移除封面</button>` : ''}
        <a class="btn btn-ghost btn-sm" href="/read.html?id=${encodeURIComponent(book.id)}" target="_blank" rel="noreferrer">阅读</a>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-drawer-replace-epub" title="覆盖原 EPUB，保留读者进度与书签">替换 EPUB</button>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-drawer-reparse" title="清除旧解析缓存并重新后台预解析">重新解析</button>
        <a class="btn btn-ghost btn-sm" href="/api/books/${encodeURIComponent(book.id)}/file" download="${esc(safeName)}">下载</a>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-drawer-copy-link">复制链接</button>
      </div>
      <div class="drawer-cover-hint">支持点击选图、直接拖拽图片到封面，或按 <code>Ctrl+V</code> 粘贴剪贴板图片</div>
    </div>
  `;

  const box = $('drawer-cover-box');
  if (box) {
    box.addEventListener('click', () => $('drawer-cover-input')?.click());
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        $('drawer-cover-input')?.click();
      }
    });
    box.addEventListener('dragover', (e) => {
      e.preventDefault();
      box.classList.add('is-dragover');
    });
    box.addEventListener('dragleave', () => box.classList.remove('is-dragover'));
    box.addEventListener('drop', (e) => {
      e.preventDefault();
      box.classList.remove('is-dragover');
      const f = e.dataTransfer?.files?.[0];
      if (f) uploadBookCover(book.id, f);
    });
  }
  $('btn-drawer-upload-cover')?.addEventListener('click', () => $('drawer-cover-input')?.click());
  $('btn-drawer-remove-cover')?.addEventListener('click', () => removeBookCover(book.id));
  $('btn-drawer-replace-epub')?.addEventListener('click', () => openReplaceEpubDialog(book));
  $('btn-drawer-reparse')?.addEventListener('click', () => reparseBook(book));
  $('btn-drawer-copy-link')?.addEventListener('click', () => {
    const link = `${location.origin}/read.html?id=${encodeURIComponent(book.id)}`;
    copyText(link, '阅读链接已复制');
  });
}

function renderDrawerTags() {
  const chipsEl = $('edit-tags-chips');
  if (chipsEl) {
    chipsEl.innerHTML = drawerBookTags
      .map(
        (t, idx) => `
      <span class="tag-chip">${esc(t)}<button type="button" data-rm-tag="${idx}" aria-label="移除标签 ${esc(t)}">×</button></span>
    `
      )
      .join('');
  }
  const suggestEl = $('edit-tags-suggest');
  if (suggestEl) {
    const tagCounts = getAllLibraryTags();
    const candidates = [...tagCounts.keys()]
      .filter((t) => !drawerBookTags.includes(t))
      .sort((a, b) => tagCounts.get(b) - tagCounts.get(a) || a.localeCompare(b, 'zh-CN'))
      .slice(0, 8);
    suggestEl.innerHTML = candidates
      .map((t) => `<button type="button" class="tag-suggest-btn" data-add-tag="${esc(t)}">+ ${esc(t)}</button>`)
      .join('');
  }
}

function addDrawerTag(raw) {
  const parts = String(raw || '')
    .split(/[,，\n]/)
    .map((s) => s.trim().slice(0, 40))
    .filter(Boolean);
  let changed = false;
  for (const t of parts) {
    if (drawerBookTags.length >= 30) break;
    if (!drawerBookTags.includes(t)) {
      drawerBookTags.push(t);
      changed = true;
    }
  }
  if (changed) renderDrawerTags();
}

function updateDrawerNavState(id) {
  const list = getFilteredSortedBooks();
  const idx = list.findIndex((b) => b.id === id);
  const posEl = $('drawer-nav-pos');
  const prevBtn = $('drawer-prev-btn');
  const nextBtn = $('drawer-next-btn');
  const saveNextBtn = $('drawer-save-next-btn');
  if (idx < 0) {
    if (posEl) posEl.textContent = '—';
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (saveNextBtn) saveNextBtn.disabled = true;
    return;
  }
  if (posEl) posEl.textContent = `${idx + 1}/${list.length}`;
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx >= list.length - 1;
  if (saveNextBtn) saveNextBtn.disabled = idx >= list.length - 1;
}

function stepBookDrawer(delta) {
  if (!drawerBookId) return false;
  const list = getFilteredSortedBooks();
  const idx = list.findIndex((b) => b.id === drawerBookId);
  if (idx < 0) return false;
  const target = list[idx + delta];
  if (!target) return false;
  openBookDrawer(target.id);
  return true;
}

function openBookDrawer(id) {
  const book = allBooks.find((b) => b.id === id);
  if (!book) {
    showToast('未在当前书库中找到该书');
    return;
  }
  drawerBookId = book.id;
  drawerBookTags = Array.isArray(book.tags) ? book.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  $('drawer-code').textContent = `BOOK / ${book.id.slice(0, 8).toUpperCase()}`;
  $('edit-book-id').value = book.id;
  $('edit-book-title').value = book.title || '';
  $('edit-book-author').value = book.author || '';
  $('edit-book-series').value = book.series || '';
  $('edit-book-volume').value = book.volume || '';
  $('edit-book-summary').value = book.summary || '';
  $('edit-book-hidden').checked = Boolean(book.hidden);
  if ($('edit-book-tag-input')) $('edit-book-tag-input').value = '';

  renderDrawerPreview(book);
  renderDrawerTags();
  updateDrawerNavState(book.id);
  $('book-drawer-backdrop').hidden = false;
}

function closeBookDrawer() {
  drawerBookId = null;
  $('book-drawer-backdrop').hidden = true;
}

async function saveBookDrawer({ openNext = false } = {}) {
  const id = $('edit-book-id').value;
  if (!id) return;
  const pendingTag = $('edit-book-tag-input')?.value?.trim();
  if (pendingTag) {
    addDrawerTag(pendingTag);
    $('edit-book-tag-input').value = '';
  }
  const filteredBefore = getFilteredSortedBooks();
  const curIdx = filteredBefore.findIndex((b) => b.id === id);
  const nextId = openNext && curIdx >= 0 ? filteredBefore[curIdx + 1]?.id : null;

  try {
    await api(`/api/books/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: $('edit-book-title').value.trim(),
        author: $('edit-book-author').value.trim(),
        summary: $('edit-book-summary').value.trim(),
      }),
    });
    await api('/api/admin/books/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'update',
        ids: [id],
        patch: {
          series: $('edit-book-series').value.trim(),
          volume: $('edit-book-volume').value.trim(),
          tags: drawerBookTags.slice(0, 30),
          hidden: $('edit-book-hidden').checked,
        },
      }),
    });
    await loadBooks();
    if (nextId && allBooks.some((b) => b.id === nextId)) {
      showToast('已保存，已切至下一本');
      openBookDrawer(nextId);
    } else {
      closeBookDrawer();
      showToast('书籍信息已保存');
    }
  } catch (err) {
    showToast(`保存失败：${err.message}`);
  }
}

/* ---------------- Unified Ingest Center (Upload + NAS Inbox) ---------------- */
function setPendingUploadFiles(fileList) {
  const arr = [...(fileList || [])].filter((f) => /\.epub$/i.test(f.name) || f.type === 'application/epub+zip');
  pendingUploadFiles = arr;
  const btn = $('btn-upload-books');
  const queue = $('upload-queue');
  if (btn) {
    btn.disabled = !arr.length;
    btn.textContent = arr.length ? `开始上传 (${arr.length} 本)` : '开始上传';
  }
  if (!queue) return;
  if (!arr.length) {
    queue.hidden = true;
    queue.innerHTML = '';
    return;
  }
  queue.hidden = false;
  queue.innerHTML = arr
    .map(
      (f, idx) => `
    <div class="queue-row" data-qidx="${idx}">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.name)}</span>
      <span class="tag tag-neutral" data-qstatus="${idx}">${fmtBytes(f.size)} · 待上传</span>
    </div>
  `
    )
    .join('');
}

async function uploadSelectedBooks() {
  if (!pendingUploadFiles.length) return showToast('请先选择或拖入 .epub 文件');
  const files = pendingUploadFiles.slice();
  const skipDup = $('up-skip-dup').checked ? '1' : '0';
  const autoSeries = $('up-auto-series').checked ? '1' : '0';
  const btn = $('btn-upload-books');
  const wrap = $('upload-progress-wrap');
  const bar = $('upload-progress-bar');
  const text = $('upload-progress');
  btn.disabled = true;
  wrap.hidden = false;

  let ok = 0,
    dup = 0,
    fail = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const badge = document.querySelector(`[data-qstatus="${i}"]`);
    if (badge) {
      badge.className = 'tag tag-warn';
      badge.textContent = '上传中…';
    }
    text.textContent = `正在上传 (${i + 1}/${files.length})：${file.name}`;
    bar.style.width = `${Math.round((i / files.length) * 100)}%`;
    try {
      const url = `/api/books?extractMeta=1&skipDuplicate=${skipDup}&autoSeries=${autoSeries}`;
      const res = await api(url, {
        method: 'POST',
        headers: { 'content-type': 'application/epub+zip' },
        body: file,
      });
      if (res.duplicate) {
        dup += 1;
        if (badge) {
          badge.className = 'tag tag-warn';
          badge.textContent = '重复已跳过';
        }
      } else {
        ok += 1;
        if (badge) {
          badge.className = 'tag tag-ok';
          badge.textContent = '已入库';
        }
      }
    } catch (err) {
      fail += 1;
      if (badge) {
        badge.className = 'tag tag-danger';
        badge.textContent = `失败: ${err.message}`;
      }
    }
  }
  bar.style.width = '100%';
  text.textContent = `上传结束：新增 ${ok} 本，跳过重复 ${dup} 本，失败 ${fail} 本`;
  $('batch-upload-input').value = '';
  pendingUploadFiles = [];
  btn.textContent = '开始上传';
  showToast(`上传完成（新增 ${ok} 本）`);
  await loadBooks();
  await loadStatus();
}

async function loadInbox() {
  try {
    const data = await api('/api/admin/inbox');
    $('inbox-dir-label').textContent = `挂载目录：${data.dir}`;
    const files = data.files || [];
    const badge = $('inbox-badge');
    if (badge) {
      badge.textContent = String(files.length);
      badge.hidden = files.length === 0;
    }
    const tbody = $('inbox-tbody');
    if (!files.length) {
      tbody.innerHTML =
        '<tr><td colspan="4"><div class="empty-state">收件箱为空。将清洗好的 .epub 放入挂载目录后刷新即可一键入库。</div></td></tr>';
      return;
    }
    tbody.innerHTML = files
      .map(
        (f) => `
      <tr>
        <td><strong>${esc(f.name)}</strong><div class="book-id">SHA-256: ${esc(f.sha256.slice(0, 16))}…</div></td>
        <td style="font-family:var(--wk-mono);font-size:12px;">${fmtBytes(f.size)}</td>
        <td>${f.alreadyInLibrary ? '<span class="tag tag-warn">已在库中</span>' : '<span class="tag tag-ok">新书待入库</span>'}</td>
        <td style="font-family:var(--wk-mono);font-size:12px;">${fmtTime(f.mtimeMs)}</td>
      </tr>
    `
      )
      .join('');
  } catch (err) {
    showToast(`读取收件箱失败：${err.message}`);
  }
}

async function scanInbox() {
  const btn = $('btn-inbox-scan');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '扫描入库中…';
  }
  try {
    const res = await api('/api/admin/inbox/scan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        skipDuplicates: $('inbox-skip-dup')?.checked ?? true,
        autoSeries: $('inbox-auto-series')?.checked ?? true,
        removeAfterImport: $('inbox-remove-after')?.checked ?? false,
      }),
    });
    const box = $('inbox-result');
    if (box) {
      box.hidden = false;
      box.innerHTML = `扫描完成：新增入库 <strong>${res.imported.length}</strong> 本，跳过重复 <strong>${res.skipped.length}</strong> 本，失败 <strong>${res.failed.length}</strong> 本。`;
    }
    showToast(`收件箱扫描完成：新增 ${res.imported.length} 本`);
    await loadInbox();
    await loadStatus();
  } catch (err) {
    showToast(`扫描失败：${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '一键扫描入库';
    }
  }
}

/* ---------------- Series Inspect ---------------- */
async function loadInspect() {
  const tbody = $('inspect-tbody');
  if (!tbody) return;
  try {
    const data = await api('/api/admin/inspect/latest');
    allInspectSeries = Array.isArray(data.series) ? data.series : [];
    const newCount = allInspectSeries.filter((s) => s.status === 'new').length;
    const badge = $('inspect-badge');
    if (badge) {
      badge.textContent = String(newCount);
      badge.hidden = newCount === 0;
    }
    const kpis = $('inspect-kpis');
    if (kpis) {
      const last = data.lastRunAt ? fmtTime(data.lastRunAt) : '尚未巡检';
      const next = data.nextRunAt ? fmtTime(data.nextRunAt) : '未排期';
      kpis.innerHTML = `
        <div class="kpi-card archive-reg">
          <div class="kpi-label">上次巡检</div>
          <div class="kpi-val kpi-val--sm">${esc(last)}</div>
          <div class="kpi-sub">覆盖 ${allInspectSeries.length} 个系列</div>
        </div>
        <div class="kpi-card archive-reg">
          <div class="kpi-label">下次巡检</div>
          <div class="kpi-val kpi-val--sm">${esc(next)}</div>
          <div class="kpi-sub">每 10 天自动执行</div>
        </div>
        <div class="kpi-card archive-reg">
          <div class="kpi-label">有更新系列</div>
          <div class="kpi-val">${newCount}</div>
          <div class="kpi-sub">${newCount ? '可点右侧链接下载后入库' : '全部已是最新'}</div>
        </div>
        <div class="kpi-card archive-reg">
          <div class="kpi-label">未收录系列</div>
          <div class="kpi-val">${allInspectSeries.filter((s) => s.status === 'not_found').length}</div>
          <div class="kpi-sub">文库源暂未匹配到</div>
        </div>
      `;
    }
    if (data.configured === false && !allInspectSeries.length) {
      tbody.innerHTML =
        '<tr><td colspan="6"><div class="empty-state">未配置外部巡检源（环境变量 INSPECT_CATALOG_URL），系列巡检默认关闭</div></td></tr>';
      return;
    }
    renderInspectTable();
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">加载失败：${esc(err.message)}</td></tr>`;
  }
}

function renderInspectTable() {
  const tbody = $('inspect-tbody');
  if (!tbody) return;
  const list = allInspectSeries.filter((s) => {
    if (inspectFilter === 'all') return true;
    if (inspectFilter === 'ok') return s.status !== 'new' && s.status !== 'not_found';
    return s.status === inspectFilter;
  });
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6"><div class="empty-state">当前筛选下没有巡检记录</div></td></tr>';
    return;
  }
  tbody.innerHTML = list
    .map((s) => {
      const status =
        s.status === 'new'
          ? '<span class="tag tag-warn">有新卷</span>'
          : s.status === 'not_found'
            ? '<span class="tag tag-neutral">未收录</span>'
            : '<span class="tag tag-ok">已最新</span>';
      const src = s.source || {};
      let action = '<span class="muted">—</span>';
      if (src.url) {
        const label = src.type === 'external' || src.type === 'lanzou' ? '打开外部链接' : '打开来源';
        action = `<a class="btn btn-ghost btn-sm" href="${esc(src.url)}" target="_blank" rel="noreferrer">${label}</a>`;
        if (src.pwd) {
          action += ` <button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(src.pwd)}">复制密码</button>`;
        }
      }
      return `<tr>
      <td><strong>${esc(s.series)}</strong></td>
      <td>${s.ours != null ? `第 ${s.ours} 卷` : '—'}</td>
      <td>${esc(s.remoteVolume || '—')}</td>
      <td style="font-family:var(--wk-mono);font-size:12px;">${esc(s.updated || '—')}</td>
      <td>${status}</td>
      <td><div class="toolbar-actions">${action}</div></td>
    </tr>`;
    })
    .join('');
}

/* ---------------- Actionable Health Check ---------------- */
async function runHealthCheck() {
  const btn = $('btn-run-health');
  btn.disabled = true;
  btn.textContent = '体检扫描中…';
  try {
    if (!allBooks.length) await loadBooks();
    const r = await api('/api/admin/health-check', { method: 'POST' });
    const issueCount =
      (r.missingEpub?.length || 0) +
      (r.brokenEpub?.length || 0) +
      (r.missingCover?.length || 0) +
      (r.duplicateSha256?.length || 0) +
      (r.duplicateTitle?.length || 0);
    const hBadge = $('health-badge');
    if (hBadge) {
      hBadge.textContent = String(issueCount);
      hBadge.hidden = issueCount === 0;
    }

    const renderBookActions = (id) =>
      id
        ? `<div class="toolbar-actions">
           <button type="button" class="btn btn-ghost btn-sm" data-health-edit="${esc(id)}">编辑</button>
           <button type="button" class="btn btn-danger-ghost btn-sm" data-health-del="${esc(id)}">删除</button>
         </div>`
        : '';

    const groups = [
      [
        '缺失 EPUB 文件',
        r.missingEpub || [],
        (x) =>
          `<span><strong>${esc(x.title)}</strong> <span class="book-id">(${esc(x.id.slice(0, 8))})</span></span>${renderBookActions(x.id)}`,
      ],
      [
        '损坏或空章节 EPUB',
        r.brokenEpub || [],
        (x) =>
          `<span><strong>${esc(x.title)}</strong> — <span class="muted">${esc(x.error)}</span></span>${renderBookActions(x.id)}`,
      ],
      [
        '缺失封面',
        r.missingCover || [],
        (x) => `<span><strong>${esc(x.title)}</strong> · ${esc(x.author || '佚名')}</span>${renderBookActions(x.id)}`,
      ],
      [
        'SHA-256 完全重复',
        r.duplicateSha256 || [],
        (g) =>
          `<span>${g.books.map((b) => `<strong>${esc(b.title)}</strong>`).join(' / ')} <span class="tag tag-warn">${g.books.length} 份</span></span>${renderBookActions(g.books[1]?.id)}`,
      ],
      [
        '书名 + 作者疑似重复',
        r.duplicateTitle || [],
        (g) =>
          `<span><strong>${esc(g.title)}</strong> · ${esc(g.author || '佚名')} <span class="tag tag-warn">${g.books.length} 份</span></span>${renderBookActions(g.books[1]?.id)}`,
      ],
    ];

    $('health-output').innerHTML = `
      <div class="callout">已完成扫描：共检查 <strong>${r.totalBooks}</strong> 本书，发现 <strong>${issueCount}</strong> 项异常（${fmtTime(r.checkedAt)}）</div>
      ${groups
        .map(
          ([label, list, fmt]) => `
        <div class="health-group">
          <div class="health-group-head">
            <h3>${esc(label)} <span class="tag ${list.length ? 'tag-warn' : 'tag-ok'}">${list.length}</span></h3>
          </div>
          ${
            list.length
              ? `<ul class="health-list">${list.map((item) => `<li class="health-item">${fmt(item)}</li>`).join('')}</ul>`
              : '<div class="muted">全部正常</div>'
          }
        </div>
      `
        )
        .join('')}
    `;
  } catch (err) {
    showToast(`体检失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始全库体检';
  }
}

/* ---------------- Config, Invite Gate & Profiles ---------------- */
async function loadConfig() {
  try {
    currentConfig = await api('/api/admin/config');
    renderConfig();
  } catch (err) {
    showToast(`读取配置失败：${err.message}`);
  }
}

function renderConfig() {
  const toggle = $('invite-gate-toggle');
  toggle.checked = Boolean(currentConfig.inviteGateEnabled);
  $('invite-gate-label').textContent = currentConfig.inviteGateEnabled ? '已开启' : '已关闭';

  const list = $('invite-codes-list');
  const codes = currentConfig.inviteCodes || [];
  list.innerHTML = codes.length
    ? codes
        .map(
          (code) => `
        <span class="code-chip">
          <span>${esc(code)}</span>
          <button type="button" data-copy-code="${esc(code)}" title="复制">复制</button>
          ${codes.length > 1 ? `<button type="button" data-del-code="${esc(code)}" title="删除">✕</button>` : ''}
        </span>
      `
        )
        .join('')
    : '<span class="muted">暂无邀请码</span>';
}

async function saveConfigPatch(patch) {
  try {
    const res = await api('/api/admin/config', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    currentConfig = res.config;
    renderConfig();
    showToast('访问配置已保存');
  } catch (err) {
    showToast(`保存配置失败：${err.message}`);
  }
}

async function loadProfiles() {
  try {
    const data = await api('/api/admin/profiles');
    allProfiles = data.profiles || [];
    renderProfilesTable();
  } catch (err) {
    showToast(`加载读者失败：${err.message}`);
  }
}

function renderProfilesTable() {
  const q = ($('profile-search')?.value || '').trim().toLowerCase();
  const list = q
    ? allProfiles.filter(
        (p) =>
          String(p.nickname || '')
            .toLowerCase()
            .includes(q) ||
          String(p.id || '')
            .toLowerCase()
            .includes(q)
      )
    : allProfiles;
  $('profiles-count-label').textContent = `${list.length} / ${allProfiles.length} 位读者`;
  const tbody = $('profiles-tbody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5"><div class="empty-state">暂无匹配读者档案</div></td></tr>';
    return;
  }
  tbody.innerHTML = list
    .map(
      (p) => `
    <tr>
      <td><strong>${esc(p.nickname)}</strong><div class="book-id">${esc(p.id.slice(0, 8))} · v${p.tokenVersion || 0}</div></td>
      <td>${p.disabled ? '<span class="tag tag-danger">已禁用</span>' : '<span class="tag tag-ok">正常</span>'}</td>
      <td>${p.progressCount || 0} 本进度 · ${p.bookmarkCount || 0} 书签</td>
      <td style="font-family:var(--wk-mono);font-size:12px;">${fmtTime(p.lastSeen)}</td>
      <td>
        <div class="toolbar-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-prof-disable="${esc(p.id)}" data-next="${p.disabled ? '0' : '1'}">${p.disabled ? '启用' : '禁用'}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-prof-kick="${esc(p.id)}">踢下线</button>
          <button type="button" class="btn btn-ghost btn-sm" data-prof-rotate="${esc(p.id)}" data-prof-name="${esc(p.nickname)}">重置码</button>
          <button type="button" class="btn btn-danger-ghost btn-sm" data-prof-del="${esc(p.id)}" data-prof-name="${esc(p.nickname)}">删除</button>
        </div>
      </td>
    </tr>
  `
    )
    .join('');
}

/* ---------------- Activity Logs & Agent API Cards ---------------- */
async function loadLogs() {
  try {
    const data = await api('/api/admin/logs?limit=120');
    allLogs = data.items || [];
    renderLogs();
  } catch (err) {
    if ($('log-list')) $('log-list').innerHTML = `<p class="muted">日志加载失败：${esc(err.message)}</p>`;
  }
}

function logRowsHtml(items) {
  if (!items.length) return '<div class="empty-state">暂无活动记录</div>';
  return items
    .map((item) => {
      const label = LOG_TYPE_LABEL[item.type] || item.type || '日志';
      const cls = item.type === 'delete' ? 'tag-danger' : item.type === 'inspect' ? 'tag-warn' : 'tag-neutral';
      return `<div class="log-row">
      <span class="log-time">${fmtTime(item.at)}</span>
      <span class="tag ${cls}" style="justify-content:center;">${esc(label)}</span>
      <span class="log-title" title="${esc(item.title || '')}">${esc(item.title || '')}</span>
      <span class="log-detail" title="${esc(item.detail || '')}">${esc(item.detail || '')}</span>
    </div>`;
    })
    .join('');
}

function renderLogs() {
  if ($('overview-activity')) {
    $('overview-activity').innerHTML = logRowsHtml(allLogs.slice(0, 12));
  }
  const el = $('log-list');
  if (!el) return;
  const q = ($('log-search')?.value || '').trim().toLowerCase();
  const filtered = allLogs.filter((item) => {
    if (logFilterType !== 'all' && item.type !== logFilterType) return false;
    if (q) {
      const hay = `${item.title || ''} ${item.detail || ''} ${item.type || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  el.innerHTML = logRowsHtml(filtered);
}

function getApiSnippets() {
  const origin = location.origin;
  return [
    {
      label: '1. 按 SHA-256 或关键词查重（含隐藏书）',
      cmd: `curl -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/api/admin/books?sha256=<FILE_SHA256>"`,
    },
    {
      label: '2. 上传 EPUB（自动提元数据/封面/系列 + 去重）',
      cmd: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/epub+zip" --data-binary @book.epub "${origin}/api/books?extractMeta=1&skipDuplicate=1&autoSeries=1"`,
    },
    {
      label: '3. 触发 NAS 挂载收件箱扫描入库',
      cmd: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"skipDuplicates":true,"autoSeries":true,"removeAfterImport":true}' "${origin}/api/admin/inbox/scan"`,
    },
    {
      label: '4. 全库自动归类系列',
      cmd: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"action":"auto-series"}' "${origin}/api/admin/books/batch"`,
    },
    {
      label: '5. 全库健康体检 / 获取运行状态',
      cmd: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/api/admin/health-check"\ncurl -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/api/admin/status"`,
    },
  ];
}

function renderAgentApiCards() {
  const host = $('agent-api-cards');
  if (!host) return;
  const snippets = getApiSnippets();
  host.innerHTML = snippets
    .map(
      (s, idx) => `
    <div class="api-snippet">
      <div class="api-snippet__head">
        <span>${esc(s.label)}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-copy-api="${idx}">复制</button>
      </div>
      <pre>${esc(s.cmd)}</pre>
    </div>
  `
    )
    .join('');
}

/* ---------------- Global Command Palette (⌘K / Ctrl+K) ---------------- */
function getCommandItems(q) {
  const query = (q || '').trim().toLowerCase();
  const base = [
    ...Object.entries(TAB_META).map(([id, m]) => ({
      title: `前往：${m.title}`,
      sub: m.code,
      run: () => switchTab(id),
    })),
    {
      title: '执行：一键扫描 NAS 收件箱',
      sub: 'ACTION',
      run: () => {
        switchTab('ingest');
        scanInbox();
      },
    },
    {
      title: '执行：运行全库健康体检',
      sub: 'ACTION',
      run: () => {
        switchTab('health');
        runHealthCheck();
      },
    },
    { title: '执行：全库自动归类系列', sub: 'ACTION', run: () => runBatchBooks('auto-series') },
    {
      title: '执行：导出 JSON 快照',
      sub: 'BACKUP',
      run: () => {
        location.href = '/api/admin/snapshot';
      },
    },
    {
      title: '安全：修改管理员后台密码',
      sub: 'SECURITY',
      run: () => {
        switchTab('ops');
        setTimeout(() => $('admin-pwd-new')?.focus(), 50);
      },
    },
    { title: '界面：切换浅色 / 深色主题', sub: 'THEME', run: () => toggleTheme() },
  ];

  const bookHits = allBooks
    .filter((b) => !query || `${b.title} ${b.author} ${b.series} ${b.id}`.toLowerCase().includes(query))
    .slice(0, query ? 12 : 4)
    .map((b) => ({
      title: `编辑书籍：《${b.title}》`,
      sub: b.series || b.author || b.id.slice(0, 8),
      run: () => {
        switchTab('books');
        openBookDrawer(b.id);
      },
    }));

  const matchedBase = query ? base.filter((x) => `${x.title} ${x.sub}`.toLowerCase().includes(query)) : base;

  return [...matchedBase, ...bookHits];
}

function renderCmdResults() {
  const host = $('cmd-results');
  const items = getCommandItems($('cmd-input')?.value || '');
  cmdActiveIdx = Math.max(0, Math.min(cmdActiveIdx, Math.max(0, items.length - 1)));
  if (!items.length) {
    host.innerHTML = '<div class="empty-state">没有匹配的命令或书籍</div>';
    return;
  }
  host.innerHTML = items
    .map(
      (item, i) => `
    <button type="button" class="cmd-item${i === cmdActiveIdx ? ' is-active' : ''}" data-cmd-idx="${i}">
      <span>${esc(item.title)}</span>
      <span class="cmd-item__sub">${esc(item.sub)}</span>
    </button>
  `
    )
    .join('');
  host._items = items;
}

function openCmdPalette() {
  if (!allBooks.length) void loadBooks();
  const wrap = $('cmd-palette');
  wrap.hidden = false;
  $('cmd-input').value = '';
  cmdActiveIdx = 0;
  renderCmdResults();
  setTimeout(() => $('cmd-input').focus(), 20);
}

function closeCmdPalette() {
  $('cmd-palette').hidden = true;
}

/* ---------------- Admin Password Settings ---------------- */
let adminSessionMeta = {
  tokenConfigured: false,
  envTokenConfigured: false,
  passwordSource: 'none',
  passwordUpdatedAt: null,
};

function renderPasswordCard() {
  const pill = $('admin-pwd-status-pill');
  const curWrap = $('admin-pwd-current-wrap');
  const curInput = $('admin-pwd-current');
  const resetBtn = $('btn-reset-admin-password');
  const errEl = $('admin-pwd-error');
  if (errEl) errEl.hidden = true;

  const src = adminSessionMeta.passwordSource || (adminSessionMeta.tokenConfigured ? 'env' : 'none');
  if (pill) {
    if (src === 'custom') {
      const t = adminSessionMeta.passwordUpdatedAt ? fmtTime(adminSessionMeta.passwordUpdatedAt) : '';
      pill.textContent = t ? `自定义密码 · 更新于 ${t}` : '自定义密码已启用';
      pill.className = 'pill pill-ok';
    } else if (src === 'env') {
      pill.textContent = '使用环境变量 ADMIN_TOKEN';
      pill.className = 'pill';
    } else {
      pill.textContent = '未设置密码（仅本机可写）';
      pill.className = 'pill pill-warn';
    }
  }
  const needCurrent = Boolean(adminSessionMeta.tokenConfigured);
  if (curWrap) curWrap.hidden = !needCurrent;
  if (curInput) curInput.required = needCurrent;
  if (resetBtn) {
    resetBtn.hidden = src !== 'custom';
    resetBtn.textContent = adminSessionMeta.envTokenConfigured
      ? '恢复为环境变量 ADMIN_TOKEN'
      : '清除自定义密码（恢复无密码）';
  }
}

$('admin-password-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('admin-pwd-error');
  const btn = $('btn-save-admin-password');
  if (errEl) errEl.hidden = true;

  const currentPassword = $('admin-pwd-current')?.value || '';
  const newPassword = $('admin-pwd-new')?.value || '';
  const confirmPassword = $('admin-pwd-confirm')?.value || '';

  if (newPassword.length < 4 || newPassword.length > 128 || !newPassword.trim()) {
    if (errEl) {
      errEl.textContent = '新密码长度需在 4 到 128 个字符之间，且不能全为空格';
      errEl.hidden = false;
    }
    return;
  }
  if (newPassword !== confirmPassword) {
    if (errEl) {
      errEl.textContent = '两次输入的新密码不一致';
      errEl.hidden = false;
    }
    return;
  }

  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/admin/password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    adminSessionMeta = {
      tokenConfigured: Boolean(res.tokenConfigured),
      envTokenConfigured: Boolean(res.envTokenConfigured),
      passwordSource: res.passwordSource || 'custom',
      passwordUpdatedAt: res.passwordUpdatedAt || Date.now(),
    };
    $('admin-pwd-current').value = '';
    $('admin-pwd-new').value = '';
    $('admin-pwd-confirm').value = '';
    renderPasswordCard();
    showToast('管理员密码已更新，其他设备的旧登录已自动失效');
    loadLogs();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || '保存密码失败';
      errEl.hidden = false;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('btn-reset-admin-password')?.addEventListener('click', async () => {
  const fallbackDesc = adminSessionMeta.envTokenConfigured
    ? '清除自定义密码后，后台将恢复使用环境变量 ADMIN_TOKEN 登录。'
    : '清除自定义密码后，服务端将恢复为无密码模式（仅本机 loopback 可写）。';
  const ok = await confirmDialog({
    code: 'SECURITY / RESET',
    title: '恢复默认管理员认证方式',
    message: fallbackDesc + '确定继续？',
    confirmLabel: '确认清除',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api('/api/admin/password', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    adminSessionMeta = {
      tokenConfigured: Boolean(res.tokenConfigured),
      envTokenConfigured: Boolean(res.envTokenConfigured),
      passwordSource: res.passwordSource || 'none',
      passwordUpdatedAt: res.passwordUpdatedAt || null,
    };
    renderPasswordCard();
    showToast('已清除自定义密码');
    loadLogs();
  } catch (err) {
    showToast(`操作失败：${err.message}`);
  }
});

/* ---------------- Boot & Events ---------------- */
async function boot() {
  syncThemeLabel();
  try {
    const sess = await api('/api/admin/session');
    adminSessionMeta = {
      tokenConfigured: Boolean(sess.tokenConfigured),
      envTokenConfigured: Boolean(sess.envTokenConfigured),
      passwordSource: sess.passwordSource || (sess.tokenConfigured ? 'env' : 'none'),
      passwordUpdatedAt: sess.passwordUpdatedAt || null,
    };
    if (sess.admin) {
      $('login-view').hidden = true;
      $('admin-app').hidden = false;
      renderPasswordCard();
      const hashTab = location.hash.replace(/^#/, '');
      switchTab(TAB_META[hashTab] ? hashTab : 'overview', { updateHash: false });
      void loadBooks();
      void loadInspect();
    } else {
      $('admin-app').hidden = true;
      $('login-view').hidden = false;
    }
  } catch {
    $('admin-app').hidden = true;
    $('login-view').hidden = false;
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('login-error');
  errEl.hidden = true;
  const token = $('admin-token-input').value.trim();
  try {
    await api('/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    $('admin-token-input').value = '';
    await boot();
  } catch (err) {
    errEl.textContent = err.message || '登录失败';
    errEl.hidden = false;
  }
});

$('login-theme-btn')?.addEventListener('click', toggleTheme);
$('btn-theme-toggle')?.addEventListener('click', toggleTheme);
$('btn-menu-toggle')?.addEventListener('click', () => setMobileSidebar(true));
$('sidebar-backdrop')?.addEventListener('click', () => setMobileSidebar(false));
$('btn-open-cmd')?.addEventListener('click', openCmdPalette);

$('btn-logout').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
  await boot();
});

$('btn-refresh-all').addEventListener('click', () => {
  switchTab(activeTab, { updateHash: false });
  showToast('已刷新当前视图');
});

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// Overview quick actions
document.querySelectorAll('[data-quick]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const act = btn.dataset.quick;
    if (act === 'ingest-upload') {
      switchTab('ingest');
      $('batch-upload-input')?.click();
    }
    if (act === 'inbox-scan') {
      switchTab('ingest');
      scanInbox();
    }
    if (act === 'auto-series') runBatchBooks('auto-series');
    if (act === 'run-health') {
      switchTab('health');
      runHealthCheck();
    }
  });
});

// Overview activity / errors switcher
$('overview-log-tabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ov-log]');
  if (!btn) return;
  const mode = btn.dataset.ovLog;
  $('overview-log-tabs')
    .querySelectorAll('.seg-btn')
    .forEach((b) => b.classList.toggle('active', b === btn));
  $('overview-activity').hidden = mode !== 'activity';
  $('status-errors').hidden = mode !== 'errors';
});

// Books filters, sort, view mode
$('book-search').addEventListener('input', () => {
  clearTimeout(loadBooks._t);
  loadBooks._t = setTimeout(loadBooks, 180);
});
$('book-filter-status')?.addEventListener('change', () => {
  booksPage = 1;
  renderBooksTable();
});
$('book-filter-series')?.addEventListener('change', () => {
  booksPage = 1;
  renderBooksTable();
});
$('book-filter-tag')?.addEventListener('change', () => {
  booksPage = 1;
  renderBooksTable();
});
$('book-sort')?.addEventListener('change', renderBooksTable);
$('btn-reset-filters')?.addEventListener('click', () => {
  $('book-search').value = '';
  $('book-filter-status').value = 'all';
  $('book-filter-series').value = '';
  if ($('book-filter-tag')) $('book-filter-tag').value = '';
  $('book-sort').value = 'addedDesc';
  loadBooks();
});
$('books-view-toggle')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-bview]');
  if (!btn) return;
  booksViewMode = btn.dataset.bview;
  $('books-view-toggle')
    .querySelectorAll('.seg-btn')
    .forEach((b) => b.classList.toggle('active', b === btn));
  renderBooksTable();
});
$('btn-go-upload')?.addEventListener('click', () => {
  switchTab('ingest');
  $('batch-upload-input')?.click();
});

$('books-check-all').addEventListener('change', (e) => {
  const on = e.target.checked;
  const filtered = getFilteredSortedBooks();
  if (on) filtered.forEach((b) => selectedBookIds.add(b.id));
  else filtered.forEach((b) => selectedBookIds.delete(b.id));
  renderBooksTable();
});

$('books-tbody').addEventListener('click', async (e) => {
  const chk = e.target.closest('.book-chk');
  if (chk) {
    const id = chk.dataset.id;
    const isChecked = chk.checked;
    if (e.shiftKey && lastCheckedBookId && lastCheckedBookId !== id) {
      const visibleIds = [...document.querySelectorAll('#books-tbody .book-chk')].map((el) => el.dataset.id);
      const a = visibleIds.indexOf(lastCheckedBookId);
      const b = visibleIds.indexOf(id);
      if (a >= 0 && b >= 0) {
        const [start, end] = a < b ? [a, b] : [b, a];
        for (let i = start; i <= end; i++) {
          if (isChecked) selectedBookIds.add(visibleIds[i]);
          else selectedBookIds.delete(visibleIds[i]);
        }
        lastCheckedBookId = id;
        return renderBooksTable();
      }
    }
    if (isChecked) selectedBookIds.add(id);
    else selectedBookIds.delete(id);
    lastCheckedBookId = id;
    updateBulkBar();
    return;
  }

  const orgBtn = e.target.closest('[data-organize-series]');
  if (orgBtn) {
    const name = orgBtn.dataset.organizeSeries;
    const ids = (orgBtn.dataset.groupIds || '').split(',').filter(Boolean);
    return openOrganizeSeriesDialog(name, ids);
  }

  const renameBtn = e.target.closest('[data-rename-series]');
  if (renameBtn) {
    const oldName = renameBtn.dataset.renameSeries;
    const ids = (renameBtn.dataset.groupIds || '').split(',').filter(Boolean);
    if (!ids.length) return;
    const nextName = await promptDialog({
      code: 'SERIES / RENAME',
      title: `重命名系列「${oldName}」`,
      message: `将同时更新该系列下全部 ${ids.length} 卷的系列名：`,
      defaultValue: oldName,
      placeholder: '输入新系列名…',
      confirmLabel: '确认重命名',
    });
    if (nextName === null) return;
    if (!nextName || nextName === oldName) return;
    try {
      const res = await api('/api/admin/books/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'update', ids, patch: { series: nextName } }),
      });
      showToast(`已重命名系列，更新 ${res.affected} 卷`);
      await loadBooks();
    } catch (err) {
      showToast(`重命名失败：${err.message}`);
    }
    return;
  }

  const groupBtn = e.target.closest('[data-select-group]');
  if (groupBtn) {
    const ids = groupBtn.dataset.selectGroup.split(',').filter(Boolean);
    const allIn = ids.every((id) => selectedBookIds.has(id));
    ids.forEach((id) => (allIn ? selectedBookIds.delete(id) : selectedBookIds.add(id)));
    return renderBooksTable();
  }
  const editBtn = e.target.closest('[data-edit]');
  if (editBtn) return openBookDrawer(editBtn.dataset.edit);

  const hideBtn = e.target.closest('[data-toggle-hide]');
  if (hideBtn) {
    const id = hideBtn.dataset.toggleHide;
    const book = allBooks.find((b) => b.id === id);
    if (!book) return;
    await api('/api/admin/books/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: book.hidden ? 'unhide' : 'hide', ids: [id] }),
    });
    showToast(book.hidden ? '已取消隐藏' : '已隐藏该书');
    return loadBooks();
  }
});

// Bulk bar actions
$('btn-auto-series-all').addEventListener('click', () => runBatchBooks('auto-series'));
$('btn-batch-hide').addEventListener('click', () => runBatchBooks('hide'));
$('btn-batch-unhide').addEventListener('click', () => runBatchBooks('unhide'));
$('btn-batch-delete').addEventListener('click', () => runBatchBooks('delete'));
$('btn-batch-clear').addEventListener('click', () => {
  selectedBookIds.clear();
  renderBooksTable();
});
$('btn-batch-unseries').addEventListener('click', () => runBatchBooks('update', { patch: { series: '' } }));

$('btn-batch-series').addEventListener('click', async () => {
  if (selectedBookIds.size < 2) return showToast('请至少勾选 2 本同系列书籍再整合');
  const picked = allBooks.filter((b) => selectedBookIds.has(b.id));
  const guess =
    picked.find((b) => b.series)?.series ||
    (picked[0]?.title || '')
      .replace(/[\s\-_·]*?(第?[0-9一二三四五六七八九十百]+[卷册部话集]|vol\.?\s*\d+|\d+)\s*$/i, '')
      .trim();
  const series = await promptDialog({
    code: 'BATCH / SERIES',
    title: `整合 ${selectedBookIds.size} 本书为同一系列`,
    message: '3D 书架与随机精选将合并为一张系列卡展示。可输入新系列名或选择已有系列：',
    defaultValue: guess,
    placeholder: '输入系列名…',
    datalistId: 'series-datalist',
    confirmLabel: '应用系列名',
  });
  if (series === null) return;
  if (!series) return showToast('系列名称不能为空');
  runBatchBooks('update', { patch: { series } });
});

$('btn-batch-author').addEventListener('click', async () => {
  if (!selectedBookIds.size) return;
  const picked = allBooks.filter((b) => selectedBookIds.has(b.id));
  const author = await promptDialog({
    code: 'BATCH / AUTHOR',
    title: `批量修改 ${selectedBookIds.size} 本书作者`,
    defaultValue: picked[0]?.author || '',
    placeholder: '输入统一作者名…',
    confirmLabel: '批量保存',
  });
  if (author === null) return;
  if (!author) return showToast('作者名不能为空');
  runBatchBooks('update', { patch: { author } });
});

$('books-pagination')?.addEventListener('click', (e) => {
  if (e.target.closest('#btn-page-prev')) {
    booksPage = Math.max(1, booksPage - 1);
    renderBooksTable();
  }
  if (e.target.closest('#btn-page-next')) {
    booksPage += 1;
    renderBooksTable();
  }
});
$('books-pagination')?.addEventListener('change', (e) => {
  const sel = e.target.closest('#books-pagesize-sel');
  if (!sel) return;
  booksPageSize = Number(sel.value) || 0;
  booksPage = 1;
  renderBooksTable();
});

$('btn-clear-cache')?.addEventListener('click', clearSystemCache);
$('btn-ops-clear-cache')?.addEventListener('click', clearSystemCache);

$('btn-batch-tags')?.addEventListener('click', async () => {
  if (!selectedBookIds.size) return;
  const picked = allBooks.filter((b) => selectedBookIds.has(b.id));
  const existingCounts = new Map();
  for (const b of picked) {
    for (const t of Array.isArray(b.tags) ? b.tags : []) {
      existingCounts.set(t, (existingCounts.get(t) || 0) + 1);
    }
  }
  const existingList = [...existingCounts.keys()].sort((a, b) => existingCounts.get(b) - existingCounts.get(a));
  let mode = 'add';

  setTimeout(() => {
    $('dlg-tag-mode')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tmode]');
      if (!btn) return;
      mode = btn.dataset.tmode;
      $('dlg-tag-mode')
        .querySelectorAll('.seg-btn')
        .forEach((b) => b.classList.toggle('active', b === btn));
    });
    $('dlg-tag-picks')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pick-tag]');
      if (!btn) return;
      const inp = $('dlg-batch-tag-input');
      if (!inp) return;
      const cur = inp.value
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const t = btn.dataset.pickTag;
      if (!cur.includes(t)) cur.push(t);
      inp.value = cur.join(', ');
      inp.focus();
    });
  }, 0);

  const result = await openDialog({
    code: 'BATCH / TAGS',
    title: `批量管理 ${selectedBookIds.size} 本书的标签`,
    bodyHtml: `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;">
        <span class="muted">操作模式：</span>
        <div class="seg-tabs" id="dlg-tag-mode">
          <button type="button" class="seg-btn active" data-tmode="add">追加标签</button>
          <button type="button" class="seg-btn" data-tmode="remove">移除标签</button>
        </div>
      </div>
      <input type="text" id="dlg-batch-tag-input" class="input" placeholder="输入标签，逗号分隔（如：异世界, 完结）" />
      ${
        existingList.length
          ? `
        <div class="muted" style="font-size:11.5px;margin-top:8px;">已选书籍当前包含的标签（点击快速填入）：</div>
        <div class="tag-suggest" id="dlg-tag-picks">
          ${existingList
            .slice(0, 14)
            .map(
              (t) =>
                `<button type="button" class="tag-suggest-btn" data-pick-tag="${esc(t)}">#${esc(t)} (${existingCounts.get(t)})</button>`
            )
            .join('')}
        </div>
      `
          : ''
      }
    `,
    buttons: [
      { label: '取消', cls: 'btn-ghost', value: null },
      {
        label: '应用修改',
        cls: 'btn-primary',
        onClick: () => ({ mode, raw: ($('dlg-batch-tag-input')?.value || '').trim() }),
      },
    ],
  });
  if (!result) return;
  const targetTags = result.raw
    .split(/[,，\s]+/)
    .map((s) => s.trim().slice(0, 40))
    .filter(Boolean);
  if (!targetTags.length) return showToast('请输入至少一个标签');
  try {
    const groups = new Map();
    const removeSet = new Set(targetTags);
    for (const b of picked) {
      const cur = Array.isArray(b.tags) ? b.tags : [];
      const next =
        result.mode === 'remove'
          ? cur.filter((t) => !removeSet.has(t))
          : [...new Set([...cur, ...targetTags])].slice(0, 30);
      const sig = JSON.stringify(next);
      if (!groups.has(sig)) groups.set(sig, { tags: next, ids: [] });
      groups.get(sig).ids.push(b.id);
    }
    let total = 0;
    for (const g of groups.values()) {
      const res = await api('/api/admin/books/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'update', ids: g.ids, patch: { tags: g.tags } }),
      });
      total += Number(res.affected) || g.ids.length;
    }
    selectedBookIds.clear();
    if ($('books-check-all')) $('books-check-all').checked = false;
    showToast(
      `${result.mode === 'remove' ? '已从' : '已为'} ${total} 本书${result.mode === 'remove' ? '移除' : '追加'}标签：${targetTags.join('、')}`
    );
    await loadBooks();
  } catch (err) {
    showToast(`批量标签操作失败：${err.message}`);
  }
});

// Slide-Over Drawer
$('edit-modal-close').addEventListener('click', closeBookDrawer);
$('drawer-prev-btn')?.addEventListener('click', () => stepBookDrawer(-1));
$('drawer-next-btn')?.addEventListener('click', () => stepBookDrawer(1));
$('drawer-save-next-btn')?.addEventListener('click', () => saveBookDrawer({ openNext: true }));
$('book-drawer-backdrop').addEventListener('click', (e) => {
  if (e.target === $('book-drawer-backdrop')) closeBookDrawer();
});

$('drawer-cover-input')?.addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (f && drawerBookId) uploadBookCover(drawerBookId, f);
});

// Paste image from clipboard when Book Drawer is open
window.addEventListener('paste', (e) => {
  if ($('book-drawer-backdrop').hidden || !drawerBookId) return;
  const items = e.clipboardData?.items || [];
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        uploadBookCover(drawerBookId, file);
        return;
      }
    }
  }
});

// Tag chip editor events
$('edit-tags-wrap')?.addEventListener('click', (e) => {
  const rm = e.target.closest('[data-rm-tag]');
  if (rm) {
    drawerBookTags.splice(Number(rm.dataset.rmTag), 1);
    renderDrawerTags();
    return;
  }
  $('edit-book-tag-input')?.focus();
});
$('edit-book-tag-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
    e.preventDefault();
    const val = e.target.value.trim();
    if (val) {
      addDrawerTag(val);
      e.target.value = '';
    }
  } else if (e.key === 'Backspace' && !e.target.value && drawerBookTags.length) {
    drawerBookTags.pop();
    renderDrawerTags();
  }
});
$('edit-tags-suggest')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-add-tag]');
  if (btn) addDrawerTag(btn.dataset.addTag);
});

$('drawer-delete-btn').addEventListener('click', async () => {
  const id = $('edit-book-id').value;
  const title = $('edit-book-title').value || '该书籍';
  const ok = await confirmDialog({
    title: '删除书籍',
    message: `确定永久删除《${title}》及其封面和阅读进度？`,
    confirmLabel: '永久删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeBookDrawer();
    showToast('已删除书籍');
    await loadBooks();
  } catch (err) {
    showToast(`删除失败：${err.message}`);
  }
});

$('edit-book-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveBookDrawer({ openNext: false });
});

// Drag-and-Drop Upload
const dz = $('upload-dropzone');
if (dz) {
  dz.addEventListener('click', () => $('batch-upload-input').click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      $('batch-upload-input').click();
    }
  });
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('is-dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('is-dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('is-dragover');
    setPendingUploadFiles(e.dataTransfer?.files);
  });
}
$('batch-upload-input').addEventListener('change', (e) => setPendingUploadFiles(e.target.files));
$('btn-upload-books').addEventListener('click', uploadSelectedBooks);

// Inbox, Health, Inspect, Logs
$('btn-inbox-refresh').addEventListener('click', loadInbox);
$('btn-inbox-scan').addEventListener('click', scanInbox);
$('btn-run-health').addEventListener('click', runHealthCheck);
$('btn-inspect-refresh')?.addEventListener('click', loadInspect);
$('btn-log-refresh')?.addEventListener('click', loadLogs);

$('inspect-filter-tabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ifilter]');
  if (!btn) return;
  inspectFilter = btn.dataset.ifilter;
  $('inspect-filter-tabs')
    .querySelectorAll('.seg-btn')
    .forEach((b) => b.classList.toggle('active', b === btn));
  renderInspectTable();
});
$('inspect-tbody')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy]');
  if (btn) copyText(btn.dataset.copy, '网盘密码已复制');
});

$('health-output')?.addEventListener('click', async (e) => {
  const editBtn = e.target.closest('[data-health-edit]');
  if (editBtn) return openBookDrawer(editBtn.dataset.healthEdit);
  const delBtn = e.target.closest('[data-health-del]');
  if (delBtn) {
    const id = delBtn.dataset.healthDel;
    const ok = await confirmDialog({
      title: '删除异常书籍',
      message: '确定永久删除该异常书籍及其封面与进度？',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    await api(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showToast('已删除');
    await loadBooks();
    await runHealthCheck();
  }
});

// Invite Gate & Profiles
$('invite-gate-toggle').addEventListener('change', (e) => saveConfigPatch({ inviteGateEnabled: e.target.checked }));
$('btn-gen-invite').addEventListener('click', () => saveConfigPatch({ addRandomCode: true }));
$('btn-add-custom-invite').addEventListener('click', () => {
  const code = $('new-invite-input').value.trim();
  if (!code) return showToast('请输入邀请码');
  $('new-invite-input').value = '';
  saveConfigPatch({ inviteCodes: [...(currentConfig.inviteCodes || []), code] });
});
$('invite-codes-list').addEventListener('click', (e) => {
  const copyBtn = e.target.closest('[data-copy-code]');
  if (copyBtn) return copyText(copyBtn.dataset.copyCode, `已复制邀请码：${copyBtn.dataset.copyCode}`);
  const delBtn = e.target.closest('[data-del-code]');
  if (delBtn) {
    const next = (currentConfig.inviteCodes || []).filter((c) => c !== delBtn.dataset.delCode);
    return saveConfigPatch({ inviteCodes: next });
  }
});

$('profile-search')?.addEventListener('input', renderProfilesTable);
$('profiles-tbody').addEventListener('click', async (e) => {
  const disBtn = e.target.closest('[data-prof-disable]');
  if (disBtn) {
    const disabled = disBtn.dataset.next === '1';
    await api(`/api/admin/profiles/${encodeURIComponent(disBtn.dataset.profDisable)}/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disabled }),
    });
    showToast(disabled ? '已禁用该同步码' : '已重新启用');
    return loadProfiles();
  }
  const kickBtn = e.target.closest('[data-prof-kick]');
  if (kickBtn) {
    await api(`/api/admin/profiles/${encodeURIComponent(kickBtn.dataset.profKick)}/kick`, { method: 'POST' });
    showToast('已强制踢下线');
    return loadProfiles();
  }
  const rotBtn = e.target.closest('[data-prof-rotate]');
  if (rotBtn) {
    const res = await api(`/api/admin/profiles/${encodeURIComponent(rotBtn.dataset.profRotate)}/rotate-code`, {
      method: 'POST',
    });
    await openDialog({
      code: 'SYNC CODE / ROTATED',
      title: `已为「${rotBtn.dataset.profName || '该读者'}」重置 6 位同步码`,
      bodyHtml: `
        <p class="muted" style="margin:0;">旧同步码已立即作废，请将下方新同步码发给该读者（关闭后无法再次明文查看）：</p>
        <div class="big-sync-code">${esc(res.code)}</div>
      `,
      buttons: [
        {
          label: '复制同步码',
          cls: 'btn-primary',
          onClick: () => {
            copyText(res.code, '6 位同步码已复制');
            return false;
          },
        },
        { label: '关闭', cls: 'btn-ghost', value: true },
      ],
    });
    return loadProfiles();
  }
  const delBtn = e.target.closest('[data-prof-del]');
  if (delBtn) {
    const ok = await confirmDialog({
      title: '删除读者档案',
      message: `确定永久删除「${delBtn.dataset.profName || '该读者'}」及其所有同步进度与书签？`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    await api(`/api/admin/profiles/${encodeURIComponent(delBtn.dataset.profDel)}`, { method: 'DELETE' });
    showToast('已删除读者档案');
    return loadProfiles();
  }
});

// Ops: Snapshot, API copy, Log filter
$('btn-export-snapshot').addEventListener('click', () => {
  location.href = '/api/admin/snapshot';
});
$('btn-restore-snapshot').addEventListener('click', async () => {
  const file = $('restore-snapshot-file').files?.[0];
  if (!file) return showToast('请先选择快照 JSON 文件');
  const ok = await confirmDialog({
    title: '恢复系统快照',
    message: '恢复快照将覆盖当前书库元数据、读者档案与站点配置，确定继续？',
    confirmLabel: '确认恢复',
    danger: true,
  });
  if (!ok) return;
  try {
    const text = await file.text();
    const res = await api('/api/admin/snapshot/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: text,
    });
    showToast(`恢复成功：${res.restored.libraryCount} 本书，${res.restored.profilesCount} 位读者`);
    await loadStatus();
    await loadBooks();
  } catch (err) {
    showToast(`恢复失败：${err.message}`);
  }
});

$('agent-api-cards')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy-api]');
  if (!btn) return;
  const s = getApiSnippets()[Number(btn.dataset.copyApi)];
  if (s) copyText(s.cmd, '接口命令已复制');
});
$('btn-copy-all-api')?.addEventListener('click', () => {
  const all = getApiSnippets()
    .map((s) => `# ${s.label}\n${s.cmd}`)
    .join('\n\n');
  copyText(all, '全部接口命令已复制');
});

$('log-filter-tabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ltype]');
  if (!btn) return;
  logFilterType = btn.dataset.ltype;
  $('log-filter-tabs')
    .querySelectorAll('.seg-btn')
    .forEach((b) => b.classList.toggle('active', b === btn));
  renderLogs();
});
$('log-search')?.addEventListener('input', renderLogs);

// Command Palette keyboard & mouse
$('cmd-input')?.addEventListener('input', () => {
  cmdActiveIdx = 0;
  renderCmdResults();
});
$('cmd-input')?.addEventListener('keydown', (e) => {
  const items = $('cmd-results')?._items || [];
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    cmdActiveIdx = (cmdActiveIdx + 1) % Math.max(1, items.length);
    renderCmdResults();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    cmdActiveIdx = (cmdActiveIdx - 1 + Math.max(1, items.length)) % Math.max(1, items.length);
    renderCmdResults();
  } else if (e.key === 'Enter' && items[cmdActiveIdx]) {
    e.preventDefault();
    const fn = items[cmdActiveIdx].run;
    closeCmdPalette();
    fn();
  } else if (e.key === 'Escape') {
    closeCmdPalette();
  }
});
$('cmd-results')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-cmd-idx]');
  if (!btn) return;
  const item = $('cmd-results')?._items?.[Number(btn.dataset.cmdIdx)];
  if (item) {
    closeCmdPalette();
    item.run();
  }
});
$('cmd-palette')?.addEventListener('click', (e) => {
  if (e.target === $('cmd-palette')) closeCmdPalette();
});

window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    if ($('admin-app').hidden) return;
    e.preventDefault();
    if ($('cmd-palette').hidden) openCmdPalette();
    else closeCmdPalette();
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    if (!$('book-drawer-backdrop').hidden) {
      e.preventDefault();
      stepBookDrawer(e.key === 'ArrowUp' ? -1 : 1);
    }
  } else if (e.key === 'Escape') {
    if (!$('cmd-palette').hidden) closeCmdPalette();
    else if (!$('book-drawer-backdrop').hidden) closeBookDrawer();
  }
});

boot();
