# 0.5.0 修订：布局对齐 + 部署必修

本轮在原 0.5.0 上完成 13 项，未新增功能模块，全部为现有页面/服务端修正。

## 1. 布局

- `.app` 保持 820px；`.shelf-stage` 改为 `width:100%; max-width:none`，390 不再左右裁 24px，1280 为 app 820 / stage 820 / 3D 几何 760 居中，消除 820→520→820 断层。
- `geometry(width)` 上限 760；`baseY` 与 `rowH` 底部留白 60→28，390 首屏更紧凑。
- 发现/书架/本地统一紧凑单行焦点条（53px）；书架/本地默认 shelfList 只保留页面顶部一个 `.wk-region-bar`，列表区不再重复整套工具栏；发现默认 `shelfList`。
- 我的页“阅读同步”改为与统计/书签/设置/关于完全等高的 `.feature-entry`（5 张卡均 76px），点击打开同步弹层；未绑定打开“创建身份”，内含“已有同步码？绑定”入口。
- 前端管理员门控：启动请求一次 `/api/admin/session`；非管理员隐藏导入、换封面/恢复封面、删书、字体上传/删除，详情页恢复 Hero→续读→简介→目录→双胶囊；实测游客菜单无“导入 EPUB”，管理员有。

## 2. 阅读器

- `.viewer` inset 固定为安全区 +28/+26；`body.chrome-off` 不再改尺寸；`.r-top`/`.r-bottom-stack` 绝对悬浮。实测 390 下菜单隐藏/唤出：viewer 恒为 28–818（790px），pageIndex/totalPages 不变。
- AA→屏幕新增“双页对开”开关，读写 `wk.spread` 并与 `window.wkSpread` 联动；390 提示窄屏单栏，1280 实测 active、pageAdvance 626。
- `#ttsBtn` 不再写死 hidden，按 `/api/tts/health` 或 speechSynthesis 自动显示。
- 阅读器下载 EPUB 去掉 `cache:'no-store'`；移除 `book.locations.generate()`。
- 切后台 `flushSession('hidden', {allowHidden:true})` 不再归零阅读时长。
- 批注输入改为 `.wk-modal`，全项目无原生 `prompt(`。

## 3. 服务端/部署

- `HOST` 默认 `::`，IPv4/IPv6 双栈；compose 加 `HOST: "::"`、`SEED_DATA: "0"`、ADMIN_TOKEN 必须替换警告。
- 移除入口无条件 `Set-Cookie`；仅 `/api/reader`、`/api/library`、`/api/progress/*` 签发，HTTPS 时 `Secure`；静态/封面/字体/EPUB/TOC 无 `Set-Cookie`；JSON/noStore 带 `Vary: Cookie` + `CDN-Cache-Control: no-store`。
- `sendFile` 支持 ETag/Last-Modified/304/HEAD/Range 206；book file `public, max-age=604800, immutable`。
- 新增 `GET /api/books/:id/toc`，nav→NCX→spine 回退，磁盘缓存 + `X-Toc-Cache`；详情页改用 TOC 接口，不再进详情下载整本 EPUB（实测资源里只有 `/toc`，无 `/file`）。
- 删书级联清理 `data/progress/*.json` 中对应 bookId。
- 字体玻璃增加标准 `backdrop-filter` 兜底。

## 4. 验证

