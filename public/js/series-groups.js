/**
 * series-groups.js —— 系列识别与分组库（F-1）
 *
 * 纯计算模块：只读传入的书库数组 / 手动系列，不碰 DOM、不写 localStorage。
 * 输出「套 → 卷」分组，供发现页 / 书架使用；单本 = 1 卷的套。
 *
 * 对外 API：
 *   groupBooks(books, manualSeries = []) -> { groups: [...] }
 *   parseVolume(title) -> { prefix, volume, order, matched }
 *   normalizeTitle(value) -> string
 *
 * 浏览器环境额外挂载 window.wkSeriesGroups（Node / 测试环境不挂）。
 *
 * 设计约束（与 RE 里的 local_book_series.dart 对齐）：
 *   - 卷号只是“提示”，不是事实：只有同作者（或一方作者为空）且前缀完全一致才自动合并；
 *   - 前缀必须 >= 2 字、不能是纯数字，且必须以分隔符 / 数字 / 卷词为界，宁可不合也不乱合；
 *   - 手动系列（wk.series）优先：其 bookIds 里的书不参与自动分组。
 */

/* ------------------------------------------------------------------ */
/* 一、归一化                                                          */
/* ------------------------------------------------------------------ */

const ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g;
// 各种横线统一成 ASCII '-'；各种间隔号统一成 '·'
const DASH_RE = /[\u2010-\u2015\u2212\ufe58\ufe63\u2e3a\u2e3b]/g;
const MIDDLE_DOT_RE = /[\u00b7\u2022\u2027\u30fb\uff65\u2219]/g;
// 尾部装饰：卷标之后可能跟的句号 / 感叹号 / 省略号，不参与识别
const TRAILING_DECORATION_RE = /[\s。.!！?？…~]+$/u;
const TRAILING_FILE_EXT_RE = /\.(?:epub|txt|mobi|azw3)$/i;

/**
 * 全半角 / 空白 / 分隔符归一，并去掉常见的电子书扩展名。
 * 只做“同一性”归一（用于匹配），不做大小写折叠。
 */
export function normalizeTitle(value) {
  if (value === null || value === undefined) return '';
  let text = String(value).replace(ZERO_WIDTH_RE, '');
  // 全角 ASCII（FF01–FF5E）→ 半角；全角空格 → 普通空格
  text = text.replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  text = text.replace(/\u3000/g, ' ');
  text = text.replace(DASH_RE, '-').replace(MIDDLE_DOT_RE, '·');
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(TRAILING_FILE_EXT_RE, '');
  return text.trim();
}

