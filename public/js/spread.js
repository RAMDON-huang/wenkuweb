/**
 * 双页对开（spread）外观层 —— 只负责向 document.head 注入/移除一段 <style>。
 *
 * 分工：reader-engine.js 负责分栏几何（列宽 / gutter / pageAdvance / pageIndex），
 * 这里只画居中装订线 + 清理屏幕边缘的“邻列 2px 投影”。
 * 装订线背景挂在未参与翻屏平移的 .r-scroller（屏幕坐标）上：.r-flow 每翻一屏会
 * 平移 pageAdvance，若把背景挂在 flow 上，其绘制盒会移出视口（实测第 2 屏起消失）。
 * 不读写 reader.css；单栏（含竖排/滚动）时删除整段样式，页面回到原样。
 */

export const SPREAD_GUTTER = 24;

const STYLE_ID = 'wk-spread-style';

const CSS = `
.r-scroller.is-horizontal.is-paginated {
  clip-path: inset(0 var(--wk-spread-bleed-r, 0px) 0 var(--wk-spread-bleed-l, 0px));
  background-image: linear-gradient(
    to right,
    transparent 0,
    transparent calc(var(--wk-gutter-center-screen, 50%) - 12px),
    rgba(24, 28, 32, 0.035) calc(var(--wk-gutter-center-screen, 50%) - 12px),
    rgba(24, 28, 32, 0.02) calc(var(--wk-gutter-center-screen, 50%) - 4px),
    rgba(24, 28, 32, 0.16) calc(var(--wk-gutter-center-screen, 50%) - 0.5px),
    rgba(24, 28, 32, 0.16) calc(var(--wk-gutter-center-screen, 50%) + 0.5px),
    rgba(24, 28, 32, 0.02) calc(var(--wk-gutter-center-screen, 50%) + 4px),
    rgba(24, 28, 32, 0.035) calc(var(--wk-gutter-center-screen, 50%) + 12px),
    transparent calc(var(--wk-gutter-center-screen, 50%) + 12px),
    transparent 100%
  );
}
body.theme-night .r-scroller.is-horizontal.is-paginated {
  background-image: linear-gradient(
    to right,
    transparent 0,
    transparent calc(var(--wk-gutter-center-screen, 50%) - 12px),
    rgba(0, 0, 0, 0.18) calc(var(--wk-gutter-center-screen, 50%) - 12px),
    rgba(0, 0, 0, 0.10) calc(var(--wk-gutter-center-screen, 50%) - 4px),
    rgba(255, 255, 255, 0.10) calc(var(--wk-gutter-center-screen, 50%) - 0.5px),
    rgba(255, 255, 255, 0.10) calc(var(--wk-gutter-center-screen, 50%) + 0.5px),
    rgba(0, 0, 0, 0.10) calc(var(--wk-gutter-center-screen, 50%) + 4px),
    rgba(0, 0, 0, 0.18) calc(var(--wk-gutter-center-screen, 50%) + 12px),
    transparent calc(var(--wk-gutter-center-screen, 50%) + 12px),
    transparent 100%
  );
}
`;

let styleEl = null;
let engineRef = null;

/** 双页时注入 gutter 样式，否则移除（幂等） */
export function applySpreadStyle(active) {
  if (active) {
    if (typeof document === 'undefined') return false;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_ID;
      styleEl.textContent = CSS;
    }
    if (!styleEl.isConnected) document.head.appendChild(styleEl);
    return true;
  }
  if (styleEl) {
    styleEl.remove();
    styleEl = null;
  }
  return false;
}

export function isSpreadStyleApplied() {
  return !!(styleEl && styleEl.isConnected);
}

/**
 * 可选初始化：绑定引擎并立即应用当前状态。
 * 引擎自身在 applyTypographyStyles 里直接调用 applySpreadStyle，不依赖这个入口。
 */
export function init(engine) {
  engineRef = engine || null;
  const active = !!engineRef?.isSpreadActive?.();
  applySpreadStyle(active);
  return engineRef;
}

export default { SPREAD_GUTTER, applySpreadStyle, isSpreadStyleApplied, init };
