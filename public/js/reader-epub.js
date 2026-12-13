/**
 * reader-epub.js —— EPUB 结构化排版预处理（P3 / spec 4.2）
 *
 * 职责（对照原版 epub_rich_text.dart / epub_image_styles.dart /
 * reader_block_spacing.dart / reader_chapter_heading.dart）：
 *  1. 停止粗暴剥离原书 CSS：解析 <style>、外链样式表与内联 style，
 *     只保留 57 项布局白名单，按选择器特异性写回元素内联样式；
 *  2. <ruby>/<rb>/<rt>/<rtc> 拆成独立元数据 ReaderRuby(start,end,text)，
 *     段落纯文本绝不混入注音（复制 / 搜索 / TTS / 字数权重都干净）；
 *  3. epub:type / role 为 footnote/endnote/rearnote 的链接标记为脚注引用，
 *     抽取注释全文交给玻璃底部抽屉；正文只保留下划线节点；
 *  4. reader_block_spacing 的 margin 折叠 / padding 累加 / allowsIndent；
 *     水平竖直分隔线（hr / border）与强制换页（break-before/after）；
 *  5. 智能章节头判定：只比较标题是否与目录重复，绝不删段、绝不改偏移。
 *
 * 所有函数都是纯函数（只依赖传入的 Document / 字符串），方便在无头浏览器
 * 里用合成 HTML 直接单测。
 */

/** spec 4.2 的 57 项布局白名单（保持顺序稳定，便于验收核对） */
export const CSS_WHITELIST = [
  'text-align',
  'text-indent',
  'text-decoration',
  'text-decoration-line',
  'text-decoration-color',
  'text-decoration-style',
  'text-decoration-thickness',
  'text-underline-offset',
  'font-weight',
  'font-style',
  'font-size',
  'font-family',
  'font-variant',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'writing-mode',
  'text-orientation',
  'direction',
  'page-break-before',
  'page-break-after',
  'page-break-inside',
  'break-before',
  'break-after',
  'break-inside',
  'opacity',
  'width',
  'height',
  'max-width',
  'max-height',
  'min-width',
  'min-height',
  'display',
  'vertical-align',
  'white-space',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-width',
  'border-style',
  'border-color',
  'border-radius',
  'list-style-type',
  'list-style-position',
  'text-transform',
];

export const WHITELIST = new Set(CSS_WHITELIST);

/** 能安全保留的 display 取值（不允许 flex/grid 破坏分栏） */
const SAFE_DISPLAY = new Set([
  'block',
  'inline',
  'inline-block',
  'list-item',
  'table',
  'table-row',
  'table-cell',
  'table-row-group',
  'none',
  'contents',
]);

const UNSAFE_VALUE = /(url\s*\(|expression\s*\(|@import|javascript:|behavior\s*:|-moz-binding|position\s*:|float\s*:)/i;

/** 单个声明值消毒：拒绝外部资源 / 脚本 / 定位，限制极端尺寸 */
export function sanitizeCssValue(prop, rawValue) {
  let value = String(rawValue || '').trim();
  if (!value) return null;
  if (UNSAFE_VALUE.test(value)) return null;
  value = value.replace(/!important/gi, '').trim();
  if (prop === 'display') {
    return SAFE_DISPLAY.has(value.toLowerCase()) ? value.toLowerCase() : null;
  }
  if (/^(width|height|max-width|max-height|min-width|min-height)$/.test(prop)) {
    const m = value.match(/^(-?[\d.]+)(px|%|em|rem|vh|vw)?$/i);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = (m[2] || 'px').toLowerCase();
    if (unit === 'px' && Math.abs(n) > 2000) return null;
    if ((unit === '%' || unit === 'em' || unit === 'rem') && Math.abs(n) > 400) return null;
    return `${n}${unit}`;
  }
  if (
    /^(margin|padding|border|letter-spacing|word-spacing|text-indent|border-radius|text-underline-offset)/.test(prop)
  ) {
    const nums = value.match(/-?[\d.]+/g);
    if (!nums) return null;
    if (nums.some((n) => Math.abs(Number(n)) > 400)) return null;
  }
  if (prop === 'font-size') {
    const m = value.match(/^(-?[\d.]+)(px|%|em|rem|pt)?$/i);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0 || n > 200) return null;
  }
  if (/^(opacity)$/.test(prop)) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    value = String(Math.max(0, Math.min(1, n)));
  }
  return value;
}