/** 不同书用同一“系列键”比较：忽略空白、标点、括号、大小写。 */
const KEY_STRIP_RE = /[\s._\-·—、,:：;；~～/\\|'"“”‘’《》「」『』【】[\]（）()〈〉]+/g;

function seriesKey(prefix) {
  return normalizeTitle(prefix).toLowerCase().replace(KEY_STRIP_RE, '');
}

/* ------------------------------------------------------------------ */
/* 二、前缀清洗与合法性                                                */
/* ------------------------------------------------------------------ */

// 卷标左侧允许出现、但不算进系列名的分隔符
const TRAILING_NOISE_RE = /[\s.·\-—–、,:：;；~～/\\|'"“”‘’]+$/u;
// 包裹卷标的左括号（"xx（01）" 里识别出 01 后，前缀会剩下 "xx（"）
const OPENING_BRACKET_RE = /[（(【[{〈《「『]+$/u;

function cleanPrefix(raw) {
  let prefix = String(raw === null || raw === undefined ? '' : raw).trim();
  // 最多迭代几次，处理 "xx - （" 这种组合
  for (let i = 0; i < 8; i += 1) {
    const before = prefix;
    prefix = prefix.replace(TRAILING_NOISE_RE, '').trim();
    prefix = prefix.replace(OPENING_BRACKET_RE, '').trim();
    if (prefix === before) break;
  }
  return prefix;
}

/**
 * 规则 13 / 17：前缀至少 2 个字、不能是纯数字、至少含一个文字或数字。
 * 这样 "1984"、"A 01"、"01" 都不会被拆成系列。
 */
function isUsablePrefix(prefix) {
  const compact = String(prefix || '').replace(/\s+/g, '');
  if (!compact) return false;
  if (Array.from(compact).length < 2) return false;
  if (/^[0-9]+$/.test(compact)) return false;
  return /[\p{L}\p{N}]/u.test(compact);
}

/* ------------------------------------------------------------------ */
/* 三、数字解析                                                        */
/* ------------------------------------------------------------------ */

const CN_DIGITS = new Map(
  Object.entries({
    零: 0,
    〇: 0,
    一: 1,
    壹: 1,
    二: 2,
    贰: 2,
    貳: 2,
    两: 2,
    兩: 2,
    三: 3,
    叁: 3,
    參: 3,
    四: 4,
    肆: 4,
    五: 5,
    伍: 5,
    六: 6,
    陆: 6,
    陸: 6,
    七: 7,
    柒: 7,
    八: 8,
    捌: 8,
    九: 9,
    玖: 9,
  })
);
const CN_SMALL_UNITS = new Map(
  Object.entries({ 十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000 })
);
const CN_SPECIAL_NUMBERS = new Map(
  Object.entries({ 廿: 20, 卅: 30 })
);
const CN_UNIT_CHARS_RE = /[十拾百佰千仟万萬廿卅]/;

/** 中文 / 阿拉伯数字 → 整数；无法解析返回 null。 */
function cnNumber(raw) {
  const text = normalizeTitle(raw).replace(/\s+/g, '');
  if (!text) return null;
  if (/^[0-9]+$/.test(text)) {
    const value = parseInt(text, 10);
    return Number.isFinite(value) ? value : null;
  }
  // 没有量词时按数位拼接："一〇五" -> 105（书脊上的编号常见写法）
  if (!CN_UNIT_CHARS_RE.test(text)) {
    let digits = '';
    for (const ch of text) {
      if (!CN_DIGITS.has(ch)) return null;
      digits += String(CN_DIGITS.get(ch));
    }
    const value = parseInt(digits, 10);
    return Number.isFinite(value) ? value : null;
  }
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const ch of text) {
    if (CN_DIGITS.has(ch)) {
      digit = CN_DIGITS.get(ch);
      continue;
    }
    if (CN_SPECIAL_NUMBERS.has(ch)) {
      section += CN_SPECIAL_NUMBERS.get(ch);
      continue;
    }
    const unit = CN_SMALL_UNITS.get(ch);
    if (unit) {
      section += (digit || 1) * unit;
      digit = 0;
      continue;
    }
    if (ch === '万' || ch === '萬') {
      total += (section + digit || 1) * 10000;
      section = 0;
      digit = 0;
      continue;
    }
    return null;
  }
  return total + section + digit;
}

const ROMAN_STRICT_RE =
  /^(?:XX|XIX|XVIII|XVII|XVI|XV|XIV|XIII|XII|XI|X|IX|VIII|VII|VI|V|IV|III|II|I)$/;
const ROMAN_VALUES = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

function romanToNumber(raw) {
  const text = String(raw || '').toUpperCase();
  if (!ROMAN_STRICT_RE.test(text)) return null;
  let total = 0;
  for (let i = 0; i < text.length; i += 1) {
    const value = ROMAN_VALUES[text[i]];
    const next = ROMAN_VALUES[text[i + 1]] || 0;
    total += value < next ? -value : value;
  }
  return total;
}

/** Ⅰ–Ⅻ（U+2160–U+216B） */
function unicodeRomanToNumber(ch) {
  const code = ch.codePointAt(0) - 0x2160;
  return code >= 0 && code <= 11 ? code + 1 : null;
}

/* ------------------------------------------------------------------ */
/* 四、卷标识别                                                        */
/* ------------------------------------------------------------------ */

const NUM_TOKEN =
  '(?:[0-9]{1,3}|[零〇一二三四五六七八九十百千万萬两兩廿卅壹贰貳叁參肆伍陆陸柒捌玖拾佰仟]{1,8})';
const CN_VOLUME_PATTERNS = [
  {
    // 第X卷 / 第X册 / 第X部 / 第X集 / 第X篇（可带 "（上/中/下）" 分部）
    re: new RegExp(
      `^(.*?)(第\\s*(${NUM_TOKEN})\\s*[卷巻册冊部集篇]\\s*(?:[（(【\\[]?\\s*([上中下])(?:篇|卷|巻|册|冊|部)?\\s*[)）】\\]]?)?)[)）】\\]]?$`,
      'u'
    ),
    numGroup: 3,
    partGroup: 4,
  },
  {
    // 卷X / 册X / 部X / 集X / 篇X（可带 "上/中/下"）
    re: new RegExp(
      `^(.*?)(([卷巻册冊部集篇])\\s*(${NUM_TOKEN})\\s*(?:[（(【\\[]?\\s*([上中下])\\s*[)）】\\]]?)?)[)）】\\]]?$`,
      'u'
    ),
    numGroup: 4,
    partGroup: 5,
  },
  {
    // X卷 / X册（"1卷" 这类省略 "第" 的写法）
    re: new RegExp(`^(.*?)((${NUM_TOKEN})\\s*([卷巻册冊部集篇])\\s*[)）】\\]]?)$`, 'u'),
    numGroup: 3,
    partGroup: 0,
  },
];

const PART_OFFSETS = { 上: 0, 中: 0.1, 下: 0.2 };
const PART_BASE_ORDER = { 上: 1, 中: 2, 下: 3, 前: 1, 后: 2 };

const EN_VOLUME_RE =
  /^(.*?)((?:vol(?:ume)?|book|part|v)\s*\.?\s*0*([0-9]{1,3}))\s*[)）】\]]?$/i;
const ASCII_ROMAN_RE = /^(.*?)([IVXLCDM]+)\s*[)）】\]]?$/u;
const UNICODE_ROMAN_RE = /^(.*?)([\u2160-\u216b])\s*[)）】\]]?$/u;
const PART_UNIT_RE =
  /^(.*?)([\s._\-·—、,:：;；（(【[《「『]*)([上中下])(册|冊|卷|巻|部|篇)?\s*[)）】\]]?$/u;
const PART_BARE_RE =
  /^(.*?)([\s._\-·—、,:：;；（(【[《「『]+)([上中下])\s*[)）】\]]?$/u;
const PART_EDGE_RE = /^(.*?)([前后])篇\s*[)）】\]]?$/u;
const BRACKET_NUM_RE = new RegExp(
  `^(.*?)(?:[\\s._\\-·—、,:：;；]*)(?:[（(【\\[])\\s*([0-9]{1,3}|[零〇一二三四五六七八九十百千万萬两兩廿卅壹贰貳叁參肆伍陆陸柒捌玖拾佰仟]{1,8})\\s*[)）】\\]]$`,
  'u'
);
const RANGE_RE = /([0-9]{1,3})\s*[-~至到]\s*([0-9]{1,3})\s*[)）】\]]?$/u;
const COMPENDIUM_RE =
  /[\s._\-·—、,:：;；]*((?:全集|套装(?:版)?|合订本|合订(?:版)?|全集版))$/u;
const TAIL_DIGITS_RE = /([0-9]{1,3})$/u;
const TAIL_SEPARATOR_RE = /[\s._\-·—、,:：;；~～/\\|'"“”‘’（）()【[\]{}]+$/u;

/**
 * 目标 API：解析书名尾部的卷号标记。
 * 返回 { prefix, volume, order, matched }：
 *   prefix  系列名前缀（已归一化、去尾部卷标与分隔符）
 *   volume  原始卷标（"01" / "第1卷" / "上册" / "Vol.1" / "1-3" / "全集" …）
 *   order   用于排序的数值（上中下 1/2/3、范围取起始卷、全集 0）
 *   matched 是否识别出卷标
 */
const DECIMAL_VOLUME_RE =
  /^(.*?)[\s._\-·—、,:：;；]*第\s*([0-9]{1,4}(?:\.[0-9]{1,2})?)\s*[卷巻册冊部集篇]\s*[)）】\]]?$/u;

