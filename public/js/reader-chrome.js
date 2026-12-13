/**
 * reader-chrome.js —— 阅读器 Chrome 增强（P3 / spec 4.4）
 *
 * 只做 UI 与检索辅助，不改 reader.js 的主控状态：
 *  - 分卷折叠 / 纯数字章序直跳 / 当前章 22% 锚定 / 已缓存标记
 *  - 章内 / 整书双 Tab 查找（防抖 + 500 条上限 + 2000ms 落地高亮）
 *  - 顶部时钟 + 电量薄信息层（navigator.getBattery 优雅降级）
 *  - 脚注玻璃底部抽屉
 *  - AA 滑块「透视调节」模式（拖动时面板透明、其他控件隐藏）
 *  - 自定义阅读背景图库（IndexedDB，本地不出网）
 */

const $ = (s, root = document) => root.querySelector(s);
const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const VOLUME_RE =
  /^(第[一二三四五六七八九十百千\d]+[卷部册集篇]|卷[一二三四五六七八九十百千\d]+|[上中下]册?|[前後后]篇|part\s*[ivx\d]+|volume\s*\d+)/i;

/** 目录分卷：level 1 且带子项或标题像“卷”的条目作为分卷头 */
export function groupToc(items = []) {
  const groups = [];
  let current = null;
  items.forEach((item, index) => {
    const isVolume =
      (item.level === 1 && VOLUME_RE.test(String(item.label || '').trim())) ||
      (item.level === 1 && items[index + 1] && items[index + 1].level > item.level);
    if (isVolume) {
      current = {
        type: 'volume',
        label: item.label || '分卷',
        level: item.level || 1,
        items: [],
        startIndex: index,
        itemIndex: index,
      };
      groups.push(current);
      return;
    }
    if (!current) {
      current = { type: 'flat', label: '', level: 1, items: [], startIndex: 0 };
      groups.push(current);
    }
    const origIndex = Number.isInteger(item.index) ? item.index : index;
    current.items.push({ ...item, index: origIndex });
  });
  return groups.filter((g) => g.type === 'volume' || g.items.length);
}

/** 纯数字章序直跳：返回 {index} 或 null */
export function resolveNumberJump(raw, items = []) {
  const text = String(raw || '').trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const n = Number(text);
  if (n >= 1 && n <= items.length) return { index: n - 1, label: items[n - 1].label };
  const hit = items.findIndex((it) => new RegExp(`第\\s*${n}\\s*[章节回话卷]`).test(it.label || ''));
  return hit >= 0 ? { index: hit, label: items[hit].label } : null;
}

/**
 * 渲染目录（分卷折叠 / 缓存标记 / 正倒序 / 22% 锚定）
 * @param {HTMLElement} host #tocList
 */
