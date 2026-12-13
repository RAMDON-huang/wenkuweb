# Changelog

## v0.9.9 (2026-12-13)
- **阅读与加载体验优化**：
  - **阅读器点击分区统一（K4）**：取消“工具栏隐藏时点击底部 66px 全宽强制弹出工具栏”的特例，全屏统一为「点中间弹/收工具栏、点左右两侧直接翻页」（单手模式/竖排模式保持各自习惯），并在 `test/e2e-visual.spec.mjs` 中新增桌面与移动端真浏览器回归断言。
  - **首屏列表/宫格与详情页加载骨架屏（K2）**：补齐书架发现页在纯列表与纯宫格模式下的冷启动骨架占位（数据返回后无缝替换为真实书目），优化详情页封面与 6 行拟真目录加载骨架，并尊重 `prefers-reduced-motion`。
  - 注：移动端按钮热区（K3）按维护者当前使用偏好保持原尺寸不变。
- **第三轮工程基座深化**：
  - **前端超大文件继续拆解**：从 `public/js/reader.js` 拆出 `public/js/reader/tap-zones.js`（点击分区纯函数）、`public/js/reader/frame-rate.js`（刷新率/节流档位）与 `public/js/reader/note-modal.js`（批注弹窗），从 `public/js/pages.js` 拆出 `public/js/pages/formatters.js`（时间/日期/数字/书目元数据纯格式化），同步纳入 `public/sw.js` 预缓存守卫、`tsconfig.frontend-pure.json` 类型检查与 `biome.json` 严格规则集。
  - **彻底清理历史已删功能残留（减重 ~6,900 行）**：移除已下线的云同步与网盘/S3 导入（`server/cloud.js`、`public/js/cloud-ui.js`、`public/js/cloud-sync.js` 与相关预加载/路由）、莫奈多主色与取色器（`public/js/monet.js`、`public/js/pages/color-picker.js` 及首帧 `data-monet` 引导）、失效的液态玻璃 SVG 折射引擎 / 渐进模糊空跑监听器 / 设置页无效玻璃滑块，以及「关于」页底部连点版本号进内嵌管理员面板的残留（保留独立 `/admin.html` 后台、6 位同步码与其余所有功能）。
  - **听书与前端纯逻辑测试补强**：新增 `test/tts.test.mjs`（音色目录、SSML、Sec-MS-GEC v2、自定义语音参数与音频帧解析）与 `test/reader-pure.test.mjs`（阅读器点击分区与页面格式化），全部 **58 条**单元测试 + **15 条** E2E + **3 条**桌面/移动视觉回归 100% 通过，行覆盖率 **44.79%**（门禁 ≥ **43%**）。

## v0.9.8 (2026-12-13)
- **第二轮工程基座深度优化（严格保持所有功能与对外接口不变）**：
  - **后端主路由模块化**：将 `server.js` 中 450+ 行的 `http.createServer` 主分发逻辑拆分为 `server/routes/books.js`、`server/routes/progress.js` 与 `server/routes/static.js`，使入口文件精简为清晰的装配与调度骨架。
  - **前端核心纯逻辑剥离**：从 `public/js/profile-sync.js` 与 `public/js/settings-pages.js` 拆出零 DOM 依赖的 `public/js/profile-sync-helpers.js` 与 `public/js/settings-helpers.js` 并纳入 `public/sw.js` 预缓存守卫，实现多端同步清洗与备份合并逻辑的独立单测与静态类型检查。
  - **测试覆盖与跨平台全绿**：修复 `test/inspect-config.test.mjs` 在 Windows 下自动探测 `python`/`python3` 的兼容问题，使 Windows/Linux 本地 `npm run check` 均 100% 全绿；新增 `test/sync-merge-domains.test.mjs`、`test/site-config-and-thumbs.test.mjs`、`test/routes.test.mjs` 与 `test/frontend-helpers.test.mjs`，总单元测试增至 55 条（全部通过），总行覆盖率由 35.25% 跃升至 **41.28%**，覆盖率门禁提升至 **39%**。
  - **静态质量与类型范围扩展**：将 TypeScript `checkJs` 检查范围扩展至工具脚本（`tools/check-*.mjs`、`seed.mjs`、`rebuild-parsed.mjs`）及 6 个前端核心纯逻辑模块（`tsconfig.frontend-pure.json`）；清理后端与测试全部未使用变量与导入，并在 `biome.json` 中对后端、测试、工具及新拆前端纯模块将 `noInnerDeclarations`、`noUnusedImports`、`noUnusedVariables` 升格为 `error`。
  - **无头 Playwright 视觉布局回归接入 CI**：新增 `test/e2e-visual.spec.mjs`（`npm run test:visual`）并在 `.github/workflows/ci.yml` 中运行，自动校验桌面端（1280×800）与移动端（390×844）首页、阅读器日/夜间主题对比度与管理后台零溢出、封面解码、截图完整度及零 5xx/脚本报错。

