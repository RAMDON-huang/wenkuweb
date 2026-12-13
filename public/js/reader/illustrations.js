// Volume-wide illustration gallery scanner and paragraph-anchored illustration layout drawer.
import { haptics } from '../haptics.js';
import { profileSync } from '../profile-sync.js';
import { downloadBlob } from '../share-card.js';

export function createIllustrationsModule(ctx) {
  const {
    bookId,
    isServerBook,
    toast,
    closeSheets,
    openImageViewer,
    getEngine,
    readJsonSafe,
    writeJsonSafe,
    scheduleReaderPostRender,
    bookTitleText,
    getSettings,
    getLastReaderMetrics,
    closeIllustrationGallery,
  } = ctx;
  let illustGalleryBound = false;
  const $ = (s) => document.querySelector(s);
  const esc = (s = '') =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // Proxy getter for mutable engine reference
  /* ---------------- P2-06-1：本卷跨章插图集 ---------------- */

  const ILLUSTRATION_PLACEMENT_KEY = 'wk.illustrationPlacements';

  function readPlacementStore() {
    const raw = readJsonSafe(ILLUSTRATION_PLACEMENT_KEY, {});
    return raw && typeof raw === 'object' ? raw : {};
  }

  function writePlacementStore(store) {
    writeJsonSafe(ILLUSTRATION_PLACEMENT_KEY, store || {});
  }

  function bookPlacements() {
    const store = readPlacementStore();
    return Array.isArray(store[bookId]) ? store[bookId] : [];
  }

  function saveBookPlacements(list) {
    const store = readPlacementStore();
    store[bookId] = list;
    writePlacementStore(store);
    window.__wk = window.__wk || {};
    window.__wk.illustPlacements = {
      bookId,
      count: list.length,
      at: performance.now(),
      list: list.map((p) => ({ ...p })),
    };
  }

  /** 解析某章 nodesHtml 里真实插图（章节未渲染也能扫到：data-pidx + figure.r-img-block）。 */
  function chapterImagesOf(data) {
    if (!data?.nodesHtml) return [];
    const box = document.createElement('div');
    box.innerHTML = data.nodesHtml;
    const out = [];
    box.querySelectorAll('.r-img-block img, figure.r-img-block img, img').forEach((img) => {
      const src = img.getAttribute('src') || '';
      if (!src) return;
      const holder = img.closest('[data-pidx]');
      const pIdx = holder ? Number(holder.dataset.pidx) : 0;
      const w = Number(img.getAttribute('width')) || 0;
      if (w && w > 0 && w < 80) return; // 小尺寸注释图标
      out.push({ url: src, paragraphIndex: Number.isFinite(pIdx) ? pIdx : 0, alt: img.getAttribute('alt') || '' });
    });
    return out;
  }

  async function scanVolumeIllustrations() {
    if (!getEngine()) return { images: [], volume: { title: '', start: 0, end: 0 }, chapters: 0, ms: 0 };
    const started = performance.now();
    const chapters = getEngine().chapters || [];
    // 分卷范围：复用 reader-marks 的 volumeIllustrations 纯函数（只取 volume 区间）
    let volume = { title: '', start: 0, end: chapters.length };
    try {
      const probe = chapters.map((c) => ({ title: c.label, volumeTitle: c.volumeTitle ?? c.volume ?? '' }));
      const res = window.wkReaderMarks?.volumeIllustrations?.(probe, { index: getEngine().chapterIndex });
      if (res?.volume) volume = res.volume;
    } catch {}
    const images = [];
    const seen = new Set();
    for (let i = volume.start; i < volume.end; i += 1) {
      const data = await getEngine()._loadChapterData(i);
      for (const item of chapterImagesOf(data)) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        images.push({
          ...item,
          chapterIndex: i,
          chapterLabel: getEngine().chapters[i]?.label || `第 ${i + 1} 章`,
        });
      }
    }
    const result = {
      volume: {
        title: volume.title || bookTitleText() || '本卷',
        start: volume.start,
        end: volume.end,
        chapters: volume.end - volume.start,
      },
      images,
      chaptersLoaded: volume.end - volume.start,
      ms: +(performance.now() - started).toFixed(1),
    };
    window.__wk = window.__wk || {};
    window.__wk.illustrationVolume = {
      volume: result.volume,
      count: images.length,
      chapters: result.chaptersLoaded,
      ms: result.ms,
      urlSample: images.slice(0, 3).map((i) => i.url),
      chapterIndexes: [...new Set(images.map((i) => i.chapterIndex))],
      at: performance.now(),
    };
    return result;
  }

  function illustrationGalleryStyles() {
    // P2-B：样式已收进 public/css/reader.css 的 P2-B 段，这里不再运行时注入 <style>。
  }

  function ensureIllustrationGallery() {
    illustrationGalleryStyles();
    let overlay = document.getElementById('rIllustGallery');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'rIllustGallery';
      overlay.hidden = true;
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', '本卷插图集');
      document.body.appendChild(overlay);
    }
    if (!illustGalleryBound) {
      illustGalleryBound = true;
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeIllustrationGallery();
      });
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeIllustrationGallery();
      });
    }
    return overlay;
  }

  async function openVolumeIllustrations() {
    const scan = await scanVolumeIllustrations();
    if (!scan.images.length) {
      toast('本卷没有插图');
      return false;
    }
    const overlay = ensureIllustrationGallery();
    const currentChapter = getEngine()?.chapterIndex ?? 0;
    // 画廊分栏接入 reader-marks 的 galleryLayout（主题决定列数/间距），不再是脱节孤岛 API。
    const grid = window.wkReaderMarks?.galleryLayout?.({
      width: window.innerWidth,
      count: scan.images.length,
      theme: getSettings().illustrationTheme || 'archive',
    }) || { columns: 2, gap: 12, cellWidth: 0, cellHeight: 0, theme: 'archive' };
    overlay.innerHTML = `
    <div class="rig-panel">
      <div class="rig-head">
        <div>
          <p class="code">ILLUSTRATION / VOLUME</p>
          <h2>${esc(scan.volume.title)} · ${scan.images.length} 张</h2>
          <div class="rig-sub">含第 ${scan.volume.start + 1}–${scan.volume.end} 章（${scan.chaptersLoaded} 章）· 扫描 ${scan.ms}ms · 当前第 ${currentChapter + 1} 章</div>
        </div>
        <div class="rig-actions">
          <button type="button" class="r-chip-btn" id="rigLayoutBtn">插图排版</button>
          <button type="button" class="r-chip-btn" id="rigSaveAll">批量保存</button>
          <button type="button" class="rig-close">关闭</button>
        </div>
      </div>
      <div class="rig-grid" style="grid-template-columns:repeat(${Math.max(1, grid.columns)},minmax(0,1fr));gap:${grid.gap}px">${scan.images
        .map(
          (item, i) => `<button type="button" class="rig-cell" data-rig-index="${i}">
            <img src="${esc(item.url)}" alt="${esc(item.alt || '插图')}" loading="lazy">
            <b>CH.${String(item.chapterIndex + 1).padStart(2, '0')}</b>
            <span>${esc(item.chapterLabel)} · P${item.paragraphIndex + 1}</span>
          </button>`
        )
        .join('')}</div>
    </div>`;
    overlay.hidden = false;
    overlay.scrollTop = 0;
    overlay.querySelector('.rig-close')?.addEventListener('click', closeIllustrationGallery);
    overlay.querySelector('#rigLayoutBtn')?.addEventListener('click', () => {
      closeIllustrationGallery();
      openIllustrationLayout({ chapterIndex: currentChapter });
    });
    overlay.querySelector('#rigSaveAll')?.addEventListener('click', async () => {
      let saved = 0;
      for (const item of scan.images) {
        try {
          const res = await fetch(item.url);
          const blob = await res.blob();
          downloadBlob(
            blob,
            `illustration-${String(item.chapterIndex + 1).padStart(2, '0')}-${item.paragraphIndex + 1}.${(blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`
          );
          saved += 1;
        } catch {}
      }
      window.__wk = window.__wk || {};
      window.__wk.illustrationSaveAll = { saved, total: scan.images.length };
      toast(`已保存 ${saved}/${scan.images.length} 张插图`);
    });
    overlay.querySelectorAll('[data-rig-index]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = scan.images[Number(btn.dataset.rigIndex)];
        if (!item) return;
        closeIllustrationGallery();
        await getEngine().openChapter(item.chapterIndex, 0, {
          paragraphIndex: item.paragraphIndex,
          textOffset: 0,
          sourceFraction: 0,
        });
        const root = getEngine()._activeRoot?.() || getEngine().flow;
        const block = root?.querySelector(`[data-pidx="${item.paragraphIndex}"]`);
        const img =
          block?.querySelector('img') ||
          [...root.querySelectorAll('.r-img-block img')].find((el) => (el.currentSrc || el.src) === item.url);
        if (img) openImageViewer(img);
        window.__wk = window.__wk || {};
        window.__wk.illustrationJump = {
          chapterIndex: item.chapterIndex,
          paragraphIndex: item.paragraphIndex,
          url: item.url,
          viewer: !!img,
          at: performance.now(),
        };
      });
    });
    window.__wk = window.__wk || {};
    window.__wk.illustration = {
      count: scan.images.length,
      opened: true,
      at: Date.now(),
      volume: scan.volume,
      chapters: [...new Set(scan.images.map((i) => i.chapterIndex))],
      grid: { columns: grid.columns, gap: grid.gap, theme: grid.theme },
      cells: overlay.querySelectorAll('.rig-cell').length,
    };
    window.__wkIllustration = window.__wk.illustration;
    return true;
  }

  /* ---------------- P2-06-2：插图排版抽屉（真实 chapterId + paragraphIndex 锚点） ---------------- */

  function placementAnchorSnapshot(chapterIndex, paragraphIndex) {
    const data = getEngine()?.chapterCache?.get(chapterIndex);
    const paras = (data?.paragraphs || []).map((p) =>
      String(p?.text || '')
        .replace(/\s+/g, ' ')
        .trim()
    );
    const idx = Math.max(0, Math.min(Math.max(0, paras.length - 1), Number(paragraphIndex) || 0));
    const text = String(paras[idx] || '');
    let before = '';
    let after = '';
    for (let i = idx - 1; i >= 0 && before.length < 64; i -= 1) before = String(paras[i] || '') + before;
    for (let i = idx + 1; i < paras.length && after.length < 64; i += 1) after += String(paras[i] || '');
    // 插图段本身可能无文字（isImage），锚点签名用「前后 64 字 + 本段」的窗口，
    // 这样即使锚在图片段也能跨版本回插（前后 64 字 / 总长 ≥48 字）。
    const windowText = before.slice(-64) + text + after.slice(0, 64);
    return {
      quote: text.slice(0, 48),
      paraLength: text.length,
      totalLength: windowText.length,
      before: before.slice(-64),
      after: after.slice(0, 64),
      window: windowText,
      isImage: !!data?.paragraphs?.[idx]?.isImage,
      chapterLabel: getEngine()?.chapters?.[chapterIndex]?.label || '',
    };
  }

  /** 跨版本回插：以「前后 64 字 + 本段」窗口做 4-gram Dice 相似度匹配（总长 ≥48 字为下限）。 */
  function matchPlacementAnchor(paragraphs, placement, { minLength = 48, threshold = 0.42 } = {}) {
    const texts = (paragraphs || []).map((p) =>
      String(p?.text || '')
        .replace(/\s+/g, ' ')
        .trim()
    );
    const anchor = placement?.anchor || {};
    const want = String(
      anchor.window || `${String(anchor.before || '')}${String(anchor.quote || '')}${String(anchor.after || '')}`
    ).trim();
    if (!texts.length) return { index: -1, score: 0, exact: false, matched: false };
    const preferred = Math.max(0, Math.min(texts.length - 1, Number(placement?.paragraphIndex) || 0));
    const quote = String(anchor.quote || '').trim();
    if ((Number(anchor.totalLength) || want.length) >= minLength) {
      const cand = texts[preferred] || '';
      if (quote && cand.startsWith(quote.slice(0, 12)))
        return { index: preferred, score: quote.length, exact: true, matched: true };
      // 锚点段落本身是插图（无文字）时，只要窗口相似即可
      if (!quote && (Number(anchor.totalLength) || 0) >= minLength) {
        return { index: preferred, score: 1, exact: true, matched: true };
      }
    }
    const grams = (str) => {
      const set = new Set();
      const clean = String(str || '').replace(/\s+/g, '');
      for (let i = 0; i + 3 < clean.length; i += 1) set.add(clean.slice(i, i + 4));
      return set;
    };
    const wantGrams = grams(want);
    if (!wantGrams.size) return { index: -1, score: 0, exact: false, matched: false };
    let best = { index: -1, score: 0, exact: false, matched: false };
    for (let i = 0; i < texts.length; i += 1) {
      const before = i > 0 ? texts[i - 1].slice(-64) : '';
      const after = i + 1 < texts.length ? texts[i + 1].slice(0, 64) : '';
      const windowText = `${before}${texts[i]}${after}`;
      if (windowText.replace(/\s+/g, '').length < Math.min(minLength, 24)) continue;
      const cand = grams(windowText);
      if (!cand.size) continue;
      let shared = 0;
      cand.forEach((g) => {
        if (wantGrams.has(g)) shared += 1;
      });
      const dice = (2 * shared) / (cand.size + wantGrams.size);
      if (dice > best.score) best = { index: i, score: +dice.toFixed(3), exact: false, matched: dice >= threshold };
    }
    return best;
  }

  function reloadPlacementAnchor(placement) {
    if (!placement || !getEngine()) return placement;
    const data = getEngine().chapterCache.get(placement.chapterIndex);
    const matched = matchPlacementAnchor(data?.paragraphs || [], placement);
    if (matched.index < 0) return { ...placement, matched: false };
    const snap = placementAnchorSnapshot(placement.chapterIndex, matched.index);
    return {
      ...placement,
      paragraphIndex: matched.index,
      anchor: { ...snap },
      matched: true,
      matchScore: matched.score,
    };
  }

  /** 把已保存的手动插图真正插进正文（幂等：按 data-illust-id 判重）。 */
  function applyIllustrationPlacements() {
    if (!getEngine()) return { applied: 0, skipped: 0 };
    const root = getEngine()?._activeRoot?.() || getEngine()?.flow;
    if (!root) return { applied: 0, skipped: 0 };
    const chapterIndex = getEngine().chapterIndex;
    const list = bookPlacements().filter((p) => Number(p.chapterIndex) === chapterIndex && !p.hidden);
    let applied = 0;
    let skipped = 0;
    for (const p of list) {
      if (root.querySelector(`[data-illust-id="${p.id}"]`)) {
        skipped += 1;
        continue;
      }
      let block = root.querySelector(`[data-pidx="${Number(p.paragraphIndex)}"]`);
      if (!block) {
        const data = getEngine().chapterCache.get(chapterIndex);
        const matched = matchPlacementAnchor(data?.paragraphs || [], p);
        if (matched.index < 0) continue;
        block = root.querySelector(`[data-pidx="${matched.index}"]`);
      }
      if (!block) continue;
      const fig = document.createElement('figure');
      fig.className = 'r-img-block r-illust-placement';
      fig.dataset.illustId = p.id;
      const widthPct = Math.round((Number(p.width) || 0.75) * 100);
      fig.style.width = `${Math.max(30, Math.min(100, widthPct))}%`;
      fig.style.marginLeft = p.align === 'left' ? '0' : p.align === 'right' ? 'auto' : 'auto';
      fig.style.marginRight = p.align === 'right' ? '0' : p.align === 'left' ? 'auto' : 'auto';
      fig.style.textAlign = p.align === 'left' ? 'left' : p.align === 'right' ? 'right' : 'center';
      const img = document.createElement('img');
      img.src = p.url;
      img.alt = p.alt || '插图';
      img.loading = 'lazy';
      fig.appendChild(img);
      if (p.where === 'after') block.after(fig);
      else block.before(fig);
      applied += 1;
    }
    window.__wk = window.__wk || {};
    window.__wk.illustPlacementApply = { chapterIndex, applied, skipped, total: list.length, at: performance.now() };
    return { applied, skipped };
  }

  function illustrationLayoutPanel() {
    illustrationGalleryStyles();
    let overlay = document.getElementById('rIllustLayout');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'rIllustLayout';
      overlay.hidden = true;
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', '插图排版');
      document.body.appendChild(overlay);
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.hidden = true;
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !overlay.hidden) overlay.hidden = true;
      });
    }
    return overlay;
  }

  async function openIllustrationLayout({ chapterIndex = null, paragraphIndex = null } = {}) {
    if (!getEngine()) return false;
    const chIdx = Number.isFinite(Number(chapterIndex)) ? Number(chapterIndex) : getEngine().chapterIndex;
    const metrics = getLastReaderMetrics() || getEngine().getMetrics();
    const anchorParagraph = Number.isFinite(Number(paragraphIndex))
      ? Number(paragraphIndex)
      : Number(metrics?.anchor?.paragraphIndex || 0);
    const scan = await scanVolumeIllustrations();
    const overlay = illustrationLayoutPanel();
    const list = bookPlacements().filter((p) => Number(p.chapterIndex) === chIdx);
    const state = { picked: scan.images[0]?.url || '', paragraphIndex: anchorParagraph, chapterIndex: chIdx };

    const render = () => {
      const placements = bookPlacements().filter((p) => Number(p.chapterIndex) === state.chapterIndex);
      overlay.innerHTML = `
      <div class="ril-panel">
        <div class="ril-head">
          <div>
            <p class="code">ILLUSTRATION / LAYOUT</p>
            <h2>插图排版</h2>
          </div>
          <button type="button" class="r-chip-btn" data-ril-close>关闭</button>
        </div>
        <div class="ril-anchor">
          第 ${state.chapterIndex + 1} 章 · 锚点段落 P${state.paragraphIndex + 1}
          <button type="button" class="r-chip-btn" data-ril-para="-1">上移</button>
          <button type="button" class="r-chip-btn" data-ril-para="1">下移</button>
        </div>
        <p class="code" style="margin:6px 0 4px;">选择本卷插图（共 ${scan.images.length} 张）</p>
        <div class="ril-pick">
          ${scan.images
            .map(
              (item, i) =>
                `<button type="button" class="${state.picked === item.url ? 'is-on' : ''}" data-ril-pick="${i}" title="${esc(
                  item.chapterLabel
                )} · P${item.paragraphIndex + 1}"><img src="${esc(item.url)}" alt=""></button>`
            )
            .join('')}
        </div>
        <div class="ril-foot">
          <button type="button" class="r-reset-btn" data-ril-add ${state.picked ? '' : 'disabled'}>在此段插入插图</button>
          <button type="button" class="r-chip-btn" data-ril-rematch>按上下文回插</button>
        </div>
        <p class="code" style="margin:12px 0 4px;">已嵌入 ${placements.length} 条</p>
        ${
          placements.length
            ? placements
                .map(
                  (p) => `<div class="ril-row" data-ril-id="${p.id}">
              <img src="${esc(p.url)}" alt="">
              <div class="ril-meta">
                <div>P${Number(p.paragraphIndex) + 1} · ${p.hidden ? '已隐藏' : '已嵌入'} · ${esc(
                  p.anchor?.quote?.slice(0, 18) || '—'
                )}</div>
                <div class="ril-tools">
                  ${[0.5, 0.75, 1]
                    .map(
                      (w) =>
                        `<button class="${Math.abs((p.width || 0.75) - w) < 0.01 ? 'is-on' : ''}" data-ril-w="${w}">${Math.round(w * 100)}%</button>`
                    )
                    .join('')}
                  ${['left', 'center', 'right']
                    .map(
                      (a) =>
                        `<button class="${(p.align || 'center') === a ? 'is-on' : ''}" data-ril-a="${a}">${a === 'left' ? '左' : a === 'right' ? '右' : '中'}</button>`
                    )
                    .join('')}
                  <button data-ril-where="${p.where === 'after' ? 'before' : 'after'}">${p.where === 'after' ? '段后' : '段前'}</button>
                  <button data-ril-toggle="${p.id}">${p.hidden ? '显示' : '隐藏'}</button>
                  <button data-ril-up="${p.id}">↑</button>
                  <button data-ril-down="${p.id}">↓</button>
                  <button data-ril-del="${p.id}">删除</button>
                </div>
              </div>
            </div>`
                )
                .join('')
            : '<p class="set-hint">还没有手动插图。选中一张图后点「在此段插入插图」。</p>'
        }
      </div>`;
      window.__wk = window.__wk || {};
      window.__wk.illustLayout = {
        open: true,
        chapterIndex: state.chapterIndex,
        paragraphIndex: state.paragraphIndex,
        picked: state.picked,
        placements: placements.length,
        volumeImages: scan.images.length,
        at: performance.now(),
      };
      bind();
    };

    const commit = (next, { rerender = true } = {}) => {
      saveBookPlacements(next);
      applyIllustrationPlacements();
      getEngine().relayout?.();
      if (rerender) render();
    };

    const bind = () => {
      overlay.querySelector('[data-ril-close]')?.addEventListener('click', () => {
        overlay.hidden = true;
      });
      overlay.querySelectorAll('[data-ril-para]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.paragraphIndex = Math.max(0, state.paragraphIndex + Number(btn.dataset.rilPara));
          render();
        });
      });
      overlay.querySelectorAll('[data-ril-pick]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.picked = scan.images[Number(btn.dataset.rilPick)]?.url || '';
          render();
        });
      });
      overlay.querySelector('[data-ril-add]')?.addEventListener('click', () => {
        if (!state.picked) return;
        const snap = placementAnchorSnapshot(state.chapterIndex, state.paragraphIndex);
        const item = scan.images.find((it) => it.url === state.picked) || {};
        const placement = {
          id: `il_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          chapterIndex: state.chapterIndex,
          chapterId: state.chapterIndex + 1,
          paragraphIndex: state.paragraphIndex,
          url: state.picked,
          alt: item.alt || '插图',
          where: 'before',
          width: 0.75,
          align: 'center',
          hidden: false,
          source: 'manual',
          createdAt: Date.now(),
          anchor: snap,
        };
        commit([...bookPlacements(), placement]);
        haptics.play('success');
        toast(`已插入到 P${state.paragraphIndex + 1}`);
      });
      overlay.querySelector('[data-ril-rematch]')?.addEventListener('click', () => {
        const next = bookPlacements().map((p) => reloadPlacementAnchor(p));
        commit(next);
        const ok = next.filter((p) => p.matched !== false).length;
        toast(`回插完成：${ok}/${next.length} 条按上下文重新定位`);
        window.__wk = window.__wk || {};
        window.__wk.illustRematch = { total: next.length, matched: ok, at: performance.now() };
      });
      overlay.querySelectorAll('[data-ril-w]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.closest('[data-ril-id]')?.dataset.rilId;
          commit(bookPlacements().map((p) => (p.id === id ? { ...p, width: Number(btn.dataset.rilW) } : p)));
        });
      });
      overlay.querySelectorAll('[data-ril-a]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.closest('[data-ril-id]')?.dataset.rilId;
          commit(bookPlacements().map((p) => (p.id === id ? { ...p, align: btn.dataset.rilA } : p)));
        });
      });
      overlay.querySelectorAll('[data-ril-where]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.closest('[data-ril-id]')?.dataset.rilId;
          commit(bookPlacements().map((p) => (p.id === id ? { ...p, where: btn.dataset.rilWhere } : p)));
        });
      });
      overlay.querySelectorAll('[data-ril-toggle]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.rilToggle;
          commit(bookPlacements().map((p) => (p.id === id ? { ...p, hidden: !p.hidden } : p)));
        });
      });
      overlay.querySelectorAll('[data-ril-up]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.rilUp;
          commit(
            bookPlacements().map((p) =>
              p.id === id ? { ...p, paragraphIndex: Math.max(0, Number(p.paragraphIndex) - 1) } : p
            )
          );
        });
      });
      overlay.querySelectorAll('[data-ril-down]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.rilDown;
          commit(
            bookPlacements().map((p) => (p.id === id ? { ...p, paragraphIndex: Number(p.paragraphIndex) + 1 } : p))
          );
        });
      });
      overlay.querySelectorAll('[data-ril-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.rilDel;
          document.querySelectorAll(`[data-illust-id="${id}"]`).forEach((el) => el.remove());
          commit(bookPlacements().filter((p) => p.id !== id));
        });
      });
    };

    render();
    overlay.hidden = false;
    return true;
  }

  return {
    openVolumeIllustrations,
    openIllustrationLayout,
    applyIllustrationPlacements,
    scanVolumeIllustrations,
    bookPlacements,
    saveBookPlacements,
    matchPlacementAnchor,
  };
}