function matchDecimalVolume(text) {
  const m = DECIMAL_VOLUME_RE.exec(text);
  if (!m) return null;
  const order = Number(m[2]);
  if (!Number.isFinite(order)) return null;
  return { prefix: m[1], volume: `第${m[2]}卷`, order };
}

export function parseVolume(title) {
  const normalized = normalizeTitle(title);
  const miss = { prefix: normalized, volume: null, order: null, matched: false };
  if (!normalized) return miss;
  const text = normalized.replace(TRAILING_DECORATION_RE, '');
  if (!text) return miss;

  const matchers = [
    matchDecimalVolume,
    matchCompendium,
    matchNumberRange,
    matchChineseVolume,
    matchEnglishVolume,
    matchRomanVolume,
    matchPartMarker,
    matchBracketNumber,
    matchTailNumber,
  ];
  for (const matcher of matchers) {
    let hit = null;
    try {
      hit = matcher(text);
    } catch {
      hit = null;
    }
    if (!hit) continue;
    const prefix = cleanPrefix(hit.prefix);
    if (!isUsablePrefix(prefix)) continue;
    if (!Number.isFinite(hit.order)) continue;
    return {
      prefix,
      volume: hit.volume === null || hit.volume === undefined ? '' : String(hit.volume).trim(),
      order: hit.order,
      matched: true,
    };
  }
  return miss;
}

function cleanMarker(text) {
  return String(text === null || text === undefined ? '' : text).trim();
}

/** 规则 7：全集 / 套装 / 合订本 —— order 0，排在同套最前。 */
function matchCompendium(text) {
  const m = COMPENDIUM_RE.exec(text);
  if (!m) return null;
  const keyword = m[1];
  const before = text.slice(0, m.index);
  // 例如 "xx 1-3 全集"：先剥掉全集，再让剩余部分递归解析出真正的前缀 / 范围
  const sub = parseVolume(before);
  const volume = sub.matched && sub.volume ? `${sub.volume} ${keyword}` : keyword;
  return {
    prefix: sub.matched && sub.prefix ? sub.prefix : before,
    volume,
    order: 0,
  };
}

/** 规则 7：xx 1-3 / xx 01-03 —— order 取起始卷。 */
function matchNumberRange(text) {
  const m = RANGE_RE.exec(text);
  if (!m) return null;
  const start = m.index;
  if (start > 0 && /[0-9]/.test(text[start - 1])) return null;
  // "1.5-2" 这类小数/版本号不是卷号范围
  if (start > 1 && text[start - 1] === '.' && /[0-9]/.test(text[start - 2])) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  if (from > to) return { prefix: text.slice(0, start), volume: `${m[1]}-${m[2]}`, order: to };
  return { prefix: text.slice(0, start), volume: `${m[1]}-${m[2]}`, order: from };
}

/** 规则 2 / 8：第X卷 / 第X册 / 卷X / X卷 / 第X卷 上。 */
function matchChineseVolume(text) {
  for (const pattern of CN_VOLUME_PATTERNS) {
    const m = pattern.re.exec(text);
    if (!m) continue;
    const base = cnNumber(m[pattern.numGroup]);
    if (base === null || !Number.isFinite(base)) continue;
    const part = pattern.partGroup ? m[pattern.partGroup] : '';
    const offset = part && PART_OFFSETS[part] !== undefined ? PART_OFFSETS[part] : 0;
    return { prefix: m[1], volume: cleanMarker(m[2]), order: base + offset };
  }
  return null;
}

/** 规则 5：Vol.1 / Volume 1 / Book 1 / Part 1 / v01。 */
function matchEnglishVolume(text) {
  const m = EN_VOLUME_RE.exec(text);
  if (!m) return null;
  const markerStart = m[1].length;
  // 避免把 "Dev 01" 里的 "v" 当卷标：英文卷标紧贴字母时视为普通单词
  if (markerStart > 0 && /[A-Za-z0-9]/.test(text[markerStart - 1])) return null;
  const order = Number(m[3]);
  if (!Number.isFinite(order)) return null;
  return { prefix: m[1], volume: cleanMarker(m[2]), order };
}

/** 规则 4：Ⅰ Ⅱ Ⅲ / I II III（尾部或括号内；ASCII 罗马数字须大写）。 */
function matchRomanVolume(text) {
  const unicode = UNICODE_ROMAN_RE.exec(text);
  if (unicode) {
    const order = unicodeRomanToNumber(unicode[2]);
    if (order !== null) {
      return { prefix: unicode[1], volume: unicode[2], order };
    }
  }
  const ascii = ASCII_ROMAN_RE.exec(text);
  if (!ascii) return null;
  const markerStart = ascii[1].length;
  if (markerStart > 0 && /[A-Za-z0-9]/.test(text[markerStart - 1])) return null;
  const order = romanToNumber(ascii[2]);
  if (order === null) return null;
  return { prefix: ascii[1], volume: ascii[2], order };
}

/** 规则 3：上册 / 上卷 / 上（需分隔符或括号）/ 上篇 / 前篇 / 后篇。 */
function matchPartMarker(text) {
  const withUnit = PART_UNIT_RE.exec(text);
  if (withUnit) {
    const sep = withUnit[2];
    const unit = withUnit[4];
    // 裸 "上/中/下" 必须有分隔符，避免把 "阶梯之上" 拆成 "阶梯之 · 上"
    if (sep || unit) {
      const char = withUnit[3];
      const order = PART_BASE_ORDER[char];
      if (Number.isFinite(order)) {
        return {
          prefix: withUnit[1],
          volume: `${char}${unit || ''}`,
          order,
        };
      }
    }
  }
  const bare = PART_BARE_RE.exec(text);
  if (bare) {
    const char = bare[3];
    const order = PART_BASE_ORDER[char];
    if (Number.isFinite(order)) {
      return { prefix: bare[1], volume: char, order };
    }
  }
  const edge = PART_EDGE_RE.exec(text);
  if (edge) {
    const char = edge[2];
    return { prefix: edge[1], volume: `${char}篇`, order: PART_BASE_ORDER[char] };
  }
  return null;
}

