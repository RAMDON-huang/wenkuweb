/**
 * reader/tap-zones.js — 阅读器点按分区纯逻辑（中间弹/收工具栏，左右两边翻页）。
 * 无 DOM 依赖，便于单元测试与 TypeScript checkJs 校验。
 */

/**
 * 根据点击坐标和阅读设置计算动作方向：
 * - `-1`：上一页
 * - `0`：中间区域，切换（弹出/收起）工具栏
 * - `1`：下一页
 *
 * 标准模式下：左 28% 上一页、中间 44% 弹/收工具栏、右 28% 下一页（竖排自动对调左右方向）。
 *
 * @param {number} tapX
 * @param {number} tapY
 * @param {number} vw
 * @param {number} vh
 * @param {{ tapPaging?: boolean, tapBothSidesNext?: boolean, tapLayout?: string, writingMode?: string }} [settings]
 * @returns {-1 | 0 | 1}
 */
export function resolveTapDirection(tapX, tapY, vw, vh, settings = {}) {
  if (!settings.tapPaging) return 0;
  const x = tapX / Math.max(1, vw);
  const y = tapY / Math.max(1, vh);
  /** @type {-1 | 0 | 1} */
  let dir = 0;
  if (settings.tapBothSidesNext) {
    dir = x < 0.28 || x > 0.72 ? 1 : 0;
  } else if (settings.tapLayout === 'rightHand') {
    dir = x > 0.4 ? (y < 0.3 ? -1 : 1) : 0;
  } else if (settings.tapLayout === 'leftHand') {
    dir = x < 0.6 ? (y < 0.3 ? -1 : 1) : 0;
  } else {
    dir = x < 0.28 ? -1 : x > 0.72 ? 1 : 0;
  }
  // 竖排下常规标准点按取反（左下一页 +1，右上一页 -1）
  if (
    !settings.tapBothSidesNext &&
    settings.writingMode === 'vertical' &&
    (settings.tapLayout || 'standard') === 'standard'
  ) {
    dir = /** @type {-1 | 0 | 1} */ (dir === 0 ? 0 : -dir);
  }
  return dir;
}