- `node --check`：public/js 全部、server.js、server/*.js 0 错误。
- 服务端隔离 56/56；线上：home/js/cover/file 无 Set-Cookie，library 带 Secure，HEAD 200，Range 206（100B），If-None-Match 304，TOC 108 章 nav。
- B1 92/92；F2 58/58 + 25/25；D2 63/63；C2 真实音频 6.74s、2×、降级 106ms；E4 104/104；B3 书架 40/40。
- B3 发现页“纯列表/纯宫格”的 `listRenderedSync` 仍为 0（点击后一帧快照），但独立真实点击测得**立即 12 行**，列表功能无回退；属测试快照时机问题。

## 5. 注意

- `SEED_DATA` 默认 0：新 Docker 卷首次启动是空库；要 12 本公版书在发现页，部署时设 `SEED_DATA=1`。
- 本机无 Docker，未 build 镜像；Dockerfile/compose/entrypoint 已人工核对，建议在飞牛上 `docker compose up -d --build` 验证。

## 6. MuMu 对照（本轮追加）

- 环境里 MuMu 本体未安装（仅旧注册表/日志），官方在线安装器已下载并启动，但停在“同意协议 + 立即安装”；该窗口为高权限窗口，当前会话的鼠标/键盘注入被 Windows 拒绝，无法完成交互。
- 本机 `VMMonitorModeExtensions=False`、`VirtualizationFirmwareEnabled=False`，未暴露嵌套 VT；即使装完，MuMu 安卓内核大概率无法启动。
- 改用仓库内官方 APK 截图 `re/screens/{discovery,reader,settings}.png` 做对照；发现并修复阅读器两处差异：
  1) 章节名/页码从“顶部 6px + 底部 7px”改为顶栏下方一行（左章节名、右页码/百分比）；
  2) 正文不再重复渲染大号 `<h1>` 章节标题，正文固定让出顶栏/底部高度，菜单显隐仍不重排。
- 仍保留的差异（有意）：发现默认 `shelfList`、3D 全宽、书架套卡、TTS 按钮、深色公版封面；这些是后续需求或功能扩展，不是布局错位。

## 7. MuMu 实机对照（APK 0.5.6 已跑起来）

- 模拟器：MuMu 15（`<local-path> Files\Netease\MuMu`），ADB `emulator-5554`；APK `org.mewx.wenku8_flutter` 安装成功。
- 为对齐官方 390×844，临时设 `wm size 1170x2532`、`wm density 480`；截图后已 `wm size reset` / `wm density reset` 还原。
- 实机差异与处理：
  1) 发现页标题为 `COLLECTION / REGION` + `发现`（不是旧截图的 `01 / CATALOG` + `最近更新`）→ 已改 index.html。
  2) 详情页顶栏标题为 `图书详情` → 已改。
  3) 书架空态为“书架还空着 / 在发现页收藏喜欢的书”；本地空态为“还没有本地书籍 / 点击右上角导入按钮添加” → 已改。
  4) 阅读器无菜单态：顶部 `第 N 章` + `CH.xxx / TEXT`，底部 `第N话 · 章节名` + 百分比；菜单态：顶栏 + 章节名/页码一行。→ 已补两态薄信息层，正文仍固定不重排。
- 仍未对齐（有意/功能差异）：
  * 原版发现页筛选是“最近更新”胶囊 + 数量 + 筛选/视图两个图标；我们仍是一个筛选圆钮。
  * 原版书架/本地各有两套 `COLLECTION / REGION` 工具栏；按你的要求我们只保留顶部一套。
  * 原版阅读器底部是“进度胶囊 + 6 栏工具（目录/书签/外观/操作/查找/夜读）”；我们已对齐。
  * 原版详情有“云端收藏/推荐/评论/分享”、登录、赞助与反馈；我们未做在线账号/社区域。
  * 原版阅读器无菜单态会显示大号章节标题；我们为保证“菜单显隐不重排”隐藏了正文 h1（这是与第 5 条的取舍）。

## 8. MuMu 实机第二轮：我的/统计/阅读器底部

- **我的**：只保留 统计/书签/设置/关于/赞助与反馈 五张等高卡（账号不做）；阅读同步移到设置 hub；赞助与反馈改为两卡子页（赞助/反馈），内容真实（无假按钮）。对照 [compare-390-me.png](../re/sc/agent-m2/compare-390-me.png)。
- **统计**：默认“总览”按原版重排：`READING / AT A GLANCE` + 阅读总览、所选区间·阅读时长大数字、活跃天数/读过的书、日均阅读、最投入一天高亮卡+圆形百分比、当前文库/有阅读记录；底部 近30天/视图 + 总览/节律/书目/触摸 四 tab。对照 [compare-390-stats.png](../re/sc/agent-m2/compare-390-stats.png)。
- **阅读器底部**：实机确认原版为“进度胶囊 + 6 栏工具（目录/书签/外观/操作/查找/夜读）”；此前按旧截图误隐藏，现已恢复 6 栏常显，AA 回到原版 7 卡。对照 [compare-dock.png](../re/accept/compare-dock.png)。
- 回归：R2 67/67、M2 47/47、B1 92/92、0 console；`node --check` reader/pages/settings 全 0。

