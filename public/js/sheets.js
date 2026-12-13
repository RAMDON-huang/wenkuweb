/**
 * 原版果冻底部抽屉与集合筛选/视图/分类/单书整理系统（sheets.js）
 * 对照：discovery_filters.dart / book_collection_view_options.dart /
 *       book_collection_region_toolbar.dart / book_categories.dart / local_library_page.dart
 */
import { haptics } from './haptics.js';
import { easeOutCubic } from './motion.js';
import { hydrateArchiveIcons } from './archive-icons.js';
import {
  getCollectionPrefs,
  saveCollectionPrefs,
  getCategories,
  createCategory,
  renameCategory,
  deleteCategory,
  getBookCategory,
  setBookCategory,
  autoCategorizeByAuthor,
  getShelfIds,
  setShelfIds,
  toggleShelfBook,
  getSeries,
  saveSeries,
} from './store.js';

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const wkCode = (id) => 'WK-' + String(id).replace(/-/g, '').slice(0, 5).toUpperCase();

/* ---------------- 面板下拉关闭手势（3.3.2-3：整面可拖 / 420ms 回弹 / >550px*s^-1 或 >24% 高） ---------------- */

const SHEET_MOTION = {
  openMs: 420,
  closeMs: 320,
  settleMs: 420,
  enterCurve: 'cubic-bezier(0.18, 0.72, 0.18, 1)',
  reboundCurve: 'cubic-bezier(0.2, 1.08, 0.34, 1)',
  closeVelocity: 550,
  closeFraction: 0.24,
  slantX: -18,
  clearance: 12,
};

function sheetReducedMotion() {
  if (document.documentElement.classList.contains('wk-reduce-motion')) return true;
  return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}

function animateSheetPanel(panel, fromY, durationMs, { curve = SHEET_MOTION.enterCurve, reverse = false } = {}) {
  if (!panel || !panel.animate) return null;
  const h = panel.getBoundingClientRect().height || 400;
  const offset = h + SHEET_MOTION.clearance;
  const centered = panel.classList.contains('sheet');
  const make = (p) => {
    const x = SHEET_MOTION.slantX * (1 - p);
    const y = offset * (1 - p);
    return centered ? `translate(-50%, ${y.toFixed(2)}px)` : `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
  };
  let frames;
  if (reverse) {
    // 退场：0 → (H+clearance)
    frames = [{ transform: make(1) }, { transform: make(0) }];
  } else {
    frames = [{ transform: make(0) }, { transform: make(1) }];
  }
  const anim = panel.animate(frames, { duration: durationMs, easing: curve, fill: 'both' });
  anim.finished.then(() => anim.cancel()).catch(() => {});
  return anim;
}

export function attachSheetPullDismiss(sheetPanel, onClose) {
  if (!sheetPanel || sheetPanel.__pullBound) return;
  sheetPanel.__pullBound = true;
  const scroller = () => sheetPanel.querySelector('.wk-sheet__body, .sheet-scroll-body') || sheetPanel;
  let pointerId = null;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let velY = 0;
  let active = false;
  let pending = false;
  let lastDebug = null;

  const centered = () => sheetPanel.classList.contains('sheet');
  const setShift = (dy) => {
    if (dy === null) {
      sheetPanel.style.transform = '';
      return;
    }
    sheetPanel.style.transform = centered() ? `translate(-50%, ${dy}px)` : `translateY(${dy}px)`;
  };

  const onMove = (e) => {
    if (!pending || e.pointerId !== pointerId) return;
    const dy = e.clientY - startY;
    const dx = e.clientX - startX;
    if (!active) {
      // 任意位置起手，但只有「内容已在顶部 + 向下」才接管
      if (dy > 8 && Math.abs(dy) > Math.abs(dx) * 1.15 && scroller().scrollTop <= 0) {
        active = true;
        sheetPanel.classList.add('is-wk-pulling');
        try {
          sheetPanel.setPointerCapture?.(e.pointerId);
        } catch {}
      } else if (Math.abs(dx) > 8 || dy < -6) {
        pending = false;
        return;
      } else {
        return;
      }
    }
    if (e.cancelable) e.preventDefault();
    const now = performance.now();
    const dt = now - lastT;
    if (dt > 0) velY = velY * 0.35 + ((e.clientY - lastY) / dt) * 1000 * 0.65;
    lastY = e.clientY;
    lastT = now;
    sheetPanel.style.transition = 'none';
    setShift(Math.max(0, dy));
  };

  const end = () => {
    if (!pending) return;
    pending = false;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    if (!active) return;
    active = false;
    try {
      if (pointerId !== null) sheetPanel.releasePointerCapture?.(pointerId);
    } catch {}
    sheetPanel.classList.remove('is-wk-pulling');
    const dy = Math.max(0, lastY - startY);
    const h = sheetPanel.getBoundingClientRect().height || 400;
    const shouldClose = velY > SHEET_MOTION.closeVelocity || dy > h * SHEET_MOTION.closeFraction;
    lastDebug = {
      dy: +dy.toFixed(1),
      velY: +velY.toFixed(1),
      height: +h.toFixed(1),
      shouldClose,
    };
    window.__wkSheetMotion = { ...(window.__wkSheetMotion || {}), lastDrag: lastDebug, constants: SHEET_MOTION };
    if (shouldClose) {
      // 只交给 close() 的 320ms 退场，避免两套位移叠加
      sheetPanel.style.transition = '';
      sheetPanel.style.transform = '';
      onClose?.();
      return;
    }
    // 420ms easeOutCubic 回弹
    sheetPanel.style.transition = `transform ${SHEET_MOTION.settleMs}ms ${SHEET_MOTION.reboundCurve}`;
    setShift(Math.max(0, dy));
    setShift(null);
  };

  sheetPanel.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    lastY = e.clientY;
    lastT = performance.now();
    velY = 0;
    active = false;
    pending = true;
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
}

/* ---------------- 通用果冻底抽屉（showJellySheet） ---------------- */

// 打开后的 360ms 内忽略遮罩点击：双击/连点触发器时，第二次点击会落到刚出现的遮罩上，
// 旧逻辑会立刻把抽屉关掉（表现为「点了视图按钮但弹层没出现」）。这里做幂等保护。
const SHEET_OPEN_GUARD_MS = 360;
// 当前存活的抽屉（同一时刻只保留一个，避免关闭动画期间叠层、按钮引用过期）
const liveSheets = new Set();

export function showJellySheet({
  code = 'ARCHIVE / SHEET',
  title = '',
  heightFactor = 0.72,
  headerExtraHtml = '',
  renderBody,
  onClose,
}) {
  // 幂等清理：任何已打开/正在关闭的同类抽屉先立即移除，保证 body 里最多一个遮罩，
  // 也保证后续 document.querySelector('.wk-sheet-backdrop') 永远拿到当前抽屉。
  for (const prev of [...liveSheets]) {
    try {
      prev.close({ immediate: true });
    } catch {}
  }
  liveSheets.clear();

  const backdrop = document.createElement('aside');
  backdrop.className = 'wk-sheet-backdrop';
  backdrop.innerHTML = `
    <div class="wk-sheet-panel wenku-glass wenku-glass--overlay archive-registration" style="max-height:${Math.round(heightFactor * 100)}dvh;">
      <div class="jelly-handle"></div>
      <div class="wk-sheet__head">
        <div class="wk-sheet__copy">
          <div class="archive-section__top">
            <span class="archive-code">${esc(code)}</span>
            <i class="archive-section__rule"></i>
            <b class="archive-section__dot"></b>
          </div>
          <h2 class="archive-section__title">${esc(title)}</h2>
        </div>
        <div class="wk-sheet__head-actions">
          ${headerExtraHtml}
          <button class="wk-glass-text-btn" data-sheet-close>关闭</button>
        </div>
      </div>
      <div class="wk-sheet__body"></div>
    </div>
  `;

  document.body.appendChild(backdrop);
  const panel = backdrop.querySelector('.wk-sheet-panel');
  const body = backdrop.querySelector('.wk-sheet__body');

  // 3.3.2-3：JS/WAAPI 驱动 ArchivePlaneTransition(kind:sheet)，420ms 进 / 320ms 出，面板全程 opacity:1
  panel.style.opacity = '1';
  if (!sheetReducedMotion()) {
    animateSheetPanel(panel, 0, SHEET_MOTION.openMs);
  }
  window.__wkSheetMotion = {
    ...(window.__wkSheetMotion || {}),
    constants: SHEET_MOTION,
    lastOpen: { at: performance.now(), durationMs: sheetReducedMotion() ? 0 : SHEET_MOTION.openMs },
  };

  let closed = false;
  let closeTimer = 0;
  const openedAt = performance.now();
  const close = ({ immediate = false } = {}) => {
    if (closed) {
      // 已经关过一次但还在退场计时中：外部要求立即清理时补刀，清掉残留遮罩
      if (immediate) {
        clearTimeout(closeTimer);
        closeTimer = 0;
        backdrop.remove();
        liveSheets.delete(handle);
      }
      return;
    }
    closed = true;
    haptics.play('action');
    if (immediate) {
      backdrop.remove();
      liveSheets.delete(handle);
      onClose?.();
      return;
    }
    backdrop.classList.add('is-closing');
    // 出 320ms：面板位移由 WAAPI 驱动（不回退 24px + opacity 旧的 CSS 动画）
    panel.style.transition = '';
    if (!sheetReducedMotion()) animateSheetPanel(panel, 0, SHEET_MOTION.closeMs, { reverse: true });
    window.__wkSheetMotion = {
      ...(window.__wkSheetMotion || {}),
      lastClose: { at: performance.now(), durationMs: sheetReducedMotion() ? 0 : SHEET_MOTION.closeMs },
    };
    closeTimer = setTimeout(
      () => {
        closeTimer = 0;
        backdrop.remove();
        liveSheets.delete(handle);
        onClose?.();
      },
      sheetReducedMotion() ? 40 : SHEET_MOTION.closeMs + 20
    );
  };
  const handle = { close };

  attachSheetPullDismiss(panel, () => close());
  backdrop.querySelector('[data-sheet-close]')?.addEventListener('click', () => close());
  backdrop.addEventListener('click', (e) => {
    if (e.target !== backdrop) return;
    // 刚打开时的第一次点击/双击第二击不关闭，避免「自动闪现即消失」
    if (performance.now() - openedAt < SHEET_OPEN_GUARD_MS) return;
    close();
  });

  renderBody?.(body, close, backdrop);
  liveSheets.add(handle);
  hydrateArchiveIcons(backdrop);
  requestAnimationFrame(() => window.wkSyncSegs?.(backdrop));
  return { backdrop, body, close };
}

/* ---------------- 通用确认与输入弹窗 ---------------- */

export function showConfirmModal({
  code = 'CONFIRM / ACTION',
  title = '确认操作',
  message = '',
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  inputPlaceholder = null,
  inputValue = '',
} = {}) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'wk-modal-backdrop';
    mask.innerHTML = `
      <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay">
        <div class="archive-section__top">
          <span class="archive-code">${esc(code)}</span>
          <i class="archive-section__rule"></i>
          <b class="archive-section__dot"></b>
        </div>
        <h3 class="wk-modal__title">${esc(title)}</h3>
        ${message ? `<p class="wk-modal__msg">${esc(message)}</p>` : ''}
        ${
          inputPlaceholder !== null
            ? `<input class="wk-modal__input" type="text" placeholder="${esc(inputPlaceholder)}" value="${esc(inputValue)}">`
            : ''
        }
        <div class="wk-modal__foot">
          <button class="wk-glass-text-btn" data-act="cancel">${esc(cancelLabel)}</button>
          <button class="wk-glass-text-btn ${danger ? 'wk-glass-text-btn--danger' : 'wk-glass-text-btn--primary'}" data-act="ok">${esc(confirmLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(mask);
    const inp = mask.querySelector('.wk-modal__input');
    if (inp) {
      setTimeout(() => {
        inp.focus();
        inp.select();
      }, 30);
    }
    const finish = (val) => {
      mask.remove();
      resolve(val);
    };
    mask.querySelector('[data-act="cancel"]')?.addEventListener('click', () => finish(null));
    mask.querySelector('[data-act="ok"]')?.addEventListener('click', () => {
      haptics.play('action');
      finish(inp ? inp.value.trim() : true);
    });
    inp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        haptics.play('action');
        finish(inp.value.trim());
      }
    });
    mask.addEventListener('click', (e) => {
      if (e.target === mask) finish(null);
    });
  });
}

