// Reader dictionary lookup UI (StarDict/MDict/MOBI sanitization, import manager, and related entries).
import { haptics } from '../haptics.js';

export function createDictionaryUiModule(ctx) {
  const { b1, toast, closeSheets, toggleChrome, getEngine, readJsonSafe, writeJsonSafe } = ctx;
  const $ = (s) => document.querySelector(s);
  const esc = (s = '') =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  /* ==========================================================================
   B-1 功能 4：划词查词 —— 接 B-2 契约
   window.wkDictionary.lookup(text) -> { ok, results: [{ dict, word, definition }] }
   window.wkDictionary.list()      -> [{ id, name, wordCount, size, enabled }]（空数组=未装词库）
   window.wkDictionary.hasDicts    -> boolean
   window.wkDictionary.importFiles(files) -> Promise
   ========================================================================== */

  /**
   * P1-02：两处词典导入 accept 统一补全（StarDict + MDict + Kindle MOBI）。
   * dictionary.js 已能解析这些格式；此前只是 input accept 把它们挡在门外。
   */
  const DICT_ACCEPT = '.ifo,.idx,.dict,.dict.dz,.syn,.dz,.zip,.tar.gz,.tgz,.mdx,.mdd,.mobi,.prc,.azw';
  const DICT_YOUDAO_BASE = 'https://dict.youdao.com/result?word=';
  const dictState = {
    open: false,
    overlay: null,
    api: null,
    query: '',
    results: [],
    activeDict: '',
    phase: 'idle', // idle | loading | results | empty | no-dict | module-missing | error | importing
    error: '',
    note: '',
    inventory: null,
    importResult: null,
    importError: '',
    previousFocus: null,
    lookupCount: 0,
  };

  function isDictionaryOpen() {
    return !!(dictState.open && dictState.overlay && dictState.overlay.isConnected);
  }

  function dictionarySnapshot() {
    return {
      open: dictState.open,
      query: dictState.query,
      phase: dictState.phase,
      error: dictState.error,
      note: dictState.note,
      results: dictState.results.map((row) => ({
        dict: row.dict,
        word: row.word,
        definitionLength: String(row.definition || '').length,
        definition: String(row.definition || '').slice(0, 160),
        hasHtml: !!row.html,
        imageCount: Array.isArray(row.images) ? row.images.length : 0,
        related: Array.isArray(row.related) ? row.related.slice(0, 12) : [],
        resourceWarning: row.resourceWarning === true,
      })),
      dicts: dictState.inventory?.list?.map((d) => ({ id: d.id, name: d.name })) || [],
      activeDict: dictState.activeDict,
      importResult: dictState.importResult,
      importError: dictState.importError,
      lookupCount: dictState.lookupCount,
    };
  }

  function publishDictState() {
    b1.dict = dictionarySnapshot();
    b1.dictState = () => dictionarySnapshot();
  }

  function ensureDictionaryDom() {
    if (dictState.overlay) return dictState;
    const overlay = document.createElement('div');
    overlay.className = 'r-dict';
    overlay.id = 'dictOverlay';
    overlay.hidden = true;
    overlay.innerHTML = `
    <div class="r-dict__panel" role="dialog" aria-modal="true" aria-label="查词">
      <header class="r-dict__head">
        <div>
          <p class="archive-code" style="margin:0;">DICTIONARY / LOOKUP</p>
          <h2 id="dictHeading">查词</h2>
        </div>
        <button type="button" class="r-chip-btn" id="dictCloseBtn">关闭</button>
      </header>
      <div class="r-dict__body" id="dictBody"></div>
    </div>`;
    document.body.appendChild(overlay);
    dictState.overlay = overlay;
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeDictionaryPanel();
    });
    overlay.querySelector('#dictCloseBtn').addEventListener('click', () => closeDictionaryPanel());
    overlay.querySelector('#dictBody').addEventListener('click', (e) => {
      const jump = e.target.closest('[data-entry], [data-dict-related]');
      if (jump) {
        e.preventDefault();
        const word = jump.dataset.entry || jump.dataset.dictRelated || '';
        if (word.trim()) lookupDictionaryWord(word);
        return;
      }
      if (e.target.closest('[data-dict-retry]')) {
        void runDictionaryLookup(dictState.query, { fresh: true });
        return;
      }
      const toggle = e.target.closest('[data-dict-enable]');
      if (toggle) {
        const api = dictState.api;
        const id = toggle.dataset.dictEnable;
        const next = toggle.dataset.dictEnableTo === 'true';
        if (api && typeof api.setEnabled === 'function') {
          toggle.disabled = true;
          Promise.resolve(api.setEnabled(id, next))
            .then(async () => {
              dictState.inventory = await dictionaryInventory(api);
              await runDictionaryLookup(dictState.query);
            })
            .catch((err) => {
              dictState.error = String(err?.message || err);
              renderDictionaryBody();
              publishDictState();
            });
        }
        return;
      }
      const tab = e.target.closest('[data-dict-tab]');
      if (tab) {
        dictState.activeDict = tab.dataset.dictTab;
        renderDictionaryBody();
      }
    });
    overlay.querySelector('#dictBody').addEventListener('change', (e) => {
      if (!e.target.closest('[data-dict-file]')) return;
      const files = [...(e.target.files || [])];
      void importDictionaryFiles(files);
    });
    return dictState;
  }

  function closeDictionaryPanel() {
    if (!dictState.overlay) return;
    dictState.open = false;
    dictState.overlay.hidden = true;
    const focus = dictState.previousFocus;
    dictState.previousFocus = null;
    try {
      if (focus && focus.isConnected && typeof focus.focus === 'function') focus.focus({ preventScroll: true });
    } catch {}
    publishDictState();
  }

  function openDictionaryPanel(text) {
    const query = String(text || '')
      .trim()
      .slice(0, 120);
    if (!query) {
      toast('请先划选要查的词');
      return;
    }
    ensureDictionaryDom();
    dictState.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dictState.open = true;
    dictState.overlay.hidden = false;
    dictState.query = query;
    dictState.phase = 'loading';
    dictState.results = [];
    dictState.activeDict = '';
    dictState.error = '';
    dictState.note = '';
    dictState.overlay.querySelector('#dictHeading').textContent = query;
    renderDictionaryBody();
    publishDictState();
    void runDictionaryLookup(query);
  }

  async function resolveDictionaryApi(force = false) {
    if (!force && window.wkDictionary && typeof window.wkDictionary.lookup === 'function') return window.wkDictionary;
    try {
      const mod = await import('/js/dictionary.js');
      const api = window.wkDictionary || mod?.default || mod;
      if (!api || typeof api.lookup !== 'function') return null;
      if (api.ready && typeof api.ready.then === 'function') {
        await Promise.race([api.ready.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2500))]);
      }
      return api;
    } catch (err) {
      dictState.error = String(err?.message || err);
      return null;
    }
  }

  async function dictionaryInventory(api) {
    if (!api) return { known: false, list: [], hasDicts: false };
    try {
      if (typeof api.list === 'function') {
        const list = await api.list();
        if (Array.isArray(list)) {
          return { known: true, list, hasDicts: list.length > 0 };
        }
      }
    } catch {}
    let has = false;
    if (typeof api.hasDicts === 'function') {
      try {
        has = !!api.hasDicts();
      } catch {}
    } else if (typeof api.hasDicts === 'boolean') {
      has = api.hasDicts;
    }
    return { known: true, list: has ? [{ id: 'dict', name: '已安装词典', enabled: true }] : [], hasDicts: has };
  }

  /** P1-02：点击 MDict `entry://` 内链 / 相关词条 → 在当前抽屉内换词查询。 */
  function lookupDictionaryWord(word) {
    const next = String(word || '').trim();
    if (!next) return;
    ensureDictionaryDom();
    dictState.open = true;
    dictState.overlay.hidden = false;
    dictState.query = next;
    dictState.activeDict = '';
    dictState.phase = 'loading';
    dictState.results = [];
    dictState.error = '';
    const heading = dictState.overlay.querySelector('#dictHeading');
    if (heading) heading.textContent = next;
    renderDictionaryBody();
    publishDictState();
    void runDictionaryLookup(next);
  }

  async function runDictionaryLookup(query, { fresh = false } = {}) {
    const text = String(query || '').trim();
    if (!text) return;
    dictState.query = text;
    dictState.phase = 'loading';
    dictState.error = '';
    renderDictionaryBody();
    publishDictState();
    const api = await resolveDictionaryApi(fresh);
    if (!api) {
      dictState.api = null;
      dictState.phase = 'module-missing';
      renderDictionaryBody();
      publishDictState();
      return;
    }
    dictState.api = api;
    dictState.inventory = await dictionaryInventory(api);
    // 完全没有词库：直接进入导入态，不先跑一遍必然失败的 lookup
    if (dictState.inventory.known && !dictState.inventory.hasDicts) {
      dictState.phase = 'no-dict';
      dictState.results = [];
      renderDictionaryBody();
      publishDictState();
      return;
    }
    const enabled = (dictState.inventory.list || []).filter((d) => d.enabled !== false);
    if (dictState.inventory.known && dictState.inventory.hasDicts && enabled.length === 0) {
      dictState.phase = 'disabled';
      dictState.results = [];
      renderDictionaryBody();
      publishDictState();
      return;
    }
    try {
      const response = await api.lookup(text, { limit: 12 });
      dictState.lookupCount += 1;
      const results = Array.isArray(response?.results) ? response.results : [];
      dictState.results = results
        .map((row) => ({
          dict: String(row?.dict || row?.dictionary || '本地词典'),
          word: String(row?.word || text),
          definition: String(row?.definition || ''),
          // P1-02：MDict/MOBI 富内容（清洗前原样保留，渲染时再消毒）。
          html: typeof row?.html === 'string' ? row.html : '',
          images: Array.isArray(row?.images) ? row.images.filter((img) => img && typeof img.dataUrl === 'string') : [],
          related: Array.isArray(row?.related) ? row.related.map(String).filter(Boolean).slice(0, 12) : [],
          resourceWarning: row?.resourceWarning === true,
        }))
        .filter((row) => row.definition.trim() || row.word.trim() || row.html.trim());
      if (dictState.results.length) {
        const names = [...new Set(dictState.results.map((row) => row.dict))];
        if (!names.includes(dictState.activeDict)) dictState.activeDict = names[0];
        dictState.phase = 'results';
      } else if (response && response.ok === false) {
        const message = String(response.error || '查词失败');
        if (message.includes('还没有导入')) dictState.phase = 'no-dict';
        else if (message.includes('还没有启用')) dictState.phase = 'disabled';
        else {
          dictState.phase = 'error';
          dictState.error = message;
        }
      } else {
        dictState.phase = 'empty';
      }
    } catch (err) {
      dictState.phase = 'error';
      dictState.error = String(err?.message || err);
    }
    renderDictionaryBody();
    publishDictState();
  }

  async function importDictionaryFiles(files) {
    if (!files?.length) return;
    const api = dictState.api || (await resolveDictionaryApi());
    if (!api || typeof api.importFiles !== 'function') {
      dictState.importError = '词典模块暂不可用，无法导入';
      renderDictionaryBody();
      publishDictState();
      return;
    }
    dictState.phase = 'importing';
    dictState.importError = '';
    dictState.importResult = null;
    dictState.note = `正在解析 ${files.length} 个文件…`;
    renderDictionaryBody();
    publishDictState();
    try {
      const result = (await api.importFiles(files)) || {};
      dictState.importResult = result;
      dictState.inventory = await dictionaryInventory(api);
      const added = Array.isArray(result.added) ? result.added : [];
      const errors = Array.isArray(result.errors) ? result.errors : [];
      if (added.length) {
        dictState.note = `已导入 ${added.join('、')}`;
        await runDictionaryLookup(dictState.query);
        return;
      }
      if (errors.length) {
        dictState.importError = errors.join('；');
      } else if (!dictState.inventory.hasDicts) {
        dictState.importError = '没有识别到可用词库：请确认同名 .ifo / .idx / .dict（或 .dict.dz）一并选择';
      }
    } catch (err) {
      dictState.importError = String(err?.message || err);
    }
    dictState.phase = dictState.inventory?.hasDicts ? 'empty' : 'no-dict';
    renderDictionaryBody();
    publishDictState();
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  }

  function dictNode(tag, className, textValue) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (textValue != null) el.textContent = String(textValue);
    return el;
  }

  function dictImportButton() {
    const label = dictNode('label', 'r-dict__import-btn', '＋ 导入词库');
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    input.accept = DICT_ACCEPT;
    input.dataset.dictFile = '';
    label.appendChild(input);
    return label;
  }

  function dictManager() {
    const list = dictState.inventory?.list || [];
    const wrap = dictNode('div', 'r-dict__manager');
    if (!list.length) return wrap;
    wrap.appendChild(dictNode('p', 'archive-code', 'LEXICON / MANAGER'));
    list.forEach((item) => {
      const row = dictNode('div', 'r-dict__dict-row');
      const info = dictNode('div', 'r-dict__dict-info');
      info.appendChild(dictNode('strong', '', item.name || item.id || '未命名词典'));
      const words = Number(item.wordCount) || 0;
      const bytes = Number(item.size) || 0;
      const sizeText =
        bytes >= 1048576
          ? `${(bytes / 1048576).toFixed(1)} MB`
          : bytes
            ? `${Math.max(1, Math.round(bytes / 1024))} KB`
            : '大小未知';
      info.appendChild(
        dictNode(
          'span',
          'r-dict__dict-meta',
          `${words} 词 · ${sizeText} · ${item.enabled === false ? '已停用' : '已启用'}`
        )
      );
      row.appendChild(info);
      const btn = dictNode('button', 'r-chip-btn', item.enabled === false ? '启用' : '停用');
      btn.type = 'button';
      btn.dataset.dictEnable = item.id;
      btn.dataset.dictEnableTo = item.enabled === false ? 'true' : 'false';
      row.appendChild(btn);
      wrap.appendChild(row);
    });
    return wrap;
  }

  function dictStatus(host, code, title, lines = [], actions = []) {
    const wrap = dictNode('div', 'r-dict__status');
    const codeEl = dictNode('p', 'archive-code', code);
    codeEl.style.margin = '0';
    wrap.appendChild(codeEl);
    wrap.appendChild(dictNode('h3', '', title));
    lines.forEach((line) => {
      if (!line) return;
      const value = typeof line === 'string' ? line : line.text;
      const cls = typeof line === 'string' ? '' : line.cls || '';
      const p = dictNode('p', cls, value);
      wrap.appendChild(p);
    });
    actions.forEach((node) => {
      if (node) wrap.appendChild(node);
    });
    host.appendChild(wrap);
    return wrap;
  }

  /* ---------- P1-02：MDict/MOBI 富内容（白名单清洗 + 图片 + entry:// 内链） ---------- */

  const DICT_HTML_TAGS = new Set([
    'p',
    'div',
    'span',
    'br',
    'b',
    'strong',
    'i',
    'em',
    'u',
    's',
    'sup',
    'sub',
    'small',
    'big',
    'mark',
    'ul',
    'ol',
    'li',
    'dl',
    'dt',
    'dd',
    'blockquote',
    'hr',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'table',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'td',
    'th',
    'caption',
    'a',
    'img',
    'ruby',
    'rt',
    'rp',
    'font',
    'section',
    'article',
    'pre',
    'code',
  ]);
  const DICT_HTML_ATTRS = {
    a: ['href', 'data-entry', 'title'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan'],
    font: ['color', 'size', 'face'],
    ruby: [],
    rt: [],
    rp: [],
  };

  function normalizeDictResourceKey(value) {
    return String(value == null ? '' : value)
      .replace(/\\/g, '/')
      .replace(/^\.?\//, '')
      .replace(/[?#].*$/, '')
      .trim()
      .toLowerCase();
  }

  const DICT_HTML_BANNED = new Set([
    'script',
    'style',
    'iframe',
    'object',
    'embed',
    'form',
    'noscript',
    'svg',
    'math',
    'link',
    'meta',
    'base',
    'template',
    'input',
    'button',
    'textarea',
    'select',
  ]);

  /** 严格白名单清洗：去 script/style/iframe/on*，img 只接受 .mdd 解出的 data:image。 */
  function sanitizeDictionaryHtml(html, images = []) {
    const template = document.createElement('template');
    template.innerHTML = String(html || '');
    const imageMap = new Map();
    (images || []).forEach((img) => {
      if (!img || typeof img.dataUrl !== 'string' || !/^data:image\//i.test(img.dataUrl)) return;
      const key = normalizeDictResourceKey(img.key);
      if (key) imageMap.set(key, img.dataUrl);
      const base = key.split('/').pop();
      if (base && !imageMap.has(base)) imageMap.set(base, img.dataUrl);
    });
    const elements = [...template.content.querySelectorAll('*')];
    for (const el of elements) {
      if (!el.parentNode) continue;
      const tag = el.tagName.toLowerCase();
      if (DICT_HTML_BANNED.has(tag)) {
        el.remove();
        continue;
      }
      if (!DICT_HTML_TAGS.has(tag)) {
        // 未知标签展开为子节点（保留可见文字与内部白名单标签），不把 script/style 带进 DOM。
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
        continue;
      }
      const allowed = new Set(DICT_HTML_ATTRS[tag] || []);
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        if (!allowed.has(name) || name.startsWith('on')) {
          el.removeAttribute(attr.name);
          continue;
        }
        const value = String(attr.value || '');
        if ((name === 'href' || name === 'src') && /^\s*(javascript|vbscript|data:text\/html)/i.test(value)) {
          el.removeAttribute(attr.name);
        }
      }
      if (tag === 'img') {
        const source = normalizeDictResourceKey(el.getAttribute('src') || '');
        const base = source.split('/').pop();
        const dataUrl = imageMap.get(source) || (base ? imageMap.get(base) : '');
        if (!dataUrl) {
          // 图片缺失（没有同名 .mdd 或资源不存在）时不渲染破图，只保留 alt 文本。
          const alt = el.getAttribute('alt') || '';
          el.replaceWith(document.createTextNode(alt ? `[图片：${alt}]` : ''));
          continue;
        }
        el.setAttribute('src', dataUrl);
        el.setAttribute('loading', 'lazy');
        el.setAttribute('decoding', 'async');
        el.removeAttribute('width');
        el.removeAttribute('height');
      }
      if (tag === 'a') {
        if (el.hasAttribute('data-entry')) {
          el.setAttribute('href', '#');
          el.setAttribute('role', 'link');
          el.setAttribute('tabindex', '0');
        } else if (el.hasAttribute('href')) {
          const href = String(el.getAttribute('href') || '');
          if (/^https?:\/\//i.test(href)) {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
          } else if (!href.startsWith('#')) {
            el.removeAttribute('href');
          }
        }
      }
    }
    return template.content;
  }

  function dictionaryYoudaoLink(query) {
    const word = String(query || '').trim();
    const link = dictNode('a', 'r-dict__youdao', '在线有道词典查询');
    link.href = `${DICT_YOUDAO_BASE}${encodeURIComponent(word)}&lang=en`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = '离线词库无结果时使用在线有道词典';
    return link;
  }

  function dictionaryRelatedChips(row) {
    const related = Array.isArray(row.related) ? row.related.filter(Boolean).slice(0, 12) : [];
    if (!related.length) return null;
    const wrap = dictNode('div', 'r-dict__related');
    wrap.appendChild(dictNode('span', 'r-dict__related-label', '相关词条'));
    related.forEach((word) => {
      const chip = dictNode('button', 'r-dict__related-chip', word);
      chip.type = 'button';
      chip.dataset.dictRelated = word;
      wrap.appendChild(chip);
    });
    return wrap;
  }

  function renderDictionaryEntry(row) {
    const article = dictNode('article', 'r-dict__entry');
    article.appendChild(dictNode('h3', 'r-dict__word', row.word));
    if (row.html) {
      const rich = dictNode('div', 'r-dict__definition r-dict__rich');
      rich.appendChild(sanitizeDictionaryHtml(row.html, row.images));
      article.appendChild(rich);
    } else {
      article.appendChild(dictNode('p', 'r-dict__definition bm-card__quote', row.definition));
    }
    if (row.resourceWarning) {
      article.appendChild(dictNode('p', 'r-dict__hint', '该词条引用的图片/音频资源未在 .mdd 中找到，已省略破损资源。'));
    }
    const related = dictionaryRelatedChips(row);
    if (related) article.appendChild(related);
    return article;
  }

  function renderDictionaryBody() {
    const host = dictState.overlay?.querySelector('#dictBody');
    if (!host) return;
    host.replaceChildren();
    const query = dictState.query;
    const retryButton = () => {
      const btn = dictNode('button', 'r-chip-btn', '重试加载词典模块');
      btn.type = 'button';
      btn.dataset.dictRetry = '';
      return btn;
    };

    if (dictState.phase === 'loading') {
      const wrap = dictNode('div', 'r-dict__status');
      wrap.appendChild(dictNode('span', 'r-dict__spinner'));
      wrap.lastChild.setAttribute('aria-hidden', 'true');
      wrap.appendChild(dictNode('p', '', `正在查找「${query}」…`));
      host.appendChild(wrap);
      return;
    }
    if (dictState.phase === 'importing') {
      const wrap = dictNode('div', 'r-dict__status');
      const spinner = dictNode('span', 'r-dict__spinner');
      spinner.setAttribute('aria-hidden', 'true');
      wrap.append(spinner, dictNode('p', '', dictState.note || '正在导入词库…'));
      host.appendChild(wrap);
      return;
    }
    if (dictState.phase === 'module-missing') {
      dictStatus(
        host,
        'LEXICON / MODULE',
        '词典模块尚未就绪',
        [
          '没有加载到 /js/dictionary.js，词库功能暂不可用。安装词库模块后点下方按钮重试；选句仍可复制或加入摘录。',
          dictState.error ? { text: dictState.error, cls: 'r-dict__error' } : null,
        ],
        [retryButton(), dictionaryYoudaoLink(query)]
      );
      return;
    }
    if (dictState.phase === 'no-dict') {
      dictStatus(
        host,
        'LEXICON / EMPTY',
        '尚未安装词典',
        [
          `划词释义需要本地词库。导入后即可查「${query}」，词库只保存在这台设备上。`,
          '支持 StarDict（.ifo / .idx / .dict / .dict.dz）、MDict（.mdx + .mdd 图片资源）与 Kindle 词典（.mobi / .prc / .azw）；导入过程不联网。',
          dictState.importError ? { text: dictState.importError, cls: 'r-dict__error' } : null,
          dictState.note && !dictState.importError ? { text: dictState.note, cls: 'r-dict__hint' } : null,
        ],
        [dictImportButton(), dictManager(), dictionaryYoudaoLink(query)]
      );
      return;
    }
    if (dictState.phase === 'disabled') {
      dictStatus(
        host,
        'LEXICON / DISABLED',
        '词典全部停用',
        ['已安装的词典都被停用了，启用任意一本即可继续查词。'],
        [dictManager(), dictImportButton(), dictionaryYoudaoLink(query)]
      );
      return;
    }
    if (dictState.phase === 'error') {
      dictStatus(
        host,
        'LEXICON / ERROR',
        '查词失败',
        [{ text: dictState.error || '未知错误', cls: 'r-dict__error' }],
        [retryButton(), dictionaryYoudaoLink(query)]
      );
      return;
    }
    if (dictState.phase === 'empty') {
      dictStatus(
        host,
        'LEXICON / NO MATCH',
        `没有找到「${query}」`,
        [
          `已安装 ${dictState.inventory?.list?.length || 0} 本词典。可以换个词形（去掉标点或只选单字）再试，或导入更完整的词库。`,
        ],
        [dictImportButton(), dictManager(), dictionaryYoudaoLink(query)]
      );
      return;
    }
    // results：多词典切换 + 富内容（MDict/MOBI 的 html/images/related 经白名单清洗后 innerHTML 渲染）
    const dicts = [...new Set(dictState.results.map((row) => row.dict))];
    const active = dicts.includes(dictState.activeDict) ? dictState.activeDict : dicts[0];
    dictState.activeDict = active;
    const rows = dictState.results.filter((row) => row.dict === active);
    const tabs = dictNode('div', 'r-dict__tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '词典切换');
    dicts.forEach((name) => {
      const btn = dictNode('button', `r-dict__tab${name === active ? ' is-active' : ''}`, name);
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(name === active));
      btn.dataset.dictTab = name;
      tabs.appendChild(btn);
    });
    const entries = dictNode('div', 'r-dict__entries');
    rows.forEach((row) => entries.appendChild(renderDictionaryEntry(row)));
    host.append(tabs, entries, dictNode('p', 'r-dict__hint', `共 ${rows.length} 条释义 · ${active} · 本机词库`));
    const online = dictionaryYoudaoLink(query);
    online.classList.add('r-dict__youdao--footer');
    host.appendChild(online);
  }

  b1.openDictionary = openDictionaryPanel;
  b1.closeDictionary = closeDictionaryPanel;
  b1.dictionarySnapshot = dictionarySnapshot;
  publishDictState();

  return {
    isDictionaryOpen,
    openDictionaryPanel,
    closeDictionaryPanel,
    lookupDictionaryWord,
    dictionarySnapshot,
    publishDictState,
    dictState,
  };
}