## v0.9.7 (2026-12-13)
- **工程基座优化（无功能与对外行为变化）**：
  - **代码格式统一**：启用 Biome formatter（`npm run format` / `npm run format:check`）并完成全量格式化，配套新增 `.git-blame-ignore-revs`、`.editorconfig` 与 `.gitattributes` 统一换行与缩进约定。
  - **静态质量与类型检查**：开启 Biome `recommended` 规则集并应用安全自动修复；在开发依赖引入 `typescript@5` 与 `@types/node@22`，通过 `tsconfig.server.json`（`checkJs` + JSDoc，`npm run typecheck`）完成服务端全量类型校验且零运行时依赖侵入。
  - **服务端纯逻辑拆分与测试补强**：从 `server.js` 拆出 `server/toc.js` 与 `server/progress-store.js`；新增 `test/toc.test.mjs`、`test/progress-store.test.mjs`、`test/http-util.test.mjs` 与 `test/profile-schema.test.mjs`（新增 11 条单元测试），并配置 `npm run test:coverage` 行覆盖率 `>= 33%` 门禁。
  - **依赖安全升级**：将开发依赖 `playwright` 升级至 `1.55.1` 修复高危证书校验漏洞（`npm audit` 0 vulnerabilities）。
  - **CI 与开源治理完善**：重组 `.github/workflows/ci.yml`（新增 `quality` 门禁任务与 Node 22/24 测试矩阵），新增基于 tag 的自动发布工作流 `.github/workflows/release.yml`、`.github/dependabot.yml`、中文行为准则 `CODE_OF_CONDUCT.md` 与功能建议模板 `feature_request.yml`；更新 `CONTRIBUTING.md`、`docs/ARCHITECTURE.md` 并新增 `docs/README.md`、`docs/DECISIONS.md` 与 `docs/ROADMAP.md`。

## v0.9.6 (2026-12-12)
- **线上可用性与安全缺陷修复**：
  - 修复 `Dockerfile` `HEALTHCHECK` 请求 `/api/library` 导致开启邀请码门禁后容器持续报 `unhealthy` 的问题，改为请求免鉴权的 `/api/health`。
  - 修复 `server/tts.js` 未接入邀请码门禁与频率限制的问题：所有 `/api/tts*` 路由现受 `siteConfig.requireAccess` 保护；为 `POST /api/tts` 与 `POST /api/tts/custom` 新增按 IP 滑动窗口限流（返回 `429` 与 `Retry-After`，可通过 `TTS_RATE_LIMIT_PER_MIN` / `TTS_CUSTOM_RATE_LIMIT_PER_MIN` 调整）；`POST /api/tts/custom` 默认要求管理员或已绑定同步码的读者身份，防止匿名公网中继滥用。
  - 修复替换/重新解析书籍后浏览器因 `immutable` 缓存持续读到旧章节内容的问题：`GET /api/books/:id/ch/:i` 仅在携带 `?v=` 版本参数时下发 1 年 `immutable`，未带版本号回退为 `max-age=3600`；`public/js/chapter-cache.js` 新增 `buildChapterVersionToken()` 并在 `reader.js` / `pages.js` 章节请求与 IndexedDB 键中统一携带 `v + sha256 + parsedAt` 版本标识。同时在开启邀请码门禁或书籍 `hidden=true` 时，对 `structure`/`ch`/`assets`/`file`/`toc`/`cover` 统一返回 `private, no-store` 与 `CDN-Cache-Control: no-store`、`Vary: Cookie`，防止 CDN 缓存泄露私密书。
  - 修复 `server/pdf.js` 导入大体积 PDF 时 `spawnSync('pdftotext')` 同步阻塞事件循环最长 2 分钟导致全站无响应的问题，新增异步非阻塞 `extractPdfTextAsync` / `convertPdfAsync` / `convertBufferAsync` 并在 `server/import-service.js` 启用（保留原同步导出兼容）。
