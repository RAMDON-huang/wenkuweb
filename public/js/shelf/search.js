// Inline search controller and RecentSearches persistence.
import {
  renderNoCoverCard,
  countBlockedHidden,
  getBlockedTags,
  openRegionFilterSheetP2,
  getActiveTabElement,
  enforceActiveTabVisibility,
  scrollActiveTabToTop,
} from '../pages.js';
import { coverUrl, attachSheetPullDismiss } from '../sheets.js';
import { haptics } from '../haptics.js';
import {
  NovelMotion,
  easeOutCubic,
  prefersReducedMotion,
  observeCoverArrival,
  runArchivePlaneTransition,
  cancelArchivePlaneTransition,
  runArchiveParts,
  runLoadedContentSequence,
} from '../motion.js';
import { hydrateArchiveIcons, playArchiveIcon } from '../archive-icons.js';
import { esc, wkCode, clamp } from './shared.js';

const SEARCH_FIELD_HINTS = {
  all: '搜索书名 / 作者 / 标签 / ID…',
  title: '按书名搜索…',
  author: '按作者搜索…',
  tag: '按标签搜索…',
};

export function createInlineSearchModule({ state, openBook, openTargetFromDiscover }) {
  const $ = (s) => document.querySelector(s);
  /* ---------------- FIX-P2-02：RecentSearches 最近搜索（展示/回填/单删/清空） ---------------- */
  const RECENT_SEARCH_KEY = 'wk.recentSearches';
  const RECENT_SEARCH_MAX = 8;

  function readRecentSearches() {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENT_SEARCH_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw
        .map((item) => {
          if (item && typeof item === 'object') {
            return String(item.query || item.text || item.keyword || item.value || '').trim();
          }
          return String(item ?? '').trim();
        })
        .filter((s) => Boolean(s) && s !== '[object Object]')
        .slice(0, RECENT_SEARCH_MAX);
    } catch {
      return [];
    }
  }

  function writeRecentSearches(list) {
    const next = [
      ...new Set((Array.isArray(list) ? list : []).map((item) => String(item ?? '').trim()).filter(Boolean)),
    ].slice(0, RECENT_SEARCH_MAX);
    try {
      localStorage.setItem(RECENT_SEARCH_KEY, JSON.stringify(next));
    } catch {}
    return next;
  }

  function pushRecentSearch(query) {
    const value = String(query ?? '').trim();
    if (!value) return;
    writeRecentSearches([value, ...readRecentSearches().filter((item) => item !== value)]);
  }

  function removeRecentSearch(query) {
    writeRecentSearches(readRecentSearches().filter((item) => item !== String(query ?? '').trim()));
  }

  /** 繁简同搜：两侧都归一化到简体再比较（OpenCC 等长转换表来自 i18n.js） */
  function normalizeSearchText(value) {
    const raw = String(value ?? '');
    try {
      const converted = window.wkI18n?.convertContent?.(raw, 'zh-CN', { direction: 't2s' });
      return String(converted ?? raw).toLowerCase();
    } catch {
      return raw.toLowerCase();
    }
  }

  function searchRowHtml(book, extraLabel = '') {
    return `
    <article class="novel-row" data-hit-id="${book.id}">
      ${
        book.hasCover
          ? `<img class="novel-row__cover" src="${coverUrl(book, 240)}" alt="" loading="lazy">`
          : renderNoCoverCard(book, 'row', { className: 'novel-row__cover' })
      }
      <div class="novel-row__body">
        <span class="archive-code">${wkCode(book.id)}${extraLabel ? ` · ${esc(extraLabel)}` : ''}</span>
        <h3 class="novel-row__title">${esc(book.title)}</h3>
        <p class="novel-row__meta">${esc(book.author)}${(book.progress?.percent || 0) > 0 ? ` · 已读 ${Math.round(book.progress.percent * 100)}%` : ''}</p>
      </div>
    </article>`;
  }

  function createInlineSearchController() {
    const topActions = $('#topActions');
    const masthead = $('#topbarMasthead');
    const topbarRow = $('#topbarRow');
    const searchBar = $('#inlineSearchBar');
    const searchTabs = $('#inlineSearchTabs');
    const searchPane = $('#inlineSearchPane');
    const searchInput = $('#inlineSearchInput');
    const searchCloseBtn = $('#inlineSearchClose');
    const resultsEl = $('#inlineSearchResults');
    const secCodeEl = $('#inlineSearchSectionCode');
    const secTitleEl = $('#inlineSearchSectionTitle');

    let open = false;
    let searchField = 'all';
    let progress = 0;
    let rafId = 0;
    let savedTabEl = null;

    const bindSearchHitRows = (container) => {
      container.querySelectorAll('[data-hit-id]').forEach((row) => {
        row.addEventListener('click', () => {
          const id = row.dataset.hitId;
          const cov = row.querySelector('.novel-row__cover');
          pushRecentSearch(searchInput?.value);
          closeSearch({ immediate: true });
          window.wkOpenDetail?.(id, cov);
        });
      });
    };

    const renderRecentSearches = () => {
      const recent = readRecentSearches();
      if (!recent.length) return '';
      return `<div class="wk-recent-searches" aria-label="最近搜索">
      <div class="wk-recent-searches__head">
        <span class="archive-code">RECENT / SEARCHES 最近搜索</span>
        <button type="button" class="wk-glass-text-btn" data-recent-clear>清空</button>
      </div>
      <div class="wk-recent-searches__chips">
        ${recent
          .map(
            (item) => `<span class="wk-recent-chip" data-recent="${esc(item)}">
              <button type="button" class="wk-recent-chip__main">${esc(item)}</button>
              <button type="button" class="wk-recent-chip__del" data-recent-del="${esc(item)}" aria-label="删除 ${esc(item)}">×</button>
            </span>`
          )
          .join('')}
      </div>
    </div>`;
    };

    const renderResults = () => {
      if (!resultsEl) return;
      const rawQuery = (searchInput?.value || '').trim();
      const q = normalizeSearchText(rawQuery);
      const blockedHidden = countBlockedHidden(state.books);
      const blockedSet = new Set(
        getBlockedTags()
          .map((tag) => normalizeSearchText(tag))
          .filter(Boolean)
      );
      const visibleBooks = state.books.filter((book) => {
        if (!blockedSet.size) return true;
        const tags = [...(Array.isArray(book.tags) ? book.tags : []), book.category || ''];
        return !tags.some((tag) => blockedSet.has(normalizeSearchText(tag)));
      });

      if (!q) {
        const suggestions = visibleBooks.slice(0, 8);
        if (secCodeEl) secCodeEl.textContent = 'SEARCH / RESULTS';
        if (secTitleEl) secTitleEl.textContent = '你可能会喜欢';
        resultsEl.innerHTML =
          renderRecentSearches() +
          (suggestions.length
            ? `<div class="wk-search-group"><p class="wk-search-group__head"><span class="archive-code">SUGGESTIONS</span></p>${suggestions
                .map((book) => searchRowHtml(book))
                .join('')}</div>`
            : '<p class="meta" style="padding:16px 0;">换个字段或关键词试试</p>');
        bindRecentSearchActions();
        bindSearchHitRows(resultsEl);
        runLoadedContentSequence(resultsEl);
        observeCoverArrival(resultsEl);
        return;
      }

      // 多字段分组：书名 / 作者 / 标签 / 档案编号，繁简归一化后同搜。
      const groups = { title: [], author: [], tags: [], id: [] };
      for (const book of visibleBooks) {
        const pct = book.progress?.percent || 0;
        const status = pct >= 0.99 ? '已读完' : pct > 0 ? '阅读中' : '未开始';
        if (normalizeSearchText(book.title).includes(q)) groups.title.push(book);
        if (normalizeSearchText(book.author).includes(q)) groups.author.push(book);
        const tagText = [
          ...(Array.isArray(book.tags) ? book.tags : []),
          book.category || '',
          book.author || '',
          status,
          '新入库',
        ]
          .filter(Boolean)
          .join(' ');
        if (normalizeSearchText(tagText).includes(q)) groups.tags.push(book);
        if (normalizeSearchText(`${book.id} ${wkCode(book.id)}`).includes(q)) groups.id.push(book);
      }
      const fieldOrder =
        searchField === 'all' ? ['title', 'author', 'tags', 'id'] : [searchField].filter((key) => groups[key]);
      const groupTitles = { title: '书名', author: '作者', tags: '标签', id: '档案编号' };
      const total = new Set(fieldOrder.flatMap((key) => groups[key].map((book) => book.id))).size;
      if (secCodeEl) secCodeEl.textContent = `SEARCH / ${total} MATCHES`;
      if (secTitleEl) secTitleEl.textContent = `「${rawQuery}」的结果`;

      const groupHtml = fieldOrder
        .filter((key) => groups[key].length)
        .map(
          (key) => `<div class="wk-search-group" data-search-group="${key}">
          <p class="wk-search-group__head">
            <span class="archive-code">${groupTitles[key]}</span>
            <b>${groups[key].length}</b>
            <i class="archive-section__rule"></i>
            <b class="archive-section__dot"></b>
          </p>
          <div class="novel-list">${groups[key].map((book) => searchRowHtml(book, groupTitles[key])).join('')}</div>
        </div>`
        )
        .join('');

      resultsEl.innerHTML = `
      ${blockedHidden > 0 ? `<button type="button" class="wk-blocked-chip" data-search-blocked>当前结果已被标签屏蔽 · 已隐藏 ${blockedHidden} 条</button>` : ''}
      ${groupHtml || '<p class="meta" style="padding:16px 0;">换个字段或关键词试试</p>'}
    `;
      resultsEl.querySelector('[data-search-blocked]')?.addEventListener('click', () => {
        openRegionFilterSheetP2({
          scope: 'discover',
          region: 'discover',
          pane: 'blocked',
          books: state.books,
          onChange: renderResults,
        });
      });
      bindSearchHitRows(resultsEl);
      runLoadedContentSequence(resultsEl);
      observeCoverArrival(resultsEl);
    };

    const bindRecentSearchActions = () => {
      if (!resultsEl) return;
      resultsEl.querySelectorAll('.wk-recent-chip__main').forEach((btn) => {
        btn.addEventListener('click', () => {
          const value = btn.closest('.wk-recent-chip')?.dataset.recent || '';
          if (searchInput) searchInput.value = value;
          renderResults();
          searchInput?.focus();
        });
      });
      resultsEl.querySelectorAll('[data-recent-del]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          removeRecentSearch(btn.dataset.recentDel);
          renderResults();
        });
      });
      resultsEl.querySelector('[data-recent-clear]')?.addEventListener('click', () => {
        writeRecentSearches([]);
        renderResults();
      });
    };

    const applyExpansionFrame = (t) => {
      const exp = easeOutCubic(t);
      const wobble = prefersReducedMotion() ? 0 : NovelMotion.jelly(t);
      const rowW = topbarRow?.getBoundingClientRect().width || 342;
      const width = 40 + (rowW - 40) * exp;
      const radius = 24 - exp;

      if (masthead) {
        masthead.style.opacity = (1 - exp).toFixed(3);
        masthead.style.pointerEvents = exp > 0.25 ? 'none' : '';
      }
      if (topActions) {
        topActions.style.opacity = (1 - Math.min(1, exp * 3)).toFixed(3);
        topActions.style.pointerEvents = t > 0.05 ? 'none' : '';
      }
      if (searchBar) {
        searchBar.style.width = `${width.toFixed(1)}px`;
        searchBar.style.borderRadius = `${radius.toFixed(1)}px`;
        const sx = (1 + 0.026 * wobble).toFixed(4);
        const sy = (1 - 0.042 * wobble).toFixed(4);
        searchBar.style.transform = `scale(${sx}, ${sy})`;
      }
      if (searchTabs) {
        searchTabs.style.opacity = exp.toFixed(3);
        searchTabs.style.maxHeight = `${Math.round(48 * exp)}px`;
      }
      window.wkDock?.setHiddenProgress(t);
    };

    const setSearchPaneActive = (active) => {
      if (!searchPane) return;
      searchPane.hidden = !active;
      searchPane.inert = !active;
    };

    const openSearch = () => {
      if (open) return;
      open = true;
      document.body.classList.add('search-open');
      savedTabEl = getActiveTabElement();
      // N08：在发现页往下滚后再唤出搜索，旧滚动位置会让搜索标题与「收起」跑到视口上方，
      // 首条结果也被悬浮搜索栏压住。展开搜索面板前统一回到文档顶部。
      if (window.scrollY > 0) {
        try {
          window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
        } catch {
          window.scrollTo(0, 0);
        }
      }

      if (searchBar) searchBar.hidden = false;
      if (searchTabs) searchTabs.hidden = false;
      if (searchInput) searchInput.placeholder = SEARCH_FIELD_HINTS[searchField] || '搜索…';
      window.wkSyncSegs?.(searchTabs);
      hydrateArchiveIcons(searchBar);
      renderResults();

      if (prefersReducedMotion()) {
        progress = 1;
        applyExpansionFrame(1);
        if (savedTabEl) savedTabEl.hidden = true;
        setSearchPaneActive(true);
        searchInput?.focus();
        return;
      }

      if (rafId) cancelAnimationFrame(rafId);
      const from = progress;
      const t0 = performance.now();
      const total = Math.max(16, NovelMotion.ENTER * (1 - from));

      setSearchPaneActive(true);
      runArchivePlaneTransition({
        container: document.getElementById('tabStage'),
        incoming: searchPane,
        outgoing: savedTabEl,
        direction: 1,
        durationMs: NovelMotion.ENTER,
        onComplete: () => runArchiveParts(searchPane),
      });

      const step = (now) => {
        const k = clamp((now - t0) / total, 0, 1);
        progress = from + (1 - from) * k;
        applyExpansionFrame(progress);
        if (k < 1) {
          rafId = requestAnimationFrame(step);
        } else {
          rafId = 0;
          progress = 1;
          applyExpansionFrame(1);
          searchInput?.focus();
        }
      };
      rafId = requestAnimationFrame(step);
    };

    const closeSearch = ({ immediate = false } = {}) => {
      if (!open && progress === 0) return;
      open = false;
      searchInput?.blur();
      const restoreTab = getActiveTabElement() || savedTabEl || document.getElementById('tabDiscover');

      const cleanup = () => {
        progress = 0;
        if (searchBar) {
          searchBar.hidden = true;
          searchBar.style.width = '';
          searchBar.style.transform = '';
          searchBar.style.borderRadius = '';
        }
        if (searchTabs) {
          searchTabs.hidden = true;
          searchTabs.style.opacity = '';
          searchTabs.style.maxHeight = '';
        }
        if (masthead) {
          masthead.style.opacity = '';
          masthead.style.pointerEvents = '';
        }
        if (topActions) {
          topActions.style.opacity = '';
          topActions.style.pointerEvents = '';
        }
        setSearchPaneActive(false);
        document.body.classList.remove('search-open');
        enforceActiveTabVisibility();
        window.wkDock?.setHiddenProgress(0);
      };

      if (immediate || prefersReducedMotion()) {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        cancelArchivePlaneTransition(document.getElementById('tabStage'));
        cleanup();
        return;
      }

      if (rafId) cancelAnimationFrame(rafId);
      const from = progress;
      const t0 = performance.now();
      const total = Math.max(16, NovelMotion.EXIT * from);

      runArchivePlaneTransition({
        container: document.getElementById('tabStage'),
        incoming: getActiveTabElement() || restoreTab,
        outgoing: searchPane,
        direction: -1,
        durationMs: NovelMotion.EXIT,
        onComplete: () => {
          if (!open) {
            setSearchPaneActive(false);
            if (searchTabs) searchTabs.hidden = true;
            document.body.classList.remove('search-open');
          }
          enforceActiveTabVisibility();
        },
      });

      const step = (now) => {
        const k = clamp((now - t0) / total, 0, 1);
        progress = from * (1 - k);
        applyExpansionFrame(progress);
        if (k < 1) {
          rafId = requestAnimationFrame(step);
        } else {
          rafId = 0;
          cancelArchivePlaneTransition(document.getElementById('tabStage'));
          cleanup();
        }
      };
      rafId = requestAnimationFrame(step);
    };

    topActions?.addEventListener('click', (e) => {
      if (e.target.closest('#searchBtn')) openSearch();
    });
    searchCloseBtn?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    });
    searchCloseBtn?.addEventListener('click', (e) => {
      e.preventDefault();
      closeSearch();
    });
    searchInput?.addEventListener('input', renderResults);
    searchInput?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      pushRecentSearch(searchInput?.value);
      renderResults();
    });
    searchInput?.addEventListener('blur', () => {
      const v = String(searchInput?.value || '').trim();
      if (v.length >= 1) pushRecentSearch(v);
    });
    resultsEl?.addEventListener('click', (e) => {
      if (e.target.closest('.novel-row')) {
        const v = String(searchInput?.value || '').trim();
        if (v) pushRecentSearch(v);
      }
    });
    const paneCloseBtn = document.getElementById('inlineSearchPaneClose');
    paneCloseBtn?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    });
    paneCloseBtn?.addEventListener('click', (e) => {
      e.preventDefault();
      closeSearch();
    });
    $('#searchFieldSeg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sfield]');
      if (!btn) return;
      searchField = btn.dataset.sfield;
      document.querySelectorAll('#searchFieldSeg .wk-seg__btn').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      window.wkSyncSegs?.(searchTabs);
      if (searchInput) searchInput.placeholder = SEARCH_FIELD_HINTS[searchField] || '搜索…';
      haptics.play('selection');
      renderResults();
    });

    const api = {
      open: openSearch,
      close: closeSearch,
      get isOpen() {
        return open;
      },
      get progress() {
        return progress;
      },
    };
    window.wkInlineSearch = api;
    return api;
  }

  /* FIX-P2-02：搜索字段补「全部」分组入口（书名/作者/标签/ID 多字段同时命中）。 */
  (function installSearchFieldAllSegment() {
    const seg = document.getElementById('searchFieldSeg');
    if (!seg || seg.querySelector('[data-sfield="all"]')) return;
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'wk-seg__btn is-active';
    allBtn.dataset.sfield = 'all';
    allBtn.setAttribute('role', 'tab');
    allBtn.setAttribute('aria-selected', 'true');
    allBtn.textContent = '全部';
    seg.insertBefore(allBtn, seg.firstChild);
    seg.querySelectorAll('[data-sfield]:not([data-sfield="all"])').forEach((btn) => {
      btn.classList.remove('is-active');
      btn.setAttribute('aria-selected', 'false');
    });
  })();

  attachSheetPullDismiss(document.querySelector('#themeSheet .theme-sheet__panel'), () => {
    const s = $('#themeSheet');
    if (s) {
      s.hidden = true;
      s.inert = true;
    }
  });

  // FIX-P2-02：发现页不再有 #filterMenu 下拉；筛选/视图统一走 Region 工具栏抽屉。
  return {
    createInlineSearchController,
    readRecentSearches,
    writeRecentSearches,
    pushRecentSearch,
    removeRecentSearch,
  };
}