/** 规则 6：xx【1】 / xx[1] / xx（一）。 */
function matchBracketNumber(text) {
  const m = BRACKET_NUM_RE.exec(text);
  if (!m) return null;
  const order = cnNumber(m[2]);
  if (order === null || !Number.isFinite(order)) return null;
  return { prefix: m[1], volume: m[2], order };
}

/** 规则 1：尾部数字（xx01 / xx 01 / xx-01 / xx_01 / xx·01 / xx 1）。 */
function matchTailNumber(text) {
  const m = TAIL_DIGITS_RE.exec(text);
  if (!m) return null;
  const start = m.index;
  // 4 位以上的数字串整体不识别（1984、2019、xx1234 都不拆）
  if (start > 0 && /[0-9]/.test(text[start - 1])) return null;
  // "xx 1.5" 这类小数不是卷号
  if (start > 1 && text[start - 1] === '.' && /[0-9]/.test(text[start - 2])) return null;
  const digits = m[1];
  const before = text.slice(0, start);
  const separator = TAIL_SEPARATOR_RE.exec(before);
  let prefixRaw;
  let hasSeparator = false;
  if (separator) {
    hasSeparator = true;
    prefixRaw = before.slice(0, separator.index);
  } else {
    prefixRaw = before;
  }
  const prefix = cleanPrefix(prefixRaw);
  if (!isUsablePrefix(prefix)) return null;
  const prefixLength = Array.from(prefix.replace(/\s+/g, '')).length;
  // 规则 1 + 17：紧贴前缀的单个数字风险高（"三体2"），要求前缀 >=3 字；
  // 有分隔符或两位以上数字（"xx01"）才允许 2 字前缀。
  if (!hasSeparator && digits.length < 2 && prefixLength < 3) return null;
  return { prefix, volume: digits, order: Number(digits) };
}

/* ------------------------------------------------------------------ */
/* 五、分组                                                            */
/* ------------------------------------------------------------------ */

const CN_BOOK_PLACEHOLDER = '未命名';

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function isBook(value) {
  return !!value && typeof value === 'object' && value.id !== undefined && value.id !== null;
}

function hasCover(book) {
  if (!book) return false;
  if (book.hasCover) return true;
  const cover = book.coverUrl;
  if (typeof cover === 'string') return cover.trim().length > 0;
  if (typeof cover === 'boolean') return cover;
  return false;
}

function addedAtOf(book) {
  const value = Number(book && book.addedAt);
  return Number.isFinite(value) ? value : 0;
}

function latestAddedAt(books) {
  let latest = 0;
  for (const book of books) {
    const value = addedAtOf(book);
    if (value > latest) latest = value;
  }
  return latest;
}

function bookTitleOf(book) {
  const title = book && typeof book.title === 'string' ? book.title.trim() : '';
  return title || CN_BOOK_PLACEHOLDER;
}

function compareVolumeEntries(a, b) {
  const ao =
    a.parsed && a.parsed.matched && Number.isFinite(a.parsed.order)
      ? a.parsed.order
      : Number.POSITIVE_INFINITY;
  const bo =
    b.parsed && b.parsed.matched && Number.isFinite(b.parsed.order)
      ? b.parsed.order
      : Number.POSITIVE_INFINITY;
  if (ao !== bo) return ao - bo;
  const at = addedAtOf(a.book);
  const bt = addedAtOf(b.book);
  if (at !== bt) return at - bt;
  const titleCompare = bookTitleOf(a.book).localeCompare(bookTitleOf(b.book), 'zh-CN');
  if (titleCompare) return titleCompare;
  return String(a.book.id).localeCompare(String(b.book.id));
}

function buildGroup(key, name, displayTitle, entries, manual) {
  const books = entries.map((entry) => entry.book);
  // 规则 14：封面取 order 最小且有封面的卷；都没有则回落到第一卷
  const coverBook = books.find(hasCover) || books[0] || null;
  return {
    key,
    name,
    displayTitle,
    books,
    coverBookId: coverBook ? coverBook.id : null,
    volumeCount: books.length,
    manual: !!manual,
  };
}

/** 规则 15 / 16：单本 = 1 卷的套；识别出卷标的孤本仍显示剥离后的系列名。 */
function buildSingleton(book, parsed) {
  const title = bookTitleOf(book);
  const stripped = parsed && parsed.matched && parsed.prefix ? parsed.prefix : title;
  return {
    key: book.id,
    name: stripped,
    displayTitle: stripped,
    books: [book],
    coverBookId: book.id,
    volumeCount: 1,
    manual: false,
  };
}

function pickDisplayName(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const prefix = entry.parsed.prefix;
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  let best = entries[0].parsed.prefix;
  let bestCount = -1;
  for (const [prefix, count] of counts) {
    if (count > bestCount) {
      best = prefix;
      bestCount = count;
    }
  }
  return best || CN_BOOK_PLACEHOLDER;
}

function autoGroupSort(a, b) {
  const aSeries = a.volumeCount > 1;
  const bSeries = b.volumeCount > 1;
  if (aSeries !== bSeries) return aSeries ? -1 : 1;
  const at = latestAddedAt(a.books);
  const bt = latestAddedAt(b.books);
  if (at !== bt) return bt - at;
  const nameCompare = a.name.localeCompare(b.name, 'zh-CN');
  if (nameCompare) return nameCompare;
  return String(a.key).localeCompare(String(b.key));
}

