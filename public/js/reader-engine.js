/**
 * 阅读器排版与进度锚点引擎（reader-engine.js）
 * 支持：
 * 1. EPUB 解析（ArrayBuffer 喂给 ePub(buf)）+ 章节内嵌图片 Blob 化
 * 2. 横排分页 / 横排滚动 / 竖排分页 (writing-mode: vertical-rl) / 竖排滚动
 * 3. ReaderSourceProgress 字符权重四元组锚点，确保 分页<->滚动 / 横<->竖 切换位置零漂移
 * 4. 正文 font-family 走 fonts.js 解析（内置宋/黑/系统 + 已下载/导入字体）
 * 5. 横排分页且视口 >=880px 时，localStorage['wk.spread']==='1' 可开双页对开：
 *    pageIndex 以 2 页为一屏（0/2/4…），pageAdvance = 单页列宽 + gutter，
 *    spread.js 负责居中 gutter 分隔线的纯样式注入；竖排与滚动模式强制单栏。
 */
import { fetchCachedAssetUrl } from './chapter-cache.js';
import { readerFontStack } from './fonts.js';
import { applySpreadStyle, SPREAD_GUTTER } from './spread.js';
import {
  buildRichChapter,
  collectStyleRules,
  filterInlineStyles,
  reapplyAuthorInlineStyles,
  applyStyleRules,
} from './reader-epub.js';
import {
  autoSpreadGeometry,
  applyKinsokuDeep,
  applyVerticalQuoteMap,
  enforceLineBoxIntegrity,
  measureLineBoxes,
  pageForPoint,
} from './reader-layout.js';

const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, blockquote, li, figure, pre, hr';

/** 双页对开：旧版最小视口（D-2 验收基线）与新版原版公式（opt-in） */
const SPREAD_MIN_VIEWPORT = 880;
const SPREAD_STORAGE_KEY = 'wk.spread';
const SPREAD_AUTO_KEY = 'wk.spreadAuto';

let activeSpreadEngine = null;

function readSpreadPreference() {
  try {
    const raw = window.localStorage.getItem(SPREAD_STORAGE_KEY);
    if (raw === null) return true; // 宽屏默认双页（<880px 自动单栏），用户显式关闭写入 '0'
    return raw === '1';
  } catch {
    return true;
  }
}

function writeSpreadPreference(enabled) {
  try {
    window.localStorage.setItem(SPREAD_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* 隐私模式不可写时保持当前行为 */
  }
}

/** 新增：原版自动双页（≥720 公式 + gutter，横排；竖排见 isSpreadActive 注释） */
function readSpreadAutoPreference() {
  try {
    return window.localStorage.getItem(SPREAD_AUTO_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSpreadAutoPreference(enabled) {
  try {
    window.localStorage.setItem(SPREAD_AUTO_KEY, enabled ? '1' : '0');
  } catch {
    /* noop */
  }
}

/** window.wkSpread：设置面板/控制台/自测共用入口 */
function installSpreadApi() {
  if (typeof window === 'undefined' || window.wkSpread) return window.wkSpread;
  window.wkSpread = {
    setEnabled(value) {
      const enabled = !!value;
      writeSpreadPreference(enabled);
      activeSpreadEngine?.setSpreadEnabled(enabled);
      return enabled;
    },
    getEnabled() {
      return readSpreadPreference();
    },
    setAuto(value) {
      const enabled = !!value;
      writeSpreadAutoPreference(enabled);
      activeSpreadEngine?.setSpreadEnabled(readSpreadPreference());
      return enabled;
    },
    getAuto() {
      return readSpreadAutoPreference();
    },
    geometry() {
      return activeSpreadEngine?.getSpreadInfo?.() || null;
    },
    isActive() {
      return activeSpreadEngine ? activeSpreadEngine.isSpreadActive() : false;
    },
  };
  return window.wkSpread;
}

installSpreadApi();

/**
 * 阅读器底部抽屉的点击修复（P2-A task-56）。
 *
 * sheets.js 的 pull-dismiss 在抽屉 pointerdown 时会把指针捕获到抽屉壳（.sheet）上；
 * 桌面鼠标的 pointerup/mouseup/click 会被重定向到壳，抽屉内的真实按钮
 * （目录项、分卷头、AA 卡、关闭键…）就点不动。这里只在「从可交互控件起手」时，
 * 等 pull-dismiss 的 pointerdown 处理器执行完立即释放捕获，让原生 click 落回控件；
 * 从标题/手柄/空白处起手仍保留捕获，下拉关闭手势不受影响。
 */
function installSheetPointerGuard() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (window.__wkSheetPointerGuard) return;
  window.__wkSheetPointerGuard = true;
  document.addEventListener(
    'pointerdown',
    (event) => {
      const sheet = event.target?.closest?.('.sheet');
      if (!sheet) return;
      const control = event.target.closest?.(
        'button, a[href], [role="button"], label, summary, input, select, textarea'
      );
      if (!control) return;
      const pointerId = event.pointerId;
      const release = () => {
        try {
          if (sheet.hasPointerCapture?.(pointerId)) sheet.releasePointerCapture(pointerId);
        } catch {
          /* 捕获已自动释放 */
        }
      };
      // 必须等指针捕获真正生效（下一个任务），微任务阶段 release 仍会被浏览器沿用整段指针序列。
      setTimeout(release, 0);
    },
    true
  );
}

/**
 * 页面级 blob URL 台账（P2-A task-56）。
 *
 * 阅读页上的 blob URL 不止引擎自己创建的插图：epub.js 在 ePub(buffer) 初始化时会把
 * 封面/插图/样式表转成 blob URL（其中替换后的一份 CSS 由 resources.replaceCss()
 * 创建后立即丢弃引用，连 book.destroy() 都拿不到）。为了满足「页面卸载后
 * created === revoked」，这里在阅读器启动时登记本页所有 createObjectURL，
 * 任何一方 revoke 时出账；pagehide(persisted=false) 时把仍存活的 URL 兜底 revoke。
 * 只在卸载阶段兜底，不碰阅读过程中任何图片，也不重复 revoke 已释放的 URL（避免计数翻倍）。
 */
const trackedBlobUrls = new Set();
let blobTrackerInstalled = false;

function installBlobUrlTracker() {
  if (blobTrackerInstalled || typeof URL === 'undefined') return trackedBlobUrls;
  blobTrackerInstalled = true;
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  URL.createObjectURL = function trackedCreateObjectURL(obj) {
    const url = create.call(this, obj);
    try {
      trackedBlobUrls.add(url);
    } catch {
      /* 忽略 */
    }
    return url;
  };
  URL.revokeObjectURL = function trackedRevokeObjectURL(url) {
    try {
      trackedBlobUrls.delete(url);
    } catch {
      /* 忽略 */
    }
    return revoke.call(this, url);
  };
  window.__wkBlobTracked = () => [...trackedBlobUrls];
  return trackedBlobUrls;
}

function releaseTrackedBlobUrls() {
  for (const url of [...trackedBlobUrls]) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* 已释放 */
    }
    trackedBlobUrls.delete(url);
  }
}

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

/** REA-DELTA 片段 4：字符权重进度换算 */
export class ReaderSourceProgress {
  constructor(paragraphs) {
    this.ends = [0];
    for (const p of paragraphs) {
      const w = p.isImage ? 1 : Math.max(1, (p.text || '').length);
      this.ends.push(this.ends[this.ends.length - 1] + w);
    }
  }
  fraction(paragraphIndex, withinFraction = 0) {
    if (this.ends.length <= 1) return 0;
    const row = Math.max(0, Math.min(this.ends.length - 2, paragraphIndex));
    const f = Math.max(0, Math.min(1, withinFraction));
    return (this.ends[row] + (this.ends[row + 1] - this.ends[row]) * f) / this.ends[this.ends.length - 1];
  }
  anchor(fraction) {
    const rows = this.ends.length - 1;
    if (rows <= 0) return { paragraphIndex: 0, paragraphFraction: 0 };
    const v = Math.max(0, Math.min(1, fraction));
    if (v === 0) return { paragraphIndex: 0, paragraphFraction: 0 };
    if (v === 1) return { paragraphIndex: rows - 1, paragraphFraction: 1 };
    const total = this.ends[rows];
    let lo = 0;
    let hi = rows;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (v < this.ends[mid] / total) hi = mid;
      else lo = mid;
    }
    const start = this.ends[lo] / total;
    const end = this.ends[lo + 1] / total;
    return {
      paragraphIndex: lo,
      paragraphFraction: Math.max(0, Math.min(1, (v - start) / Math.max(1e-9, end - start))),
    };
  }
}

export class ReaderEngine {
  constructor({ host, settings, onUpdate, onNote = null }) {
    this.host = host;
    this.settings = settings;
    this.onUpdate = onUpdate;
    this.onNote = onNote;
    this.book = null;
    this.localSource = null; // P6-L：本机书/合订本的纯文本章节源（无 epub.js 归档）
    // FIX-P2-01：本机书/合订本每卷原始 EPUB 的真实 zip 句柄（懒加载，bookId → epub 适配器）
    this.localEpubCache = new Map();
    this._localEpubGen = 0; // destroyUrls 代际：防止卸载/换书后才解析完成的句柄复活
    this._localDbPromise = null;
    this._imageKeyUrls = new Map(); // 图片 cacheKey → blob URL
    this._chapterImageKeys = new Map(); // chapterIndex → Set(cacheKey)
    this._unloadWatch = null;
    this._chapterCacheLimit = 6; // 本机富文本章节缓存上限：超出后释放远章的图片 URL
    this.chapters = []; // [{ index, href, label, isCoverLike }]
    this.chapterCache = new Map(); // index -> { html, paragraphs, progress }
    this.imageUrlCache = new Map(); // zipPath -> blobUrl
    this.blobUrls = new Set();
    this._chapterDataPromises = new Map(); // chapterIndex -> in-flight _buildChapterData（并发预取去重）
    this.chapterIndex = 0;
    this.pageIndex = 0;
    this.totalPages = 1;
    this.pageAdvance = 390;
    this.colsPerPage = 1;
    this.spreadPageCount = 1; // 1=单栏，2=双页对开
    this.gutter = SPREAD_GUTTER;
    this._resizeRaf = 0;
    this._spreadActive = false;
    this.scrollProgress = 0; // 0..1 滚动进度
    this.highlights = []; // 当前书全部高亮批注
    this.scroller = null;
    this.flow = null;
    // 连续滚动流：同一 scroller 内顺序放相邻章节 section，双向懒加载。
    this.streamSegs = [];
    this._streamBusy = false;
    // 连续流重建代际：旧章节的异步 append/prepend 完成时必须丢弃，避免把邻章段落插进新流。
    this._streamGen = 0;
    this._streamBusyGen = null;
    this._streamObserver = null;
    this._scrubGhost = null;
    this._scrubSavedTransform = null;
    this._neighborPreview = new Map();
    this._previewSeq = 0;
    this.layoutDebug = null;
    this._setupDom();
    activeSpreadEngine = this;
    installSpreadApi();
    installBlobUrlTracker();
    this._installResizeWatch();
    this._installUnloadWatch();
    installSheetPointerGuard();
  }

  /** 页面卸载（非 bfcache）时释放全部 blob URL，防止整本书的插图 URL 泄漏。 */
  _installUnloadWatch() {
    if (typeof window === 'undefined' || this._unloadWatch) return;
    this._unloadWatch = (event) => {
      if (event?.persisted) return; // bfcache 恢复后还要继续用这些 URL
      this.destroyUrls();
      // 引擎与 epub.js 之外的页面级 blob（例如 epub.js replaceCss 丢弃引用的样式表）
      // 在这里兜底释放，保证整页 created === revoked。
      releaseTrackedBlobUrls();
    };
    window.addEventListener('pagehide', this._unloadWatch);
  }

  /**
   * 双页对开是否生效。
   * - 旧版（默认）：偏好开 && 视口 ≥880 && 仅横排 → 保持 D-2 验收基线；
   * - 原版自动（AA 可选）：`area.width + margin*2 >= 720 && height>=220 && singleWidth>=300`，
   *   gutter=max(40, margin*2)；竖排因连续竖排流的分页碎片化尚未落地，仍保持单页
   *   （Kinsoku/标点旋转已生效），见报告“未完成”。
   */
  isSpreadActive() {
    if (this.settings?.flow !== 'paginated') return false;
    if (!readSpreadPreference()) return false;
    const width = typeof window !== 'undefined' ? Number(window.innerWidth || 0) : 0;
    if (readSpreadAutoPreference()) {
      if (this.settings?.writingMode === 'vertical') return false;
      const rect = this.host?.getBoundingClientRect?.() || { width, height: 0 };
      const geo = autoSpreadGeometry({
        width: rect.width || width,
        height: rect.height || Number(window.innerHeight || 0),
        padL: Number(this.settings.marginL ?? this.settings.margin ?? 26),
        padR: Number(this.settings.marginR ?? this.settings.margin ?? 26),
        margin: Number(this.settings.margin ?? 26),
      });
      return geo.active;
    }
    if (this.settings?.writingMode === 'vertical') return false;
    return width >= SPREAD_MIN_VIEWPORT;
  }

  /** 当前双页几何（验收/AA 提示用） */
  getSpreadInfo() {
    const rect = this.host?.getBoundingClientRect?.() || {};
    const auto = readSpreadAutoPreference();
    const geo = auto
      ? autoSpreadGeometry({
          width: rect.width || Number(window.innerWidth || 0),
          height: rect.height || Number(window.innerHeight || 0),
          padL: Number(this.settings.marginL ?? 26),
          padR: Number(this.settings.marginR ?? 26),
          margin: Number(this.settings.margin ?? 26),
        })
      : {
          active: this.isSpreadActive(),
          gutter: SPREAD_GUTTER,
          colW: null,
          pageAdvance: this.pageAdvance,
          spineW: 24,
          reasons: null,
        };
    return { mode: auto ? 'auto720' : 'legacy880', active: this.isSpreadActive(), ...geo };
  }

