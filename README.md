# WenkuWeb（轻小说文库 · WEB）

[![CI](https://github.com/RAMDON-huang/wenkuweb/actions/workflows/ci.yml/badge.svg)](https://github.com/RAMDON-huang/wenkuweb/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/RAMDON-huang/wenkuweb?label=release)](https://github.com/RAMDON-huang/wenkuweb/releases)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](package.json)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-success.svg)](package.json)

> **设计参考与致谢说明**
>
> 本项目的视觉设计、档案式排版体系、3D 竖脊书架与核心阅读交互观感，主要参考并致敬开源项目 **[Wenku8_Flutter](https://github.com/mikufoxxx/Wenku8_Flutter)**（对齐其 `v0.5.6` 阶段的设计风格）。特此向原作者表示感谢！
>
> **关系与区别声明**：本项目是面向浏览器与自托管场景独立编写的 Web 端实现（与 `Wenku8_Flutter` 无官方隶属关系），**仅面向用户自己导入的本地电子书，不内置任何在线书源、爬虫或抓站功能**，并结合网页端实际使用体验做了相应删减与调整。

一个**自托管、零构建、零外部运行时依赖**的网页轻小说阅读器：基于原生 Node.js 22+ ESM 与原生前端 ES Modules / PWA，采用**档案式排版 + 3D 竖脊书架 + 轻量阅读器**，用于托管和阅读你自己导入的电子书。

> **关于本项目与当前状态说明（必读）**
>
> - **定位清晰**：面向「**自己导入的本地电子书**」的独立自托管阅读站，不内置在线书源、爬虫或批量导出整库功能。
> - **当前版本（`v0.9.9`）**：已能稳定日常自托管使用，前端与后端均保持零外部运行时依赖（无需数据库、无需前端打包构建），支持电脑与手机自适应阅读。
> - **近期主动精简说明**：为了保持代码轻便、界面干净且易于长期维护，从 `v0.7.18` 到 `v0.9.9` 已彻底移除并清理了部分早期试验功能（包括 **WebDAV / S3 网盘同步与导入**、**莫奈多主色与图片取色**、**全屏液态玻璃模糊引擎与无效滑块**、**关于页旧版内嵌管理入口**）。相关代码已连根删净，不再残留死代码。
> - **工程与测试现状**：已接入 Biome 格式/静态检查、TypeScript `checkJs` 类型校验、58 项单元测试（行覆盖率门禁 ≥ 43%）、15 项浏览器 E2E 测试、桌面/移动端无头视觉布局回归与 GitHub Actions 自动 CI / 发版，详见 [`docs/ROADMAP.md`](docs/ROADMAP.md) 与 [`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md)。

> **⚠️ 原生部署升级提示**
>
> 发行压缩包内 `data/` 仅保留空目录骨架（内置 12 本公版轻量示例书位于独立 `samples/` 目录）。升级现有站点时**切勿整包覆盖你的 `data/` 目录**；首次原生运行如需灌入示例书，请显式执行 `node tools/seed.mjs`（若 `data/library.json` 已存在将自动跳过，不会覆盖现有书库）。

---

## 界面预览

### 电脑端（桌面浏览器）

| 发现首页 · 3D 竖脊书架 | 图书详情与章节目录 |
| :---: | :---: |
| ![发现首页 3D 书架](docs/screenshots/home-desktop.png) | ![图书详情页](docs/screenshots/detail-desktop.png) |

| 日间双页对开阅读 | 夜间护眼与阅读工具栏 |
| :---: | :---: |
| ![日间双页阅读器](docs/screenshots/reader-day-desktop.png) | ![夜间阅读器与工具栏](docs/screenshots/reader-night-desktop.png) |

<details>
<summary>点击展开：独立管理后台 <code>/admin</code> 预览</summary>

![独立管理后台](docs/screenshots/admin-desktop.png)

</details>

### 手机端（移动端自适应）

<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/home-mobile.png" width="280" alt="手机端首页 3D 书架" /><br />
      <sub><b>手机端首页 · 3D 书架</b></sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/reader-mobile.png" width="280" alt="手机端阅读器" /><br />
      <sub><b>手机端沉浸阅读</b></sub>
    </td>
  </tr>
</table>

---

## 核心功能

| 模块 | 当前已实现能力 |
|---|---|
| **发现与书架** | 档案式页眉与编号体系、**3D 立体竖脊书架**（支持旋转聚焦封面、按系列套卡分组）、列表/宫格多视图、多密度切换、冷启动加载骨架屏、筛选与即时搜索 |
| **本机书库** | 支持浏览器 IndexedDB 本机导入、本机阅读进度持久化、多卷合订本管理、本地封面替换与批量整理 |
| **多格式导入** | 支持 `EPUB` / `TXT` / `Markdown` / `HTML` / `ZIP` / `PDF` / `DOCX` 自动转 EPUB；支持 TXT 自定义章节正则、封面提取与异步非阻塞 PDF 解析 |
| **阅读器** | 原生分页 / 滚动模式、横排 / 竖排、宽屏（≥ 880px）双页对开、纸白 / 米黄 / 护眼 / 夜间纸色、字号/行距/边距调节、自定义上传字体；**全屏统一为「点中间弹/收工具栏，点左右两侧直接翻页」**（支持单手/竖排布局与键盘翻页） |
| **阅读增强** | 插图全屏查看（缩放/平移/保存）、高亮与批注、摘录分享卡、阅读统计与阶段阅读报告、本机 StarDict 离线词典查词 |
| **在线/自定义听书** | 内置 `edge-tts` 在线中文音色、0.5–3.0× 语速、段落高亮、双击起播、自动续章与睡眠定时；上游异常自动降级浏览器语音；支持自定义 OpenAI/JSON 语音接口代理（受频率限制与身份保护） |
| **跨设备同步** | 昵称 + 6 位随机同步码（服务端仅存哈希、明文只展示一次），支持阅读进度、书架、书签、统计、历史与偏好 LWW/墓碑合并跨端同步 |
| **独立后台 `/admin`** | 独立管理页面 `/admin`（`ADMIN_TOKEN` + HttpOnly Cookie + 防暴力限流）、批量编目与分卷管理、NAS 收件箱扫描入库、全站邀请码访问门禁、读者档案管控、快照导出/恢复与健康体检 |
| **高速加载** | 入库自动异步按章预解析至 `data/parsed/`（含 WebP 封面/插图缩略图与 gzip 压缩）；老书或缺失预解析自动无缝回退整本 EPUB 模式 |
| **极简主题** | 专注**原色浅色**与**原色深色**两套经典纸面配色（支持跟随系统），无额外主题负担 |

---

## 当前已知边界与不做清单

- **不做在线书源 / 爬虫 / 批量导出整库**：仅面向个人自托管合法电子书。
- **竖排模式不支持双页对开**：竖排自动保持单栏阅读。
- **在线听书依赖微软上游**：如上游协议变更导致 `503`，前端会自动降级为浏览器本地语音。
- **管理员无法查看明文同步码**：服务端仅保存加盐哈希，丢失同步码时管理员可在后台重置。
- **移动端部分次级按钮尺寸**：按当前维护者使用习惯保持紧凑尺寸（详见 [`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md)）。

---

## 快速开始

### 方式一：飞牛 fnOS 一键安装包（`.fpk`，免折腾推荐）

已为飞牛 fnOS（NAS）提供内置 Node 运行环境的独立 `.fpk` 安装包，无需额外配置 Docker 或安装 Node：

1. 前往 [**Releases 页面**](https://github.com/RAMDON-huang/wenkuweb/releases/latest) 按设备 CPU 架构下载对应的 `.fpk` 文件（同时提供 `.sha256` 校验文件）：
   - **x86_64 机型**（常见 Intel / AMD 处理器小主机、NAS）：下载 `wenkuweb-0.9.9-x86.fpk`
   - **ARM64 机型**（树莓派 / RK3588 等 ARM 处理器设备）：下载 `wenkuweb-0.9.9-arm.fpk`
2. 打开飞牛 fnOS「**应用中心 → 手动安装**」，选择下载好的 `.fpk` 文件。
3. 在安装向导中填写至少 **12 位** 的管理员令牌（`ADMIN_TOKEN`，用于登录 `/admin` 后台），并按需选择是否首次写入 12 本内置公版示例书。
4. 安装完成后点击桌面图标即可打开前台（默认端口 `4321`），访问 `http://<飞牛IP>:4321/admin` 进入独立管理后台；卸载时默认保留书库与阅读进度数据，重装不丢书。

### 方式二：Docker Compose 部署

`docker-compose.yml` 强制要求设置长随机 `ADMIN_TOKEN`，防止弱口令暴露。

```bash
# 1. 复制环境变量模板并生成随机管理员令牌
cp .env.example .env
echo "ADMIN_TOKEN=$(openssl rand -hex 32)" >> .env

# （可选）首次空库启动时自动灌入 12 本内置公版示例书：
# 在 .env 中设置 SEED_DATA=1（默认 0 为空库启动，已有书库不会被覆盖）

# 2. 构建并后台启动
docker compose up -d --build
```

启动后访问：
- 阅读前台：`http://<你的IP或域名>:4321`
- 管理后台：`http://<你的IP或域名>:4321/admin`

数据持久化卷为 `wenkuweb-data:/app/data`，NAS 收件箱默认挂载 `./inbox:/app/inbox`。

### 方式三：原生 Node.js 运行

环境要求：**Node.js >= 22.0.0**（无需运行 `npm install` 即可直接启动服务）。

```bash
# （可选）首次灌入 12 本内置公版示例书
node tools/seed.mjs

# 启动服务（默认监听 :: 双栈端口 4321，可通过 PORT=8080 覆盖）
node server.js
```

打开浏览器访问 `http://127.0.0.1:4321` 即可。未设置 `ADMIN_TOKEN` 时，仅允许本机回环地址执行管理写操作。

### 公网访问建议

如需挂公网，建议使用 Nginx / Caddy 反代并开启 HTTPS，或搭配 Cloudflare Tunnel / Frp：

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

> 请只托管你有权使用的电子书内容；公网无门禁公开分发受版权保护的作品可能涉及版权风险，建议在 `/admin` 中开启「邀请码访问门禁」。

---

## 独立后台 `/admin` 与 NAS Agent API

所有 `/api/admin/*` 与写操作接口均支持 `Authorization: Bearer <ADMIN_TOKEN>`（或 `X-Admin-Token: <ADMIN_TOKEN>`），适合搭配 NAS 自动化脚本 / Agent 扫描入库：

```bash
# 1. 按 SHA-256 或关键词查重（含隐藏书籍）
curl -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://127.0.0.1:4321/api/admin/books?sha256=<FILE_SHA256>"

# 2. 直接上传 EPUB（自动提元数据/封面/系列 + 跳过重复）
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/epub+zip" \
  --data-binary @book.epub \
  "http://127.0.0.1:4321/api/books?extractMeta=1&skipDuplicate=1&autoSeries=1"

# 3. 扫描 NAS 收件箱目录（./inbox）自动入库
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"skipDuplicates":true,"autoSeries":true,"removeAfterImport":true}' \
  "http://127.0.0.1:4321/api/admin/inbox/scan"

# 4. 批量操作（hide / unhide / update / auto-series / delete）与全库体检
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"auto-series"}' \
  "http://127.0.0.1:4321/api/admin/books/batch"
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://127.0.0.1:4321/api/admin/health-check"
```

### 存量书章节预解析与回滚

入库时会自动生成轻量派生目录 `data/parsed/<bookId>/`（原始 `data/epub/` 永不修改）。对存量老书可按需批量重建：

```bash
# Docker
docker exec wenkuweb node tools/rebuild-parsed.mjs
# 原生运行（支持 --force 全量重建 / --id <bookId> 单本重建）
node tools/rebuild-parsed.mjs
```

如需回滚为整本 EPUB 模式，直接删除 `data/parsed/` 即可，零数据损失。更多环境变量说明见 [`.env.example`](.env.example)。

---

## 目录结构

```text
wenkuweb/
├── server.js              # 零依赖 HTTP 服务入口与模块装配
├── server/                # 后端业务模块（routes/、profile/、auth、admin、import、chapter-parser、tts 等）
├── public/                # 零构建前端（index.html、read.html、admin.html、sw.js、css/、js/、vendor/）
├── tools/                 # 种子灌入（seed.mjs）、预解析重建与质量门禁脚本（check-*.mjs）
├── test/                  # 单元测试、HTTP API 回归、Playwright E2E 与双端视觉布局回归
├── samples/               # 12 本内置轻量公版示例书与封面
├── docs/                  # 架构说明、决策记录、已知问题、路线图与历史归档
└── data/                  # 运行时数据目录（.gitignore 已忽略）
```

---

## 本地开发与质量校验

运行时零依赖；开发与测试依赖（Biome、TypeScript、Playwright）仅用于本地和 CI 质量检查，不进入生产镜像。

```bash
# 安装开发依赖（仅本地开发 / 跑测试时需要）
npm ci

# 格式校验 + 静态规则检查 + 双端类型检查
npm run format:check
npm run lint
npm run typecheck

# 完整门禁（仓库卫生 + 版本一致性 + SW 预缓存守卫 + 58 项单元测试）
npm run check

# 覆盖率门禁（行覆盖率 >= 43%）
npm run test:coverage

# 浏览器 E2E 与桌面/移动端无头视觉布局回归（首次需 npx playwright install chromium）
npm run test:e2e
npm run test:visual
```

---

## 文档导航与开源协议

- 文档总览：[`docs/README.md`](docs/README.md)
- 系统架构：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- 关键架构决策（ADR）：[`docs/DECISIONS.md`](docs/DECISIONS.md)
- 已知问题与取舍记录：[`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md)
- 后续路线图：[`docs/ROADMAP.md`](docs/ROADMAP.md)
- 更新日志：[`CHANGELOG.md`](CHANGELOG.md)
- 贡献指南 / 安全策略 / 行为准则：[`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- 源码许可协议：[`MITNC-1.0`（MIT + NO CLAUDE License）](LICENSE)