/**
 * 目标 API：书库数组 + 手动系列 → “套 → 卷”分组。
 *
 * @param {Array<{id:*, title:string, author?:string, hasCover?:boolean, coverUrl?:string, addedAt?:number}>} books
 * @param {Array<{id:*, name:string, bookIds:Array}>} manualSeries  wk.series（手动合订优先）
 * @returns {{groups: Array<{key:*, name:string, displayTitle:string, books:Array, coverBookId:*, volumeCount:number, manual:boolean}>}}
 */
export function groupBooks(books, manualSeries = []) {
  const source = [];
  const seenIds = new Set();
  for (const book of toArray(books)) {
    if (!isBook(book)) continue;
    const idKey = String(book.id);
    if (seenIds.has(idKey)) continue;
    seenIds.add(idKey);
    source.push(book);
  }
  const byId = new Map();
  for (const book of source) byId.set(String(book.id), book);

  const parseCache = new Map();
  const parse = (book) => {
    const key = book && book.title !== undefined && book.title !== null ? String(book.title) : '';
    if (!parseCache.has(key)) parseCache.set(key, parseVolume(key));
    return parseCache.get(key);
  };

  /* ---------- 1) 手动系列优先 ---------- */
  const manualGroups = [];
  const manualOwned = new Set();
  const usedManualKeys = new Set();
  const manualList = toArray(manualSeries);
  for (let index = 0; index < manualList.length; index += 1) {
    const definition = manualList[index];
    if (!definition || typeof definition !== 'object') continue;
    const members = [];
    const localIds = new Set();
    for (const rawId of toArray(definition.bookIds)) {
      if (rawId === null || rawId === undefined) continue;
      const idKey = String(rawId);
      if (localIds.has(idKey)) continue;
      localIds.add(idKey);
      if (manualOwned.has(idKey)) continue; // 同一本书只归第一个手动系列
      const book = byId.get(idKey);
      if (!book) continue;
      manualOwned.add(idKey);
      members.push(book);
    }
    if (!members.length) continue;

    const entries = members.map((book) => ({ book, parsed: parse(book) }));
    // 规则 12：手动系列内部优先按卷号；识别不出卷号时尊重传入顺序
    const allIdentified = entries.every((entry) => entry.parsed.matched);
    const ordered = allIdentified ? entries.slice().sort(compareVolumeEntries) : entries;

    const firstEntry = entries[0];
    const fallbackName =
      firstEntry.parsed && firstEntry.parsed.matched && firstEntry.parsed.prefix
        ? firstEntry.parsed.prefix
        : bookTitleOf(members[0]);
    const name = normalizeTitle(definition.name) || normalizeTitle(fallbackName) || CN_BOOK_PLACEHOLDER;
    const idPart =
      definition.id === undefined || definition.id === null ? `idx-${index}` : String(definition.id);
    const keyBase = `manual:${idPart}`;
    let key = keyBase;
    let suffix = 2;
    while (usedManualKeys.has(key)) {
      key = `${keyBase}#${suffix}`;
      suffix += 1;
    }
    usedManualKeys.add(key);
    manualGroups.push(buildGroup(key, name, name, ordered, true));
  }

  /* ---------- 1.5) 服务端 / 管理员显式系列（book.series，单层嵌套） ---------- */
  const adminSeriesBuckets = new Map();
  for (const book of source) {
    const idKey = String(book.id);
    if (manualOwned.has(idKey)) continue;
    const explicitSeries = normalizeTitle(book.series || '');
    if (!explicitSeries) continue;
    const list = adminSeriesBuckets.get(explicitSeries);
    if (list) list.push(book);
    else adminSeriesBuckets.set(explicitSeries, [book]);
  }
  for (const [seriesName, members] of adminSeriesBuckets) {
    if (members.length < 2) continue;
    members.forEach((b) => manualOwned.add(String(b.id)));
    const entries = members.map((book) => ({ book, parsed: parse(book) }));
    const ordered = entries.slice().sort((a, b) => {
      if (a.parsed.matched && b.parsed.matched) return compareVolumeEntries(a, b);
      if (a.parsed.matched) return -1;
      if (b.parsed.matched) return 1;
      return String(a.book.title || '').localeCompare(String(b.book.title || ''), 'zh-Hans-CN', { numeric: true });
    });
    const key = `admin:${seriesKey(seriesName) || seriesName.toLowerCase()}`;
    manualGroups.push(buildGroup(key, seriesName, seriesName, ordered, true));
  }

  /* ---------- 2) 自动分组（手动/管理员系列里的书不再参与） ---------- */
  const autoGroups = [];
  const byPrefix = new Map();
  for (const book of source) {
    const idKey = String(book.id);
    if (manualOwned.has(idKey)) continue;
    const parsed = parse(book);
    if (!parsed.matched) {
      autoGroups.push(buildSingleton(book, parsed));
      continue;
    }
    const key = seriesKey(parsed.prefix) || normalizeTitle(parsed.prefix).toLowerCase();
    if (!key) {
      autoGroups.push(buildSingleton(book, parsed));
      continue;
    }
    const list = byPrefix.get(key);
    if (list) list.push({ book, parsed });
    else byPrefix.set(key, [{ book, parsed }]);
  }

  for (const [prefixKey, entries] of byPrefix) {
    // 规则 11：同作者（或一方为空）才合并；不同作者即使前缀相同也拆开。
    const authorBuckets = new Map();
    const emptyAuthorEntries = [];
    for (const entry of entries) {
      const author = normalizeTitle(entry.book.author);
      if (!author) {
        emptyAuthorEntries.push(entry);
        continue;
      }
      const bucket = authorBuckets.get(author);
      if (bucket) bucket.push(entry);
      else authorBuckets.set(author, [entry]);
    }

    const buckets = [];
    if (authorBuckets.size === 0) {
      // 全是空作者：彼此合并（一方为空即可合并）
      buckets.push(entries);
    } else if (authorBuckets.size === 1) {
      // 唯一作者 + 空作者：合并
      buckets.push(entries);
    } else {
      // 多个不同作者：各自成组，空作者保持独立，避免被随意归给某一作者
      for (const bucket of authorBuckets.values()) buckets.push(bucket);
      if (emptyAuthorEntries.length) buckets.push(emptyAuthorEntries);
    }

    for (const bucket of buckets) {
      const ordered = bucket.slice().sort(compareVolumeEntries);
      if (ordered.length === 1) {
        autoGroups.push(buildSingleton(ordered[0].book, ordered[0].parsed));
        continue;
      }
      const authorKey = seriesKey(normalizeTitle(ordered[0].book.author));
      const displayName = pickDisplayName(ordered);
      autoGroups.push(
        buildGroup(`auto:${prefixKey}|${authorKey}`, displayName, displayName, ordered, false)
      );
    }
  }

  autoGroups.sort(autoGroupSort);
  // 顶层顺序：手动系列按传入顺序在前，其余自动组按“多卷优先、最近入库优先”排序
  return { groups: [...manualGroups, ...autoGroups] };
}

