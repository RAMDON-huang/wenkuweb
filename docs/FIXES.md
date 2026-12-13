# 修复记录（2026-12-07 14:20）

本轮只修「审计报告」里确认的问题，全部经 CDP 复测。

## 1. B1：删书后历史/书签/锚点/统计残留（已修）

**问题**：删除书本后，`wk.history`、`wk.bookmarks`、`wk.anchors`、`wk.stats.bookSeconds`、`wk.shelfIds`、`wk.series` 仍保留该书；历史页会请求已删封面 → 404，点进去只能到 404 详情。

**改动**
- `public/js/store.js`
  - 新增 `pruneBookData(bookId)`：删除单本书时联动清理上述 6 处。
  - 新增 `pruneMissingBookData(validIds)`：进站时按当前书库兜底清理历史遗留。
- `public/js/pages.js`
  - `onDeleteBook` 成功后调用 `pruneBookData`。
  - `initPages` 时调用 `pruneMissingBookData(books.map(b => b.id))`。
  - 历史页、书签页渲染时再按 `pagesState.books` 过滤一次（双保险）。

**验证**：先塞一条幽灵书（id `1111…`）到 history/bookmarks/anchors/stats/shelf，重新进站后：

```
historyHasGhost=false bookmarkHasGhost=false anchorHasGhost=false
statsHasGhost=false shelfHasGhost=false
historyRows=[] bookmarkRows=[]
```
控制台 0 个 404。

## 2. 回归修复：兜底清理误伤默认书架（已修）

第一版 `pruneMissingBookData` 无条件写回 `wk.shelfIds`，而 `getShelfIds()` 在键不存在时返回 `[]`——结果把“默认全收”的书架写成了空数组，书架页 0 本。

**修法**：只有 `wk.shelfIds` **已存在**时才过滤写回；键缺失就保持“默认全收”。
验证：清空 localStorage 后书架页 42 槽位 / 12 行；视图按钮连续两次都能打开 6 项弹层。

## 3. TXT 导入（P0 缺口，已补）

APK 支持 TXT，网页版原来只收 EPUB。

**实现**（`public/js/shelf.js`）
- `txtToEpub(file)`：浏览器内把 TXT 转成 EPUB3，再走现有入库接口，服务端零改动。
- 编码：先 UTF-8；替换符比例 >0.2% 时回退 GBK。
- 章节：识别 `第X章/卷/回/节`、序章、楔子、番外、Chapter N；无标记按约 1.2 万字切节。
- 元数据：文件名作书名，正文前 4000 字里 `作者：xxx` 作作者。
- `accept` 与本地菜单文案改为「EPUB / TXT」。

**验证**：拖入 3 章 TXT（UTF-8）→ 入库为 3235B EPUB，阅读器章节：

```
chapters=4 labels=["开始","第一章 起风","第二章 落雨","第三章 天晴"]
text="这是第一段正文，用来验证 TXT 转 EPUB 的段落。 这是第二段正文。"
```

## 4. epub.js 控制台报错（已修）

导入 EPUB 后控制台出现 `TypeError: Cannot read properties of undefined (reading 'replaceCss')`（epub.js 异步 CSS 替换在 `book.destroy()` 之后回调）。

**修法**：导入流程不再主动 `destroy()`，交给 GC。验证：重新导入一本 EPUB，控制台 `errors: []`。

## 5. 数据清理

`data/epub` 有 24 个文件、library 只有 12 本：清掉 12 个孤儿 epub + 8 个孤儿封面。现状：`epub 12 / covers 12 / library 12`。

## 回归结果

| 项 | 结果 |
|---|---|
| TXT 导入 → 阅读器 | 通过（4 章，正文正常） |
| EPUB 导入 → 清理 | 通过（0 控制台错误） |
| 幽灵数据清理 | 通过（6 处全清，0 404） |
| 书架渲染 | 42 槽位 / 12 行 |
| 视图切换 | 连续 2 次成功打开弹层 |
| 历史/书签页 | 过滤后为空，无死链 |

## 6. 封面飞行动画不对准（已修）

**现象**：点开书籍时，飞行中的封面与书架上的封面起点错位，落点也偏。

**根因（两处叠加）**
1. `runPaperCoverFlight` 把书架的 3D 斜投影矩阵又叠加了一次：`getBoundingClientRect()` 拿到的已经是投影后的视觉 bbox，再乘 `matrix(0.66,-0.30)` 会把起点整体上移约 `0.3×宽`（约 17–33px）。
2. 落点测量发生在 `.subpage` 入场动画 `wk-route-push` 期间（`translate3d(28px, 6px)`），落点被算到动画起点，结束差 28px/6px。

**改动**
- `public/js/motion.js`：去掉二次斜投影，改为“视觉 bbox → 目标 bbox”的扁平插值（保留 arc/lift/roll/rotateX/Y），起点和终点都与实际元素 bbox 对齐。
- `public/js/pages.js`：起飞前用 `getComputedStyle(page).transform` 的 `m41/m42` 修正目标 rect，得到详情页稳定后的真实落点。

**实测（390×844）**
- 起飞：`startDiff dx=0, dy=-2.0`（50ms 时轻微 rotateY 造成）→ 起点对齐
- 落点：`endDiff dx=0, dy=-0.1, dw=1.0, dh=1.4` → 落点对齐
- 回退（详情→书架）：起点 `dx=0, dy=-2.8`，落点 `dx=0, dy=-0.1`

## 仍未修（规模大，按审计优先级）

1. 语言切换只改 `lang`，界面未翻译（需 i18n）
2. 词典仍是占位 toast
3. 字体库下载 / TTF/OTF 导入（当前 3 个预设）
4. 在线听书 edge-tts（当前 speechSynthesis）
5. 阅读报告 8 版式 + 导出
6. 插图大图查看 / 摘录分享卡
7. 双语、双页、网盘导入、S3/跨设备
8. 在线书源（涉及抓取与版权，建议不照抄）