  /** window.wkSpread.setEnabled 的落地：切偏好后保留阅读位置立即重排 */
  setSpreadEnabled(value) {
    const enabled = !!value;
    writeSpreadPreference(enabled);
    if (!this.host || !this.flow) return enabled;
    const anchor = this.chapters.length ? this.captureAnchor() : null;
    this.relayout();
    if (anchor) this.restoreAnchor(anchor);
    this.onUpdate?.(this.getMetrics());
    return enabled;
  }

  /** 双页判定模式切换：legacy880 ↔ auto720（均保留阅读位置） */
  setSpreadAuto(value) {
    const enabled = !!value;
    writeSpreadAutoPreference(enabled);
    if (!this.host || !this.flow) return enabled;
    const anchor = this.chapters.length ? this.captureAnchor() : null;
    this.relayout();
    if (anchor) this.restoreAnchor(anchor);
    this.onUpdate?.(this.getMetrics());
    return enabled;
  }

  /** 视口跨过 880px 阈值时由引擎兜底重排（普通 resize 仍交给 reader.js 既有逻辑） */
  _installResizeWatch() {
    if (typeof window === 'undefined') return;
    this._onWindowResize = () => {
      if (!this.host?.isConnected) {
        window.removeEventListener('resize', this._onWindowResize);
        return;
      }
      if (!readSpreadPreference()) return;
      const wasActive = this.isSpreadActive();
      if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = requestAnimationFrame(() => {
        this._resizeRaf = 0;
        const nowActive = this.isSpreadActive();
        // 同一对开状态下宽度变化已由 reader.js 的 resize 处理器重排，这里只处理阈值切换
        if (nowActive === wasActive && nowActive === this._spreadActive) return;
        const anchor = this.chapters.length ? this.captureAnchor() : null;
        this.relayout();
        if (anchor) this.restoreAnchor(anchor);
        this.onUpdate?.(this.getMetrics());
      });
    };
    window.addEventListener('resize', this._onWindowResize, { passive: true });
  }

  _setupDom() {
    this.host.innerHTML = '';
    this.scroller = document.createElement('div');
    this.scroller.className = 'r-scroller';
    this.scroller.addEventListener(
      'scroll',
      () => {
        if (this.settings?.flow === 'paginated' && this.settings?.writingMode !== 'vertical') {
          if (this.scroller.scrollLeft !== 0) this.scroller.scrollLeft = 0;
          if (this.scroller.scrollTop !== 0) this.scroller.scrollTop = 0;
        }
      },
      { passive: true }
    );
    this.flow = document.createElement('div');
    this.flow.className = 'r-flow';
    this.scroller.appendChild(this.flow);
    this.host.appendChild(this.scroller);

    this._scrollRaf = 0;
    this.scroller.addEventListener(
      'scroll',
      () => {
        if (this.settings.flow !== 'scrolled') return;
        this._updateScrollMetrics();
        if (this._scrollRaf) return;
        this._scrollRaf = requestAnimationFrame(() => {
          this._scrollRaf = 0;
          if (this.settings.flow !== 'scrolled') return;
          this._syncStreamChapter();
          this.onUpdate?.(this.getMetrics());
        });
      },
      { passive: true }
    );

    // 脚注引用：交给上层弹玻璃底部抽屉（ReaderTapPreviewPolicy）
    this.flow.addEventListener('click', (e) => {
      const ref = e.target.closest?.('a[data-r-note]');
      if (!ref) return;
      e.preventDefault();
      const id = ref.getAttribute('data-r-note');
      const note = this.findNote(id);
      if (note && typeof this.onNote === 'function') this.onNote(note);
    });
  }

  /** 查找当前章节脚注（id 优先，其次 href） */
  findNote(id) {
    const data = this.chapterCache.get(this.chapterIndex);
    if (!data?.notes?.length) return null;
    return data.notes.find((n) => n.id === id || n.href === `#${id}`) || null;
  }

  async loadBook(arrayBuffer) {
    this.destroyUrls();
    this.chapterCache.clear();
    this.localSource = null;
    this.book = window.ePub(arrayBuffer);
    await this.book.ready;

    const nav = await this.book.loaded.navigation.catch(() => ({ toc: [] }));
    const tocFlat = [];
    const walk = (items) => {
      for (const it of items || []) {
        if (it?.href) tocFlat.push({ href: it.href.split('#')[0], label: (it.label || '').trim() });
        if (it.subitems) walk(it.subitems);
      }
    };
    walk(nav.toc);

    const spineItems = this.book.spine?.spineItems || [];
    this.chapters = spineItems.map((item, idx) => {
      const clean = (item.href || '').split('#')[0];
      const hit = tocFlat.find((t) => clean.endsWith(t.href) || t.href.endsWith(clean));
      return {
        index: idx,
        id: item.idref || String(idx),
        href: item.href,
        canonical: item.canonical || item.href,
        label: hit?.label || `第 ${idx + 1} 节`,
        spineItem: item,
      };
    });

    // 章节权重与百分比由 ReaderSourceProgress 按字符数计算，不依赖 epub.js 的
    // book.locations.generate()（全量扫描 spine 会拖慢开书，且本引擎从未读取 locations）。
    return {
      metadata: await this.book.loaded.metadata.catch(() => ({})),
      toc: nav.toc || [],
      chapters: this.chapters,
    };
  }

  /**
   * P6-L：打开本机书（local-db 注入）。
   * payload = { book:{id,title,author,...}, chapters:[{title,text,volumeTitle,volumeIndex,bookId}], toc, kind }
   * 章节正文是 IndexedDB 里的纯文本（local-db 导入时已从 EPUB/TXT 抽取），
   * 这里按空行切段注入成 <p data-pidx>，不依赖 epub.js 归档。
   */
  /**
   * 服务端按章预解析快速通道：不下载整本 EPUB，仅按章拉取轻量 JSON + 视口懒加载图片。
   */
  async openStructured(bookId, structure, fetchChapterFn) {
    this.destroyUrls();
    this.chapterCache.clear();
    this._chapterDataPromises?.clear?.();
    this._neighborPreview?.clear?.();
    this._scrubGhost = null;
    this._scrubSavedTransform = null;
    this.book = null;
    this.localSource = null;
    this.structuredSource = {
      bookId: String(bookId),
      v: Number(structure?.v) || 1,
      fetchChapter: fetchChapterFn,
    };
    const rawChapters = Array.isArray(structure?.chapters) ? structure.chapters : [];
    this.chapters = rawChapters.map((c, idx) => ({
      index: idx,
      id: `struct-${idx}`,
      href: c.href || `ch-${idx}`,
      canonical: c.href || `ch-${idx}`,
      label: String(c.label || '').trim() || `第 ${idx + 1} 章`,
      words: Number(c.words) || 0,
      isStructured: true,
    }));
    const toc = this.chapters.map((c) => ({
      href: c.href,
      label: c.label,
      subitems: [],
    }));
    return {
      chapters: this.chapters,
      toc,
      chapterCount: this.chapters.length,
      structured: true,
    };
  }

