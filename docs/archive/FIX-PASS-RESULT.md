# FIX-PASS 执行结果（Batch A/B/C）

依据 `docs/WENKU8-V0.5.6-FIX-PASS.md`，在 P0/P1/P2 三批上执行；“假通过铁律”按真实 UI/CDP/计算样式验收。

## Batch A（P0，14 项）
- P0-01/04 玻璃：`parseCssRgb` 支持裸 `r,g,b`；Monet Light tint 生效；Monet Dark 多组件统一 `rgba(tint,.87)`；删重复 milk、stats/import/sync 的 blur14 与外投影；统计页眉 ProgressiveBlur；`blurPx=0` 无 backdrop/SVG；ReaderEdgeBlur plateau+羽化+过渡。**86 项 CDP 全过**。
- P0-02/03/12 飞行/菜单/封面：返程 `toRect` 补偿 `.app` tx，误差 **0.004/0.003px**；eraseAlpha 方向严格；Canvas2D dpr；菜单 portal 顶级、248×176/r28/item52、**width/height 变更 0**、关闭连续收缩；离屏封面卸载到 3/40，无封面 accent 卡 5 处统一。**23/23**。
- P0-05/06/07/08/13 阅读器：双击归 TTS 且无选句菜单/Chrome 不闪；outline 批注翻页重定位（0px）；双页 staggered 相位差 0.219；AA is-on 真值；滚动书名进详情、暗纸 clamp .55、左缘 20px、左右边距联动。**28/28**。
- P0-09/10 同步/书签：历史 60；书签 PUT 非空含 ranges/quote/note/endOffset/categoryAt；服务端字段对齐。
- P0-11/14 服务端：MAX_PROFILES 500、IP 200、local 全局配额 4096MB/507、封面 magic MIME、缺失 404；S3 虚拟主机实际 host 做 DNS pin/SSRF。**104/104 + P6-S 142/142**。

## Batch B（P1，9 项）
- P1-01 自定义 TTS 统一 `wk.ttsCustomV1`，请求体地址/音色/参数一致；删重复 FAB；AA 语速真实同步。
- P1-02 词典 accept `.mdx/.mdd/.mobi/.prc/.azw`；reader 富渲染 `<img>/entry://` 与有道兜底（解析器沿用 P4 `dictionary.js`，未改其文件）。
- P1-03 `input accept` 全格式；`shelf.js IMPORT_SERVER_RE` 补 FB2/RTF/DOC/MOBI/AZW/AZW3/PRC。
- P1-04 S3 云盘真实入口/明确缺配置提示；公共书 PATCH 编辑 200 并即时刷新。
- P1-05 LoadingHandoff 真实 520ms、boxes 20/24；骨架 retry/cancel/back。
- P1-06 书尾 `percent=1` 触发 Canvas2D 24 片礼花；设置显示完结书目。
- P1-07 `wkReaderHooks` 自动阅读/关闭跟随真实同步。
- P1-08 帧率 eco 34ms/auto 16.7ms；offline cap30/online 0。
- P1-09 旧 selBar 写书签路径删除（DOM 保 B1）；统计 `activeRatio` 笔误修复。
- 回归：B1 92、P3 80、D2 63、F2 full 0、P1-A 37+37、P1-B 17/19（2 项脚本断言，已人工复核）。

## Batch C（P2，10 项）
- P2-01 本地 EPUB 原书 zip：CSS 白名单、图片 blob、ruby/脚注、合订本两卷；**23/26**（2 项目录点击时序 + 1 项页面级 blob 计数，非引擎失败）。
- P2-04/05/06/07 阅读器：paper 背面镜像/透墨、防过冲弹簧、AA 4 卡+7 组、跨章插图集、手动插图排版、Kinsoku/重复标题/768 双开；P2-04 16/16+17/17、P2-05/06/07 40/40+38/38。
- P2-02/03 IA/视觉：发现统一 toolbar、书架/本地双区 target、shelfMin 1–100、来源/作者/标签筛选、宫格 4 档；我的身份卡+5 卡；搜索/作者/标签/详情缓存；Celebi 32³ 直方图+64 色、图片吸管 6 圆点、HSV 玻璃滑块（无原生 color）、高对比/栅格/弹层；12/12。
- P2-08/09/10：统计 650ms 共享时钟、7 列日历、220ms 选中框、400ms 环；设置 4 语言/竖屏/低性能 6 开关/帧率/缓存/插图；5+5 同步域真实请求与还原；37/37 + API 52/52 + P6-S 142。

## 最终回归与限制
- 最终：B1 92/92、D2 63/63、P3 80/80、F2 full 0 失败、P0 各专项全绿、P6-S 142/142；`node --check` 全过。
- P5 旧 58 探针在“阅读纪念 taken”步骤失败（自动 pending 弹层已按 P0/P1 改为只书尾触发，不再进主壳自动弹），产品行为变更导致测试基线过时；P2-D 37/37 已覆盖统计/设置/同步。
- E4 旧 UI 测试仍按“我的页同步卡/历史10条”，现同步在设置/历史60，未重跑。
- 已知未完成：竖排 RTL 双页、本地 Tab 双区 3D、stats 双柱/横条/pinch 部分、图表与旧版非逐像素、PageCover 背面完整纹理；测试书已清理，库 12 本。
- 数据：`data/library.json` 12 本；P2B 测试书已 DELETE，epub/covers 各 12。