- **测试覆盖与可维护性补强**：
  - 新增 `test/v096-fixes.test.mjs`、`test/chapter-parser.test.mjs`、`test/sync-merge.test.mjs`、`test/frontend-logic.test.mjs` 四套原生 `node:test` 回归测试，覆盖上述 4 项修复、章节预解析与 XSS 清洗、多端同步 LWW/墓碑合并，以及前端合订本分组、3D 书架物理仿真与阅读器排版几何纯逻辑。

## v0.9.5 (2026-12-12)
- **移动端多级子页返回与转场稳定性修复**：
  - 修复 `public/css/app.css` 中 `.subpage[hidden]` 未强制 `display: none !important` 导致系列页与详情页转场时双页重影透底的问题。
  - 修复 `public/js/pages.js` 中 `hashchange`（手机系统返回键）对栈内已有子页重复压栈、以及 `currentSubroute` 清空后残留 `.subpage` 僵死遮屏导致无法返回的问题；抽取统一 `popSubroute()` 并在退出时取消未完成飞行动画、解锁 `is-flight-locked` 并恢复底层封面可见性（修复返回系列页后 3D 封面变黑）。
  - 修复 `public/js/motion.js` 封面飞行在弱网拉图前提前隐藏 `#detailHeroCover` 导致详情页封面空白的问题，增加 260ms 拉图超时兜底与 `cancelActivePaperFlight()` 清理出口。
- **本地书架深度修复与 Playwright E2E 覆盖**：
  - 修复 `public/js/shelf.js` 中 `data-local-dual="toggle"` 按钮文案/图标与行为不一致的问题，改为真实收起/展开 3D 书架并同步 `aria-expanded` 与箭头图标。
  - 修复 `renderLocalDual3dZone` 缓存签名遗漏 `author` 与 `customCoverUrl`，解决本机书更换封面后 3D 书架残留失效 `blob:` URL 裂图，以及作者字段拼接格式标签的问题。
  - 修复 `public/js/shelf/shared.js` 与 `public/js/sheets.js`：`shelfCoverUrl` 优先返回本机 `customCoverUrl` 并跳过本机无封面书的远端请求，避免 `/api/books/<localId>/cover?w=NaN` 404；`coverUrl` 增加数值宽度守卫。
  - 修复本地 Tab 3D 书架点击公共书籍时错误触发下方列表/宫格点击导致封面飞行动画从底部列表起飞的问题，改为直接传递 3D 书架聚焦封面元素。
  - 修复 `public/js/local-ui.js` 搜索输入重建 `root.innerHTML` 打断中文 IME 组合输入与高频重绘闪烁的问题（改为局部更新 `[data-wkl-results]` + 160ms 防抖刷新 3D 书架）；补齐批量删除 `openConfirm` 二次确认与整理菜单「批量整理」入口。
  - 修复 `public/js/reader.js` 与 `public/js/pages.js` 本机书/合订本阅读进度未回写 IndexedDB（`localDB.setProgress`）以及返回首页未刷新本地列表的问题。
  - 修复 `public/js/store.js` `pruneMissingBookData` 按服务端书库清理时误删本机合订本（`wk.series`）与本机书锚点/历史/统计的问题。
  - 新增 `test/e2e-local-shelf.spec.mjs` 覆盖本地书架 8 条完整链路（含移动端 390x844 与零 `pageerror`/`console.error` 断言）并接入 `npm run test:e2e` 与 CI。