/* ------------------------------------------------------------------ */
/* 六、真合订本（跨卷连续阅读数据层）                                   */
/* ------------------------------------------------------------------ */

/**
 * 手动合订本记录归一化。兼容旧 `wk.series` 的 `{id,name,bookIds}`，
 * 扩展为：
 *   { id, name, bookIds:[有序], volumes:[{bookId,title,order}], coverBookId,
 *     createdAt, updatedAt, deletedAt }
 * 不改变 `bookIds` 的既有语义（pages.js 直接读它）。
 */
export function normalizeSeriesDefinition(definition, options = {}) {
  if (!definition || typeof definition !== 'object') return null;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const idPart =
    definition.id === undefined || definition.id === null
      ? `manual-${options.index ?? 0}`
      : String(definition.id);
  const id = idPart.slice(0, 128);
  const rawIds = Array.isArray(definition.bookIds) ? definition.bookIds : [];
  const volumeTitles = new Map();
  if (Array.isArray(definition.volumes)) {
    for (const volume of definition.volumes) {
      if (!volume || volume.bookId === undefined) continue;
      volumeTitles.set(String(volume.bookId), {
        title: normalizeTitle(volume.title || ''),
        order: Number.isFinite(Number(volume.order)) ? Number(volume.order) : null,
      });
    }
  }
  const ordered = [];
  const seen = new Set();
  for (const rawId of rawIds) {
    const bookId = String(rawId);
    if (!bookId || seen.has(bookId)) continue;
    seen.add(bookId);
    ordered.push(bookId);
  }
  // 若 volumes 里有 bookIds 未列出的卷，按 order 追加，避免丢卷。
  const extra = [...volumeTitles.entries()]
    .filter(([bookId]) => !seen.has(bookId))
    .sort((a, b) => (a[1].order ?? Number.MAX_SAFE_INTEGER) - (b[1].order ?? Number.MAX_SAFE_INTEGER));
  for (const [bookId] of extra) ordered.push(bookId);
  if (!ordered.length) return null;
  const volumes = ordered.map((bookId, index) => {
    const known = volumeTitles.get(bookId);
    return {
      bookId,
      title: normalizeTitle(known?.title || ''),
      order: index,
    };
  });
  const createdAt = Math.max(0, Math.floor(Number(definition.createdAt) || now));
  const deletedAt = Math.max(0, Math.floor(Number(definition.deletedAt) || 0));
  return {
    id,
    name: normalizeTitle(definition.name) || normalizeTitle(definition.title) || '未命名合订本',
    bookIds: ordered,
    volumes,
    coverBookId:
      definition.coverBookId !== undefined && definition.coverBookId !== null
        ? String(definition.coverBookId)
        : ordered[0],
    createdAt,
    updatedAt: Math.max(createdAt, Math.floor(Number(definition.updatedAt) || createdAt), deletedAt),
    deletedAt,
  };
}

