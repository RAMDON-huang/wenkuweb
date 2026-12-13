# 贡献指南

感谢参与 WenkuWeb 的维护与改进。本项目基于 **GPL-3.0-or-later** 开源，坚持**零外部运行时依赖**（原生 Node.js 22+ ESM + 原生前端 ESM/CSS）。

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
npm run lint
npm run check
```

其中 `npm run lint` 基于 Biome 拦截未定义变量、语法错误与明显死代码（仅开发依赖，不进入运行时）；`npm run check` 依次执行：
1. `npm run check:hygiene`：开源文件完整性与敏感部署路径/硬编码外链检查
2. `npm run check:version`：以 `package.json` 为单一事实源的版本号一致性检查
3. `npm run check:sw`：`public/sw.js` 预缓存清单与前后端静态/动态模块依赖一致性检查
4. `npm test`：基于 `node:test` 的核心模块单测与 HTTP API 冒烟回归测试

## 协作规范

- **最小改动**：每个 PR 只解决一个独立问题，避免混入无关文件格式化或大范围重构。
- **先补测试再修缺陷**：修复 Bug 或调整接口契约时，请补充对应的 `test/*.test.mjs` 回归用例。
- **严禁提交敏感数据**：不得将 `.env`、`data/`、`inbox/`、个人域名或绝对路径提交到仓库。
- **版权与内容边界**：本项目是自托管本地电子书阅读器，不接受内建爬虫、盗版书源抓取或批量导出整库功能。