- **架构演进与仓库瘦身（P0–P3）**：
  - 接入 Biome 静态检查与 `jsconfig.json`，归档历史文档至 `docs/archive/`，新增 `docs/ARCHITECTURE.md`。
  - 按域渐进拆解 `server/profile-store.js`、`public/js/shelf.js`、`public/js/reader.js`、`public/js/pages.js` 为原生 ESM 子模块并同步 SW 预缓存与 CI 递归语法检查。
  - 移除 6.46 MB 冗余 `seed/` 二进制，统一复用轻量 `samples/` 驱动 `tools/seed.mjs` 与 Docker `SEED_DATA=1` 初始化。

## v0.9.4 (2026-12-12)
- **管理后台系列与分卷管理**：`GET /api/admin/books` 返回按全库统计的 `seriesVolumeCount`（仅多卷系列显示「系列 · 卷标」）；`POST /api/admin/books/batch` 的 `update` 动作支持持久化 `patch.volume`（最长 40 字）。
- **开源工程基座整理（无外部行为变更）**：
  - 补齐 `LICENSE`（GPL-3.0-or-later）、`.gitignore`、`.env.example`、`CONTRIBUTING.md`、`SECURITY.md`、`docs/KNOWN-ISSUES.md` 与 GitHub Issue/PR 模板，清理个人 NAS 补丁说明。
  - 统一 `package.json`、`docker-compose.yml`、`.env.example`、`public/admin.html`、`public/js/pages.js` 版本号为 `0.9.4`，新增 `tools/check-version.mjs` 与 `tools/check-hygiene.mjs` 门禁。
  - 系列巡检（`tools/inspect_series.py` 与 `/api/admin/inspect/latest`）改为环境变量 `INSPECT_CATALOG_URL` / `INSPECT_DL_BASE_URL` 配置化，默认关闭且不发外网请求。
  - 新增零依赖 `node:test` 回归测试套件（`test/core-modules.test.mjs`、`test/api-smoke.test.mjs`、`test/inspect-config.test.mjs`）与 `.github/workflows/ci.yml` CI 门禁。

## v0.8.6 (2026-12-11)
- **彻底移除模糊效果（用户指定）**：0.8.1–0.8.5 反复出现「底部按钮/胶囊被糊成一片」，根因是 `backdrop-filter` 在不同 GPU / 缩放 / 低玻璃模式下合成结果不一致。本版不再调参：
  - 全局禁用 `backdrop-filter`（含 `-webkit-`）；
  - 渐进模糊只保留纯渐变色带，移除所有 `backdrop-filter` 模糊层；
  - 底部导航、详情页操作条、阅读器顶/底栏与进度胶囊、各类抽屉与弹窗改为接近实色（`--wk-surface` / `--paper` 97%）+ 细描边/阴影。
  实测全站 `getComputedStyle` 扫描 `backdrop-filter` 命中 0 处；详情页按钮文字在深/浅主题、DPR 1/1.5/2 与移动端均清晰。

## v0.8.5 (2026-12-11)
- **本地页点书报错（P0）**：`public/js/local-ui.js` 的 open-book 分支引用了不存在的 `actionEl`（应为 `el`），点任何书都抛 `actionEl is not defined`，详情/阅读均打不开。改回 `el`，实测能进详情。
- **阅读器起屏不是纯净态（P1）**：`read.html` 的内联脚本用 `document.body.className = 'theme-' + t` 整串覆盖 class，把 `chrome-off` 一起清掉，导致一进阅读器工具栏/进度胶囊就显示。改为只增删 `theme-*` 类，保留 `chrome-off`；实测首帧到 4 秒均为纯净阅读态，点正文仍能唤出工具栏。
- **详情页底部按钮被糊（P1）**：底部操作条胶囊改回**实色**（浅色 `#fdfcfa` / 深色 `#242424`），去掉 `backdrop-filter`，并把 `.detail-glass-bar` 提到模糊带之上（`z-index: 2` / `isolation: isolate`）。这样按钮可读性不再依赖 GPU 合成路径，DPR 1 / 1.5 / 2 与移动端均实测清晰。

