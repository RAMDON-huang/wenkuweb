# 贡献指南

感谢参与 WenkuWeb 的维护与改进。本项目采用 **MITNC-1.0（MIT + NO CLAUDE License）** 源码许可协议，坚持**零外部运行时依赖**（原生 Node.js 22+ ESM + 原生前端 ESM/CSS）。

架构说明见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)（历史阶段验收记录归档于 [`docs/archive/`](docs/archive/)）。

## 开发与验证环境

- Node.js `>=22.0.0`（与 `Dockerfile` 中 `node:22-bookworm-slim` 一致）
- 首次本地运行示例数据：

```bash
node tools/seed.mjs
npm start
```

## 提交前必须通过的门禁

```bash
npm run format
npm run format:check
npm run lint
npm run typecheck
npm run check
npm run test:coverage
```

其中：
- `npm run format` / `npm run format:check`：基于 Biome 统一代码风格（提交前请先运行 `npm run format`）
- `npm run lint`：基于 Biome 推荐规则集检查语法、潜在错误与死代码（仅开发依赖，不进入运行时）
- `npm run typecheck`：基于 TypeScript `checkJs` 对服务端、工具脚本及前端核心纯逻辑模块做类型校验
- `npm run check`：依次执行 `check:hygiene`、`check:version`、`check:sw` 与 `npm test`
- `npm run test:coverage`：执行单元测试并校验覆盖率底线（行覆盖率 ≥ 43%）
- `npm run test:e2e` / `npm run test:visual`：运行浏览器端到端链路测试与桌面/移动无头视觉布局回归测试

## 协作规范

- **最小改动**：每个 PR 只解决一个独立问题，避免混入大范围无关重构。
- **格式由 Biome 自动统一**：提交前运行 `npm run format` 自动对齐格式。
- **先补测试再修缺陷**：修复 Bug 或调整接口契约时，请补充对应的 `test/*.test.mjs` 回归用例。
- **严禁提交敏感数据**：不得将 `.env`、`data/`、`inbox/`、个人域名或绝对路径提交到仓库。
- **版权与内容边界**：本项目是自托管本地电子书阅读器，不接受内建爬虫、盗版书源抓取或批量导出整库功能。