/** 白名单过滤一段声明文本，返回 [[prop,value],…] */
export function sanitizeDeclarations(text) {
  const out = [];
  for (const chunk of String(text || '').split(';')) {
    const idx = chunk.indexOf(':');
    if (idx <= 0) continue;
    const prop = chunk.slice(0, idx).trim().toLowerCase();
    if (!prop || !WHITELIST.has(prop)) continue;
    const value = sanitizeCssValue(prop, chunk.slice(idx + 1));
    if (value == null) continue;
    out.push([prop, value]);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 选择器 / 样式表解析
 * ------------------------------------------------------------------ */

const SKIP_SELECTOR = /(::|:hover|:focus|:active|:visited|:link|:target|:before|:after|:first-letter|:first-line)/i;
const ALLOWED_PSEUDO =
  /:((first|last|only)-child|nth-child\([^)]*\)|nth-of-type\([^)]*\)|first-of-type|last-of-type|not\([^)]*\)|root)/gi;

function selectorSpecificity(selector) {
  const s = selector.replace(ALLOWED_PSEUDO, '');
  let ids = 0;
  let classes = 0;
  let tags = 0;
  const cleaned = s
    .replace(/#[\w-]+/g, () => {
      ids += 1;
      return '';
    })
    .replace(/\.[\w-]+/g, () => {
      classes += 1;
      return '';
    })
    .replace(/\[[^\]]*\]/g, () => {
      classes += 1;
      return '';
    })
    .replace(/:(?!not\()[a-z-]+(?:\([^)]*\))?/gi, () => {
      classes += 1;
      return '';
    });
  tags = (cleaned.match(/(^|[\s>+~])[a-zA-Z][\w-]*/g) || []).length;
  return ids * 100 + classes * 10 + tags;
}

function expandMedia(text) {
  // 把 @media 拍扁：命中的查询保留内部规则，不命中的整段丢弃。
  let out = '';
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf('@media', i);
    if (at < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, at);
    const open = text.indexOf('{', at);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === '{') depth += 1;
      else if (text[j] === '}') depth -= 1;
      j += 1;
    }
    const query = text.slice(at + 6, open).trim();
    const inner = text.slice(open + 1, j - 1);
    let match = true;
    try {
      match = !query || (typeof window !== 'undefined' && window.matchMedia(query).matches);
    } catch {
      match = false;
    }
    if (match) out += expandMedia(inner);
    i = j;
  }
  return out;
}

/**
 * 解析一段 CSS 文本为 [{ selector, decls, specificity, order }]。
 * 只处理普通规则；@font-face/@page/@import/@keyframes 直接跳过。
 */
