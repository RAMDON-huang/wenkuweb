/**
 * reader/frame-rate.js — 阅读器帧率偏好 → 真实 rAF 调速器（省电 30fps 每个回调链 >= 33ms）。
 * 阅读页不加载 settings-pages.js，独立安装；设置页改动通过 localStorage + storage / wk:frame-rate-change 生效。
 */

const READER_FRAME_RATE_KEY = 'wk.frameRatePref';
const READER_FRAME_RATE_CAPS = { auto: 0, high: 120, eco: 30 };

export function readReaderFrameRateMode() {
  try {
    const raw = JSON.parse(localStorage.getItem(READER_FRAME_RATE_KEY) || 'null');
    return ['auto', 'high', 'eco'].includes(raw?.mode) ? raw.mode : 'auto';
  } catch {
    return 'auto';
  }
}

export function installReaderFrameRateGovernor() {
  if (window.__wkFrameRateGovernorInstalled) return window.wkFrameRate;
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  let mode = readReaderFrameRateMode();
  let cap = READER_FRAME_RATE_CAPS[mode] || 0;
  let overrideCap = 0;
  const intervals = [];
  const state = { calls: 0, callbacks: 0, throttled: 0 };
  const effectiveCap = () => overrideCap || cap;
  const refresh = () => {
    mode = readReaderFrameRateMode();
    cap = READER_FRAME_RATE_CAPS[mode] || 0;
    document.documentElement.dataset.frameRate = mode;
    return effectiveCap();
  };
  refresh();
  document.documentElement.dataset.frameRate = mode;
  window.addEventListener('wk:frame-rate-change', refresh);
  window.addEventListener('storage', (event) => {
    if (event && event.key === READER_FRAME_RATE_KEY) refresh();
  });

  // 队列式调度：同一时钟统一派发，回调内部再次 rAF 排到下一拍（避免逐帧重置 last 击穿节流）。
  const pending = new Map();
  let nextHandle = 1;
  let loopHandle = 0;
  let lastDispatchTs = 0;
  function scheduleLoop() {
    if (loopHandle) return;
    loopHandle = nativeRaf(dispatchLoop);
  }
  function dispatchLoop(ts) {
    loopHandle = 0;
    const limit = effectiveCap();
    if (!limit) {
      const batch = [...pending.entries()];
      pending.clear();
      for (const [, callback] of batch) {
        try {
          nativeRaf(callback);
        } catch (error) {
          setTimeout(() => {
            throw error;
          }, 0);
        }
      }
      lastDispatchTs = 0;
      return;
    }
    const minDelta = 1000 / limit - 1;
    if (lastDispatchTs && ts - lastDispatchTs < minDelta) {
      scheduleLoop();
      return;
    }
    const delta = lastDispatchTs ? ts - lastDispatchTs : 0;
    lastDispatchTs = ts;
    if (delta > 0) {
      intervals.push(delta);
      if (intervals.length > 600) intervals.shift();
    }
    const batch = [...pending.entries()];
    pending.clear();
    for (const [, callback] of batch) {
      state.callbacks += 1;
      try {
        callback(ts);
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
    if (pending.size) scheduleLoop();
  }

  window.requestAnimationFrame = function readerFrameRateRaf(callback) {
    if (typeof callback !== 'function') return nativeRaf(callback);
    state.calls += 1;
    if (!effectiveCap()) {
      state.callbacks += 1;
      return nativeRaf(callback);
    }
    const handle = nextHandle++;
    pending.set(handle, callback);
    scheduleLoop();
    return handle;
  };
  window.cancelAnimationFrame = function readerFrameRateCancel(handle) {
    if (pending.has(handle)) {
      pending.delete(handle);
      return;
    }
    nativeCancel(handle);
  };

  function measure(durationMs = 800) {
    return new Promise((resolve) => {
      const stamps = [];
      const started = performance.now();
      const step = (now) => {
        stamps.push(now);
        if (now - started >= durationMs) {
          const deltas = stamps
            .slice(1)
            .map((value, index) => value - stamps[index])
            .filter((value) => value > 0);
          const total = deltas.reduce((sum, value) => sum + value, 0);
          const sorted = deltas.slice().sort((a, b) => a - b);
          resolve({
            mode,
            cap: effectiveCap(),
            effectiveCap: effectiveCap(),
            frames: stamps.length,
            avgIntervalMs: deltas.length ? Math.round((total / deltas.length) * 10) / 10 : 0,
            medianMs: sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10 : 0,
            maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
            avgFps: total > 0 ? Math.round((1000 * deltas.length) / total) : 0,
            overrideCap,
          });
          return;
        }
        window.requestAnimationFrame(step);
      };
      window.requestAnimationFrame(step);
    });
  }

  const api = {
    installed: true,
    get mode() {
      return mode;
    },
    get cap() {
      return effectiveCap();
    },
    get overrideCap() {
      return overrideCap;
    },
    setOverride(value) {
      overrideCap = Math.max(0, Number(value) || 0);
      return effectiveCap();
    },
    refresh,
    measure,
    stats() {
      return {
        mode,
        cap,
        overrideCap,
        calls: state.calls,
        callbacks: state.callbacks,
        throttled: state.throttled,
        avgIntervalMs: intervals.length
          ? Math.round((intervals.reduce((sum, value) => sum + value, 0) / intervals.length) * 10) / 10
          : 0,
      };
    },
  };
  window.__wkFrameRateGovernorInstalled = true;
  window.wkFrameRate = api;
  return api;
}
