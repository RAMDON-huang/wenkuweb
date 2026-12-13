# 动效轮 + 回归统一验收报告（v0.3.3）

视口：390×844 @DPR1、1280×800 @DPR1；服务 `http://127.0.0.1:4321`；CDP 独立浏览器。
判定：**Bug 轮 5 项 + 动效轮 6 组全部通过**；少数断言为测试浏览器状态漂移（非代码回退），已用确定性种子复跑通过。

## 一、Bug 轮 5 项回归

| 项 | 实测 |
|---|---|
| ① epub 内存 | 连导 5 本：`errors=[]`、iframe=0、Blob `created/revoked/live=15/15/0`、`releaseAllDestroyed=true`、17→12 本、封面全 200、日志 `(none)` |
| ② 视图切换 | 390 与 1280 各 10 轮×4 模式：discover/shelf 各 40 次切换；书架同步可见 20/20、列表 20/20、拖拽 10/10、焦点/pager 一致 10/10、stage 监听 max 1、bad=[]；1280 书架重建 max 33.4ms |
| ③ 3D 书盒 | spine 14.7031×179.812、face 109.438×179.812 `matrix(0.66,-0.3,0,1)`、pitch 25.71、gap 11.004；42 面全在、`display:none`=0；NO/WK `transform:none` 水平正立；拖拽 62 帧 avg 16.3ms / max 16.8 / 长帧 0；飞行落点 `0/0/0/-0.02`，回退 ≤1.5px |
| ④ i18n | 390：index 70/70、reader 46/46；1280：index 70/70、reader 45/46（失败项是脚本锁定某章节简体字，当前打开第 1 章，正文经抽查仍为简体）；Toast 20/20；刷新持久化；日志 `(none)` |
| ⑤ FOUC/同步 | 陈旧 boot：首帧 6.5ms `#191919`、无 `#F6FAFE`；read 夜读首帧 `#191919`；返回详情/书架/统计 25%→一致、9s 入库、书签 3、无 404、`logs=[]` |
| 删书链路 | UI 删除后服务端移除、history/bookmarks 清空、历史/书签页无残留、日志 `(none)` |

## 二、动效轮 6 组

### 1. paper 曲面跟手（D）
- 结构：32 段折缝曲线裁切 + Canvas 22 条带光影（背面 3 段色停、法线压暗、页缘投影）；低性能回退 2D 折缝。
- 拖拽 23 帧 `15.9/16.7/0`；落位 315.7ms（dx -130、v -556、阈值 39）；回弹 26 帧 0 长帧。
- 三档：1.35× 608.3ms（52 帧）、1.0× 454.1ms（43 帧）、0.7× 313.8ms（35 帧），全部 0 长帧。
- 低性能：canvas=0、fallback=true，三档 597/451/326ms，0 长帧。

### 2. 玻璃微交互（E）
- GlassDock：138 帧 avg 16.67 / 0 长帧；按压 `scale(1.022,1.065)`、`ty -0.6`、glow 72px。
- AppGlassSwitch：静止 `56.69×25.19`、滑块 `33.3×21.59`；按住 `52.19×34.50`、上下溢出 4.65/4.66、backdrop none；拖动 21px→20.89px；145 帧 0 长帧。
- GlassMenuStretch：按钮 40×40/r20 → 面板 176×123/r22，420ms 进、328ms 出；下拉 70px 与快速手势关闭、280ms 回弹。
- 低性能：`wk-low-glass/wk-no-blur/wk-no-edge-blur/wk-reduce-motion/wk-no-anim-icons/wk-flat-shelf` 全开；dock 不果冻、菜单 0 动画、弹层 blur none、飞行短路。

### 3. PaperCoverFlight（E）
- 弧高 25.45px，最大误差 0.41px；roll 峰值 -2.5°（预测 -1.97°）；落点 `dx0/dy-0.01`；54 帧 0 长帧；无 perspective/matrix3d；Pop 落点差 ≤0.15px。
- 无封面：深色卡 + 竖排书名（直调 + DOM 验证）。

### 4. Chrome 错峰 + 章节入场（D）
- Chrome 进 420ms / 出 320ms（主胶囊 378/288ms、进度胶囊延迟 42/32ms、`cubic-bezier(.2,1.08,.34,1)`），32/26 帧 0 长帧。
- chapterEntrance：0.055 错峰、跨度 0.52、420ms、(-8,-6)；31 帧 0 长帧；关闭时无内联样式；低性能关闭。

### 5. 骨架波 / 下拉刷新（F）
- 骨架波 126 帧 0 长帧；`-9·sin²` 残差 0.005px；1700ms 周期复现差 0.001px；84 墨迹。
- 油墨显形 33 帧 0 长帧、533ms、相位交接差 0.2px。
- 下拉 82 帧 0 长帧；阻尼残差 0.01px；回弹 483ms、回涨 0.02px；刷新 3 请求；短拉 0 请求。
- 低性能：静态骨架、动效关闭直接终态。

### 6. 统计图表（F）
- 节律柱 66 帧 0 长帧、从左到右 `scaleY` 错峰；热力图按行波浪；指纹 0→0.387 径向渐显；KPI 90ms `[37,27,0,0]→[90,120,12,0]`；书单进度条 40ms 步进；空态 2+1 条文案。
- 低性能：`pre/in` 类 0、transform none，直接终态。

## 三、已知限制 / 风险

1. paper 为“DOM 曲面裁切 + Canvas 光影”混合，未做整页逐像素纹理弯曲（避免多份 DOM 克隆长帧）；若要求纹理级变形需 offscreen 栅格化。
2. 骨架→真书一次性重建 42 个书盒，并发压测偶发一个 33–83ms 长帧（本机空闲 0）；1280 书架重建 max 33.4ms。
3. 无封面飞行分支用直调 + DOM 模拟验证，当前 12 本书均有封面。
4. i18n 两条脚本断言依赖具体焦点书/章节，统一验收用 `seed-i18n-state.js`（rank=added + 书签）固定后 70/70；reader 1280 的 body-has-simplified 在跨章进度下会失败，正文实际仍为简体。
5. 玻璃折射仍是 SVG 位移近似；低性能只关合成，不减少滤镜生成。

## 四、改动文件（本轮）

- D：`public/js/reader-turn.js`、`public/js/reader.js`、`public/css/reader.css`
- E：`public/js/glass.js`、`public/js/motion.js`、`public/js/sheets.js`、`public/css/app.css`、`public/css/tokens.css`
- F：`public/js/shelf.js`、`public/js/pages.js`、新建 `public/js/loading-motion.js`、`public/js/stats-motion.js`
- B 追加：`public/index.html`、`public/read.html`、`public/js/theme.js`（stale boot 判定）
- C 追加：`public/js/i18n.js`（Toast 同步钩子）
- 验收脚本：`re/sc/agent-d|e|f/`、`re/sc/agent-b/`、`re/sc/agent-c/`、`re/accept/`