## v0.8.4 (2026-12-10)
- **精简设置与本地导入**：移除设置中的「阅读同步」「云同步」「云端来源」与底部「版本号管理员入库」，移除本地导入中的「从网盘 / S3 导入」。
- **修复设置前四项切页/返回动画**：`public/js/pages.js` 压栈进入子页时保留底层 `settings` 页面并直接滑入新页，返回时执行 `playSubpageExit` 右滑退场，与原「云同步」切页动画一致。
- **发现页新增「全库馆藏」随机展书**：`public/js/shelf.js` 在发现页展示随机洗牌的「全库馆藏」并支持「换一批」（书架保持不变）。
- **本地界面精简与封面飞行修复**：`public/js/local-ui.js` 简化为「本地书库」布局并传入点击封面节点 `coverEl`；`public/js/pages.js` 详情页先用已缓存封面首帧绘制再后台换高清图，消除进入后封面闪烁。
- **底部 Dock 栏模糊与阅读器首屏体验**：`public/css/tokens.css` 扩展底部渐进模糊高度至 `104px` 并改用纸色柔和过渡；`public/read.html` 与 `public/js/reader.js` 改为 `chrome-off` 静默起屏，消除开书数秒后底部胶囊突兀弹出。

## v0.8.3 (2026-12-10)
- **搜索面板解除 inert 锁定（P0）**：`public/js/shelf.js` 抽出 `setSearchPaneActive()` 统一在正常动画与减弱动效两条分支打开时同步解除 `inert`，关闭时恢复 `inert`，避免结果行与「收起」按钮无法点击。
- **阅读器主题弹窗与顶栏胶囊独立跟随纸色（P1）**：`public/css/reader.css` 删除引用不存在 token `--wk-surface-container-high` 的规则，改由 `--paper` / `--ink` 驱动 `.sheet`，并为 `body.theme-night .r-handoff-chip` 补充夜间墨色半透底，解决「浅站 + 夜读」白底白字与胶囊浅底浅字问题。
- **导入弹窗深色选中项对比度（P1）**：`public/js/local-ui.js` 为挂载在 `document.body` 下的 `.wkl-overlay`、`.wkl-toast` 补充 `--wkl-*` 变量，避免脱离 `.wkl-root` 后兜底成 `#181818` 与 `--wk-on-primary` 同色。
- **骨架屏跟随纸色与打开失败兜底（P2）**：`public/css/reader.css` 删除按站点主题写死的骨架色，改回随 `body.theme-*` 的 `--paper/--ink`；`public/js/reader.js` 增加 6 秒慢加载提示、12 秒超时及 `bootBook()` 异常立即展示「这本书暂时打不开」错误卡（含「重试」「返回书架」）。
- **分段滑块与窄屏留白（P2）**：`public/css/tokens.css` 将 `.wk-seg__thumb` 位移/宽度过渡收敛为 `220ms cubic-bezier(0.22, 1, 0.36, 1)`；`public/css/app.css` 将 `.app` 底部留白限制在 `@media (max-width: 879px)` 且按 dock 高度计算，消除短页面多余空滚。
- **文案与记录同步（P2）**：`public/js/settings-pages.js` 移除用户可见的 `wk.spread='1'` 内部键名。

