/**
 * public/js/reader-marks.js — P4 阅读增强：按句选区 / 选词器 / 字符级跨段批注 / 插图集与分栏数据
 *
 * 设计约束：
 *  - 独立模块，不依赖也不修改 reader.js / pages.js / server.js；集成由后续 agent 调用 API。
 *  - 不落库：批注保存/删除交给宿主回调（onSave/onDelete），本模块只维护内存与渲染。
 *  - 纯函数与 DOM 分离：`window.wkReaderMarks.__test__` 可在浏览器/Node 直接断言。
 *  - 选区坐标全部是 UTF-16 半开区间（end exclusive），与 Flutter TextRange / 书签偏移一致。
 *
 * 主要导出：
 *   wkReaderMarks.sentenceRange(text, offset, {paragraphEnds})
 *   wkReaderMarks.wordRanges(text, {unit:'word'|'char', locale})
 *   wkReaderMarks.captureSelection({flow, chapterId, revision})
 *   wkReaderMarks.configure({flow, chapterId, revision, marks, onSave, ...})
 *   wkReaderMarks.setMarks(marks) / addMark / removeMark / refresh / clear
 *   wkReaderMarks.openEditor({mark, ranges, quote, chapterId, revision}) -> Promise
 *   wkReaderMarks.openTextPicker({text, initialRange, unit}) -> Promise<{start,end}|null>
 *   wkReaderMarks.illustrations.volumeIllustrations(...) / themeLayouts / galleryLayout(...)
 *
 * 样式：4 种标记（underline 1.3px / highlight α=.22|.28 / outline 档案折角框 / none）
 *       × 6 种配色（原色、琥珀、薄荷、湖蓝、蔷薇、紫藤；暗色与白 20% 混合）。
 */
