# 技术债与后续迭代路线图 (ROADMAP)

本清单汇总当前工程基座已完成与尚待推进的结构重构、质量门禁与开源协作改进项，供后续版本（v0.9.10 → v1.0）按优先级推进。

## 已在 v0.9.7 – v0.9.9 落地的关键里程碑

- [x] 全库 Biome 统一格式化 + `recommended` 规则集 + 后端/测试/工具及新拆纯前端模块严格零未使用变量门禁
- [x] TypeScript `checkJs` 类型检查覆盖全部 `server.js`、`server/**/*.js`、核心 `tools/*.mjs` 与 7 个前端纯逻辑模块
- [x] 拆分 `server.js`（已抽离 `server/toc.js`、`server/progress-store.js`、`server/routes/{books,progress,static}.js`）
- [x] 渐进拆分前端模块（已抽离 `profile-sync-helpers.js`、`settings-helpers.js`、`reader/{tap-zones,frame-rate,note-modal}.js`、`pages/formatters.js` 并全部纳入 SW 预缓存守卫）
- [x] 清理已下线功能死代码（移除云同步/WebDAV/S3 前后端、莫奈取色、失效液态玻璃折射引擎与滑块、以及关于页内嵌管理员面板，共清理 ~6,900 行）
- [x] 落地两项阅读与加载体验改进：阅读器点击分区统一（点中间弹工具栏、两边翻页）+ 首页列表/宫格与详情页加载骨架屏
- [x] 单元测试扩充至 58 条且 Windows/Linux 全绿（新增 `server/tts.js` 与阅读器纯逻辑单测），总行覆盖率保持在 **44.79%**（门禁 ≥ 43%）
- [x] 新增桌面/移动无头 Playwright 视觉与布局回归套件（`npm run test:visual`，含阅读器点击分区真浏览器校验）并接入 GitHub Actions CI
- [x] 完善 Node 22/24 测试矩阵、Tag 自动发版、Dependabot、行为准则、ADR 与文档索引

---

## 剩余技术债（面向 v1.0，冲击 90%+）

### 1. 继续拆分超大前端 UI 文件（P1）

目前以下前端文件仍偏大（目标单文件 ≤ 30 KB），后续建议按页面/组件边界渐进拆分并同步通过 `npm run check:sw` 与 `npm run test:e2e`：
- `public/js/reader.js`（约 256 KB）
- `public/js/pages.js`（约 229 KB）
- `public/js/settings-pages.js`（已剥离纯逻辑，UI 渲染约 151 KB）
- `public/js/profile-sync.js`（已剥离纯逻辑，网络状态机约 119 KB）
- `public/js/i18n.js`（约 119 KB）
- `public/js/shelf.js`（约 118 KB）
- `public/js/local-ui.js`（约 117 KB）
- `public/js/tts.js`（约 112 KB）

### 2. 前端 DOM 模块类型检查与 Biome 遗留清理（P1）

- **扩大前端 `checkJs`**：待 `reader.js` / `pages.js` 进一步拆分后，为前端 DOM 交互模块补充全局 `Window` / 自定义事件声明文件（`global.d.ts`）并逐步纳入类型检查。
- **前端遗留 Biome 告警清零**：后端、测试与工具已收紧 `noInnerDeclarations`、`noUnusedImports`、`noUnusedVariables` 为 `error`；前端遗留文件中降为 `warn` 的 4 条规则（`noInnerDeclarations`、`useIterableCallbackReturn`、`noControlCharactersInRegex`、`noAssignInExpressions`）与其余 warning（主要是 `useOptionalChain`、`noUnusedVariables`）建议在拆分前端文件时顺手逐模块消化。

### 3. 深度测试覆盖率继续拉升（P2）

- 当前行覆盖率门禁为 `>= 43%`（实测 44.79%）。下一步重点补强：`server/local-books.js`（当前约 24%）、`server/tts.js` WebSocket 帧状态机 mock 测试，以及阅读器前端核心引擎（`reader-engine.js`、`reader-marks.js`），向 **55%+** 推进。
- 在现有无头 Playwright 视觉布局回归（`test/e2e-visual.spec.mjs`）基础上，按需引入跨平台像素快照基线比对（配合 CI Artifact 审阅 diff）。

### 4. 开源社区治理微调（P2）

- **补充 `.github/CODEOWNERS`**：待确定核心维护者 GitHub 账号后添加自动审阅人指派。
- **Windows CI 矩阵**：目前 CI 在 `ubuntu-latest` 运行 Node 22/24，后续可按需增加 `windows-latest` 矩阵守护跨平台兼容性。
