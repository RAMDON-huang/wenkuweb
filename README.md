# 轻小说文库 · WEB

> **⚠️ 原生部署升级警告**：发行压缩包内 `data/` 仅为**空目录骨架**（内置 12 本轻量示例书位于独立 `samples/` 目录）。升级现有站点时**切勿整包覆盖你的 `data/` 目录**；首次原生运行如需灌入 12 本示例书，请显式执行 `node tools/seed.mjs`（若 `data/library.json` 已存在将自动跳过以保护现有书库）。

把 Wenku8_Flutter v0.5.6 的观感复刻成网页：**档案式排版 + 3D 竖脊书架 + 极简阅读器**，导入自己的 EPUB，跑起来给别人看。

不是抓文库的爬虫，也不是现成书库（Kavita / BookOrbit）的皮肤——是一个面向"自己导入的书"的独立阅读站。

## 快速开始

```bash
# Node 22+
node server.js
# 打开 http://127.0.0.1:4321
```

默认监听 `::`（IPv4 + IPv6 双栈，端口 `4321`；若宿主机禁用 IPv6 自动回退 `0.0.0.0`），同一局域网内可直接访问 `http://你的IP:4321`。
端口可改：`PORT=8080 node server.js`。

首次启动书架是空的：右上角「＋ 导入 EPUB」，或把 `.epub` 拖进页面。
仓库内置 12 本轻量示例书（`samples/`），首次灌入示例数据：

```bash
node tools/seed.mjs            # 从 samples/ 生成 library.json 并写进 data/
```

## 已实现

| 模块 | 内容 |
|---|---|
| 首页 | 页眉档案栅格/角标、`01 / CATALOG` 分节、**3D 书架**（竖向书脊、编号 `NO.00x`、档号 `WK-xxxxx`、聚焦书转正展示封面）、翻页器、底部四栏导航 |
| 导入 | EPUB/TXT/MD/HTML/ZIP/PDF/DOCX；导入队列、失败原因与重试、TXT 自定义章节正则、分卷合订、封面更换/恢复 |
| 阅读器 | epub.js 分页/滚动、宋体/黑体、字号/行距/边距、纸白/米黄/护眼/夜间四套纸色、目录抽屉、点击左右翻页、键盘 ←/→、进度自动保存与恢复 |
| 阅读增强 | 插图全屏查看（缩放/平移/保存/长按移除占位）、摘录分享卡、8 版式阅读报告、StarDict 本地词典查词 |
| 听书 | edge-tts 在线音色（11 个中文）、分段缓冲、0.5–3.0×、段落高亮跟随、双击起播、自动续章、睡眠定时；上游失败自动切系统语音 |
| 大屏/云 | ≥880px 双页对开；设置页 WebDAV 浏览/导入、S3 备份/恢复；SSRF/管理员门禁 |
| 身份/同步 | 昵称 + 随机 6 位同步码（只存哈希、只展示一次、昵称唯一且不可改）；进度/书签/统计/书架/最近 10 条历史跨设备同步 |
| 系列 | 发现/书架 3D 按套分组（第 1 卷封面 + 系列名 + 卷数），点套选卷；列表/宫格按分卷；书架默认空、收藏才上架 |
| 管理员 | 版本号连点 5 次 + `ADMIN_TOKEN`（HttpOnly Cookie）；导入/删书/换封面/用户列表/重置同步码/删除用户/备份 |
| 多人 | 游客按 cookie 区分；绑定同步码后按 profile 同步，互不干扰 |
| 数据 | `data/library.json` + `data/epub/` + `data/covers/` + `data/progress/` + `data/profiles/`，无数据库依赖 |

## 设计规格摘要

视觉与交互对齐 Wenku8_Flutter v0.5.6（[`docs/archive/`](docs/archive/) 归档了早期 0.5.x 阶段的排版与动效验收记录）：
- 字体：`ReadingDisplay` = Barlow Condensed（仅拉丁）、`ReadingSerifDisplay` = Noto Serif SC Bold 子集；正文用系统宋体。
- 颜色：Classic `#F4F3EF / #FDFCFA / #F2F0E9`；Monet `SchemeTonalSpot`（P C36 / S C16 / T H+60 C24 / N C6 / NV C8）。
- 编号体系：9px 等宽、字距 1.05；页眉标题 23/800/-0.7；分节标题 18/700/-0.3。

## 目录