/* ---------------- 带「撤销」动作条的 Toast ---------------- */

export function showUndoToast(message, undoLabel, onUndo, ms = 5000) {
  const host = document.getElementById('toast');
  if (!host) return;
  const ctrl = (window.__wkToastCtrl = window.__wkToastCtrl || {
    timer: 0,
    remaining: 0,
    startedAt: 0,
    hovered: false,
    boundEl: null,
  });
  const duration = onUndo ? Math.max(5000, Number(ms) || 5000) : Math.max(1500, Number(ms) || 2200);
  const hide = () => {
    clearTimeout(ctrl.timer);
    ctrl.timer = 0;
    ctrl.remaining = 0;
    host.classList.remove('is-on');
  };
  const schedule = (waitMs) => {
    clearTimeout(ctrl.timer);
    ctrl.remaining = Math.max(0, waitMs);
    ctrl.startedAt = Date.now();
    ctrl.timer = setTimeout(hide, ctrl.remaining);
  };
  if (ctrl.boundEl !== host) {
    ctrl.boundEl = host;
    host.addEventListener('mouseenter', () => {
      ctrl.hovered = true;
      if (ctrl.timer) {
        clearTimeout(ctrl.timer);
        ctrl.timer = 0;
        const elapsed = Date.now() - ctrl.startedAt;
        ctrl.remaining = Math.max(800, ctrl.remaining - elapsed);
      }
    });
    host.addEventListener('mouseleave', () => {
      ctrl.hovered = false;
      if (host.classList.contains('is-on') && ctrl.remaining > 0) {
        schedule(ctrl.remaining);
      }
    });
  }
  clearTimeout(ctrl.timer);
  host.innerHTML = `<span>${esc(message)}</span>${
    onUndo ? `<button class="toast__undo" type="button">${esc(undoLabel || '撤销')}</button>` : ''
  }`;
  host.classList.add('is-on');
  host.querySelector('.toast__undo')?.addEventListener('click', () => {
    hide();
    onUndo?.();
  });
  ctrl.remaining = duration;
  ctrl.startedAt = Date.now();
  if (!ctrl.hovered) {
    schedule(duration);
  }
}

/* ---------------- 书目标签汇总与筛选算法 ---------------- */

export function deriveBookTags(book) {
  const tags = [];
  if (Array.isArray(book.tags)) {
    for (const t of book.tags) if (t) tags.push(String(t));
  }
  const pct = book.progress?.percent || 0;
  if (pct >= 0.99) tags.push('已读完');
  else if (pct > 0) tags.push('阅读中');
  else tags.push('未读');
  if (book.author && book.author !== '佚名') tags.push(book.author);
  tags.push('EPUB 档案');
  return [...new Set(tags)];
}