export function renderToc(
  host,
  {
    items = [],
    query = '',
    reversed = false,
    expanded = null,
    currentHref = '',
    isCached = () => false,
    onPick = () => {},
    onToggleVolume = () => {},
    anchorRatio = 0.22,
  } = {}
) {
  if (!host) return { rendered: 0, volumes: 0 };
  const q = String(query || '')
    .trim()
    .toLowerCase();
  const base = items
    .map((it, i) => ({ ...it, index: i }))
    .filter(
      (it) =>
        !q ||
        String(it.label || '')
          .toLowerCase()
          .includes(q)
    );
  let groups = groupToc(base);
  if (reversed) {
    groups = [...groups].reverse().map((g) => ({ ...g, items: [...g.items].reverse() }));
  }
  const currentClean = String(currentHref || '').split('#')[0];
  const state = expanded || new Map();
  let rendered = 0;

  host.innerHTML = groups
    .map((group) => {
      if (group.type === 'volume') {
        const key = group.label || `vol-${group.startIndex}`;
        const open = state.has(key) ? state.get(key) : !q; // 搜索时默认全展开
        const children = group.items
          .map((it, i) => {
            rendered += 1;
            const on = currentClean && String(it.href || '').split('#')[0] === currentClean;
            return `<button class="toc-item lv${Math.min(3, (it.level || 2) + 1)}${on ? ' is-current' : ''}" data-toc-index="${it.index}" style="--toc-stagger:${i}">
          <span class="toc-item__label">${esc(it.label || '')}</span>
          ${on ? '<span class="toc-item__badge is-current">正在阅读</span>' : isCached(it.index) ? '<span class="toc-item__badge">已缓存</span>' : ''}
        </button>`;
          })
          .join('');
        return `<section class="toc-vol${open ? ' is-open' : ''}" data-vol="${esc(key)}">
        <button class="toc-vol__head" data-toc-volume="${esc(key)}">
          <span class="toc-vol__chevron" aria-hidden="true"></span>
          <span class="toc-vol__label">${esc(group.label)}</span>
          <span class="toc-vol__count">${group.items.length}</span>
        </button>
        <div class="toc-vol__body" ${open ? '' : 'hidden'}>${children}</div>
      </section>`;
      }
      return group.items
        .map((it, i) => {
          rendered += 1;
          const on = currentClean && String(it.href || '').split('#')[0] === currentClean;
          return `<button class="toc-item lv${Math.min(3, it.level || 1)}${on ? ' is-current' : ''}" data-toc-index="${it.index}" style="--toc-stagger:${i}">
        <span class="toc-item__label">${esc(it.label || '')}</span>
        ${on ? '<span class="toc-item__badge is-current">正在阅读</span>' : isCached(it.index) ? '<span class="toc-item__badge">已缓存</span>' : ''}
      </button>`;
        })
        .join('');
    })
    .join('');

  host.querySelectorAll('[data-toc-index]').forEach((btn) => {
    btn.addEventListener('click', () => onPick(Number(btn.dataset.tocIndex)));
  });
  host.querySelectorAll('[data-toc-volume]').forEach((head) => {
    head.addEventListener('click', () => {
      const sec = head.closest('.toc-vol');
      const body = sec?.querySelector('.toc-vol__body');
      const open = body?.hasAttribute('hidden');
      if (body) body.toggleAttribute('hidden', !open);
      sec?.classList.toggle('is-open', !!open);
      expanded?.set?.(head.dataset.tocVolume, !!open);
      onToggleVolume(head.dataset.tocVolume, !!open);
    });
  });

  const current = host.querySelector('.toc-item.is-current');
  if (current) {
    // 用 rect 计算，避免 offsetParent 落在抽屉壳上导致 22% 锚定偏移
    const hostRect = host.getBoundingClientRect();
    const curRect = current.getBoundingClientRect();
    const top = curRect.top - hostRect.top + host.scrollTop;
    host.scrollTop = Math.max(0, top - host.clientHeight * anchorRatio);
  }
  return { rendered, volumes: groups.filter((g) => g.type === 'volume').length };
}

/** 章内查找（当前章节，命中所有出现位置，上限 limit） */
export function searchInChapter(engine, keyword, limit = 500) {
  if (!engine) return [];
  const q = String(keyword || '')
    .trim()
    .toLowerCase();
  if (!q) return [];
  const data = engine.chapterCache.get(engine.chapterIndex);
  if (!data) return [];
  const out = [];
  data.paragraphs.forEach((p, pIdx) => {
    const text = String(p.text || '');
    const lower = text.toLowerCase();
    let from = 0;
    while (out.length < limit) {
      const pos = lower.indexOf(q, from);
      if (pos < 0) break;
      out.push({
        chapterIndex: engine.chapterIndex,
        chapterLabel: engine.chapters[engine.chapterIndex]?.label || '',
        paragraphIndex: pIdx,
        textOffset: pos,
        length: q.length,
        snippet: text.slice(Math.max(0, pos - 18), pos + q.length + 34),
        tab: 'chapter',
      });
      from = pos + Math.max(1, q.length);
    }
  });
  return out;
}