## v0.8.2 (2026-12-10)
- **EPUB 章节 XSS 防护与响应头加固**：`public/js/reader-engine.js` 与 `public/js/reader-epub.js` 移除 `iframe/object/embed/form` 等危险标签、所有 `on*` 事件属性与 `javascript:`/`vbscript:`/`data:text/html` 链接；`server.js` 统一返回 `X-Content-Type-Options: nosniff`、`Referrer-Policy`、`X-Frame-Options: SAMEORIGIN`。
- **初始静态状态与无障碍语义**：`public/index.html`、`theme.js`、`pages.js`、`shelf.js` 为隐藏弹窗与拖入遮罩补齐 `inert` 与 `role="dialog"`，默认对齐「全部」搜索标签，移除 `02 / SOURCE COLOR` 与「与原 App 一致」等开发期文案。

## v0.8.1 (2026-12-10)
- **混搭主题与交互修复**：`public/css/reader.css` 补全 `theme-milk/parchment/sage/system` 的玻璃底色变量并扩大顶栏按钮点击热区；`public/css/app.css` 与 `stats.css` 修复弹窗实底、顶栏磨砂底、`archive-code` 裁切、节奏图亮色对比度及详情页退出时底栏闪烁；`public/read.html` 将 `i18n.js` 改为 `defer` 避免阻塞首屏骨架。

## v0.8.0 (2026-12-10)
- **N01 简繁转换（P0）**：快照加等长校验，正文区不再把转换结果反写进原文栈；简→繁→简首段逐字还原。
- **N02 工具栏点击穿透（P0）**：可见态的 `.r-top/.r-dock6/.r-progress-pill` 显式 `pointer-events:auto + z-index`，隐藏态显式 `none`；点「返回 / 听书」不再被翻页热区抢走。
- **N03 桌面听书无反应（P1）**：点击处理加 `try/catch` 与 toast 兜底，面板异常不再静默。
- **N04 窄屏纯宫格（P1）**：视图模式单选后自动收起抽屉，窄屏上切换当场可见（原先被抽屉盖住，看起来没生效）。
- **N05 双页对开（P1）**：设置页与阅读器默认值统一，用户关掉（`wk.spread='0'`）后不再被写回开。
- **N06 书架重置（P1）**：重置按钮改 document 级委托（按钮在抽屉顶栏），并同步写 `shelfStatus/shelfCategory/shelfSort`。
- **N07 本地页数据矛盾（P1）**：上区 3D 书架改收「本机 + 公共」真实行（原先只收本机，0 本时显示“暂无书籍”）；空卡只在筛选结果为空时画。
- **N08 搜索滚动复位（P1）**：唤出搜索前回到文档顶部，标题 /「收起」不再跑到视口外，首条结果不被悬浮栏压住。
- **N09 搜索透底与滑块（P1）**：搜索面板显式实色底（切换动画期间不再透出「更多书籍」）；分段滑块按 `offsetLeft` 精确对齐（偏差 <1px）。
- **N10 详情顶栏（P1）**：`.archive-header-bar` 实色 92% + blur，滚动时内容不再穿过顶栏。
- **N11 夜间对比度 / 夜读黑字 / 图库死锁（P1）**：暗色下阅读器 chrome 统一高对比前景；IndexedDB 背景图库补 `onblocked` 拒绝与 3s 超时，失败时给出可点的「重试」，不再永久停在「背景图库加载中…」。
- **N12 行高滑块卡死（P1）**：`r-adjusting` 兜底改按「指针是否按下」判定（原先滑块保持焦点时会跳过，正是卡死情形），松手 / change / blur / 页面隐藏都会清。
- **N13 听书面板高度（P1）**：窄屏面板按底部抽屉给足高度，内部无嵌套滚动条，「在线音色」完整可见。
- **N14 字体按钮溢出（P1）**：窄屏设置行允许换行，「导入字体…」「正文简繁」不再被右侧/底边裁切。
- **N15 导入弹窗遮罩（P1）**：导入抽屉实色底 + 遮罩（`rgba(16,18,16,.42)` + blur），底层书单不再透上来。
- **N16 本地页标题与图标（P2）**：顶部区域补 `.page-pad`（英文副标题不再贴边裁切）；`⌄ / ⌕ / ‹ › ↗ / ✕` 等易缺字形裸字符全部换成内联 SVG。
- **N17 空书架双工具栏（P2）**：空书架只保留一套「立体书架」工具栏 + 空状态卡。
- **N18 我的页留白（P2）**：窄屏底部按 dock 高度留白，最后一张卡片不被悬浮导航遮挡。
- **N19 调试文案（P2）**：删除 `localStorage['wk.spread']` 提示与「4 项均为本地即时读写」。
- **N20 统计区间与提示（P2）**：日期标签按 UTC 日键格式化（西半球时区不再整体早一天）；今日阅读已达 5 分钟门槛时提示改为「已达记录门槛…」。

