// Bookmark & excerpt library subpage.
import {
  getBookmarks,
  removeBookmark,
  updateBookmark,
  libraryBookmarks,
  getHistory,
  recordHistory,
  removeHistoryItem,
  clearHistory,
  getQuoteCardPrefs,
} from '../store.js';
import { profileSync } from '../profile-sync.js';
import { chartEscape } from './stats-charts.js';
import { coverUrl, showConfirmModal } from '../sheets.js';
import { haptics } from '../haptics.js';
import { hydrateArchiveIcons } from '../archive-icons.js';

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtTime = (ts) =>
  ts
    ? new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';

export function createBookmarksPageModule(ctx) {
  const { pagesState, getAdminVersion, attachAdminVersionFoot, buildSubpageHeader, wkCode, openSubroute } = ctx;
  /* ---------------- 书签与摘录库（bookmark_library_page.dart） ---------------- */

  function buildBookmarksPage(page) {
    buildSubpageHeader(page, '书签与摘录', 'COLLECTION / EXCERPTS');
    const body = document.createElement('div');
    body.className = 'subpage-body bm-page';
    const state = {
      query: '',
      filter: 'all', // all | uncategorized | book | category id
      openGroups: new Set(),
      editing: null,
      repaint: null,
    };

    const categories = () => {
      const names = new Set();
      libraryBookmarks().forEach((mark) => {
        const name = String(mark.category || '').trim();
        if (name) names.add(name);
      });
      return [...names].sort((a, b) => a.localeCompare(b, 'zh'));
    };

    const matchQuery = (mark, query) => {
      if (!query) return true;
      const haystack = [mark.quote, mark.note, mark.bookTitle, mark.bookAuthor, mark.chapterLabel, mark.category]
        .filter(Boolean)
        .join('\n')
        .toLowerCase();
      return haystack.includes(query.toLowerCase());
    };

    const draw = () => {
      const valid = new Set(pagesState.books.map((b) => b.id));
      const bookById = new Map(pagesState.books.map((book) => [String(book.id), book]));
      const all = libraryBookmarks().filter((mark) => (!valid.size ? true : valid.has(String(mark.bookId))));
      const searched = all.filter((mark) => matchQuery(mark, state.query));
      const cats = categories();
      let list = searched;
      if (state.filter === 'uncategorized') list = searched.filter((mark) => !String(mark.category || '').trim());
      else if (state.filter === 'book') list = searched;
      else if (state.filter && state.filter !== 'all')
        list = searched.filter((mark) => String(mark.category || '') === state.filter);
      const bookCount = new Set(list.map((mark) => String(mark.bookId))).size;

      const catChips = [
        `<button type="button" class="bm-cat${state.filter === 'all' ? ' is-on' : ''}" data-bm-cat="all">全部书签</button>`,
        `<button type="button" class="bm-cat${state.filter === 'book' ? ' is-on' : ''}" data-bm-cat="book">按书分类</button>`,
        `<button type="button" class="bm-cat${state.filter === 'uncategorized' ? ' is-on' : ''}" data-bm-cat="uncategorized">未分类</button>`,
        ...cats.map(
          (name) =>
            `<button type="button" class="bm-cat${state.filter === name ? ' is-on' : ''}" data-bm-cat="${chartEscape(name)}">${chartEscape(name)}</button>`
        ),
      ].join('');

      const itemHtml = (mark) => {
        const book = bookById.get(String(mark.bookId));
        const author = mark.bookAuthor || book?.author || '佚名';
        const isEditing = state.editing === mark.id;
        const styleLabel = { bookmark: '书签', highlight: '划线', note: '批注' }[mark.style] || '书签';
        return `<article class="bm-item" data-bm-id="${chartEscape(mark.id)}">
        <div class="bm-item__head">
          <span class="bm-item__where">${esc(mark.bookTitle || book?.title || '未知书目')}${mark.chapterLabel ? ` · ${esc(mark.chapterLabel)}` : ''} · ${esc(author)}</span>
          ${mark.category ? `<span class="bm-cat-tag">${esc(mark.category)}</span>` : ''}
        </div>
        <p class="bm-item__quote ${mark.quote ? '' : 'is-empty'}">${esc(mark.quote || '（整页书签，没有摘录文字）')}</p>
        ${
          isEditing
            ? `<div class="bm-note-editor">
                <textarea data-bm-note placeholder="写一段长批注…" maxlength="400">${esc(mark.note || '')}</textarea>
                <div class="bm-note-editor__row">
                  <span class="bm-item__style"><i class="is-${mark.style || 'bookmark'}"></i>划线样式</span>
                  ${['bookmark', 'highlight', 'note']
                    .map(
                      (style) =>
                        `<button type="button" class="bm-style-dot${(mark.style || 'bookmark') === style ? ' is-on' : ''}" data-style="${style}" data-bm-style aria-label="${style}"></button>`
                    )
                    .join('')}
                </div>
                <div class="bm-note-editor__row">
                  <input class="bm-cat-input" data-bm-cat-input list="bmCatList" placeholder="分类（可新建）" maxlength="30" value="${esc(mark.category || '')}">
                  <button type="button" class="tool-text" data-bm-save>保存</button>
                  <button type="button" class="tool-text" data-bm-cancel>取消</button>
                </div>
              </div>`
            : `${mark.note ? `<p class="bm-item__note">${esc(mark.note)}</p>` : ''}
               <div class="bm-item__foot">
                 <span class="bm-item__style"><i class="is-${mark.style || 'bookmark'}"></i>${styleLabel}</span>
                 <button type="button" data-bm-act="edit">编辑</button>
                 <button type="button" data-bm-act="share">摘录卡</button>
                 <button type="button" data-bm-act="category">分类</button>
                 <button type="button" data-bm-act="jump">跳转原文</button>
                 <button type="button" class="is-danger" data-bm-act="delete">删除</button>
               </div>`
        }
      </article>`;
      };

      let listHtml = '';
      if (!list.length) {
        listHtml = `<div class="panel-empty archive-registration">
        <p class="archive-code">BOOKMARKS / EMPTY</p>
        <h3>${all.length ? '没有匹配的记号' : '还没有书签或摘录'}</h3>
        <p>${all.length ? '换个关键词，或切换分类筛选。' : '在阅读器底栏点「书签」，或长按正文划词高亮即可收藏。'}</p>
      </div>`;
      } else if (state.filter === 'book') {
        const groups = new Map();
        list.forEach((mark) => {
          const key = String(mark.bookId);
          if (!groups.has(key))
            groups.set(key, { title: mark.bookTitle || bookById.get(key)?.title || '未知书目', marks: [] });
          groups.get(key).marks.push(mark);
        });
        listHtml = [...groups.entries()]
          .map(([bookId, group]) => {
            const open = state.openGroups.has(bookId);
            return `<section class="bm-group${open ? ' is-open' : ''}" data-bm-group="${chartEscape(bookId)}">
            <button type="button" class="bm-group__head" data-bm-group-toggle="${chartEscape(bookId)}" aria-expanded="${open}">
              <span><strong>${esc(group.title)}</strong><span style="margin-left:8px;">${group.marks.length} 条</span></span>
              <svg class="bm-group__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <div class="bm-group__body">${group.marks.map(itemHtml).join('')}</div>
          </section>`;
          })
          .join('');
      } else {
        listHtml = list.map(itemHtml).join('');
      }

      body.innerHTML = `
      <div class="bm-toolbar">
        <div class="bm-search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>
          <input type="search" id="bmSearch" placeholder="搜索摘录、批注、书名、作者或章节" value="${esc(state.query)}" autocomplete="off" aria-label="搜索书签">
        </div>
        <div class="bm-cats" role="tablist" aria-label="书签分类">${catChips}</div>
        <div class="bm-statbar">
          <span>${list.length} 条记录 · ${bookCount} 本书</span>
          <span>${state.query ? 'SEARCH' : 'ALL MARKS'} / ${all.length}</span>
        </div>
      </div>
      <datalist id="bmCatList">${cats.map((name) => `<option value="${chartEscape(name)}"></option>`).join('')}</datalist>
      <div class="bm-lib">${listHtml}</div>
    `;

      // 搜索（保持输入焦点与光标）
      const search = body.querySelector('#bmSearch');
      search?.addEventListener('input', () => {
        state.query = search.value.trim();
        const at = search.selectionStart;
        draw();
        const next = body.querySelector('#bmSearch');
        if (next) {
          next.focus();
          next.setSelectionRange(at, at);
        }
      });
      body.querySelectorAll('[data-bm-cat]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.filter = btn.dataset.bmCat;
          draw();
        });
      });
      body.querySelectorAll('[data-bm-group-toggle]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.bmGroupToggle;
          if (state.openGroups.has(id)) state.openGroups.delete(id);
          else state.openGroups.add(id);
          draw();
        });
      });

      body.querySelectorAll('[data-bm-id]').forEach((article) => {
        const id = article.dataset.bmId;
        const mark = all.find((item) => item.id === id);
        if (!mark) return;
        article.querySelector('[data-bm-act="edit"]')?.addEventListener('click', () => {
          state.editing = id;
          draw();
        });
        article.querySelector('[data-bm-cancel]')?.addEventListener('click', () => {
          state.editing = null;
          draw();
        });
        article.querySelectorAll('[data-bm-style]').forEach((dot) => {
          dot.addEventListener('click', () => {
            article.querySelectorAll('[data-bm-style]').forEach((item) => item.classList.remove('is-on'));
            dot.classList.add('is-on');
          });
        });
        article.querySelector('[data-bm-save]')?.addEventListener('click', () => {
          const note = article.querySelector('[data-bm-note]')?.value || '';
          const style = article.querySelector('[data-bm-style].is-on')?.dataset.style || mark.style || 'bookmark';
          const category = article.querySelector('[data-bm-cat-input]')?.value || '';
          const updated = updateBookmark(id, { note, style, category });
          state.editing = null;
          haptics.play('success');
          draw();
          if (updated) {
            // FIX-P0-10：编辑后必须把真实条目推给 /api/profile/bookmarks（旧实现传 [],[]
            // 直接被 syncBookmarks 跳过 → 批注/分类永不上传）。updatedAt 取新时间戳，
            // 保证服务端按书 LWW 接受这次修改（不改动 ranges / quote / markStyle 等字段）。
            const payload = { ...updated, updatedAt: Date.now() };
            profileSync.syncBookmarks([payload]).catch(() => {});
          }
        });
        article.querySelector('[data-bm-act="category"]')?.addEventListener('click', () => {
          state.editing = id;
          draw();
          requestAnimationFrame(() =>
            body.querySelector(`[data-bm-id="${CSS.escape(id)}"] [data-bm-cat-input]`)?.focus()
          );
        });
        article.querySelector('[data-bm-act="share"]')?.addEventListener('click', async () => {
          haptics.play('selection');
          try {
            const { openQuoteCardPreview } = await import('../share-card.js');
            const book = bookById.get(String(mark.bookId));
            const spec = {
              title: mark.bookTitle || book?.title || '未命名书目',
              author: mark.bookAuthor || book?.author || '佚名',
              chapter: mark.chapterLabel || '',
              text: mark.quote || '（页签位置标记）',
              code: `WK-${
                String(mark.bookId)
                  .replace(/[^0-9a-zA-Z]/g, '')
                  .slice(-5)
                  .toUpperCase() || '00000'
              }`,
              // FIX-P0-10：不再硬编码 style:'archive'（会覆盖用户在摘录卡面板保存的主题偏好）。
              theme: getQuoteCardPrefs().theme,
              date: new Date(Number(mark.recordedAt) || Number(mark.createdAt) || Date.now()),
              note: mark.note || '',
            };
            await openQuoteCardPreview(spec);
          } catch (err) {
            console.error('[bookmarks] quote card', err);
          }
        });
        article.querySelector('[data-bm-act="jump"]')?.addEventListener('click', () => {
          const bTitle =
            mark.bookTitle || pagesState.books.find((b) => String(b.id) === String(mark.bookId))?.title || '';
          if (bTitle) {
            try {
              sessionStorage.setItem('wk.pendingBookTitle', JSON.stringify({ id: mark.bookId, title: bTitle }));
            } catch {}
          }
          location.href = `/read.html?id=${encodeURIComponent(mark.bookId)}&ch=${mark.chapterIndex ?? 0}&p=${mark.paragraphIndex ?? 0}`;
        });
        article.querySelector('[data-bm-act="delete"]')?.addEventListener('click', () => {
          removeBookmark(id);
          profileSync.syncBookmarks([], [id]).catch(() => {});
          haptics.play('selection');
          draw();
        });
      });
    };

    state.repaint = draw;
    window.__wkBookmarks = {
      get state() {
        return { query: state.query, filter: state.filter, editing: state.editing };
      },
      redraw: draw,
      library: () => libraryBookmarks(),
    };
    draw();
    page.appendChild(body);
  }

  function buildHistoryPage(page) {
    const rightHtml = `<button class="wk-glass-text-btn" id="clearHistoryBtn">清空</button>`;
    buildSubpageHeader(page, '阅读历史', 'PERSONAL / HISTORY', rightHtml);
    const body = document.createElement('div');
    body.className = 'subpage-body';

    const draw = () => {
      const valid = new Set(pagesState.books.map((b) => b.id));
      const list = getHistory().filter((h) => (!valid.size ? true : valid.has(h.bookId)));
      body.innerHTML = list.length
        ? `<div class="novel-list">${list
            .map(
              (h) => `
          <article class="novel-row" data-read-id="${h.bookId}">
            <img class="novel-row__cover" src="${coverUrl({ id: h.bookId }, 240)}" alt="" onerror="this.style.visibility='hidden'">
            <div class="novel-row__body">
              <span class="archive-code">${wkCode(h.bookId)} · ${new Date(h.visitedAt).toLocaleString()}</span>
              <h3 class="novel-row__title">${esc(h.title)}</h3>
              <p class="novel-row__meta">${esc(h.author)} · ${esc(h.chapterLabel)} · ${Math.round((h.percent || 0) * 100)}%</p>
            </div>
            <button class="wk-glass-text-btn" data-del-hist="${h.bookId}">删除</button>
          </article>`
            )
            .join('')}</div>`
        : `<div class="panel-empty archive-registration"><p class="archive-code">HISTORY / EMPTY</p><h3>暂无阅读记录</h3></div>`;

      body.querySelectorAll('[data-read-id]').forEach((row) => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('[data-del-hist]')) return;
          pagesState.onOpenReader?.(row.dataset.readId);
        });
      });
      body.querySelectorAll('[data-del-hist]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const delId = btn.dataset.delHist;
          const removed = getHistory().find((item) => String(item.bookId) === String(delId));
          removeHistoryItem(delId);
          haptics.play('selection');
          draw();
          if (removed && typeof window.wkToast === 'function') {
            window.wkToast(`已删除《${removed.title || '记录'}》`, 5000, {
              actionLabel: '撤销',
              onAction: () => {
                recordHistory(removed, { preserveVisitedAt: true });
                draw();
              },
            });
          }
        });
      });
    };

    page.querySelector('#clearHistoryBtn')?.addEventListener('click', async () => {
      if (!getHistory().length) return;
      const ok = await showConfirmModal({
        code: 'HISTORY / CLEAR',
        title: '清空全部阅读历史？',
        message: '不会影响书架收藏与各本书内的阅读进度位置。',
        confirmLabel: '全部清空',
        danger: true,
      });
      if (ok) {
        clearHistory();
        haptics.play('success');
        draw();
      }
    });

    draw();
    page.appendChild(body);
  }

  function buildAboutPage(page) {
    buildSubpageHeader(page, '关于', 'ABOUT / WENKU8 WEB');
    const body = document.createElement('div');
    body.className = 'subpage-body';
    body.innerHTML = `
    <div class="about-card archive-registration">
      <img src="/branding/app-icon.png" alt="" style="width:56px;height:56px;border-radius:16px;">
      <h2 class="archive-masthead__title" style="margin-top:12px;">轻小说文库 · WEB</h2>
      <p class="archive-code" style="margin-top:4px;">WENKUWEB V${esc(getAdminVersion())} · 设计对齐版本：WENKU8_FLUTTER V0.5.6</p>
      <p class="meta" style="margin-top:14px;line-height:1.7;">
        自托管本地 EPUB 小说阅读器（零构建原生 ES Module）。完整对齐 Wenku8_Flutter v0.5.6 的 48px 档案页眉、斜投影 3D 书盒、原色深浅双主题、完整四级设置系统、竖/横双模式排版与双层翻页动画。
      </p>
    </div>
  `;
    attachAdminVersionFoot(body);
    page.appendChild(body);
  }

  return { buildBookmarksPage, buildHistoryPage, buildAboutPage };
}
