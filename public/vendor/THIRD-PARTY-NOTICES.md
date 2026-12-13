# 第三方前端静态依赖清单（`public/vendor/`）

本项目服务端与构建链路为**零外部 npm 依赖**，仅在 `public/vendor/` 随仓库内置以下 2 个浏览器端静态库（以 Git 提交与 SHA-256 锁定）：

| 文件 | 上游项目 | 实测版本标识 | 许可证 | SHA-256 |
|---|---|---|---|---|
| `public/vendor/jszip.min.js` | [Stuk/jszip](https://github.com/Stuk/jszip) | `JSZip v3.10.1`（文件头实证） | MIT / GPL-3.0 双许可 | `acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e` |
| `public/vendor/epub.min.js` | [futurepress/epub.js](https://github.com/futurepress/epub.js) | `EPUBJS_VERSION = 0.3`（运行时常量实证） | BSD-2-Clause | `06eae15745107b4aa508c95538275251f69bfb9f1175621fc458d9f42ed082d4` |

## 校验命令

```bash
sha256sum public/vendor/jszip.min.js public/vendor/epub.min.js
```

*(注：`public/js/reader-engine.js` 与 `public/js/reader-epub.js` 已对 EPUB 章节内容做危险标签与事件属性剥离，`server.js` 统一返回 `X-Content-Type-Options: nosniff` 与 `X-Frame-Options: SAMEORIGIN`。)*
