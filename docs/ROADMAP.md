# 技术债与后续迭代路线图 (ROADMAP)

本清单汇总当前工程基座尚待推进的结构重构、质量门禁与开源协作改进项，供后续版本（v0.9.8 → v1.0）按优先级推进。

## 1. 模块拆分与代码结构（P1）

- **拆分 `server.js` 主路由分发**：当前 `server.js` 仍包含约 440 行的 `http.createServer` 主请求处理函数，建议按资源域拆分为 `server/routes/`（书库、阅读、管理员、静态资源等），使 `server.js` 仅保留启动与装配逻辑。
- **拆分超大前端单文件（目标单文件 ≤ 30 KB）**：
  - `public/js/reader.js`（约 256 KB）
  - `public/js/pages.js`（约 229 KB）
  - `public/js/settings-pages.js`（约 157 KB）
  - `public/js/profile-sync.js`（约 129 KB）
  - `public/js/i18n.js`（约 119 KB）
  - `public/js/shelf.js`（约 118 KB）
  - `public/js/local-ui.js`（约 117 KB）
  - `public/js/tts.js`（约 112 KB）
  - 拆分后同步更新 `public/sw.js` 预缓存清单并通过 `npm run check:sw` 校验。

## 2. 静态质量与类型覆盖（P1）

- **前端类型检查**：目前 `tsconfig.server.json` 仅覆盖 `server.js` 与 `server/**/*.js`。后续建议为 `public/js/` 核心纯逻辑模块（如 `series-groups.js`、`reader-layout.js`、`chapter-cache.js`）逐步开启 `checkJs`。
- **清理 Biome 遗留告警**：当前在 `biome.json` 中为兼容既有代码而降级为 `warn` 的 4 条 `recommended` 规则需逐步消化并恢复为 `error`：
  - `correctness/noInnerDeclarations`（约 216 处）
  - `suspicious/useIterableCallbackReturn`（约 116 处）
  - `suspicious/noControlCharactersInRegex`（约 80 处）
  - `suspicious/noAssignInExpressions`（约 41 处）
- **消减既有 warning**：当前全库仍有约 519 条 Biome warning（主要集中在 `complexity/useOptionalChain` 约 250 处、`correctness/noUnusedVariables` 约 178 处、`correctness/noUnusedFunctionParameters` 约 43 处、`correctness/noUnusedImports` 约 37 处），建议按模块逐步清理。

## 3. 测试与视觉回归（P1/P2）

- **持续提升覆盖率门槛**：当前 `npm run test:coverage` 门禁基线为行覆盖率 `>= 33%`（`server/**` 与 `public/js/**`）。后续应优先为 `server/profile/sync-merge.js`、`server/local-books.js`、`public/js/reader-engine.js` 与 `public/js/reader-marks.js` 补充单测，逐步将阈值提升至 50% 以上。
- **视觉回归接入 CI**：将目前依赖本机 9333 端口调试浏览器的 `tools/verify-all.mjs` 及 `tools/pixel-diff.py` 能力逐步迁移为基于 Playwright 的截图快照对比，使其能在 GitHub Actions 中无头自动运行。
- **Windows 本地测试兼容性**：`test/inspect-config.test.mjs` 默认调用 `python3` 可执行名，在未绑定微软商店别名的 Windows 环境下会退出 9009（Linux CI 下正常）；后续可改进为自动探测 `python3` / `python`。

## 4. 开源社区治理（P2）

- **补充 `.github/CODEOWNERS`**：待确认核心维护者与各模块负责人的 GitHub 账号后添加 CODEOWNERS 自动指派 PR 审阅人。
- **多系统 CI 矩阵**：目前主要在 `ubuntu-latest` 验证，后续可按需增加 `windows-latest` 测试矩阵覆盖路径与换行差异。