export function parseStyleSheet(cssText) {
  const rules = [];
  if (!cssText) return rules;
  let text = String(cssText)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@charset[^;]*;/gi, '')
    .replace(/@import[^;]*;/gi, '');
  text = expandMedia(text)
    .replace(/@font-face\s*\{[^}]*\}/gi, '')
    .replace(/@page[^{]*\{[^}]*\}/gi, '')
    .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/gi, '');
  let order = 0;
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text))) {
    const selectorText = m[1].trim();
    if (!selectorText || selectorText.startsWith('@')) continue;
    const decls = sanitizeDeclarations(m[2]);
    if (!decls.length) continue;
    for (const raw of selectorText.split(',')) {
      let selector = raw.trim();
      if (!selector || SKIP_SELECTOR.test(selector)) continue;
      if (/(^|[\s>+~])html\b/.test(selector) && !selector.includes('html ')) continue;
      selector = selector.replace(/(^|[\s>+~])body(?=$|[\s>+~.:#[])/g, '$1').trim();
      selector = selector.replace(/^html\s+/, '');
      if (!selector) continue;
      rules.push({ selector, decls, specificity: selectorSpecificity(selector), order: (order += 1) });
    }
  }
  return rules;
}

/** 把样式规则按特异性/顺序写回元素内联样式（先应用低优先级，后应用高优先级） */
export function applyStyleRules(root, rules) {
  if (!root || !rules?.length) return { matched: 0, kept: 0 };
  const elements = [...root.querySelectorAll('*')];
  let matched = 0;
  let kept = 0;
  const sorted = [...rules].sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  for (const el of elements) {
    const winners = new Map(); // prop -> { value, specificity, order }
    for (const rule of sorted) {
      let hit = false;
      try {
        hit = el.matches(rule.selector);
      } catch {
        hit = false;
      }
      if (!hit) continue;
      matched += 1;
      for (const [prop, value] of rule.decls) {
        const prev = winners.get(prop);
        if (!prev || prev.specificity <= rule.specificity) {
          winners.set(prop, { value, specificity: rule.specificity, order: rule.order });
        }
      }
    }
    for (const [prop, info] of winners) {
      el.style.setProperty(prop, info.value);
      kept += 1;
    }
  }
  return { matched, kept };
}

/** 过滤元素原有内联 style（保留白名单、保留作者优先级） */
const authorInline = new WeakMap();

export function filterInlineStyles(root) {
  let kept = 0;
  let dropped = 0;
  for (const el of root.querySelectorAll('[style]')) {
    const raw = el.getAttribute('style') || '';
    const decls = sanitizeDeclarations(raw);
    const total = raw.split(';').filter((s) => s.includes(':')).length;
    dropped += Math.max(0, total - decls.length);
    authorInline.set(el, decls);
    el.removeAttribute('style');
    for (const [prop, value] of decls) {
      el.style.setProperty(prop, value);
      kept += 1;
    }
  }
  return { kept, dropped };
}

/** 样式表应用完后把作者内联声明重新写回（内联应高于样式表） */
export function reapplyAuthorInlineStyles(root) {
  let applied = 0;
  for (const el of root.querySelectorAll('*')) {
    const decls = authorInline.get(el);
    if (!decls?.length) continue;
    for (const [prop, value] of decls) {
      el.style.setProperty(prop, value);
      applied += 1;
    }
  }
  return applied;
}

/* ------------------------------------------------------------------ *
 * Ruby / 脚注 / 纯文本
 * ------------------------------------------------------------------ */

const RUBY_TAGS = new Set(['RUBY', 'RB', 'RT', 'RTC', 'RP']);
const NOTE_TYPE = /(footnote|endnote|rearnote|noteref|doc-noteref|doc-endnote)/i;

export class ReaderRuby {
  constructor(start, end, text, rubyText = '', rubyIndex = 0) {
    this.start = start;
    this.end = end;
    this.text = text;
    this.rubyText = rubyText;
    this.rubyIndex = rubyIndex;
  }
  toJSON() {
    return { start: this.start, end: this.end, text: this.text, rubyText: this.rubyText };
  }
}

/** 判断节点是否位于 ruby 注音（rt/rp/rtc）内部——这些文本绝不能算进正文 */
function inRubyAnnotation(node) {
  const el = node.nodeType === 3 ? node.parentElement : node;
  if (!el) return false;
  return !!el.closest?.('rt, rp, rtc');
}

/** 段落的“纯净文本”：跳过 rt/rp/rtc，保留 rb 基字 */
export function paragraphText(block) {
  if (!block) return '';
  const parts = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return inRubyAnnotation(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode()) parts.push(walker.currentNode.nodeValue || '');
  return parts.join('');
}

/** 抽取块内 ruby 元数据（偏移相对纯净文本） */
export function extractRubies(block) {
  const rubies = [];
  if (!block?.querySelectorAll) return rubies;
  const rubyEls = [...block.querySelectorAll('ruby')];
  for (const rubyEl of rubyEls) {
    if (rubyEl.closest('rt, rp, rtc')) continue;
    // 计算 ruby 基字起点：块内纯净文本中，ruby 之前已累计的长度
    let start = 0;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (inRubyAnnotation(node)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (rubyEl.contains(node)) break;
      start += node.nodeValue?.length || 0;
    }
    const bases = [];
    const notes = [];
    for (const child of rubyEl.childNodes) {
      if (child.nodeType === 3) bases.push(child.nodeValue || '');
    }
    for (const rb of rubyEl.querySelectorAll('rb')) bases.push(paragraphText(rb));
    // 直接文本节点（<ruby>漢<rt>かん</rt></ruby>）在 childNodes 里已收集
    for (const rt of rubyEl.querySelectorAll('rt, rtc')) notes.push((rt.textContent || '').trim());
    const base = bases.join('').replace(/\s+/g, '');
    if (!base) continue;
    const rubyText = notes.filter(Boolean).join('・');
    if (!rubyText) continue;
    rubies.push(new ReaderRuby(start, start + base.length, base, rubyText, rubies.length));
  }
  return rubies;
}

/** 识别脚注引用链接（epub:type / role / 常见 class） */
export function extractFootnoteRefs(block) {
  const refs = [];
  if (!block?.querySelectorAll) return refs;
  for (const a of block.querySelectorAll('a[href]')) {
    const type = `${a.getAttribute('epub:type') || ''} ${a.getAttribute('role') || ''} ${a.className || ''}`;
    if (!NOTE_TYPE.test(type)) continue;
    const href = a.getAttribute('href') || '';
    if (!href.startsWith('#')) continue;
    refs.push({
      id: href.slice(1),
      href,
      label: (a.textContent || '').trim(),
      title: a.getAttribute('title') || '',
    });
  }
  return refs;
}

/** 抽取注释正文元素（同文档内 html 允许内嵌整章，故这里只在当前 doc 找） */
export function collectNoteBodies(doc) {
  const map = new Map();
  if (!doc) return map;
  const candidates = [...doc.querySelectorAll('[id]')];
  for (const el of candidates) {
    const type = `${el.getAttribute('epub:type') || ''} ${el.getAttribute('role') || ''}`;
    if (!NOTE_TYPE.test(type)) continue;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) map.set(el.id, text);
  }
  return map;
}

/* ------------------------------------------------------------------ *
 * 章节内容构建
 * ------------------------------------------------------------------ */

const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, blockquote, li, figure, pre, hr, table';

function normalize(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[《》「」『』“”‘’"'’]/g, '')
    .toLowerCase();
}

/** 章节标题重复判定：命中目录标题只影响“是否额外渲染展示头”，不动正文 */
export function detectDuplicateHeading(blockText, chapterLabel) {
  const a = normalize(blockText);
  const b = normalize(chapterLabel);
  if (!a || !b) return false;
  if (a === b) return true;
  // 章号 + 标题：允许前缀差异（“第一章 甄士隐梦幻识通灵” vs “第一章”）
  if (a.length <= b.length + 8 && (a.includes(b) || b.includes(a))) return true;
  const head = b.slice(0, Math.max(4, Math.min(12, b.length)));
  return a.startsWith(head);
}

function declMap(el) {
  const map = {};
  const style = el.style;
  if (!style) return map;
  for (let i = 0; i < style.length; i += 1) {
    const prop = style[i];
    map[prop] = style.getPropertyValue(prop);
  }
  return map;
}

function px(value) {
  const n = parseFloat(String(value || ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * 解析原书全部样式来源：<style> 文本 + 外链样式表（由调用方读 zip 后传入）。
 * 返回可交给 applyStyleRules 的规则数组。
 */
export function collectStyleRules(doc, externalCss = []) {
  const cssTexts = [];
  for (const styleEl of doc.querySelectorAll('style')) {
    cssTexts.push(styleEl.textContent || '');
  }
  for (const css of externalCss) cssTexts.push(css || '');
  const rules = [];
  for (const cssText of cssTexts) rules.push(...parseStyleSheet(cssText));
  return rules;
}

/**
 * 构建一节的富文本内容。
 * @param {Document} doc 已完成图片 Blob 化的章节文档（调用方负责）
 * @param {object} opts { chapterLabel, respectBookSpacing }
 * @returns {{nodesHtml:string, paragraphs:Array, rubies:Array, notes:Array, blockMeta:Array, stats:object, headingDuplicate:boolean}}
 */
export function buildRichChapter(doc, { chapterLabel = '', respectBookSpacing = false } = {}) {
  const body = doc.body || doc.documentElement;
  const noteBodies = collectNoteBodies(doc);
  const rawBlocks = [...body.querySelectorAll(BLOCK_SELECTOR)].filter((el) => {
    if (el.tagName === 'HR') return true;
    if (el.tagName === 'TABLE') return false; // 表格文本由内部 p/td 承担，避免整表重复
    return !el.parentElement?.closest('blockquote, figure');
  });

  let blocks = rawBlocks.filter(
    (el) => el.tagName === 'HR' || (el.textContent || '').trim() || el.querySelector('img')
  );
  if (!blocks.length && body.textContent?.trim()) {
    const p = doc.createElement('p');
    p.textContent = body.textContent.trim();
    blocks = [p];
  }

  const paragraphs = [];
  const rubies = [];
  const notes = [];
  const blockMeta = [];
  const frag = document.createElement('div');
  let styleKept = 0;
  let headingDuplicate = false;

  blocks.forEach((el, index) => {
    let outNode;
    let isImage = false;
    let isRule = false;

    if (el.tagName === 'HR') {
      isRule = true;
      outNode = doc.createElement('hr');
      outNode.className = 'r-rule';
    } else {
      outNode = el.cloneNode(true);
      // 角色属性：脚注目标本身不作为正文块
      const role = `${el.getAttribute('epub:type') || ''} ${el.getAttribute('role') || ''}`;
      if (NOTE_TYPE.test(role) && !(el.textContent || '').trim().length) return;
      const textProbe = paragraphText(el).trim();
      const img = outNode.querySelector('img');
      isImage = !textProbe && !!img;
      if (isImage) outNode.classList.add('r-img-block');
      if (el.tagName === 'H1' || el.tagName === 'H2' || el.tagName === 'H3') {
        if (index === 0 && detectDuplicateHeading(textProbe, chapterLabel)) {
          headingDuplicate = true;
          outNode.setAttribute('data-r-dup-heading', '1');
        }
      }
    }

    const text = isRule ? '' : paragraphText(el).replace(/\s+/g, ' ').trim();
    if (!isRule && !text && !isImage) return;

    // ---- 块距 / 缩进 / 分隔线 ----
    const styleMap = declMap(outNode);
    const align = String(styleMap['text-align'] || '').toLowerCase();
    const allowsIndent = !/center|right|end/.test(align) && !/^H[1-6]$/.test(el.tagName);
    const breakBefore = /(page|column|always)/i.test(
      `${styleMap['break-before'] || ''} ${styleMap['page-break-before'] || ''}`
    );
    const breakAfter = /(page|column|always)/i.test(
      `${styleMap['break-after'] || ''} ${styleMap['page-break-after'] || ''}`
    );

    if (!allowsIndent) outNode.style.setProperty('text-indent', '0');
    outNode.classList.toggle('r-no-indent', !allowsIndent);
    if (breakBefore) outNode.classList.add('r-break-before');
    if (breakAfter) outNode.classList.add('r-break-after');

    // 尊重原书段距：保留作者 margin/padding；否则交给 AA 的全局段距。
    if (!respectBookSpacing) {
      for (const prop of [
        'margin',
        'margin-top',
        'margin-right',
        'margin-bottom',
        'margin-left',
        'padding',
        'padding-top',
        'padding-right',
        'padding-bottom',
        'padding-left',
      ]) {
        outNode.style.removeProperty(prop);
      }
    }
    styleKept += Object.keys(styleMap).length;

    // ---- ruby / 脚注 ----
    const blockRubies = extractRubies(el);
    const refs = extractFootnoteRefs(el);
    for (const ruby of blockRubies) {
      rubies.push({ paragraphIndex: paragraphs.length, ...ruby.toJSON() });
    }
    if (refs.length) {
      for (const ref of refs) {
        const fallbackEl = doc.getElementById?.(ref.id);
        const fallbackText = fallbackEl ? (fallbackEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        notes.push({
          ...ref,
          paragraphIndex: paragraphs.length,
          body: noteBodies.get(ref.id) || fallbackText,
        });
      }
    }
    // 标记 DOM 节点，供渲染层样式与点击拦截
    for (const rubyEl of outNode.querySelectorAll('ruby')) rubyEl.classList.add('r-ruby');
    for (const a of outNode.querySelectorAll('a[href^="#"]')) {
      const type = `${a.getAttribute('epub:type') || ''} ${a.getAttribute('role') || ''} ${a.className || ''}`;
      if (!NOTE_TYPE.test(type)) continue;
      a.setAttribute('data-r-note', a.getAttribute('href').slice(1));
      a.classList.add('r-note-ref');
    }

    const idx = paragraphs.length;
    outNode.setAttribute('data-pidx', String(idx));
    if (blockRubies.length) {
      outNode.classList.add('has-ruby');
      outNode.setAttribute('data-ruby', String(blockRubies.length));
    }
    paragraphs.push({
      isImage,
      isRule,
      text: text || ' ',
      align: align || 'start',
      indent: allowsIndent,
      rubyCount: blockRubies.length,
      noteCount: refs.length,
    });
    blockMeta.push({
      tag: el.tagName,
      align,
      allowsIndent,
      breakBefore,
      breakAfter,
      marginTop: px(styleMap['margin-top']),
      marginBottom: px(styleMap['margin-bottom']),
      paddingTop: px(styleMap['padding-top']),
      paddingBottom: px(styleMap['padding-bottom']),
    });
    outNode
      .querySelectorAll?.(
        'script, style, link, iframe, object, embed, frame, frameset, base, meta, form, input, button, textarea, select, noscript, template'
      )
      .forEach((n) => n.remove());
    for (const node of [outNode, ...(outNode.querySelectorAll?.('*') || [])]) {
      for (const attr of [...(node.attributes || [])]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
          node.removeAttribute(attr.name);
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
            node.removeAttribute(attr.name);
          }
        }
      }
    }
    frag.appendChild(outNode);
  });

  if (!paragraphs.length) {
    const p = doc.createElement('p');
    p.setAttribute('data-pidx', '0');
    p.textContent = chapterLabel || '本章暂无内容';
    paragraphs.push({ isImage: false, isRule: false, text: p.textContent, align: 'start', indent: true });
    frag.appendChild(p);
  }

  return {
    nodesHtml: frag.innerHTML,
    paragraphs,
    rubies,
    notes,
    blockMeta,
    headingDuplicate,
    stats: {
      styleKept,
      blockCount: paragraphs.length,
      rubyCount: rubies.length,
      noteCount: notes.length,
      ruleCount: paragraphs.filter((p) => p.isRule).length,
      indentDisabled: blockMeta.filter((m) => !m.allowsIndent).length,
      breakCount: blockMeta.filter((m) => m.breakBefore || m.breakAfter).length,
    },
  };
}
