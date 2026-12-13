# Wenku8 v0.5.6 1:1 复刻 — 六阶段执行结果（0.5.0-web）

按 `docs/WENKU8-V0.5.6-PARITY-SPEC.md` 执行，账号/随机 6 位码/管理员/双栈与缓存边界未削弱。

## Phase 1 视觉底座（P1-G / P1-I）
- 玻璃：删除 135° 亮边/外投影/`.wk-dock` 假光斑；小控件 backdrop blur=0；Dark 玻璃 `rgb(63,63,63)`、Switch 滑块 `rgb(254,253,248)`、轨道 `#E6E5E3/#454545`；G1 depthH `+3.0*t`、动态 feDisplacementMap、LRU；Switch/Slider/Segmented 水滴/果冻；菜单 248×176/r28/item52、零 width/height 重排；ProgressiveBlur 5 层挂页眉/底栏/阅读器，删除纸色硬遮罩。
- 图标：89/89 `ArchiveSymbol` 折纸语法、1.72 描边/折角/墨迹/墨点/缺口环；640ms 三段、880ms 入场、140/240ms 按压、380ms Morph、2600ms ambient；halftone 栅格/准星/登记标记。
- 限制：Edge `backdrop-filter` 不采样 feImage，折射按规则降级为乳白玻璃（代码/校准保留，`wkForceRefraction(true)` 可复验）；Celebi 吸管量化未做。

## Phase 2 3D 书架与物理（P2）
- `geometry(342)` 复现 14.706/109.440/179.8224/25.706/11.000/392.5478；390 满宽；≥880 左 520 + 48 + 信息栏；`.bk-copy` DOM=0，统一 matrix(0.66,-0.3)/书脊(1,0.1)。
- ArchiveScrollSimulation 6 Bug：landingDuration 1.0176s、边界 `[7,7,7,7]`、C¹ 0.032%、停顿 150ms→0、橡胶、低速收敛、拖拽/滚轮同槽。
- PaperCoverFlight 17×49 WebGL2（1536 三角、dstOut 21 quad、1000/840ms）；Cupertino 二级页/左缘右滑；抽屉 420/320ms、整面板下拉。71/71。

## Phase 3 阅读器内核（P3）
- 57 项 CSS 白名单、Ruby/脚注独立、行盒/Kinsoku/竖排引号、5 特效、跨章三槽、双向滚动、500 格 scrub、AA 7 组、分卷目录/双 Tab 查找、背景图/夜读亮度/透视；80/80。
- 限制：未完全替换 CSS 分栏逐行分页；竖排双页未做；auto720 默认关（保 D2）；paper 背面无镜像正文。

## Phase 4 阅读增强（P4 + I1）
- 按句选区/选词、4×6 字符级跨段批注、OpenCC 正文等长（书签偏移 0）、TTS 统一（段落停顿/本章结束/回正/2.4px 竖线/自定义接口）、MDict/MOBI/StarDict、插图集 API；纯函数 56/56、CDP 49/49。
- I1 接线：长按菜单/批注保存读回、双击/顶栏/AA 全走 `wkTTS`、切繁等长、`?local=`/`?series=` 本机书/合订本 35/70 章跨卷；16+8+15，P3 80/B1 92/D2 63。

## Phase 5 统计/报告/纪念/指纹（P5）
- 统计 5 Tab（总览/记号/节律/书目/触摸）、365/自定义区间、甘特/玫瑰/Treemap/保形曲线/游标、8 报告定制（4 色/7 模块/4 隐私/缩放）、阅读纪念账本+960ms 礼花、触摸双矩阵、书签库/8 摘录卡四季分页；58/58 + 7/7。

## Phase 6 本地书库/多格式/设置（P6-S / P6-L / I2）
- PATCH 元数据、`/api/local/books` 私有隔离/配额/ETag/Range；FB2/RTF/DOC/XHTML/MOBI(PalmDOC) 导入，HUFF/CDIC/DRM 明确 422；profile localBooks/书签扩展/历史 60；142/142。
- IndexedDB 私有书库、真合订本、本地 UI/5 子页、设置 7 入口、S3 浏览；59/59。
- S3 `list/fetch` SigV4 + 管理员/SSRF/分页；23/23 + D1 35/35 + 集成 5/5 + live 7/7。

## 最终门禁
- B1 92/92、D2 63/63、P3 80/80、P5 58/58、P6L 59/59、P6S 142/142、P2 71/71、P1 图标/CDP 全过、I1 39 项、I2 23+35+5。
- B3 功能 40/40、bad=[]；PERF 后 click 2–3ms、mount avg 24.2ms（max 43.8ms 为 rAF/paint 偶发）。
- `node --check` 全部改动 JS 0 错误。

## 已知限制
- 本机 Edge 不渲染 backdrop-filter 的 feImage，玻璃折射降级；需 Chromium 修复或 WebGL 层。
- 阅读器未做逐行自研分页/竖排双页；auto720 默认关；paper 背面无正文镜像。
- HUFF/CDIC/AZW3、加密 DOC、MDX 3.0/LZO 明确 422。
- 本地 EPUB 目前按 local-db 纯文本渲染，未还原原书 CSS/图片；跨设备 profile 书签 ranges 已加入客户端白名单，服务端需对应部署新代码。
- E4 旧 UI 测试仍按“我的页同步卡/历史10条”断言，现入口在设置、历史60；功能未回退，测试需更新。
- Docker 镜像未在本机 build；compose 默认 `SEED_DATA=0`。

- 补充：1280 宽屏切模式仍约 85ms（.shelf-wide reparent/44 本布局），390 为 17–24ms；已记录为已知性能缺口。