export function collectAllBookTags(books = []) {
  const counts = new Map();
  for (const b of books) {
    for (const t of deriveBookTags(b)) {
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([tag, count]) => ({ tag, count }));
}

export function applyDiscoverCollectionRules(books = []) {
  const pref = getCollectionPrefs().discover;
  const blocked = new Set(pref.blockedTags || []);
  const required = new Set(pref.tags || []);

  const list = books.filter((b) => {
    const bTags = deriveBookTags(b);
    if (blocked.size && bTags.some((t) => blocked.has(t))) return false;
    if (required.size && ![...required].every((t) => bTags.includes(t))) return false;
    return true;
  });

  if (pref.rank === 'title') {
    list.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'zh-CN'));
  } else if (pref.rank === 'mostRead') {
    list.sort((a, b) => (b.progress?.percent || 0) - (a.progress?.percent || 0));
  } else if (pref.rank === 'added') {
    list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } else {
    // latest 默认保持接口顺序或按更新时间
    list.sort((a, b) => (b.progress?.updatedAt || b.addedAt || 0) - (a.progress?.updatedAt || a.addedAt || 0));
  }
  return list;
}

export function filterCollectionRegionBooks(books = [], { category = 'all', status = 'all', sort = 'recent' } = {}) {
  const map = getCollectionPrefs().bookCategories || {};
  let list = books.filter((b) => {
    if (category && category !== 'all') {
      const assigned = map[b.id] || 'uncategorized';
      if (category === 'uncategorized') {
        if (assigned !== 'uncategorized') return false;
      } else if (assigned !== category) {
        return false;
      }
    }
    const pct = b.progress?.percent || 0;
    if (status === 'unread' && pct > 0) return false;
    if (status === 'reading' && (pct <= 0 || pct >= 0.99)) return false;
    if (status === 'finished' && pct < 0.99) return false;
    return true;
  });

  list = [...list];
  if (sort === 'title') {
    list.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'zh-CN'));
  } else if (sort === 'added') {
    list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } else {
    list.sort((a, b) => (b.progress?.updatedAt || b.addedAt || 0) - (a.progress?.updatedAt || a.addedAt || 0));
  }
  return list;
}

export function getCategoryLabel(catId = 'all') {
  if (!catId || catId === 'all') return '全部书籍';
  if (catId === 'uncategorized') return '未分类';
  return getCategories().find((c) => c.id === catId)?.name || '全部书籍';
}

export function gridColumnsClass(density = 'auto') {
  if (density === 'compact') return 'book-grid--compact';
  if (density === 'comfortable') return 'book-grid--comfortable';
  if (density === 'spacious') return 'book-grid--spacious';
  return '';
}

/* ---------------- 1. 发现页筛选抽屉（榜单 / 标签 / 屏蔽） ---------------- */

const DISCOVER_RANKS = [
  { id: 'latest', label: '最近更新' },
  { id: 'added', label: '最近入库' },
  { id: 'mostRead', label: '最多阅读' },
  { id: 'title', label: '书名排序' },
];

export function openDiscoveryFilterSheet({ books = [], onChange }) {
  let activePane = 'rank'; // 'rank' | 'tags' | 'blocked'
  let tagQuery = '';

  showJellySheet({
    code: 'DISCOVER / FILTERS',
    title: '筛选与榜单',
    heightFactor: 0.78,
    headerExtraHtml: '<button class="wk-glass-text-btn" id="discFilterReset">重置</button>',
    renderBody(body, _close, backdrop) {
      const render = () => {
        const pref = getCollectionPrefs().discover;
        const allTags = collectAllBookTags(books);
        const filteredTags = tagQuery
          ? allTags.filter((t) => t.tag.toLowerCase().includes(tagQuery.toLowerCase()))
          : allTags;

        body.innerHTML = `
          <div class="wk-seg wk-seg--compact" id="discFilterSeg" style="width:100%;margin-bottom:14px;">
            <button class="wk-seg__btn${activePane === 'rank' ? ' is-active' : ''}" data-pane="rank" style="flex:1;">榜单</button>
            <button class="wk-seg__btn${activePane === 'tags' ? ' is-active' : ''}" data-pane="tags" style="flex:1;">标签 (${(pref.tags || []).length})</button>
            <button class="wk-seg__btn${activePane === 'blocked' ? ' is-active' : ''}" data-pane="blocked" style="flex:1;">屏蔽 (${(pref.blockedTags || []).length})</button>
          </div>
          <div id="discFilterPaneBody"></div>
        `;

        const pane = body.querySelector('#discFilterPaneBody');
        if (activePane === 'rank') {
          pane.innerHTML = `
            <p class="wk-sheet-hint">选择发现页书架的排序与展示榜单。</p>
            <div class="wk-choice-group">
              ${DISCOVER_RANKS.map(
                (r) =>
                  `<button class="wk-choice-chip${pref.rank === r.id ? ' is-on' : ''}" data-rank="${r.id}">${esc(r.label)}</button>`
              ).join('')}
            </div>
          `;
          pane.querySelectorAll('[data-rank]').forEach((btn) => {
            btn.addEventListener('click', () => {
              haptics.play('selection');
              saveCollectionPrefs({ discover: { rank: btn.dataset.rank } });
              onChange?.();
              render();
            });
          });
        } else if (activePane === 'tags') {
          pane.innerHTML = `
            <input class="wk-sheet-search" id="discTagSearch" type="search" placeholder="搜索标签、作者或阅读状态…" value="${esc(tagQuery)}">
            <div class="wk-choice-group" style="margin-top:10px;">
              ${
                filteredTags.length
                  ? filteredTags
                      .map((t) => {
                        const on = (pref.tags || []).includes(t.tag);
                        return `<button class="wk-choice-chip${on ? ' is-on' : ''}" data-tag="${esc(t.tag)}">${esc(t.tag)} <span class="archive-code">${t.count}</span></button>`;
                      })
                      .join('')
                  : '<p class="wk-sheet-hint">无匹配标签</p>'
              }
            </div>
          `;
          const inp = pane.querySelector('#discTagSearch');
          inp?.addEventListener('input', () => {
            tagQuery = inp.value;
            render();
            const restored = body.querySelector('#discTagSearch');
            if (restored) {
              restored.focus();
              restored.setSelectionRange(tagQuery.length, tagQuery.length);
            }
          });
          pane.querySelectorAll('[data-tag]').forEach((btn) => {
            btn.addEventListener('click', () => {
              haptics.play('selection');
              const tag = btn.dataset.tag;
              const cur = new Set(getCollectionPrefs().discover.tags || []);
              if (cur.has(tag)) cur.delete(tag);
              else cur.add(tag);
              saveCollectionPrefs({ discover: { tags: [...cur] } });
              onChange?.();
              render();
            });
          });
        } else {
          const blocked = pref.blockedTags || [];
          pane.innerHTML = `
            <p class="wk-sheet-hint">点击下方任意标签即可将其屏蔽；命中屏蔽标签的书将暂不在发现页显示。</p>
            ${
              blocked.length
                ? `<div class="wk-sheet-subhead">已屏蔽标签（点击解除）</div>
                   <div class="wk-choice-group" style="margin-bottom:14px;">
                     ${blocked
                       .map((t) => `<button class="wk-choice-chip is-on" data-unblock="${esc(t)}">✕ ${esc(t)}</button>`)
                       .join('')}
                   </div>`
                : ''
            }
            <div class="wk-sheet-subhead">可屏蔽标签</div>
            <div class="wk-choice-group">
              ${allTags
                .filter((t) => !blocked.includes(t.tag))
                .map((t) => `<button class="wk-choice-chip" data-block="${esc(t.tag)}">＋ ${esc(t.tag)}</button>`)
                .join('')}
            </div>
          `;
          pane.querySelectorAll('[data-unblock]').forEach((btn) => {
            btn.addEventListener('click', () => {
              haptics.play('selection');
              const next = (getCollectionPrefs().discover.blockedTags || []).filter((x) => x !== btn.dataset.unblock);
              saveCollectionPrefs({ discover: { blockedTags: next } });
              onChange?.();
              render();
            });
          });
          pane.querySelectorAll('[data-block]').forEach((btn) => {
            btn.addEventListener('click', () => {
              haptics.play('selection');
              const next = [...new Set([...(getCollectionPrefs().discover.blockedTags || []), btn.dataset.block])];
              saveCollectionPrefs({ discover: { blockedTags: next } });
              onChange?.();
              render();
            });
          });
        }

        body.querySelectorAll('#discFilterSeg .wk-seg__btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            activePane = btn.dataset.pane;
            render();
          });
        });
        window.wkSyncSegs?.(body);
      };

      backdrop.querySelector('#discFilterReset')?.addEventListener('click', () => {
        haptics.play('action');
        saveCollectionPrefs({ discover: { rank: 'latest', tags: [], blockedTags: [] } });
        onChange?.();
        render();
      });

      render();
    },
  });
}