```
wenkuweb/
├── server.js              # 零依赖 HTTP 服务 + 书库/进度 API
├── public/
│   ├── index.html         # 书架
│   ├── read.html          # 阅读器
│   ├── css/app.css        # 档案式视觉系统
│   ├── css/reader.css
│   ├── js/shelf.js        # 3D 书架、拖拽、导入
│   ├── js/reader.js       # epub.js 封装、主题、进度
│   ├── fonts/             # 从 APK 提取的字体
│   ├── branding/          # 从 APK 提取的图标
│   └── vendor/            # epub.js + jszip
├── server/                # 服务端业务模块（鉴权、同步、后台、导入、预解析、TTS/云端）
├── test/                  # 零依赖自动化测试（核心纯模块单测 + HTTP API 冒烟）
├── tools/                 # 种子数据、门禁校验与运维脚本
├── samples/               # 12 本内置轻量示例 EPUB + 封面（按需灌入 data/）
└── data/                  # 运行时数据（.gitignore 已忽略）
```

## 还没做 / 已知限制

- 浏览器本地导入（“本地”页目前仍是服务器书库的未分组视图，真正 IndexedDB 本地书待定）
- 原版的“合并成一本书、跨卷连续读”（本版选的是套卡选卷模型）
- 竖排双页（竖排强制单栏）
- 在线书源、桌面小组件（不做）
- 真实外部 WebDAV/S3 只做过 mock，TLS/STS 未覆盖
- TTS 依赖微软上游，DRM 变更会 503（自动降级系统语音）
- 管理员看不到明文同步码（只存哈希），只能指纹 + 重置

## Docker 部署（推荐）

### 1. 必填环境变量（`.env`）

`docker-compose.yml` 已强制校验 `ADMIN_TOKEN`（`${ADMIN_TOKEN:?请在 .env 设置长随机串}`），未配置时 `docker compose up` 会直接报错拒绝启动，避免弱口令裸奔。请先基于 `.env.example` 创建 `.env`（`cp .env.example .env`）：

```bash
# 生成 64 位十六进制长随机串
echo "ADMIN_TOKEN=$(openssl rand -hex 32)" > .env
# 可选：首次启动写入 12 本内置公版示例书（默认 0 为空库启动）
# echo "SEED_DATA=1" >> .env
```

### 2. 启动与种子书说明

- **`SEED_DATA=0`（默认）**：空库启动，容器入口日志会明确提示「空库启动，设 `SEED_DATA=1` 才有 12 本」，适合直接导入自己的 EPUB。
- **`SEED_DATA=1`**：仅在数据卷尚无 `library.json` 的首次启动时，自动写入镜像内置的 12 本公版书（发现页可见，书架默认空）；已有书库不会被覆盖。

```bash
docker compose up -d --build
# http://NAS-IP:4321
```

数据卷：`wenkuweb-data:/app/data`；若需重新灌入示例书或清空重来，请删除该卷后再以 `SEED_DATA=1` 启动。

## 部署建议

单机直接跑即可；要挂公网：

```nginx
server {
  server_name books.example.com;
  location / {
    proxy_pass http://127.0.0.1:4321;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

没有公网 IP 时可搭配 Cloudflare Tunnel、Frp 或 IPv6 + CDN（如 ESA/Cloudflare）对外提供 HTTPS 访问。

> 只托管你自己有权处理的内容；公开站点会构成对正文的再分发，注意版权。



## 图书管理员后台与 NAS Agent 接入（0.7.0）

- **独立后台地址**：`http://<你的域名或NAS-IP>:4321/admin`，使用环境变量 `ADMIN_TOKEN` 登录（HttpOnly Cookie 会话，含按 IP 登录失败限流保护）。
- **NAS 收件箱目录**：`docker-compose.yml` 默认挂载 `./inbox:/app/inbox`（可通过 `INBOX_DIR` 覆盖）。NAS Agent 将去广告/清洗后的 `.epub` 放入该目录后，可在 `/admin`「NAS 收件箱」一键扫描入库，或通过 API 自动触发。
- **邀请码访问门禁**：默认关闭（公网打开即读）。可在 `/admin`「用户与邀请码」随时开关；开启后，已绑定 6 位同步码的老朋友免输邀请码直接放行，新访客需输入邀请码。
- **读者管控**：支持在 `/admin` 查看读者档案、禁用/启用同步码、强制踢下线、重置 6 位同步码与删除档案。
- **快照与运维**：支持在 `/admin` 查看运行状态/磁盘占用/最近错误日志，以及一键导出/恢复 JSON 数据快照（不含重型 EPUB 文件）。

### NAS Agent 常用 Bearer API

