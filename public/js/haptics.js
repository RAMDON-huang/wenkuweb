/**
 * Web 触觉震动反馈引擎（haptics.js）
 * 对照 lib/app_haptics.dart 1:1 复刻 AppHaptics + HapticGate：
 * - 全局防抖 65ms + 10 种 Cue 专属间隔门控
 * - 优先使用 Android / W3C Vibration API (navigator.vibrate)
 * - iOS 17.4+ / 18+ Safari 在无 navigator.vibrate 时通过隐藏 <input switch> 触发 Taptic Engine
 */
import { getHapticPrefs, HAPTIC_CATEGORIES } from './store.js';

export const CUE_TO_CATEGORY = {
  shelfStep: 'shelf',
  detent: 'ticks',
  selection: 'controls',
  action: 'controls',
  boundary: 'boundary',
  pageTurn: 'pageTurn',
  longPress: 'longPress',
  success: 'feedback',
  warning: 'feedback',
  error: 'feedback',
};

export const CUE_INTERVALS = {
  shelfStep: 65,
  detent: 70,
  selection: 80,
  action: 100,
  boundary: 100,
  pageTurn: 110,
  longPress: 150,
  success: 350,
  warning: 400,
  error: 450,
};

const BASE_PATTERNS = {
  shelfStep: [6],
  detent: [7],
  selection: [8],
  action: [10],
  pageTurn: [10],
  boundary: [12],
  longPress: [18],
  success: [10, 34, 14],
  warning: [14, 30, 14],
  error: [16, 28, 16],
};

const STRENGTH_SCALE = {
  off: 0,
  light: 0.65,
  standard: 1.0,
  strong: 1.45,
};

class HapticGate {
  constructor() {
    this._last = -Infinity;
    this._lastForCue = new Map();
  }

  accept(cue, nowMs) {
    if (nowMs - this._last < 65) return false;
    const prev = this._lastForCue.get(cue);
    const minInterval = CUE_INTERVALS[cue] ?? 100;
    if (prev !== undefined && nowMs - prev < minInterval) return false;
    this._last = nowMs;
    this._lastForCue.set(cue, nowMs);
    return true;
  }

  reset() {
    this._last = -Infinity;
    this._lastForCue.clear();
  }
}

let iosSwitchHost = null;

function triggerIosSwitchTaptic() {
  if (typeof document === 'undefined' || !document.body) return false;
  if (!iosSwitchHost) {
    const label = document.createElement('label');
    label.setAttribute('aria-hidden', 'true');
    label.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.setAttribute('switch', '');
    label.appendChild(chk);
    document.body.appendChild(label);
    iosSwitchHost = { label, chk };
  }
  try {
    iosSwitchHost.label.click();
    return true;
  } catch {
    return false;
  }
}

class AppHapticsEngine {
  constructor() {
    this._gate = new HapticGate();
    this._history = [];
    this._nowFn = () => performance.now();
  }

  capabilities() {
    const hasVibrate = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    const isIosTouch = /iPhone|iPad|iPod/i.test(ua);
    return {
      vibrateApi: hasVibrate,
      iosSwitchFallback: !hasVibrate && isIosTouch,
      prefs: getHapticPrefs(),
    };
  }

  play(cue, prefsOverride = null) {
    if (!cue || !CUE_INTERVALS[cue]) return false;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return false;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      if (!prefsOverride) return false;
    }

    const prefs = prefsOverride || getHapticPrefs();
    if (!prefs.enabled || prefs.strength === 'off') return false;

    const catId = CUE_TO_CATEGORY[cue] || 'controls';
    const catPref = prefs.categories?.[catId];
    if (catPref && !catPref.enabled) return false;

    const effectiveStrength =
      catPref?.strength && catPref.strength !== 'follow' ? catPref.strength : prefs.strength;
    if (effectiveStrength === 'off') return false;

    const now = this._nowFn();
    if (!this._gate.accept(cue, now)) return false;

    const scale = STRENGTH_SCALE[effectiveStrength] ?? 1.0;
    const raw = BASE_PATTERNS[cue] || [10];
    const pattern = raw.map((ms, idx) =>
      idx % 2 === 0 ? Math.max(4, Math.min(40, Math.round(ms * scale))) : ms
    );

    let fired = 'none';
    const isTouchCapable =
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(pointer: coarse)')?.matches ||
        ('ontouchstart' in window && (navigator.maxTouchPoints || 0) > 0));
    const userActivated =
      typeof navigator === 'undefined' ||
      !navigator.userActivation ||
      navigator.userActivation.hasBeenActive;
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.vibrate === 'function' &&
      isTouchCapable &&
      userActivated
    ) {
      try {
        navigator.vibrate(pattern.length === 1 ? pattern[0] : pattern);
        fired = 'vibrate';
      } catch {}
    } else if (typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent || '')) {
      if (triggerIosSwitchTaptic()) fired = 'ios-switch';
    }

    this._history.push({ cue, category: catId, strength: effectiveStrength, pattern, fired, t: Math.round(now) });
    if (this._history.length > 60) this._history.shift();
    return true;
  }

  preview(cue = 'selection', prefsOverride = null) {
    this._gate.reset();
    return this.play(cue, prefsOverride);
  }

  previewCategory(catId) {
    const cat = HAPTIC_CATEGORIES.find((c) => c.id === catId);
    const cur = getHapticPrefs();
    const previewPrefs = {
      ...cur,
      enabled: true,
      strength: cur.strength === 'off' ? 'standard' : cur.strength,
      categories: {
        ...cur.categories,
        [catId]: { ...(cur.categories?.[catId] || {}), enabled: true },
      },
    };
    return this.preview(cat?.sampleCue || 'selection', previewPrefs);
  }

  getHistory() {
    return [...this._history];
  }

  resetForTesting(nowFn = null) {
    this._gate.reset();
    this._history = [];
    if (nowFn) this._nowFn = nowFn;
  }
}

export const haptics = new AppHapticsEngine();
if (typeof window !== 'undefined') {
  window.wkHaptics = haptics;
}