  _structuredBlocksToHtml(blocks = []) {
    const escAttr = (v) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const escText = (v) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const out = [];
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'hr') {
        out.push('<hr>');
      } else if (b.type === 'img' && b.src) {
        const wAttr = b.w > 0 ? ` width="${b.w}"` : '';
        const hAttr = b.h > 0 ? ` height="${b.h}"` : '';
        const ratio = b.w > 0 && b.h > 0 ? ` style="aspect-ratio:${b.w}/${b.h};"` : '';
        out.push(
          `<figure class="r-img-block"><img data-lazy-src="${escAttr(b.src)}" alt="${escAttr(b.alt || '')}"${wAttr}${hAttr}${ratio} loading="lazy" decoding="async"></figure>`
        );
      } else {
        const tag =
          b.type === 'h' ? (/^h[1-6]$/.test(b.tag || '') ? b.tag : 'h2') : b.type === 'quote' ? 'blockquote' : 'p';
        const inner = b.html ? b.html : escText(b.text || '');
        if (inner) out.push(`<${tag}>${inner}</${tag}>`);
      }
    }
    return out.length ? out.join('\n') : '<p>空白章节</p>';
  }

  _hydrateLazyImages() {
    const root = this.flow || this.scroller;
    if (!root) return;
    const imgs = [...root.querySelectorAll('img[data-lazy-src]')];
    if (!imgs.length) return;
    const loadOne = async (img) => {
      const url = img.getAttribute('data-lazy-src');
      if (!url || img.dataset.lazyLoading === '1') return;
      img.dataset.lazyLoading = '1';
      img.removeAttribute('data-lazy-src');
      try {
        const resolved = await fetchCachedAssetUrl(url);
        if (resolved && resolved.startsWith('blob:')) this.objectUrls?.add?.(resolved);
        img.src = resolved || url;
      } catch {
        img.src = url;
      }
    };
    // 首屏/纯插图章前 4 张图直接加载，不依赖 IntersectionObserver（防止 0px 占位或分页平移下永久白屏）
    imgs.slice(0, 4).forEach((img) => loadOne(img));
    if (imgs.length <= 4 || typeof IntersectionObserver !== 'function') {
      imgs.slice(4).forEach((img) => loadOne(img));
      return;
    }
    if (!this._lazyImgObserver) {
      this._lazyImgObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            this._lazyImgObserver.unobserve(entry.target);
            loadOne(entry.target);
          }
        },
        { rootMargin: '420px 0px' }
      );
    }
    imgs.forEach((img) => this._lazyImgObserver.observe(img));
  }

  _scheduleStructuredPrefetch(currentIdx) {
    if (!this.structuredSource) return;
    const nextIdx = currentIdx + 1;
    if (nextIdx >= this.chapters.length || this.chapterCache.has(nextIdx)) return;
    const run = () => {
      if (!this.structuredSource || this.chapterCache.has(nextIdx)) return;
      this._loadChapterData(nextIdx).catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, 260);
    }
  }

  async openLocal(payload = {}) {
    return this._installLocalBook(payload, 'local');
  }

  /**
   * P6-L：打开真合订本（跨卷连续章节已由 series-groups.stitchSeriesChapters 拼好）。
   * payload = { book:{id,name,...}, chapters:[{title,text,volumeTitle,...}], kind:'series' }
   */
  async openSeries(payload = {}) {
    return this._installLocalBook(payload, 'series');
  }

  _installLocalBook(payload = {}, kind = 'local') {
    this.destroyUrls();
    this.chapterCache.clear();
    this._neighborPreview?.clear?.();
    this._scrubGhost = null;
    this._scrubSavedTransform = null;
    this.book = null;
    const book = payload.book && typeof payload.book === 'object' ? payload.book : {};
    const rawChapters = Array.isArray(payload.chapters) ? payload.chapters : [];
    const payloadBookId = book.id == null ? '' : String(book.id);
    this.localSource = {
      kind,
      id: payloadBookId,
      title: String(book.title || book.name || ''),
      format: String(book.format || ''),
      chapterCount: rawChapters.length,
      epubChapters: 0,
    };
    const fallback = { title: kind === 'series' ? '合订本暂无章节' : '本机书籍暂无章节', text: '' };
    const list = rawChapters.length ? rawChapters : [fallback];
    this.chapters = list.map((ch, idx) => {
      const source = ch && typeof ch === 'object' ? ch : { text: String(ch || '') };
      const title = String(source.title || source.chapterTitle || source.label || '').trim() || `第 ${idx + 1} 章`;
      const sourceBookId =
        kind === 'series' ? String(source.bookId || '') : String(source.bookId || payloadBookId || '');
      return {
        index: idx,
        id: `local-${kind}-${idx + 1}`,
        href: `local-ch-${idx + 1}`,
        canonical: '',
        label: title,
        volumeTitle: String(source.volumeTitle || ''),
        volumeIndex: Number.isFinite(Number(source.volumeIndex)) ? Number(source.volumeIndex) : 0,
        bookId: source.bookId ? String(source.bookId) : '',
        sourceBookId,
        localHref: typeof source.href === 'string' ? source.href : '',
        localIndex: Number.isFinite(Number(source.localIndex)) ? Number(source.localIndex) : idx,
        localText: typeof source.text === 'string' ? source.text : '',
        isLocal: true,
        spineItem: null,
      };
    });
    return {
      metadata: {
        title: String(book.title || book.name || ''),
        author: String(book.author || ''),
        description: String(book.description || ''),
        language: 'zh',
        format: String(book.format || kind),
      },
      toc: this.chapters.map((ch) => ({
        href: ch.href,
        label: ch.label,
        volumeTitle: ch.volumeTitle,
      })),
      chapters: this.chapters,
      local: { kind, source: this.localSource },
    };
  }

  /* ------------------------------------------------------------------ *
   * FIX-P2-01：本机书 / 合订本每卷原始 EPUB 的富文本管线
   * ------------------------------------------------------------------ */

  /** 动态复用首页已加载的 local-db 单例（read.html 上由 reader.js 动态 import）。 */
  _loadLocalDb() {
    if (!this._localDbPromise) {
      this._localDbPromise = import('./local-db.js')
        .then((mod) => mod.localDB || mod.default?.localDB || null)
        .catch(() => null);
    }
    return this._localDbPromise;
  }

  /**
   * 取得某本机书（合订本按卷）的原始 EPUB 适配器：
   *   - 优先 window.ePub(arrayBuffer)（epub.js 官方解包，与服务器 EPUB 同一条管线）；
   *   - epub.js 不可用/拒收时回落到 local-db 的 JSZip 原始条目适配器。
   * 返回 { book, via, bookId, title, entryCount } 或 null（无原始 EPUB → 纯文本降级）。
   */
  async _ensureLocalEpub(bookId) {
    const key = String(bookId || '');
    if (!key) return null;
    const gen = this._localEpubGen || 0;
    if (this.localEpubCache.has(key)) {
      const cached = this.localEpubCache.get(key);
      return cached instanceof Promise ? await cached : cached;
    }
    const job = (async () => {
      try {
        const db = await this._loadLocalDb();
        if (!db) return null;
        const meta = await db.getBook(key).catch(() => null);
        if (!meta || meta.deletedAt || meta.fileMissing || meta.format !== 'epub') return null;
        if (typeof db.hasRawEpub === 'function' && !(await db.hasRawEpub(key))) return null;
        const buffer = await db.getEpubArrayBuffer(key);
        if (!buffer) return null;
        let bookApi = null;
        let via = '';
        if (typeof window !== 'undefined' && typeof window.ePub === 'function') {
          try {
            bookApi = window.ePub(buffer);
            await bookApi.ready;
            if (!bookApi?.archive?.zip) bookApi = null;
            else via = 'epub.js';
          } catch (err) {
            console.warn('[reader-engine] local ePub() failed, falling back to JSZip:', key, err?.message || err);
            bookApi = null;
          }
        }
        if (!bookApi) {
          const archive = typeof db.getEpubArchive === 'function' ? await db.getEpubArchive(key) : null;
          if (!archive?.zip) return null;
          bookApi = {
            __localZipAdapter: true,
            archive: {
              zip: archive.zip,
              getText: async (entryPath) => {
                const entry = archive.findEntry ? archive.findEntry(entryPath) : entryPath;
                if (!entry || !archive.zip.files[entry]) return '';
                return await archive.zip.files[entry].async('text');
              },
            },
            path: { directory: archive.opfDir || '' },
          };
          via = 'jszip';
        }
        const entryCount = Object.keys(bookApi.archive.zip.files || {}).filter(
          (p) => !bookApi.archive.zip.files[p].dir
        ).length;
        return {
          book: bookApi,
          via,
          bookId: key,
          title: String(meta.title || ''),
          entryCount,
        };
      } catch (err) {
        console.warn('[reader-engine] local epub unavailable:', key, err?.message || err);
        return null;
      }
    })();
    this.localEpubCache.set(key, job);
    const resolved = await job;
    // 等待期间发生过 destroyUrls（离开阅读页/换书）：立即销毁刚解析出来的句柄，不再复活缓存。
    if (gen !== (this._localEpubGen || 0)) {
      this._disposeLocalEpub(resolved);
      return null;
    }
    this.localEpubCache.set(key, resolved);
    return resolved;
  }

  /** 在某个卷的 zip 里按 href（大小写/相对路径容错）取正文条目。 */
  _localEpubEntry(epub, href) {
    const zip = epub?.book?.archive?.zip;
    if (!zip) return '';
    const opfDir = String(epub.book?.path?.directory || '').replace(/^\/+|\/+$/g, '');
    const clean = decodeURIComponent(
      String(href || '')
        .split('#')[0]
        .split('?')[0]
    ).replace(/^\/+/, '');
    const candidates = [clean];
    if (opfDir) candidates.push(this._resolveZipPath(opfDir, clean));
    const files = Object.keys(zip.files || {});
    for (const cand of candidates) {
      const key = String(cand || '').replace(/^\/+/, '');
      if (!key) continue;
      if (zip.files[key] && !zip.files[key].dir) return key;
      const lower = key.toLowerCase();
      const found = files.find((p) => p.toLowerCase() === lower && !zip.files[p].dir);
      if (found) return found;
    }
    return '';
  }

  /** 读取本机书/合订本某章的原始 XHTML；无原始 EPUB 或条目缺失时返回 null（走纯文本降级）。 */
  async _loadLocalEpubChapter(ch) {
    if (!ch?.isLocal || !ch.sourceBookId) return null;
    const epub = await this._ensureLocalEpub(ch.sourceBookId);
    if (!epub) return null;
    const entryKey = this._localEpubEntry(epub, ch.localHref || ch.href);
    if (!entryKey) {
      console.warn('[reader-engine] local epub chapter missing:', ch.sourceBookId, ch.localHref || ch.href);
      return null;
    }
    const zip = epub.book.archive.zip;
    let html = '';
    try {
      html = await epub.book.archive.getText(entryKey);
    } catch {
      html = '';
    }
    if (!html) {
      try {
        html = await zip.files[entryKey].async('text');
      } catch {
        html = '';
      }
    }
    if (!html) return null;
    this.localSource.epubChapters += 1;
    return {
      html,
      baseDir: entryKey.split('/').slice(0, -1).join('/'),
      entryKey,
      book: epub.book,
      bookId: ch.sourceBookId,
      via: epub.via,
    };
  }

  /** 纯插图段落/图片容器提升为 <figure class="r-img-block">，满足验收 DOM 契约。 */
  _promoteImageBlocks(doc) {
    if (!doc?.body) return 0;
    let promoted = 0;
    const makeFigure = (el) => {
      const fig = doc.createElement('figure');
      fig.className = 'r-img-block';
      while (el.firstChild) fig.appendChild(el.firstChild);
      el.replaceWith(fig);
      promoted += 1;
    };
    // 作者已写 <figure class="illus"><img></figure> 时，把类名收敛为验收契约的 r-img-block
    //（原书布局样式已在 applyStyleRules 阶段写成内联样式，不依赖类名）。
    for (const fig of [...doc.body.querySelectorAll('figure')]) {
      if (!fig.querySelector('img, image')) continue;
      if (String(fig.textContent || '').trim()) continue;
      fig.className = 'r-img-block';
    }
    for (const el of [...doc.body.querySelectorAll('p, div, center')]) {
      if (!el.isConnected) continue;
      if (el.closest('figure')) continue;
      if (!el.querySelector('img, image')) continue;
      const text = String(el.textContent || '').replace(/\s+/g, '');
      if (text) continue;
      if (el.querySelector('p, div')) continue; // 让最内层容器负责，避免多图嵌套被整块提升
      makeFigure(el);
    }
    return promoted;
  }

  /**
   * 跨文件脚注：EPUB 常见 notes.xhtml#fn2。reader-epub.js 只认识 #hash 形式，
   * 这里在构建章节前把目标注释正文读出来挂到 <head>（不进正文），并把链接改写成
   * `#id`，随后 buildRichChapter 的脚注抽取即可正常命中。
   */
  async _inlineCrossFileNotes(doc, source, baseDir) {
    if (!doc?.head || !source?.book) return 0;
    const NOTE_TYPE = /(footnote|endnote|rearnote|noteref|doc-noteref|doc-endnote)/i;
    let inlined = 0;
    const zip = source.book.archive.zip;
    const anchors = [...doc.querySelectorAll('a[href]')].filter((a) =>
      NOTE_TYPE.test(`${a.getAttribute('epub:type') || ''} ${a.getAttribute('role') || ''} ${a.className || ''}`)
    );
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href') || '';
      const hashIndex = href.indexOf('#');
      if (hashIndex <= 0) continue;
      const targetRel = href.slice(0, hashIndex);
      if (!targetRel || /^[a-z]+:/i.test(targetRel)) continue;
      const rawId = decodeURIComponent(href.slice(hashIndex + 1));
      if (!rawId) continue;
      const targetPath = this._resolveZipPath(baseDir, targetRel);
      const targetKey =
        (zip.files[targetPath] && !zip.files[targetPath].dir && targetPath) ||
        Object.keys(zip.files).find((p) => p.toLowerCase() === targetPath.toLowerCase() && !zip.files[p].dir);
      if (!targetKey) continue;
      let targetHtml = '';
      try {
        targetHtml = await source.book.archive.getText(targetKey);
      } catch {
        targetHtml = '';
      }
      if (!targetHtml) {
        try {
          targetHtml = await zip.files[targetKey].async('text');
        } catch {
          targetHtml = '';
        }
      }
      if (!targetHtml) continue;
      const targetDoc = new DOMParser().parseFromString(targetHtml, 'text/html');
      const target =
        targetDoc.getElementById(rawId) ||
        [...targetDoc.querySelectorAll('[id]')].find((el) => el.getAttribute('id') === rawId);
      if (!target) continue;
      const text = String(target.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      let noteId = rawId;
      if (doc.getElementById(noteId)) noteId = `${rawId}-x${inlined + 1}`;
      const holder = doc.createElement('div');
      holder.id = noteId;
      holder.setAttribute('epub:type', 'footnote');
      holder.textContent = text;
      doc.head.appendChild(holder);
      anchor.setAttribute('href', `#${noteId}`);
      inlined += 1;
    }
    return inlined;
  }

  /**
   * 释放某卷原始 EPUB 适配器占用的资源。
   * FIX-P2-A task-56：epub.js 在 ePub(buffer) 初始化时，会把封面/插图/样式表全部
   * 转成 blob URL 存进 archive.urlCache（本地两卷书实测 6 个/卷），只有 book.destroy()
   * → archive.destroy() 会 revoke。此前只清空 localEpubCache，页面级 created 永远大于 revoked。
   */
  _disposeLocalEpub(entry) {
    try {
      const book = entry?.book;
      if (!book || book.__localZipAdapter) return;
      // epub.js 0.3 的 archive.destroy() 对 urlCache 执行 revokeObjectURL(key)（zip 路径），
      // 实际 blob URL 并不会被释放；这里先按值真正 revoke 一遍。
      const archiveUrls = new Set(Object.values(book.archive?.urlCache || {}));
      for (const url of archiveUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* 已释放 */
        }
      }
      // resources.replacementUrls 可能与 archive.urlCache 指向同一批 URL；只补不在其中的。
      const replacementUrls = Array.isArray(book.resources?.replacementUrls) ? book.resources.replacementUrls : [];
      for (const url of replacementUrls) {
        if (typeof url !== 'string' || !url.startsWith('blob:') || archiveUrls.has(url)) continue;
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* 已释放 */
        }
      }
      // epub.js 0.3 的 archive.destroy() 会对 zip 路径调用 revokeObjectURL（5 次空调用，
      // 在页面级 create/revoke 计数里表现为“多释放”5 个）。URL 已经真正释放，先把缓存
      // 清空再 destroy，避免这些无效调用污染页面级 blob 生命周期。
      if (book.archive?.urlCache) {
        try {
          for (const key of Object.keys(book.archive.urlCache)) delete book.archive.urlCache[key];
        } catch {
          /* 只读缓存 */
        }
      }
      if (typeof book.destroy === 'function') book.destroy();
      else book.archive?.destroy?.();
    } catch {
      /* 卸载阶段的销毁失败不能影响页面离开 */
    }
  }

  destroyUrls() {
    for (const u of this.blobUrls) {
      try {
        URL.revokeObjectURL(u);
      } catch {}
    }
    this.blobUrls.clear();
    this.imageUrlCache?.clear();
    this._imageKeyUrls?.clear();
    this._chapterImageKeys?.clear();
    // 本机书每卷的 ePub/JSZip 句柄一并释放（原始文件仍在 IndexedDB，重开可再读）。
    // 先归还 epub.js 自己缓存的 blob URL，再清空 Map；仍在加载中的 Promise 解析后也要销毁。
    if (this.localEpubCache?.size) {
      this._localEpubGen = (this._localEpubGen || 0) + 1;
      for (const entry of this.localEpubCache.values()) {
        if (entry && typeof entry.then === 'function') {
          entry.then((resolved) => this._disposeLocalEpub(resolved)).catch(() => {});
        } else {
          this._disposeLocalEpub(entry);
        }
      }
      this.localEpubCache.clear();
    }
  }

  /** 章节被淘汰/卸载时，释放只属于该章的 blob URL（仍被其它章节引用的 URL 保留）。 */
  _releaseChapterUrls(index) {
    const keys = this._chapterImageKeys.get(Number(index));
    if (!keys) return 0;
    this._chapterImageKeys.delete(Number(index));
    let released = 0;
    for (const key of keys) {
      let shared = false;
      for (const set of this._chapterImageKeys.values()) {
        if (set.has(key)) {
          shared = true;
          break;
        }
      }
      if (shared) continue;
      const url = this.imageUrlCache.get(key);
      if (!url) continue;
      this.imageUrlCache.delete(key);
      this._imageKeyUrls.delete(key);
      this.blobUrls.delete(url);
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* 已释放 */
      }
      released += 1;
    }
    return released;
  }

  /** 只保留当前章附近的章节缓存：远章的 DOM/图片 URL 立即释放，回到该章时按需重建。 */
  _evictDistantChapters(keepIndex = this.chapterIndex, keep = Math.max(1, this._chapterCacheLimit - 3)) {
    let evicted = 0;
    for (const idx of [...this.chapterCache.keys()]) {
      if (Math.abs(Number(idx) - Number(keepIndex)) <= keep) continue;
      this.chapterCache.delete(idx);
      this._releaseChapterUrls(idx);
      evicted += 1;
    }
    return evicted;
  }

  _guessImageMime(zipPath = '') {
    const ext = zipPath.split('?')[0].split('.').pop()?.toLowerCase() || '';
    return MIME_BY_EXT[ext] || 'image/jpeg';
  }

  /**
   * 把 zip 内图片转 blob URL。
   * @param baseDir 章节所在目录
   * @param rawSrc 原书 src
   * @param sourceBook 本机书/合订本某卷的 epub 适配器（null=服务器书，用 this.book）
   * @param scopeKey 卷作用域（多卷同路径图片不能串图）
   * @param chapterIndex 图片 URL 归属章节（用于卸载释放）
   */
  async _loadZipImageUrl(baseDir, rawSrc, sourceBook = null, scopeKey = '', chapterIndex = null) {
    const book = sourceBook || this.book;
    const cleanResolved = this._resolveZipPath(baseDir, rawSrc);
    const zip = book?.archive?.zip;
    if (!zip || !zip.files) return null;

    const candidates = [cleanResolved];
    // 若 canonical 无前缀，也尝试 OPF 基路径拼接
    const opfBase = (book?.path?.directory || '').replace(/^\/+|\/+$/g, '');
    if (opfBase && !cleanResolved.startsWith(opfBase + '/')) {
      candidates.push(this._resolveZipPath(opfBase, rawSrc));
    }

    let entry = null;
    let matchedKey = '';
    for (const cand of candidates) {
      const key = cand.replace(/^\/+/, '');
      if (zip.files[key] && !zip.files[key].dir) {
        entry = zip.files[key];
        matchedKey = key;
        break;
      }
      const lowerKey = key.toLowerCase();
      const found = Object.keys(zip.files).find((k) => k.toLowerCase() === lowerKey && !zip.files[k].dir);
      if (found) {
        entry = zip.files[found];
        matchedKey = found;
        break;
      }
    }

    if (!entry) {
      console.warn('[reader-engine] missing image in epub zip:', cleanResolved, 'raw:', rawSrc);
      return null;
    }
    const cacheKey = `${scopeKey || (sourceBook ? 'local' : 'main')}::${matchedKey}`;
    if (this.imageUrlCache.has(cacheKey)) {
      const hit = this.imageUrlCache.get(cacheKey);
      if (chapterIndex != null) this._trackChapterImage(chapterIndex, cacheKey);
      return hit;
    }

    try {
      const ab = await entry.async('arraybuffer');
      const blob = new Blob([ab], { type: this._guessImageMime(matchedKey) });
      const blobUrl = URL.createObjectURL(blob);
      this.imageUrlCache.set(cacheKey, blobUrl);
      this._imageKeyUrls.set(cacheKey, blobUrl);
      this.blobUrls.add(blobUrl);
      if (chapterIndex != null) this._trackChapterImage(chapterIndex, cacheKey);
      return blobUrl;
    } catch (err) {
      console.warn('[reader-engine] failed to read zip image:', matchedKey, err);
      return null;
    }
  }

  _trackChapterImage(chapterIndex, cacheKey) {
    const idx = Number(chapterIndex);
    if (!Number.isFinite(idx)) return;
    let set = this._chapterImageKeys.get(idx);
    if (!set) {
      set = new Set();
      this._chapterImageKeys.set(idx, set);
    }
    set.add(cacheKey);
  }

  /**
   * 章节数据入口：同一章只允许一个构建任务（章节缓存 + 邻章预取/三槽预览/连续流会并发请求同一章）。
   * 若不去重，两份构建会各自把图片转一次 blob URL、各自内联一次跨文件脚注，
   * 后写入的章节缓存覆盖前一份，前一份的插图 URL 失去 owner 直到整页卸载才释放。
   */
  async _loadChapterData(index) {
    if (this.chapterCache.has(index)) return this.chapterCache.get(index);
    const inflight = this._chapterDataPromises.get(index);
    if (inflight) return inflight;
    const job = this._buildChapterData(index);
    this._chapterDataPromises.set(index, job);
    try {
      return await job;
    } finally {
      if (this._chapterDataPromises.get(index) === job) this._chapterDataPromises.delete(index);
    }
  }

  async _buildChapterData(index) {
    if (this.chapterCache.has(index)) return this.chapterCache.get(index);
    const ch = this.chapters[index];
    if (!ch) {
      const empty = { isImage: false, isRule: false, text: '空白章节' };
      return {
        nodesHtml: '<p data-pidx="0">空白章节</p>',
        paragraphs: [empty],
        progress: new ReaderSourceProgress([empty]),
        rubies: [],
        notes: [],
        stats: {
          styleKept: 0,
          blockCount: 1,
          rubyCount: 0,
          noteCount: 0,
          ruleCount: 0,
          indentDisabled: 0,
          breakCount: 0,
        },
        headingDuplicate: false,
      };
    }

    let rawHtml = '';
    let baseDir = '';
    let localEpub = null;
    if (ch.isStructured && this.structuredSource) {
      const chJson = await this.structuredSource.fetchChapter(index);
      rawHtml = this._structuredBlocksToHtml(chJson?.blocks || []);
    } else if (ch.isLocal) {
      // FIX-P2-01：有原始 EPUB → 按卷从 zip 读原始 XHTML/CSS/插图走完整富文本管线；
      // 只有 TXT/PDF 或原始文件丢失的纯文本记录才降级按空行分段。
      localEpub = await this._loadLocalEpubChapter(ch);
      if (localEpub) {
        rawHtml = localEpub.html;
        baseDir = localEpub.baseDir;
      } else {
        rawHtml = this._localTextToHtml(ch.localText);
      }
    } else {
      const chPath = (ch.canonical || ch.href || '').replace(/^\/+/, '');
      baseDir = chPath.split('/').slice(0, -1).join('/');
      try {
        rawHtml = await this.book.archive.getText(ch.canonical || ch.href);
      } catch {
        try {
          const entry = this.book?.archive?.zip?.file(chPath);
          rawHtml = entry ? await entry.async('text') : '';
        } catch (err) {
          console.warn('[reader-engine] archive getText fallback failed:', chPath, err);
        }
        if (!rawHtml) {
          try {
            const res = await ch.spineItem.load(this.book.load.bind(this.book));
            rawHtml = res?.body?.innerHTML || '';
          } catch (err) {
            console.warn('[reader-engine] spineItem.load failed:', chPath, err);
            rawHtml = '';
          }
        }
      }
    }

    const doc = new DOMParser().parseFromString(rawHtml || '<div></div>', 'text/html');

    if (localEpub) {
      // 跨文件脚注先内联（notes.xhtml#fn2 → 隐藏注释域），再把纯插图块提升为 figure.r-img-block。
      localEpub.crossNotes = await this._inlineCrossFileNotes(doc, localEpub, baseDir);
      localEpub.promotedFigures = this._promoteImageBlocks(doc);
    }

    // 解析内嵌图片（含 <img> 及 <svg><image xlink:href/href>）成 Blob URL
    // 纯文本降级（local 且无原始 EPUB）没有 zip 上下文，跳过图片解析。
    const imgs = ch.isStructured || (ch.isLocal && !localEpub) ? [] : [...doc.querySelectorAll('img, image')];
    let blobImageCount = 0;
    for (const img of imgs) {
      const isSvgImg = img.tagName.toLowerCase() === 'image';
      const rawSrc = (
        img.getAttribute('src') ||
        img.getAttribute('xlink:href') ||
        img.getAttribute('href') ||
        ''
      ).trim();
      if (!rawSrc || rawSrc.startsWith('data:') || rawSrc.startsWith('blob:')) continue;
      if (/^https?:/i.test(rawSrc)) {
        // 本机书：外链插图离线必然 404，直接标注缺失，不发网络请求。
        if (localEpub) this._markMissingImage(img, rawSrc, isSvgImg);
        continue;
      }
      const blobUrl = await this._loadZipImageUrl(
        baseDir,
        rawSrc,
        localEpub?.book || null,
        localEpub?.bookId || '',
        index
      );
      if (blobUrl) {
        blobImageCount += 1;
        if (isSvgImg) {
          const svg = img.closest('svg');
          const fig = doc.createElement('figure');
          fig.className = 'r-img-block';
          const realImg = doc.createElement('img');
          realImg.setAttribute('src', blobUrl);
          realImg.setAttribute('alt', img.getAttribute('alt') || '');
          fig.appendChild(realImg);
          if (svg) svg.replaceWith(fig);
          else img.replaceWith(realImg);
        } else {
          img.setAttribute('src', blobUrl);
          // srcset 指向 zip 内原始路径，浏览器会二次请求导致 404。
          img.removeAttribute('srcset');
        }
      } else if (localEpub) {
        this._markMissingImage(img, rawSrc, isSvgImg);
      }
    }

    // ---- spec 4.2-1：保留原书布局 CSS（57 项白名单），不再粗暴删除 ----
    const externalCss = ch.isStructured
      ? []
      : await this._loadLinkedStylesheets(doc, baseDir, localEpub?.book || null, localEpub?.bookId || '');
    const rules = collectStyleRules(doc, externalCss);
    const inlineStats = filterInlineStyles(doc.body || doc.documentElement);
    const ruleStats = applyStyleRules(doc.body || doc.documentElement, rules);
    // 作者内联声明重新写回，保证 inline > 样式表（与浏览器级联一致）
    const reapplied = reapplyAuthorInlineStyles(doc.body || doc.documentElement);
    doc
      .querySelectorAll(
        'script, style, link, iframe, object, embed, frame, frameset, base, meta, form, input, button, textarea, select, noscript, template'
      )
      .forEach((n) => n.remove());
    const rootNode = doc.body || doc.documentElement;
    if (rootNode) {
      for (const el of [rootNode, ...rootNode.querySelectorAll('*')]) {
        for (const attr of [...(el.attributes || [])]) {
          const name = attr.name.toLowerCase();
          if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
            el.removeAttribute(attr.name);
            continue;
          }
          if (
            name === 'href' ||
            name === 'src' ||
            name === 'xlink:href' ||
            name === 'action' ||
            name === 'poster' ||
            name === 'data'
          ) {
            const val = String(attr.value || '')
              .replace(/[\u0000-\u001F\u007F\s]+/g, '')
              .toLowerCase();
            if (val.startsWith('javascript:') || val.startsWith('vbscript:') || val.startsWith('data:text/html')) {
              el.removeAttribute(attr.name);
            }
          }
        }
      }
    }

    // ---- spec 4.2-3/4：ruby 元数据、脚注抽取、块距/缩进/分隔线 ----
    const respectBookSpacing = this.settings?.respectBookSpacing === true;
    const rich = buildRichChapter(doc, { chapterLabel: ch.label || '', respectBookSpacing });
    rich.stats.cssRules = rules.length;
    rich.stats.cssMatched = ruleStats.matched;
    rich.stats.cssApplied = ruleStats.kept + inlineStats.kept;
    rich.stats.cssReapplied = reapplied;
    rich.stats.cssDropped = inlineStats.dropped;
    rich.stats.blobImages = blobImageCount;
    if (localEpub) {
      rich.stats.localEpub = true;
      rich.stats.localEpubVia = localEpub.via;
      rich.stats.crossFileNotes = localEpub.crossNotes || 0;
      rich.stats.figurePromoted = localEpub.promotedFigures || 0;
      rich.stats.epubEntry = localEpub.entryKey;
    }

    const data = {
      nodesHtml: rich.nodesHtml,
      paragraphs: rich.paragraphs,
      progress: new ReaderSourceProgress(rich.paragraphs),
      rubies: rich.rubies,
      notes: rich.notes,
      blockMeta: rich.blockMeta,
      headingDuplicate: rich.headingDuplicate,
      stats: rich.stats,
      localEpub: localEpub
        ? {
            bookId: localEpub.bookId,
            via: localEpub.via,
            entryKey: localEpub.entryKey,
            blobImages: blobImageCount,
          }
        : null,
      // 供 P4（OpenCC/TTS/选区）按段使用的干净文本与注音元数据
      plainText: rich.paragraphs.map((p) => p.text).join('\n'),
    };
    this.chapterCache.set(index, data);
    return data;
  }

  /** 本机书纯文本 → 段落 HTML（local-db 用空行分隔段落；段内单行用 <br> 保留）。 */
  _localTextToHtml(text = '') {
    const clean = String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ');
    const paras = clean
      .split(/\n{2,}/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (!paras.length) return '<p></p>';
    return paras
      .map((part) => {
        const lines = part
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        return `<p>${lines.map((line) => this._esc(line)).join('<br>')}</p>`;
      })
      .join('');
  }

  /** 缺失/外链插图占位：移除 src，避免浏览器对 zip 内相对路径发 404 请求。 */
  _markMissingImage(img, rawSrc = '', isSvgImg = false) {
    const holder = img.ownerDocument.createElement('span');
    holder.className = 'r-img-missing';
    holder.setAttribute('data-r-img-missing', '1');
    holder.setAttribute('data-src', String(rawSrc || '').slice(0, 300));
    holder.textContent = '插图缺失';
    if (isSvgImg) {
      const svg = img.closest?.('svg');
      (svg || img).replaceWith(holder);
    } else {
      img.removeAttribute('src');
      img.removeAttribute('srcset');
      img.replaceWith(holder);
    }
  }

  /** 读取章节 <link rel="stylesheet"> 指向的原书样式表（zip 内） */
  async _loadLinkedStylesheets(doc, baseDir, sourceBook = null, scopeKey = '') {
    const book = sourceBook || this.book;
    if (!book) return [];
    const out = [];
    for (const link of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
      const href = (link.getAttribute('href') || '').trim();
      if (!href || href.startsWith('http') || href.startsWith('data:')) continue;
      const resolved = this._resolveZipPath(baseDir, href);
      try {
        let text = '';
        try {
          text = await book.archive.getText(resolved);
        } catch {
          text = '';
        }
        if (!text) {
          const zip = book.archive?.zip;
          const zipKey = zip?.files?.[resolved]
            ? resolved
            : Object.keys(zip?.files || {}).find(
                (p) => p.toLowerCase() === resolved.toLowerCase() && !zip.files[p].dir
              );
          const entry = zipKey ? zip.files[zipKey] : null;
          text = entry ? await entry.async('text') : '';
        }
        if (text) out.push(text);
      } catch (err) {
        // 缺样式表不阻断阅读
        console.warn('[reader-engine] stylesheet miss:', resolved, err?.message || err);
      }
    }
    if (scopeKey) void scopeKey; // 样式表按卷读取，无需跨卷去重
    return out;
  }

  _resolveZipPath(baseDir, rel) {
    const cleanRel = decodeURIComponent((rel || '').split('#')[0].split('?')[0]).trim();
    if (cleanRel.startsWith('/')) return cleanRel.replace(/^\/+/, '');
    const cleanBase = (baseDir || '').replace(/^\/+|\/+$/g, '');
    const parts = (cleanBase ? cleanBase.split('/') : []).concat(cleanRel.split('/'));
    const out = [];
    for (const seg of parts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    return out.join('/').replace(/^\/+/, '');
  }

  setSettings(next) {
    this.settings = next;
    this.relayout();
  }

  relayout() {
    this.applyTypographyStyles();
    this.onUpdate?.(this.getMetrics());
  }

  /**
   * 丢弃章节内容缓存并重排当前章（AA「尊重原书段距」等会改变块级样式的设置使用）。
   * 字符四元组锚点先采集后恢复，阅读位置零漂移。
   */
  async invalidateAndReload() {
    if (!this.flow || !this.chapters.length) return false;
    const anchor = this.captureAnchor();
    this.chapterCache.clear();
    this._neighborPreview.clear();
    await this.openChapter(this.chapterIndex, 0, anchor);
    // 重新渲染后，旧的其他章节图片 URL 已无 DOM 引用，立即释放。
    for (const idx of [...this._chapterImageKeys.keys()]) {
      if (Number(idx) !== Number(this.chapterIndex)) this._releaseChapterUrls(idx);
    }
    return true;
  }

  setHighlights(list) {
    this.highlights = Array.isArray(list) ? list : [];
    this._paintHighlights();
  }

  _paintHighlights() {
    if (!this.flow) return;
    const paint = (root, chapterIndex) => {
      root.querySelectorAll('[data-pidx]').forEach((el) => {
        const pidx = Number(el.dataset.pidx);
        const hit = this.highlights.find((h) => h.chapterIndex === chapterIndex && h.paragraphIndex === pidx);
        el.classList.toggle('has-highlight', !!hit);
      });
    };
    if (this.settings.flow === 'scrolled' && this.streamSegs.length) {
      for (const seg of this.streamSegs) paint(seg.el, seg.index);
      return;
    }
    paint(this.flow, this.chapterIndex);
  }

  applyTypographyStyles() {
    if (!this.flow || !this.scroller) return;
    const s = this.settings;
    const isVert = s.writingMode === 'vertical';
    const isPaginated = s.flow === 'paginated';
    // 先重置双页窗口偏移与宽度，保证始终从 host 真实视口宽度测量
    this.scroller.style.left = '';
    this.scroller.style.right = '';
    this.scroller.style.width = '';
    this.scroller.scrollLeft = 0;
    this.scroller.scrollTop = 0;
    const rect = this.host.getBoundingClientRect();
    const vpW = Math.max(200, Math.floor(rect.width || this.scroller.clientWidth || 390));
    const vpH = Math.max(200, Math.floor(rect.height || this.scroller.clientHeight || 700));
    const padL = Number(s.marginL ?? s.margin ?? 26);
    const padR = Number(s.marginR ?? s.margin ?? 26);
    const padT = Number(s.marginT ?? s.marginY ?? 8);
    const padB = Number(s.marginB ?? s.marginY ?? 8);
    const fontFamily = readerFontStack(s);

    this.scroller.className = `r-scroller ${isVert ? 'is-vertical' : 'is-horizontal'} ${isPaginated ? 'is-paginated' : 'is-scrolled'}`;
    this.flow.className = `r-flow ${isVert ? 'is-vertical' : 'is-horizontal'} ${isPaginated ? 'is-paginated' : 'is-scrolled'} ${s.indent ? 'is-indent' : ''} ${s.justify ? 'is-justify' : ''} ${s.latinOrientation === 'upright' ? 'is-upright' : ''} ${s.respectBookSpacing ? 'has-book-spacing' : ''} ${s.theme === 'night' && s.inkStrength && s.inkStrength < 1 ? 'has-ink-dim' : ''}`;

    const spreadActive = this.isSpreadActive();
    const spreadInfo = this.getSpreadInfo();
    this._spreadActive = spreadActive;
    this._syncSpreadClass();
    this.spreadPageCount = spreadActive ? 2 : 1;
    this.colsPerPage = spreadActive ? 2 : 1;
    this.gutter = spreadActive ? spreadInfo.gutter || SPREAD_GUTTER : 0;
    this.spreadInfo = spreadInfo;
    this.flow.classList.toggle('is-spread', spreadActive);
    this.flow.classList.toggle('is-spread-auto', spreadActive && spreadInfo.mode === 'auto720');
    this.flow.setAttribute('data-spread-mode', spreadInfo.mode);
    applySpreadStyle(spreadActive);
    this.scroller.setAttribute('data-spread-mode', spreadInfo.mode);
    this.scroller.style.setProperty('--wk-spine-width', `${spreadInfo.spineW || 24}px`);
    this.scroller.style.setProperty('--wk-spine-alpha', '0.045');

    const style = this.flow.style;
    style.setProperty('--r-font-size', `${s.size}px`);
    style.setProperty('--r-line-height', String(s.lh));
    style.setProperty('--r-ruby-line-height', String(Math.max(Number(s.lh) || 1.72, 2.5)));
    style.setProperty('--r-letter-spacing', `${s.ls}px`);
    style.setProperty('--r-para-gap', `${s.gap}px`);
    style.setProperty('--r-font-weight', String(s.weight || 400));
    style.setProperty('--r-font-family', fontFamily);
    style.setProperty('--r-pad-l', `${padL}px`);
    style.setProperty('--r-pad-r', `${padR}px`);
    style.setProperty('--r-pad-t', `${padT}px`);
    style.setProperty('--r-pad-b', `${padB}px`);
    style.setProperty('--r-vp-w', `${vpW}px`);
    style.setProperty('--r-vp-h', `${vpH}px`);

    let spreadBleedL = 0;
    let spreadBleedR = 0;
    let spreadGutterCenter = 0;
    if (!isVert && isPaginated) {
      const safePadT = Math.max(14, Math.round(padT));
      const safePadB = Math.max(10, Math.round(padB));
      style.setProperty('--r-pad-t', `${safePadT}px`);
      style.setProperty('--r-pad-b', `${safePadB}px`);

      let effPadL = Math.round(padL);
      let effPadR = Math.round(padR);
      const gutter = spreadActive ? Math.max(24, Math.round(this.gutter || 24)) : 32;
      let colW;
      let flowBoxW;

      if (spreadActive) {
        this.gutter = gutter;
        const avail = Math.max(240, vpW - effPadL - effPadR - gutter);
        colW = Math.max(120, Math.floor(avail / 2));
        const exactContentW = colW * 2 + gutter;
        const leftover = Math.max(0, vpW - exactContentW);
        effPadL = Math.floor(leftover / 2);
        effPadR = leftover - effPadL;
        flowBoxW = exactContentW;
        spreadGutterCenter = colW + gutter / 2;
      } else {
        // 单栏横排分页同样走 .r-scroller 窗口模型，宽屏限宽 780px 居中，彻底根治单栏翻页切字与行过长。
        const rawW = Math.max(120, vpW - effPadL - effPadR);
        colW = vpW > 860 ? Math.min(780, rawW) : rawW;
        const leftover = Math.max(0, vpW - colW);
        effPadL = Math.floor(leftover / 2);
        effPadR = leftover - effPadL;
        flowBoxW = colW;
      }

      // 精确整数窗口宽度：scroller 与 flow 严格等宽，消除 DPR 小数舍入导致的半栏漂移与三栏错位
      this.scroller.style.left = `${effPadL}px`;
      this.scroller.style.right = 'auto';
      this.scroller.style.width = `${flowBoxW}px`;
      style.setProperty('--r-pad-l', '0px');
      style.setProperty('--r-pad-r', '0px');
      spreadBleedL = 0;
      spreadBleedR = 0;

      style.width = `${flowBoxW}px`;
      style.minWidth = `${flowBoxW}px`;
      style.maxWidth = `${flowBoxW}px`;
      const lineFit = enforceLineBoxIntegrity(this.flow, {
        vpHeight: vpH,
        padTop: safePadT,
        padBottom: safePadB,
        fontSize: s.size,
        lineHeight: s.lh,
      });
      style.width = `${flowBoxW}px`;
      style.minWidth = `${flowBoxW}px`;
      style.maxWidth = `${flowBoxW}px`;
      this.lineFit = lineFit;
      if (spreadActive) {
        // 双页模式：固定 width = 2*colW + gutter 且 columnWidth = auto，
        // 浏览器严格按 2 等分排栏，永不因 0.25px 缩放舍入退化成 1 栏或错位 3 栏
        style.columnCount = '2';
        style.columnWidth = 'auto';
      } else {
        style.columnCount = '1';
        style.columnWidth = `${colW}px`;
      }
      style.columnGap = `${gutter}px`;
      style.columnFill = 'auto';
      this.pageAdvance = colW + gutter;
      this.colsPerPage = spreadActive ? 2 : 1;
      style.setProperty('--wk-spread-period', `${this.pageAdvance * 2}px`);
      style.setProperty('--wk-gutter-center', `${spreadActive ? spreadGutterCenter : colW / 2}px`);
    } else if (isVert && isPaginated) {
      style.minWidth = '';
      style.maxWidth = '';
      const innerW = Math.max(100, vpW - padL - padR);
      const colStep = s.size * s.lh;
      const cols = Math.max(1, Math.floor(innerW / colStep));
      const adv = cols * colStep;
      const sidePad = Math.max(padL, (vpW - adv) * 0.5);
      style.width = 'max-content';
      style.height = `${vpH}px`;
      style.columnWidth = '';
      style.columnGap = '';
      style.setProperty('--r-vert-pad-x', `${sidePad}px`);
      this.colsPerPage = cols;
      this.spreadPageCount = 1;
      this.pageAdvance = adv;
      // 竖排目前保持单页（连续竖排流的分页碎片化未落地，见报告），
      // 但 Kinsoku 避头尾与引号视觉映射已生效（_postRender）。
      this._spreadActive = false;
      this.flow.classList.remove('is-spread');
      applySpreadStyle(false);
    } else if (isVert && !isPaginated) {
      style.minWidth = '';
      style.maxWidth = '';
      style.width = 'max-content';
      style.height = `${vpH}px`;
      style.columnWidth = '';
      style.columnGap = '';
      this.spreadPageCount = 1;
      this.pageAdvance = vpW;
    } else {
      // 横排滚动
      style.minWidth = '';
      style.maxWidth = '';
      style.width = '100%';
      style.height = 'auto';
      style.columnCount = '';
      style.columnWidth = '';
      style.columnGap = '';
      style.transform = '';
      this.spreadPageCount = 1;
      this.pageAdvance = vpH;
    }

    // 夜间“夜读文字亮度”：只把正文墨色向纸色插值，不动 UI。
    if (s.theme === 'night' && Number(s.inkStrength) > 0 && Number(s.inkStrength) < 1) {
      this.flow.style.setProperty('--r-ink-strength', String(Number(s.inkStrength)));
    } else {
      this.flow.style.removeProperty('--r-ink-strength');
    }

    // 相邻列的 2px 投影清理：列宽=版心/2 时，上一屏右页右缘（或下一屏左页左缘）
    // 会落在屏幕边缘（默认 padding 26 - gutter 24 = 2px）。用 clip-path 只裁掉这段
    // “邻列投影”，不影响正文（正文从 padding 处才开始）。裁切量随边距设置实时变化。
    this.scroller.style.setProperty('--wk-spread-bleed-l', `${spreadActive ? spreadBleedL : 0}px`);
    this.scroller.style.setProperty('--wk-spread-bleed-r', `${spreadActive ? spreadBleedR : 0}px`);
    // 装订线画在“屏幕坐标系”的 scroller 上：.r-flow 每翻一屏会平移 pageAdvance，
    // 若把背景挂在 flow 上，平移后其绘制盒会移出视口（实测第 2 屏起分隔线消失）。
    this.scroller.style.setProperty('--wk-gutter-center-screen', `${spreadActive ? spreadGutterCenter : 0}px`);

    this._measurePages();
  }

  _measurePages() {
    if (!this.flow || !this.scroller) return;
    const s = this.settings;
    if (s.flow === 'scrolled') {
      this.totalPages = 1;
      this.pageIndex = 0;
      this._syncSpreadClass();
      this._updateScrollMetrics();
      return;
    }
    this.scroller.scrollTop = 0;
    this.scroller.scrollLeft = 0;
    this.flow.style.transform = 'none';
    void this.flow.offsetWidth;

    const isVert = s.writingMode === 'vertical';

    if (!isVert) {
      const sw = this.flow.scrollWidth;
      const flowRect = this.flow.getBoundingClientRect();
      const blocks = this.flow.querySelectorAll('[data-pidx]');
      const spread = this._spreadActive && this.settings.flow === 'paginated';
      let pages;
      if (spread) {
        // 双页：先按真实列数（可选整偶），再用末块几何交叉校验
        const flowStyle = getComputedStyle(this.flow);
        const padLeft = parseFloat(flowStyle.paddingLeft) || 0;
        const gap = this.gutter || SPREAD_GUTTER;
        const byWidth = Math.round((sw - padLeft + gap) / Math.max(1, this.pageAdvance));
        let blockRight = 0;
        if (blocks.length) {
          const last = blocks[blocks.length - 1].getBoundingClientRect();
          blockRight = last.right - flowRect.left;
          for (let i = blocks.length - 2; i >= Math.max(0, blocks.length - 5); i -= 1) {
            const r = blocks[i].getBoundingClientRect();
            if (Math.abs(r.left - last.left) < 2) blockRight = Math.max(blockRight, r.right - flowRect.left);
          }
        }
        const byBlock = Math.ceil(Math.max(1, blockRight - padLeft - 1) / Math.max(1, this.pageAdvance));
        const columns = Math.max(1, byWidth, byBlock);
        pages = columns + (columns % 2); // 向上取偶：最后一屏允许右页留白
      } else {
        let maxRight = sw;
        if (blocks.length) {
          for (let i = blocks.length - 1; i >= Math.max(0, blocks.length - 4); i -= 1) {
            const r = blocks[i].getBoundingClientRect();
            if (r.width > 0 || r.height > 0) {
              maxRight = Math.max(maxRight, r.right - flowRect.left);
            }
          }
        }
        const pagesByWidth = Math.ceil(Math.max(1, sw - 4) / Math.max(1, this.pageAdvance));
        const pagesByBlock = Math.ceil(Math.max(1, maxRight - 2) / Math.max(1, this.pageAdvance));
        pages = Math.max(1, pagesByWidth, pagesByBlock);
      }
      this.totalPages = pages;
      this.pageIndex = this._snapPageIndex(this.pageIndex);
      this.scroller.scrollLeft = 0;
      this.scroller.scrollTop = 0;
      this.flow.style.transform = `translate3d(${-Math.round(this.pageIndex * this.pageAdvance)}px, 0, 0)`;
    } else {
      const totalW = this.flow.scrollWidth;
      const padX =
        parseFloat(getComputedStyle(this.flow).paddingLeft) + parseFloat(getComputedStyle(this.flow).paddingRight);
      const contentSpan = Math.max(this.pageAdvance, totalW - padX);
      const pages = Math.max(1, Math.ceil((contentSpan - 2) / Math.max(1, this.pageAdvance)));
      this.totalPages = pages;
      this.pageIndex = Math.max(0, Math.min(pages - 1, this.pageIndex));
      // vertical-rl 以最右侧为第 0 页，翻到第 p 页时内容向右偏移 +p * pageAdvance
      this.flow.style.transform = `translate3d(${this.pageIndex * this.pageAdvance}px, 0, 0)`;
    }
    this._syncSpreadClass();
  }

  /** P0-08：书脊竖线只在真正双页（spread 且 totalPages>1）时开启。 */
  _syncSpreadClass() {
    if (!this.scroller) return;
    const on = this._spreadActive === true && this.settings?.flow === 'paginated' && Number(this.totalPages) > 1;
    this.scroller.classList.toggle('is-spread', on);
  }

  /** 当前屏的起始页：单栏=原页；双页=向下取偶（0/2/4…），最后一屏从 totalPages-2 起 */
  _snapPageIndex(index) {
    const value = Math.max(0, Math.min(this.totalPages - 1, Number(index) || 0));
    if (!this._spreadActive || this.spreadPageCount < 2) return value;
    const lastStart = Math.max(0, this.totalPages - 2);
    const clamped = Math.min(lastStart, value);
    return clamped - (clamped % 2);
  }

  _updateScrollMetrics() {
    if (!this.scroller) return;
    if (this.settings.writingMode === 'vertical') {
      const max = Math.max(1, this.scroller.scrollWidth - this.scroller.clientWidth);
      this.scrollProgress = Math.max(0, Math.min(1, Math.abs(this.scroller.scrollLeft) / max));
    } else {
      const max = Math.max(1, this.scroller.scrollHeight - this.scroller.clientHeight);
      this.scrollProgress = Math.max(0, Math.min(1, this.scroller.scrollTop / max));
    }
  }

  async openChapter(index, targetPage = 0, anchor = null) {
    const safeIdx = Math.max(0, Math.min(this.chapters.length - 1, index));
    this.chapterIndex = safeIdx;
    if (this.localSource) this._evictDistantChapters(safeIdx, 3);
    const ch = this.chapters[safeIdx];
    const data = await this._loadChapterData(safeIdx);
    this._teardownStream();

    if (this.settings.flow === 'scrolled') {
      this._renderStream(safeIdx, data);
      this.scroller.scrollTop = 0;
      this.scroller.scrollLeft = 0;
      this.pageIndex = 0;
      this._postRender({ chapter: safeIdx });
      this._hydrateLazyImages();
      this.applyTypographyStyles();
      this._installLocalImageRelayout(safeIdx);
      this._scheduleStructuredPrefetch(safeIdx);
      if (anchor) {
        await this.restoreAnchor(anchor);
      } else if (targetPage === 'end') {
        const max = this.settings.writingMode === 'vertical' ? this.scroller.scrollWidth : this.scroller.scrollHeight;
        if (this.settings.writingMode === 'vertical') this.scroller.scrollLeft = -max;
        else this.scroller.scrollTop = max;
      }
      this.onUpdate?.(this.getMetrics());
      // 邻章补排立即开始（缓存命中时同步可用）；预取任务不再串行阻塞流重建。
      this._ensureStreamNeighbors();
      return data;
    }

    const headHtml = this._chapterHeadHtml(safeIdx, data);
    this.flow.innerHTML = `${headHtml}<div class="r-body-blocks">${data.nodesHtml}</div>`;
    this.scroller.scrollTop = 0;
    this.scroller.scrollLeft = 0;
    this.pageIndex = targetPage === 'end' ? 9999 : Math.max(0, Number(targetPage || 0));

    this._postRender({ chapter: safeIdx });
    this._hydrateLazyImages();
    this._paintHighlights();
    this.applyTypographyStyles();
    this._installLocalImageRelayout(safeIdx);
    this._scheduleStructuredPrefetch(safeIdx);

    if (targetPage === 'end' && this.settings.flow === 'paginated') {
      this.pageIndex = Math.max(0, this.totalPages - 1);
      this._measurePages();
    } else if (anchor) {
      await this.restoreAnchor(anchor);
    }

    this._refreshNeighborPreviews(safeIdx);
    this.onUpdate?.(this.getMetrics());
    this._prefetchNeighbors(safeIdx);
    return data;
  }

  /**
   * 本机书插图解码完成后再量一次分页：<img> 的固有尺寸会改变章节高度，
   * 若只按加载前的占位高度分页，插图页会被截断或整章页数偏少。
   * 只在 local/series 生效，避免改变服务器 EPUB 的既有分页时序（P3/D2 基线）。
   */
  _installLocalImageRelayout(chapterIndex) {
    if (!this.localSource) return;
    const root = this._activeRoot?.() || this.flow;
    if (!root) return;
    const imgs = [...root.querySelectorAll('img[src^="blob:"]')].filter((img) => !img.complete || !img.naturalWidth);
    if (!imgs.length) return;
    let pending = imgs.length;
    let settled = false;
    const finish = () => {
      pending -= 1;
      if (pending > 0 || settled) return;
      settled = true;
      const run = () => {
        if (this.chapterIndex !== chapterIndex) return;
        const anchor = this.captureAnchor();
        this.applyTypographyStyles();
        if (anchor) {
          this.restoreAnchor(anchor).catch(() => {});
        }
        this.onUpdate?.(this.getMetrics());
        window.__wk = window.__wk || {};
        window.__wk.localImageRelayout = {
          chapterIndex,
          images: imgs.length,
          at: performance.now(),
        };
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 16);
    };
    for (const img of imgs) {
      img.addEventListener('load', finish, { once: true });
      img.addEventListener('error', finish, { once: true });
    }
  }

  /** FIX-P2-01 验收快照：本机书原始 EPUB 是否真实解包、图片 URL 数与章节缓存规模。 */
  localEpubDebug() {
    return {
      kind: this.localSource?.kind || '',
      chapters: this.chapters.length,
      epubChapters: this.localSource?.epubChapters || 0,
      books: [...this.localEpubCache.entries()]
        .filter(([, value]) => value && !(value instanceof Promise))
        .map(([bookId, value]) => ({
          bookId,
          via: value.via,
          entries: value.entryCount,
          title: value.title,
          // epub.js archive.urlCache 里由它自己 createObjectURL 的资源（卸页时必须全部 revoke）
          archiveUrls: Object.keys(value.book?.archive?.urlCache || {}).length,
        })),
      blobUrls: this.blobUrls.size,
      imageUrls: this.imageUrlCache.size,
      cachedChapters: this.chapterCache.size,
      chapterImageKeys: [...this._chapterImageKeys.entries()].map(([idx, set]) => [idx, set.size]),
    };
  }

  /** 章节头：智能去重（目录标题与正文首段重合时不再重复渲染大标题，正文原样保留） */ _chapterHeadHtml(safeIdx, data) {
    if (this.settings.flow !== 'scrolled') return '';
    const ch = this.chapters[safeIdx];
    const code = `CH.${String(safeIdx + 1).padStart(3, '0')} / TEXT`;
    if (data?.headingDuplicate) {
      // 正文首段本身已是“第X回 …”标题：只留极薄章节分隔带，不再重复大标题
      return `<div class="r-stream-sep" data-ch-sep="1" aria-hidden="true"><span class="archive-code">${code}</span></div>`;
    }
    return `<header class="r-ch-head" data-ch-head="1" data-dup-heading="0">
         <div class="r-ch-head__top">
           <span>第 ${safeIdx + 1} 章 · 目录 ${safeIdx + 1} / ${this.chapters.length}</span>
           <span class="archive-code">${code}</span>
         </div>
         <h2 class="r-ch-head__title">${this._esc(ch?.label || '')}</h2>
       </header>`;
  }

  _chapterBodyHtml(safeIdx, data) {
    return `${this._chapterHeadHtml(safeIdx, data)}<div class="r-body-blocks">${data.nodesHtml}</div>`;
  }

  /**
   * 渲染后处理：竖排 Kinsoku 避头尾 + 引号视觉映射 + 行盒精确度量。
   * 只在章节重建时执行一次；纯 CSS 增删 span，不移动字符偏移。
   */
  _postRender({ chapter = this.chapterIndex, scope = null } = {}) {
    const root = scope || this.flow;
    if (!root) return;
    const isVert = this.settings.writingMode === 'vertical';
    let kinsoku = 0;
    let quotes = 0;
    if (isVert) {
      quotes = applyVerticalQuoteMap(root);
      kinsoku = applyKinsokuDeep(root, { writingMode: 'vertical' });
    } else if (this.settings.kinsoku !== false) {
      kinsoku = applyKinsokuDeep(root, { writingMode: 'horizontal' });
    }
    this._postStats = { ...(this._postStats || {}), chapter, kinsoku, quotes, at: performance.now() };
    // 行盒度量放到下一帧，等字体/分栏稳定（不阻塞阅读）
    const runMeasure = () => {
      try {
        const metrics = measureLineBoxes(root, { writingMode: this.settings.writingMode });
        this.layoutDebug = {
          chapter,
          lines: metrics.lines,
          pitch: metrics.pitch,
          maxPitchDelta: metrics.maxPitchDelta,
          blocks: metrics.blocks.length,
          lineFit: this.lineFit || null,
          kinsoku,
          quotes,
          ruby: this.chapterCache.get(chapter)?.stats?.rubyCount || 0,
          notes: this.chapterCache.get(chapter)?.stats?.noteCount || 0,
          at: performance.now(),
        };
        window.__wk = window.__wk || {};
        window.__wk.layoutDebug = this.layoutDebug;
      } catch (err) {
        window.__wk = window.__wk || {};
        window.__wk.layoutDebugError = String(err?.message || err);
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(runMeasure);
    else setTimeout(runMeasure, 16);
  }

  /* ------------------------------------------------------------------ *
   * 连续滚动流（双向懒加载，spec 4.2-6）
   * ------------------------------------------------------------------ */

  _teardownStream() {
    this._streamGen = (this._streamGen || 0) + 1;
    this._streamBusy = false;
    this._streamBusyGen = null;
    if (this._streamObserver) {
      this._streamObserver.disconnect();
      this._streamObserver = null;
    }
    this.streamSegs = [];
    this.flow?.querySelectorAll('.r-stream-seg, .r-stream-sentinel').forEach((n) => n.remove());
  }

  _renderStream(safeIdx, data) {
    this.flow.innerHTML = `
      <div class="r-stream-sentinel r-stream-sentinel--top" data-stream-top="1"></div>
      <section class="r-stream-seg" data-ch="${safeIdx}" data-pidx-scope="1">
        ${this._chapterBodyHtml(safeIdx, data)}
      </section>
      <div class="r-stream-sentinel r-stream-sentinel--bottom" data-stream-bottom="1"></div>`;
    this.streamSegs = [{ index: safeIdx, el: this.flow.querySelector('.r-stream-seg') }];
    this._installStreamObserver();
  }

  _installStreamObserver() {
    if (typeof IntersectionObserver !== 'function' || this.settings.flow !== 'scrolled') return;
    const check = (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        if (entry.target.dataset.streamTop) this._streamPrepend().catch(() => {});
        if (entry.target.dataset.streamBottom) this._streamAppend().catch(() => {});
      }
    };
    this._streamObserver = new IntersectionObserver(check, {
      root: this.scroller,
      rootMargin: '420px 0px',
      threshold: 0,
    });
    this.flow.querySelectorAll('.r-stream-sentinel').forEach((n) => this._streamObserver.observe(n));
  }

  async _ensureStreamNeighbors() {
    if (this.settings.flow !== 'scrolled') return;
    if (this.chapters.length <= 1) return;
    // 预取/IO 可能同时触发：忙时重试，保证当前章两侧至少各有一个邻章
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await this._streamAppend().catch(() => false);
      await this._streamPrepend().catch(() => false);
      const hasPrev = this._streamFirst() < this.chapterIndex;
      const hasNext = this._streamLast() > this.chapterIndex;
      if (hasPrev && hasNext) return;
      if (this._streamBusy) await sleep(180 + attempt * 120);
      else await sleep(80);
    }
  }

  _streamFirst() {
    return this.streamSegs.length ? this.streamSegs[0].index : this.chapterIndex;
  }
  _streamLast() {
    return this.streamSegs.length ? this.streamSegs[this.streamSegs.length - 1].index : this.chapterIndex;
  }

  async _streamAppend() {
    if (this._streamBusy || this.settings.flow !== 'scrolled') return false;
    const last = this._streamLast();
    if (last >= this.chapters.length - 1) return false;
    const gen = this._streamGen || 0;
    this._streamBusy = true;
    this._streamBusyGen = gen;
    try {
      const idx = last + 1;
      const data = await this._loadChapterData(idx);
      // 章节已切换/流已重建：丢弃旧代际的追加，不能污染新流。
      if (gen !== (this._streamGen || 0)) return false;
      const sec = document.createElement('section');
      sec.className = 'r-stream-seg';
      sec.dataset.ch = String(idx);
      sec.dataset.pidxScope = '1';
      sec.innerHTML = this._chapterBodyHtml(idx, data);
      const bottom = this.flow.querySelector('[data-stream-bottom]');
      this.flow.insertBefore(sec, bottom || null);
      this.streamSegs.push({ index: idx, el: sec });
      this._postRender({ chapter: idx, scope: sec });
      this._paintHighlights();
      this._trimStream();
      return true;
    } finally {
      if (this._streamBusyGen === gen) {
        this._streamBusy = false;
        this._streamBusyGen = null;
      }
    }
  }

  async _streamPrepend() {
    if (this._streamBusy || this.settings.flow !== 'scrolled') return false;
    const first = this._streamFirst();
    if (first <= 0) return false;
    const gen = this._streamGen || 0;
    this._streamBusy = true;
    this._streamBusyGen = gen;
    try {
      const idx = first - 1;
      const data = await this._loadChapterData(idx);
      if (gen !== (this._streamGen || 0)) return false;
      const sec = document.createElement('section');
      sec.className = 'r-stream-seg';
      sec.dataset.ch = String(idx);
      sec.dataset.pidxScope = '1';
      sec.innerHTML = this._chapterBodyHtml(idx, data);
      const top = this.flow.querySelector('[data-stream-top]');
      const beforeH = this.flow.scrollHeight;
      const beforeW = this.flow.scrollWidth;
      this.flow.insertBefore(sec, top ? top.nextSibling : this.flow.firstChild);
      this.streamSegs.unshift({ index: idx, el: sec });
      this._postRender({ chapter: idx, scope: sec });
      this._paintHighlights();
      // 保持视口内容不跳：把新增高度/宽度补进滚动位置
      if (this.settings.writingMode === 'vertical') {
        this.scroller.scrollLeft -= this.flow.scrollWidth - beforeW;
      } else {
        this.scroller.scrollTop += this.flow.scrollHeight - beforeH;
      }
      this._trimStream();
      return true;
    } finally {
      if (this._streamBusyGen === gen) {
        this._streamBusy = false;
        this._streamBusyGen = null;
      }
    }
  }

  _trimStream(keep = 5) {
    if (!this.streamSegs.length) return;
    // 先按章序排序并去重（并发预排可能乱序），再只保留当前章 ±keep 内
    const sorted = [...this.streamSegs].sort((a, b) => a.index - b.index);
    const seen = new Set();
    const next = [];
    for (const seg of sorted) {
      if (seen.has(seg.index)) {
        seg.el.remove();
        continue;
      }
      seen.add(seg.index);
      if (Math.abs(seg.index - this.chapterIndex) > keep) {
        seg.el.remove();
        continue;
      }
      next.push(seg);
    }
    this.streamSegs = next;
  }

  /** 滚动时把 chapterIndex 同步到视口内的章节 section（按 offset 判断，避免光标采样踩到空章头） */
  _syncStreamChapter() {
    if (this.settings.flow !== 'scrolled' || !this.streamSegs.length) return;
    const isVert = this.settings.writingMode === 'vertical';
    const pos = isVert ? Math.abs(this.scroller.scrollLeft) + 8 : this.scroller.scrollTop + 8;
    let active = this.streamSegs[0].index;
    for (const seg of this.streamSegs) {
      const offset = isVert ? Math.abs(seg.el.offsetLeft || 0) : seg.el.offsetTop || 0;
      if (offset <= pos + 2) active = seg.index;
    }
    if (active !== this.chapterIndex) {
      this.chapterIndex = active;
      this.pageIndex = 0;
      this._syncStreamChapterAt = performance.now();
    }
  }

  /** 当前章节根（连续流里是 section，否则是 flow） */
  _activeRoot() {
    if (this.settings.flow === 'scrolled' && this.streamSegs.length) {
      return this.streamSegs.find((s) => s.index === this.chapterIndex)?.el || this.flow;
    }
    return this.flow;
  }

  /** 连续流调试快照（验收用） */
  streamDebug() {
    const isVert = this.settings.writingMode === 'vertical';
    return {
      chapterIndex: this.chapterIndex,
      scrollTop: this.scroller?.scrollTop || 0,
      scrollLeft: this.scroller?.scrollLeft || 0,
      scrollHeight: this.scroller?.scrollHeight || 0,
      segments: this.streamSegs.map((s) => ({
        index: s.index,
        offsetTop: s.el.offsetTop,
        offsetLeft: s.el.offsetLeft,
        height: s.el.offsetHeight,
        width: s.el.offsetWidth,
        vertical: isVert,
      })),
    };
  }

  _activeBlocks() {
    return [...this._activeRoot().querySelectorAll('[data-pidx]')];
  }

  /** 空闲时静默预加载相邻下一章/上一章进 chapterCache，翻章零等待 */
  async _prefetchNeighbors(safeIdx) {
    const idle =
      typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function'
        ? (fn) => window.requestIdleCallback(fn, { timeout: 600 })
        : (fn) => setTimeout(fn, 180);
    await new Promise((resolve) => {
      idle(() => resolve());
    });
    const jobs = [];
    if (safeIdx + 1 < this.chapters.length && !this.chapterCache.has(safeIdx + 1)) {
      jobs.push(this._loadChapterData(safeIdx + 1).catch(() => {}));
    }
    if (safeIdx - 1 >= 0 && !this.chapterCache.has(safeIdx - 1)) {
      jobs.push(this._loadChapterData(safeIdx - 1).catch(() => {}));
    }
    await Promise.all(jobs);
    return true;
  }

  canStepInChapter(dir) {
    if (this.settings.flow !== 'paginated') return false;
    const step = this.spreadPageCount > 1 ? this.spreadPageCount : 1;
    const next = this.pageIndex + dir * step;
    return next >= 0 && next < this.totalPages;
  }

  /** 跨章是否还有内容（跟手拖拽在章末/章首直接拉出邻章页） */
  canTurnAcross(dir) {
    if (this.settings.flow !== 'paginated') return false;
    return dir > 0 ? this.chapterIndex < this.chapters.length - 1 : this.chapterIndex > 0;
  }

  getFlowTransformForPage(targetPageIdx) {
    let p = Math.max(0, Math.min(this.totalPages - 1, targetPageIdx));
    const isVert = this.settings.writingMode === 'vertical';
    if (!isVert && this._spreadActive && this.spreadPageCount > 1) {
      // 跟手预览传入的是 pageIndex±1：向前取偶到下一屏、向后取偶到上一屏
      const forward = targetPageIdx >= this.pageIndex;
      p = (forward ? Math.ceil(p / 2) : Math.floor(p / 2)) * 2;
      p = Math.max(0, Math.min(this.totalPages - 2, p));
    }
    return isVert ? `translate3d(${p * this.pageAdvance}px, 0, 0)` : `translate3d(${-p * this.pageAdvance}px, 0, 0)`;
  }

  goToPage(pageIdx) {
    this.pageIndex = this._snapPageIndex(pageIdx);
    this._measurePages();
    this.onUpdate?.(this.getMetrics());
  }

  async stepPage(dir) {
    if (this.settings.flow === 'scrolled') {
      const isVert = this.settings.writingMode === 'vertical';
      if (isVert) {
        const step = Math.round((this.scroller.clientWidth || 340) * 0.85);
        this.scroller.scrollBy({ left: -dir * step, behavior: 'smooth' });
      } else {
        const step = Math.round((this.scroller.clientHeight || 680) * 0.85);
        this.scroller.scrollBy({ top: dir * step, behavior: 'smooth' });
      }
      return { moved: true, crossed: false };
    }

    // 双页对开时一次翻 2 页（一屏），pageIndex 始终是屏首页（偶数）
    const step = this.spreadPageCount > 1 ? this.spreadPageCount : 1;
    const nextP = this.pageIndex + dir * step;
    if (nextP >= 0 && nextP < this.totalPages) {
      this.goToPage(nextP);
      return { moved: true, crossed: false };
    }
    if (dir > 0 && this.chapterIndex < this.chapters.length - 1) {
      await this.openChapter(this.chapterIndex + 1, 0);
      return { moved: true, crossed: true };
    }
    if (dir < 0 && this.chapterIndex > 0) {
      await this.openChapter(this.chapterIndex - 1, 'end');
      return { moved: true, crossed: true };
    }
    return { moved: false, crossed: false };
  }

  /* ------------------------------------------------------------------ *
   * 跨章三槽预渲染页轨（prevLeaf / curLeaf / nextLeaf）
   * ------------------------------------------------------------------ */

  /** 章节打开后异步预排相邻章首页/末页，跨章拖拽时立刻能拉出对方页面 */
  _refreshNeighborPreviews(safeIdx) {
    this._neighborPreview.clear();
    const seq = ++this._previewSeq;
    const build = async (dir) => {
      const idx = safeIdx + dir;
      if (idx < 0 || idx >= this.chapters.length) return;
      try {
        const data = await this._loadChapterData(idx);
        if (seq !== this._previewSeq || this.chapterIndex !== safeIdx) return;
        const layer = this._buildPreviewLayer(idx, data, dir > 0 ? 0 : 'end');
        if (layer) this._neighborPreview.set(dir, { idx, layer, at: performance.now() });
      } catch {
        /* 预排失败不影响翻页 */
      }
    };
    const idle =
      typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function'
        ? (fn) => window.requestIdleCallback(fn, { timeout: 450 })
        : (fn) => setTimeout(fn, 120);
    idle(() => {
      build(1);
      build(-1);
    });
  }

  /** 是否有可用的相邻章预览（供跟手拖拽判断 canTurn） */
  hasNeighborPreview(dir) {
    const hit = this._neighborPreview.get(dir);
    if (!hit) return false;
    if (dir > 0) return hit.idx === this.chapterIndex + 1;
    return hit.idx === this.chapterIndex - 1;
  }

  /** 取相邻章预览层（每次给一份克隆，动画器可以随意改样式） */
  getNeighborPreview(dir) {
    if (!this.hasNeighborPreview(dir)) return null;
    const hit = this._neighborPreview.get(dir);
    const clone = hit.layer.cloneNode(true);
    clone.classList.add('turn-layer--neighbor');
    return { idx: hit.idx, el: clone };
  }

  /**
   * 构建目标章某页的离屏预览层：
   *  - target 0 / 'end' / { within: 0..1 }
   * 返回可直接插入 host 的 .turn-layer 元素（内部 flow 已平移到目标页）。
   */
  _buildPreviewLayer(chapterIdx, data, target = 0) {
    if (!this.scroller || !this.flow) return null;
    const layer = document.createElement('div');
    layer.className = 'turn-layer turn-layer--preview-ghost';
    layer.setAttribute('aria-hidden', 'true');
    layer.style.background = getComputedStyle(this.scroller).backgroundColor || 'var(--paper)';
    const scroller = document.createElement('div');
    scroller.className = this.scroller.className;
    scroller.style.cssText = this.scroller.style.cssText;
    scroller.style.transform = '';
    const flow = this.flow.cloneNode(false);
    flow.innerHTML = this._chapterBodyHtml(chapterIdx, data);
    scroller.appendChild(flow);
    layer.appendChild(scroller);

    // 临时挂到 host 里测量（不可见，不影响阅读）
    layer.style.visibility = 'hidden';
    layer.style.zIndex = '-1';
    this.host.appendChild(layer);
    try {
      const isVert = this.settings.writingMode === 'vertical';
      const totalPages = this._measureDetachedFlow(flow, isVert);
      let page = 0;
      if (target === 'end') {
        page = this._spreadActive ? Math.max(0, totalPages - 2) : Math.max(0, totalPages - 1);
      } else if (typeof target === 'object' && target) {
        const anchor = data.progress.anchor(Math.max(0, Math.min(1, Number(target.within) || 0)));
        const block = flow.querySelector(`[data-pidx="${anchor.paragraphIndex}"]`);
        page = block
          ? pageForPoint(
              { ...this, flow, settings: this.settings, host: this.host, pageAdvance: this.pageAdvance },
              block,
              0
            )
          : 0;
        if (this._spreadActive) page = Math.min(page, Math.max(0, totalPages - 2));
      }
      if (this._spreadActive) page = Math.floor(page / 2) * 2;
      flow.style.transform = isVert
        ? `translate3d(${page * this.pageAdvance}px, 0, 0)`
        : `translate3d(${-page * this.pageAdvance}px, 0, 0)`;
      layer.dataset.chapter = String(chapterIdx);
      layer.dataset.page = String(page);
      layer.dataset.totalPages = String(totalPages);
      return layer;
    } finally {
      layer.remove();
    }
  }

  _measureDetachedFlow(flow, isVert) {
    const sw = flow.scrollWidth;
    const sh = flow.scrollHeight;
    if (isVert) {
      const padX = parseFloat(getComputedStyle(flow).paddingLeft) + parseFloat(getComputedStyle(flow).paddingRight);
      const span = Math.max(this.pageAdvance, sw - padX);
      return Math.max(1, Math.ceil((span - 2) / Math.max(1, this.pageAdvance)));
    }
    let maxRight = sw;
    const blocks = [...flow.querySelectorAll('[data-pidx]')].slice(-4);
    const flowRect = flow.getBoundingClientRect();
    for (const b of blocks) {
      const r = b.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) maxRight = Math.max(maxRight, r.right - flowRect.left);
    }
    const pages = Math.max(
      1,
      Math.ceil(Math.max(1, sw - 4) / Math.max(1, this.pageAdvance)),
      Math.ceil(Math.max(1, maxRight - 2) / Math.max(1, this.pageAdvance))
    );
    return this._spreadActive ? pages + (pages % 2) : pages;
  }

  /** 本章目标页号（0-based，双页自动取屏首偶数） */
  pageForChapterFraction(chapterIdx, within) {
    const data = this.chapterCache.get(chapterIdx);
    if (!data || !this.flow) return 0;
    const anchor = data.progress.anchor(Math.max(0, Math.min(1, Number(within) || 0)));
    const root = chapterIdx === this.chapterIndex ? this._activeRoot() : this.flow;
    const block = root.querySelector(`[data-pidx="${anchor.paragraphIndex}"]`);
    if (!block) return 0;
    let page = pageForPoint(this, block, 0);
    page = this._snapPageIndex(page);
    return page;
  }

  /** 500 格 scrub 预览：同章直接平移当前 flow；跨章构建 ghost 层（实时预览目标章） */
  async scrubPreview(chapterIdx, within) {
    if (this.settings.flow !== 'paginated') return { kind: 'none' };
    const frac = Math.max(0, Math.min(1, Number(within) || 0));
    if (chapterIdx === this.chapterIndex) {
      const data = await this._loadChapterData(chapterIdx);
      const anchor = data.progress.anchor(frac);
      const block = this._activeRoot().querySelector(`[data-pidx="${anchor.paragraphIndex}"]`);
      let page = block ? pageForPoint(this, block, 0) : 0;
      page = this._snapPageIndex(page);
      if (this._scrubSavedTransform == null) this._scrubSavedTransform = this.flow.style.transform;
      this.flow.style.transform = this.getFlowTransformForPage(page);
      this.clearScrubGhost();
      return { kind: 'same', page, totalPages: this.totalPages, chapterIndex: chapterIdx };
    }
    this._restoreScrubTransform();
    const data = await this._loadChapterData(chapterIdx);
    const layer = this._buildPreviewLayer(chapterIdx, data, { within: frac });
    if (!layer) return { kind: 'none' };
    this.clearScrubGhost();
    layer.classList.add('r-scrub-ghost');
    layer.style.visibility = 'visible';
    layer.style.zIndex = '6';
    layer.style.opacity = '0.965';
    this.host.appendChild(layer);
    this._scrubGhost = layer;
    return {
      kind: 'ghost',
      page: Number(layer.dataset.page) || 0,
      totalPages: Number(layer.dataset.totalPages) || 1,
      chapterIndex: chapterIdx,
      chapterLabel: this.chapters[chapterIdx]?.label || '',
      element: layer,
    };
  }

  _restoreScrubTransform() {
    if (this._scrubSavedTransform != null && this.flow) {
      this.flow.style.transform = this._scrubSavedTransform;
      this._scrubSavedTransform = null;
    }
  }

  clearScrubGhost() {
    this._scrubGhost?.remove();
    this._scrubGhost = null;
  }

  clearScrubPreview() {
    this.clearScrubGhost();
    this._restoreScrubTransform();
  }

  /** 供 500 格滑块的 change 使用：把章节内比例换算成四元组锚点 */
  async chapterFractionAnchor(chapterIdx, within) {
    const data = await this._loadChapterData(chapterIdx);
    const frac = Math.max(0, Math.min(1, Number(within) || 0));
    const a = data.progress.anchor(frac);
    const textOffset = Math.round((a.paragraphFraction || 0) * (data.paragraphs[a.paragraphIndex]?.text?.length || 1));
    return {
      chapterIndex: chapterIdx,
      paragraphIndex: a.paragraphIndex,
      textOffset,
      paragraphFraction: a.paragraphFraction || 0,
      sourceFraction: frac,
    };
  }

  /** 采集当前视口左上（或竖排右上）首字符的逻辑坐标四元组 */
  captureAnchor() {
    const chData = this.chapterCache.get(this.chapterIndex);
    const ch = this.chapters[this.chapterIndex];
    const root = this._activeRoot();
    const blocks = this._activeBlocks();
    const hostRect = this.host.getBoundingClientRect();
    const viewRect = (this.scroller || this.host).getBoundingClientRect();
    const isVert = this.settings.writingMode === 'vertical';
    const isPaginated = this.settings.flow === 'paginated';
    const padL = Number(this.settings.marginL ?? 26);
    const padR = Number(this.settings.marginR ?? 26);
    const padT = Number(this.settings.marginT ?? 8);

    let paragraphIndex = 0;
    let textOffset = 0;
    let paragraphFraction = 0;

    // 优先用 caretRangeFromPoint 采样内容视口首文字节点（桌面端居中 .r-scroller 须以 viewRect 为准）
    const sampleX = isVert
      ? viewRect.right - 16
      : isPaginated
        ? viewRect.left + 16
        : Math.max(viewRect.left + 16, hostRect.left + padL + 12);
    const sampleY = Math.max(viewRect.top + 16, hostRect.top + padT + 14);
    let hitBlock = null;

    let range = document.caretRangeFromPoint?.(sampleX, sampleY) || null;
    if (!range && typeof document.caretPositionFromPoint === 'function') {
      try {
        const pos = document.caretPositionFromPoint(sampleX, sampleY);
        if (pos?.offsetNode) range = { startContainer: pos.offsetNode, startOffset: pos.offset || 0 };
      } catch {}
    }
    if (range?.startContainer) {
      const parentBlock =
        range.startContainer.nodeType === 3
          ? range.startContainer.parentElement?.closest('[data-pidx]')
          : range.startContainer.closest?.('[data-pidx]');
      if (parentBlock && root.contains(parentBlock)) {
        hitBlock = parentBlock;
        paragraphIndex = Number(parentBlock.dataset.pidx);
        textOffset = this._offsetInBlock(parentBlock, range.startContainer, range.startOffset);
      }
    }

    if (!hitBlock && blocks.length) {
      for (const b of blocks) {
        const r = b.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const visible = isVert
          ? r.left <= viewRect.right - 2 && r.right >= viewRect.left + 2
          : isPaginated
            ? r.right > viewRect.left + 2 &&
              r.left < viewRect.right - 2 &&
              r.bottom > viewRect.top + 2 &&
              r.top < viewRect.bottom - 2
            : r.bottom >= viewRect.top + padT && r.top <= viewRect.bottom;
        if (visible) {
          hitBlock = b;
          paragraphIndex = Number(b.dataset.pidx);
          if (r.height > 0 && !isVert && !isPaginated && r.top < viewRect.top + padT) {
            paragraphFraction = Math.max(0, Math.min(1, (viewRect.top + padT - r.top) / r.height));
          }
          break;
        }
      }
    }

    const totalLen = Math.max(1, chData?.paragraphs[paragraphIndex]?.text?.length || 1);
    if (textOffset > 0 && paragraphFraction === 0) {
      paragraphFraction = Math.min(1, textOffset / totalLen);
    } else if (textOffset === 0 && paragraphFraction > 0) {
      textOffset = Math.round(paragraphFraction * totalLen);
    }

    const sourceFraction = chData ? chData.progress.fraction(paragraphIndex, paragraphFraction) : 0;

    return {
      chapterIndex: this.chapterIndex,
      chapterId: ch?.id || String(this.chapterIndex),
      chapterHref: ch?.href || '',
      chapterLabel: ch?.label || '',
      paragraphIndex,
      textOffset,
      paragraphFraction,
      sourceFraction,
      layout: `${this.settings.writingMode}:${this.settings.flow}`,
    };
  }

  /** 只遍历正文文本节点（跳过 ruby 注音 rt/rp/rtc），保证与段落纯文本偏移一致 */
  _textWalker(block) {
    return document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (parent && parent.closest('rt, rp, rtc')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
  }

  _offsetInBlock(block, node, offsetInNode) {
    let acc = 0;
    const walker = this._textWalker(block);
    while (walker.nextNode()) {
      const cur = walker.currentNode;
      if (cur === node) return acc + offsetInNode;
      acc += cur.nodeValue?.length || 0;
    }
    return acc;
  }

  /** 按字符权重四元组精准恢复阅读位置 */
  async restoreAnchor(anchor) {
    if (!anchor) return;
    const chData = this.chapterCache.get(this.chapterIndex);
    const root = this._activeRoot();
    let pIdx = Number(anchor.paragraphIndex || 0);
    let tOff = Number(anchor.textOffset || 0);

    if (chData && (!root.querySelector(`[data-pidx="${pIdx}"]`) || pIdx >= chData.paragraphs.length)) {
      const fallback = chData.progress.anchor(anchor.sourceFraction || 0);
      pIdx = fallback.paragraphIndex;
      tOff = Math.round(fallback.paragraphFraction * (chData.paragraphs[pIdx]?.text?.length || 1));
    }

    const el = root.querySelector(`[data-pidx="${pIdx}"]`);
    if (!el) return;

    const charRect = this._rectForCharOffset(el, tOff) || el.getBoundingClientRect();
    const hostRect = this.host.getBoundingClientRect();
    const flowRect = this.flow.getBoundingClientRect();
    const isVert = this.settings.writingMode === 'vertical';

    if (this.settings.flow === 'paginated') {
      if (!isVert) {
        const dx = charRect.left - flowRect.left;
        const page = Math.max(0, Math.min(this.totalPages - 1, Math.floor((dx + 2) / Math.max(1, this.pageAdvance))));
        this.goToPage(page);
      } else {
        const dxFromRight = flowRect.right - charRect.right;
        const padRight = parseFloat(getComputedStyle(this.flow).paddingRight) || 26;
        const adj = Math.max(0, dxFromRight - padRight);
        const page = Math.max(0, Math.min(this.totalPages - 1, Math.floor((adj + 2) / Math.max(1, this.pageAdvance))));
        this.goToPage(page);
      }
    } else if (!isVert) {
      const viewRect = (this.scroller || this.host).getBoundingClientRect();
      const padT = Number(this.settings.marginT ?? 8);
      this.scroller.scrollTop += charRect.top - (viewRect.top + padT);
      this._updateScrollMetrics();
    } else {
      const padR = Number(this.settings.marginR ?? 26);
      this.scroller.scrollLeft += charRect.right - (hostRect.right - padR);
      this._updateScrollMetrics();
    }
  }

  _rectForCharOffset(block, targetOffset) {
    const walker = this._textWalker(block);
    let acc = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const len = node.nodeValue?.length || 0;
      if (acc + len >= targetOffset) {
        const range = document.createRange();
        const local = Math.max(0, Math.min(len, targetOffset - acc));
        range.setStart(node, local);
        range.setEnd(node, Math.min(len, local + 1));
        const r = range.getBoundingClientRect();
        if (r.width || r.height) return r;
      }
      acc += len;
    }
    return null;
  }

  getMetrics() {
    const ch = this.chapters[this.chapterIndex];
    const totalCh = Math.max(1, this.chapters.length);
    let within;
    if (this.settings.flow === 'scrolled') {
      const seg = this.streamSegs?.find((s) => s.index === this.chapterIndex);
      if (seg) {
        const isVert = this.settings.writingMode === 'vertical';
        const pos = isVert ? Math.abs(this.scroller.scrollLeft) : this.scroller.scrollTop;
        const viewport = isVert ? this.scroller.clientWidth : this.scroller.clientHeight;
        const maxScroll = isVert ? this.scroller.scrollWidth : this.scroller.scrollHeight;
        const base = isVert ? Math.abs(seg.el.offsetLeft) : seg.el.offsetTop;
        const span = isVert ? seg.el.offsetWidth : seg.el.offsetHeight;
        const atEnd = maxScroll > 0 && pos + viewport >= maxScroll - 2;
        if (atEnd && this.chapterIndex >= totalCh - 1) {
          within = 1;
        } else {
          const effSpan = Math.max(1, span - (this.chapterIndex >= totalCh - 1 ? viewport : 0));
          within = Math.max(0, Math.min(1, (pos - base) / effSpan));
        }
      } else {
        within = this.scrollProgress;
      }
    } else {
      within = (this.pageIndex + 1) / Math.max(1, this.totalPages);
    }
    const overall = (this.chapterIndex + within) / totalCh;
    const displayedPage = this.settings.flow === 'scrolled' ? 1 : this.pageIndex + 1;
    const displayedTotal = this.settings.flow === 'scrolled' ? 1 : this.totalPages;
    return {
      chapterIndex: this.chapterIndex,
      totalChapters: totalCh,
      chapterLabel: ch?.label || `第 ${this.chapterIndex + 1} 章`,
      chapterHref: ch?.href || '',
      page: displayedPage,
      totalPages: displayedTotal,
      percent: Math.max(0, Math.min(1, overall)),
      chapterPercent: Math.max(0, Math.min(1, within)),
      chapterPage: displayedPage,
      chapterTotalPages: displayedTotal,
      spread: this._spreadActive === true,
      anchor: this.captureAnchor(),
    };
  }

  async searchInBook(keyword) {
    const q = (keyword || '').trim().toLowerCase();
    if (!q) return [];
    const results = [];
    for (let i = 0; i < this.chapters.length; i += 1) {
      const data = await this._loadChapterData(i);
      data.paragraphs.forEach((p, pIdx) => {
        const lower = (p.text || '').toLowerCase();
        const pos = lower.indexOf(q);
        if (pos >= 0 && results.length < 60) {
          const start = Math.max(0, pos - 16);
          const snippet = p.text.slice(start, start + 56);
          results.push({
            chapterIndex: i,
            chapterLabel: this.chapters[i].label,
            paragraphIndex: pIdx,
            textOffset: pos,
            snippet,
          });
        }
      });
      if (results.length >= 60) break;
    }
    return results;
  }

  _esc(s = '') {
    return String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  }
}
