# WenkuWeb 架构概览

WenkuWeb 采用**零构建（Zero-Build）、零外部运行时依赖**的原生架构：后端基于 Node.js 22+ 原生 ESM 与内置 `node:http`，前端基于浏览器原生 ES Modules、原生 CSS 与 Service Worker 离线缓存。

## 1. 目录职责

| 路径 | 职责 |
|---|---|
| `server.js` | HTTP 服务入口、模块装配、生命周期与顶层路由分发 |
| `server/` | 后端核心业务模块：`routes/`（`books.js` 书库与分章/目录/封面、`progress.js` 匿名进度、`static.js` 静态资源与 BUILD_ID 注入）、`auth.js`（鉴权/令牌/防时序攻击）、`admin.js`（管理后台与批量操作）、`profile-store.js`（多用户档案入口）及 `server/profile/`（`schema.js` 存储与校验、`sync-merge.js` 多端同步合并、`routes.js` HTTP 路由）、`progress-store.js`（匿名阅读进度存储与删书级联清理）、`toc.js`（EPUB3 nav / EPUB2 NCX / spine 目录纯解析）、`convert.js` / `epub.js` / `epub-meta.js` / `pdf.js` / `zip.js`（多格式导入与 EPUB 构建）、`chapter-parser.js`（章节预解析）、`atomic.js`（原子文件写入）、`cloud.js`（WebDAV/S3 与 SSRF 防护）、`tts.js`（听书代理）、`site-config.js` / `activity.js` / `local-books.js` / `fonts.js` / `cover-thumbs.js` |
| `public/` | 零构建前端入口：`index.html`（发现/书架/设置）、`read.html`（阅读器）、`admin.html`（管理员后台）、`sw.js`（Service Worker 预缓存与离线策略）、`manifest.webmanifest` |
| `public/js/` | 原生 ESM 前端模块：`shelf.js` 与 `public/js/shelf/`（`shared.js`、`geometry.js`、`physics.js`、`search.js`、`importer.js`，3D 书架与数据交互）、`pages.js` 与 `public/js/pages/`（`epub-toc.js`、`formatters.js`、`stats-charts.js`、`stats-page.js`、`bookmarks-page.js`、`color-picker.js`，多视图、格式化与统计/书签页）、`reader.js` 与 `public/js/reader/`（`tap-zones.js`、`frame-rate.js`、`note-modal.js`、`image-viewer.js`、`dictionary-ui.js`、`illustrations.js`、`post-render.js`）及 `reader-engine.js` / `reader-epub.js` / `reader-layout.js` / `reader-turn.js` / `reader-marks.js`（阅读引擎与排版）、`profile-sync.js` + `profile-sync-helpers.js` / `cloud-sync.js`（多端同步与纯清洗合并逻辑）、`settings-pages.js` + `settings-helpers.js`（设置页与纯备份/语音工具）、`dictionary.js`（本地词典）、`tts.js`（听书）、`admin-app.js`（后台前端） |
| `public/css/` | 设计令牌与页面样式：`tokens.css`、`app.css`、`reader.css`、`stats.css`、`admin.css` |
| `public/vendor/` | 少量静态第三方运行时库（`jszip.min.js`、`epub.min.js`）及许可声明 `THIRD-PARTY-NOTICES.md` |
| `tools/` | 种子灌入（`seed.mjs`）、存量预解析重建（`rebuild-parsed.mjs`）、门禁校验（`check-hygiene.mjs`、`check-version.mjs`、`check-sw-precache.mjs`）与 CDP 全量验证（`verify-all.mjs`） |
| `test/` | 基于 `node:test` 的核心模块单测、HTTP API 回归测试与 Playwright 最小 E2E 冒烟套件 |
| `samples/` | 12 本内置轻量示例 EPUB、封面与 `index.json`（由 `tools/seed.mjs` 按需灌入 `data/`，默认不覆盖已有书库） |
| `docs/` | 架构说明、已知问题（`KNOWN-ISSUES.md`）及历史阶段归档（`docs/archive/`） |

## 2. 零构建加载机制

- **后端**：`package.json` 声明 `"type": "module"`，直接由 `node server.js` 启动，无打包/转译步骤；开发依赖（如 Biome 静态检查与 Playwright E2E）仅用于本地与 CI 校验，不进入生产镜像与运行时。
- **前端**：页面通过 `<link rel="modulepreload">` 预加载核心 ESM 模块，配合 `<script type="module">` 原生按需加载；全局基础脚本（如 `i18n.js`、阅读器 `vendor/jszip.min.js` 与 `vendor/epub.min.js`）直接以静态文件提供。
- **Service Worker 预缓存守卫**：`public/sw.js` 维护静态资源与动态 `import()` 模块的预缓存清单；每次变更前端模块依赖后由 `tools/check-sw-precache.mjs` 自动校验清单覆盖率，防止离线/弱网缺文件。
- **章节预解析与回退**：入库时由 `server/chapter-parser.js` 异步生成 `data/parsed/<bookId>/`（`meta.json` + 分章 JSON + WebP 插图），阅读器优先按章拉取；缺失或解析失败时自动回退整本 `/api/books/:id/file` 模式。

## 3. 数据持久化路径

默认数据目录为 `./data`（Docker 中为 `/app/data`，可通过 `DATA_DIR` 环境变量覆盖），全部采用本地文件系统 + `server/atomic.js` 原子写盘，无外部数据库依赖：

- `data/library.json`：全站书目元数据索引
- `data/epub/`：原始 EPUB 文件（只读保留，预解析不改原件）
- `data/covers/`：封面原图与缩略图缓存
- `data/parsed/<bookId>/`：派生章节结构、分章正文 JSON 与插图资源（可安全删除并由 `tools/rebuild-parsed.mjs` 重建）
- `data/profiles/` & `data/progress/`：多用户同步档案、阅读进度、书签与统计
- `data/fonts/`：自定义上传字体文件
- `data/.secret`：服务端自动生成的签名密钥与盐值（严禁提交至仓库）
- `inbox/`（可通过 `INBOX_DIR` 覆盖）：NAS 挂载收件箱目录，供 `/admin` 扫描入库

## 4. 本地验证命令

```bash
# 1. 灌入 12 本内置公版示例书（仅当 data/library.json 不存在时写入）
node tools/seed.mjs

# 2. 代码格式与静态检查（Biome）
npm run format:check
npm run lint

# 3. 服务端、工具脚本与前端纯逻辑类型检查（TypeScript checkJs）
npm run typecheck

# 4. 完整门禁（仓库卫生 + 版本一致性 + SW 预缓存覆盖 + 单测与 API 冒烟）
npm run check

# 5. 单元测试与覆盖率门禁
npm test
npm run test:coverage

# 6. 运行 Playwright E2E 与桌面/移动无头视觉布局回归套件
# 首次运行如未安装浏览器：npx playwright install chromium
npm run test:e2e
npm run test:visual

# 6. 启动本地服务（默认 http://127.0.0.1:4321）
npm start

# 7. （可选）CDP 端到端可视化实测（需本机 4321 服务与 9333 调试浏览器）
node tools/verify-all.mjs
```