## v0.7.19 (2026-12-10)
- **首屏提速（P0）**：书架/列表/宫格/详情统一改用服务端按需生成的 WebP 封面缩略图（`?w=240/480/640`，cwebp 生成并缓存到 `data/cache/covers/`）；封面更新时自动清理旧缩略图。首访不再下载 20 多 MB 原图。
- **HTTP 压缩（P0）**：`sendFile` 与 JSON 响应支持 gzip（文本资源 >1KB，`Vary: Accept-Encoding`），1.7MB 的 ES module 体积可降到约三分之一。
- **静态缓存（P0）**：HTML/sw.js 保持 `no-cache`；JS/CSS 缓存 1 小时；字体/图片/品牌资源缓存 7 天；封面 1 天。ESA/CDN 可真正命中缓存，重复访问不再逐个回源。
- **Service Worker 策略（P1）**：缓存名升级为 v27；页面导航改为「缓存优先 + 后台刷新」，静态资源改为缓存优先，避免每次打开都等待约 1 秒/资源的回源确认。

## v0.7.18 (2026-12-10)
- **发行包数据安全（P0）**：将内置 12 本公版示例书移至独立 `seed/` 目录；发行压缩包内 `data/` 仅保留空目录骨架（`data/.gitkeep`），防止原生部署覆盖解压时误覆盖用户既有书库。`Dockerfile` 同步改为 `COPY seed ./seed-data`，原生首次灌入示例书请运行 `node tools/seed.mjs`（默认拒绝覆盖已有 `library.json`）。
- **主题精简确认（P1）**：确认移除莫奈多主色、预设种子与图片取色，仅保留 **原色浅色** 与 **原色深色** 两套经典纸面配色；彻底清理 `public/js/theme.js` 中的 `PRESET_SEEDS`、`swatchesFor`、`extractDominantColorFromFile` 等死代码及 `public/index.html` 中隐藏的 `#themeFullBtn`。
- **版本号显示统一（P2）**：应用真实版本统一显示为 `v0.7.18`（「我的 → 关于」及后台状态页一致），并在关于页明确区分「设计对齐版本：Wenku8_Flutter v0.5.6」。
- **Docker Compose 标签同步（P2）**：`docker-compose.yml` 镜像标签更新为 `wenkuweb:${WENKUWEB_VERSION:-0.7.18}`，并补充 `WARM_ON_IMPORT` 可选环境变量注释。
- **文档完善（P2）**：`README.md` 顶部新增原生升级防覆盖警告，并新增「章节预解析与高速加载」完整说明（涵盖 `WARM_ON_IMPORT`、`WARM_INCLUDE_FILE`、磁盘开销、`tools/rebuild-parsed.mjs` 与一行回滚命令）。

## v0.7.17 (2026-12-09)
- 服务端 EPUB 按章预解析（`server/chapter-parser.js`）与只读 CDN 缓存接口（`/structure`、`/ch/:index`、`/assets/:name`）。
- 阅读器按章加载 + 客户端 IndexedDB 章节缓存（`public/js/chapter-cache.js`）+ 图片视口懒加载 + 老书自动回退。

## v0.7.16 (2026-12-09)
- 主底栏与统计页双 Dock 接入 1:1 `GlassDock` 液态玻璃弹簧物理引擎与 5 图标独立编舞动效。
- 恢复「我的」页原版动态 APP 头像（`/branding/app-icon.png`）；精简外观为原色浅色 / 原色深色。