/* ---------------- 2. 集合整体视图选项抽屉（布局 / 书架参数 / 宫格密度） ---------------- */

const VIEW_MODES_COMMON = [
  { id: 'list', label: '纯列表' },
  { id: 'shelfList', label: '立体书架 + 列表' },
  { id: 'shelfGrid', label: '立体书架 + 宫格' },
  { id: 'grid', label: '纯宫格' },
];
const VIEW_MODES_DISCOVER = [{ id: 'shelf', label: '立体书架（默认）' }, ...VIEW_MODES_COMMON];
const GRID_DENSITIES = [
  { id: 'auto', label: '自动' },
  { id: 'compact', label: '紧凑 (4列)' },
  { id: 'comfortable', label: '适中 (3列)' },
  { id: 'spacious', label: '宽松 (2列)' },
];

export function openCollectionViewSheet({ scope = 'shelf', onChange }) {
  const modeList = scope === 'discover' ? VIEW_MODES_DISCOVER : VIEW_MODES_COMMON;
  showJellySheet({
    code: 'COLLECTION / VIEW',
    title: '视图与整体布局',
    heightFactor: 0.78,
    renderBody(body) {
      const render = () => {
        const pref = getCollectionPrefs()[scope];
        const hasShelf = ['shelf', 'shelfList', 'shelfGrid'].includes(pref.mode);
        const hasGrid = ['grid', 'shelfGrid'].includes(pref.mode);
        // 重渲染前记录键盘焦点所在的模式，渲染后复位，避免选项按钮被销毁后焦点掉到 body
        const focusedMode = document.activeElement?.dataset?.mode || '';

        body.innerHTML = `
          <div class="wk-sheet-subhead">布局模式</div>
          <div class="wk-choice-group">
            ${modeList
              .map(
                (m) =>
                  `<button class="wk-choice-chip${pref.mode === m.id ? ' is-on' : ''}" data-mode="${m.id}" aria-pressed="${pref.mode === m.id ? 'true' : 'false'}">${esc(m.label)}</button>`
              )
              .join('')}
          </div>

          ${
            hasShelf
              ? `
            <div class="wk-sheet-divider"></div>
            <div class="wk-sheet-subhead">立体书架展示规则</div>
            <div class="wk-panel" style="display:flex;flex-direction:column;gap:12px;">
              <label class="wk-range-row">
                <span>最少展示本数</span>
                <input type="range" id="shelfMinRange" min="2" max="8" step="1" value="${pref.shelfMin}">
                <output>${pref.shelfMin} 本</output>
              </label>
              <label class="wk-range-row">
                <span>最多展示本数</span>
                <input type="range" id="shelfMaxRange" min="6" max="24" step="1" value="${pref.shelfMax}">
                <output>${pref.shelfMax} 本</output>
              </label>
              <div class="wk-switch-row">
                <div>
                  <div class="wk-switch-row__title">书籍少时重复填充</div>
                  <div class="wk-switch-row__desc">维持书架视觉完整性，循环排列现有藏书</div>
                </div>
                <button class="wk-switch" id="repeatFillSwitch" role="switch" aria-checked="${pref.repeatFill ? 'true' : 'false'}">
                  <span class="wk-switch__thumb"></span>
                </button>
              </div>
            </div>`
              : ''
          }

          ${
            hasGrid
              ? `
            <div class="wk-sheet-divider"></div>
            <div class="wk-sheet-subhead">宫格列数密度</div>
            <div class="wk-choice-group">
              ${GRID_DENSITIES.map(
                (d) =>
                  `<button class="wk-choice-chip${pref.gridDensity === d.id ? ' is-on' : ''}" data-density="${d.id}" aria-pressed="${pref.gridDensity === d.id ? 'true' : 'false'}">${esc(d.label)}</button>`
              ).join('')}
            </div>`
              : ''
          }
        `;

        body.querySelectorAll('[data-mode]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            const nextMode = btn.dataset.mode;
            // 幂等：重复点击当前模式不再触发整页重渲染（避免连续点击时反复重建书架、丢焦点）
            if (getCollectionPrefs()[scope].mode !== nextMode) {
              saveCollectionPrefs({ [scope]: { mode: nextMode } });
              try {
                onChange?.();
              } finally {
                render();
              }
            }
          });
        });
        body.querySelectorAll('[data-density]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            const nextDensity = btn.dataset.density;
            if (getCollectionPrefs()[scope].gridDensity !== nextDensity) {
              saveCollectionPrefs({ [scope]: { gridDensity: nextDensity } });
              try {
                onChange?.();
              } finally {
                render();
              }
            }
          });
        });
        body.querySelector('#shelfMinRange')?.addEventListener('input', (e) => {
          const val = Number(e.target.value);
          e.target.nextElementSibling.textContent = `${val} 本`;
          const curMax = getCollectionPrefs()[scope].shelfMax;
          if (getCollectionPrefs()[scope].shelfMin !== val) {
            saveCollectionPrefs({ [scope]: { shelfMin: val, shelfMax: Math.max(val, curMax) } });
            onChange?.();
          }
        });
        body.querySelector('#shelfMaxRange')?.addEventListener('input', (e) => {
          const val = Number(e.target.value);
          e.target.nextElementSibling.textContent = `${val} 本`;
          const curMin = getCollectionPrefs()[scope].shelfMin;
          if (getCollectionPrefs()[scope].shelfMax !== val) {
            saveCollectionPrefs({ [scope]: { shelfMax: val, shelfMin: Math.min(val, curMin) } });
            onChange?.();
          }
        });
        body.querySelector('#repeatFillSwitch')?.addEventListener('click', () => {
          const cur = getCollectionPrefs()[scope];
          saveCollectionPrefs({ [scope]: { repeatFill: !cur.repeatFill } });
          try {
            onChange?.();
          } finally {
            render();
          }
        });
        if (focusedMode) {
          body.querySelector(`[data-mode="${focusedMode}"]`)?.focus({ preventScroll: true });
        }
      };
      render();
    },
  });
}

/* ---------------- 3. 区域筛选与排序抽屉（书架/本地 上下区独立或跟随） ---------------- */

const STATUS_OPTS = [
  { id: 'all', label: '全部状态' },
  { id: 'unread', label: '未读' },
  { id: 'reading', label: '阅读中' },
  { id: 'finished', label: '已读完' },
];
const SORT_OPTS = [
  { id: 'recent', label: '最近阅读' },
  { id: 'added', label: '最近加入' },
  { id: 'title', label: '书名 A–Z' },
];

