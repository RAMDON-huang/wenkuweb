/**
 * 听书（TTS）客户端 —— C-2 独立模块
 *
 * 设计约束（与团队约定一致）：
 *  - 只新增本文件；不改 reader.js / pages.js / reader.css / read.html。
 *  - 阅读器 ready（window.__wk.stage === 'ready'）后，运行时注入“听书”悬浮按钮与控制面板，
 *    样式全部由本文件注入 <style>。
 *  - 播放源优先 /api/tts 在线音频；503 / 网络失败 / 解码失败自动降级 speechSynthesis（zh-CN）。
 *  - 按当前章 [data-pidx] 段落切块（<=500 字，长段按句读切），播放时高亮并跟随翻页；
 *    章节队列播完自动 window.__wk.turnPage(1) 续播下一章。
 *  - 对外暴露 window.wkTTS = { start, stop, pause, resume, state, ... }。
 *
 * 载入方式（任选其一，均无副作用）：
 *   <script src="/js/tts.js" type="module"></script>
 *   <script src="/js/tts.js" defer></script>
 */
(function () {
  'use strict';

  if (window.__wkTtsLoaded) return;
  window.__wkTtsLoaded = true;

  var SEG_MAX = 500;
  var TTS_TIMEOUT = 30000;
  var VOICES_TIMEOUT = 6000;
  var HEALTH_TIMEOUT = 4000;
  var DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';
  var SYSTEM_VOICE = '__system__';
  var CUSTOM_VOICE = '__custom__';
  // P1-01：自定义语音接口的唯一权威 store（设置页与听书面板都读写这一份；
  // 旧 wk.tts.prefs.v1.custom 在首次启动时迁移过来）。
  var CUSTOM_KEY = 'wk.ttsCustomV1';
  var PREF_KEY = 'wk.tts.prefs.v1';
  var PREFETCH_AHEAD = 2;
  var GAP_MAX = 3000;
  var SPEED_MIN = 0.5;
  var SPEED_MAX = 3;
  var SPEED_STEP = 0.05;
  var FOLLOW_DURATION = 520;

  var state = {
    installed: false,
    ready: false,
    panelOpen: false,
    mode: 'online', // online | system
    degraded: false,
    degradeReason: '',
    phase: 'idle', // idle | loading | playing | paused | error
    notice: '',
    error: '',
    voices: [],
    voicesLoading: false,
    voicesError: '',
    voiceId: DEFAULT_VOICE,
    voiceOverrides: {},
    speed: 1,
    gapMs: 0,
    follow: true,
    followAway: false,
    enhance: false,
    sleepAfterChapter: false,
    custom: null,
    customEnabled: false,
    language: 'zh-CN',
    programmaticScrollAt: 0,
    gapTimer: 0,
    audioContext: null,
    audioSource: null,
    compressor: null,
    returnAnim: 0,
    chapterIndex: -1,
    paragraphIndex: 0,
    queue: [],
    qi: 0,
    sleepAt: 0,
    sleepChoice: 0,
    sleepFading: false,
    sleepStopTimer: 0,
    fadeTimer: 0,
    sleepTicker: 0,
    runId: 0,
    token: 0,
    generation: 0,
    hiddenPaused: false,
    systemPaused: false,
    systemErrors: 0,
    internalSpeak: false,
    internalCancel: false,
    suppressAudioError: false,
    currentUtterance: null,
    lastLegacyAt: 0,
    health: null,
    onlineAvailable: true,
  };

  var ui = {};
  var audioEl = null;
  var activeUrl = '';
  var prefetchCache = new Map();
  var systemVoiceCache = { at: 0, voice: null };

  /* ──────────────────────────────────────────────────────────────
     小工具
     ────────────────────────────────────────────────────────────── */

  function clamp(n, min, max) {
    n = Number(n);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }
  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function engine() {
    return window.__wk && window.__wk.engine ? window.__wk.engine : null;
  }
  function escText(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function normText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, '');
  }
  function sanitizeSpeech(text) {
    return String(text == null ? '' : text)
      .replace(/\u00a0/g, ' ')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function hasSpeech(text) {
    try {
      return /[\p{L}\p{N}]/u.test(text);
    } catch (e) {
      return /[A-Za-z0-9\u4e00-\u9fa5]/.test(text);
    }
  }
  function docVisibility() {
    return document.visibilityState || 'visible';
  }
  function fetchWithTimeout(url, options, timeoutMs) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      try { ctrl.abort(); } catch (e) {}
    }, timeoutMs);
    var opts = {};
    for (var key in options) if (Object.prototype.hasOwnProperty.call(options, key)) opts[key] = options[key];
    opts.signal = ctrl.signal;
    return fetch(url, opts).finally(function () { clearTimeout(timer); });
  }
  function chapterData(index) {
    var eng = engine();
    if (!eng || !eng.chapterCache || typeof eng.chapterCache.get !== 'function') return null;
    return eng.chapterCache.get(index) || null;
  }
  function blockEl(paragraphIndex) {
    var eng = engine();
    if (!eng || !eng.flow) return null;
    try {
      return eng.flow.querySelector('[data-pidx="' + Number(paragraphIndex) + '"]');
    } catch (e) {
      return null;
    }
  }

  /* ──────────────────────────────────────────────────────────────
     语言分派 / 段落间隔（对齐 listening/languages.dart + models.dart）
     ────────────────────────────────────────────────────────────── */

  var KANA_RE = /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9f]/;
  var HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  var HANGUL_RE = /[\uac00-\ud7a3\u1100-\u11ff]/;

  function baseLanguage(value) {
    var tag = String(value == null ? '' : value).trim().replace(/_/g, '-');
    if (!tag) return '';
    var first = tag.split('-')[0].toLowerCase();
    if (first === 'chi' || first === 'zho') return 'zh';
    if (first === 'jpn') return 'ja';
    if (first === 'eng') return 'en';
    if (first === 'kor') return 'ko';
    return first;
  }

  /** 段落语言：显式 lang 元数据优先；否则按假名/谚文启发式，中文共享汉字保持中文。 */
  function paragraphLanguage(paragraphIndex, text) {
    var tag = '';
    try {
      var el = blockEl(paragraphIndex);
      var holder = el && el.closest ? el.closest('[lang]') : null;
      if (holder && holder !== document.documentElement) tag = holder.getAttribute('lang') || '';
    } catch (e) { tag = ''; }
    var explicit = baseLanguage(tag);
    if (explicit && explicit !== 'und') return explicit;
    var value = String(text == null ? '' : text);
    var kana = 0, han = 0, h;
    for (var i = 0; i < value.length; i += 1) {
      h = value.charAt(i);
      if (KANA_RE.test(h)) kana += 1;
      else if (HAN_RE.test(h)) han += 1;
    }
    if (kana > 0 && (han < 32 || kana * 10 >= han)) return 'ja';
    if (HANGUL_RE.test(value)) return 'ko';
    return baseLanguage(state.voiceId) === 'ja' ? 'ja' : 'zh';
  }

  function languageVoiceId(language) {
    var code = baseLanguage(language) || 'zh';
    var override = state.voiceOverrides && state.voiceOverrides[code];
    var known = function (id) {
      return state.voices.some(function (voice) { return voice && voice.id === id; });
    };
    // 自定义覆盖优先：即使音色列表尚未加载完，也按用户选择分派；服务端会做最终校验。
    if (override) return override;
    if (known(state.voiceId) && baseLanguage(state.voiceId) === code) return state.voiceId;
    var fallback = null;
    for (var i = 0; i < state.voices.length; i += 1) {
      var voice = state.voices[i];
      if (!voice || !voice.id) continue;
      if (baseLanguage(voice.locale) === code) { fallback = voice.id; break; }
    }
    return fallback || state.voiceId;
  }

  function normalizeGap(value) {
    var ms = Number(value);
    if (!Number.isFinite(ms)) return 0;
    ms = Math.max(0, Math.min(GAP_MAX, ms));
    return Math.round(ms / 100) * 100;
  }

  function normalizeSpeed(value) {
    var speed = Number(value);
    if (!Number.isFinite(speed)) return 1;
    speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, speed));
    return Number((Math.round(speed / SPEED_STEP) * SPEED_STEP).toFixed(2));
  }

  /* ──────────────────────────────────────────────────────────────
     分块与队列
     ────────────────────────────────────────────────────────────── */

  function splitChunks(text) {
    var clean = sanitizeSpeech(text);
    if (!clean || !hasSpeech(clean)) return [];
    var parts = [];
    var buffer = '';
    function flush() {
      var value = sanitizeSpeech(buffer);
      if (value && hasSpeech(value)) parts.push(value);
      buffer = '';
    }
    var sentences = clean.match(/[^。！？!?；;…]+[。！？!?；;…]*/g);
    if (!sentences || !sentences.length) sentences = [clean];
    for (var i = 0; i < sentences.length; i += 1) {
      var sentence = sentences[i];
      if (sentence.length > SEG_MAX) {
        flush();
        for (var pos = 0; pos < sentence.length; pos += SEG_MAX) {
          var piece = sanitizeSpeech(sentence.slice(pos, pos + SEG_MAX));
          if (piece && hasSpeech(piece)) parts.push(piece);
        }
      } else if ((buffer + sentence).length <= SEG_MAX) {
        buffer += sentence;
      } else {
        flush();
        buffer = sentence;
      }
    }
    flush();
    return parts;
  }

  function buildQueue(chapterIndex, fromParagraph) {
    var data = chapterData(chapterIndex);
    if (!data || !Array.isArray(data.paragraphs)) return [];
    var start = Math.max(0, Math.floor(Number(fromParagraph) || 0));
    var queue = [];
    for (var p = start; p < data.paragraphs.length; p += 1) {
      var para = data.paragraphs[p];
      if (!para || para.isImage) continue;
      var chunks = splitChunks(para.text || '');
      var language = paragraphLanguage(p, para.text || '');
      for (var c = 0; c < chunks.length; c += 1) {
        queue.push({ p: p, text: chunks[c], index: queue.length, language: language });
      }
    }
    return queue;
  }

  /** 纯函数版队列构造，供单测与语言分派断言。 */
  function buildQueueFromParagraphs(paragraphs, fromParagraph) {
    paragraphs = Array.isArray(paragraphs) ? paragraphs : [];
    var start = Math.max(0, Math.floor(Number(fromParagraph) || 0));
    var queue = [];
    for (var p = start; p < paragraphs.length; p += 1) {
      var para = paragraphs[p];
      if (!para || para.isImage) continue;
      var chunks = splitChunks(para.text || '');
      var language = paragraphLanguage(p, para.text || '');
      for (var c = 0; c < chunks.length; c += 1) {
        queue.push({ p: p, text: chunks[c], index: queue.length, language: language });
      }
    }
    return queue;
  }

  function findParagraphByText(text) {
    var eng = engine();
    if (!eng) return -1;
    var data = chapterData(eng.chapterIndex);
    if (!data || !Array.isArray(data.paragraphs)) return -1;
    var target = normText(text);
    if (!target) return -1;
    var loose = -1;
    for (var i = 0; i < data.paragraphs.length; i += 1) {
      var para = data.paragraphs[i];
      if (!para || para.isImage) continue;
      var value = normText(para.text);
      if (!value) continue;
      if (value === target) return i;
      if (loose < 0 && target.length > 8 && (value.indexOf(target) === 0 || target.indexOf(value) === 0) && Math.abs(value.length - target.length) <= 16) {
        loose = i;
      }
    }
    return loose;
  }

  /* ──────────────────────────────────────────────────────────────
     高亮与跟随
     ────────────────────────────────────────────────────────────── */

  function clearHighlight() {
    var eng = engine();
    if (!eng || !eng.flow) return;
    var marked = eng.flow.querySelectorAll('.wktts-current');
    for (var i = 0; i < marked.length; i += 1) marked[i].classList.remove('wktts-current');
    var rules = eng.flow.querySelectorAll('.wktts-rule');
    for (var j = 0; j < rules.length; j += 1) {
      if (rules[j].parentNode) rules[j].parentNode.removeChild(rules[j]);
    }
  }

  function removeLegacyHighlight() {
    var eng = engine();
    if (!eng || !eng.flow) return;
    var marked = eng.flow.querySelectorAll('.is-tts-active');
    for (var i = 0; i < marked.length; i += 1) marked[i].classList.remove('is-tts-active');
  }

  /** 半透底色 + 左/右 2.4px 圆角竖线（ReaderSpeechHighlightStyle）。 */
  function elTextOffset(paragraphIndex, sentenceText) {
    try {
      var el = blockEl(paragraphIndex);
      if (!el || !sentenceText) return 0;
      var full = String(el.textContent || '');
      var idx = full.indexOf(String(sentenceText).trim().slice(0, 24));
      return idx > 0 ? idx : 0;
    } catch (e) { return 0; }
  }

  function highlightParagraph(paragraphIndex) {
    var eng = engine();
    if (!eng || !eng.flow) return;
    var marked = eng.flow.querySelectorAll('.wktts-current');
    for (var i = 0; i < marked.length; i += 1) marked[i].classList.remove('wktts-current');
    var oldRules = eng.flow.querySelectorAll('.wktts-rule');
    for (var j = 0; j < oldRules.length; j += 1) {
      if (oldRules[j].parentNode) oldRules[j].parentNode.removeChild(oldRules[j]);
    }
    var el = blockEl(paragraphIndex);
    if (!el) return;
    el.classList.add('wktts-current');
    try {
      var position = window.getComputedStyle(el).position;
      if (!position || position === 'static') el.style.position = 'relative';
      // 竖线用 ::before 绘制：翻页克隆/重排时不会丢，也不会改动正文文本节点。
      el.classList.toggle('wktts-vertical', !!(eng.settings && eng.settings.writingMode === 'vertical'));
    } catch (e) {}
  }

  function ensureVisible(paragraphIndex, textOffset) {
    if (!state.follow) return;
    var eng = engine();
    if (!eng || !eng.flow) return;
    var el = blockEl(paragraphIndex);
    if (!el) return;
    var offset = Math.max(0, Number(textOffset) || 0);
    state.programmaticScrollAt = Date.now();
    try {
      if (eng.settings && eng.settings.flow === 'paginated' && typeof eng.restoreAnchor === 'function') {
        var data = chapterData(eng.chapterIndex);
        var fraction = 0;
        try {
          fraction = data && data.progress && typeof data.progress.fraction === 'function'
            ? data.progress.fraction(paragraphIndex, offset)
            : 0;
        } catch (e) { fraction = 0; }
        var result = eng.restoreAnchor({
          paragraphIndex: paragraphIndex,
          textOffset: offset,
          sourceFraction: fraction,
        });
        if (result && typeof result.catch === 'function') result.catch(function () {});
        return;
      }
      var scroller = eng.scroller;
      var host = eng.host || document.querySelector('#viewer');
      if (!scroller || !host) return;
      var view = host.getBoundingClientRect();
      var rect = el.getBoundingClientRect();
      var vertical = eng.settings && eng.settings.writingMode === 'vertical';
      if (vertical) {
        if (rect.right > view.right - 8 || rect.left < view.left + 8) {
          scroller.scrollBy({ left: rect.right - view.right + 48, behavior: 'smooth' });
        }
      } else if (rect.top < view.top + 8 || rect.bottom > view.bottom - 8) {
        scroller.scrollBy({ top: rect.top - view.top - 24, behavior: 'smooth' });
      }
    } catch (e) {}
  }

  /* ──────────────────────────────────────────────────────────────
     跟随朗读 / 回正胶囊（ReaderFollowDock）
     ────────────────────────────────────────────────────────────── */

  function isCurrentVisible() {
    var eng = engine();
    var el = blockEl(state.paragraphIndex);
    if (!eng || !el) return true;
    var host = eng.host || document.getElementById('viewer') || document.body;
    var view = host.getBoundingClientRect();
    var rect = el.getBoundingClientRect();
    var vertical = !!(eng.settings && eng.settings.writingMode === 'vertical');
    if (vertical) return rect.right > view.left + 8 && rect.left < view.right - 8;
    return rect.bottom > view.top + 8 && rect.top < view.bottom - 8;
  }

  function ensureFollowDock() {
    if (ui.followDock) return ui.followDock;
    var dock = document.createElement('button');
    dock.type = 'button';
    dock.id = 'wkttsFollowDock';
    dock.className = 'wktts-followdock';
    dock.hidden = true;
    dock.textContent = '回到朗读位置';
    dock.setAttribute('aria-label', '回到朗读位置');
    dock.addEventListener('click', function (event) {
      event.preventDefault();
      returnToCurrent();
    });
    document.body.appendChild(dock);
    ui.followDock = dock;
    return dock;
  }

  function showFollowDock() {
    var dock = ensureFollowDock();
    dock.hidden = false;
    state.followAway = true;
    updateUI();
  }

  function hideFollowDock() {
    if (ui.followDock) ui.followDock.hidden = true;
    state.followAway = false;
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function animateScrollTo(scroller, left, top, duration) {
    if (!scroller) return;
    if (state.returnAnim) cancelAnimationFrame(state.returnAnim);
    var startLeft = scroller.scrollLeft;
    var startTop = scroller.scrollTop;
    var deltaLeft = left - startLeft;
    var deltaTop = top - startTop;
    if (Math.abs(deltaLeft) < 1 && Math.abs(deltaTop) < 1) return;
    var started = 0;
    state.programmaticScrollAt = Date.now() + duration + 200;
    function step(now) {
      if (!started) started = now;
      var t = Math.min(1, (now - started) / duration);
      var eased = easeInOutCubic(t);
      scroller.scrollLeft = startLeft + deltaLeft * eased;
      scroller.scrollTop = startTop + deltaTop * eased;
      if (t < 1) state.returnAnim = requestAnimationFrame(step);
      else state.returnAnim = 0;
    }
    state.returnAnim = requestAnimationFrame(step);
  }

  function returnToCurrent() {
    hideFollowDock();
    var eng = engine();
    if (!eng) return;
    var el = blockEl(state.paragraphIndex);
    if (!el) return;
    state.follow = true;
    savePrefs();
    try {
      if (eng.settings && eng.settings.flow === 'paginated' && typeof eng.restoreAnchor === 'function') {
        var data = chapterData(eng.chapterIndex);
        var fraction = 0;
        try {
          fraction = data && data.progress && typeof data.progress.fraction === 'function'
            ? data.progress.fraction(state.paragraphIndex, 0)
            : 0;
        } catch (e) { fraction = 0; }
        var result = eng.restoreAnchor({ paragraphIndex: state.paragraphIndex, textOffset: 0, sourceFraction: fraction });
        if (result && typeof result.catch === 'function') result.catch(function () {});
      } else {
        var scroller = eng.scroller;
        var host = eng.host || document.getElementById('viewer') || document.body;
        if (!scroller) return;
        var view = host.getBoundingClientRect();
        var rect = el.getBoundingClientRect();
        var vertical = !!(eng.settings && eng.settings.writingMode === 'vertical');
        if (vertical) {
          var targetLeft = scroller.scrollLeft + (rect.left - view.left) - 24;
          animateScrollTo(scroller, targetLeft, scroller.scrollTop, FOLLOW_DURATION);
        } else {
          var targetTop = scroller.scrollTop + (rect.top - view.top) - 24;
          animateScrollTo(scroller, scroller.scrollLeft, targetTop, FOLLOW_DURATION);
        }
      }
      state.notice = '已回到朗读位置';
      updateUI();
    } catch (e) {}
  }

  function installFollowWatch() {
    var eng = engine();
    if (!eng || !eng.scroller || eng.scroller.__wkTtsFollowWatch) return;
    var scroller = eng.scroller;
    try {
      Object.defineProperty(scroller, '__wkTtsFollowWatch', { value: true });
    } catch (e) {}
    var scheduled = false;
    scroller.addEventListener('scroll', function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        if (state.phase !== 'playing' && state.phase !== 'loading') return;
        if (!state.follow) return;
        if (Date.now() - state.programmaticScrollAt < 800) return;
        if (isCurrentVisible()) hideFollowDock();
        else showFollowDock();
      });
    }, { passive: true });
  }

  function setFollow(value) {
    state.follow = !!value;
    if (state.follow) {
      state.followAway = false;
      hideFollowDock();
      ensureVisible(state.paragraphIndex);
    } else {
      hideFollowDock();
    }
    savePrefs();
    updateUI();
  }

  function setGap(value) {
    state.gapMs = normalizeGap(value);
    if (state.gapTimer) clearGap();
    savePrefs();
    updateUI();
  }

  function setVoiceOverride(language, voiceId) {
    var code = baseLanguage(language);
    if (!code) throw new Error('语言代码无效');
    var value = String(voiceId || '').trim();
    if (!value) delete state.voiceOverrides[code];
    else if (value.length <= 120) state.voiceOverrides[code] = value;
    else throw new Error('音色 id 过长');
    savePrefs();
    updateUI();
    return Object.assign({}, state.voiceOverrides);
  }

  /* ──────────────────────────────────────────────────────────────
     音频与预取
     ────────────────────────────────────────────────────────────── */

  function ensureAudio() {
    if (audioEl) return audioEl;
    audioEl = new Audio();
    audioEl.preload = 'auto';
    if ('preservesPitch' in audioEl) audioEl.preservesPitch = true;
    audioEl.addEventListener('ended', function () {
      if (state.phase === 'playing') advanceFromItem();
    });
    audioEl.addEventListener('error', function () {
      if (state.suppressAudioError) return;
      if (state.phase !== 'playing' && state.phase !== 'loading') return;
      var item = state.queue[state.qi];
      if (!item) return;
      fallbackFromOnline(item, state.qi, modeLabel() + '播放失败');
    });
    return audioEl;
  }

  /** Web Audio 响度均衡（DynamicsCompressorNode）；失败时静默回退直通。 */
  function ensureAudioGraph() {
    if (!state.enhance || !audioEl || state.audioSource) return;
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      var ctx = state.audioContext || new Ctx();
      state.audioContext = ctx;
      var source = ctx.createMediaElementSource(audioEl);
      var compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -24;
      compressor.knee.value = 30;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.25;
      source.connect(compressor);
      compressor.connect(ctx.destination);
      state.audioSource = source;
      state.compressor = compressor;
    } catch (e) {
      state.audioSource = null;
      state.compressor = null;
      state.enhance = false;
    }
  }

  function resumeAudioContext() {
    if (!state.audioContext) return;
    try {
      if (state.audioContext.state === 'suspended') state.audioContext.resume().catch(function () {});
    } catch (e) {}
  }

  function setEnhance(value) {
    state.enhance = !!value;
    ensureAudio();
    if (state.enhance) {
      ensureAudioGraph();
      resumeAudioContext();
    } else if (state.audioSource && state.audioContext) {
      try {
        state.audioSource.disconnect();
        if (state.compressor) state.compressor.disconnect();
        state.audioSource.connect(state.audioContext.destination);
      } catch (e) {}
    }
    savePrefs();
    updateUI();
  }

  function stopAudio() {
    state.suppressAudioError = true;
    if (audioEl) {
      try { audioEl.pause(); } catch (e) {}
      try { audioEl.removeAttribute('src'); audioEl.load(); } catch (e) {}
    }
    if (activeUrl) {
      try { URL.revokeObjectURL(activeUrl); } catch (e) {}
      activeUrl = '';
    }
    setTimeout(function () { state.suppressAudioError = false; }, 0);
  }

  function clearPrefetch() {
    state.generation += 1;
    prefetchCache.clear();
  }

  function prunePrefetch() {
    var keepMin = Math.max(0, state.qi - 1);
    var keepMax = state.qi + PREFETCH_AHEAD + 2;
    prefetchCache.forEach(function (_record, key) {
      if (key < keepMin || key > keepMax) prefetchCache.delete(key);
    });
  }

  function itemVoice(item) {
    if (state.mode === 'custom') return (state.custom && state.custom.voice) || 'default';
    if (state.mode === 'system') return 'system';
    return languageVoiceId(item && item.language);
  }

  function audioKey(item) {
    if (!item) return '';
    return [
      state.mode,
      itemVoice(item),
      item.text,
      state.mode === 'custom' && state.custom
        ? String(state.custom.url || '') + '|' + JSON.stringify(state.custom.params || {}) + '|' + state.speed
        : '',
    ].join('|');
  }

  function customRequestBody(item) {
    var custom = state.custom || {};
    var params = {};
    var source = custom.params && typeof custom.params === 'object' ? custom.params : {};
    Object.keys(source).forEach(function (key) {
      if (/^[A-Za-z0-9_.-]{1,40}$/.test(key)) params[key] = source[key];
    });
    if (params.speed == null) params.speed = state.speed;
    var body = {
      url: custom.url,
      voice: itemVoice(item),
      text: item.text,
      textField: custom.textField === 'input' ? 'input' : 'text',
      params: params,
    };
    if (custom.authorization) body.authorization = custom.authorization;
    return body;
  }

  function responseError(res, label) {
    return res.text().catch(function () { return ''; }).then(function (body) {
      var detail = '';
      try {
        var data = JSON.parse(body);
        if (data && data.error) detail = String(data.error);
      } catch (e) {
        detail = String(body || '').slice(0, 80);
      }
      var error = new Error(label + ' ' + res.status + (detail ? ' · ' + detail : ''));
      error.status = res.status;
      throw error;
    });
  }

  function readAudioResponse(res, label) {
    var type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type && type.indexOf('audio/') !== 0 && type !== 'application/octet-stream' && type !== 'binary/octet-stream') {
      return responseError({ status: res.status, text: function () { return res.text(); } }, label + '返回了非音频内容');
    }
    return res.arrayBuffer().then(function (buffer) {
      if (!buffer || buffer.byteLength < 128) throw new Error(label + '返回空音频');
      return { buffer: buffer, type: type.indexOf('audio/') === 0 ? type : 'audio/mpeg' };
    });
  }

  function fetchAudio(item) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      try { ctrl.abort(); } catch (e) {}
    }, TTS_TIMEOUT);
    var custom = state.mode === 'custom';
    var url = custom ? '/api/tts/custom' : '/api/tts';
    var payload = custom
      ? customRequestBody(item)
      : { text: item.text, voice: itemVoice(item), rate: '+0%', pitch: '+0Hz' };
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    }).then(function (res) {
      if (!res.ok) return responseError(res, custom ? '自定义音源' : '在线音源');
      return readAudioResponse(res, custom ? '自定义音源' : '在线音源');
    }).finally(function () {
      clearTimeout(timer);
    });
  }

  function prefetchIndex(index) {
    if (state.mode === 'system') return;
    var item = state.queue[index];
    if (!item) return;
    var gen = state.generation;
    var key = audioKey(item);
    var hit = prefetchCache.get(index);
    if (hit && hit.key === key && hit.gen === gen) return;
    var record = { key: key, gen: gen, audio: null, promise: null, error: null };
    prefetchCache.set(index, record);
    record.promise = fetchAudio(item).then(function (audio) {
      if (record.gen === state.generation && record.key === key) record.audio = audio;
    }).catch(function (error) {
      record.error = error;
    });
  }

  function takeAudio(index) {
    var item = state.queue[index];
    if (!item) return Promise.reject(new Error('播放队列为空'));
    var record = prefetchCache.get(index);
    var key = audioKey(item);
    if (record && record.key === key && record.gen === state.generation) {
      if (record.audio) return Promise.resolve(record.audio);
      if (record.promise) {
        return record.promise.then(function () {
          if (record.audio && record.key === key) return record.audio;
          return fetchAudio(item);
        });
      }
    }
    return fetchAudio(item);
  }

  /* ──────────────────────────────────────────────────────────────
     系统语音
     ────────────────────────────────────────────────────────────── */

  function pickSystemVoice(language) {
    var synth = window.speechSynthesis;
    if (!synth || typeof synth.getVoices !== 'function') return null;
    var code = baseLanguage(language) || 'zh';
    var now = Date.now();
    if (now - systemVoiceCache.at < 4000 && systemVoiceCache.code === code) return systemVoiceCache.voice;
    var voices = [];
    try { voices = synth.getVoices() || []; } catch (e) { voices = []; }
    var matcher = {
      zh: /^(zh|cmn)(-|$)/i,
      ja: /^ja(-|$)/i,
      ko: /^ko(-|$)/i,
      en: /^en(-|$)/i,
    }[code] || new RegExp('^' + code + '(-|$)', 'i');
    var matched = voices.filter(function (voice) { return matcher.test(String(voice.lang || '')); });
    var chosen = null;
    for (var i = 0; i < matched.length; i += 1) {
      if (matched[i].localService) { chosen = matched[i]; break; }
    }
    if (!chosen) chosen = matched[0] || null;
    systemVoiceCache = { at: now, voice: chosen, code: code };
    return chosen;
  }

  function cancelSpeech() {
    var synth = window.speechSynthesis;
    if (!synth) return;
    state.internalCancel = true;
    try { synth.cancel(); } catch (e) {}
    state.internalCancel = false;
    state.currentUtterance = null;
  }

  function speakSystem(item, index) {
    if (!item) return;
    var synth = window.speechSynthesis;
    if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
      state.phase = 'error';
      state.error = '系统语音不可用';
      updateUI();
      return;
    }
    cancelSpeech();
    var token = ++state.token;
    var utter = null;
    try {
      utter = new SpeechSynthesisUtterance(item.text);
    } catch (e) {
      state.phase = 'error';
      state.error = '系统语音初始化失败';
      updateUI();
      return;
    }
    var language = baseLanguage(item.language) || 'zh';
    utter.lang = language === 'zh' ? 'zh-CN' : language;
    utter.rate = clamp(state.speed, SPEED_MIN, SPEED_MAX);
    utter.pitch = 1;
    utter.volume = 1;
    var voice = pickSystemVoice(language);
    if (voice) utter.voice = voice;
    state.language = language;
    state.currentUtterance = utter;

    utter.onend = function () {
      if (token !== state.token) return;
      state.currentUtterance = null;
      if (state.phase === 'paused') return;
      state.systemErrors = 0;
      if (sleepDue()) { sleepFadeStop(); return; }
      advanceFromItem();
    };
    utter.onerror = function (event) {
      if (token !== state.token) return;
      var kind = event && event.error;
      if (kind === 'canceled' || kind === 'interrupted') return;
      state.currentUtterance = null;
      state.systemErrors += 1;
      if (state.phase === 'paused') return;
      if (state.systemErrors >= 3) {
        state.phase = 'error';
        state.error = '系统语音连续失败';
        updateUI();
        return;
      }
      advanceFromItem();
    };

    state.phase = 'playing';
    state.error = '';
    state.notice = '';
    updateUI();

    state.internalSpeak = true;
    try {
      synth.speak(utter);
    } catch (e) {
      state.internalSpeak = false;
      state.phase = 'error';
      state.error = '系统语音启动失败';
      updateUI();
      return;
    }
    state.internalSpeak = false;
    updateUI();
  }

  function bindSystemVoices() {
    var synth = window.speechSynthesis;
    if (!synth || synth.__wkTtsVoicesBound) return;
    try {
      synth.addEventListener('voiceschanged', function () { systemVoiceCache.at = 0; });
      Object.defineProperty(synth, '__wkTtsVoicesBound', { value: true });
    } catch (e) {}
  }

  /* ──────────────────────────────────────────────────────────────
     播放主循环
     ────────────────────────────────────────────────────────────── */

  function modeLabel() {
    if (state.mode === 'custom') return state.degraded ? '自定义音色（降级）' : '自定义音色';
    if (state.mode === 'online') return state.degraded ? '在线音色（降级）' : '在线音色';
    return state.degraded ? '系统语音（降级）' : '系统语音';
  }

  /**
   * 音源降级链：自定义接口 → 在线 Edge（若可用）→ 浏览器系统语音。
   * 只有降级到系统语音才标记 degraded，避免 503 后误显示“系统语音”。
   */
  function degrade(reason) {
    var from = state.mode;
    var next = from === 'custom' && state.onlineAvailable ? 'online' : 'system';
    if (from === 'system' && state.degraded) {
      if (reason) state.degradeReason = reason;
      return;
    }
    state.mode = next;
    state.degradeReason = reason || (next === 'online' ? '自定义音源不可用' : '在线音源不可用');
    if (next === 'online') {
      state.degraded = false;
      state.notice = state.degradeReason + '，已切回在线音色';
    } else {
      state.degraded = true;
      state.onlineAvailable = false;
    }
    clearPrefetch();
    stopAudio();
    state.currentUtterance = null;
    updateUI();
  }

  function fallbackFromOnline(item, index, reason) {
    if (state.mode === 'system') return;
    degrade(reason);
    if (item) playIndex(index);
  }

  function clearGap() {
    if (state.gapTimer) {
      clearTimeout(state.gapTimer);
      state.gapTimer = 0;
    }
  }

  function advanceFromItem() {
    if (state.phase === 'paused' || state.phase === 'idle') return;
    clearGap();
    var current = state.queue[state.qi];
    var next = state.qi + 1;
    var nextItem = next < state.queue.length ? state.queue[next] : null;
    var changesParagraph = !!(current && (!nextItem || nextItem.p !== current.p));
    var gap = changesParagraph ? normalizeGap(state.gapMs) : 0;
    function advance() {
      if (state.phase === 'paused' || state.phase === 'idle') return;
      if (nextItem) playIndex(next);
      else onQueueEnd();
    }
    if (gap > 0) {
      var run = state.runId;
      state.notice = '段落间隔 ' + (gap / 1000).toFixed(1) + 's';
      updateUI();
      state.gapTimer = setTimeout(function () {
        state.gapTimer = 0;
        if (run !== state.runId) return;
        if (state.notice.indexOf('段落间隔') === 0) state.notice = '';
        advance();
      }, gap);
    } else {
      advance();
    }
  }

  function playIndex(index) {
    var eng = engine();
    if (!eng) return;
    if (index >= state.queue.length) { onQueueEnd(); return; }
    if (eng.chapterIndex !== state.chapterIndex) {
      resyncChapter();
      if (!state.queue.length) { onQueueEnd(); return; }
      index = 0;
    }
    state.qi = index;
    var item = state.queue[index];
    if (!item) { onQueueEnd(); return; }
    state.paragraphIndex = item.p;
    state.language = baseLanguage(item.language) || 'zh';
    highlightParagraph(item.p);
    var itemOffset = Number.isFinite(Number(item.offset)) ? Number(item.offset) : 0;
    if (!itemOffset && item.text && elTextOffset(item.p, item.text) > 0) {
      itemOffset = elTextOffset(item.p, item.text);
    }
    ensureVisible(item.p, itemOffset);
    prunePrefetch();
    updateUI();
    if (sleepDue()) { sleepFadeStop(); return; }
    if (state.mode === 'system') {
      speakSystem(item, index);
      return;
    }
    playOnline(item, index);
  }

  function playOnline(item, index) {
    var run = state.runId;
    var token = ++state.token;
    state.phase = 'loading';
    updateUI();
    takeAudio(index).then(function (audio) {
      if (run !== state.runId || token !== state.token) return;
      var el = ensureAudio();
      ensureAudioGraph();
      resumeAudioContext();
      var url = URL.createObjectURL(new Blob([audio.buffer], { type: audio.type || 'audio/mpeg' }));
      if (activeUrl) {
        try { URL.revokeObjectURL(activeUrl); } catch (e) {}
      }
      activeUrl = url;
      el.src = url;
      // HTMLMediaElement 在换源/load 时会把 playbackRate 重置为 defaultPlaybackRate，
      // 所以换源之后（而不是之前）同时写两个值，2.0× 才能在下一段继续生效。
      el.defaultPlaybackRate = clamp(state.speed, SPEED_MIN, SPEED_MAX);
      el.playbackRate = clamp(state.speed, SPEED_MIN, SPEED_MAX);
      if ('preservesPitch' in el) el.preservesPitch = true;
      el.volume = state.sleepFading ? 0 : 1;
      var playing;
      try {
        playing = el.play();
      } catch (error) {
        fallbackFromOnline(item, index, modeLabel() + '播放失败');
        return;
      }
      return Promise.resolve(playing).then(function () {
        if (run !== state.runId || token !== state.token) {
          try { el.pause(); } catch (e) {}
          return;
        }
        if (state.phase === 'paused') {
          try { el.pause(); } catch (e) {}
          return;
        }
        state.phase = 'playing';
        state.error = '';
        state.notice = '';
        state.systemErrors = 0;
        updateUI();
        prefetchIndex(index + 1);
        prefetchIndex(index + 2);
      }).catch(function (error) {
        if (run !== state.runId || token !== state.token) return;
        if (error && error.name === 'NotAllowedError') {
          state.phase = 'paused';
          state.error = '浏览器未允许自动播放，请再点一次继续';
          updateUI();
          return;
        }
        fallbackFromOnline(item, index, '在线音频播放失败');
      });
    }).catch(function (error) {
      if (run !== state.runId || token !== state.token) return;
      if (error && error.name === 'AbortError') return;
      fallbackFromOnline(item, index, error && error.message ? error.message : '在线音源不可用');
    });
  }

  function resyncChapter() {
    var eng = engine();
    if (!eng) return false;
    clearPrefetch();
    state.chapterIndex = eng.chapterIndex;
    state.queue = buildQueue(state.chapterIndex, 0);
    state.qi = 0;
    return state.queue.length > 0;
  }

  function onQueueEnd(depth) {
    depth = depth || 0;
    var eng = engine();
    if (!eng) { stopInternal('end'); return; }
    if (eng.chapterIndex !== state.chapterIndex) {
      if (resyncChapter()) { playIndex(0); return; }
    }
    if (state.sleepAfterChapter) {
      state.sleepAfterChapter = false;
      clearSleep(false);
      state.sleepChoice = 0;
      if (typeof pause === 'function') pause();
      state.notice = '本章结束 · 已暂停';
      updateUI();
      return;
    }
    if (eng.chapterIndex >= eng.chapters.length - 1) {
      stopInternal('end');
      state.notice = '已到全书末尾';
      updateUI();
      return;
    }
    var run = state.runId;
    var oldChapter = eng.chapterIndex;
    state.phase = 'loading';
    updateUI();
    var moved = false;

    function finishAdvance() {
      if (run !== state.runId) return;
      if (!moved) {
        stopInternal('end');
        state.notice = '无法进入下一章';
        updateUI();
        return;
      }
      var deadline = Date.now() + 6000;
      function waitData() {
        if (run !== state.runId) return;
        var data = chapterData(eng.chapterIndex);
        if ((data && Array.isArray(data.paragraphs) && data.paragraphs.length) || Date.now() > deadline) {
          state.chapterIndex = eng.chapterIndex;
          state.queue = buildQueue(state.chapterIndex, 0);
          state.qi = 0;
          clearPrefetch();
          if (!state.queue.length) {
            if (depth < 4) onQueueEnd(depth + 1);
            else { stopInternal('end'); state.notice = '后续章节没有可朗读的文本'; updateUI(); }
            return;
          }
          playIndex(0);
          return;
        }
        setTimeout(waitData, 80);
      }
      waitData();
    }

    if (eng.settings && eng.settings.flow === 'paginated') {
      var attempts = 0;
      function tryTurn() {
        if (run !== state.runId) return;
        if (eng.chapterIndex !== oldChapter) { moved = true; finishAdvance(); return; }
        if (attempts >= 3) { openNext(); return; }
        attempts += 1;
        Promise.resolve()
          .then(function () {
            if (window.__wk && typeof window.__wk.turnPage === 'function') return window.__wk.turnPage(1);
            return eng.stepPage(1);
          })
          .catch(function () {})
          .then(function () {
            if (run !== state.runId) return;
            if (eng.chapterIndex !== oldChapter) { moved = true; finishAdvance(); return; }
            setTimeout(tryTurn, 260);
          });
      }
      function openNext() {
        Promise.resolve()
          .then(function () { return eng.openChapter(Math.min(oldChapter + 1, eng.chapters.length - 1), 0); })
          .catch(function () {})
          .then(function () {
            moved = eng.chapterIndex !== oldChapter;
            finishAdvance();
          });
      }
      tryTurn();
      return;
    }

    Promise.resolve()
      .then(function () { return eng.openChapter(Math.min(oldChapter + 1, eng.chapters.length - 1), 0); })
      .catch(function () {})
      .then(function () {
        moved = eng.chapterIndex !== oldChapter;
        finishAdvance();
      });
  }

  /* ──────────────────────────────────────────────────────────────
     睡眠定时
     ────────────────────────────────────────────────────────────── */

  function sleepDue() {
    return state.sleepAt > 0 && Date.now() >= state.sleepAt;
  }

  function clearSleep(update) {
    state.sleepAt = 0;
    state.sleepChoice = 0;
    state.sleepAfterChapter = false;
    state.sleepFading = false;
    if (state.sleepTicker) {
      clearInterval(state.sleepTicker);
      state.sleepTicker = 0;
    }
    if (state.sleepStopTimer) {
      clearTimeout(state.sleepStopTimer);
      state.sleepStopTimer = 0;
    }
    if (state.fadeTimer) {
      clearInterval(state.fadeTimer);
      state.fadeTimer = 0;
    }
    if (update !== false) updateUI();
  }

  function mmss(milliseconds) {
    var total = Math.max(0, Math.ceil(milliseconds / 1000));
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    return minutes + ':' + String(seconds).padStart(2, '0');
  }

  function updateSleepStat() {
    if (!ui.sleepStat) return;
    if (state.sleepAt) {
      ui.sleepStat.textContent = '睡眠定时 · 剩余 ' + mmss(state.sleepAt - Date.now());
    } else if (state.sleepAfterChapter) {
      ui.sleepStat.textContent = '睡眠定时 · 本章结束后暂停';
    } else {
      ui.sleepStat.textContent = '未设置睡眠定时';
    }
    var chips = ui.sleepChips ? ui.sleepChips.querySelectorAll('button[data-min]') : [];
    for (var i = 0; i < chips.length; i += 1) {
      var minutes = Number(chips[i].getAttribute('data-min'));
      var on = minutes === 0
        ? !state.sleepAt && !state.sleepAfterChapter
        : minutes === -1
          ? state.sleepAfterChapter
          : (state.sleepAt > 0 && state.sleepChoice === minutes);
      chips[i].classList.toggle('is-on', on);
    }
  }

  function startSleepTicker() {
    if (state.sleepTicker) clearInterval(state.sleepTicker);
    state.sleepTicker = setInterval(function () {
      if (!state.sleepAt) {
        clearInterval(state.sleepTicker);
        state.sleepTicker = 0;
        updateSleepStat();
        return;
      }
      if (sleepDue()) {
        clearInterval(state.sleepTicker);
        state.sleepTicker = 0;
        if (state.phase === 'playing' || state.phase === 'loading') {
          sleepFadeStop();
        } else {
          state.sleepAt = 0;
          state.sleepChoice = 0;
          state.notice = '睡眠定时已到';
          updateUI();
        }
        return;
      }
      updateSleepStat();
    }, 400);
    updateSleepStat();
  }

  function setSleepMinutes(minutes) {
    // -1 / 'chapter'：本章结束（对齐 ListeningController.setSleep(afterChapter: true)）。
    if (minutes === 'chapter' || Number(minutes) === -1) {
      clearSleep(false);
      state.sleepAfterChapter = true;
      state.notice = '本章结束后将暂停';
      startSleepTicker();
      updateUI();
      return;
    }
    minutes = Number(minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      clearSleep();
      state.notice = '';
      updateUI();
      return;
    }
    var capped = Math.min(minutes, 12 * 60);
    state.sleepAfterChapter = false;
    state.sleepAt = Date.now() + capped * 60000;
    state.sleepChoice = capped;
    state.sleepFading = false;
    state.notice = '';
    startSleepTicker();
    updateUI();
  }

  function finishSleepStop() {
    if (state.fadeTimer) {
      clearInterval(state.fadeTimer);
      state.fadeTimer = 0;
    }
    if (state.sleepStopTimer) {
      clearTimeout(state.sleepStopTimer);
      state.sleepStopTimer = 0;
    }
    stopInternal('sleep');
  }

  function sleepFadeStop() {
    if (state.sleepFading) return;
    state.sleepFading = true;
    state.notice = '睡眠定时 · 正在淡出';
    updateUI();
    var started = Date.now();
    if ((state.mode === 'online' || state.mode === 'custom') && audioEl && state.phase !== 'paused') {
      var from = Number(audioEl.volume);
      if (!Number.isFinite(from) || from <= 0) from = 1;
      state.fadeTimer = setInterval(function () {
        var t = Math.min(1, (Date.now() - started) / 1200);
        try { audioEl.volume = Math.max(0, from * (1 - t)); } catch (e) {}
        if (t >= 1) finishSleepStop();
      }, 60);
    } else {
      var utter = state.currentUtterance;
      if (utter) {
        try { utter.volume = 0.2; } catch (e) {}
      }
      state.sleepStopTimer = setTimeout(finishSleepStop, 700);
    }
  }

  /* ──────────────────────────────────────────────────────────────
     控制命令
     ────────────────────────────────────────────────────────────── */

  function stopInternal(reason) {
    clearGap();
    if (state.fadeTimer) {
      clearInterval(state.fadeTimer);
      state.fadeTimer = 0;
    }
    if (state.sleepStopTimer) {
      clearTimeout(state.sleepStopTimer);
      state.sleepStopTimer = 0;
    }
    if (state.returnAnim) {
      cancelAnimationFrame(state.returnAnim);
      state.returnAnim = 0;
    }
    hideFollowDock();
    state.runId += 1;
    state.token += 1;
    state.phase = 'idle';
    state.qi = 0;
    state.queue = [];
    state.systemPaused = false;
    state.systemErrors = 0;
    state.sleepFading = false;
    state.hiddenPaused = false;
    clearPrefetch();
    stopAudio();
    cancelSpeech();
    clearHighlight();
    clearSleep(false);
    if (audioEl) {
      try { audioEl.volume = 1; } catch (e) {}
    }
    if (reason === 'sleep') state.notice = '睡眠定时已停止播放';
    else state.notice = '';
    updateUI();
  }

  function stop() {
    stopInternal('manual');
  }

  function pause() {
    if (state.phase !== 'playing' && state.phase !== 'loading') return false;
    clearGap();
    if (state.mode === 'system') {
      var synth = window.speechSynthesis;
      if (synth && typeof synth.pause === 'function') {
        try { synth.pause(); state.systemPaused = true; } catch (e) {}
      }
    } else if (audioEl) {
      try { audioEl.pause(); } catch (e) {}
    }
    state.phase = 'paused';
    state.notice = '';
    updateUI();
    return true;
  }

  function resume() {
    if (state.phase === 'paused') {
      state.notice = '';
      if (state.mode === 'system') {
        var synth = window.speechSynthesis;
        if (state.systemPaused && synth && synth.paused) {
          try { synth.resume(); } catch (e) {}
          state.systemPaused = false;
          state.phase = 'playing';
          updateUI();
          return true;
        }
        var systemItem = state.queue[state.qi];
        if (systemItem) {
          state.systemPaused = false;
          state.phase = 'playing';
          speakSystem(systemItem, state.qi);
          return true;
        }
        return false;
      }
      var el = ensureAudio();
      var item = state.queue[state.qi];
      if (!el.src && item) {
        state.phase = 'loading';
        playOnline(item, state.qi);
        return true;
      }
      state.phase = 'playing';
      updateUI();
      try {
        var playing = el.play();
        if (playing && typeof playing.catch === 'function') {
          playing.catch(function () {
            if (item) fallbackFromOnline(item, state.qi, '在线音频续播失败');
          });
        }
      } catch (e) {
        if (item) fallbackFromOnline(item, state.qi, '在线音频续播失败');
      }
      prefetchIndex(state.qi + 1);
      prefetchIndex(state.qi + 2);
      return true;
    }
    if (state.phase === 'idle') {
      start();
      return true;
    }
    return false;
  }

  function start(options) {
    options = options || {};
    if (!state.ready) return Promise.resolve(false);
    var eng = engine();
    if (!eng) return Promise.resolve(false);

    var run = (state.runId += 1);
    state.token += 1;
    clearGap();
    hideFollowDock();
    cancelSpeech();
    stopAudio();
    clearHighlight();
    removeLegacyHighlight();
    ensureAudio();
    ensureAudioGraph();
    resumeAudioContext();
    installFollowWatch();
    if (state.mode === 'custom' && !state.custom) state.mode = 'online';
    if (state.mode === 'system' && (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== 'function')) {
      state.phase = 'error';
      state.error = '系统语音不可用，请切换在线音色';
      updateUI();
      return Promise.resolve(false);
    }
    state.error = '';
    state.notice = '';
    state.systemPaused = false;
    state.systemErrors = 0;
    state.sleepFading = false;
    state.hiddenPaused = false;
    clearPrefetch();

    var chapterIndex = Number.isInteger(options.chapterIndex) ? options.chapterIndex : eng.chapterIndex;
    var afterChapter = Promise.resolve();
    if (chapterIndex !== eng.chapterIndex) {
      afterChapter = Promise.resolve(eng.openChapter(chapterIndex, 0)).catch(function () {});
    }

    return afterChapter.then(function () {
      if (run !== state.runId) return false;
      state.chapterIndex = eng.chapterIndex;
      var from = options.paragraphIndex;
      if (from === undefined || from === null) {
        if (options.text) {
          var found = findParagraphByText(options.text);
          if (found >= 0) from = found;
        }
      }
      if (from === undefined || from === null) {
        try {
          var anchor = eng.captureAnchor ? eng.captureAnchor() : null;
          from = anchor && Number(anchor.paragraphIndex) || 0;
        } catch (e) {
          from = 0;
        }
      }
      from = Math.max(0, Math.floor(Number(from) || 0));
      state.queue = buildQueue(state.chapterIndex, from);

      var guard = 0;
      function fillForward() {
        if (state.queue.length) return Promise.resolve();
        if (guard >= 3) return Promise.resolve();
        if (state.chapterIndex >= eng.chapters.length - 1) return Promise.resolve();
        guard += 1;
        return Promise.resolve(eng.openChapter(state.chapterIndex + 1, 0)).catch(function () {}).then(function () {
          if (run !== state.runId) return;
          state.chapterIndex = eng.chapterIndex;
          state.queue = buildQueue(state.chapterIndex, 0);
          return fillForward();
        });
      }

      return fillForward().then(function () {
        if (run !== state.runId) return false;
        if (!state.queue.length) {
          state.phase = 'error';
          state.error = '本章没有可朗读的文本';
          updateUI();
          return false;
        }
        state.qi = 0;
        state.paragraphIndex = state.queue[0].p;
        state.phase = 'loading';
        updateUI();
        playIndex(0);
        return true;
      });
    }).catch(function (error) {
      if (run !== state.runId) return false;
      state.phase = 'error';
      state.error = error && error.message ? error.message : '听书启动失败';
      updateUI();
      return false;
    });
  }

  function setSpeed(value) {
    var speed = normalizeSpeed(value);
    state.speed = speed;
    if (audioEl) {
      try {
        audioEl.defaultPlaybackRate = speed;
        audioEl.playbackRate = speed;
      } catch (e) {}
    }
    if (ui.rate) ui.rate.value = String(speed);
    if (ui.rateOut) ui.rateOut.textContent = speed.toFixed(2) + '×';
    savePrefs();
    updateUI();
  }

  /** 自定义接口在服务端合成，改速后需要重新请求当前段。 */
  function applySpeedChange(value) {
    setSpeed(value);
    if (state.mode === 'custom' && (state.phase === 'playing' || state.phase === 'loading')) {
      clearPrefetch();
      var item = state.queue[state.qi];
      if (item) playIndex(state.qi);
    }
  }

  function setVoice(id) {
    id = String(id || '');
    if (id === CUSTOM_VOICE) {
      if (!state.custom) {
        openCustomVoicePanel();
        return;
      }
      state.mode = 'custom';
      state.degraded = false;
      state.degradeReason = '';
      state.voicesError = '';
      clearPrefetch();
      stopAudio();
      cancelSpeech();
      if (ui.voice) ui.voice.value = CUSTOM_VOICE;
      var customItem = state.queue[state.qi];
      if (customItem && (state.phase === 'playing' || state.phase === 'loading')) {
        state.phase = 'loading';
        playOnline(customItem, state.qi);
      }
      savePrefs();
      updateUI();
      return;
    }
    if (id === SYSTEM_VOICE) {
      state.voicesError = '';
      state.mode = 'system';
      state.degraded = false;
      state.degradeReason = '';
      clearPrefetch();
      stopAudio();
      cancelSpeech();
      if (ui.voice) ui.voice.value = SYSTEM_VOICE;
      var item = state.queue[state.qi];
      if (item && (state.phase === 'playing' || state.phase === 'loading')) {
        state.phase = 'playing';
        state.systemPaused = false;
        speakSystem(item, state.qi);
      }
      savePrefs();
      updateUI();
      return;
    }
    var known = state.voices.some(function (voice) { return voice.id === id; });
    if (!known && state.voices.length) return;
    if (!id) return;
    state.voiceId = id;
    state.mode = 'online';
    state.degraded = false;
    state.degradeReason = '';
    state.onlineAvailable = true;
    clearPrefetch();
    stopAudio();
    cancelSpeech();
    if (ui.voice && ui.voice.value !== id) ui.voice.value = id;
    var current = state.queue[state.qi];
    if (current && (state.phase === 'playing' || state.phase === 'loading')) {
      state.phase = 'loading';
      playOnline(current, state.qi);
    }
    savePrefs();
    updateUI();
  }

  /* ──────────────────────────────────────────────────────────────
     自定义语音接口（URL / 音色 / 参数；密钥只保存在本机）
     ────────────────────────────────────────────────────────────── */

  function normalizeCustomConfig(raw) {
    if (!raw || typeof raw !== 'object') return null;
    // 兼容设置页旧结构（endpoint / apiKey / apiKeyHeader / format）。
    var url = String(raw.url == null ? raw.endpoint == null ? '' : raw.endpoint : raw.url).trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2048 || /[\r\n]/.test(url)) {
      throw new Error('自定义接口 URL 需要以 http:// 或 https:// 开头');
    }
    var voice = String(raw.voice == null ? '' : raw.voice).trim().slice(0, 80);
    var textField = raw.textField === 'input'
      ? 'input'
      : raw.textField === 'text'
        ? 'text'
        : raw.format === 'json'
          ? 'input'
          : 'text';
    var params = {};
    if (raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)) {
      Object.keys(raw.params).slice(0, 16).forEach(function (key) {
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) throw new Error('自定义参数名不合法：' + key);
        var value = raw.params[key];
        if (typeof value === 'number' && Number.isFinite(value)) params[key] = value;
        else if (typeof value === 'boolean') params[key] = value;
        else if (typeof value === 'string' && value.length <= 256) params[key] = value;
        else throw new Error('自定义参数 ' + key + ' 的值无效');
      });
    }
    var authorization = String(
      raw.authorization == null ? (raw.apiKey == null ? '' : raw.apiKey) : raw.authorization
    ).trim().slice(0, 4096);
    if (/[\r\n]/.test(authorization)) throw new Error('Authorization 不能包含换行');
    if (authorization && !/^[A-Za-z]+\s/.test(authorization)) authorization = 'Bearer ' + authorization;
    return {
      url: url,
      voice: voice || 'default',
      params: params,
      textField: textField,
      authorization: authorization,
    };
  }

  /* ──────────────────────────────────────────────────────────────
     单一权威 store：wk.ttsCustomV1
     - 设置页保存 {url|endpoint, voice, params, textField, authorization, enabled}
     - 听书面板保存同样的结构；旧 wk.tts.prefs.v1.custom 自动迁移
     ────────────────────────────────────────────────────────────── */

  function readCustomStore() {
    try {
      var raw = JSON.parse(localStorage.getItem(CUSTOM_KEY) || 'null');
      return raw && typeof raw === 'object' ? raw : null;
    } catch (e) {
      return null;
    }
  }

  function writeCustomStore(record) {
    try {
      localStorage.setItem(CUSTOM_KEY, JSON.stringify(record));
      return true;
    } catch (e) {
      return false;
    }
  }

  function canonicalCustomRecord(raw) {
    var normalized = normalizeCustomConfig(raw);
    var enabled = raw && raw.enabled !== false;
    return {
      version: 1,
      enabled: enabled,
      url: normalized.url,
      voice: normalized.voice,
      params: normalized.params,
      textField: normalized.textField,
      authorization: normalized.authorization,
      name: raw && typeof raw.name === 'string' ? raw.name.slice(0, 60) : '',
      // 旧字段保留（不再有 UI 写入，但不清空用户已存配置）
      format: raw && typeof raw.format === 'string' ? raw.format : 'json',
      method: raw && String(raw.method || '').toUpperCase() === 'GET' ? 'GET' : 'POST',
      template: raw && typeof raw.template === 'string' ? raw.template : '',
      apiKey: raw && typeof raw.apiKey === 'string' ? raw.apiKey : normalized.authorization,
      apiKeyHeader: raw && typeof raw.apiKeyHeader === 'string' ? raw.apiKeyHeader : 'Authorization',
      updatedAt: Number(raw && raw.updatedAt) || Date.now(),
    };
  }

  /** 读取权威 store；缺失时从旧 wk.tts.prefs.v1.custom 迁移（只迁一次）。 */
  function loadCustomFromStore() {
    var raw = readCustomStore();
    var migrated = false;
    if (!raw) {
      try {
        var legacy = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
        if (legacy && legacy.custom && typeof legacy.custom === 'object') {
          raw = legacy.custom;
          migrated = true;
        }
      } catch (e) {}
    }
    if (!raw) return null;
    var record = null;
    try {
      record = canonicalCustomRecord(raw);
    } catch (e) {
      return null;
    }
    // 旧结构（endpoint/apiKey）或首次迁移时回写权威 store。
    if (migrated || !raw.version || raw.url !== record.url || (raw.enabled === undefined && record.enabled)) {
      writeCustomStore(record);
    }
    return record;
  }

  /** 应用一份权威配置到运行时（不写盘）。返回是否启用自定义模式。 */
  function applyCustomRecord(record) {
    if (!record) {
      state.custom = null;
      state.customEnabled = false;
      if (state.mode === 'custom') state.mode = 'online';
      return false;
    }
    var normalized = null;
    try {
      normalized = normalizeCustomConfig(record);
    } catch (e) {
      normalized = null;
    }
    state.custom = normalized;
    state.customEnabled = !!normalized && record.enabled !== false;
    if (state.customEnabled) {
      state.mode = 'custom';
    } else if (state.mode === 'custom') {
      state.mode = 'online';
    }
    return state.customEnabled;
  }

  /** 设置页/其他标签页改了 wk.ttsCustomV1 后，听书立即跟随。 */
  function reloadCustomFromStore(notice) {
    var record = loadCustomFromStore();
    var enabled = applyCustomRecord(record);
    clearPrefetch();
    stopAudio();
    cancelSpeech();
    fillVoiceSelect();
    if (notice) {
      state.notice = enabled ? '已启用自定义语音接口' : '已停用自定义语音接口';
      setTimeout(function () {
        if (state.notice === '已启用自定义语音接口' || state.notice === '已停用自定义语音接口') {
          state.notice = '';
          updateUI();
        }
      }, 2600);
    }
    updateUI();
    return enabled;
  }

  /**
   * 保存自定义语音并写入唯一权威 store（wk.ttsCustomV1）。
   * 传 null 表示停用（保留已存字段，enabled=false）。
   */
  function setCustomVoice(config) {
    try {
      if (config == null) {
        var previous = readCustomStore() || {};
        var disabled = canonicalCustomRecord(Object.assign({}, previous, { enabled: false }));
        writeCustomStore(disabled);
        state.customEnabled = false;
        if (state.mode === 'custom') state.mode = 'online';
        clearPrefetch();
        stopAudio();
        cancelSpeech();
        fillVoiceSelect();
        savePrefs();
        updateUI();
        window.dispatchEvent(new CustomEvent('wk:voice-config-change', { detail: disabled }));
        return null;
      }
      var normalized = normalizeCustomConfig(config);
      var raw = readCustomStore() || {};
      var record = canonicalCustomRecord(Object.assign({}, raw, config, { url: normalized.url, enabled: true }));
      writeCustomStore(record);
      applyCustomRecord(record);
      state.degraded = false;
      clearPrefetch();
      stopAudio();
      cancelSpeech();
      fillVoiceSelect();
      savePrefs();
      updateUI();
      window.dispatchEvent(new CustomEvent('wk:voice-config-change', { detail: record }));
      return normalized;
    } catch (error) {
      state.error = error && error.message ? error.message : '自定义语音配置无效';
      updateUI();
      return null;
    }
  }

  function openCustomVoicePanel() {
    if (!ui.customMask) {
      var wrap = document.createElement('div');
      wrap.className = 'wktts-custom-mask';
      wrap.id = 'wkttsCustomMask';
      wrap.hidden = true;
      wrap.innerHTML = [
        '<section class="wktts-custom" role="dialog" aria-modal="true" aria-label="自定义语音接口">',
        '<header class="wktts-custom__head"><div><span class="wktts-code">AUDIO / CUSTOM</span><h3>自定义语音接口</h3></div><button type="button" class="wktts-iconbtn" data-custom="close" aria-label="关闭">×</button></header>',
        '<label class="wktts-custom__label">接口 URL</label><input type="url" data-custom="url" placeholder="https://api.example.com/v1/audio/speech" autocomplete="off" spellcheck="false">',
        '<label class="wktts-custom__label">音色</label><input type="text" data-custom="voice" placeholder="alloy / zh-CN-XiaoxiaoNeural" maxlength="80" autocomplete="off" spellcheck="false">',
        '<label class="wktts-custom__label">参数 JSON</label><textarea data-custom="params" rows="3" placeholder=\'{"model":"tts-1","response_format":"mp3"}\' spellcheck="false"></textarea>',
        '<div class="wktts-custom__row"><label class="wktts-custom__label" for="wkttsCustomField">文本字段</label><select data-custom="textField" id="wkttsCustomField"><option value="text">text（通用）</option><option value="input">input（OpenAI 兼容）</option></select></div>',
        '<label class="wktts-custom__label">Authorization（只存本机）</label><input type="password" data-custom="authorization" placeholder="Bearer sk-…" autocomplete="off">',
        '<p class="wktts-custom__hint">由本站服务端代理请求并校验 URL；密钥不写入服务端存储。</p>',
        '<p class="wktts-custom__error" data-custom="error" role="alert"></p>',
        '<footer class="wktts-custom__foot"><button type="button" class="wktts-ghost" data-custom="cancel">取消</button><button type="button" class="wktts-primary" data-custom="save">保存并启用</button></footer>',
        '</section>',
      ].join('');
      document.body.appendChild(wrap);
      ui.customMask = wrap;
      wrap.addEventListener('click', function (event) {
        if (event.target === wrap) toggleCustomPanel(false);
        var action = event.target && event.target.closest ? event.target.closest('[data-custom]') : null;
        if (!action) return;
        var act = action.getAttribute('data-custom');
        if (act === 'close' || act === 'cancel') toggleCustomPanel(false);
        if (act === 'save') saveCustomFromPanel();
      });
      document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && ui.customMask && !ui.customMask.hidden) toggleCustomPanel(false);
      });
    }
    var custom = state.custom || {};
    var params = custom.params ? JSON.stringify(custom.params, null, 0) : '';
    setCustomField('url', custom.url || '');
    setCustomField('voice', custom.voice || '');
    setCustomField('params', params);
    setCustomField('authorization', custom.authorization || '');
    var field = ui.customMask.querySelector('[data-custom="textField"]');
    if (field) field.value = custom.textField === 'input' ? 'input' : 'text';
    var error = ui.customMask.querySelector('[data-custom="error"]');
    if (error) error.textContent = '';
    toggleCustomPanel(true);
  }

  function toggleCustomPanel(open) {
    if (!ui.customMask) return;
    ui.customMask.hidden = !open;
    if (open) {
      var first = ui.customMask.querySelector('input[type="url"]');
      if (first) setTimeout(function () { try { first.focus({ preventScroll: true }); } catch (e) {} }, 30);
    }
  }

  function setCustomField(name, value) {
    if (!ui.customMask) return;
    var field = ui.customMask.querySelector('[data-custom="' + name + '"]');
    if (field) field.value = value;
  }

  function saveCustomFromPanel() {
    if (!ui.customMask) return;
    var error = ui.customMask.querySelector('[data-custom="error"]');
    try {
      var paramsText = String(ui.customMask.querySelector('[data-custom="params"]').value || '').trim();
      var params = paramsText ? JSON.parse(paramsText) : {};
      var config = {
        url: ui.customMask.querySelector('[data-custom="url"]').value,
        voice: ui.customMask.querySelector('[data-custom="voice"]').value,
        params: params,
        textField: ui.customMask.querySelector('[data-custom="textField"]').value,
        authorization: ui.customMask.querySelector('[data-custom="authorization"]').value,
      };
      var normalized = setCustomVoice(config);
      if (!normalized) {
        if (error) error.textContent = state.error || '配置无效';
        return;
      }
      toggleCustomPanel(false);
      state.notice = '自定义语音已启用（已写入 wk.ttsCustomV1）';
      updateUI();
    } catch (e) {
      if (error) error.textContent = e && e.message ? e.message : '参数 JSON 格式有误';
    }
  }

  function currentChapterLabel() {
    var eng = engine();
    if (!eng || !eng.chapters || !eng.chapters[state.chapterIndex]) return state.chapterIndex >= 0 ? '第 ' + (state.chapterIndex + 1) + ' 章' : '';
    var label = String(eng.chapters[state.chapterIndex].label || '').trim();
    if (!label) return '第 ' + (state.chapterIndex + 1) + ' 章';
    return label.length > 16 ? label.slice(0, 16) + '…' : label;
  }

  /* ──────────────────────────────────────────────────────────────
     音色 / 健康检查
     ────────────────────────────────────────────────────────────── */

  function fillVoiceSelect() {
    if (!ui.voice) return;
    var options = [];
    if (state.voices.length) {
      for (var i = 0; i < state.voices.length; i += 1) {
        var voice = state.voices[i];
        options.push('<option value="' + escText(voice.id) + '">' + escText(voice.name || voice.id) + '</option>');
      }
    } else {
      options.push('<option value="' + escText(DEFAULT_VOICE) + '">晓晓 · 中文女声</option>');
    }
    options.push('<option value="' + CUSTOM_VOICE + '">' + (state.custom ? '自定义接口 · 已配置' : '自定义语音接口…') + '</option>');
    options.push('<option value="' + SYSTEM_VOICE + '">系统语音（本机）</option>');
    ui.voice.innerHTML = options.join('');
    var value = state.mode === 'custom' ? CUSTOM_VOICE : state.mode === 'system' ? SYSTEM_VOICE : state.voiceId;
    ui.voice.value = value;
  }

  function loadVoices() {
    if (state.voicesLoading) return Promise.resolve();
    state.voicesLoading = true;
    return fetchWithTimeout('/api/tts/voices', { cache: 'no-store' }, VOICES_TIMEOUT)
      .then(function (res) {
        if (!res.ok) throw new Error('音色列表 ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var list = data && Array.isArray(data.voices) ? data.voices.filter(function (voice) {
          return voice && typeof voice.id === 'string' && voice.id;
        }) : [];
        if (list.length) {
          state.voices = list;
          var known = list.some(function (voice) { return voice.id === state.voiceId; });
          if (!known) state.voiceId = list[0].id;
          state.voicesError = '';
        } else {
          state.voicesError = '音色列表为空';
        }
      })
      .catch(function (error) {
        state.voicesError = error && error.message ? error.message : '音色列表不可用';
      })
      .then(function () {
        state.voicesLoading = false;
        fillVoiceSelect();
        updateUI();
      });
  }

  function checkHealth(force) {
    if (!force && state.health && Date.now() - (state.healthCheckedAt || 0) < 15000) {
      return Promise.resolve(state.onlineAvailable);
    }
    state.healthCheckedAt = Date.now();
    return fetchWithTimeout('/api/tts/health', { cache: 'no-store' }, HEALTH_TIMEOUT)
      .then(function (res) { return res.json(); })
      .then(function (data) {
        state.health = data;
        var ok = !!(data && data.ok !== false && data.upstream !== false);
        state.onlineAvailable = ok;
        if (!ok) {
          if (state.mode !== 'custom') {
            state.mode = 'system';
            state.degraded = true;
            state.degradeReason = data && data.reason ? String(data.reason) : '上游不可用';
          } else {
            state.degraded = false;
            state.notice = '在线音源不可用，仍使用自定义接口';
          }
          clearPrefetch();
        }
        updateUI();
        return ok;
      })
      .catch(function () {
        state.onlineAvailable = false;
        if (state.mode !== 'custom') {
          state.mode = 'system';
          state.degraded = true;
          state.degradeReason = '网络不可用';
        } else {
          state.degraded = false;
          state.notice = '在线音源不可用，仍使用自定义接口';
        }
        clearPrefetch();
        updateUI();
        return false;
      });
  }

  function retryOnline() {
    state.notice = '正在检测在线音源…';
    updateUI();
    return checkHealth(true).then(function (ok) {
      if (ok) {
        state.mode = 'online';
        state.degraded = false;
        state.degradeReason = '';
        state.error = '';
        state.notice = '已切回在线音色';
        var item = state.queue[state.qi];
        if (item && (state.phase === 'playing' || state.phase === 'loading')) {
          state.phase = 'loading';
          playOnline(item, state.qi);
        }
      } else {
        state.notice = '在线音源仍不可用';
      }
      updateUI();
      setTimeout(function () {
        if (state.notice === '正在检测在线音源…' || state.notice === '已切回在线音色' || state.notice === '在线音源仍不可用') {
          state.notice = '';
          updateUI();
        }
      }, 3200);
      return ok;
    });
  }

  /* ──────────────────────────────────────────────────────────────
     偏好
     ────────────────────────────────────────────────────────────── */

  function savePrefs() {
    try {
      // 自定义接口正文只写 wk.ttsCustomV1（single source of truth）；这里只存听书通用偏好。
      localStorage.setItem(PREF_KEY, JSON.stringify({
        voiceId: state.voiceId,
        voiceOverrides: state.voiceOverrides,
        speed: state.speed,
        gapMs: state.gapMs,
        follow: state.follow,
        enhance: state.enhance,
        mode: state.mode === 'system' ? 'system' : state.mode === 'custom' ? 'custom' : 'online',
      }));
    } catch (e) {}
  }

  function loadPrefs() {
    var legacyMode = 'online';
    try {
      var raw = localStorage.getItem(PREF_KEY);
      if (raw) {
        var prefs = JSON.parse(raw);
        if (prefs && typeof prefs.voiceId === 'string' && prefs.voiceId) state.voiceId = prefs.voiceId;
        if (prefs && prefs.voiceOverrides && typeof prefs.voiceOverrides === 'object') {
          state.voiceOverrides = {};
          Object.keys(prefs.voiceOverrides).slice(0, 12).forEach(function (key) {
            var id = prefs.voiceOverrides[key];
            if (typeof id === 'string' && id.length <= 120) state.voiceOverrides[key] = id;
          });
        }
        if (prefs && Number.isFinite(Number(prefs.speed))) state.speed = normalizeSpeed(prefs.speed);
        if (prefs && Number.isFinite(Number(prefs.gapMs))) state.gapMs = normalizeGap(prefs.gapMs);
        if (prefs && typeof prefs.follow === 'boolean') state.follow = prefs.follow;
        if (prefs && typeof prefs.enhance === 'boolean') state.enhance = prefs.enhance;
        if (prefs && prefs.mode === 'system') legacyMode = 'system';
      }
    } catch (e) {}
    // P1-01：以 wk.ttsCustomV1 为唯一权威源；缺失时从旧 prefs.custom 迁移。
    var record = loadCustomFromStore();
    var customOn = applyCustomRecord(record);
    if (!customOn && legacyMode === 'system') state.mode = 'system';
    if (ui.rate) ui.rate.value = String(state.speed);
    if (ui.rateOut) ui.rateOut.textContent = state.speed.toFixed(2) + '×';
    if (ui.gap) {
      ui.gap.value = String(state.gapMs / 1000);
      if (ui.gapOut) ui.gapOut.textContent = (state.gapMs / 1000).toFixed(1) + 's';
    }
    if (ui.follow) ui.follow.checked = !!state.follow;
    if (ui.enhance) ui.enhance.checked = !!state.enhance;
  }

  /* ──────────────────────────────────────────────────────────────
     UI
     ────────────────────────────────────────────────────────────── */

  function statusText() {
    if (state.notice) return state.notice;
    if (state.error) return state.error;
    var label = modeLabel();
    if (state.phase === 'loading') return label + ' · 缓冲中…';
    if (state.phase === 'paused') return label + ' · 已暂停';
    if (state.phase === 'playing') return label + (state.language && state.language !== 'zh' ? ' · ' + state.language.toUpperCase() : '') + ' · 朗读中';
    return label;
  }

  function snapshot() {
    return {
      phase: state.phase,
      playing: state.phase === 'playing',
      paused: state.phase === 'paused',
      loading: state.phase === 'loading',
      mode: state.mode,
      // 向后兼容旧调用：source 只有 online/system；新代码读 mode。
      source: state.mode === 'system' ? 'system' : 'online',
      degraded: state.degraded,
      degradedReason: state.degradeReason,
      voiceId: state.voiceId,
      speed: state.speed,
      gapMs: normalizeGap(state.gapMs),
      follow: state.follow,
      followAway: state.followAway,
      enhance: state.enhance,
      language: state.language,
      sleepAfterChapter: state.sleepAfterChapter,
      customConfigured: !!state.custom,
      customEnabled: !!state.customEnabled,
      customUrl: state.custom ? String(state.custom.url || '') : '',
      voiceOverrides: Object.assign({}, state.voiceOverrides),
      chapterIndex: state.chapterIndex,
      paragraphIndex: state.paragraphIndex,
      queueIndex: state.qi,
      queueLength: state.queue.length,
      sleepAt: state.sleepAt || 0,
      sleepRemaining: state.sleepAt ? Math.max(0, state.sleepAt - Date.now()) : 0,
      error: state.error,
      notice: state.notice,
      panelOpen: state.panelOpen,
    };
  }

  function updateUI() {
    if (!ui.panel) return;
    var status = statusText();
    ui.status.textContent = status;
    ui.status.className = 'wktts-status' +
      (state.degraded ? ' is-degraded' : '') +
      (state.error ? ' is-error' : '') +
      (state.phase === 'playing' || state.phase === 'loading' ? ' is-live' : '');
    if (state.phase === 'playing' || state.phase === 'loading') ui.play.textContent = '暂停';
    else if (state.phase === 'paused') ui.play.textContent = '继续';
    else ui.play.textContent = '开始听书';
    ui.stop.disabled = state.phase === 'idle' || state.phase === 'error';
    ui.retry.hidden = !state.degraded;
    if (ui.fab) {
      ui.fab.classList.toggle('is-playing', state.phase === 'playing' || state.phase === 'loading');
      ui.fab.classList.toggle('is-degraded', state.degraded);
      ui.fab.classList.toggle('is-paused', state.phase === 'paused');
    }
    var total = state.queue.length;
    if (total && state.chapterIndex >= 0) {
      ui.where.textContent = currentChapterLabel() + ' · 第 ' + (state.qi + 1) + ' / ' + total + ' 段';
    } else {
      ui.where.textContent = '未播放';
    }
    var item = state.queue[state.qi];
    ui.snippet.textContent = item && state.phase !== 'idle' ? item.text.slice(0, 96) : '';
    if (ui.voice) {
      var desired = state.mode === 'custom' ? CUSTOM_VOICE : state.mode === 'system' ? SYSTEM_VOICE : state.voiceId;
      if (ui.voice.value !== desired) ui.voice.value = desired;
    }
    if (ui.gap) {
      var gapValue = state.gapMs / 1000;
      if (Number(ui.gap.value) !== gapValue) ui.gap.value = String(gapValue);
      if (ui.gapOut) ui.gapOut.textContent = gapValue.toFixed(1) + 's';
    }
    if (ui.follow) ui.follow.checked = !!state.follow;
    if (ui.enhance) ui.enhance.checked = !!state.enhance;
    if (ui.customCfg) ui.customCfg.textContent = state.custom ? '编辑自定义接口' : '配置自定义接口';
    updateSleepStat();
    var playing = state.phase === 'playing' || state.phase === 'loading';
    if (ui.fab) {
      ui.fab.setAttribute('aria-label', state.panelOpen ? '收起听书面板' : (playing ? '展开听书面板（播放中）' : '展开听书面板'));
      ui.fab.setAttribute('aria-expanded', String(state.panelOpen));
      ui.fab.title = status;
    }
  }

  function togglePanel(open) {
    if (!ui.panel) return;
    var next = typeof open === 'boolean' ? open : !state.panelOpen;
    state.panelOpen = next;
    ui.panel.classList.toggle('is-open', next);
    ui.panel.setAttribute('aria-hidden', String(!next));
    if (ui.fab) ui.fab.setAttribute('aria-expanded', String(next));
    if (next) {
      if (!state.voices.length && !state.voicesLoading) loadVoices();
      updateUI();
      try { ui.close.focus({ preventScroll: true }); } catch (e) {}
    } else if (ui.fab) {
      try { ui.fab.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  var CSS_TEXT = [
    // P1-01：移除与阅读器顶栏 #ttsBtn 重复的悬浮 #wkttsFab，只保留统一控制面板。
    '#wkttsPanel{position:fixed;right:12px;bottom:198px;z-index:91;width:min(352px,calc(100vw - 24px));max-height:calc(100dvh - 274px);overflow:auto;overscroll-behavior:contain;padding:16px 16px 12px;border-radius:20px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:#fdfcfa;color:var(--wk-on-surface,#181818);-webkit-backdrop-filter:blur(16px) saturate(1.2);backdrop-filter:blur(16px) saturate(1.2);box-shadow:0 20px 52px rgba(18,22,18,.22),inset 0 1px 0 rgba(255,255,255,.5);opacity:0;pointer-events:none;transform:translateY(10px) scale(.985);transform-origin:100% 100%;visibility:hidden;transition:opacity .2s ease,transform .22s cubic-bezier(.2,1.08,.34,1),visibility .2s}',
    '#wkttsPanel.is-open{opacity:1;pointer-events:auto;transform:none;visibility:visible}',
    '#wkttsPanel *{box-sizing:border-box}',
    '.wktts-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:12px}',
    '.wktts-headtext h3{margin:1px 0 0;font-size:20px;line-height:1.2;font-weight:700;letter-spacing:-.2px}',
    '.wktts-code{display:block;font-family:var(--wk-mono,Consolas,monospace);font-size:9px;letter-spacing:1.05px;color:var(--wk-on-surface-variant,#646b62);text-transform:uppercase}',
    '.wktts-headright{display:flex;align-items:center;gap:6px;padding-top:2px}',
    '.wktts-status{font-size:11px;line-height:1.3;color:var(--wk-on-surface-variant,#646b62);white-space:nowrap;max-width:150px;overflow:hidden;text-overflow:ellipsis;text-align:right}',
    '.wktts-status.is-live{color:#3f7d58}',
    '.wktts-status.is-degraded{color:#a06a1e}',
    '.wktts-status.is-error{color:#a34b3f}',
    '.wktts-iconbtn{width:28px;height:28px;padding:0;border-radius:50%;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;font-size:17px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}',
    '.wktts-row{display:flex;align-items:center;gap:10px;margin:9px 0}',
    '.wktts-label{flex:0 0 auto;font-size:12px;color:var(--wk-on-surface-variant,#646b62);letter-spacing:.02em}',
    '.wktts-select{flex:1 1 auto;min-width:0;height:32px;padding:0 26px 0 9px;border-radius:9px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:color-mix(in srgb,var(--wk-container-low,#f5f5f5) 72%,transparent);color:inherit;font-size:12px;appearance:none;-webkit-appearance:none;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 13px) 13px,calc(100% - 9px) 13px;background-size:4px 4px,4px 4px;background-repeat:no-repeat}',
    '.wktts-link{padding:4px 2px;border:0;background:none;color:#2f6f9a;font-size:11px;cursor:pointer;text-decoration:underline;text-underline-offset:2px}',
    '#wkttsRate{flex:1 1 auto;min-width:0;accent-color:var(--wk-primary,#181818);height:20px}',
    '.wktts-rate{flex:0 0 40px;text-align:right;font-family:var(--wk-mono,Consolas,monospace);font-size:12px;font-variant-numeric:tabular-nums}',
    '.wktts-transport{display:flex;gap:8px;margin:12px 0 10px}',
    '.wktts-primary,.wktts-ghost,.wktts-chips button{font:inherit;border-radius:11px;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .15s ease,opacity .15s ease,transform .12s ease}',
    '.wktts-primary{flex:1 1 auto;height:40px;border:1px solid var(--wk-primary,#181818);background:var(--wk-primary,#181818);color:var(--wk-on-primary,#fff);font-size:14px;font-weight:600;letter-spacing:.04em}',
    '.wktts-primary:active{transform:scale(.985)}',
    '.wktts-ghost{flex:0 0 84px;height:40px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;font-size:13px}',
    '.wktts-ghost:disabled{opacity:.38;cursor:default}',
    '.wktts-sleeprow{display:flex;align-items:center;gap:10px;margin:8px 0 4px;flex-wrap:wrap}',
    '.wktts-chips{display:flex;flex-wrap:wrap;gap:6px}',
    '.wktts-chips button{height:28px;padding:0 10px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:transparent;color:inherit;font-size:11px}',
    '.wktts-chips button.is-on{border-color:var(--wk-primary,#181818);background:color-mix(in srgb,var(--wk-primary,#181818) 12%,transparent)}',
    '.wktts-meta{margin-top:10px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--wk-outline-variant,#d8dbd5) 65%,transparent)}',
    '.wktts-where{margin:0;font-size:11px;color:var(--wk-on-surface-variant,#646b62);letter-spacing:.03em}',
    '.wktts-snippet{margin:5px 0 0;font-size:12.5px;line-height:1.55;min-height:2.6em;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:color-mix(in srgb,var(--wk-on-surface,#181818) 82%,transparent)}',
    '.wktts-sleepstat{margin:6px 0 0;font-size:11px;color:var(--wk-on-surface-variant,#646b62)}',
    '.wktts-hint{margin:9px 0 0;font-size:10.5px;line-height:1.5;color:var(--wk-on-surface-variant,#646b62);opacity:.9}',
    '[data-theme="dark"] #wkttsPanel,body.theme-night #wkttsPanel{background:#242424;color:#f2f2f2;border-color:#3c3c3c;box-shadow:0 18px 46px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06)}',
    '[data-theme="dark"] .wktts-select,body.theme-night .wktts-select{background-color:#2d2d2d;border-color:#3c3c3c}',
    '[data-theme="dark"] .wktts-primary,body.theme-night .wktts-primary{background:#f2f2f2;border-color:#f2f2f2;color:#181818}',
    '[data-theme="dark"] .wktts-chips button.is-on,body.theme-night .wktts-chips button.is-on{background:rgba(242,242,242,.14);border-color:#f2f2f2}',
    '.r-flow [data-pidx].wktts-current{background:color-mix(in srgb,var(--wk-on-surface,#181818) 12%,transparent);border-radius:4px;transition:background-color .22s ease}',
    '.r-flow [data-pidx].wktts-current::before{content:"";position:absolute;top:2px;bottom:2px;left:1.2px;width:2.4px;border-radius:2px;background:color-mix(in srgb,var(--wk-on-surface,#181818) 65%,transparent);pointer-events:none}',
    '.r-flow [data-pidx].wktts-current.wktts-vertical::before{left:auto;right:1.2px}',
    '[data-theme="dark"] .r-flow [data-pidx].wktts-current,body.theme-night .r-flow [data-pidx].wktts-current{background:color-mix(in srgb,var(--wk-on-surface,#f2f2f2) 22%,transparent)}',
    '[data-theme="dark"] .r-flow [data-pidx].wktts-current::before,body.theme-night .r-flow [data-pidx].wktts-current::before{background:color-mix(in srgb,var(--wk-on-surface,#f2f2f2) 80%,transparent)}',
    '#wkttsFollowDock{position:fixed;left:50%;bottom:max(92px,calc(74px + env(safe-area-inset-bottom)));transform:translateX(-50%);z-index:92;min-height:40px;padding:0 16px;border-radius:20px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 94%,transparent);color:var(--wk-on-surface,#181818);font:600 12.5px/1 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 10px 28px rgba(18,22,18,.2);cursor:pointer;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}',
    '[data-theme="dark"] #wkttsFollowDock,body.theme-night #wkttsFollowDock{background:#242424;color:#f2f2f2;border-color:#3c3c3c}',
    '.wktts-check{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--wk-on-surface-variant,#646b62);margin:2px 8px 2px 0;cursor:pointer;user-select:none}',
    '.wktts-check input{width:15px;height:15px;accent-color:var(--wk-primary,#181818);margin:0}',
    '#wkttsGap{flex:1 1 auto;min-width:0;accent-color:var(--wk-primary,#181818);height:20px}',
    '.wktts-gapout{flex:0 0 38px;text-align:right;font-family:var(--wk-mono,Consolas,monospace);font-size:11.5px;font-variant-numeric:tabular-nums}',
    '.wktts-custom-mask{position:fixed;inset:0;z-index:95;display:flex;align-items:flex-end;justify-content:center;padding:16px;background:rgba(12,18,20,.3)}',
    '.wktts-custom-mask[hidden]{display:none}',
    '.wktts-custom{width:min(440px,100%);max-height:min(86vh,680px);overflow:auto;padding:16px;border-radius:20px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:var(--wk-surface,#fdfcfa);color:var(--wk-on-surface,#181818);box-shadow:0 24px 64px rgba(14,18,20,.34);font:400 13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}',
    '.wktts-custom__head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:6px}',
    '.wktts-custom__head h3{margin:2px 0 0;font-size:18px;line-height:1.25}',
    '.wktts-custom__label{display:block;margin:10px 0 5px;font-size:11px;color:var(--wk-on-surface-variant,#646b62);letter-spacing:.04em}',
    '.wktts-custom input,.wktts-custom textarea,.wktts-custom select{width:100%;box-sizing:border-box;padding:9px 10px;border-radius:10px;border:1px solid var(--wk-outline-variant,#d8dbd5);background:color-mix(in srgb,var(--wk-on-surface,#181818) 4%,transparent);color:inherit;font:inherit;resize:vertical}',
    '.wktts-custom textarea{font-family:ui-monospace,Consolas,monospace;font-size:12px}',
    '.wktts-custom__row{display:flex;align-items:center;gap:10px}',
    '.wktts-custom__row select{flex:1}',
    '.wktts-custom__hint{margin:8px 0 0;font-size:10.5px;line-height:1.5;color:var(--wk-on-surface-variant,#646b62)}',
    '.wktts-custom__error{margin:6px 0 0;min-height:16px;font-size:11.5px;color:#a34b3f}',
    '.wktts-custom__foot{display:flex;gap:8px;margin-top:10px}',
    '.wktts-custom__foot .wktts-ghost{flex:0 0 90px}',
    '[data-theme="dark"] .wktts-custom,body.theme-night .wktts-custom{background:#242424;color:#f2f2f2;border-color:#3c3c3c}',
    '[data-theme="dark"] .wktts-custom input,[data-theme="dark"] .wktts-custom textarea,[data-theme="dark"] .wktts-custom select,body.theme-night .wktts-custom input,body.theme-night .wktts-custom textarea,body.theme-night .wktts-custom select{background:#2d2d2d;border-color:#3c3c3c}',
    '@media (prefers-reduced-motion:reduce){#wkttsPanel,.r-flow [data-pidx].wktts-current{transition:none!important}}',
    '@media (max-width:360px){#wkttsPanel{right:8px;bottom:190px;width:calc(100vw - 16px);padding:14px 12px 10px}}',
  ].join('\n');

  function installStyles() {
    if (document.getElementById('wktts-style')) return;
    var style = document.createElement('style');
    style.id = 'wktts-style';
    style.textContent = CSS_TEXT;
    (document.head || document.documentElement).appendChild(style);
  }

  function installUI() {
    if (document.getElementById('wkttsPanel')) {
      ui.panel = document.getElementById('wkttsPanel');
      return;
    }
    var holder = document.createElement('div');
    holder.id = 'wktts-root';
    holder.innerHTML = [
      '<section class="wktts-panel" id="wkttsPanel" aria-hidden="true" aria-label="听书控制面板">',
      '<header class="wktts-head"><div class="wktts-headtext"><span class="wktts-code">AUDIO / TTS</span><h3>听书</h3></div>',
      '<div class="wktts-headright"><span class="wktts-status" id="wkttsStatus" role="status" aria-live="polite">在线音色</span>',
      '<button type="button" class="wktts-iconbtn" id="wkttsClose" aria-label="收起听书面板">×</button></div></header>',
      '<div class="wktts-row"><label class="wktts-label" for="wkttsVoice">音色</label><select id="wkttsVoice" class="wktts-select"></select>',
      '<button type="button" class="wktts-link" id="wkttsRetryOnline" hidden>重试在线</button></div>',
      '<div class="wktts-row"><button type="button" class="wktts-link" id="wkttsCustomCfg">配置自定义接口</button></div>',
      '<div class="wktts-row"><label class="wktts-label" for="wkttsRate">倍速</label><input type="range" id="wkttsRate" min="0.5" max="3" step="0.05" value="1"><output class="wktts-rate" id="wkttsRateOut" for="wkttsRate">1.00×</output></div>',
      '<div class="wktts-row"><label class="wktts-label" for="wkttsGap">段落停顿</label><input type="range" id="wkttsGap" min="0" max="3" step="0.1" value="0"><output class="wktts-gapout" id="wkttsGapOut" for="wkttsGap">0.0s</output></div>',
      '<div class="wktts-row"><label class="wktts-check"><input type="checkbox" id="wkttsFollow" checked>跟随朗读</label><label class="wktts-check"><input type="checkbox" id="wkttsEnhance">响度均衡</label></div>',
      '<div class="wktts-transport"><button type="button" class="wktts-primary" id="wkttsPlay">开始听书</button><button type="button" class="wktts-ghost" id="wkttsStop" disabled>停止</button></div>',
      '<div class="wktts-sleeprow"><span class="wktts-label">睡眠定时</span><div class="wktts-chips" id="wkttsSleepChips">',
      '<button type="button" data-min="15">15 分</button><button type="button" data-min="30">30 分</button><button type="button" data-min="60">60 分</button><button type="button" data-min="-1">本章结束</button><button type="button" data-min="0">关闭</button>',
      '</div></div>',
      '<div class="wktts-meta"><p class="wktts-where" id="wkttsWhere">未播放</p><p class="wktts-snippet" id="wkttsSnippet"></p><p class="wktts-sleepstat" id="wkttsSleepStat">未设置睡眠定时</p></div>',
      '<p class="wktts-hint">双击正文任意段落从此处听起；收起面板不会停止播放。</p>',
      '</section>',
    ].join('');
    while (holder.firstChild) document.body.appendChild(holder.firstChild);

    ui.fab = null;
    ui.panel = document.getElementById('wkttsPanel');
    ui.status = document.getElementById('wkttsStatus');
    ui.close = document.getElementById('wkttsClose');
    ui.voice = document.getElementById('wkttsVoice');
    ui.retry = document.getElementById('wkttsRetryOnline');
    ui.rate = document.getElementById('wkttsRate');
    ui.rateOut = document.getElementById('wkttsRateOut');
    ui.play = document.getElementById('wkttsPlay');
    ui.stop = document.getElementById('wkttsStop');
    ui.sleepChips = document.getElementById('wkttsSleepChips');
    ui.where = document.getElementById('wkttsWhere');
    ui.snippet = document.getElementById('wkttsSnippet');
    ui.sleepStat = document.getElementById('wkttsSleepStat');
    ui.gap = document.getElementById('wkttsGap');
    ui.gapOut = document.getElementById('wkttsGapOut');
    ui.follow = document.getElementById('wkttsFollow');
    ui.enhance = document.getElementById('wkttsEnhance');
    ui.customCfg = document.getElementById('wkttsCustomCfg');

    ui.close.addEventListener('click', function () { togglePanel(false); });
    ui.play.addEventListener('click', function () {
      if (state.phase === 'playing' || state.phase === 'loading') pause();
      else if (state.phase === 'paused') resume();
      else start();
    });
    ui.stop.addEventListener('click', function () { stop(); });
    ui.retry.addEventListener('click', function () { retryOnline(); });
    ui.rate.addEventListener('input', function () { setSpeed(ui.rate.value); });
    ui.rate.addEventListener('change', function () { applySpeedChange(ui.rate.value); });
    ui.voice.addEventListener('change', function () { setVoice(ui.voice.value); });
    ui.gap.addEventListener('input', function () { setGap(Number(ui.gap.value) * 1000); });
    ui.follow.addEventListener('change', function () { setFollow(ui.follow.checked); });
    ui.enhance.addEventListener('change', function () { setEnhance(ui.enhance.checked); });
    ui.customCfg.addEventListener('click', function () { openCustomVoicePanel(); });
    ui.sleepChips.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('button[data-min]') : null;
      if (!button) return;
      setSleepMinutes(Number(button.getAttribute('data-min')));
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.panelOpen) {
        togglePanel(false);
      }
    });
    fillVoiceSelect();
  }

  /* ──────────────────────────────────────────────────────────────
     双击 / 与 reader.js 既有 TTS 的衔接
     ────────────────────────────────────────────────────────────── */

  function installSpeechPatch() {
    var synth = window.speechSynthesis;
    if (!synth || synth.__wkTtsPatched) return;
    try {
      var nativeSpeak = synth.speak.bind(synth);
      var nativeCancel = synth.cancel.bind(synth);

      synth.speak = function (utterance) {
        if (state.internalSpeak || !state.ready) return nativeSpeak(utterance);
        var paragraph = findParagraphByText(utterance && utterance.text);
        if (paragraph < 0) return nativeSpeak(utterance);
        state.lastLegacyAt = performance.now();
        removeLegacyHighlight();
        start({ paragraphIndex: paragraph }).catch(function () {});
      };

      // reader.js 的旧听书开关通过 speechSynthesis.cancel() 停止；同步收起我们的播放。
      synth.cancel = function () {
        if (state.internalCancel || state.internalSpeak || !state.ready) return nativeCancel();
        if (state.phase !== 'idle' || state.queue.length) {
          stopInternal('manual');
        }
        return nativeCancel();
      };

      Object.defineProperty(synth, '__wkTtsPatched', { value: true });
    } catch (e) {}
  }

  function installGestures() {
    document.addEventListener('dblclick', function (event) {
      if (!state.ready) return;
      var target = event.target;
      if (target && target.closest && target.closest('#wkttsPanel, #wktts-root, #wkttsCustomMask')) return;
      var block = target && target.closest ? target.closest('[data-pidx]') : null;
      if (!block) return;
      if (performance.now() - state.lastLegacyAt < 700) return;
      var paragraph = Number(block.getAttribute('data-pidx'));
      if (!Number.isFinite(paragraph)) return;
      // 双击当前段暂停/继续，双击其它段立即切段播放（受 ReaderTapSurface 防闪烁保护）。
      if (paragraph === state.paragraphIndex && (state.phase === 'playing' || state.phase === 'loading')) {
        pause();
        return;
      }
      if (paragraph === state.paragraphIndex && state.phase === 'paused') {
        resume();
        return;
      }
      start({ paragraphIndex: paragraph }).catch(function () {});
    }, true);

    document.addEventListener('visibilitychange', function () {
      if (docVisibility() === 'hidden') {
        if (state.phase === 'playing' || state.phase === 'loading') {
          state.hiddenPaused = true;
          pause();
        }
      } else if (state.hiddenPaused) {
        state.hiddenPaused = false;
        // 回到前台不自动播放，状态保持在“已暂停”，由用户点继续。
        updateUI();
      }
    });
  }

  /* ──────────────────────────────────────────────────────────────
     启动
     ────────────────────────────────────────────────────────────── */

  /**
   * P1-07：把听书能力注册进 reader.js 的 wkReaderHooks，自动阅读启动时
   * `provider('tts').setFollow(false)` 才会真正生效（同时 reader 里还有直接保底调用）。
   */
  function ttsHookApi() {
    return {
      name: 'tts',
      version: '1.1.0',
      setFollow: setFollow,
      getFollow: function () { return !!state.follow; },
      setSpeed: setSpeed,
      getSpeed: function () { return state.speed; },
      isPlaying: function () { return state.phase === 'playing' || state.phase === 'loading'; },
      isPaused: function () { return state.phase === 'paused'; },
      getState: snapshot,
      state: snapshot,
      start: start,
      pause: pause,
      resume: resume,
      stop: stop,
      customEnabled: function () { return !!state.customEnabled; },
      custom: function () { return state.custom ? JSON.parse(JSON.stringify(state.custom)) : null; },
    };
  }

  function registerReaderHooks() {
    var hooks = window.wkReaderHooks;
    if (!hooks || typeof hooks.register !== 'function') return false;
    try {
      hooks.register('tts', ttsHookApi());
      window.__wkTtsHookRegistered = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  // 阅读器 ready / 手动改配置 / 其他标签页改配置 → 立即跟随（单一权威 store）。
  window.addEventListener('wk-reader-ready', function () { registerReaderHooks(); });
  window.addEventListener('wk:voice-config-change', function () { reloadCustomFromStore(false); });
  window.addEventListener('storage', function (event) {
    if (event && event.key === CUSTOM_KEY) reloadCustomFromStore(false);
  });

  function waitForReader() {
    return new Promise(function (resolve) {
      (function check() {
        if (window.__wk && window.__wk.stage === 'ready' && window.__wk.engine) resolve();
        else setTimeout(check, 160);
      })();
    });
  }

  function boot() {
    if (state.installed) return;
    waitForReader().then(function () {
      if (state.installed) return;
      state.installed = true;
      state.ready = true;
      installStyles();
      installUI();
      loadPrefs();
      ensureAudio();
      bindSystemVoices();
      installSpeechPatch();
      installGestures();
      registerReaderHooks();
      updateUI();
      loadVoices();
      checkHealth();
    }).catch(function () {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  /* ──────────────────────────────────────────────────────────────
     对外 API
     ────────────────────────────────────────────────────────────── */

  var stateGetter = function () { return snapshot(); };
  [
    'phase', 'playing', 'paused', 'loading', 'mode', 'source', 'degraded', 'voiceId', 'speed',
    'gapMs', 'follow', 'followAway', 'enhance', 'language', 'sleepAfterChapter', 'customConfigured',
    'chapterIndex', 'paragraphIndex', 'queueIndex', 'queueLength', 'sleepAt', 'sleepRemaining',
    'error', 'notice', 'panelOpen',
  ].forEach(function (key) {
    try {
      Object.defineProperty(stateGetter, key, { enumerable: true, get: function () { return snapshot()[key]; } });
    } catch (e) {}
  });

  var api = {
    version: '1.1.0',
    start: start,
    stop: stop,
    pause: pause,
    resume: resume,
    setVoice: setVoice,
    setVoiceOverride: setVoiceOverride,
    setSpeed: setSpeed,
    setGap: setGap,
    setFollow: setFollow,
    setEnhance: setEnhance,
    setSleepMinutes: setSleepMinutes,
    setSleep: setSleepMinutes,
    setSleepAfterChapter: function (enable) { setSleepMinutes(enable ? -1 : 0); },
    setCustomVoice: setCustomVoice,
    getCustomVoice: function () { return state.custom ? JSON.parse(JSON.stringify(state.custom)) : null; },
    getCustomStore: function () { return loadCustomFromStore(); },
    reloadCustomVoice: function () { return reloadCustomFromStore(true); },
    openCustomPanel: openCustomVoicePanel,
    retryOnline: retryOnline,
    returnToCurrent: returnToCurrent,
    panel: togglePanel,
    state: stateGetter,
    _debug: {
      queue: function () { return state.queue.slice(); },
      prefetch: function () { return Array.from(prefetchCache.keys()); },
      audio: function () { return audioEl; },
      systemVoices: function () { return systemVoiceCache; },
      audioGraph: function () { return { enabled: !!state.audioSource, compressor: !!state.compressor, state: state.audioContext ? state.audioContext.state : null }; },
      voiceForLanguage: languageVoiceId,
      modeLabel: modeLabel,
      showFollowDock: showFollowDock,
      hideFollowDock: hideFollowDock,
      isCurrentVisible: isCurrentVisible,
      installFollowWatch: installFollowWatch,
    },
    __test__: {
      splitChunks: splitChunks,
      sanitizeSpeech: sanitizeSpeech,
      buildQueueFromParagraphs: buildQueueFromParagraphs,
      paragraphLanguage: paragraphLanguage,
      baseLanguage: baseLanguage,
      normalizeGap: normalizeGap,
      normalizeSpeed: normalizeSpeed,
      languageVoiceId: languageVoiceId,
      modeLabel: modeLabel,
      easeInOutCubic: easeInOutCubic,
      normalizeCustomConfig: normalizeCustomConfig,
      constants: {
        GAP_MAX: GAP_MAX,
        SPEED_MIN: SPEED_MIN,
        SPEED_MAX: SPEED_MAX,
        SPEED_STEP: SPEED_STEP,
        CUSTOM_VOICE: CUSTOM_VOICE,
        SYSTEM_VOICE: SYSTEM_VOICE,
        FOLLOW_DURATION: FOLLOW_DURATION,
      },
      delay: delay,
      setVoiceOverrideForTest: function (lang, id) { return setVoiceOverride(lang, id); },
    },
  };
  window.wkTTS = api;
})();
