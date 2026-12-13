// Reader typography post-render pipeline (duplicate heading marking, unbounded kinsoku, block spacing).
import { applyKinsoku } from '../reader-layout.js';

export function createPostRenderModule(ctx) {
  const {
    getEngine,
    getSettings,
    applyFlowLanguageFilter,
    applyIllustrationPlacements,
    repositionMarksOverlay,
    syncReaderHandoffChip,
  } = ctx;
  /* ---------------- P2-07：排版收口 ---------------- */

  const postRender = { raf: 0, at: 0, runs: 0, lastKey: '' };

  function normalizeHeading(text) {
    return String(text || '')
      .replace(/\s+/g, '')
      .replace(/[·•:：\-—_、,，.。!！?？]/g, '')
      .toLowerCase();
  }

  function isDuplicateHeading(text, label) {
    const a = normalizeHeading(text);
    const b = normalizeHeading(label);
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length <= b.length + 8 && (a.includes(b) || b.includes(a))) return true;
    const head = b.slice(0, Math.max(4, Math.min(12, b.length)));
    return a.startsWith(head);
  }

  /** FIX-P2-07：重复标题改为「前两段联合判定」——首段标题 + 紧随其后的章号/副标题都算。 */
  function markDuplicateHeadings(root) {
    if (!root || !getEngine()) return 0;
    const label = getEngine().chapters?.[getEngine().chapterIndex]?.label || '';
    if (!label) return 0;
    const blocks = [...root.querySelectorAll('[data-pidx]')].slice(0, 2);
    let marked = 0;
    blocks.forEach((block, i) => {
      if (!/^H[1-6]$/i.test(block.tagName)) {
        // 第二个块允许是「章号 + 标题」的粗体行（原版 detectDuplicateHeading(index 0/1)）
        if (i === 0) return;
        if (!block.classList.contains('r-dup-heading-cand')) return;
      }
      if (isDuplicateHeading(block.textContent, label)) {
        block.setAttribute('data-r-dup-heading', '1');
        marked += 1;
      }
    });
    window.__wk = window.__wk || {};
    window.__wk.dupHeading = { label, blocks: blocks.length, marked };
    return marked;
  }

  /** FIX-P2-07：Kinsoku 去掉 rounds=4 截断——循环到不再产生新包裹（零 UTF-16 字符变更）。 */
  function applyKinsokuUnbounded(root) {
    if (!root) return { rounds: 0, wrapped: 0 };
    let rounds = 0;
    let wrapped = 0;
    const writingMode = getSettings().writingMode === 'vertical' ? 'vertical' : 'horizontal';
    for (let i = 0; i < 96; i += 1) {
      const n = applyKinsoku(root, { writingMode });
      rounds += 1;
      wrapped += n;
      if (!n) break;
    }
    window.__wk = window.__wk || {};
    window.__wk.kinsoku = { rounds, wrapped, chars: root.textContent.length, at: performance.now() };
    return { rounds, wrapped };
  }

  /** FIX-P2-07：原书段距未被用户「恢复」覆盖的块打「原」徽标。 */
  function markOriginalBlockSpacing(root) {
    if (!root || !getEngine()) return 0;
    const data = getEngine().chapterCache.get(getEngine().chapterIndex);
    const meta = data?.blockMeta || [];
    let marked = 0;
    root.querySelectorAll('[data-pidx]').forEach((block) => {
      const idx = Number(block.dataset.pidx);
      const m = meta[idx];
      if (!m) return;
      const hasAuthorSpacing =
        (m.marginTop || 0) > 0.5 ||
        (m.marginBottom || 0) > 0.5 ||
        (m.paddingTop || 0) > 0.5 ||
        (m.paddingBottom || 0) > 0.5;
      if (getSettings().respectBookSpacing === true && hasAuthorSpacing) {
        block.setAttribute('data-r-keep-spacing', '1');
        marked += 1;
      } else {
        block.removeAttribute('data-r-keep-spacing');
      }
    });
    window.__wk = window.__wk || {};
    window.__wk.originalSpacing = { marked, respectBookSpacing: getSettings().respectBookSpacing === true };
    return marked;
  }

  function runReaderPostRender() {
    postRender.raf = 0;
    postRender.runs += 1;
    postRender.at = performance.now();
    const root = getEngine()?._activeRoot?.() || getEngine()?.flow;
    if (!root) return;
    try {
      markDuplicateHeadings(root);
    } catch {}
    try {
      applyKinsokuUnbounded(root);
    } catch {}
    try {
      markOriginalBlockSpacing(root);
    } catch {}
    try {
      applyIllustrationPlacements();
    } catch {}
    try {
      repositionMarksOverlay();
    } catch {}
    syncReaderHandoffChip();
    window.__wk = window.__wk || {};
    window.__wk.postRender = { runs: postRender.runs, at: postRender.at, chapterIndex: getEngine().chapterIndex };
  }

  function scheduleReaderPostRender(frameDelay = 2) {
    if (postRender.raf) return;
    const run = () => {
      postRender.raf = 0;
      let left = Math.max(0, frameDelay - 1);
      const tick = () => {
        if (left > 0) {
          left -= 1;
          requestAnimationFrame(tick);
        } else {
          runReaderPostRender();
        }
      };
      requestAnimationFrame(tick);
    };
    postRender.raf = requestAnimationFrame(run);
  }
  return {
    runReaderPostRender,
    scheduleReaderPostRender,
    markDuplicateHeadings,
    applyKinsokuUnbounded,
    markOriginalBlockSpacing,
  };
}