export function openRegionFilterSheet({ scope = 'shelf', region = 'list', onChange }) {
  showJellySheet({
    code: 'REGION / FILTER',
    title: region === 'shelf' ? '立体书架筛选与排序' : '列表筛选与排序',
    heightFactor: 0.72,
    renderBody(body) {
      const render = () => {
        const pref = getCollectionPrefs()[scope];
        const isShelf = region === 'shelf';
        const following = isShelf && pref.shelfFollow;
        const curStatus = isShelf ? (following ? pref.status : pref.shelfStatus) : pref.status;
        const curSort = isShelf ? (following ? pref.sort : pref.shelfSort) : pref.sort;

        body.innerHTML = `
          ${
            isShelf
              ? `
            <div class="wk-panel wk-switch-row" style="margin-bottom:14px;">
              <div>
                <div class="wk-switch-row__title">跟随下方列表筛选与排序</div>
                <div class="wk-switch-row__desc">关闭后立体书架可独立设置筛选状态与排序</div>
              </div>
              <button class="wk-switch" id="followListSwitch" role="switch" aria-checked="${pref.shelfFollow ? 'true' : 'false'}">
                <span class="wk-switch__thumb"></span>
              </button>
            </div>`
              : ''
          }
          <div class="wk-sheet-subhead">阅读范围</div>
          <div class="wk-choice-group" style="${following ? 'opacity:0.5;pointer-events:none;' : ''}">
            ${STATUS_OPTS.map(
              (o) =>
                `<button class="wk-choice-chip${curStatus === o.id ? ' is-on' : ''}" data-st="${o.id}">${o.label}</button>`
            ).join('')}
          </div>
          <div class="wk-sheet-divider"></div>
          <div class="wk-sheet-subhead">排序方式</div>
          <div class="wk-choice-group" style="${following ? 'opacity:0.5;pointer-events:none;' : ''}">
            ${SORT_OPTS.map(
              (o) =>
                `<button class="wk-choice-chip${curSort === o.id ? ' is-on' : ''}" data-sort="${o.id}">${o.label}</button>`
            ).join('')}
          </div>
        `;

        body.querySelector('#followListSwitch')?.addEventListener('click', () => {
          const cur = getCollectionPrefs()[scope];
          saveCollectionPrefs({ [scope]: { shelfFollow: !cur.shelfFollow } });
          onChange?.();
          render();
        });
        body.querySelectorAll('[data-st]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            const key = isShelf ? 'shelfStatus' : 'status';
            saveCollectionPrefs({ [scope]: { [key]: btn.dataset.st } });
            onChange?.();
            render();
          });
        });
        body.querySelectorAll('[data-sort]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            const key = isShelf ? 'shelfSort' : 'sort';
            saveCollectionPrefs({ [scope]: { [key]: btn.dataset.sort } });
            onChange?.();
            render();
          });
        });
      };
      render();
    },
  });
}

/* ---------------- 4. 共享分类选择与管理抽屉（lib/book_categories.dart） ---------------- */

export function openCategorySheet({ scope = 'shelf', region = 'list', books = [], onChange }) {
  showJellySheet({
    code: 'ARCHIVE / CATEGORIES',
    title: '书籍分类管理',
    heightFactor: 0.78,
    headerExtraHtml: '<button class="wk-glass-text-btn wk-glass-text-btn--primary" id="catAddBtn">＋ 新建分类</button>',
    renderBody(body, close, backdrop) {
      const render = () => {
        const pref = getCollectionPrefs()[scope];
        const cats = getCategories();
        const key = region === 'shelf' && !pref.shelfFollow ? 'shelfCategory' : 'category';
        const curCat = pref[key] || 'all';

        body.innerHTML = `
          <div class="wk-sheet-subhead">当前区域显示分类</div>
          <div class="wk-cat-list">
            <button class="wk-cat-row${curCat === 'all' ? ' is-on' : ''}" data-pick="all">
              <span>全部书籍</span>
              <span class="archive-code">${books.length} 本</span>
            </button>
            <button class="wk-cat-row${curCat === 'uncategorized' ? ' is-on' : ''}" data-pick="uncategorized">
              <span>未分类</span>
              <span class="archive-code">${books.filter((b) => getBookCategory(b.id) === 'uncategorized').length} 本</span>
            </button>
            ${cats
              .map((c) => {
                const cnt = books.filter((b) => getBookCategory(b.id) === c.id).length;
                return `
                  <div class="wk-cat-row${curCat === c.id ? ' is-on' : ''}" data-pick="${c.id}">
                    <span class="wk-cat-row__name">${esc(c.name)} <small class="archive-code">${cnt} 本</small></span>
                    <span class="wk-cat-row__ops">
                      <button class="wk-glass-text-btn" data-rename="${c.id}">改名</button>
                      <button class="wk-glass-text-btn wk-glass-text-btn--danger" data-delcat="${c.id}">删除</button>
                    </span>
                  </div>`;
              })
              .join('')}
          </div>
          <div class="wk-sheet-divider"></div>
          <div class="wk-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
            <div>
              <div class="wk-switch-row__title">按作者一键自动分类</div>
              <div class="wk-switch-row__desc">自动为已有作者创建分类并归档（本地与书架共用）</div>
            </div>
            <button class="wk-glass-text-btn" id="autoByAuthorBtn">立即执行</button>
          </div>
        `;

        body.querySelectorAll('[data-pick]').forEach((row) => {
          row.addEventListener('click', (e) => {
            if (e.target.closest('[data-rename],[data-delcat]')) return;
            haptics.play('selection');
            saveCollectionPrefs({ [scope]: { [key]: row.dataset.pick } });
            onChange?.();
            close();
          });
        });

        body.querySelectorAll('[data-rename]').forEach((btn) => {
          btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const cat = cats.find((c) => c.id === btn.dataset.rename);
            const name = await showConfirmModal({
              code: 'CATEGORY / RENAME',
              title: '重命名分类',
              inputPlaceholder: '输入新分类名称…',
              inputValue: cat?.name || '',
              confirmLabel: '保存',
            });
            if (name) {
              renameCategory(btn.dataset.rename, name);
              onChange?.();
              render();
            }
          });
        });

        body.querySelectorAll('[data-delcat]').forEach((btn) => {
          btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const ok = await showConfirmModal({
              code: 'CATEGORY / DELETE',
              title: '删除此分类？',
              message: '分类内书籍将自动回到「未分类」，不会删除书籍文件。',
              confirmLabel: '确认删除',
              danger: true,
            });
            if (ok) {
              deleteCategory(btn.dataset.delcat);
              onChange?.();
              render();
            }
          });
        });

        body.querySelector('#autoByAuthorBtn')?.addEventListener('click', () => {
          const added = autoCategorizeByAuthor(books);
          haptics.play('success');
          window.wkToast?.(added > 0 ? `已按作者归档，新增 ${added} 个分类` : '所有书籍均已按作者归档');
          onChange?.();
          render();
        });
      };

      backdrop.querySelector('#catAddBtn')?.addEventListener('click', async () => {
        const name = await showConfirmModal({
          code: 'CATEGORY / NEW',
          title: '新建书籍分类',
          inputPlaceholder: '例如：校园恋爱 / 异世界 / 待补卷…',
          confirmLabel: '创建',
        });
        if (name) {
          createCategory(name);
          haptics.play('success');
          onChange?.();
          render();
        }
      });

      render();
    },
  });
}

/* ---------------- 5. 单书整理与更多菜单抽屉（书架 / 本地 `[⋯]`） ---------------- */