/** 新建/更新手动合订本（调用方负责写回 wk.series）。 */
export function createSeriesDefinition({ id, name, bookIds, volumes, coverBookId } = {}, now = Date.now()) {
  return normalizeSeriesDefinition(
    {
      id: id || `series-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      bookIds,
      volumes,
      coverBookId,
      createdAt: now,
      updatedAt: now,
    },
    { now }
  );
}

function seriesBookIdOf(book) {
  return book && book.id !== undefined && book.id !== null ? String(book.id) : '';
}

function chapterCharsOf(chapter) {
  if (!chapter) return 0;
  const known = Number(chapter.chars);
  if (Number.isFinite(known) && known > 0) return known;
  const text = typeof chapter.text === 'string' ? chapter.text : '';
  return Array.from(text.replace(/\s+/g, '')).length || 1;
}

function chaptersOfBook(book) {
  if (!book) return [];
  if (Array.isArray(book.chapters) && book.chapters.length) return book.chapters;
  if (Array.isArray(book.toc) && book.toc.length) return book.toc;
  return [];
}

/**
 * 把合订本按卷拼接成一份连续目录：
 *   volumes: 每卷 [chapterStart, chapterEnd) 的全局下标区间、书名、分卷名、字数权重
 *   chapters: 全局有序章节，带 volumeIndex / localIndex / bookId 映射
 * 这是「跨卷无缝翻页」与「总进度 ↔ 各卷进度」的唯一数据来源，不修改 reader。
 */
export function stitchSeriesChapters(series, books = []) {
  const definition = normalizeSeriesDefinition(series, { index: 0 });
  const list = Array.isArray(books) ? books : [];
  const byId = new Map();
  for (const book of list) {
    const bookId = seriesBookIdOf(book);
    if (bookId) byId.set(bookId, book);
  }
  const volumes = [];
  const chapters = [];
  let globalIndex = 0;
  let totalChars = 0;
  const orderedIds = definition ? definition.bookIds : [];
  for (let volumeIndex = 0; volumeIndex < orderedIds.length; volumeIndex += 1) {
    const bookId = orderedIds[volumeIndex];
    const book = byId.get(bookId) || null;
    const definitionVolume = definition?.volumes?.[volumeIndex] || null;
    const sourceChapters = chaptersOfBook(book);
    const volumeTitle =
      normalizeTitle(definitionVolume?.title) ||
      normalizeTitle(book?.volumeLabel) ||
      normalizeTitle(book?.title) ||
      `第 ${volumeIndex + 1} 卷`;
    const chapterStart = globalIndex;
    let volumeChars = 0;
    const localChapters = [];
    for (let localIndex = 0; localIndex < sourceChapters.length; localIndex += 1) {
      const source = sourceChapters[localIndex] || {};
      const chars = chapterCharsOf(source);
      const title =
        normalizeTitle(source.title) ||
        normalizeTitle(source.chapterTitle) ||
        `第 ${localIndex + 1} 章`;
      const entry = {
        globalIndex,
        volumeIndex,
        volumeTitle,
        bookId,
        localIndex,
        title,
        href: typeof source.href === 'string' ? source.href : '',
        chars,
        text: typeof source.text === 'string' ? source.text : '',
      };
      chapters.push(entry);
      localChapters.push(entry);
      volumeChars += chars;
      globalIndex += 1;
    }
    totalChars += volumeChars;
    volumes.push({
      volumeIndex,
      bookId,
      title: volumeTitle,
      bookTitle: normalizeTitle(book?.title) || '',
      author: normalizeTitle(book?.author) || '',
      chapterStart,
      chapterEnd: globalIndex,
      chapterCount: localChapters.length,
      chars: volumeChars,
      missing: !book,
    });
  }
  return {
    seriesId: definition ? definition.id : '',
    name: definition ? definition.name : '',
    volumes,
    chapters,
    totalChapters: chapters.length,
    totalChars,
    hasMissingVolumes: volumes.some((volume) => volume.missing),
  };
}

/** 全局章节下标 → 所在卷与卷内下标；越界返回 null。 */
export function locateGlobalChapter(bundle, globalIndex) {
  if (!bundle || !Array.isArray(bundle.volumes)) return null;
  const index = Math.floor(Number(globalIndex));
  if (!Number.isFinite(index) || index < 0) return null;
  const volumes = bundle.volumes;
  let low = 0;
  let high = volumes.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const volume = volumes[mid];
    if (index < volume.chapterStart) high = mid - 1;
    else if (index >= volume.chapterEnd) low = mid + 1;
    else {
      const localIndex = index - volume.chapterStart;
      const source = bundle.chapters?.[index] || null;
      return {
        volumeIndex: mid,
        bookId: volume.bookId,
        localIndex,
        volumeTitle: volume.title,
        chapter: source
          ? {
              globalIndex: source.globalIndex,
              title: source.title,
              volumeIndex: source.volumeIndex,
              bookId: source.bookId,
              localIndex: source.localIndex,
              href: source.href,
              chars: source.chars,
            }
          : null,
      };
    }
  }
  return null;
}

/**
 * 卷边界信息：卷首/卷尾翻页时用于「无缝跨卷」判断。
 * 返回 null 表示下标越界；`nextVolume` / `prevVolume` 便于 reader 适配层连续翻页。
 */
export function volumeBoundaryAt(bundle, globalIndex) {
  const located = locateGlobalChapter(bundle, globalIndex);
  if (!located) return null;
  const volume = bundle.volumes[located.volumeIndex];
  const next = bundle.volumes[located.volumeIndex + 1] || null;
  const prev = bundle.volumes[located.volumeIndex - 1] || null;
  return {
    ...located,
    atVolumeStart: located.localIndex === 0,
    atVolumeEnd: located.localIndex === volume.chapterCount - 1,
    atBookStart: globalIndex === 0,
    atBookEnd: globalIndex === bundle.totalChapters - 1,
    nextVolume: next ? { volumeIndex: next.volumeIndex, bookId: next.bookId, title: next.title } : null,
    prevVolume: prev ? { volumeIndex: prev.volumeIndex, bookId: prev.bookId, title: prev.title } : null,
  };
}

/**
 * 各卷进度 → 合订本总进度（按卷字数加权；没有字数时按章节数）。
 * @param {object} bundle stitchSeriesChapters 的结果
 * @param {Record<string, number>} progressByVolume bookId → 0..1
 */
export function globalProgressFromVolumes(bundle, progressByVolume = {}) {
  if (!bundle || !Array.isArray(bundle.volumes) || !bundle.volumes.length) {
    return { percent: 0, weighted: 0, volumePercents: [] };
  }
  const useChars = bundle.totalChars > 0;
  const totalWeight = useChars
    ? bundle.totalChars
    : bundle.volumes.reduce((sum, volume) => sum + Math.max(1, volume.chapterCount), 0);
  let weighted = 0;
  const volumePercents = bundle.volumes.map((volume) => {
    const raw = Number(progressByVolume?.[volume.bookId]);
    const percent = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
    const weight = useChars ? volume.chars : Math.max(1, volume.chapterCount);
    weighted += percent * weight;
    return { bookId: volume.bookId, percent, weight };
  });
  const percent = totalWeight > 0 ? Math.max(0, Math.min(1, weighted / totalWeight)) : 0;
  return { percent, weighted, volumePercents, useChars };
}

/**
 * 合订本总进度 → 各卷进度（无损拆散 / 从总进度恢复各卷书签时使用）。
 * 返回 [{ bookId, percent, volumeIndex }]，权重口径与 globalProgressFromVolumes 一致。
 */
export function splitGlobalProgress(bundle, globalPercent) {
  if (!bundle || !Array.isArray(bundle.volumes) || !bundle.volumes.length) return [];
  const percent = Math.max(0, Math.min(1, Number(globalPercent) || 0));
  const useChars = bundle.totalChars > 0;
  const totalWeight = useChars
    ? bundle.totalChars
    : bundle.volumes.reduce((sum, volume) => sum + Math.max(1, volume.chapterCount), 0);
  const target = percent * totalWeight;
  let acc = 0;
  return bundle.volumes.map((volume) => {
    const weight = useChars ? volume.chars : Math.max(1, volume.chapterCount);
    const before = acc;
    acc += weight;
    const local = weight > 0 ? Math.max(0, Math.min(1, (target - before) / weight)) : 0;
    return { bookId: volume.bookId, volumeIndex: volume.volumeIndex, percent: local };
  });
}

/**
 * 合订本 → 阅读器可用的单书对象（只提供数据，不接管 reader）。
 * 章节正文来自各卷 book.chapters；缺少正文的卷以空章节占位并标记 missing。
 */
export function seriesToBook(bundle) {
  if (!bundle) return null;
  const chapters = (bundle.chapters || []).map((entry) => {
    return {
      index: entry.globalIndex,
      title: entry.title,
      volumeTitle: entry.volumeTitle,
      volumeIndex: entry.volumeIndex,
      bookId: entry.bookId,
      localIndex: entry.localIndex,
      href: entry.href,
      chars: entry.chars,
      text: typeof entry.text === 'string' ? entry.text : '',
    };
  });
  return {
    id: bundle.seriesId,
    title: bundle.name,
    kind: 'series',
    chapters,
    volumes: bundle.volumes,
    totalChapters: bundle.totalChapters,
    totalChars: bundle.totalChars,
  };
}

/**
 * 合并两份合订本定义（本机 ↔ Profile 同步）：按 updatedAt LWW，删除墓碑优先，
 * 平局用稳定序列化比较；结果幂等。bookIds 以胜者为准。
 */
export function mergeSeriesDefinitions(localList = [], remoteList = []) {
  const byKey = new Map();
  const put = (raw, index) => {
    const record = normalizeSeriesDefinition(raw, { index });
    if (!record) return;
    const previous = byKey.get(record.id);
    if (!previous) {
      byKey.set(record.id, record);
      return;
    }
    byKey.set(record.id, pickNewerSeriesRecord(previous, record));
  };
  (Array.isArray(localList) ? localList : []).forEach((raw, index) => put(raw, index));
  (Array.isArray(remoteList) ? remoteList : []).forEach((raw, index) => put(raw, index + 100000));
  return [...byKey.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function pickNewerSeriesRecord(left, right) {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt ? left : right;
  if ((left.deletedAt > 0) !== (right.deletedAt > 0)) return left.deletedAt > 0 ? left : right;
  const leftText = seriesStableStringify(left);
  const rightText = seriesStableStringify(right);
  if (leftText === rightText) return left;
  return rightText > leftText ? right : left;
}

function seriesStableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(seriesStableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${seriesStableStringify(value[key])}`).join(',')}}`;
}

/* ------------------------------------------------------------------ */
/* 七、浏览器挂载                                                      */
/* ------------------------------------------------------------------ */

if (typeof window !== 'undefined' && window && typeof window === 'object') {
  window.wkSeriesGroups = {
    groupBooks,
    parseVolume,
    normalizeTitle,
    normalizeSeriesDefinition,
    createSeriesDefinition,
    stitchSeriesChapters,
    locateGlobalChapter,
    volumeBoundaryAt,
    globalProgressFromVolumes,
    splitGlobalProgress,
    seriesToBook,
    mergeSeriesDefinitions,
  };
}


const SIDE_STORY_SUFFIX_RE = /(?:[\s\-·:：!！?？]*)(短篇集|短篇|番外篇?|外传|特别篇|特典|前传|后日谈|IF线|SP|EX|Extra|Short\s*Stories?)(?:[\s\-·:：0-9一二三四五六七八九十零〇.]+)?$/i;

function sideStoryRank(tag = '') {
  const t = String(tag || '').toLowerCase();
  if (t.includes('短篇') || t.includes('short')) return 10;
  if (t.includes('番外')) return 20;
  if (t.includes('外传')) return 30;
  if (t.includes('特别') || t === 'sp' || t === 'ex' || t === 'extra') return 40;
  return 50;
}

function bookSortKey(book) {
  const rawTitle = normalizeTitle(book?.title || '');
  const explicitSeries = normalizeTitle(book?.seriesName || book?.series || '');
  const parsed = parseVolume(rawTitle);
  if (parsed.matched) {
    const seriesTitle = explicitSeries || parsed.prefix || rawTitle;
    const order = Number.isFinite(parsed.order) ? parsed.order : 999999;
    return { seriesTitle, sKey: seriesKey(seriesTitle), order, rawTitle };
  }
  const sideMatch = rawTitle.match(SIDE_STORY_SUFFIX_RE);
  if (sideMatch) {
    const before = cleanPrefix(rawTitle.slice(0, sideMatch.index));
    if (isUsablePrefix(before)) {
      const seriesTitle = explicitSeries || before;
      return { seriesTitle, sKey: seriesKey(seriesTitle), order: 1000000 + sideStoryRank(sideMatch[1]), rawTitle };
    }
  }
  const volNum = Number(book?.volume);
  const seriesTitle = explicitSeries || rawTitle;
  const order = explicitSeries && Number.isFinite(volNum) ? volNum : 0;
  return { seriesTitle, sKey: seriesKey(seriesTitle), order, rawTitle };
}

/**
 * 系列优先 + 卷号自然序排序（阿拉伯小数/整数/中文数字/短篇外传）。
 * 同系列分卷按 1, 2, …, 8, 8.5, 9, 10, 11, 12, 短篇, 番外, 外传 依次排列。
 */
export function compareBooksBySeriesTitle(a, b) {
  const ka = bookSortKey(a);
  const kb = bookSortKey(b);
  if (ka.sKey !== kb.sKey) {
    const sc = ka.seriesTitle.localeCompare(kb.seriesTitle, 'zh-CN', { numeric: true, sensitivity: 'base' });
    if (sc !== 0) return sc;
    return ka.sKey.localeCompare(kb.sKey);
  }
  if (ka.order !== kb.order) return ka.order - kb.order;
  const tc = ka.rawTitle.localeCompare(kb.rawTitle, 'zh-CN', { numeric: true, sensitivity: 'base' });
  if (tc !== 0) return tc;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}
