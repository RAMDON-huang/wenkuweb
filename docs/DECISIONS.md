# 架构决策记录 (ADR)

本文档记录 WenkuWeb 关键的工程与架构决策，供后续维护者与开源贡献者理解设计取舍。

## ADR-001：零构建（Zero-Build）与零外部运行时依赖

- **状态**：已采纳（长期坚持）
- **背景**：项目定位为轻量化自托管小说阅读器（主要面向 NAS / Docker / 个人主机），需保证部署极简、启动迅速且可审计。
- **决策**：后端使用 Node.js 22+ 原生 ESM 与内置模块（`node:http`、`node:fs`、`node:crypto`、`node:zlib` 等）；前端使用浏览器原生 ES Modules、原生 CSS 与 Service Worker 离线缓存。`package.json` 不引入任何 `dependencies`。
- **权衡**：省略了打包与构建链路，降低部署门槛和供应链风险；代价是前端模块需由 `tools/check-sw-precache.mjs` 守卫缓存清单，且服务端不支持运行时 TypeScript 转译。

## ADR-002：本地文件系统存储 + 原子写盘（`atomicWrite`）

- **状态**：已采纳
- **背景**：自托管用户常使用机械硬盘、NAS 或容器卷，引入 SQLite/MySQL 会增加原生编译依赖或运维复杂度。
- **决策**：全站书目、用户档案、阅读进度与派生解析数据全部以 JSON / JSONL / 静态文件形式存储在 `DATA_DIR`，所有状态写盘均通过 `server/atomic.js` 写临时文件并 `rename` 原子替换，配合按实体串行化的 Promise 链避免并发覆写。
- **权衡**：零数据库运维成本、备份只需打包 `data/` 目录；代价是高并发多进程横向扩展受限于单机文件锁模型。

## ADR-003：采用 GPL-3.0-or-later 开源协议

- **状态**：已被 ADR-005 取代
- **背景**：项目希望保持自由开源并防止闭源套壳分发。
- **决策**：全仓库使用 `GPL-3.0-or-later`，并在 `public/vendor/THIRD-PARTY-NOTICES.md` 声明附带的第三方前端静态库许可。

## ADR-004：开发期引入 Biome 与 TypeScript `checkJs`

- **状态**：已采纳（v0.9.7 起）
- **背景**：随着代码规模扩大，需要统一的代码风格、静态缺陷拦截和类型提示，但不能破坏 ADR-001 的零运行时依赖原则。
- **决策**：仅在 `devDependencies` 中引入 `@biomejs/biome`、`typescript` 和 `@types/node`（生产镜像 `Dockerfile` 完全不安装 `node_modules`）。通过 `biome.json` 统一格式与 lint 规则，通过 `tsconfig.server.json`（`allowJs` + `checkJs` + JSDoc）在不改写为 `.ts` 的前提下为服务端提供静态类型校验。

## ADR-005：切换为 MITNC-1.0（MIT + NO CLAUDE License）源码可用协议

- **状态**：已采纳
- **背景**：项目希望面向普通开发者、个人与第三方团队采用更宽松的 MIT 风格授权，同时明确排除 Anthropic, PBC 及其关联方、爬虫与训练/评估流水线的使用权限。
- **决策**：根目录 `LICENSE` 切换为 `MITNC-1.0`（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），`package.json` 按 npm 规范声明 `"license": "SEE LICENSE IN LICENSE"`，`public/vendor/THIRD-PARTY-NOTICES.md` 保持完整以保留第三方前端静态库的原始上游许可声明。
- **权衡**：`MITNC-1.0` 属于源码可用（Source-available）自定义协议，而非 OSI 认证开源协议，GitHub 将其标识为 `Other` / custom license。