export function openBookOrganizeSheet({
  book,
  scope = 'shelf',
  books = [],
  suggestedVolumes = [],
  onChanged,
  onStartMergeSelect,
  onDeleteBook,
}) {
  if (!book) return;
  const detectedVolumes = Array.isArray(suggestedVolumes) && suggestedVolumes.length > 1 ? suggestedVolumes : [];
  showJellySheet({
    code: scope === 'local' ? 'LOCAL / ORGANIZE' : 'SHELF / ORGANIZE',
    title: book.title,
    heightFactor: 0.78,
    renderBody(body, close) {
      const render = () => {
        const cats = getCategories();
        const curCat = getBookCategory(book.id);
        const allIds = books.map((b) => b.id);
        const inShelf = new Set(getShelfIds(allIds)).has(book.id);
        // 前端管理员门控：封面更换/恢复与「移除本地书籍」属于写操作，普通读者不渲染、不留空位。
        const adminMode = !!window.__wkAdmin?.admin;

        body.innerHTML = `
          ${
            adminMode
              ? `<div class="wk-sheet-subhead">封面</div>
          <div class="org-cover-actions" data-admin-only>
            <button class="wk-glass-text-btn" id="orgCoverBtn" type="button">更换封面</button>
            <button class="wk-glass-text-btn" id="orgRestoreCoverBtn" type="button">恢复自动封面</button>
          </div>
          <p class="wk-sheet-hint">更换后可立即在列表与详情看到新封面；恢复自动封面会回到原书提取的封面。</p>
          <div class="wk-sheet-divider"></div>`
              : ''
          }
          <div class="wk-sheet-subhead">归属分类（${wkCode(book.id)}）</div>
          <div class="wk-choice-group">
            <button class="wk-choice-chip${curCat === 'uncategorized' ? ' is-on' : ''}" data-movecat="uncategorized">未分类</button>
            ${cats
              .map(
                (c) =>
                  `<button class="wk-choice-chip${curCat === c.id ? ' is-on' : ''}" data-movecat="${c.id}">${esc(c.name)}</button>`
              )
              .join('')}
            <button class="wk-choice-chip" id="orgNewCatBtn">＋ 新建分类</button>
          </div>
          ${
            detectedVolumes.length
              ? `<div class="wk-sheet-divider"></div>
                 <div class="wk-sheet-subhead">检测到同系列分卷 · ${detectedVolumes.length} 卷</div>
                 <p class="wk-sheet-hint">${detectedVolumes.map((v) => esc(v.title)).join(' / ')}</p>`
              : ''
          }
          <div class="wk-sheet-divider"></div>
          <div class="wk-sheet-actions">
            ${
              scope === 'shelf'
                ? `<button class="wk-panel wk-sheet-action-btn" id="orgToggleShelfBtn">
                     <strong>${inShelf ? '移出个人书架' : '加入个人书架'}</strong>
                     <span>${inShelf ? '仅从书架列表移除，不会删除本地文件' : '添加到个人书架随时阅读'}</span>
                   </button>`
                : `<button class="wk-panel wk-sheet-action-btn" id="orgMergeBtn">
                     <strong>合并分卷 / 批量整理</strong>
                     <span>${
                       detectedVolumes.length
                         ? `已检测到同系列 ${detectedVolumes.length} 卷，进入整理后自动勾选`
                         : '把同系列多卷轻小说合成为连续展示分组（合订本）'
                     }</span>
                   </button>
                   ${
                     adminMode
                       ? `<button class="wk-panel wk-sheet-action-btn wk-sheet-action-btn--danger" id="orgDeleteBtn" data-admin-only>
                     <strong>移除本地书籍</strong>
                     <span>从自托管书库与存储磁盘永久删除此 EPUB</span>
                   </button>`
                       : ''
                   }`
            }
          </div>
        `;

        body.querySelectorAll('[data-movecat]').forEach((btn) => {
          btn.addEventListener('click', () => {
            haptics.play('selection');
            setBookCategory(book.id, btn.dataset.movecat);
            window.wkToast?.('已更新书籍分类');
            onChanged?.();
            render();
          });
        });

        body.querySelector('#orgNewCatBtn')?.addEventListener('click', async () => {
          const name = await showConfirmModal({
            code: 'CATEGORY / NEW',
            title: '新建并归入此分类',
            inputPlaceholder: '输入分类名称…',
            confirmLabel: '创建并归入',
          });
          if (name) {
            const cat = createCategory(name);
            if (cat) setBookCategory(book.id, cat.id);
            haptics.play('success');
            onChanged?.();
            render();
          }
        });

        body.querySelector('#orgToggleShelfBtn')?.addEventListener('click', () => {
          const prevIds = [...getShelfIds(allIds)];
          const nowIn = toggleShelfBook(book.id, allIds);
          onChanged?.();
          close();
          if (!nowIn) {
            showUndoToast(`已将《${book.title}》移出书架`, '撤销', () => {
              setShelfIds(prevIds);
              onChanged?.();
            });
          } else {
            window.wkToast?.(`已加入书架：《${book.title}》`);
          }
        });

        body.querySelector('#orgCoverBtn')?.addEventListener('click', () => {
          close();
          haptics.play('selection');
          openCoverActionsSheet({
            book,
            onChanged: async () => {
              try {
                await window.wkRefreshLibrary?.();
              } catch {}
              onChanged?.();
            },
          });
        });

        body.querySelector('#orgRestoreCoverBtn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          if (btn.disabled) return;
          btn.disabled = true;
          const prev = btn.textContent;
          btn.textContent = '正在恢复…';
          haptics.play('action');
          try {
            await restoreBookCover(book.id);
            haptics.play('success');
            let hasCover = false;
            try {
              const res = await fetch(`/api/books/${book.id}`, { cache: 'no-store' });
              if (res.ok) hasCover = !!(await res.json()).hasCover;
            } catch {}
            window.wkToast?.(hasCover ? '已恢复自动封面' : '自定义封面已移除（原书无封面）');
            close();
            try {
              await window.wkRefreshLibrary?.();
            } catch {}
            onChanged?.();
          } catch (err) {
            haptics.play('error');
            window.wkToast?.(`恢复封面失败：${err.message || '请重试'}`);
            btn.disabled = false;
            btn.textContent = prev;
          }
        });

        body.querySelector('#orgMergeBtn')?.addEventListener('click', () => {
          close();
          onStartMergeSelect?.(
            book.id,
            detectedVolumes.map((v) => v.id)
          );
        });

        body.querySelector('#orgDeleteBtn')?.addEventListener('click', async () => {
          const ok = await showConfirmModal({
            code: 'DELETE / EPUB',
            title: `移除《${book.title}》？`,
            message: '此操作会删除书库中的本地 EPUB 文件，确认继续吗？',
            confirmLabel: '永久移除',
            danger: true,
          });
          if (ok) {
            close();
            await onDeleteBook?.(book.id);
          }
        });
      };
      render();
    },
  });
}

/* ---------------- 6. 合并系列确认弹窗 ---------------- */

export async function openMergeSeriesDialog(selectedIds, books = []) {
  if (!selectedIds || selectedIds.length < 2) return null;
  const selectedBooks = books.filter((b) => selectedIds.includes(b.id));
  const defaultName = selectedBooks[0]?.title?.replace(/\s*[第vV卷0-9]+.*$/, '') || '合并系列';
  const name = await showConfirmModal({
    code: 'SERIES / MERGE',
    title: `合并已选 ${selectedIds.length} 本书`,
    message: '合并后在「本地」库按同一个系列卡片展开（多卷合订本），随时可拆散恢复独立书目。',
    inputPlaceholder: '输入系列名称…',
    inputValue: defaultName,
    confirmLabel: '确认合并',
  });
  if (!name) return null;
  const list = getSeries();
  list.push({ id: 'sr_' + Date.now(), name, bookIds: [...selectedIds] });
  saveSeries(list);
  haptics.play('success');
  return name;
}

/* ---------------- 7. 封面：URL 缓存代次 / 更换 / 恢复自动封面 ---------------- */

// 同一本书封面变更后必须换一个 URL 才能让浏览器 86400s 的图片缓存失效。
const coverRevisions = new Map();

export function bumpCoverRevision(bookId) {
  if (!bookId) return 0;
  const next = (coverRevisions.get(bookId) || 0) + 1;
  coverRevisions.set(bookId, next);
  return next;
}

export function coverRevisionOf(bookId) {
  return coverRevisions.get(bookId) || 0;
}

export function coverUrl(book, width) {
  const id = typeof book === 'string' ? book : book?.id;
  if (!id) return '';
  const rev = coverRevisions.get(id) || 0;
  const params = [];
  const wNum = Number(width);
  if (Number.isFinite(wNum) && wNum > 0) params.push(`w=${Math.round(wNum)}`);
  if (rev) params.push(`v=${rev}`);
  return `/api/books/${id}/cover${params.length ? `?${params.join('&')}` : ''}`;
}