/** 整书查找：按章节顺序，上限 limit */
export async function searchInBook(engine, keyword, limit = 500) {
  const q = String(keyword || '')
    .trim()
    .toLowerCase();
  if (!engine || !q) return [];
  const out = [];
  for (let i = 0; i < engine.chapters.length; i += 1) {
    const data = await engine._loadChapterData(i);
    data.paragraphs.forEach((p, pIdx) => {
      if (out.length >= limit) return;
      const text = String(p.text || '');
      const lower = text.toLowerCase();
      const pos = lower.indexOf(q);
      if (pos < 0) return;
      out.push({
        chapterIndex: i,
        chapterLabel: engine.chapters[i]?.label || '',
        paragraphIndex: pIdx,
        textOffset: pos,
        length: q.length,
        snippet: text.slice(Math.max(0, pos - 18), pos + q.length + 34),
        tab: 'book',
      });
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** 防抖 */
export function debounce(fn, ms = 180) {
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

/**
 * 落地高亮（2000ms ReaderLandingHighlight）：
 * 在命中段落外包一层档案注册框，缩入后淡出并移除。
 */
export function highlightLanding(root, { paragraphIndex = 0, length = 1, ms = 2000 } = {}) {
  if (!root) return null;
  const block = root.querySelector(`[data-pidx="${paragraphIndex}"]`);
  if (!block) return null;
  root.querySelectorAll('.r-find-hit').forEach((el) => el.classList.remove('r-find-hit'));
  block.classList.add('r-find-hit');
  block.style.setProperty('--r-find-len', String(length));
  const timer = setTimeout(() => {
    block.classList.remove('r-find-hit');
    block.style.removeProperty('--r-find-len');
  }, ms);
  return { block, timer, at: performance.now() };
}

/* ------------------------------------------------------------------ *
 * 顶部状态带（时间 / 电量）
 * ------------------------------------------------------------------ */

export function createStatusBand({
  enabled = false,
  fontSize = 10.5,
  offsetY = 0,
  marginX = 18,
  getBattery = null,
} = {}) {
  const el = document.createElement('div');
  el.className = 'r-status-band';
  el.id = 'statusBand';
  el.hidden = !enabled;
  el.innerHTML =
    '<span class="r-status-band__clock" id="statusClock">--:--</span><span class="r-status-band__battery" id="statusBattery"></span>';
  document.body.appendChild(el);
  applyStyle({ fontSize, offsetY, marginX });

  function applyStyle(next = {}) {
    el.style.setProperty('--status-font', `${Number(next.fontSize ?? fontSize)}px`);
    el.style.setProperty('--status-offset-y', `${Number(next.offsetY ?? offsetY)}px`);
    el.style.setProperty('--status-margin-x', `${Number(next.marginX ?? marginX)}px`);
  }

  let battery = null;
  let timer = 0;
  const clock = () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const c = el.querySelector('#statusClock');
    if (c) c.textContent = `${hh}:${mm}`;
    const b = el.querySelector('#statusBattery');
    if (b) {
      if (battery) {
        const pct = Math.round((battery.level || 0) * 100);
        b.innerHTML = `${battery.charging ? '<span class="r-status-band__bolt">⚡</span>' : ''}<span class="r-status-band__cell" style="--cell:${pct}%"></span><span class="r-status-band__pct">${pct}%</span>`;
      } else {
        b.textContent = '';
      }
    }
  };
  const initBattery = async () => {
    try {
      const nav = getBattery?.() || navigator;
      if (typeof nav.getBattery === 'function') {
        battery = await nav.getBattery();
        battery.addEventListener?.('levelchange', clock);
        battery.addEventListener?.('chargingchange', clock);
      }
    } catch {
      battery = null;
    }
    clock();
  };
  initBattery();
  timer = setInterval(clock, 15000);
  clock();

  return {
    el,
    show() {
      el.hidden = false;
    },
    hide() {
      el.hidden = true;
    },
    setEnabled(on) {
      el.hidden = !on;
    },
    applyStyle,
    refresh: clock,
    dispose() {
      clearInterval(timer);
      el.remove();
    },
  };
}

/* ------------------------------------------------------------------ *
 * 脚注玻璃底部抽屉
 * ------------------------------------------------------------------ */

export function createNoteDrawer() {
  let overlay = null;
  const ensure = () => {
    if (overlay) return overlay;
    overlay = document.createElement('aside');
    overlay.className = 'r-note-drawer wenku-glass wenku-glass--overlay';
    overlay.id = 'noteDrawer';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `
      <div class="jelly-handle"></div>
      <div class="r-note-drawer__head">
        <span class="archive-code">NOTE / 书内注释</span>
        <button type="button" class="r-chip-btn" data-note-close>关闭</button>
      </div>
      <div class="r-note-drawer__body" data-note-body></div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('[data-note-close]').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    return overlay;
  };
  function open(note) {
    ensure();
    const body = overlay.querySelector('[data-note-body]');
    body.innerHTML = `
      ${note.label ? `<p class="r-note-drawer__label">${esc(note.label)}</p>` : ''}
      <p class="r-note-drawer__text">${esc(note.body || '（这条注释没有可显示的正文）')}</p>
      ${note.id ? `<p class="archive-code">REF / ${esc(note.id)}</p>` : ''}`;
    overlay.classList.add('is-open');
    overlay.setAttribute('aria-hidden', 'false');
  }
  function close() {
    overlay?.classList.remove('is-open');
    overlay?.setAttribute('aria-hidden', 'true');
  }
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && overlay?.classList.contains('is-open')) {
        e.stopImmediatePropagation();
        close();
      }
    },
    true
  );
  return { open, close, isOpen: () => !!overlay?.classList.contains('is-open') };
}

/* ------------------------------------------------------------------ *
 * AA「透视调节」：拖动滑块时面板透明、其他控件隐藏，直接预览正文重排
 * ------------------------------------------------------------------ */

export function installPerspectiveAdjust(getSheet) {
  let activeRow = null;
  const clear = () => {
    document.body.classList.remove('r-adjusting');
    activeRow?.classList.remove('is-adjusting');
    activeRow = null;
  };
  const onPointerDown = (e) => {
    const row = e.target.closest?.('.set-row');
    if (!row || !getSheet()?.contains(row)) return;
    activeRow = row;
    row.classList.add('is-adjusting');
    document.body.classList.add('r-adjusting');
  };
  const onEnd = () => clear();
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', onEnd, true);
  document.addEventListener('pointercancel', onEnd, true);
  document.addEventListener('touchend', onEnd, true);
  return clear;
}

/* ------------------------------------------------------------------ *
 * 自定义阅读背景图库（IndexedDB，本地图片不出网）
 * ------------------------------------------------------------------ */

const BG_DB_NAME = 'wk.readerBg';
const BG_STORE = 'images';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB 不可用'));
    let settled = false;
    let timer = 0;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const fail = (err) => done(reject, err instanceof Error ? err : new Error(String(err || '背景图库不可用')));
    // N11：其它标签页还占着旧连接时会触发 onblocked，原实现只等 onsuccess，
    // Promise 永不落地，面板就永远停在「背景图库加载中…」。补 blocked 拒绝与超时兜底。
    timer = setTimeout(() => fail(new Error('背景图库打开超时')), 3000);
    let req;
    try {
      req = indexedDB.open(BG_DB_NAME, 1);
    } catch (err) {
      fail(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(BG_STORE)) db.createObjectStore(BG_STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => done(resolve, req.result);
    req.onerror = () => fail(req.error || new Error('背景图库打开失败'));
    req.onblocked = () => fail(new Error('背景图库被其它标签页占用'));
  });
}

function tx(db, mode) {
  return db.transaction(BG_STORE, mode).objectStore(BG_STORE);
}

export const readerBgGallery = {
  async list() {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const req = tx(db, 'readonly').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [];
    }
  },
  async add(file, name = '') {
    if (!file) throw new Error('没有选择图片');
    if (!/^image\//.test(file.type || '')) throw new Error('只支持图片文件');
    if (file.size > 8 * 1024 * 1024) throw new Error('图片超过 8MB');
    const db = await openDb();
    const id = `bg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const blob = file;
    const thumb = await createThumb(blob).catch(() => '');
    await new Promise((resolve, reject) => {
      const req = tx(db, 'readwrite').put({ id, name: name || file.name || '背景', blob, thumb, addedAt: Date.now() });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    return { id, name: name || file.name || '背景', thumb };
  },
  async get(id) {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const req = tx(db, 'readonly').get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    }
  },
  async remove(id) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const req = tx(db, 'readwrite').delete(id);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
      return true;
    } catch {
      return false;
    }
  },
};

function createThumb(blob, size = 120) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const ratio = Math.min(1, size / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * ratio));
      canvas.height = Math.max(1, Math.round(img.height * ratio));
      canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      try {
        resolve(canvas.toDataURL('image/jpeg', 0.72));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解码失败'));
    };
    img.src = url;
  });
}

export default {
  groupToc,
  resolveNumberJump,
  renderToc,
  searchInChapter,
  searchInBook,
  debounce,
  highlightLanding,
  createStatusBand,
  createNoteDrawer,
  installPerspectiveAdjust,
  readerBgGallery,
};