所有 `/api/admin/*` 及写操作接口均支持请求头 `Authorization: Bearer <ADMIN_TOKEN>`（或 `X-Admin-Token: <ADMIN_TOKEN>`）：

```bash
# 1. 按 SHA-256 或关键词查重（包含隐藏书籍）
curl -H "Authorization: Bearer $ADMIN_TOKEN" "http://NAS:4321/api/admin/books?sha256=<FILE_SHA256>"

# 2. 直接上传 EPUB（自动提元数据/封面/系列 + 自动跳过重复）
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN"   -H "Content-Type: application/epub+zip"   --data-binary @book.epub   "http://NAS:4321/api/books?extractMeta=1&skipDuplicate=1&autoSeries=1"

# 3. 触发 NAS 挂载收件箱扫描入库
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN"   -H "Content-Type: application/json"   -d '{"skipDuplicates":true,"autoSeries":true,"removeAfterImport":true}'   "http://NAS:4321/api/admin/inbox/scan"

# 4. 批量操作（hide / unhide / update / auto-series / delete）
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN"   -H "Content-Type: application/json"   -d '{"action":"auto-series"}'   "http://NAS:4321/api/admin/books/batch"

# 5. 全库健康体检 & 运行状态
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "http://NAS:4321/api/admin/health-check"
curl -H "Authorization: Bearer $ADMIN_TOKEN" "http://NAS:4321/api/admin/status"
```

## 章节预解析与高速加载（v0.7.17+）

为避免家庭宽带 / NAS 场景下浏览器整本下载大体积 EPUB（如 8 MB+ 插图卷），服务端在入库时会自动将 EPUB 异步预解析为按章静态产物，存放于派生目录 `data/parsed/<bookId>/`（`data/epub/` 原件永不改动）：

```text
data/parsed/<bookId>/
├── meta.json          # 书籍结构与目录（通常 < 5 KB）
├── ch/000.json        # 单章轻量正文块 JSON（不含图片二进制，通常 10–60 KB）
└── assets/<sha1>.webp # 独立插图（Docker 内置 cwebp 自动转 WebP；无 cwebp 时降级原图）
```

- **只读可缓存接口**：`GET /api/books/:id/structure`、`GET /api/books/:id/ch/:index`、`GET /api/books/:id/assets/:name`（均带 `ETag` 与 `Cache-Control` 缓存头）。
- **自动回退**：未预解析的老书或解析失败时，`/structure` 返回 `404`，阅读器自动无缝回退整本 `/api/books/:id/file` 模式。
- **存量老书批量生成**：
  ```bash
  # Docker 部署
  docker exec wenkuweb node tools/rebuild-parsed.mjs
  # 原生部署（支持 --force 强制全量重建，--id <bookId> 单本重建）
  node tools/rebuild-parsed.mjs
  ```
- **环境变量说明**：
  - `WARM_ON_IMPORT`（默认 `0`）：设为 `1` 后，新书入库预解析完成时服务端会主动请求一次本机 `/structure` 与 `/ch/0`，用于把首章推入前置缓存/边缘节点；失败仅记日志，不阻塞入库。推荐在配合 CDN / 边缘缓存（如 ESA / Cloudflare）时开启。
  - `WARM_INCLUDE_FILE`（默认 `0`）：配合 `WARM_ON_IMPORT=1` 使用，设为 `1` 时额外预热一次整本 `/file`（仅在大带宽或需边缘缓存原包时开启）。
- **磁盘开销**：`data/parsed/` 为纯派生目录，总占用约为原 EPUB 体积的 `0.7×–1.15×`（含大量 PNG/JPG 插图且启用 `cwebp` 转码时通常小于原包）。
- **一行回滚**：删掉派生目录即可全站立即回退整本模式，零数据损失：
  ```bash
  rm -rf /app/data/parsed
  ```


## 测试、CI 与开源协作

本项目坚持零外部运行时依赖，使用 Node.js 22+ 内置测试运行器（`node:test`）：

```bash
# 运行全部门禁（仓库卫生、版本一致、SW 预缓存、核心单测与 HTTP API 冒烟）
npm run check

# 运行轻量静态检查（需先 npm ci / npm install 安装开发依赖）
npm run lint

# 仅运行单元与接口冒烟测试
npm test
```

- 前后端目录职责与零构建加载机制见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- 已知待验证 UX/性能追踪清单见 [`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md)
- 贡献规范与安全策略见 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`SECURITY.md`](SECURITY.md)
- 开源许可证：[`GPL-3.0-or-later`](LICENSE)