function coverErrorText(status, data) {
  const raw = data && typeof data === 'object' ? data.error || data.message || '' : '';
  const tail = raw ? `：${raw}` : '';
  if (status === 400) return `封面文件无效或为空${tail}`;
  if (status === 413) return '封面图片超过 12 MB，请压缩后重试';
  if (status === 415) return `不支持的图片格式${tail}`;
  if (status === 404) return `封面接口不可用（HTTP 404${tail}），请确认服务端已提供封面上传/恢复能力`;
  if (status === 501) return `服务端未实现该封面操作${tail}`;
  if (status >= 500) return `服务端处理封面失败（HTTP ${status}${tail}）`;
  return `封面操作失败（HTTP ${status}${tail}）`;
}

async function readJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** 上传自定义封面；成功后封面 URL 代次 +1，所有 <img> 重新取图。 */
export async function uploadBookCover(bookId, file) {
  if (!bookId) throw new Error('书籍不存在');
  if (!file || !file.size) throw new Error('封面文件为空，请重新选择图片');
  const type = String(file.type || '');
  if (!/^image\/(png|jpe?g|webp|gif)$/i.test(type)) {
    throw new Error('请选择 PNG / JPEG / WebP / GIF 图片');
  }
  if (file.size > 12 * 1024 * 1024) throw new Error('封面图片超过 12 MB，请压缩后重试');
  // 服务端（A-1）只按原始字节落盘，这里先校验文件头，坏图片给出明确原因而不是存成裂图。
  let head = new Uint8Array(0);
  try {
    head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  } catch {}
  const ascii = (from, to) => String.fromCharCode(...head.slice(from, to));
  const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  const isJpg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isGif = ascii(0, 3) === 'GIF';
  const isWebp = ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
  if (!isPng && !isJpg && !isGif && !isWebp) {
    throw new Error('图片文件已损坏或不是有效的 PNG / JPEG / WebP / GIF');
  }
  const res = await fetch(`/api/books/${bookId}/cover`, {
    method: 'POST',
    headers: { 'content-type': type },
    body: file,
  });
  const data = await readJsonSafe(res);
  if (!res.ok) throw new Error(coverErrorText(res.status, data));
  bumpCoverRevision(bookId);
  return data;
}

/** 删除自定义封面，让服务端恢复从原书提取的自动封面。 */
export async function restoreBookCover(bookId) {
  if (!bookId) throw new Error('书籍不存在');
  const res = await fetch(`/api/books/${bookId}/cover`, { method: 'DELETE' });
  const data = await readJsonSafe(res);
  if (!res.ok) throw new Error(coverErrorText(res.status, data));
  bumpCoverRevision(bookId);
  return data;
}

/** 更换封面弹层：详情页与整理弹层共用；成功后 onChanged 回调给宿主刷新书库。 */
export function openCoverActionsSheet({ book, onChanged } = {}) {
  if (!book) return null;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp,image/gif';
  input.hidden = true;
  document.body.appendChild(input);
  let busy = false;
  return showJellySheet({
    code: 'LOCAL / COVER',
    title: '更换封面',
    heightFactor: 0.64,
    renderBody(body) {
      const bookMeta = book;
      body.innerHTML = `
        <div class="wk-cover-editor">
          <div class="wk-cover-editor__preview"></div>
          <div class="wk-cover-editor__copy">
            <p class="wk-sheet-hint">支持 PNG / JPEG / WebP / GIF，最大 12 MB。「恢复自动封面」会移除自定义封面并回到原书封面（原书没有可恢复封面时回落为无封面占位）。</p>
            <div class="wk-cover-editor__actions">
              <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="coverPickBtn" type="button">从图片选择</button>
              <button class="wk-glass-text-btn" id="coverRestoreBtn" type="button">恢复自动封面</button>
            </div>
            <p class="wk-cover-editor__status" id="coverEditorStatus" role="status" aria-live="polite"></p>
          </div>
        </div>`;
      const status = body.querySelector('#coverEditorStatus');
      const previewHost = body.querySelector('.wk-cover-editor__preview');
      const pickBtn = body.querySelector('#coverPickBtn');
      const restoreBtn = body.querySelector('#coverRestoreBtn');
      const detectHasCover = async () => {
        try {
          const res = await fetch(`/api/books/${bookMeta.id}`, { cache: 'no-store' });
          if (res.ok) return !!(await res.json()).hasCover;
        } catch {}
        return !!bookMeta.hasCover;
      };
      const setStatus = (text, kind = '') => {
        if (!status) return;
        status.textContent = text;
        status.className = 'wk-cover-editor__status' + (kind ? ` is-${kind}` : '');
      };
      const setBusy = (v) => {
        busy = v;
        if (pickBtn) pickBtn.disabled = v;
        if (restoreBtn) restoreBtn.disabled = v;
      };
      const renderPreview = (hasCover) => {
        if (!previewHost) return;
        previewHost.innerHTML = hasCover
          ? `<img src="${esc(coverUrl(bookMeta, 240))}" alt="${esc(bookMeta.title)}">`
          : `<span class="wk-cover-editor__empty">无封面</span>`;
      };
      renderPreview(!!bookMeta.hasCover);
      pickBtn?.addEventListener('click', () => {
        if (!busy) input.click();
      });
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        setBusy(true);
        setStatus(`正在上传封面（${Math.max(1, Math.round(file.size / 1024))} KB）…`);
        haptics.play('action');
        try {
          await uploadBookCover(bookMeta.id, file);
          renderPreview(true);
          setStatus('封面已更新，正在刷新书库…', 'ok');
          await Promise.resolve(onChanged?.({ type: 'cover-updated', book: bookMeta }));
          setStatus('封面已更新', 'ok');
          haptics.play('success');
        } catch (err) {
          setStatus(err.message || '封面保存未完成，请重试', 'error');
          haptics.play('error');
        } finally {
          setBusy(false);
        }
      });
      restoreBtn?.addEventListener('click', async () => {
        if (busy) return;
        setBusy(true);
        setStatus('正在恢复自动封面…');
        haptics.play('action');
        try {
          await restoreBookCover(bookMeta.id);
          const hasCover = await detectHasCover();
          renderPreview(hasCover);
          setStatus(hasCover ? '已恢复自动封面，正在刷新书库…' : '自定义封面已移除，正在刷新书库…', 'ok');
          await Promise.resolve(onChanged?.({ type: 'cover-restored', book: bookMeta, hasCover }));
          setStatus(hasCover ? '已恢复自动封面' : '自定义封面已移除（原书无封面）', 'ok');
          haptics.play('success');
        } catch (err) {
          setStatus(err.message || '恢复封面失败，请重试', 'error');
          haptics.play('error');
        } finally {
          setBusy(false);
        }
      });
    },
    onClose: () => input.remove(),
  });
}

/* ---------------- 8. 分卷检测（第X卷 / 部 / 册 / Volume N） ---------------- */

const CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const NUM_CHARS = '0-9０-９零〇一二三四五六七八九十百千万萬两兩';

function cnNumber(raw = '') {
  const src = String(raw).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (/^\d+$/.test(src)) return parseInt(src, 10);
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const ch of src) {
    if (CN_NUM[ch] !== undefined) {
      digit = CN_NUM[ch];
    } else if (ch === '十' || ch === '百' || ch === '千' || ch === '万' || ch === '萬') {
      const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000, 萬: 10000 }[ch];
      if (unit === 10000) {
        total = total + (section + digit) * unit || unit;
        section = 0;
        digit = 0;
      } else {
        section += (digit || 1) * unit;
        digit = 0;
      }
    }
  }
  return total + section + digit;
}

const VOLUME_TITLE_RE = new RegExp(
  `^(.*?)[\\s·・:：\\-—_（(]*((?:第[${NUM_CHARS}]+[卷部册])|(?:卷\\s*[${NUM_CHARS}]+)|(?:[上中下]册)|(?:vol(?:ume)?\\.?\\s*\\d+))[)）]?\\s*$`,
  'i'
);