(function (root, factory) {
  'use strict';
  var api = factory(root || {});
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.wkReaderMarks = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  /* ==========================================================================
     常量：标记样式 / 配色 / 上限
     ========================================================================== */

  var MAX_NOTE_LENGTH = 100000;
  var MAX_RANGES = 1000;
  var MAX_QUOTE_LENGTH = 12000;
  var MAX_PICKER_TEXT = 1024 * 1024;
  var MAX_VISIBLE_WINDOW = 24000;
  var DEFAULT_REVISION = '';

  /** 与 reader_underline.dart 的 ReaderMarkStyle 一一对应。 */
  var MARK_STYLES = Object.freeze([
    Object.freeze({ id: 'underline', label: '划线', stroke: 1.3 }),
    Object.freeze({ id: 'highlight', label: '高亮', alphaLight: 0.22, alphaDark: 0.28 }),
    Object.freeze({ id: 'outline', label: '边框', frame: 1 }),
    Object.freeze({ id: 'none', label: '无样式', stroke: 0 }),
  ]);

  /** 与 reader_underline.dart 的 ReaderMarkColor 一一对应。 */
  var MARK_COLORS = Object.freeze([
    Object.freeze({ id: 'ink', label: '原色', hex: null }),
    Object.freeze({ id: 'amber', label: '琥珀', hex: '#C69A32' }),
    Object.freeze({ id: 'mint', label: '薄荷', hex: '#4A9C83' }),
    Object.freeze({ id: 'blue', label: '湖蓝', hex: '#5289BB' }),
    Object.freeze({ id: 'rose', label: '蔷薇', hex: '#C87386' }),
    Object.freeze({ id: 'violet', label: '紫藤', hex: '#9773B7' }),
  ]);

  var STYLE_BY_ID = Object.create(null);
  MARK_STYLES.forEach(function (style) {
    STYLE_BY_ID[style.id] = style;
  });
  var COLOR_BY_ID = Object.create(null);
  MARK_COLORS.forEach(function (color) {
    COLOR_BY_ID[color.id] = color;
  });

  /* ==========================================================================
     小工具
     ========================================================================== */

  function clamp(value, min, max) {
    value = Number(value);
    if (!isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
  }

  function toInt(value, fallback) {
    value = Number(value);
    return Number.isSafeInteger(value) ? value : fallback;
  }

  function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
  }
  function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
  }

  /** 组合字符（emoji / 扩展汉字）边界；不测宽，只保证不劈开代理对。 */
  function graphemeBoundaries(text) {
    text = String(text == null ? '' : text);
    var out = [0];
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      try {
        var seg = new Intl.Segmenter('zh', { granularity: 'grapheme' });
        var it = seg.segment(text);
        var offset = 0;
        var result = [0];
        var iterator = it[Symbol.iterator]();
        var step = iterator.next();
        while (!step.done) {
          offset += step.value.segment.length;
          result.push(offset);
          step = iterator.next();
        }
        if (result.length && result[result.length - 1] === text.length) return result;
      } catch (err) {
        /* 降级到手工边界 */
      }
    }
    for (var i = 0; i < text.length; i += 1) {
      var code = text.charCodeAt(i);
      if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) i += 1;
      out.push(i + 1);
    }
    return out;
  }

  function floorBoundary(boundaries, target) {
    var low = 0,
      high = boundaries.length;
    while (low < high) {
      var mid = (low + high) >> 1;
      if (boundaries[mid] <= target) low = mid + 1;
      else high = mid;
    }
    return boundaries[clamp(low - 1, 0, boundaries.length - 1)];
  }

  function ceilBoundary(boundaries, target) {
    var low = 0,
      high = boundaries.length;
    while (low < high) {
      var mid = (low + high) >> 1;
      if (boundaries[mid] < target) low = mid + 1;
      else high = mid;
    }
    return boundaries[clamp(low, 0, boundaries.length - 1)];
  }

  function iteratorToArray(iterable) {
    if (iterable == null) return [];
    var iterator = typeof iterable.next === 'function' ? iterable : iterable[Symbol.iterator]();
    var out = [],
      step = iterator.next();
    while (!step.done) {
      out.push(step.value);
      step = iterator.next();
    }
    return out;
  }

  var segmenters = Object.create(null);
  function segmenter(locale, granularity) {
    var key = String(locale || 'zh') + '|' + granularity;
    if (segmenters[key] !== undefined) return segmenters[key];
    var value = null;
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      try {
        value = new Intl.Segmenter(locale || 'zh', { granularity: granularity });
      } catch (err) {
        value = null;
      }
    }
    segmenters[key] = value;
    return value;
  }

  /* ==========================================================================
     按句选区（对齐 reader_selection.dart 的 readerSentenceRange）
     ========================================================================== */

  var SENTENCE_ENDS = '。！？!?\n';
  var SENTENCE_CLOSES = '」』”’）】》〉"';

  /**
   * 返回包含 offset 的整句 [start, end)。规则与 Flutter 版一致：
   * 句读结束符 + 收尾引号/括号，句号仅在后接空白/收尾引号/段末时算句末。
   */
  function sentenceRangeDart(text, offset, paragraphEnds) {
    text = String(text == null ? '' : text);
    if (!text) return { start: 0, end: 0 };
    var at = clamp(Math.floor(Number(offset) || 0), 0, text.length - 1);
    var ends = Array.isArray(paragraphEnds) ? paragraphEnds : [];
    var lower = 0;
    var upper = text.length;
    for (var i = 0; i < ends.length; i += 1) {
      var end = Number(ends[i]);
      if (end <= at) lower = Math.max(lower, end);
      else {
        upper = Math.min(upper, end);
        break;
      }
    }
    function stop(index) {
      var ch = text[index];
      if (SENTENCE_ENDS.indexOf(ch) >= 0) return true;
      return (
        ch === '.' && (index + 1 === upper || !text[index + 1].trim() || SENTENCE_CLOSES.indexOf(text[index + 1]) >= 0)
      );
    }
    var start = at,
      finish = at;
    while (start > lower && !stop(start - 1)) start -= 1;
    while (start < at && (!text[start].trim() || SENTENCE_CLOSES.indexOf(text[start]) >= 0)) start += 1;
    while (finish < upper && !stop(finish)) finish += 1;
    if (finish < upper) finish += 1;
    while (finish < upper && SENTENCE_CLOSES.indexOf(text[finish]) >= 0) finish += 1;
    return { start: start, end: finish };
  }

  /**
   * 优先使用 `Intl.Segmenter('zh', {granularity:'sentence'})`，
   * 再用标点边界修正：包含句末闭合引号、跳过行首空白。
   */
  function sentenceRange(text, offset, options) {
    text = String(text == null ? '' : text);
    options = options || {};
    if (!text) return { start: 0, end: 0, text: '', segmented: false };
    var at = clamp(Math.floor(Number(offset) || 0), 0, text.length - 1);
    // 长按落在句末闭合引号/空白上时，归属前一句（不要跳到下一句）。
    var anchor = at;
    if (SENTENCE_CLOSES.indexOf(text[anchor]) >= 0 || !text[anchor].trim()) {
      var back = anchor;
      while (back > 0 && (SENTENCE_CLOSES.indexOf(text[back]) >= 0 || !text[back].trim())) back -= 1;
      if (SENTENCE_ENDS.indexOf(text[back]) >= 0) anchor = back;
    }
    var base = null;
    var seg = segmenter('zh', 'sentence');
    if (seg && !options.noSegmenter) {
      try {
        var parts = iteratorToArray(seg.segment(text));
        for (var i = 0; i < parts.length; i += 1) {
          var part = parts[i];
          if (anchor >= part.index && anchor < part.index + part.segment.length) {
            base = { start: part.index, end: part.index + part.segment.length };
            break;
          }
        }
      } catch (err) {
        base = null;
      }
    }
    var dart = sentenceRangeDart(text, anchor, options.paragraphEnds);
    if (!base) base = dart;
    var start = base.start;
    var end = base.end;
    // Intl 的句子边界偶尔不含收尾引号，用标点规则补齐；但不跨入下一句。
    while (end < text.length && SENTENCE_CLOSES.indexOf(text[end]) >= 0) end += 1;
    // 句首空白与收尾空白不纳入。
    while (start < anchor && !text[start].trim()) start += 1;
    while (end > start && !text[end - 1].trim()) end -= 1;
    // 段末句没有标点时，用 Dart 的标点边界兜底（仅在 base 过短时）。
    if (dart.end > end && dart.end <= base.end + 8) end = dart.end;
    return {
      start: start,
      end: end,
      text: text.slice(start, end),
      segmented: !!(seg && !options.noSegmenter),
    };
  }

  /** 拆分为整段所有句子（供导出/测试）。 */
  function sentenceRanges(text, options) {
    text = String(text == null ? '' : text);
    var out = [];
    if (!text) return out;
    var seg = segmenter('zh', 'sentence');
    if (seg) {
      try {
        iteratorToArray(seg.segment(text)).forEach(function (part) {
          var body = part.segment;
          var start = part.index;
          while (start < part.index + body.length && !text[start].trim()) start += 1;
          var end = part.index + body.length;
          while (end < text.length && SENTENCE_CLOSES.indexOf(text[end]) >= 0) end += 1;
          while (end > start && !text[end - 1].trim()) end -= 1;
          if (end > start) out.push({ start: start, end: end, text: text.slice(start, end) });
        });
        if (out.length) return out;
      } catch (err) {
        /* fallthrough */
      }
    }
    var cursor = 0;
    while (cursor < text.length) {
      var range = sentenceRangeDart(text, cursor);
      if (range.end <= cursor) break;
      out.push({ start: range.start, end: range.end, text: text.slice(range.start, range.end) });
      cursor = Math.max(range.end, cursor + 1);
    }
    return out;
  }

  /* ==========================================================================
     选词器：Intl.Segmenter('zh-CN', {granularity:'word'}) + 前向最大匹配降级
     ========================================================================== */

  // 轻量离线词表：Intl.Segmenter 缺失时兜底；不追求词典级精度，保证不劈开词。
  var FALLBACK_WORDS = (
    '我们 你们 他们 她们 它们 自己 大家 别人 什么 怎么 怎样 为什么 因为 所以 但是 可是 如果 虽然 已经 还是 就是 ' +
    '不是 没有 可以 可能 应该 需要 一定 现在 如今 后来 从前 以前 以后 时候 时间 地方 东西 事情 问题 世界 生活 ' +
    '心里 心中 眼里 眼前 手里 身边 身上 脸上 声音 目光 眼睛 眼泪 笑容 夜色 天空 阳光 月光 灯光 风声 雨水 雪花 ' +
    '父亲 母亲 哥哥 姐姐 弟弟 妹妹 孩子 老人 少年 姑娘 先生 夫人 小姐 朋友 客人 老师 学生 医生 作者 读者 ' +
    '一个 一些 一样 一起 一直 一定 一切 一边 一面 一次 一年 一天 一夜 一点 一条 一片 一种 一座 一本 一句 ' +
    '两个 两人 三天 多年 无数 许多 很多 所有 每个 任何 其他 另外 其中 之间 之中 之后 之前 之外 以内 以上 ' +
    '第一 第二 最后 最初 突然 忽然 终于 果然 竟然 居然 依然 仍然 总是 常常 往往 刚刚 马上 立刻 渐渐 慢慢 ' +
    '轻轻 悄悄 静静 缓缓 微微 深深 远远 近近 高高 低低 大聲 大声 小声 低声 轻声 笑声 哭声 歌声 叫声 ' +
    '看着 看见 看到 听见 听到 想起 想到 记得 忘记 知道 觉得 认为 发现 感到 感觉 明白 理解 喜欢 讨厌 ' +
    '走开 走进 走出 走来 走去 站起 坐下 躺下 抬头 低头 回头 转身 点头 摇头 伸手 抬手 握手 放手 ' +
    '打开 关闭 拿起 放下 放下 送给 交给 得到 失去 找到 寻找 等待 等候 回来 回去 出来 出去 进来 进去 ' +
    '读书 写字 说话 问道 回答 笑道 哭着 笑着 说着 想着 看着 听着 吃着 喝着 睡着 醒来 ' +
    '中国 外国 城市 乡村 山上 山下 河边 海边 门口 窗外 屋里 院内 路上 街上 店里 书中 ' +
    '春天 夏天 秋天 冬天 清晨 傍晚 半夜 中午 今天 明天 昨天 今年 去年 明年 ' +
    '红色 白色 黑色 蓝色 绿色 黄色 灰色 金色 银色 青色 紫色 ' +
    '一本 一部 一篇 一章 一卷 一行 一段 一句 一字 一笔 一画 一声 一眼 一口 一步 ' +
    '不知 不觉 不由 不仅 不但 不过 不再 不曾 不必 不用 不同 不少 不久 不断 不停 ' +
    '如此 这样 那样 这些 那些 这里 那里 哪里 这么 那么 多么 多少 几个 几天 几次 ' +
    '于是 因此 然而 而且 并且 或者 还是 而是 只是 只有 只要 除了 关于 对于 由于 为了 ' +
    '心中 心头 心底 心事 心情 心思 心意 心头 心口 心肠 心灵 心境 ' +
    '天地 天下 天上 地下 地上 人间 世上 世间 江湖 江山 山河 风景 风光 ' +
    '回头 抬头 低头 点头 摇头 眉头 额头 肩头 手头 心头 舌头 骨头 石头 木头 ' +
    '一日 一月 一年 一时 一刻 一分 一秒 一生 一世 一辈子 ' +
    '不知 不觉 不停 不住 不断 不尽 不已 不堪 不妙 不利 不幸 '
  )
    .split(/\s+/)
    .filter(Boolean);

  var fallbackWordSet = new Set(FALLBACK_WORDS);

  function setFallbackWords(words) {
    if (!words) return;
    fallbackWordSet = new Set(Array.from(words).filter(Boolean));
  }

  var HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
  var WORDISH_RE = /[\p{L}\p{N}]/u;
  var LATIN_WORD_RE = /[A-Za-z0-9_'\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]+/;

  function isWordish(text) {
    if (!text) return false;
    try {
      return WORDISH_RE.test(text);
    } catch (err) {
      return /[A-Za-z0-9\u4e00-\u9fa5]/.test(text);
    }
  }

  /** 前向最大匹配：只切汉字串，其它文字按字母/数字连续段。 */
  function forwardMaximumRanges(text) {
    var out = [];
    var boundaries = graphemeBoundaries(text);
    var i = 0;
    while (i < text.length) {
      var ch = text[i];
      if (!ch.trim()) {
        i += 1;
        continue;
      }
      if (HAN_RE.test(ch)) {
        var matched = 0;
        var max = Math.min(8, text.length - i);
        for (var size = max; size >= 1; size -= 1) {
          var candidate = text.slice(i, i + size);
          // 只允许整字边界上的候选词
          if (boundaries.indexOf(i + size) < 0) continue;
          if (size === 1 || fallbackWordSet.has(candidate)) {
            matched = size;
            break;
          }
        }
        if (!matched) matched = 1;
        out.push({ start: i, end: i + matched, text: text.slice(i, i + matched) });
        i += matched;
        continue;
      }
      var rest = text.slice(i);
      var word = LATIN_WORD_RE.exec(rest);
      if (word && word.index === 0) {
        out.push({ start: i, end: i + word[0].length, text: word[0] });
        i += word[0].length;
        continue;
      }
      i += 1;
    }
    return out;
  }

  function charRanges(text) {
    text = String(text == null ? '' : text);
    var boundaries = graphemeBoundaries(text);
    var out = [];
    for (var i = 0; i + 1 < boundaries.length; i += 1) {
      var value = text.slice(boundaries[i], boundaries[i + 1]);
      if (!value.trim()) continue;
      out.push({ start: boundaries[i], end: boundaries[i + 1], text: value });
    }
    return out;
  }

  function wordRanges(text, options) {
    text = String(text == null ? '' : text);
    options = options || {};
    if (!text) return [];
    if (options.unit === 'char') return charRanges(text);
    var seg = segmenter(options.locale || 'zh-CN', 'word');
    if (seg && !options.forceFallback) {
      try {
        var out = [];
        iteratorToArray(seg.segment(text)).forEach(function (part) {
          var value = part.segment;
          if (!value || !value.trim()) return;
          if (part.isWordLike === false || !isWordish(value)) return;
          out.push({ start: part.index, end: part.index + value.length, text: value });
        });
        if (out.length) return out;
      } catch (err) {
        /* fallthrough */
      }
    }
    return forwardMaximumRanges(text);
  }

  /** 指针命中的词：offset 落在词内则返回该词，否则返回最近的相邻词。 */
  function wordAt(text, offset, options) {
    var ranges = wordRanges(text, options);
    if (!ranges.length) return null;
    offset = clamp(offset, 0, text.length - 1);
    for (var i = 0; i < ranges.length; i += 1) {
      if (offset >= ranges[i].start && offset < ranges[i].end) return ranges[i];
      if (ranges[i].start > offset) return ranges[i];
    }
    return ranges[ranges.length - 1];
  }

  /* ==========================================================================
     跨段批注坐标：校验 / 排序 / 合并 / 拆分 / 摘录
     ========================================================================== */

  function isValidPoint(paragraph, offset) {
    return (
      Number.isSafeInteger(paragraph) &&
      paragraph >= 0 &&
      paragraph <= 1000000 &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset <= 100000000
    );
  }

  function comparePoint(aParagraph, aOffset, bParagraph, bOffset) {
    return aParagraph === bParagraph ? aOffset - bOffset : aParagraph - bParagraph;
  }

  function normalizeRange(raw, fallbackRevision) {
    if (!raw || typeof raw !== 'object') throw new Error('批注范围格式有误');
    var range = {
      chapterId: toInt(raw.chapterId, NaN),
      startParagraph: toInt(raw.startParagraph, NaN),
      startOffset: toInt(raw.startOffset, NaN),
      endParagraph: toInt(raw.endParagraph, NaN),
      endOffset: toInt(raw.endOffset, NaN),
      contentRevision:
        typeof raw.contentRevision === 'string' ? raw.contentRevision : fallbackRevision || DEFAULT_REVISION,
    };
    if (!isValidRange(range)) throw new Error('批注范围无效');
    return range;
  }

  function isValidRange(range) {
    return (
      !!range &&
      Number.isSafeInteger(range.chapterId) &&
      range.chapterId > 0 &&
      range.chapterId <= 0x7fffffff &&
      isValidPoint(range.startParagraph, range.startOffset) &&
      isValidPoint(range.endParagraph, range.endOffset) &&
      (range.startParagraph < range.endParagraph ||
        (range.startParagraph === range.endParagraph && range.startOffset < range.endOffset))
    );
  }

  function compareRanges(a, b) {
    if (a.chapterId !== b.chapterId) return a.chapterId - b.chapterId;
    var start = comparePoint(a.startParagraph, a.startOffset, b.startParagraph, b.startOffset);
    if (start !== 0) return start;
    return comparePoint(a.endParagraph, a.endOffset, b.endParagraph, b.endOffset);
  }

  function sameRange(a, b) {
    return (
      a.chapterId === b.chapterId &&
      a.startParagraph === b.startParagraph &&
      a.startOffset === b.startOffset &&
      a.endParagraph === b.endParagraph &&
      a.endOffset === b.endOffset &&
      (a.contentRevision || '') === (b.contentRevision || '')
    );
  }

  /**
   * 规范化一组范围：排序 → 同段/相邻重叠合并 → 去重。
   * 与 canonicalReaderUnderlineRanges 语义一致；不填补未选中的隐藏文字。
   */
  function canonicalRanges(ranges, options) {
    options = options || {};
    if (!Array.isArray(ranges) || !ranges.length) return [];
    if (ranges.length > MAX_RANGES) throw new Error('划线位置数量超过上限');
    var chapterOrder = options.chapterOrder ? Array.from(options.chapterOrder) : null;
    var index = chapterOrder
      ? new Map(
          chapterOrder.map(function (id, i) {
            return [id, i];
          })
        )
      : null;
    var normalized = ranges.map(function (raw) {
      return normalizeRange(raw, options.contentRevision);
    });
    normalized.sort(function (a, b) {
      var chapter = index
        ? (index.get(a.chapterId) == null ? -1 : index.get(a.chapterId)) -
          (index.get(b.chapterId) == null ? -1 : index.get(b.chapterId))
        : a.chapterId - b.chapterId;
      if (chapter) return chapter;
      return compareRanges(a, b);
    });
    var merged = [];
    normalized.forEach(function (range) {
      var last = merged[merged.length - 1];
      if (
        !last ||
        last.chapterId !== range.chapterId ||
        last.contentRevision !== range.contentRevision ||
        comparePoint(last.endParagraph, last.endOffset, range.startParagraph, range.startOffset) < 0
      ) {
        merged.push(range);
        return;
      }
      if (comparePoint(range.endParagraph, range.endOffset, last.endParagraph, last.endOffset) > 0) {
        merged[merged.length - 1] = {
          chapterId: last.chapterId,
          startParagraph: last.startParagraph,
          startOffset: last.startOffset,
          endParagraph: range.endParagraph,
          endOffset: range.endOffset,
          contentRevision: last.contentRevision,
        };
      }
    });
    return merged;
  }

  function cloneRange(range) {
    return {
      chapterId: range.chapterId,
      startParagraph: range.startParagraph,
      startOffset: range.startOffset,
      endParagraph: range.endParagraph,
      endOffset: range.endOffset,
      contentRevision: range.contentRevision || '',
    };
  }

  /** 把一个跨段范围拆成逐段范围（对齐 reader_selection.dart 的片段上报）。 */
  function splitRangeByParagraph(range, paragraphLengths) {
    var out = [];
    if (!isValidRange(range)) return out;
    var lengths =
      paragraphLengths ||
      function () {
        return Infinity;
      };
    function lengthOf(p) {
      if (typeof lengths === 'function') return lengths(p);
      if (Array.isArray(lengths)) return Number(lengths[p]);
      if (lengths && typeof lengths === 'object') return Number(lengths[p]);
      return Infinity;
    }
    for (var p = range.startParagraph; p <= range.endParagraph; p += 1) {
      var start = p === range.startParagraph ? range.startOffset : 0;
      var end = p === range.endParagraph ? range.endOffset : lengthOf(p);
      if (!isFinite(end)) end = p === range.endParagraph ? range.endOffset : range.endOffset;
      if (end > start)
        out.push({
          chapterId: range.chapterId,
          startParagraph: p,
          startOffset: start,
          endParagraph: p,
          endOffset: end,
          contentRevision: range.contentRevision || '',
        });
    }
    return out;
  }

  /** 相邻段范围合并为一段跨段范围（仅同章同 revision）。 */
  function mergeAdjacentRanges(ranges, paragraphLengths) {
    var list = canonicalRanges(ranges);
    var merged = [];
    list.forEach(function (range) {
      var last = merged[merged.length - 1];
      var adjacent =
        last &&
        last.chapterId === range.chapterId &&
        last.contentRevision === range.contentRevision &&
        last.endParagraph + 1 === range.startParagraph &&
        (!paragraphLengths ||
          last.endOffset >=
            (typeof paragraphLengths === 'function'
              ? paragraphLengths(last.endParagraph)
              : paragraphLengths[last.endParagraph]));
      if (adjacent) {
        last.endParagraph = range.endParagraph;
        last.endOffset = range.endOffset;
      } else {
        merged.push(cloneRange(range));
      }
    });
    return merged;
  }

  function rangeQuote(ranges, paragraphText) {
    var parts = [];
    var size = 0;
    canonicalRanges(ranges).forEach(function (range) {
      for (var p = range.startParagraph; p <= range.endParagraph; p += 1) {
        var text = String(paragraphText(range.chapterId, p) == null ? '' : paragraphText(range.chapterId, p));
        if (!text) continue;
        var start = p === range.startParagraph ? range.startOffset : 0;
        var end = p === range.endParagraph ? range.endOffset : text.length;
        start = clamp(start, 0, text.length);
        end = clamp(end, 0, text.length);
        if (end <= start) continue;
        var part = text.slice(start, end);
        size += part.length + (parts.length ? 2 : 0);
        if (size > MAX_QUOTE_LENGTH) throw new Error('摘录过长，请选择不超过 12000 字的内容');
        parts.push(part);
      }
    });
    return parts.join('\n\n');
  }

  function encodeRanges(ranges) {
    return canonicalRanges(ranges).map(function (range) {
      var out = {
        chapterId: range.chapterId,
        startParagraph: range.startParagraph,
        startOffset: range.startOffset,
        endParagraph: range.endParagraph,
        endOffset: range.endOffset,
      };
      if (range.contentRevision) out.contentRevision = range.contentRevision;
      return out;
    });
  }

  function decodeRanges(raw) {
    if (raw == null) return [];
    var list = raw;
    if (!Array.isArray(raw) && raw && typeof raw === 'object') list = [raw];
    if (!Array.isArray(list) || list.length > MAX_RANGES) throw new Error('划线位置数量或格式有误');
    return canonicalRanges(list);
  }

  function annotationDefaults(overrides) {
    overrides = overrides || {};
    return {
      style: STYLE_BY_ID[overrides.style] ? overrides.style : 'underline',
      color: COLOR_BY_ID[overrides.color] ? overrides.color : 'ink',
      note: String(overrides.note == null ? '' : overrides.note).slice(0, MAX_NOTE_LENGTH),
      updatedAt: toInt(overrides.updatedAt, 0) || 0,
    };
  }

  /* ==========================================================================
     视觉：颜色混合 / 样式描述
     ========================================================================== */

  function parseHex(hex) {
    if (!hex || typeof hex !== 'string') return null;
    var value = hex.replace('#', '').trim();
    if (value.length === 3)
      value = value
        .split('')
        .map(function (c) {
          return c + c;
        })
        .join('');
    if (!/^[0-9a-fA-F]{6}$/.test(value)) return null;
    return {
      r: parseInt(value.slice(0, 2), 16),
      g: parseInt(value.slice(2, 4), 16),
      b: parseInt(value.slice(4, 6), 16),
    };
  }

  function toHex(rgb) {
    function pad(n) {
      return clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
    }
    return '#' + pad(rgb.r) + pad(rgb.g) + pad(rgb.b);
  }

  function mixRgb(a, b, t) {
    t = clamp(t, 0, 1);
    return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
  }

  /** 暗色下与白 20% 混合（reader_mark_style.dart 的 readerMarkInk）。 */
  function markInk(colorId, dark, fallbackHex) {
    var color = COLOR_BY_ID[colorId] || COLOR_BY_ID.ink;
    var ink = parseHex(color.hex) || parseHex(fallbackHex) || { r: 24, g: 35, b: 44 };
    if (!dark) return toHex(ink);
    return toHex(mixRgb(ink, { r: 255, g: 255, b: 255 }, 0.2));
  }

  /** 高亮底色透明度：浅色 .22 / 暗色 .28。 */
  function markTint(colorId, dark, fallbackHex) {
    var ink = parseHex(markInk(colorId, dark, fallbackHex));
    var alpha = dark ? 0.28 : 0.22;
    return 'rgba(' + ink.r + ',' + ink.g + ',' + ink.b + ',' + alpha + ')';
  }

  function markStyleCss(styleId, colorId, dark, fallbackHex) {
    var style = STYLE_BY_ID[styleId] || STYLE_BY_ID.underline;
    var ink = markInk(colorId, dark, fallbackHex);
    if (style.id === 'underline') {
      return {
        kind: 'underline',
        textDecoration: 'underline 1.3px ' + ink,
        underlineOffset: '0.12em',
        color: ink,
        background: 'transparent',
      };
    }
    if (style.id === 'highlight') {
      return {
        kind: 'highlight',
        textDecoration: 'none',
        color: ink,
        background: markTint(colorId, dark, fallbackHex),
      };
    }
    if (style.id === 'outline') {
      return {
        kind: 'outline',
        textDecoration: 'none',
        color: ink,
        background: 'transparent',
        frameAlpha: dark ? 0.65 : 0.42,
      };
    }
    return { kind: 'none', textDecoration: 'none', color: null, background: 'transparent' };
  }

  /* ==========================================================================
     插图集 / 分栏排版数据（纯函数）
     ========================================================================== */

  var ILLUSTRATION_CHAPTER_RE = /插[图圖畫画絵]|彩[页頁]|イラスト|illustration/i;
  var IMAGE_MARKER = '<!--image-->';
  var EPUB_IMAGE_SUFFIX = '<!--epub-image:';
  var IMAGE_PATH_RE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

  function stripImageMarker(paragraph) {
    var text = String(paragraph == null ? '' : paragraph).trim();
    if (text.indexOf(IMAGE_MARKER) !== 0) return null;
    var end = text.indexOf(IMAGE_MARKER, IMAGE_MARKER.length);
    if (end < 0) return null;
    var raw = text.slice(IMAGE_MARKER.length, end).trim();
    if (!raw) return null;
    var tail = text.slice(end + IMAGE_MARKER.length).trim();
    var layout = null;
    if (tail) {
      if (tail.indexOf(EPUB_IMAGE_SUFFIX) !== 0 || tail.slice(-3) !== '-->') return null;
      layout = {};
      var body = tail.slice(EPUB_IMAGE_SUFFIX.length, tail.length - 3);
      body.split(';').forEach(function (part) {
        var pair = part.split('=');
        if (pair.length === 2) layout[pair[0]] = pair[1];
      });
    }
    return { url: raw, layout: layout };
  }

  function illustrationUrl(paragraph) {
    var info = stripImageMarker(paragraph);
    return info ? info.url : null;
  }

  function illustrationLayout(paragraph) {
    var info = stripImageMarker(paragraph);
    return info ? info.layout : null;
  }

  /** 小尺寸 EPUB 注释图标不算整页插图（对齐 reader_volume_illustrations.dart）。 */
  function isNoteIcon(paragraph) {
    var layout = illustrationLayout(paragraph);
    if (!layout || !layout.w) return false;
    var match = /^(\d+(?:\.\d+)?|\.\d+)(em|rem|px|pt)?$/.exec(String(layout.w).toLowerCase());
    if (!match) return false;
    var value = parseFloat(match[1]);
    var unit = match[2] || '';
    if (!isFinite(value)) return false;
    if (unit === 'em' || unit === 'rem') return value <= 4;
    if (unit === 'pt') return (value * 96) / 72 < 80;
    return value < 80;
  }

  /**
   * 扫描本卷插图。
   * chapters: [{title, volumeTitle?, volumeId?, paragraphs?: string[]}]
   * options: {index, known: Map|{index: paragraphs}, failed?: number[]}
   * 返回 {volume:{title,start,end}, images:[{url,chapterIndex,paragraphIndex,layout,dedicated}], pending, failed}
   */
  function volumeIllustrations(chapters, options) {
    options = options || {};
    chapters = Array.isArray(chapters) ? chapters : [];
    var index = clamp(toInt(options.index, 0), 0, Math.max(0, chapters.length - 1));
    var volumeTitle = null;
    var start = 0;
    var end = chapters.length;
    if (chapters.length) {
      var current = chapters[index] || {};
      volumeTitle = current.volumeTitle != null ? String(current.volumeTitle) : '';
      start = index;
      while (
        start > 0 &&
        (chapters[start - 1].volumeTitle == null ? '' : String(chapters[start - 1].volumeTitle)) === volumeTitle
      )
        start -= 1;
      end = index + 1;
      while (
        end < chapters.length &&
        (chapters[end].volumeTitle == null ? '' : String(chapters[end].volumeTitle)) === volumeTitle
      )
        end += 1;
      // 无分卷信息时整本视为一卷。
      if (!volumeTitle && start === index && end === index + 1) {
        start = 0;
        end = chapters.length;
      }
    }
    var known = options.known || {};
    function paragraphsOf(chapterIndex, chapter) {
      if (known && typeof known.get === 'function') return known.get(chapterIndex);
      if (known && Object.prototype.hasOwnProperty.call(known, chapterIndex)) return known[chapterIndex];
      if (chapter && Array.isArray(chapter.paragraphs)) return chapter.paragraphs;
      return null;
    }
    var images = [];
    var pending = [];
    var failed = Array.isArray(options.failed) ? options.failed.slice() : [];
    for (var i = start; i < end; i += 1) {
      var paragraphs = paragraphsOf(i, chapters[i]);
      if (!paragraphs) {
        pending.push(i);
        continue;
      }
      for (var p = 0; p < paragraphs.length; p += 1) {
        var url = illustrationUrl(paragraphs[p]);
        if (!url || isNoteIcon(paragraphs[p])) continue;
        images.push({
          url: url,
          chapterIndex: i,
          paragraphIndex: p,
          layout: illustrationLayout(paragraphs[p]),
          dedicated: ILLUSTRATION_CHAPTER_RE.test(String(chapters[i].title || '')),
        });
      }
    }
    // 独立插图章节优先载入；其余按章节顺序。
    pending.sort(function (a, b) {
      var pa = ILLUSTRATION_CHAPTER_RE.test(String(chapters[a].title || '')) ? 0 : 1;
      var pb = ILLUSTRATION_CHAPTER_RE.test(String(chapters[b].title || '')) ? 0 : 1;
      return pa !== pb ? pa - pb : a - b;
    });
    var seen = new Set();
    images = images.filter(function (item) {
      if (seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    });
    return {
      volume: { title: volumeTitle || '', start: start, end: end },
      images: images,
      urls: images.map(function (item) {
        return item.url;
      }),
      pending: pending,
      failed: failed,
      loading: pending.length > 0,
    };
  }

  function dedicatedIllustrationChapters(chapters, options) {
    options = options || {};
    var start = clamp(toInt(options.start, 0), 0, chapters.length);
    var end = clamp(toInt(options.end, chapters.length), start, chapters.length);
    var out = [];
    for (var i = start; i < end; i += 1) {
      if (ILLUSTRATION_CHAPTER_RE.test(String(chapters[i].title || ''))) out.push(i);
    }
    return out;
  }

  /** 8 套阅读视觉主题的插图/分栏参数（对齐 reading_visual_theme.dart）。 */
  var THEME_LAYOUTS = Object.freeze([
    {
      id: 'archive',
      label: '阅读档案',
      description: '档案索引 · 阅读分析',
      background: '#F7F8F6',
      ink: '#18232C',
      muted: '#66727B',
      accent: '#2E769E',
      secondary: '#C8D9E0',
      dark: false,
      serif: false,
      columnsWide: 4,
      columnsNarrow: 2,
      gutter: 12,
      aspect: 0.72,
      radius: 16,
      captionLines: 2,
    },
    {
      id: 'shelf',
      label: '书架索引',
      description: '书架陈列 · 藏书目录',
      background: '#EEF4F0',
      ink: '#183A30',
      muted: '#5C6C63',
      accent: '#3E7361',
      secondary: '#BED3C7',
      dark: false,
      serif: false,
      columnsWide: 4,
      columnsNarrow: 2,
      gutter: 12,
      aspect: 0.72,
      radius: 16,
      captionLines: 2,
    },
    {
      id: 'editorial',
      label: '阅读年表',
      description: '纵向年表 · 阅读轨迹',
      background: '#FAF6E9',
      ink: '#353126',
      muted: '#6F6854',
      accent: '#9B8141',
      secondary: '#DAD0AD',
      dark: false,
      serif: true,
      columnsWide: 3,
      columnsNarrow: 2,
      gutter: 14,
      aspect: 0.68,
      radius: 12,
      captionLines: 3,
    },
    {
      id: 'constellation',
      label: '星港夜航',
      description: '月下星港 · 阅读航迹',
      background: '#101629',
      ink: '#E9EDF7',
      muted: '#A5B0CD',
      accent: '#B4A3F5',
      secondary: '#334267',
      dark: true,
      serif: false,
      columnsWide: 4,
      columnsNarrow: 2,
      gutter: 10,
      aspect: 0.72,
      radius: 18,
      captionLines: 2,
    },
    {
      id: 'signal',
      label: '行动档案',
      description: '战术归档 · 阅读行动',
      background: '#F0F1E8',
      ink: '#1C292A',
      muted: '#5F6F69',
      accent: '#4F7E6C',
      secondary: '#C8D098',
      dark: false,
      serif: false,
      columnsWide: 4,
      columnsNarrow: 2,
      gutter: 10,
      aspect: 0.72,
      radius: 10,
      captionLines: 2,
    },
    {
      id: 'score',
      label: '青春频率',
      description: '耳机电波 · 阅读节律',
      background: '#FFF4F3',
      ink: '#352F44',
      muted: '#786275',
      accent: '#C84D76',
      secondary: '#F0BACD',
      dark: false,
      serif: false,
      columnsWide: 4,
      columnsNarrow: 2,
      gutter: 12,
      aspect: 0.72,
      radius: 20,
      captionLines: 2,
    },
    {
      id: 'ink',
      label: '云间书信',
      description: '玉色长风 · 纸上云信',
      background: '#F6F4E9',
      ink: '#233E3B',
      muted: '#607167',
      accent: '#A4473A',
      secondary: '#B8D1C7',
      dark: false,
      serif: true,
      columnsWide: 3,
      columnsNarrow: 2,
      gutter: 16,
      aspect: 0.66,
      radius: 8,
      captionLines: 3,
    },
    {
      id: 'festival',
      label: '晴空来信',
      description: '晴空列车 · 旅途书简',
      background: '#F2F8FB',
      ink: '#1B3D54',
      muted: '#566F7D',
      accent: '#E47843',
      secondary: '#AECEDF',
      dark: false,
      serif: false,
      columnsWide: 4,
      columnsNarrow: 2,
      gutter: 12,
      aspect: 0.72,
      radius: 16,
      captionLines: 2,
    },
  ]);

  var THEME_BY_ID = Object.create(null);
  THEME_LAYOUTS.forEach(function (theme) {
    THEME_BY_ID[theme.id] = theme;
  });

  function themeLayout(id) {
    return THEME_BY_ID[id] || THEME_BY_ID.archive;
  }

  /**
   * 画廊分栏：沿用原版 maxCrossAxisExtent=240 / childAspectRatio=.72 /
   * spacing=16，主题决定列数与间距（宽屏 4 列 / 窄屏 2 列主题偏好）。
   */
  function galleryLayout(input) {
    input = input || {};
    var theme = themeLayout(input.theme);
    var width = Math.max(320, Number(input.width) || 390);
    var count = Math.max(0, toInt(input.count, 0));
    var margin = input.margin == null ? 24 : Number(input.margin);
    var maxExtent = input.maxExtent == null ? 240 : Number(input.maxExtent);
    var gap = input.gap == null ? 16 : Number(input.gap);
    var available = Math.max(1, width - margin * 2);
    var byExtent = Math.max(1, Math.ceil(available / (maxExtent + gap)));
    var columns = Math.min(byExtent, width >= 560 ? theme.columnsWide : theme.columnsNarrow);
    columns = Math.max(1, Math.min(columns, byExtent));
    var cellWidth = (available - gap * (columns - 1)) / columns;
    var cellHeight = cellWidth / theme.aspect;
    var rows = count ? Math.ceil(count / columns) : 0;
    return {
      theme: theme.id,
      artAsset: 'assets/reading_previews/' + theme.id + '-117.webp',
      width: width,
      margin: margin,
      gap: gap,
      columns: columns,
      rows: rows,
      cellWidth: Math.round(cellWidth * 100) / 100,
      cellHeight: Math.round(cellHeight * 100) / 100,
      aspect: theme.aspect,
      radius: theme.radius,
      captionLines: theme.captionLines,
      count: count,
    };
  }

  /** 竖排/横排分栏排版参数（供阅读器后续集成）。 */
  function typographyLayout(input) {
    input = input || {};
    var width = Math.max(200, Number(input.width) || 390);
    var height = Math.max(200, Number(input.height) || 844);
    var margin = input.margin == null ? 22 : Number(input.margin);
    var fontSize = clamp(Number(input.fontSize) || 19, 10, 27);
    var lineHeight = input.lineHeight == null ? 1.8 : Number(input.lineHeight);
    var gap = input.gap == null ? 32 : Number(input.gap);
    var vertical = !!input.vertical;
    var across = vertical ? height : width;
    var columnWidth = fontSize * lineHeight;
    var usable = Math.max(1, across - margin * 2);
    var columns = Math.max(1, Math.floor((usable + gap) / (columnWidth + gap)));
    return {
      vertical: vertical,
      fontSize: fontSize,
      lineHeight: lineHeight,
      columnWidth: Math.round(columnWidth * 100) / 100,
      gap: gap,
      columns: columns,
      usable: Math.round(usable * 100) / 100,
      margin: margin,
      orientation: vertical ? 'vertical-rl' : 'horizontal-tb',
    };
  }

  /* ==========================================================================
     DOM：状态与样式
     ========================================================================== */

  var runtime = {
    installed: false,
    enabled: false,
    flow: null,
    scrollRoot: null,
    chapterId: 0,
    revision: '',
    // P0-06：连续滚动时会同时可见多章；null = 只渲染 chapterId 当前章。
    activeChapters: null,
    overlayHidden: false,
    marks: [],
    options: {},
    overlay: null,
    styleEl: null,
    geometry: { rects: [], highlights: [] },
    highlightNames: [],
    raf: 0,
    themeDark: false,
    pickerSeq: 0,
    editorSeq: 0,
    menu: null,
    longPressTimer: 0,
    longPressAt: 0,
    longPressFired: false,
    suppressSelection: false,
    lastSelection: null,
    bound: null,
    observer: null,
  };

  function doc() {
    return typeof document !== 'undefined' ? document : null;
  }

  function elementOf(target) {
    var d = doc();
    if (!d || target == null) return null;
    if (typeof target === 'string') {
      try {
        return d.querySelector(target);
      } catch (err) {
        return null;
      }
    }
    return target.nodeType === 1 ? target : null;
  }

  function themeIsDark() {
    var d = doc();
    if (!d) return false;
    var rootEl = d.documentElement;
    if (!rootEl) return false;
    if (rootEl.getAttribute('data-theme') === 'dark') return true;
    if (rootEl.classList && rootEl.classList.contains('dark')) return true;
    var body = d.body;
    if (body && body.classList && (body.classList.contains('theme-night') || body.classList.contains('theme-dark')))
      return true;
    try {
      if (
        rootEl.getAttribute('data-theme') == null &&
        typeof matchMedia === 'function' &&
        matchMedia('(prefers-color-scheme: dark)').matches
      )
        return true;
    } catch (err) {
      /* ignore */
    }
    return false;
  }

  function styleIdFor(style, color) {
    return 'wkrm-' + (style === 'underline' ? 'u' : style === 'highlight' ? 'h' : style) + '-' + color;
  }

  function cssText() {
    var dark = themeIsDark();
    var rules = [
      '.wkrm-overlay{position:fixed;left:0;top:0;right:0;bottom:0;z-index:70;pointer-events:none;overflow:visible;contain:layout style}',
      '.wkrm-rect{position:absolute;box-sizing:border-box;border-radius:2px;pointer-events:none}',
      '.wkrm-rect--underline{border-bottom-width:1.3px;border-bottom-style:solid}',
      '.wkrm-rect--highlight{border-radius:3px}',
      '.wkrm-rect--outline{border-width:1px;border-style:solid;border-radius:1px}',
      '.wkrm-rect--outline::after{content:"";position:absolute;top:-1px;right:-1px;width:7px;height:7px;border-left-width:1px;border-left-style:solid;border-bottom-width:1px;border-bottom-style:solid;background:linear-gradient(225deg,var(--wk-surface,#fdfcfa) 0 50%,transparent 50%);pointer-events:none}',
      '[data-theme="dark"] .wkrm-rect--outline::after,body.theme-night .wkrm-rect--outline::after{background:linear-gradient(225deg,#242424 0 50%,transparent 50%)}',
      '.wkrm-toast{position:fixed;left:50%;bottom:max(98px,calc(78px + env(safe-area-inset-bottom)));transform:translateX(-50%);z-index:126;max-width:min(86vw,420px);padding:9px 14px;border-radius:12px;background:rgba(24,36,44,.92);color:#fff;font:500 12.5px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 10px 28px rgba(0,0,0,.24);opacity:0;transition:opacity .18s ease}',
      '.wkrm-toast.is-open{opacity:1}',
      '.wkrm-sel-menu{position:fixed;z-index:124;display:flex;align-items:center;gap:2px;padding:5px;border-radius:14px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 92%,transparent);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);box-shadow:0 12px 30px rgba(20,24,20,.2);font:600 13px/1 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--wk-on-surface,#181818)}',
      '.wkrm-sel-menu button{appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:10px 11px;border-radius:10px;cursor:pointer;min-height:40px}',
      '.wkrm-sel-menu button:hover,.wkrm-sel-menu button:focus-visible{background:color-mix(in srgb,var(--wk-on-surface,#181818) 9%,transparent);outline:none}',
      '.wkrm-mask{position:fixed;inset:0;z-index:123;display:flex;align-items:flex-end;justify-content:center;padding:16px;background:rgba(12,18,20,.28);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px)}',
      '.wkrm-panel{width:min(620px,100%);max-height:min(82vh,760px);display:flex;flex-direction:column;overflow:hidden;border-radius:22px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:var(--wk-surface,#fdfcfa);color:var(--wk-on-surface,#181818);box-shadow:0 24px 70px rgba(14,18,20,.32);font:400 13px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}',
      '.wkrm-panel__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 10px}',
      '.wkrm-panel__code{display:block;font:500 9.5px/1.2 ui-monospace,Consolas,monospace;letter-spacing:1.1px;color:var(--wk-on-surface-variant,#646b62);text-transform:uppercase}',
      '.wkrm-panel__title{margin:3px 0 0;font-size:19px;line-height:1.25;font-weight:700}',
      '.wkrm-panel__body{padding:4px 18px 12px;overflow:auto;overscroll-behavior:contain;min-height:0}',
      '.wkrm-panel__foot{display:flex;gap:8px;padding:12px 18px calc(14px + env(safe-area-inset-bottom));border-top:1px solid color-mix(in srgb,var(--wk-outline-variant,#d8dbd5) 60%,transparent)}',
      '.wkrm-btn{appearance:none;font:inherit;min-height:42px;padding:0 14px;border-radius:12px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;cursor:pointer}',
      '.wkrm-btn--primary{flex:1;background:var(--wk-primary,#181818);border-color:var(--wk-primary,#181818);color:var(--wk-on-primary,#fff);font-weight:600}',
      '.wkrm-btn:disabled{opacity:.4;cursor:default}',
      '.wkrm-icon{appearance:none;width:34px;height:34px;border-radius:50%;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;font-size:18px;line-height:1;cursor:pointer}',
      '.wkrm-quote{margin:8px 0 12px;max-height:116px;overflow:auto;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--wk-on-surface,#181818) 5%,transparent);color:var(--wk-on-surface-variant,#4b544d);font-size:13px;line-height:1.75;white-space:pre-wrap}',
      '.wkrm-label{margin:14px 0 7px;font-size:11px;letter-spacing:.06em;color:var(--wk-on-surface-variant,#646b62)}',
      '.wkrm-row{display:flex;flex-wrap:wrap;gap:7px}',
      '.wkrm-chip{appearance:none;font:inherit;font-size:12px;min-height:36px;padding:0 11px;border-radius:10px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;cursor:pointer;display:inline-flex;align-items:center;gap:6px}',
      '.wkrm-chip.is-on{border-color:var(--wk-on-surface,#181818);background:color-mix(in srgb,var(--wk-on-surface,#181818) 10%,transparent);font-weight:600}',
      '.wkrm-swatch{width:11px;height:11px;border-radius:50%;display:inline-block;border:1px solid rgba(0,0,0,.14)}',
      '.wkrm-note{width:100%;min-height:116px;max-height:220px;resize:vertical;box-sizing:border-box;padding:11px 12px;border-radius:12px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:color-mix(in srgb,var(--wk-on-surface,#181818) 4%,transparent);color:inherit;font:inherit;line-height:1.7}',
      '.wkrm-note:focus{outline:2px solid color-mix(in srgb,var(--wk-primary,#181818) 45%,transparent);outline-offset:1px}',
      '.wkrm-count{display:flex;justify-content:space-between;margin-top:4px;font-size:10.5px;color:var(--wk-on-surface-variant,#646b62)}',
      '.wkrm-error{margin-top:8px;color:#a34b3f;font-size:12px}',
      '.wkrm-confirm{margin-top:10px;padding:10px 12px;border-radius:12px;border:1px solid var(--wk-outline-variant,#d8dbd5);display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}',
      '.wkrm-preview{margin:8px 0;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--wk-on-surface,#181818) 5%,transparent);min-height:52px;max-height:92px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:13px}',
      '.wkrm-picker-scroll{max-height:min(44vh,380px);overflow:auto;padding:2px 0 6px;overscroll-behavior:contain}',
      '.wkrm-token{appearance:none;font:inherit;font-size:14px;line-height:1.4;min-height:34px;padding:4px 9px;border-radius:8px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;cursor:pointer;margin:0 6px 6px 0}',
      '.wkrm-token.is-on{border-color:color-mix(in srgb,var(--wk-on-surface,#181818) 55%,transparent);background:color-mix(in srgb,var(--wk-on-surface,#181818) 12%,transparent)}',
      '@media (max-width:420px){.wkrm-panel{max-height:88vh}.wkrm-panel__body{padding:4px 14px 10px}}',
      '@media (prefers-reduced-motion:reduce){.wkrm-toast{transition:none}}',
    ];
    // CSS Custom Highlight 语法：每套样式×配色一条（暗色下重算墨色）。
    MARK_COLORS.forEach(function (color) {
      var ink = markInk(color.id, dark);
      var tint = markTint(color.id, dark);
      rules.push(
        '::highlight(' +
          styleIdFor('underline', color.id) +
          '){text-decoration:underline 1.3px ' +
          ink +
          ';text-underline-offset:.12em}'
      );
      rules.push('::highlight(' + styleIdFor('highlight', color.id) + '){background-color:' + tint + '}');
    });
    return rules.join('\n');
  }

  function ensureStyle() {
    var d = doc();
    if (!d) return;
    var style = d.getElementById('wkrm-style');
    var text = cssText();
    if (!style) {
      style = d.createElement('style');
      style.id = 'wkrm-style';
      (d.head || d.documentElement).appendChild(style);
    }
    if (style.textContent !== text) style.textContent = text;
    runtime.styleEl = style;
  }

  function toast(message) {
    var d = doc();
    if (!d || !message) return;
    var el = d.getElementById('wkrm-toast');
    if (!el) {
      el = d.createElement('div');
      el.id = 'wkrm-toast';
      el.className = 'wkrm-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      d.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add('is-open');
    clearTimeout(el.__wkrmTimer);
    el.__wkrmTimer = setTimeout(function () {
      el.classList.remove('is-open');
    }, 2200);
  }

  /* ==========================================================================
     DOM：段落 / 偏移映射
     ========================================================================== */

  function flowElement() {
    return elementOf(runtime.flow) || null;
  }

  function paragraphBlock(paragraph) {
    var flow = flowElement();
    if (!flow) return null;
    var index = Math.floor(Number(paragraph));
    if (!Number.isFinite(index) || index < 0) return null;
    return flow.querySelector('[data-pidx="' + index + '"]');
  }

  function textNodesOf(block) {
    var d = doc();
    if (!d || !block) return [];
    var walker = d.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */);
    var nodes = [];
    var node = walker.nextNode();
    while (node) {
      if (node.nodeValue && node.nodeValue.length && !isOverlayNode(node)) nodes.push(node);
      node = walker.nextNode();
    }
    return nodes;
  }

  function isOverlayNode(node) {
    var el = node && node.parentElement;
    return !!(el && el.closest && el.closest('.wkrm-overlay, .wktts-rule'));
  }

  function blockText(block) {
    if (!block) return '';
    return textNodesOf(block)
      .map(function (node) {
        return node.nodeValue;
      })
      .join('');
  }

  function localOffsetOf(block, node, offset) {
    var nodes = textNodesOf(block);
    var total = 0;
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i] === node) return total + clamp(offset, 0, nodes[i].nodeValue.length);
      total += nodes[i].nodeValue.length;
    }
    return total;
  }

  /** 文本偏移 → (textNode, offset)；offset 取文本末尾时落在最后一个文本节点末。 */
  function pointOfOffset(block, offset) {
    var nodes = textNodesOf(block);
    var target = clamp(offset, 0, blockText(block).length);
    var total = 0;
    for (var i = 0; i < nodes.length; i += 1) {
      var length = nodes[i].nodeValue.length;
      if (target <= total + length) return { node: nodes[i], offset: target - total };
      total += length;
    }
    if (!nodes.length) return { node: block, offset: 0 };
    var last = nodes[nodes.length - 1];
    return { node: last, offset: last.nodeValue.length };
  }

  function domRangeForOffsets(block, start, end) {
    var d = doc();
    if (!d || !block) return null;
    var length = blockText(block).length;
    start = clamp(start, 0, length);
    end = clamp(end, 0, length);
    if (end <= start) return null;
    var from = pointOfOffset(block, start);
    var to = pointOfOffset(block, end);
    try {
      var range = d.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      return range;
    } catch (err) {
      return null;
    }
  }

  function paragraphLengthsFor(range) {
    var chapterId = range && range.chapterId != null ? toInt(range.chapterId, currentChapterId()) : currentChapterId();
    return function (paragraph) {
      var block = paragraphBlockFor(chapterId, paragraph);
      if (block) return blockText(block).length;
      return Math.max(range.endOffset, 1);
    };
  }

  function currentChapterId() {
    return toInt(runtime.chapterId, 0);
  }

  /** P0-06：可见章节集合（1 基 chapterId）。null 表示仅当前章。 */
  function activeChapterSet() {
    var list = runtime.activeChapters;
    if (!Array.isArray(list) || !list.length) return null;
    var set = new Set();
    list.forEach(function (id) {
      var n = toInt(id, 0);
      if (n > 0) set.add(n);
    });
    return set.size ? set : null;
  }

  function chapterVisible(chapterId) {
    var set = activeChapterSet();
    if (!set) return chapterId === currentChapterId();
    return set.has(chapterId);
  }

  function setActiveChapters(chapterIds) {
    if (chapterIds == null) {
      runtime.activeChapters = null;
      return apiState();
    }
    var list = Array.isArray(chapterIds) ? chapterIds : [chapterIds];
    runtime.activeChapters = list
      .map(function (id) {
        return toInt(id, 0);
      })
      .filter(function (id) {
        return id > 0;
      });
    return apiState();
  }

  /** 按章定位段落块：连续流多章同 pidx 时必须限定在对应 .r-stream-seg。 */
  function paragraphBlockFor(chapterId, paragraph) {
    var flow = flowElement();
    if (!flow) return null;
    var index = Math.floor(Number(paragraph));
    if (!Number.isFinite(index) || index < 0) return null;
    var id = toInt(chapterId, currentChapterId());
    var scope = flow;
    if (id) {
      var sec = flow.querySelector('.r-stream-seg[data-ch="' + (id - 1) + '"]');
      if (sec) scope = sec;
    }
    return scope.querySelector('[data-pidx="' + index + '"]');
  }

  function paragraphTextForQuote(chapterId, paragraph) {
    var block = paragraphBlock(paragraph);
    return block ? blockText(block) : '';
  }

  /* ==========================================================================
     DOM：选区捕获 / 按句选区
     ========================================================================== */

  function blockOfNode(node) {
    if (!node) return null;
    if (node.nodeType === 1) return node.closest ? node.closest('[data-pidx]') : null;
    return node.parentElement && node.parentElement.closest ? node.parentElement.closest('[data-pidx]') : null;
  }

  function selectionWithinFlow() {
    var d = doc();
    var flow = flowElement();
    if (!d || !flow) return null;
    var sel = d.getSelection ? d.getSelection() : null;
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    var startBlock = blockOfNode(range.startContainer);
    var endBlock = blockOfNode(range.endContainer);
    if (!startBlock || !endBlock) return null;
    if (!flow.contains(startBlock) || !flow.contains(endBlock)) return null;
    return { selection: sel, range: range, startBlock: startBlock, endBlock: endBlock };
  }

  /**
   * 捕获当前 DOM 选区 → 精确 UTF-16 段落坐标，并拆成逐段范围。
   * 返回 {text, start, end, span, ranges}；无法落入正文段落时返回 null。
   */
  function captureSelection(options) {
    options = options || {};
    var info = selectionWithinFlow();
    if (!info) return null;
    var chapterId = toInt(options.chapterId, currentChapterId());
    var revision = typeof options.revision === 'string' ? options.revision : runtime.revision;
    var startParagraph = Number(info.startBlock.dataset.pidx);
    var endParagraph = Number(info.endBlock.dataset.pidx);
    var startOffset = localOffsetOf(info.startBlock, info.range.startContainer, info.range.startOffset);
    var endOffset = localOffsetOf(info.endBlock, info.range.endContainer, info.range.endOffset);
    if (!Number.isFinite(startParagraph) || !Number.isFinite(endParagraph)) return null;
    if (startParagraph > endParagraph || (startParagraph === endParagraph && endOffset < startOffset)) {
      var swap = { p: startParagraph, o: startOffset };
      startParagraph = endParagraph;
      startOffset = endOffset;
      endParagraph = swap.p;
      endOffset = swap.o;
    }
    if (startParagraph === endParagraph && endOffset <= startOffset) return null;
    if (!chapterId) return null;
    var span = {
      chapterId: chapterId,
      startParagraph: startParagraph,
      startOffset: startOffset,
      endParagraph: endParagraph,
      endOffset: endOffset,
      contentRevision: revision,
    };
    if (!isValidRange(span)) return null;
    var lengths = paragraphLengthsFor(span);
    var ranges = splitRangeByParagraph(span, lengths);
    var text = info.range.toString();
    if (!text.trim()) return null;
    return {
      text: text,
      quote: text,
      chapterId: chapterId,
      revision: revision,
      start: { paragraph: startParagraph, offset: startOffset },
      end: { paragraph: endParagraph, offset: endOffset },
      span: span,
      ranges: ranges,
    };
  }

  /** 按句扩展选区（长按触发；双击已归 TTS）。返回更新后的选区与句子范围。 */
  function selectSentenceAt(paragraph, offset, options) {
    var block = paragraphBlock(paragraph);
    if (!block) return null;
    var text = blockText(block);
    if (!text) return null;
    var range = sentenceRange(text, offset, options);
    if (range.end <= range.start) return null;
    var domRange = domRangeForOffsets(block, range.start, range.end);
    var d = doc();
    if (domRange && d && d.getSelection) {
      var sel = d.getSelection();
      sel.removeAllRanges();
      sel.addRange(domRange);
    }
    return {
      paragraph: Number(paragraph),
      start: range.start,
      end: range.end,
      text: text.slice(range.start, range.end),
      range: range,
    };
  }

  function selectSentenceFromSelection(options) {
    var info = selectionWithinFlow();
    if (!info) return null;
    var paragraph = Number(info.startBlock.dataset.pidx);
    var offset = localOffsetOf(info.startBlock, info.range.startContainer, info.range.startOffset);
    return selectSentenceAt(paragraph, offset, options);
  }

  /* ==========================================================================
     DOM：选区菜单（复制 / 书签 / 词典 / 插图）
     ========================================================================== */

  var MENU_ACTIONS = [
    { id: 'copy', label: '复制' },
    { id: 'bookmark', label: '书签' },
    { id: 'dictionary', label: '词典' },
    { id: 'illustration', label: '插图' },
  ];

  function closeMenu() {
    var d = doc();
    if (runtime.menu && runtime.menu.parentNode) runtime.menu.parentNode.removeChild(runtime.menu);
    runtime.menu = null;
    if (d) d.removeEventListener('keydown', menuKeydown, true);
  }

  function menuKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu();
    }
  }

  function showSelectionMenu(selection, options) {
    var d = doc();
    if (!d) return null;
    options = options || {};
    closeMenu();
    selection = selection || captureSelection(options);
    if (!selection) return null;
    var actions = options.actions || {};
    var menu = d.createElement('div');
    menu.className = 'wkrm-sel-menu';
    menu.setAttribute('role', 'toolbar');
    menu.setAttribute('aria-label', '选区操作');
    var buttons = options.actionsList || MENU_ACTIONS;
    buttons.forEach(function (item) {
      var button = d.createElement('button');
      button.type = 'button';
      button.dataset.wkrmAct = item.id;
      button.textContent = item.label;
      button.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
        var handler = actions[item.id];
        try {
          if (typeof handler === 'function') handler(selection);
          else if (item.id === 'copy') copySelectionText(selection.text);
          else toast('「' + item.label + '」由阅读器接入');
        } catch (err) {
          toast('操作失败：' + (err && err.message ? err.message : err));
        }
        try {
          d.dispatchEvent(new CustomEvent('wkrm:action', { detail: { action: item.id, selection: selection } }));
        } catch (err) {
          /* ignore */
        }
      });
      menu.appendChild(button);
    });
    d.body.appendChild(menu);
    var rect = selectionRect();
    var width = menu.offsetWidth || 260;
    var height = menu.offsetHeight || 46;
    var left = clamp(
      (rect ? rect.left + rect.width / 2 : window.innerWidth / 2) - width / 2,
      8,
      Math.max(8, window.innerWidth - width - 8)
    );
    var top = rect ? rect.top - height - 10 : 80;
    if (top < 64) top = rect ? rect.bottom + 10 : 80;
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    runtime.menu = menu;
    d.addEventListener('keydown', menuKeydown, true);
    return menu;
  }

  function selectionRect() {
    var info = selectionWithinFlow();
    if (!info) return null;
    var rects = info.range.getClientRects();
    if (!rects.length) return null;
    var first = rects[0],
      last = rects[rects.length - 1];
    return {
      left: Math.min(first.left, last.left),
      top: Math.min(first.top, last.top),
      right: Math.max(first.right, last.right),
      bottom: Math.max(first.bottom, last.bottom),
      width: Math.max(first.right, last.right) - Math.min(first.left, last.left),
      height: Math.max(first.bottom, last.bottom) - Math.min(first.top, last.top),
    };
  }

  function copySelectionText(text) {
    var d = doc();
    if (!d) return false;
    var value = String(text == null ? '' : text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(
        function () {
          toast('已复制选句');
        },
        function () {
          fallbackCopy(value);
        }
      );
      return true;
    }
    return fallbackCopy(value);
  }

  function fallbackCopy(value) {
    var d = doc();
    if (!d) return false;
    var area = d.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    d.body.appendChild(area);
    try {
      area.select();
      d.execCommand('copy');
      toast('已复制选句');
      return true;
    } catch (err) {
      toast('复制失败，请手动选择');
      return false;
    } finally {
      if (area.parentNode) area.parentNode.removeChild(area);
    }
  }

  /* ==========================================================================
     DOM：批注渲染（CSS Custom Highlight + 固定覆盖层）
     ========================================================================== */

  function clearHighlightRegistry() {
    if (typeof CSS === 'undefined' || !CSS.highlights) return;
    runtime.highlightNames.forEach(function (name) {
      try {
        CSS.highlights.delete(name);
      } catch (err) {
        /* ignore */
      }
    });
    runtime.highlightNames = [];
  }

  function ensureOverlay() {
    var d = doc();
    if (!d || !d.body) return null;
    var overlay = d.getElementById('wkrm-overlay');
    if (!overlay) {
      overlay = d.createElement('div');
      overlay.id = 'wkrm-overlay';
      overlay.className = 'wkrm-overlay';
      overlay.setAttribute('aria-hidden', 'true');
      d.body.appendChild(overlay);
    }
    runtime.overlay = overlay;
    return overlay;
  }

  function displayMark(mark) {
    if (!mark || !mark.ranges || !mark.ranges.length) return null;
    var style = STYLE_BY_ID[mark.style] ? mark.style : 'underline';
    var color = COLOR_BY_ID[mark.color] ? mark.color : 'ink';
    return {
      id: String(mark.id || ''),
      style: style,
      color: color,
      note: typeof mark.note === 'string' ? mark.note : '',
      quote: typeof mark.quote === 'string' ? mark.quote : '',
      updatedAt: toInt(mark.updatedAt, 0) || 0,
      ranges: mark.ranges.map(cloneRange),
    };
  }

  /**
   * 渲染并返回几何信息。CSS Highlight 处理 underline/highlight；
   * outline 与不支持 CSS Highlight 的环境用固定覆盖层逐字符绘制。
   */
  function render() {
    var d = doc();
    if (!d || !d.body) return runtime.geometry;
    var flow = flowElement();
    if (!flow) return runtime.geometry;
    ensureStyle();
    ensureOverlay();
    var dark = themeIsDark();
    if (dark !== runtime.themeDark) {
      runtime.themeDark = dark;
      ensureStyle();
    }
    closeMenu();
    clearHighlightRegistry();
    var overlay = runtime.overlay;
    if (overlay) {
      while (overlay.firstChild) overlay.removeChild(overlay.firstChild);
    }
    var supportsHighlight = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';
    var registry = supportsHighlight ? new Map() : null;
    var rects = [];
    var viewW = d.documentElement?.clientWidth || window.innerWidth || 0;
    var viewH = d.documentElement?.clientHeight || window.innerHeight || 0;
    var marks = runtime.marks.slice();
    marks.forEach(function (raw) {
      var mark = displayMark(raw);
      if (!mark) return;
      if (mark.style === 'none') return;
      var styleInfo = markStyleCss(mark.style, mark.color, dark);
      mark.ranges.forEach(function (range) {
        if (!isValidRange(range)) return;
        var lengths = paragraphLengthsFor(range);
        var split = splitRangeByParagraph(range, lengths);
        split.forEach(function (piece) {
          if (!chapterVisible(piece.chapterId)) return;
          var block = paragraphBlockFor(piece.chapterId, piece.startParagraph);
          if (!block) return;
          var length = blockText(block).length;
          var start = clamp(piece.startOffset, 0, length);
          var end = clamp(piece.endOffset, 0, length);
          if (end <= start) return;
          var domRange = domRangeForOffsets(block, start, end);
          if (!domRange) return;
          var canHighlight = supportsHighlight && (mark.style === 'underline' || mark.style === 'highlight');
          if (canHighlight) {
            var name = styleIdFor(mark.style, mark.color);
            if (!registry.has(name)) registry.set(name, new Highlight());
            registry.get(name).add(domRange);
          }
          var boxes = domRange.getClientRects();
          for (var i = 0; i < boxes.length; i += 1) {
            var box = boxes[i];
            if (!box || box.width <= 0 || box.height <= 0) continue;
            // P0-06：翻页后旧页的 box 已移出视口，直接跳过，避免 outline 覆盖层残留上一页坐标。
            if (box.right <= -1 || box.left >= viewW + 1 || box.bottom <= -1 || box.top >= viewH + 1) continue;
            var rect = {
              x: Math.round(box.left * 100) / 100,
              y: Math.round(box.top * 100) / 100,
              width: Math.round(box.width * 100) / 100,
              height: Math.round(box.height * 100) / 100,
              paragraph: piece.startParagraph,
              start: start,
              end: end,
              style: mark.style,
              color: mark.color,
              markId: mark.id,
              cssHighlight: canHighlight,
            };
            rects.push(rect);
            if (!canHighlight && overlay) {
              var div = d.createElement('div');
              div.className = 'wkrm-rect wkrm-rect--' + styleInfo.kind;
              div.dataset.paragraph = String(rect.paragraph);
              div.dataset.start = String(start);
              div.dataset.end = String(end);
              div.dataset.markId = mark.id;
              var top = box.top - 1.5;
              var left = box.left - 1;
              var tall = Math.max(1, box.height + 3);
              var wide = Math.max(1, box.width + 2);
              div.style.cssText = 'left:' + left + 'px;top:' + top + 'px;width:' + wide + 'px;height:' + tall + 'px;';
              if (mark.style === 'underline') {
                div.style.borderBottomColor = styleInfo.color;
              } else if (mark.style === 'highlight') {
                div.style.background = styleInfo.background;
              } else if (mark.style === 'outline') {
                div.style.borderColor = hexToRgba(styleInfo.color, styleInfo.frameAlpha);
                div.style.color = styleInfo.color;
                div.style.setProperty('--wkrm-frame', hexToRgba(styleInfo.color, styleInfo.frameAlpha));
              }
              overlay.appendChild(div);
            }
          }
        });
      });
    });
    if (registry) {
      registry.forEach(function (highlight, name) {
        try {
          CSS.highlights.set(name, highlight);
          runtime.highlightNames.push(name);
        } catch (err) {
          /* ignore */
        }
      });
    }
    runtime.geometry = {
      rects: rects,
      highlights: runtime.highlightNames.slice(),
      supportsHighlight: !!supportsHighlight,
      dark: dark,
      overlay: overlay ? overlay.childElementCount : 0,
    };
    return runtime.geometry;
  }

  function hexToRgba(hex, alpha) {
    var rgb = parseHex(hex);
    if (!rgb) return hex;
    return 'rgba(' + rgb.r + ',' + rgb.g + ',' + rgb.b + ',' + clamp(alpha == null ? 1 : alpha, 0, 1) + ')';
  }

  function scheduleRender() {
    if (runtime.raf) return;
    var raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : function (fn) {
            return setTimeout(fn, 16);
          };
    runtime.raf = raf(function () {
      runtime.raf = 0;
      try {
        render();
      } catch (err) {
        /* 渲染失败不能冒泡到阅读器 */
      }
    });
  }

  function resizeOverlay() {
    scheduleRender();
  }

  /** P0-06：隐藏/恢复固定覆盖层（翻页拖拽开始时隐藏，提交/回弹后再重绘）。 */
  function setOverlayHidden(hidden) {
    var overlay = runtime.overlay || ensureOverlay();
    if (!overlay) return false;
    runtime.overlayHidden = !!hidden;
    overlay.style.display = runtime.overlayHidden ? 'none' : '';
    return true;
  }

  /**
   * P0-06：翻页 / 跨章 / 重排后立即重绘固定覆盖层（分页靠 transform 切页，不触发 scroll/resize）。
   * 可选 setActiveChapters 参数：连续滚动跨章时同步可见章节，多章批注一起显示。
   */
  function repositionOverlay(activeChapters) {
    if (activeChapters !== undefined) setActiveChapters(activeChapters);
    runtime.overlayHidden = false;
    if (runtime.overlay) runtime.overlay.style.display = '';
    if (runtime.raf) {
      var cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      try {
        cancel(runtime.raf);
      } catch (err) {
        /* ignore */
      }
      runtime.raf = 0;
    }
    try {
      return render();
    } catch (err) {
      return runtime.geometry;
    }
  }

  /* ==========================================================================
     DOM：配置 / 监听
     ========================================================================== */

  function themeObserverTarget() {
    var d = doc();
    return d && d.documentElement;
  }

  function installRuntime() {
    if (runtime.installed) return;
    var d = doc();
    if (!d) return;
    runtime.installed = true;
    runtime.bound = {};
    runtime.bound.scroll = function () {
      scheduleRender();
    };
    runtime.bound.resize = function () {
      resizeOverlay();
    };
    window.addEventListener('scroll', runtime.bound.scroll, true);
    window.addEventListener('resize', runtime.bound.resize, { passive: true });
    if (window.visualViewport) {
      runtime.bound.visual = function () {
        scheduleRender();
      };
      window.visualViewport.addEventListener('scroll', runtime.bound.visual);
      window.visualViewport.addEventListener('resize', runtime.bound.visual);
    }
    runtime.bound.lang = function () {
      runtime.themeDark = themeIsDark();
      ensureStyle();
      scheduleRender();
    };
    d.addEventListener('wk:lang-change', runtime.bound.lang);
    if (window.MutationObserver) {
      runtime.observer = new MutationObserver(function () {
        if (themeIsDark() !== runtime.themeDark) {
          runtime.themeDark = themeIsDark();
          ensureStyle();
        }
        scheduleRender();
      });
      runtime.observer.observe(flowElement() || d.body, { childList: true, subtree: true, characterData: true });
    }
  }

  function configure(options) {
    options = options || {};
    runtime.options = Object.assign({}, runtime.options, options);
    runtime.flow = elementOf(options.flow) || runtime.flow;
    runtime.scrollRoot = options.scrollRoot ? elementOf(options.scrollRoot) : runtime.scrollRoot;
    runtime.chapterId = options.chapterId != null ? toInt(options.chapterId, runtime.chapterId) : runtime.chapterId;
    runtime.revision = typeof options.revision === 'string' ? options.revision : runtime.revision;
    if (options.marks) runtime.marks = normalizeMarkList(options.marks);
    runtime.enabled = options.enabled !== false;
    if (options.activeChapters !== undefined) setActiveChapters(options.activeChapters);
    else runtime.activeChapters = null;
    installRuntime();
    if (runtime.observer && flowElement()) {
      try {
        runtime.observer.disconnect();
        runtime.observer.observe(flowElement(), { childList: true, subtree: true, characterData: true });
      } catch (err) {
        /* ignore */
      }
    }
    if (runtime.enabled) {
      ensureStyle();
      ensureOverlay();
      if (options.selectionAssist !== false) installSelectionAssist();
      render();
    }
    return apiState();
  }

  function normalizeMarkList(marks) {
    if (!Array.isArray(marks)) return [];
    return marks.map(function (mark, index) {
      if (!mark || typeof mark !== 'object') throw new Error('批注格式有误');
      var ranges = decodeRanges(mark.ranges || mark.underlineRanges || []);
      if (!ranges.length) throw new Error('批注缺少原文范围');
      return {
        id: String(mark.id || 'mark-' + (index + 1)),
        style: STYLE_BY_ID[mark.style] ? mark.style : 'underline',
        color: COLOR_BY_ID[mark.color] ? mark.color : 'ink',
        note: String(mark.note == null ? '' : mark.note).slice(0, MAX_NOTE_LENGTH),
        quote: String(mark.quote == null ? '' : mark.quote),
        updatedAt: toInt(mark.updatedAt, 0) || 0,
        ranges: ranges,
      };
    });
  }

  function apiState() {
    return {
      enabled: runtime.enabled,
      chapterId: runtime.chapterId,
      activeChapters: Array.isArray(runtime.activeChapters) ? runtime.activeChapters.slice() : null,
      revision: runtime.revision,
      marks: runtime.marks.map(displayMark).filter(Boolean),
      dark: themeIsDark(),
      geometry: runtime.geometry,
    };
  }

  function setMarks(marks) {
    runtime.marks = normalizeMarkList(marks);
    return render();
  }

  function addMark(mark) {
    var list = normalizeMarkList([mark]);
    if (!list.length) throw new Error('批注格式有误');
    runtime.marks = runtime.marks.concat(list);
    render();
    return list[0];
  }

  function removeMark(id) {
    var value = String(id || '');
    var before = runtime.marks.length;
    runtime.marks = runtime.marks.filter(function (mark) {
      return String(mark.id) !== value;
    });
    render();
    return runtime.marks.length !== before;
  }

  function clearMarks() {
    runtime.marks = [];
    return render();
  }

  function refresh() {
    ensureStyle();
    return render();
  }

  function geometry() {
    return runtime.geometry;
  }

  function destroy() {
    var d = doc();
    closeMenu();
    closeEditor();
    clearHighlightRegistry();
    if (runtime.overlay && runtime.overlay.parentNode) runtime.overlay.parentNode.removeChild(runtime.overlay);
    runtime.overlay = null;
    if (runtime.observer) {
      try {
        runtime.observer.disconnect();
      } catch (err) {}
      runtime.observer = null;
    }
    if (runtime.bound && d) {
      window.removeEventListener('scroll', runtime.bound.scroll, true);
      window.removeEventListener('resize', runtime.bound.resize);
      d.removeEventListener('wk:lang-change', runtime.bound.lang);
      if (window.visualViewport && runtime.bound.visual) {
        window.visualViewport.removeEventListener('scroll', runtime.bound.visual);
        window.visualViewport.removeEventListener('resize', runtime.bound.visual);
      }
    }
    runtime.bound = null;
    runtime.installed = false;
    runtime.enabled = false;
    if (runtime.styleEl && runtime.styleEl.parentNode) runtime.styleEl.parentNode.removeChild(runtime.styleEl);
    runtime.styleEl = null;
  }

  /* ==========================================================================
     DOM：选词器（按词 / 按字，可连续选择）
     ========================================================================== */

  function createEl(tag, className, text) {
    var d = doc();
    var el = d.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function openTextPicker(input) {
    input = input || {};
    var d = doc();
    if (!d) return Promise.resolve(null);
    var text = String(input.text == null ? '' : input.text);
    if (text.length > MAX_PICKER_TEXT) return Promise.reject(new Error('这次选中的文字过长，请先缩小到需要的段落'));
    var maxSelection = toInt(input.maxSelection, 12000);
    var unit = input.unit === 'char' ? 'char' : 'word';
    var anchor = null;
    var selected = null;
    var initial = input.initialRange;
    if (initial && initial.end > initial.start) {
      selected = { start: clamp(initial.start, 0, text.length), end: clamp(initial.end, 0, text.length) };
    }
    return new Promise(function (resolve) {
      var mask = createEl('div', 'wkrm-mask');
      var panel = createEl('section', 'wkrm-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', input.title || '选择文字');
      var head = createEl('header', 'wkrm-panel__head');
      var headText = createEl('div');
      headText.appendChild(createEl('span', 'wkrm-panel__code', 'TEXT / RANGE'));
      headText.appendChild(createEl('h2', 'wkrm-panel__title', input.title || '选择文字'));
      var close = createEl('button', 'wkrm-icon', '×');
      close.type = 'button';
      close.setAttribute('aria-label', '取消选择文字');
      head.appendChild(headText);
      head.appendChild(close);
      var body = createEl('div', 'wkrm-panel__body');
      if (input.scopeLabel) {
        var scope = createEl('p', null, input.scopeLabel);
        scope.style.cssText = 'margin:0 0 6px;font-size:12px;color:var(--wk-on-surface-variant,#646b62)';
        body.appendChild(scope);
      }
      var toolbar = createEl('div', 'wkrm-row');
      toolbar.style.margin = '4px 0 8px';
      var wordBtn = createEl('button', 'wkrm-chip', '分词');
      var charBtn = createEl('button', 'wkrm-chip', '按字');
      wordBtn.type = 'button';
      charBtn.type = 'button';
      var extendBtn = createEl('button', 'wkrm-chip', '连续选择');
      extendBtn.type = 'button';
      toolbar.appendChild(wordBtn);
      toolbar.appendChild(charBtn);
      toolbar.appendChild(extendBtn);
      body.appendChild(toolbar);
      var hint = createEl('p', null, '点选词语微调起止边界；连续选择时点起点与终点。');
      hint.style.cssText = 'margin:0 0 8px;font-size:11.5px;color:var(--wk-on-surface-variant,#646b62)';
      body.appendChild(hint);
      var scroller = createEl('div', 'wkrm-picker-scroll');
      body.appendChild(scroller);
      var preview = createEl('div', 'wkrm-preview', '尚未选择文字');
      body.appendChild(preview);
      var error = createEl('p', 'wkrm-error');
      body.appendChild(error);
      var foot = createEl('footer', 'wkrm-panel__foot');
      var cancel = createEl('button', 'wkrm-btn', '取消');
      cancel.type = 'button';
      var confirm = createEl('button', 'wkrm-btn wkrm-btn--primary', input.confirmLabel || '使用选区');
      confirm.type = 'button';
      foot.appendChild(cancel);
      foot.appendChild(confirm);
      panel.appendChild(head);
      panel.appendChild(body);
      panel.appendChild(foot);
      mask.appendChild(panel);
      d.body.appendChild(mask);
      var tokenEls = [];
      var generation = 0;

      function selectionText() {
        return selected ? text.slice(selected.start, selected.end) : '';
      }

      function updatePreview() {
        if (!selected) {
          preview.textContent = '尚未选择文字';
          confirm.disabled = true;
          return;
        }
        var value = selectionText();
        if (value.length > 80) value = value.slice(0, 80) + '…';
        preview.textContent = value;
        preview.title = selectionText();
        error.textContent = '';
        confirm.disabled = false;
        if (selected.end - selected.start > maxSelection) {
          error.textContent = '请选择 ' + maxSelection + ' 字符以内的文字';
          confirm.disabled = true;
        }
      }

      function renderTokens() {
        var myGeneration = ++generation;
        scroller.textContent = '';
        tokenEls = [];
        var tokens = wordRanges(text, { unit: unit });
        if (!tokens.length) {
          scroller.appendChild(createEl('p', null, '没有可选择的文字'));
          return;
        }
        var fragment = d.createDocumentFragment();
        tokens.forEach(function (token) {
          var button = createEl(
            'button',
            'wkrm-token',
            token.text.length > 48 ? token.text.slice(0, 48) + '…' : token.text
          );
          button.type = 'button';
          button.dataset.start = String(token.start);
          button.dataset.end = String(token.end);
          button.addEventListener('click', function () {
            if (myGeneration !== generation) return;
            if (extendBtn.classList.contains('is-on') && anchor) {
              selected = {
                start: Math.min(anchor.start, token.start),
                end: Math.max(anchor.end, token.end),
              };
              anchor = { start: selected.start, end: selected.end };
            } else {
              selected = { start: token.start, end: token.end };
              anchor = extendBtn.classList.contains('is-on') ? { start: token.start, end: token.end } : null;
            }
            markTokens();
            updatePreview();
          });
          tokenEls.push(button);
          fragment.appendChild(button);
        });
        scroller.appendChild(fragment);
        markTokens();
      }

      function markTokens() {
        tokenEls.forEach(function (el) {
          var start = Number(el.dataset.start),
            end = Number(el.dataset.end);
          var on = !!selected && start < selected.end && end > selected.start;
          el.classList.toggle('is-on', on);
          el.setAttribute('aria-pressed', String(on));
        });
      }

      function setUnit(next) {
        if (unit === next) return;
        unit = next;
        wordBtn.classList.toggle('is-on', unit === 'word');
        charBtn.classList.toggle('is-on', unit === 'char');
        anchor = null;
        renderTokens();
      }

      wordBtn.addEventListener('click', function () {
        setUnit('word');
      });
      charBtn.addEventListener('click', function () {
        setUnit('char');
      });
      extendBtn.addEventListener('click', function () {
        var on = !extendBtn.classList.contains('is-on');
        extendBtn.classList.toggle('is-on', on);
        anchor = on && selected ? { start: selected.start, end: selected.end } : null;
      });
      confirm.addEventListener('click', function () {
        if (!selected || selected.end <= selected.start) return;
        var result = { start: selected.start, end: selected.end, text: selectionText() };
        cleanup();
        resolve(result);
      });
      cancel.addEventListener('click', function () {
        cleanup();
        resolve(null);
      });
      close.addEventListener('click', function () {
        cleanup();
        resolve(null);
      });
      mask.addEventListener('click', function (event) {
        if (event.target === mask) {
          cleanup();
          resolve(null);
        }
      });
      var onKey = function (event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          cleanup();
          resolve(null);
        }
      };
      d.addEventListener('keydown', onKey, true);
      function cleanup() {
        generation += 1;
        d.removeEventListener('keydown', onKey, true);
        if (mask.parentNode) mask.parentNode.removeChild(mask);
      }
      wordBtn.classList.toggle('is-on', unit === 'word');
      charBtn.classList.toggle('is-on', unit === 'char');
      renderTokens();
      updatePreview();
      setTimeout(function () {
        try {
          scroller.querySelector('.wkrm-token')?.focus({ preventScroll: true });
        } catch (err) {}
      }, 0);
    });
  }

  /* ==========================================================================
     DOM：批注编辑器（4 样式 × 6 配色 + 长批注 + 调整原文 + 未保存确认）
     ========================================================================== */

  var editorRuntime = { active: false, cleanup: null };

  function closeEditor() {
    if (editorRuntime.cleanup) {
      var cleanup = editorRuntime.cleanup;
      editorRuntime.cleanup = null;
      editorRuntime.active = false;
      cleanup();
    }
  }

  function projectRanges(ranges, options) {
    options = options || {};
    var list = canonicalRanges(ranges);
    if (!list.length) throw new Error('批注缺少原文范围');
    var chapterId = list[0].chapterId;
    var revision = list[0].contentRevision || runtime.revision;
    var startP = Math.max(
      0,
      Math.min.apply(
        null,
        list.map(function (r) {
          return r.startParagraph;
        })
      ) - 1
    );
    var endP =
      Math.max.apply(
        null,
        list.map(function (r) {
          return r.endParagraph;
        })
      ) + 1;
    var segments = [];
    var parts = [];
    var total = 0;
    for (var p = startP; p <= endP; p += 1) {
      var text = paragraphTextForQuote(chapterId, p);
      if (!text) continue;
      if (!parts.length || parts[parts.length - 1] !== '') {
        // 段间固定两个换行，映射时不计入原文。
      }
      if (parts.length) {
        parts.push('\n\n');
        total += 2;
      }
      var textStart = total;
      parts.push(text);
      total += text.length;
      segments.push({
        chapterId: chapterId,
        paragraph: p,
        textStart: textStart,
        textEnd: textStart + text.length,
        sourceStart: 0,
        sourceEnd: text.length,
        revision: revision,
      });
    }
    var joined = parts.join('');
    var initialRange = null;
    var selected = [];
    list.forEach(function (range) {
      segments.forEach(function (segment) {
        if (segment.chapterId !== range.chapterId) return;
        if (segment.paragraph < range.startParagraph || segment.paragraph > range.endParagraph) return;
        var lo = segment.paragraph === range.startParagraph ? range.startOffset : 0;
        var hi = segment.paragraph === range.endParagraph ? range.endOffset : segment.textEnd - segment.textStart;
        lo = clamp(lo, 0, segment.textEnd - segment.textStart);
        hi = clamp(hi, 0, segment.textEnd - segment.textStart);
        if (hi <= lo) return;
        var from = segment.textStart + lo;
        var to = segment.textStart + hi;
        selected.push({ start: from, end: to });
      });
    });
    if (selected.length) {
      initialRange = {
        start: Math.min.apply(
          null,
          selected.map(function (r) {
            return r.start;
          })
        ),
        end: Math.max.apply(
          null,
          selected.map(function (r) {
            return r.end;
          })
        ),
      };
    }
    return {
      text: joined,
      segments: segments,
      initialRange: initialRange,
      chapterId: chapterId,
      revision: revision,
      list: list,
    };
  }

  function applyProjection(projection, picked) {
    if (!picked || picked.end <= picked.start) throw new Error('请选择需要标记的原文');
    var pickedRanges = [];
    projection.segments.forEach(function (segment) {
      var lo = Math.max(picked.start, segment.textStart);
      var hi = Math.min(picked.end, segment.textEnd);
      if (hi <= lo) return;
      var start = segment.sourceStart + lo - segment.textStart;
      var end = segment.sourceStart + hi - segment.textStart;
      if (end <= start) return;
      pickedRanges.push({
        chapterId: segment.chapterId,
        startParagraph: segment.paragraph,
        startOffset: start,
        endParagraph: segment.paragraph,
        endOffset: end,
        contentRevision: segment.revision || projection.revision,
      });
    });
    if (!pickedRanges.length) throw new Error('段落分隔不属于原文选区，请选择文字');
    var merged = mergeAdjacentRanges(pickedRanges, function (paragraph) {
      return paragraphTextForQuote(projection.chapterId, paragraph).length;
    });
    return canonicalRanges(merged);
  }

  function openEditor(input) {
    input = input || {};
    var d = doc();
    if (!d) return Promise.resolve(null);
    if (editorRuntime.active) closeEditor();
    var existing = input.mark || null;
    var ranges = decodeRanges(input.ranges || (existing && existing.ranges) || []);
    if (!ranges.length) return Promise.reject(new Error('批注缺少原文范围'));
    var quote = String(input.quote || (existing && existing.quote) || '');
    if (!quote) {
      try {
        quote = rangeQuote(ranges, paragraphTextForQuote);
      } catch (err) {
        quote = '';
      }
    }
    var style = existing && STYLE_BY_ID[existing.style] ? existing.style : input.initialStyle || 'highlight';
    var color = existing && COLOR_BY_ID[existing.color] ? existing.color : input.initialColor || 'amber';
    var note = String((existing && existing.note) || input.note || '').slice(0, MAX_NOTE_LENGTH);
    var original = { ranges: ranges.map(cloneRange), style: style, color: color, note: note };
    var dirty = false;
    var saving = false;
    var closed = false;
    return new Promise(function (resolve) {
      var mask = createEl('div', 'wkrm-mask');
      var panel = createEl('section', 'wkrm-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', existing ? '书签与批注' : '标记与批注');
      var head = createEl('header', 'wkrm-panel__head');
      var headText = createEl('div');
      headText.appendChild(createEl('span', 'wkrm-panel__code', 'PERSONAL / ANNOTATION'));
      headText.appendChild(createEl('h2', 'wkrm-panel__title', existing ? '书签与批注' : '标记与批注'));
      var headRight = createEl('div', 'wkrm-row');
      headRight.style.flexWrap = 'nowrap';
      var close = createEl('button', 'wkrm-icon', '×');
      close.type = 'button';
      close.setAttribute('aria-label', '关闭批注');
      headRight.appendChild(close);
      head.appendChild(headText);
      head.appendChild(headRight);
      var body = createEl('div', 'wkrm-panel__body');
      var quoteEl = createEl('div', 'wkrm-quote', quote);
      body.appendChild(quoteEl);
      var adjust = createEl('button', 'wkrm-btn', '调整原文范围');
      adjust.type = 'button';
      adjust.style.width = '100%';
      adjust.style.marginBottom = '4px';
      body.appendChild(adjust);
      function label(text) {
        var el = createEl('p', 'wkrm-label', text);
        body.appendChild(el);
      }
      label('标记方式');
      var styleRow = createEl('div', 'wkrm-row');
      body.appendChild(styleRow);
      label('标记颜色');
      var colorRow = createEl('div', 'wkrm-row');
      body.appendChild(colorRow);
      label('个人批注');
      var noteEl = d.createElement('textarea');
      noteEl.className = 'wkrm-note';
      noteEl.maxLength = MAX_NOTE_LENGTH;
      noteEl.placeholder = '记下此刻的理解，或慢慢写一段长文想法…';
      noteEl.value = note;
      noteEl.setAttribute('aria-label', '个人批注');
      body.appendChild(noteEl);
      var countEl = createEl('div', 'wkrm-count');
      var countLeft = createEl('span', null, '');
      var countRight = createEl('span', null, String(note.length) + ' / ' + MAX_NOTE_LENGTH);
      countEl.appendChild(countLeft);
      countEl.appendChild(countRight);
      body.appendChild(countEl);
      var error = createEl('p', 'wkrm-error');
      body.appendChild(error);
      var confirmBar = createEl('div', 'wkrm-confirm');
      confirmBar.hidden = true;
      var confirmText = createEl('span', null, '放弃未保存的批注？');
      var keepEditing = createEl('button', 'wkrm-btn', '继续编辑');
      keepEditing.type = 'button';
      var discard = createEl('button', 'wkrm-btn', '放弃修改');
      discard.type = 'button';
      confirmBar.appendChild(confirmText);
      confirmBar.appendChild(keepEditing);
      confirmBar.appendChild(discard);
      body.appendChild(confirmBar);
      var foot = createEl('footer', 'wkrm-panel__foot');
      var deleteBtn = null;
      if (existing && existing.id) {
        deleteBtn = createEl('button', 'wkrm-btn', '删除');
        deleteBtn.type = 'button';
        foot.appendChild(deleteBtn);
      }
      var save = createEl('button', 'wkrm-btn wkrm-btn--primary', existing ? '保存修改' : '保存到书签');
      save.type = 'button';
      foot.appendChild(save);
      panel.appendChild(head);
      panel.appendChild(body);
      panel.appendChild(foot);
      mask.appendChild(panel);
      d.body.appendChild(mask);
      editorRuntime.active = true;
      editorRuntime.cleanup = function () {
        if (mask.parentNode) mask.parentNode.removeChild(mask);
        d.removeEventListener('keydown', onKey, true);
      };

      function setDirty(next) {
        dirty = !!next;
        countLeft.textContent = dirty ? '未保存' : '';
      }

      function renderStyles() {
        styleRow.textContent = '';
        ['none', 'underline', 'highlight', 'outline'].forEach(function (id) {
          var info = STYLE_BY_ID[id];
          if (!info) return;
          var button = createEl('button', 'wkrm-chip', info.label);
          button.type = 'button';
          button.dataset.style = id;
          button.classList.toggle('is-on', id === style);
          button.setAttribute('aria-pressed', String(id === style));
          button.addEventListener('click', function () {
            style = id;
            setDirty(true);
            renderStyles();
          });
          styleRow.appendChild(button);
        });
      }

      function renderColors() {
        colorRow.textContent = '';
        MARK_COLORS.forEach(function (info) {
          var button = createEl('button', 'wkrm-chip');
          button.type = 'button';
          button.dataset.color = info.id;
          var swatch = createEl('i', 'wkrm-swatch');
          swatch.style.background = info.hex || 'currentColor';
          button.appendChild(swatch);
          button.appendChild(d.createTextNode(info.label));
          button.classList.toggle('is-on', info.id === color);
          button.setAttribute('aria-pressed', String(info.id === color));
          button.addEventListener('click', function () {
            color = info.id;
            setDirty(true);
            renderColors();
          });
          colorRow.appendChild(button);
        });
      }

      function updateNoteCount() {
        countRight.textContent = String(noteEl.value.length) + ' / ' + MAX_NOTE_LENGTH;
      }

      async function adjustRange() {
        if (saving) return;
        try {
          var projection = projectRanges(ranges);
          var picked = await openTextPicker({
            text: projection.text,
            initialRange: projection.initialRange,
            unit: 'word',
            title: '调整原文范围',
            scopeLabel: '所选片段与相邻段落；隐藏文字和其他片段保持不变。',
            confirmLabel: '使用此范围',
            maxSelection: MAX_QUOTE_LENGTH,
          });
          if (!picked) return;
          ranges = applyProjection(projection, picked);
          quote = rangeQuote(ranges, paragraphTextForQuote);
          quoteEl.textContent = quote;
          setDirty(true);
          error.textContent = '';
        } catch (err) {
          error.textContent = err && err.message ? err.message : '原文暂时不可读取，个人批注和颜色仍可编辑';
        }
      }

      function result() {
        return {
          id: existing && existing.id ? existing.id : input.id || '',
          chapterId: ranges[0].chapterId,
          ranges: ranges.map(cloneRange),
          style: style,
          color: color,
          note: noteEl.value.slice(0, MAX_NOTE_LENGTH),
          quote: quote,
          updatedAt: Date.now(),
        };
      }

      async function doSave() {
        if (saving) return;
        error.textContent = '';
        saving = true;
        save.disabled = true;
        save.textContent = '正在保存…';
        try {
          var value = result();
          var handler = input.onSave || runtime.options.onSave;
          if (typeof handler === 'function') await handler(value);
          finish(value);
        } catch (err) {
          saving = false;
          save.disabled = false;
          save.textContent = existing ? '保存修改' : '保存到书签';
          error.textContent = err && err.message ? err.message : '批注未保存，请重试';
        }
      }

      async function doDelete() {
        if (saving || !deleteBtn) return;
        if (!deleteBtn.dataset.confirm) {
          deleteBtn.dataset.confirm = '1';
          deleteBtn.textContent = '确认删除？';
          setTimeout(function () {
            if (deleteBtn && deleteBtn.dataset.confirm) {
              deleteBtn.textContent = '删除';
              delete deleteBtn.dataset.confirm;
            }
          }, 3200);
          return;
        }
        saving = true;
        deleteBtn.disabled = true;
        try {
          var handler = input.onDelete || runtime.options.onDelete;
          if (typeof handler === 'function') await handler(existing);
          finish(null);
        } catch (err) {
          saving = false;
          deleteBtn.disabled = false;
          error.textContent = '记录未删除，请重试';
        }
      }

      function requestClose() {
        if (saving) return;
        if (dirty && !closed) {
          confirmBar.hidden = false;
          return;
        }
        finish(null);
      }

      function finish(value) {
        if (closed) return;
        closed = true;
        editorRuntime.active = false;
        editorRuntime.cleanup = null;
        if (mask.parentNode) mask.parentNode.removeChild(mask);
        d.removeEventListener('keydown', onKey, true);
        resolve(value);
      }

      var onKey = function (event) {
        if (event.key === 'Escape' && !confirmBar.hidden) {
          event.preventDefault();
          confirmBar.hidden = true;
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          requestClose();
        }
      };
      d.addEventListener('keydown', onKey, true);
      close.addEventListener('click', requestClose);
      discard.addEventListener('click', function () {
        confirmBar.hidden = true;
        finish(null);
      });
      keepEditing.addEventListener('click', function () {
        confirmBar.hidden = true;
      });
      save.addEventListener('click', doSave);
      if (deleteBtn) deleteBtn.addEventListener('click', doDelete);
      adjust.addEventListener('click', adjustRange);
      noteEl.addEventListener('input', function () {
        setDirty(true);
        updateNoteCount();
      });
      mask.addEventListener('click', function (event) {
        if (event.target === mask) requestClose();
      });
      renderStyles();
      renderColors();
      updateNoteCount();
      setTimeout(function () {
        try {
          noteEl.focus({ preventScroll: true });
        } catch (err) {}
      }, 30);
    });
  }

  /* ==========================================================================
     DOM：长按按句选区 + 悬浮菜单
     ========================================================================== */

  function installSelectionAssist() {
    var d = doc();
    var flow = flowElement();
    if (!d || !flow || runtime.assistInstalled) return;
    runtime.assistInstalled = true;
    var start = null;
    var timer = 0;
    var movement = 0;
    function clearTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
    }
    function eligible(target) {
      if (!target) return false;
      if (target.closest && target.closest('.wkrm-sel-menu, .wkrm-mask, #top, #bottom, .sheet, .r-dict, #wktts-root'))
        return false;
      return true;
    }
    flow.addEventListener(
      'pointerdown',
      function (event) {
        if (event.button != null && event.button > 0) return;
        if (!eligible(event.target)) return;
        clearTimer();
        movement = 0;
        var x = event.clientX,
          y = event.clientY;
        start = { x: x, y: y };
        timer = setTimeout(function () {
          timer = 0;
          if (!start) return;
          runtime.longPressFired = true;
          // 等选区更新后扩展到整句。
          setTimeout(function () {
            if (!runtime.longPressFired) return;
            var sentence = selectSentenceFromSelection();
            if (!sentence) return;
            var selection = captureSelection();
            if (selection) showSelectionMenu(selection);
          }, 40);
        }, 480);
      },
      { passive: true }
    );
    flow.addEventListener(
      'pointermove',
      function (event) {
        if (!start) return;
        movement = Math.max(movement, Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y));
        if (movement > 12) clearTimer();
      },
      { passive: true }
    );
    var release = function () {
      clearTimer();
      start = null;
      setTimeout(function () {
        runtime.longPressFired = false;
      }, 60);
    };
    flow.addEventListener('pointerup', release, { passive: true });
    flow.addEventListener('pointercancel', release, { passive: true });
    // P0-05：双击完全归 wkTTS（tts.js 的 capture dblclick）；选句菜单只由长按 / 原生拖选唤起。
    var onSelection = function () {
      if (!runtime.longPressFired) return;
      var selection = captureSelection();
      if (selection) showSelectionMenu(selection);
    };
    d.addEventListener('selectionchange', onSelection);
    runtime.assistCleanup = function () {
      d.removeEventListener('selectionchange', onSelection);
      clearTimer();
    };
  }

  function enable(options) {
    return configure(Object.assign({}, options || {}, { enabled: true }));
  }

  function disable() {
    runtime.enabled = false;
    runtime.marks = [];
    runtime.activeChapters = null;
    clearHighlightRegistry();
    if (runtime.overlay) {
      while (runtime.overlay.firstChild) runtime.overlay.removeChild(runtime.overlay.firstChild);
    }
    closeMenu();
    return apiState();
  }

  return {
    version: '1.0.0',
    MARK_STYLES: MARK_STYLES,
    MARK_COLORS: MARK_COLORS,
    MAX_NOTE_LENGTH: MAX_NOTE_LENGTH,
    MAX_RANGES: MAX_RANGES,
    MAX_QUOTE_LENGTH: MAX_QUOTE_LENGTH,
    sentenceRange: sentenceRange,
    sentenceRangeDart: sentenceRangeDart,
    sentenceRanges: sentenceRanges,
    wordRanges: wordRanges,
    wordAt: wordAt,
    charRanges: charRanges,
    graphemeBoundaries: graphemeBoundaries,
    setFallbackWords: setFallbackWords,
    normalizeRange: normalizeRange,
    isValidRange: isValidRange,
    canonicalRanges: canonicalRanges,
    splitRangeByParagraph: splitRangeByParagraph,
    mergeAdjacentRanges: mergeAdjacentRanges,
    rangeQuote: rangeQuote,
    encodeRanges: encodeRanges,
    decodeRanges: decodeRanges,
    annotationDefaults: annotationDefaults,
    markInk: markInk,
    markTint: markTint,
    markStyleCss: markStyleCss,
    illustrationUrl: illustrationUrl,
    illustrationLayout: illustrationLayout,
    isNoteIcon: isNoteIcon,
    volumeIllustrations: volumeIllustrations,
    dedicatedIllustrationChapters: dedicatedIllustrationChapters,
    THEME_LAYOUTS: THEME_LAYOUTS,
    themeLayout: themeLayout,
    galleryLayout: galleryLayout,
    typographyLayout: typographyLayout,
    configure: configure,
    enable: enable,
    disable: disable,
    state: apiState,
    render: render,
    refresh: refresh,
    geometry: geometry,
    repositionOverlay: repositionOverlay,
    setActiveChapters: setActiveChapters,
    setOverlayHidden: setOverlayHidden,
    captureSelection: captureSelection,
    selectSentenceAt: selectSentenceAt,
    selectSentenceFromSelection: selectSentenceFromSelection,
    showSelectionMenu: showSelectionMenu,
    closeMenu: closeMenu,
    openEditor: openEditor,
    openTextPicker: openTextPicker,
    closeEditor: closeEditor,
    setMarks: setMarks,
    addMark: addMark,
    removeMark: removeMark,
    clearMarks: clearMarks,
    toast: toast,
    projectRanges: projectRanges,
    applyProjection: applyProjection,
    installSelectionAssist: installSelectionAssist,
    destroy: destroy,
    MENU_ACTIONS: MENU_ACTIONS,
    __test__: {
      clamp: clamp,
      graphemeBoundaries: graphemeBoundaries,
      sentenceRange: sentenceRange,
      sentenceRangeDart: sentenceRangeDart,
      sentenceRanges: sentenceRanges,
      wordRanges: wordRanges,
      forwardMaximumRanges: forwardMaximumRanges,
      canonicalRanges: canonicalRanges,
      splitRangeByParagraph: splitRangeByParagraph,
      mergeAdjacentRanges: mergeAdjacentRanges,
      rangeQuote: rangeQuote,
      markInk: markInk,
      markTint: markTint,
      markStyleCss: markStyleCss,
      volumeIllustrations: volumeIllustrations,
      galleryLayout: galleryLayout,
      typographyLayout: typographyLayout,
      THEME_LAYOUTS: THEME_LAYOUTS,
    },
  };
});