export function parseVolumeTitle(title = '') {
  const m = VOLUME_TITLE_RE.exec(String(title).trim());
  if (!m) return null;
  const stem = (m[1] || '').replace(/[\s·・:：\-—_（(]+$/, '').trim();
  if (!stem) return null;
  const marker = m[2];
  const numMatch = new RegExp(`[${NUM_CHARS}]+`).exec(marker);
  const volume = numMatch ? cnNumber(numMatch[0]) : 0;
  return { stem, marker, volume: Number.isFinite(volume) ? volume : 0 };
}

/**
 * 按书名里的「第X卷 / 第X部 / 卷X / 上中下册 / Volume N」聚合同系列分卷。
 * 返回按卷序排好的书目数组（含传入的书），不足 2 卷返回空数组。
 */
export function detectVolumeSiblings(books = [], book = null) {
  if (!book) return [];
  const info = parseVolumeTitle(book.title);
  const stem = info ? info.stem : String(book.title || '').trim();
  const author = book.author || '';
  const matched = books.filter((b) => {
    const p = parseVolumeTitle(b.title);
    return p && p.stem === stem && (b.author || '') === author;
  });
  if (!info && matched.length < 2) return [];
  const group = info ? matched : [book, ...matched.filter((b) => b.id !== book.id)];
  if (group.length < 2) return [];
  return [...group].sort((a, b) => {
    const pa = parseVolumeTitle(a.title);
    const pb = parseVolumeTitle(b.title);
    return (pa?.volume ?? 0) - (pb?.volume ?? 0) || String(a.title).localeCompare(String(b.title), 'zh-CN');
  });
}

/* ---------------- 9. TXT 章节识别：默认规则 + 输入预览 ---------------- */

export const TXT_DEFAULT_CHAPTER_RULE =
  '^(第[0-9０-９零〇一二三四五六七八九十百千万萬两兩]+[章节節回卷集部篇幕话話]|序章|序言|楔子|引子|尾声|尾聲|终章|終章|后记|後記|番外|chapter\\s*\\d+)';
export const TXT_DEFAULT_VOLUME_RULE =
  '^(第[0-9０-９零〇一二三四五六七八九十百千万萬两兩]+[卷部]|vol(?:ume)?\\.?\\s*\\d+)';
const TXT_HEADING_MAX_CHARS = 90;
const TXT_PREVIEW_LIMIT = 6;

/**
 * TXT 导入前的「章节识别」步骤：自定义正则、实时命中数与前几条标题预览。
 * onConfirm 只收表达式字符串；取消/关闭返回 null。
 */
export function openTxtChapterSheet({
  fileName = '',
  lines = [],
  defaultRule = TXT_DEFAULT_CHAPTER_RULE,
  volumeRule = TXT_DEFAULT_VOLUME_RULE,
  truncated = false,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    showJellySheet({
      code: 'IMPORT / TXT-INDEX',
      title: '章节识别',
      heightFactor: 0.82,
      renderBody(body, close) {
        body.innerHTML = `
          <p class="wk-sheet-hint">《${esc(fileName)}》导入前先确认章节规则：每命中一行就切一章。默认规则覆盖「第X章 / 卷 / 节」等标题。</p>
          <label class="txt-rule-label" for="txtRuleInput">章节正则</label>
          <input class="wk-modal__input txt-rule-input" id="txtRuleInput" type="text" spellcheck="false" autocomplete="off" aria-label="章节正则表达式">
          <div class="txt-rule-meta">
            <span class="txt-rule-count" id="txtRuleCount" role="status" aria-live="polite">正在识别…</span>
            <span class="archive-code" id="txtRuleSample"></span>
          </div>
          <p class="txt-rule-error" id="txtRuleError" role="alert" hidden></p>
          <div class="txt-rule-preview" id="txtRulePreview"></div>
          <p class="txt-rule-volume" id="txtRuleVolume"></p>
          <p class="txt-rule-hint">${truncated ? '文件较大，预览与命中基于前 20000 行；导入仍会按规则处理全文。' : '命中数实时更新；确认后按该规则生成章节并导入。'}</p>
          <div class="txt-rule-actions">
            <button class="wk-glass-text-btn" id="txtRuleCancel" type="button">取消</button>
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="txtRuleConfirm" type="button">确认导入</button>
          </div>`;
        const input = body.querySelector('#txtRuleInput');
        const countEl = body.querySelector('#txtRuleCount');
        const sampleEl = body.querySelector('#txtRuleSample');
        const errorEl = body.querySelector('#txtRuleError');
        const previewEl = body.querySelector('#txtRulePreview');
        const volumeEl = body.querySelector('#txtRuleVolume');
        const confirmBtn = body.querySelector('#txtRuleConfirm');
        input.value = defaultRule;
        let volumeRe = null;
        try {
          volumeRe = new RegExp(volumeRule, 'i');
        } catch {}
        const evaluate = () => {
          const raw = input.value.trim();
          let re = null;
          let error = '';
          if (!raw) error = '请填写章节正则表达式';
          else {
            try {
              re = new RegExp(raw, 'i');
            } catch (err) {
              error = `正则无效：${err.message}`;
            }
          }
          if (error) {
            countEl.textContent = '无法识别';
            countEl.classList.remove('is-ok', 'is-bad');
            countEl.classList.add('is-bad');
            errorEl.hidden = false;
            errorEl.textContent = error;
            previewEl.innerHTML = '';
            confirmBtn.disabled = true;
            sampleEl.textContent = '';
            return;
          }
          const hits = [];
          let volumeHits = 0;
          const volumeTitles = [];
          for (const line of lines) {
            if (!line || line.length > TXT_HEADING_MAX_CHARS) continue;
            if (re.test(line)) hits.push(line);
            if (volumeRe?.test(line)) {
              volumeHits += 1;
              if (volumeTitles.length < 3) volumeTitles.push(line);
            }
          }
          const ok = hits.length > 0;
          countEl.textContent = `命中 ${hits.length} 条章节标题`;
          countEl.classList.toggle('is-ok', ok);
          countEl.classList.toggle('is-bad', !ok);
          sampleEl.textContent = hits.length ? `预览前 ${Math.min(hits.length, TXT_PREVIEW_LIMIT)} 条` : '';
          errorEl.hidden = ok;
          if (!ok) errorEl.textContent = '没有命中任何行，请检查表达式（或直接使用默认规则）';
          previewEl.innerHTML = hits
            .slice(0, TXT_PREVIEW_LIMIT)
            .map(
              (title, i) => `<div class="txt-rule-preview__item">
                <span class="archive-code">CH.${String(i + 1).padStart(2, '0')}</span>
                <span class="txt-rule-preview__title">${esc(title)}</span>
              </div>`
            )
            .join('');
          confirmBtn.disabled = !ok;
          if (volumeHits >= 2) {
            volumeEl.hidden = false;
            volumeEl.textContent = `检测到 ${volumeHits} 条分卷标记：${volumeTitles.join(' / ')}${volumeHits > volumeTitles.length ? ' …' : ''}（导入后可在「本地」合并分卷）`;
          } else {
            volumeEl.hidden = true;
            volumeEl.textContent = '';
          }
        };
        let timer = 0;
        input.addEventListener('input', () => {
          clearTimeout(timer);
          timer = setTimeout(evaluate, 120);
        });
        confirmBtn.addEventListener('click', () => {
          if (confirmBtn.disabled) return;
          haptics.play('action');
          const rule = input.value.trim();
          finish({ rule });
          close();
        });
        body.querySelector('#txtRuleCancel')?.addEventListener('click', () => {
          finish(null);
          close();
        });
        evaluate();
        setTimeout(() => {
          input.focus();
          input.select();
        }, 60);
      },
      onClose: () => finish(null),
    });
  });
}
