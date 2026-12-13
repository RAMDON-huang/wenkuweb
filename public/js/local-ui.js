/**
 * local-ui.js —— 私有本地书库界面（P6-L）
 *
 * 由 `mountLocalUI(host, ctx)` 挂载到任意宿主节点（pages.js / 测试 pages 均可）。
 * 本文件不改 pages.js / reader / app.css：所有样式以 `.wkl-` 前缀注入
 * `<style id="wk-local-ui-style">`，390px 手机与 1280px 桌面自适应。
 *
 * 能力：
 *   - 本机书库列表（本机/公共来源徽标）+ 搜索/筛选/排序/列表/宫格；
 *   - 导入中心：手动选文件、目录扫描（showDirectoryPicker）、云盘/S3、导入设置；
 *   - 导入审查：成功数、同系列分卷一键合并建议、异常 notices、失败文件重试；
 *   - 书目编辑：书名/作者/简介/标签/系列名/卷名/封面（上传或从分卷封面挑选）；
 *   - 真合订本：新建合订本、逐卷改名、拖拽排序、追加/移出分卷、无损拆散；
 *   - 导入问题清单、维护页（重算排版索引 / 重建缺失封面 / 清理孤立碎片 / 清理墓碑）；
 *   - 合订本连续目录预览（跨卷拼接数据来自 series-groups.js，阅读器后续接入）。
 *
 * 所有数据读写都走 local-db.js 的真实 IndexedDB；不写服务端公共库。
 */
'use strict';

import {
  localDB,
  normalizeTags,
  readImportOptions,
  saveImportOptions,
  previewTxtToc,
  LOCAL_CHAPTER_RULE,
  LOCAL_VOLUME_RULE,
} from './local-db.js';
import { getSeries, saveSeries } from './store.js';
import {
  createSeriesDefinition,
  normalizeSeriesDefinition,
  stitchSeriesChapters,
  globalProgressFromVolumes,
  parseVolume,
  compareBooksBySeriesTitle,
} from './series-groups.js';
import { hydrateArchiveIcons } from './archive-icons.js';
import { haptics } from './haptics.js';

const esc = (value = '') =>
  String(value).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  );

const STYLE_ID = 'wk-local-ui-style';

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.wkl-overlay,.wkl-toast{--wkl-surface:var(--wk-surface-container-low,#f5f4f0);--wkl-line:var(--wk-outline-variant,#d8dbd5);--wkl-ink:var(--wk-on-surface,#181818);--wkl-muted:var(--wk-on-surface-variant,#646b62);--wkl-primary:var(--wk-primary,#181818);--wkl-accent:var(--wk-secondary,#547d98)}
.wkl-root{--wkl-surface:var(--wk-surface-container-low,#f5f4f0);--wkl-line:var(--wk-outline-variant,#d8dbd5);--wkl-ink:var(--wk-on-surface,#181818);--wkl-muted:var(--wk-on-surface-variant,#646b62);--wkl-primary:var(--wk-primary,#181818);--wkl-accent:var(--wk-secondary,#547d98);position:relative;display:block;width:100%;padding:0 0 120px;color:var(--wkl-ink);font:inherit;-webkit-tap-highlight-color:transparent}
.wkl-root *{box-sizing:border-box}
.wkl-pad{padding:0 16px}
.wkl-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;padding:10px 16px 6px}
.wkl-head__copy{min-width:0}
.wkl-code{display:block;font-family:var(--wk-mono,Consolas,monospace);font-size:9.5px;letter-spacing:1.2px;color:var(--wkl-muted);text-transform:uppercase}
.wkl-title{margin:2px 0 0;font-size:20px;line-height:1.2;font-weight:700;letter-spacing:-.2px}
.wkl-sum{display:flex;flex-wrap:wrap;gap:6px 14px;padding:0 16px 10px;font-size:11.5px;color:var(--wkl-muted)}
.wkl-sum b{color:var(--wkl-ink);font-weight:600;font-variant-numeric:tabular-nums}
.wkl-tools{display:flex;gap:8px;align-items:center;padding:0 16px 10px;flex-wrap:wrap}
.wkl-tools__spacer{flex:1 1 auto}
.wkl-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 13px;border-radius:11px;border:1px solid var(--wkl-line);background:transparent;color:inherit;font:inherit;font-size:12.5px;cursor:pointer;transition:transform .14s ease,background .16s ease,opacity .16s ease;white-space:nowrap}
.wkl-btn:hover{background:color-mix(in srgb,var(--wkl-ink) 5%,transparent)}
.wkl-btn:active{transform:scale(.97)}
.wkl-btn[disabled]{opacity:.4;cursor:default;transform:none}
.wkl-btn--primary{background:var(--wkl-primary);border-color:var(--wkl-primary);color:var(--wk-on-primary,#fff)}
.wkl-btn--primary:hover{background:var(--wkl-primary)}
.wkl-btn--danger{color:#a34b3f;border-color:color-mix(in srgb,#a34b3f 34%,var(--wkl-line))}
.wkl-btn--icon{min-width:34px;padding:0 8px}
.wkl-seg{display:inline-flex;padding:2px;border:1px solid var(--wkl-line);border-radius:10px;gap:2px}
.wkl-seg button{height:28px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:11.5px;cursor:pointer}
.wkl-seg button.is-on{background:color-mix(in srgb,var(--wkl-ink) 9%,transparent);font-weight:600}
.wkl-search{display:flex;align-items:center;gap:8px;margin:0 16px 10px;padding:0 12px;height:38px;border:1px solid var(--wkl-line);border-radius:12px;background:color-mix(in srgb,var(--wkl-surface) 60%,transparent)}
.wkl-search input{flex:1;min-width:0;border:0;background:transparent;color:inherit;font:inherit;font-size:13px;outline:none}
.wkl-badge{display:inline-flex;align-items:center;height:17px;padding:0 6px;border-radius:5px;font-size:9.5px;font-weight:600;letter-spacing:.04em;border:1px solid currentColor;line-height:1}
.wkl-badge--local{color:#3f7d58}
.wkl-badge--public{color:#5b6f86}
.wkl-badge--remote{color:#a06a1e}
.wkl-list{display:flex;flex-direction:column;gap:8px;padding:0 16px}
.wkl-row{display:flex;gap:12px;align-items:center;padding:10px;border:1px solid var(--wkl-line);border-radius:14px;background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 88%,transparent);cursor:pointer;transition:transform .14s ease,border-color .16s ease}
.wkl-row:active{transform:scale(.994)}
.wkl-row.is-selected{border-color:var(--wkl-primary);box-shadow:inset 0 0 0 1px var(--wkl-primary)}
.wkl-row__check{width:22px;height:22px;flex:0 0 22px;border:1px solid var(--wkl-line);border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:13px;color:var(--wkl-primary)}
.wkl-row__check.is-on{background:var(--wkl-primary);color:var(--wk-on-primary,#fff);border-color:var(--wkl-primary)}
.wkl-cover{position:relative;flex:0 0 auto;width:44px;height:62px;border-radius:6px;overflow:hidden;background:linear-gradient(160deg,#e8e6df,#d5d2c8);border:1px solid rgba(0,0,0,.10);display:flex;align-items:center;justify-content:center}
.wkl-cover img{width:100%;height:100%;object-fit:cover;display:block}
.wkl-cover__letter{font-family:var(--wk-serif,"Songti SC",serif);font-size:18px;color:rgba(24,24,24,.55)}
.wkl-row__copy{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px}
.wkl-row__title{display:flex;align-items:center;gap:6px;min-width:0}
.wkl-row__title strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14.5px;font-weight:600;letter-spacing:-.1px}
.wkl-row__meta{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;font-size:11px;color:var(--wkl-muted)}
.wkl-row__tags{display:flex;gap:4px;flex-wrap:wrap;margin-top:1px}
.wkl-tag{display:inline-flex;align-items:center;height:19px;padding:0 7px;border-radius:6px;background:color-mix(in srgb,var(--wkl-ink) 7%,transparent);font-size:10px;color:var(--wkl-muted);max-width:132px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wkl-progress{height:3px;border-radius:2px;background:color-mix(in srgb,var(--wkl-ink) 10%,transparent);overflow:hidden;margin-top:3px}
.wkl-progress i{display:block;height:100%;background:var(--wkl-primary);border-radius:2px}
.wkl-row__acts{display:flex;gap:6px;align-items:center;flex:0 0 auto}
.wkl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:12px 10px;padding:0 16px}
.wkl-tile{display:flex;flex-direction:column;gap:6px;cursor:pointer;min-width:0}
.wkl-tile .wkl-cover{width:100%;height:0;padding-bottom:138%;border-radius:8px}
.wkl-tile .wkl-cover img{position:absolute;inset:0}
.wkl-tile__title{font-size:12px;line-height:1.35;font-weight:600;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.wkl-tile__meta{font-size:10.5px;color:var(--wkl-muted);display:flex;gap:5px;align-items:center;flex-wrap:wrap}
.wkl-series{display:flex;flex-direction:column;gap:8px;padding:0 16px;margin:4px 0 12px}
.wkl-series__card{border:1px solid var(--wkl-line);border-radius:16px;padding:12px;background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 90%,transparent)}
.wkl-series__head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.wkl-series__head h4{margin:2px 0 0;font-size:15px;font-weight:700}
.wkl-series__vols{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
.wkl-volchip{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:4px 8px;border:1px solid var(--wkl-line);border-radius:8px;font-size:11px;color:var(--wkl-muted);background:transparent;cursor:pointer}
.wkl-volchip b{color:var(--wkl-ink);font-weight:600;font-size:11.5px}
.wkl-empty{margin:8px 16px;padding:28px 18px;border:1px dashed var(--wkl-line);border-radius:16px;text-align:center;color:var(--wkl-muted)}
.wkl-empty h3{margin:6px 0;color:var(--wkl-ink);font-size:16px}
.wkl-empty p{margin:0;font-size:12.5px;line-height:1.6}
.wkl-empty .wkl-btn{margin-top:12px}
.wkl-note{margin:8px 16px;padding:10px 12px;border-radius:10px;border:1px solid color-mix(in srgb,#c58a32 30%,var(--wkl-line));background:color-mix(in srgb,#c58a32 7%,transparent);font-size:12px;line-height:1.55;color:var(--wkl-muted)}
.wkl-note b{color:var(--wkl-ink)}
.wkl-error{margin:8px 16px;padding:10px 12px;border-radius:10px;border:1px solid color-mix(in srgb,#a34b3f 32%,var(--wkl-line));background:color-mix(in srgb,#a34b3f 7%,transparent);font-size:12px;line-height:1.55;color:#8f4036;white-space:pre-wrap}
.wkl-overlay{position:fixed;inset:0;z-index:214;display:flex;align-items:flex-end;justify-content:center;background:rgba(16,18,16,.42);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:wkl-fade .18s ease}
.wkl-sheet{width:100%;max-width:680px;max-height:90dvh;display:flex;flex-direction:column;border-radius:20px 20px 0 0;background:var(--wk-surface,#fdfcfa);color:var(--wkl-ink);box-shadow:0 -18px 48px rgba(10,12,10,.26);animation:wkl-up .22s cubic-bezier(.2,1.04,.34,1)}
.wkl-sheet__head{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;border-bottom:1px solid var(--wkl-line)}
.wkl-sheet__head h3{margin:0;font-size:17px;font-weight:700;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wkl-sheet__x{width:32px;height:32px;border-radius:50%;border:1px solid var(--wkl-line);background:transparent;color:inherit;font-size:17px;line-height:1;cursor:pointer;flex:0 0 32px}
.wkl-sheet__body{flex:1 1 auto;overflow:auto;overscroll-behavior:contain;padding:14px 16px;-webkit-overflow-scrolling:touch}
.wkl-sheet__foot{display:flex;gap:8px;justify-content:flex-end;padding:10px 16px calc(12px + env(safe-area-inset-bottom));border-top:1px solid var(--wkl-line);flex-wrap:wrap}
.wkl-field{display:flex;flex-direction:column;gap:5px;margin-bottom:11px}
.wkl-field > span{font-size:11.5px;color:var(--wkl-muted)}
.wkl-input,.wkl-textarea,.wkl-select{width:100%;min-height:36px;padding:7px 10px;border:1px solid var(--wkl-line);border-radius:10px;background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 70%,transparent);color:inherit;font:inherit;font-size:13px;outline:none}
.wkl-input:focus,.wkl-textarea:focus,.wkl-select:focus{border-color:var(--wkl-primary)}
.wkl-textarea{min-height:76px;resize:vertical;line-height:1.55}
.wkl-inline{display:flex;gap:8px;align-items:center}
.wkl-inline > .wkl-input{flex:1}
.wkl-chips{display:flex;flex-wrap:wrap;gap:6px}
.wkl-chip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 11px;border:1px solid color-mix(in srgb,var(--wk-on-surface,#181818) 24%,transparent);border-radius:8px;background:color-mix(in srgb,var(--wk-on-surface,#181818) 4%,transparent);color:inherit;font:inherit;font-size:11.5px;cursor:pointer}
.wkl-chip.is-on{background:var(--wkl-primary,#181818);border-color:var(--wkl-primary,#181818);color:var(--wk-on-primary,#ffffff);font-weight:600}
.wkl-chip small{opacity:.6;font-size:10px}
.wkl-coverpick{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.wkl-coverpick .wkl-cover{width:64px;height:90px}
.wkl-coverpick__acts{display:flex;gap:8px;flex-wrap:wrap}
.wkl-section{margin:16px 0 8px;display:flex;align-items:center;gap:8px}
.wkl-section span{font-family:var(--wk-mono,Consolas,monospace);font-size:9.5px;letter-spacing:1.1px;color:var(--wkl-muted);text-transform:uppercase}
.wkl-section i{flex:1;height:1px;background:var(--wkl-line)}
.wkl-volrow{display:flex;align-items:center;gap:8px;padding:8px;border:1px solid var(--wkl-line);border-radius:11px;margin-bottom:7px;background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 88%,transparent)}
.wkl-volrow__grip{width:22px;flex:0 0 22px;text-align:center;color:var(--wkl-muted);cursor:grab;user-select:none;font-size:14px;letter-spacing:-1px}
.wkl-volrow__index{width:20px;flex:0 0 20px;font-size:11px;color:var(--wkl-muted);font-variant-numeric:tabular-nums}
.wkl-volrow__main{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.wkl-volrow__title{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wkl-volrow .wkl-input{min-height:30px;font-size:12px;padding:4px 8px}
.wkl-volrow__acts{display:flex;gap:4px;flex:0 0 auto}
.wkl-mini{width:28px;height:28px;padding:0;border:1px solid var(--wkl-line);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font-size:13px;line-height:1}
.wkl-mini[disabled]{opacity:.35;cursor:default}
.wkl-checkrow{display:flex;align-items:flex-start;gap:9px;padding:8px 0;font-size:12.5px;line-height:1.5}
.wkl-checkrow input{margin:3px 0 0;accent-color:var(--wkl-primary);width:15px;height:15px;flex:0 0 15px}
.wkl-checkrow b{font-weight:600}
.wkl-checkrow small{display:block;color:var(--wkl-muted);font-size:11px;margin-top:2px}
.wkl-toc{display:flex;flex-direction:column;gap:2px}
.wkl-toc__vol{position:sticky;top:0;z-index:1;padding:6px 2px;margin-top:8px;font-size:11px;font-weight:700;letter-spacing:.06em;color:var(--wkl-muted);background:var(--wk-surface,#fdfcfa)}
.wkl-toc__item{display:flex;gap:8px;align-items:baseline;padding:5px 2px;border-bottom:1px dashed color-mix(in srgb,var(--wkl-line) 68%,transparent);font-size:12.5px}
.wkl-toc__item em{font-style:normal;font-size:10.5px;color:var(--wkl-muted);font-variant-numeric:tabular-nums;flex:0 0 auto}
.wkl-toc__item span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wkl-issue{display:flex;gap:8px;align-items:flex-start;padding:8px 0;border-bottom:1px dashed color-mix(in srgb,var(--wkl-line) 70%,transparent);font-size:12.5px;line-height:1.5}
.wkl-issue__code{flex:0 0 auto;font-family:var(--wk-mono,Consolas,monospace);font-size:9.5px;color:var(--wkl-muted);border:1px solid var(--wkl-line);border-radius:4px;padding:1px 4px;margin-top:1px}
.wkl-issue__msg{flex:1;min-width:0}
.wkl-issue input{margin-top:3px;accent-color:var(--wkl-primary)}
.wkl-toast{position:fixed;left:50%;bottom:calc(96px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:260;max-width:calc(100vw - 40px);padding:9px 14px;border-radius:11px;background:rgba(24,24,24,.9);color:#fdfcfa;font-size:12.5px;line-height:1.45;box-shadow:0 10px 26px rgba(0,0,0,.28);animation:wkl-fade .16s ease}
.wkl-spinner{display:inline-block;width:14px;height:14px;border:2px solid color-mix(in srgb,var(--wkl-ink) 22%,transparent);border-top-color:var(--wkl-ink);border-radius:50%;animation:wkl-spin .8s linear infinite;vertical-align:-2px}
.wkl-busy{margin:10px 16px;font-size:12px;color:var(--wkl-muted);display:flex;gap:8px;align-items:center}
.wkl-bar{height:2px;background:color-mix(in srgb,var(--wkl-ink) 12%,transparent);overflow:hidden;border-radius:2px;margin-top:6px}
.wkl-bar i{display:block;height:100%;background:var(--wkl-primary);transition:width .2s ease}
@keyframes wkl-spin{to{transform:rotate(360deg)}}
@keyframes wkl-fade{from{opacity:0}to{opacity:1}}
@keyframes wkl-up{from{transform:translateY(18px);opacity:.6}to{transform:none;opacity:1}}
@media (min-width:720px){
  .wkl-root{max-width:820px;margin:0 auto}
  .wkl-overlay{align-items:center;padding:24px}
  .wkl-sheet{border-radius:22px;max-height:84dvh;box-shadow:0 24px 70px rgba(10,12,10,.32)}
  .wkl-list{padding:0 24px}
  .wkl-grid{padding:0 24px;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:16px 14px}
  .wkl-tools,.wkl-head,.wkl-sum,.wkl-search,.wkl-series{padding-left:24px;padding-right:24px}
  .wkl-row{padding:12px}
  .wkl-cover{width:52px;height:74px}
  .wkl-row__title strong{font-size:15.5px}
}
@media (min-width:1100px){
  .wkl-root{max-width:880px}
  .wkl-grid{grid-template-columns:repeat(auto-fill,minmax(124px,1fr))}
}

.wkl-batch-page{position:fixed;inset:0;z-index:220;display:flex;flex-direction:column;background:var(--wk-surface,#141414);color:var(--wkl-ink);animation:wkl-slide-in .24s cubic-bezier(.22,1,.36,1)}
@keyframes wkl-slide-in{from{transform:translateX(28px);opacity:.4}to{transform:none;opacity:1}}
.wkl-batch-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:calc(12px + env(safe-area-inset-top)) 16px 10px}
.wkl-batch-head__mid{text-align:center;flex:1;min-width:0}
.wkl-batch-head__mid h3{margin:0;font-size:17px;font-weight:700;line-height:1.2}
.wkl-batch-head__mid span{display:block;font-family:var(--wk-mono,monospace);font-size:9px;letter-spacing:1.1px;color:var(--wkl-muted);margin-top:2px}
.wkl-batch-back{width:38px;height:38px;border-radius:50%;border:1px solid var(--wkl-line);background:color-mix(in srgb,var(--wkl-ink) 6%,transparent);color:inherit;font-size:18px;cursor:pointer;display:grid;place-items:center}
.wkl-batch-all{height:34px;padding:0 14px;border-radius:17px;border:1px solid var(--wkl-line);background:color-mix(in srgb,var(--wkl-ink) 6%,transparent);color:inherit;font-size:12.5px;font-weight:600;cursor:pointer}
.wkl-batch-page{--wkl-ink:var(--wk-on-surface,#1c1c1e);--wkl-muted:var(--wk-on-surface-variant,rgba(120,120,128,.85));--wkl-line:var(--wk-outline-variant,rgba(120,120,128,.22));--wkl-primary:var(--wk-primary,#2d6a82)}
.wkl-batch-search{margin:6px 16px 12px;display:flex;align-items:center;gap:8px;height:42px;padding:0 14px;border-radius:21px;background:color-mix(in srgb,var(--wkl-ink) 7%,transparent);border:1px solid var(--wkl-line)}
.wkl-batch-search input{flex:1;border:0;background:transparent;color:inherit;font:inherit;font-size:13.5px;outline:none}
.wkl-batch-meta{padding:0 18px 10px;font-size:12px;color:var(--wkl-muted)}
.wkl-batch-body{flex:1;overflow:auto;padding:0 16px 24px;display:flex;flex-direction:column;gap:10px}
.wkl-batch-item{display:flex;align-items:center;gap:12px;padding:10px 14px 10px 10px;border-radius:16px;border:1px solid var(--wkl-line);background:color-mix(in srgb,var(--wkl-ink) 4%,transparent);cursor:pointer;transition:border-color .16s ease,background .16s ease}
.wkl-batch-item.is-on{border-color:var(--wkl-primary);background:color-mix(in srgb,var(--wkl-primary) 10%,transparent)}
.wkl-batch-radio{width:22px;height:22px;border-radius:50%;border:1.8px solid color-mix(in srgb,var(--wkl-ink) 38%,transparent);flex:0 0 22px;display:grid;place-items:center;font-size:12px;color:#fff;transition:background .16s ease,border-color .16s ease}
.wkl-batch-item.is-on .wkl-batch-radio{background:var(--wkl-primary);border-color:var(--wkl-primary)}
.wkl-batch-foot{display:flex;gap:10px;padding:12px 16px calc(14px + env(safe-area-inset-bottom));border-top:1px solid var(--wkl-line);background:var(--wk-surface,#141414)}
.wkl-batch-foot button{flex:1;height:46px;border-radius:23px;border:1px solid var(--wkl-line);background:color-mix(in srgb,var(--wkl-ink) 7%,transparent);color:inherit;font:inherit;font-size:13.5px;font-weight:600;cursor:pointer}
.wkl-batch-foot button.is-danger{color:#d96256;border-color:color-mix(in srgb,#d96256 36%,var(--wkl-line))}
.wkl-batch-foot button[disabled]{opacity:.38;cursor:default}

@media (prefers-reduced-motion:reduce){
  .wkl-sheet,.wkl-overlay,.wkl-toast{animation:none}
  .wkl-btn,.wkl-row{transition:none}
}
`;
  document.head.appendChild(style);
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1048576).toFixed(1)} MiB`;
  return `${(value / 1073741824).toFixed(2)} GiB`;
}

function formatPercent(value) {
  const percent = Math.max(0, Math.min(1, Number(value) || 0));
  return `${Math.round(percent * 100)}%`;
}

function formatDate(ms) {
  const value = Number(ms) || 0;
  if (!value) return '';
  const date = new Date(value);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return `${sameYear ? '' : `${date.getFullYear()}.`}${date.getMonth() + 1}.${date.getDate()}`;
}

function showToast(ctx, text) {
  if (typeof ctx?.toast === 'function') {
    ctx.toast(text);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.wkToast === 'function') {
    window.wkToast(text);
    return;
  }
  if (typeof document === 'undefined') return;
  const el = document.createElement('div');
  el.className = 'wkl-toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function readMe() {
  try {
    return typeof window !== 'undefined' ? window.__wkAdmin || { admin: false } : { admin: false };
  } catch {
    return { admin: false };
  }
}

/* ------------------------------------------------------------------ */
/* 挂载入口                                                            */
/* ------------------------------------------------------------------ */

/**
 * @param {HTMLElement} host 宿主容器（pages.js 的 #tabLocal 或测试容器）
 * @param {object} ctx { books?, publicBooks?, onOpenBook?, onOpenDetail?, toast?, pushRoute? }
 * @returns {{refresh:Function,destroy:Function,openImport:Function,openEditor:Function,
 *   openSeriesEditor:Function,openReview:Function,openIssues:Function,openMaintenance:Function,
 *   openImportSettings:Function,getState:Function}}
 */
export function mountLocalUI(host, ctx = {}) {
  if (!host || typeof host !== 'object') throw new Error('mountLocalUI 需要宿主元素');
  ensureStyle();

  const state = {
    books: [],
    covers: new Map(),
    series: [],
    publicBooks: [],
    filter: 'local', // local | public
    sort: 'title', // title | added | read
    view: 'list', // list | grid
    query: '',
    searchOpen: false,
    mergeMode: false,
    selected: new Set(),
    loading: true,
    error: '',
    busyText: '',
    progress: 0,
    controller: null,
  };

  const root = document.createElement('section');
  root.className = 'wkl-root';
  root.setAttribute('data-wk-local-ui', '1');
  host.querySelectorAll('[data-wk-local-ui]').forEach((n) => n.remove());
  host.appendChild(root);

  const controller = {
    refresh,
    destroy,
    openImport,
    openEditor: openEditorById,
    openSeriesEditor,
    openReview,
    openIssues: openIssuesById,
    openMaintenance,
    openImportSettings,
    openMergeMode() {
      state.mergeMode = !state.mergeMode;
      state.selected.clear();
      render();
      return true;
    },
    openBatchOrganize() {
      openBatchOrganizePage();
      return true;
    },
    toggleSearch(force) {
      state.searchOpen = typeof force === 'boolean' ? force : !state.searchOpen;
      render();
      if (state.searchOpen) root.querySelector('#wklSearch')?.focus();
    },
    setFilter(value) {
      state.filter = value === 'public' ? 'public' : 'local';
      render();
    },
    openToc: openTocById,
    openSeriesToc,
    openReader: (id) => openReader(id),
    openSeries: (id) => openSeriesById(id),
    getState: () => ({
      books: state.books,
      series: state.series,
      filter: state.filter,
      view: state.view,
      query: state.query,
      mergeMode: state.mergeMode,
      selected: [...state.selected],
      loading: state.loading,
      error: state.error,
    }),
  };
  state.controller = controller;

  const onChange = () => {
    refresh().catch(() => {});
  };
  window.addEventListener('wk:local-db-change', onChange);

  /* ---------------------------- 数据与渲染 ---------------------------- */

  function seriesForLocalBooks(seriesList, localBooks) {
    const localIds = new Set(localBooks.map((book) => book.id));
    return seriesList.filter((series) => (series.bookIds || []).every((id) => localIds.has(String(id))));
  }

  async function refresh() {
    state.loading = true;
    try {
      const [localBooks, seriesList] = await Promise.all([localDB.listBooks(), Promise.resolve(getSeries())]);
      const covers = new Map();
      await Promise.all(
        localBooks.map(async (book) => {
          if (!book.hasCover) return;
          try {
            const url = await localDB.coverUrl(book.id);
            if (url) covers.set(book.id, url);
          } catch {
            /* 单本封面失败不影响列表 */
          }
        })
      );
      state.books = localBooks;
      state.covers = covers;
      state.series = seriesForLocalBooks(seriesList, localBooks)
        .map((series) => normalizeSeriesDefinition(series))
        .filter(Boolean);
      state.publicBooks = Array.isArray(ctx.publicBooks) ? ctx.publicBooks : Array.isArray(ctx.books) ? ctx.books : [];
      state.error = '';
    } finally {
      state.loading = false;
    }
    render();
  }

  function localBookById(id) {
    return state.books.find((book) => book.id === String(id)) || null;
  }

  function seriesVolumeBooks(series) {
    return (series.bookIds || []).map((id) => localBookById(id)).filter(Boolean);
  }

  function filteredLocalBooks() {
    const query = state.query.trim().toLowerCase();
    const inSeries = new Set(state.series.flatMap((series) => series.bookIds.map(String)));
    let list = state.books.filter((book) => !inSeries.has(book.id));
    if (query) {
      list = list.filter((book) =>
        [book.title, book.author, ...(book.tags || []), book.seriesName, book.format]
          .join(' ')
          .toLowerCase()
          .includes(query)
      );
    }
    return sortBooks(list);
  }

  function filteredPublicBooks() {
    const query = state.query.trim().toLowerCase();
    let list = state.publicBooks.filter((book) => book && book.id);
    if (query) {
      list = list.filter((book) => `${book.title || ''} ${book.author || ''}`.toLowerCase().includes(query));
    }
    return sortBooks(list);
  }

  function sortBooks(list) {
    const copy = list.slice();
    if (state.sort === 'title') {
      copy.sort(compareBooksBySeriesTitle);
      return copy;
    }
    if (state.sort === 'read') {
      copy.sort(
        (a, b) =>
          Number(b.lastReadAt || b.progress?.updatedAt || 0) - Number(a.lastReadAt || a.progress?.updatedAt || 0)
      );
      return copy;
    }
    copy.sort((a, b) => Number(b.addedAt || 0) - Number(a.addedAt || 0));
    return copy;
  }

  function render() {
    const localCount = state.books.length;
    const publicCount = state.publicBooks.length;
    const seriesCount = state.series.length;
    const selectedCount = state.selected.size;
    const volumeProgress = (series) => {
      const percents = {};
      for (const book of seriesVolumeBooks(series)) percents[book.id] = book.progress?.percent || 0;
      const totalChapters = seriesVolumeBooks(series).reduce((sum, book) => sum + (book.chapterCount || 0), 0);
      const totalChars = seriesVolumeBooks(series).reduce((sum, book) => sum + (book.chars || 0), 0);
      const weighted = globalProgressFromVolumes(
        {
          volumes: series.bookIds.map((bookId) => {
            const book = localBookById(bookId);
            return {
              bookId,
              chars: book?.chars || 0,
              chapterCount: book?.chapterCount || 0,
            };
          }),
          totalChars,
        },
        percents
      );
      return { percent: weighted.percent, totalChapters };
    };

    const rowsHtml = (list, source) =>
      list
        .map((book) => {
          const selected = state.selected.has(book.id);
          const cover = source === 'local' ? state.covers.get(book.id) : book.coverUrl || '';
          const tags = (book.tags || []).slice(0, 3);
          const percent = Number(book.progress?.percent) || 0;
          const remoteOnly = book.fileMissing;
          return `
            <article class="wkl-row${selected ? ' is-selected' : ''}"
              data-act="${state.mergeMode && source === 'local' ? 'toggle-select' : 'open-book'}" data-id="${esc(book.id)}" data-source="${source}">
              ${
                state.mergeMode && source === 'local'
                  ? `<span class="wkl-row__check${selected ? ' is-on' : ''}">${selected ? '✓' : ''}</span>`
                  : ''
              }
              <span class="wkl-cover">${
                cover
                  ? `<img src="${esc(cover)}" alt="" loading="lazy">`
                  : `<span class="wkl-cover__letter">${esc(String(book.title || '书')[0] || '书')}</span>`
              }</span>
              <div class="wkl-row__copy">
                <div class="wkl-row__title">
                  <strong>${esc(book.title || '未命名书籍')}</strong>
                  <span class="wkl-badge wkl-badge--${source === 'local' ? 'local' : 'public'}">${source === 'local' ? '本机' : '公共'}</span>
                  ${remoteOnly ? `<span class="wkl-badge wkl-badge--remote">仅元数据</span>` : ''}
                </div>
                <div class="wkl-row__meta">
                  <span>${esc(book.author || '佚名')}</span>
                  <span>${esc(String(book.format || '').toUpperCase() || '书籍')}${book.chapterCount ? ` · ${book.chapterCount} 章` : ''}</span>
                  ${source === 'local' && percent > 0 ? `<span>已读 ${formatPercent(percent)}</span>` : ''}
                  ${source === 'local' ? `<span>${formatDate(book.addedAt)}</span>` : ''}
                </div>
                ${tags.length ? `<div class="wkl-row__tags">${tags.map((tag) => `<span class="wkl-tag">${esc(tag)}</span>`).join('')}</div>` : ''}
                ${source === 'local' && percent > 0 ? `<div class="wkl-progress"><i style="width:${formatPercent(percent)}"></i></div>` : ''}
              </div>
              ${
                state.mergeMode && source === 'local'
                  ? ''
                  : `<div class="wkl-row__acts">
                       ${source === 'local' ? `<button class="wkl-btn wkl-btn--icon" data-act="read-book" data-id="${esc(book.id)}" aria-label="开始阅读">阅读</button>` : ''}
                       <button class="wkl-btn wkl-btn--icon" data-act="toc" data-id="${esc(book.id)}" data-source="${source}" aria-label="查看目录">目录</button>
                       ${
                         source === 'local'
                           ? `<button class="wkl-btn wkl-btn--icon" data-act="edit-book" data-id="${esc(book.id)}" aria-label="编辑书籍">编辑</button>`
                           : ''
                       }
                     </div>`
              }
            </article>`;
        })
        .join('');

    const gridHtml = (list, source) =>
      `<div class="wkl-grid">${list
        .map((book) => {
          const cover = source === 'local' ? state.covers.get(book.id) : book.coverUrl || '';
          return `
            <div class="wkl-tile" data-act="${state.mergeMode && source === 'local' ? 'toggle-select' : 'open-book'}" data-id="${esc(book.id)}" data-source="${source}">
              <span class="wkl-cover${state.selected.has(book.id) ? ' is-selected' : ''}">
                ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy">` : `<span class="wkl-cover__letter">${esc(String(book.title || '书')[0] || '书')}</span>`}
              </span>
              <span class="wkl-tile__title">${esc(book.title || '未命名书籍')}</span>
              <span class="wkl-tile__meta"><span class="wkl-badge wkl-badge--${source === 'local' ? 'local' : 'public'}">${source === 'local' ? '本机' : '公共'}</span><span>${esc(book.author || '')}</span></span>
            </div>`;
        })
        .join('')}</div>`;

    const seriesHtml = state.series
      .map((series) => {
        const volumes = seriesVolumeBooks(series);
        const info = volumeProgress(series);
        return `
          <div class="wkl-series__card" data-series-id="${esc(series.id)}">
            <div class="wkl-series__head">
              <div style="min-width:0">
                <span class="wkl-code">MERGED / ${volumes.length} VOLUMES · ${info.totalChapters} CHAPTERS</span>
                <h4>${esc(series.name)}</h4>
                <div class="wkl-row__meta" style="margin-top:4px;">
                  <span>${volumes.map((book) => esc(book.author || '')).filter(Boolean)[0] || '未知作者'}</span>
                  <span>合订本进度 ${formatPercent(info.percent)}</span>
                </div>
                <div class="wkl-progress" style="max-width:220px;"><i style="width:${formatPercent(info.percent)}"></i></div>
              </div>
              <div class="wkl-row__acts">
                <button class="wkl-btn wkl-btn--primary" data-act="read-series" data-series-id="${esc(series.id)}">阅读</button>
                <button class="wkl-btn" data-act="series-toc" data-series-id="${esc(series.id)}">目录</button>
                <button class="wkl-btn" data-act="edit-series" data-series-id="${esc(series.id)}">管理分卷</button>
              </div>
            </div>
            <div class="wkl-series__vols">
              ${volumes
                .map(
                  (book, index) =>
                    `<button class="wkl-volchip" data-act="edit-book" data-id="${esc(book.id)}" title="编辑本卷"><span>${String(index + 1).padStart(2, '0')}</span><b>${esc(
                      series.volumes?.[index]?.title || book.volumeLabel || book.title
                    )}</b><span>${formatPercent(book.progress?.percent || 0)}</span></button>`
                )
                .join('')}
            </div>
          </div>`;
      })
      .join('');

    const mergeBar = state.mergeMode
      ? `<div class="wkl-tools" style="border-top:1px dashed var(--wkl-line);padding-top:10px;margin-top:4px;">
           <span class="wkl-code" style="flex:1;">批量整理 · 已选 ${selectedCount} 本</span>
           <button class="wkl-btn" data-act="select-all-local">${selectedCount >= localCount && localCount > 0 ? '取消全选' : '全选'}</button>
           <button class="wkl-btn" data-act="merge-selected" ${selectedCount >= 2 ? '' : 'disabled'}>合订</button>
           <button class="wkl-btn wkl-btn--danger" data-act="delete-selected" ${selectedCount >= 1 ? '' : 'disabled'}>删除所选</button>
           <button class="wkl-btn" data-act="exit-merge">完成</button>
         </div>`
      : '';

    const buildResultsHtml = () => {
      const localList = filteredLocalBooks();
      const publicList = state.filter === 'local' ? [] : filteredPublicBooks();
      const showLocal = state.filter !== 'public';
      const showPublic = state.filter !== 'local' && publicList.length > 0;
      const hasQuery = Boolean(state.query && state.query.trim());
      const noMatchHtml = `<div class="wkl-empty"><span class="wkl-code">LOCAL / NO MATCH</span><h3>没有匹配的书籍</h3><p>换个书名、作者或标签关键词试试。</p></div>`;
      const seriesBlock = state.series.length ? `<div class="wkl-series">${seriesHtml}</div>` : '';
      let listBlock = '';
      if (state.loading) {
        listBlock = `<div class="wkl-busy"><span class="wkl-spinner"></span><span>正在读取本机书库…</span></div>`;
      } else if ((showLocal && (localList.length || !state.series.length)) || showPublic) {
        const localPart = showLocal
          ? localList.length
            ? state.view === 'grid'
              ? gridHtml(localList, 'local')
              : `<div class="wkl-list">${rowsHtml(localList, 'local')}</div>`
            : hasQuery && !showPublic
              ? noMatchHtml
              : localCount || (showPublic && publicList.length)
                ? ''
                : emptyHtml()
          : '';
        const publicPart = showPublic
          ? `<div class="wkl-section"><span>PUBLIC / 公共书库</span><i></i></div>${state.view === 'grid' ? gridHtml(publicList, 'public') : `<div class="wkl-list">${rowsHtml(publicList, 'public')}</div>`}`
          : '';
        listBlock = `${localPart}${publicPart}`;
      } else {
        listBlock = hasQuery ? noMatchHtml : emptyHtml();
      }
      return `${seriesBlock}${listBlock}`;
    };

    root.innerHTML = `
      <div class="wkl-head" style="padding-top:16px;">
        <div class="wkl-head__copy">
          <span class="wkl-code">LOCAL / LIBRARY</span>
          <h2 class="wkl-title">本地书库</h2>
        </div>
        <div class="wkl-row__acts">
          <button class="wkl-btn wkl-btn--primary" data-act="open-import">＋ 导入</button>
          <button class="wkl-btn wkl-btn--icon" data-act="toggle-search" aria-label="筛选搜索" title="筛选搜索"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg></button>
          <button class="wkl-btn wkl-btn--icon" data-act="toggle-view" aria-label="切换视图">${state.view === 'list' ? '宫格' : '列表'}</button>
          <button class="wkl-btn" data-act="open-more">整理</button>
        </div>
      </div>
      ${
        state.error
          ? `<div class="wkl-error" role="alert">本地书库暂不可用：${esc(state.error)}<br>请确认浏览器允许本站使用 IndexedDB（隐私模式可能禁用）。</div>`
          : ''
      }
      ${
        state.searchOpen || state.query
          ? `<div class="wkl-search">
        <input type="search" id="wklSearch" placeholder="搜索本地书名、作者或标签…" value="${esc(state.query)}" autocomplete="off" aria-label="搜索本地书籍">
      </div>`
          : ''
      }
      <div class="wkl-tools">
        <div class="wkl-seg" role="tablist" aria-label="来源筛选">
          <button class="${state.filter !== 'public' ? 'is-on' : ''}" data-act="filter" data-value="local">本机 ${localCount}</button>
          <button class="${state.filter === 'public' ? 'is-on' : ''}" data-act="filter" data-value="public" ${publicCount ? '' : 'disabled'}>公共 ${publicCount}</button>
        </div>
        <div class="wkl-seg" role="tablist" aria-label="排序">
          <button class="${state.sort === 'title' ? 'is-on' : ''}" data-act="sort" data-value="title">书名</button>
          <button class="${state.sort === 'added' ? 'is-on' : ''}" data-act="sort" data-value="added">最近导入</button>
          <button class="${state.sort === 'read' ? 'is-on' : ''}" data-act="sort" data-value="read">最近阅读</button>
        </div>
      </div>
      ${state.busyText ? `<div class="wkl-busy"><span class="wkl-spinner"></span><span>${esc(state.busyText)}</span><span class="wkl-tools__spacer"></span><span>${formatPercent(state.progress)}</span></div><div class="wkl-bar" style="margin:0 16px 8px;"><i style="width:${formatPercent(state.progress)}"></i></div>` : ''}
      ${mergeBar}
      <div class="wkl-results" data-wkl-results>${buildResultsHtml()}</div>

    `;
    hydrateArchiveIcons(root);
    const search = root.querySelector('#wklSearch');
    if (search) {
      let isComposing = false;
      let dualRefreshTimer = 0;
      const updateSearchResults = () => {
        state.query = search.value;
        const resultsEl = root.querySelector('[data-wkl-results]');
        if (resultsEl) {
          resultsEl.innerHTML = buildResultsHtml();
          hydrateArchiveIcons(resultsEl);
          bindActions();
        }
        if (dualRefreshTimer) clearTimeout(dualRefreshTimer);
        dualRefreshTimer = setTimeout(() => {
          dualRefreshTimer = 0;
          if (!state.loading && typeof window !== 'undefined') {
            window.wkLocalDual3d?.refresh?.();
          }
        }, 160);
      };
      search.addEventListener('compositionstart', () => {
        isComposing = true;
      });
      search.addEventListener('compositionend', () => {
        isComposing = false;
        updateSearchResults();
      });
      search.addEventListener('input', (event) => {
        if (isComposing || event.isComposing) return;
        updateSearchResults();
      });
    }
    bindActions();
    if (!state.loading && typeof window !== 'undefined') {
      window.wkLocalDual3d?.refresh?.();
    }
  }

  function emptyHtml() {
    return `<div class="wkl-empty">
        <span class="wkl-code">LOCAL / EMPTY</span>
        <h3>还没有本地书籍</h3>
        <p>导入一本 EPUB / TXT / PDF，它只会保存在这台设备。<br>普通读者无需管理员权限。</p>
        <button class="wkl-btn wkl-btn--primary" data-act="open-import">导入第一本书</button>
      </div>`;
  }

  /* ---------------------------- 事件绑定 ---------------------------- */

  function bindActions() {
    root.querySelectorAll('[data-act]').forEach((el) => {
      if (el.dataset.bound === '1') return;
      el.dataset.bound = '1';
      el.addEventListener('click', (event) => {
        const act = el.dataset.act;
        if (!act) return;
        // 行内按钮不要触发整行的 open-book
        if (event.currentTarget !== event.target.closest('[data-act]')) return;
        event.stopPropagation();
        haptics.play('selection');
        handleAction(act, el).catch((error) => showToast(ctx, error?.message || String(error)));
      });
    });
  }

  async function handleAction(act, el) {
    const id = el.dataset.id || '';
    const source = el.dataset.source || 'local';
    switch (act) {
      case 'filter':
        state.filter = el.dataset.value === 'public' ? 'public' : 'local';
        render();
        return;
      case 'sort':
        state.sort = el.dataset.value || 'added';
        render();
        return;
      case 'toggle-view':
        state.view = state.view === 'list' ? 'grid' : 'list';
        render();
        return;
      case 'toggle-merge':
        state.mergeMode = true;
        state.selected.clear();
        render();
        return;
      case 'exit-merge':
        state.mergeMode = false;
        state.selected.clear();
        render();
        return;
      case 'toggle-select': {
        const bookId = el.dataset.id;
        if (!bookId) return;
        if (state.selected.has(bookId)) state.selected.delete(bookId);
        else state.selected.add(bookId);
        render();
        return;
      }
      case 'toggle-search':
        state.searchOpen = !state.searchOpen;
        if (!state.searchOpen) state.query = '';
        render();
        if (state.searchOpen) root.querySelector('#wklSearch')?.focus();
        return;
      case 'select-all-local': {
        const ids = state.books.map((b) => b.id);
        if (state.selected.size >= ids.length && ids.length > 0) state.selected.clear();
        else ids.forEach((bid) => state.selected.add(bid));
        render();
        return;
      }
      case 'delete-selected': {
        const ids = [...state.selected];
        if (!ids.length) return;
        const ok = await openConfirm({
          title: '批量移除本机书籍',
          message: `确定从本机移除已选的 ${ids.length} 本书籍吗？正文、封面与本机阅读进度将一并清除且无法恢复。`,
          confirmLabel: '确认移除',
          danger: true,
        });
        if (!ok) return;
        for (const bid of ids) {
          await localDB.deleteBook(bid);
        }
        state.selected.clear();
        state.mergeMode = false;
        showToast(ctx, `已从本机移除 ${ids.length} 本书籍`);
        await refresh();
        return;
      }
      case 'merge-selected':
        await openMergeDialog([...state.selected]);
        return;
      case 'open-import':
        openImport();
        return;
      case 'open-more':
        openMoreMenu();
        return;
      case 'open-book':
        if (source === 'public') {
          const coverEl = el.querySelector('.wkl-cover img') || el.querySelector('.wkl-cover') || null;
          if (typeof ctx.onOpenBook === 'function') ctx.onOpenBook({ id, source: 'public', coverEl }, 'public');
          else if (typeof window.wkOpenDetail === 'function') window.wkOpenDetail(id, coverEl);
          else showToast(ctx, '公共书籍详情入口尚未就绪');
          return;
        }
        await openBookSheet(localBookById(id));
        return;
      case 'read-book': {
        const outcome = await openReader(id);
        if (!outcome.ok) showToast(ctx, outcome.message);
        return;
      }
      case 'read-series': {
        const series = state.series.find((item) => String(item.id) === String(el.dataset.seriesId));
        const outcome = series ? await openSeriesReader(series) : { ok: false, message: '合订本不存在' };
        if (!outcome.ok) showToast(ctx, outcome.message);
        return;
      }
      case 'toc':
        if (source === 'public') {
          if (typeof ctx.onOpenBook === 'function') ctx.onOpenBook({ id, source: 'public' }, 'public');
          else if (typeof window.wkOpenDetail === 'function') window.wkOpenDetail(id);
          return;
        }
        await openToc(localBookById(id));
        return;
      case 'edit-book':
        await openEditorById(id);
        return;
      case 'edit-series': {
        const series = state.series.find((item) => item.id === el.dataset.seriesId);
        if (series) openSeriesEditor(series);
        return;
      }
      case 'series-toc': {
        const series = state.series.find((item) => item.id === el.dataset.seriesId);
        if (series) await openSeriesToc(series);
        return;
      }
      case 'delete-book':
        await deleteBookFlow(id);
        return;
      default:
        return;
    }
  }

  /* ---------------------------- 菜单 / 导入 ---------------------------- */

  function openBatchOrganizePage() {
    document.querySelectorAll('.wkl-batch-page').forEach((n) => n.remove());
    const overlay = document.createElement('div');
    overlay.className = 'wkl-batch-page';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', '批量整理');
    let q = '';
    const picked = new Set();

    const draw = () => {
      const term = q.trim().toLowerCase();
      const list = state.books.filter((b) => {
        if (!term) return true;
        return `${b.title || ''} ${b.author || ''} ${(b.tags || []).join(' ')}`.toLowerCase().includes(term);
      });
      const allPicked = list.length > 0 && list.every((b) => picked.has(b.id));
      overlay.innerHTML = `
        <div class="wkl-batch-head">
          <button type="button" class="wkl-batch-back" data-bact="close" aria-label="返回"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg></button>
          <div class="wkl-batch-head__mid">
            <h3>批量整理</h3>
            <span>LOCAL / ORGANIZE</span>
          </div>
          <button type="button" class="wkl-batch-all" data-bact="all">${allPicked ? '取消全选' : '全选'}</button>
        </div>
        <div class="wkl-batch-search">
          <span aria-hidden="true" style="opacity:.6;display:inline-flex;"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg></span>
          <input type="search" id="wklBatchSearch" placeholder="搜索本地书名、作者" value="${esc(q)}" autocomplete="off">
        </div>
        <div class="wkl-batch-meta">${list.length} 本 · 已选 ${picked.size} 本</div>
        <div class="wkl-batch-body">
          ${
            list.length
              ? list
                  .map((b) => {
                    const on = picked.has(b.id);
                    const cover = state.covers.get(b.id);
                    return `<div class="wkl-batch-item ${on ? 'is-on' : ''}" data-bact="toggle" data-id="${esc(b.id)}">
                      <div class="wkl-cover">${cover ? `<img src="${cover}" alt="">` : `<span class="wkl-cover__letter">${esc((b.title || '书').slice(0, 1))}</span>`}</div>
                      <div class="wkl-row__copy">
                        <div class="wkl-row__title"><strong>${esc(b.title || '未命名')}</strong></div>
                        <div class="wkl-row__meta"><span>${esc(b.author || '未知作者')}</span><span>${esc((b.tags && b.tags[0]) || '未分类')}</span></div>
                      </div>
                      <span class="wkl-batch-radio">${on ? '✓' : ''}</span>
                    </div>`;
                  })
                  .join('')
              : `<div class="wkl-empty"><h3>暂无可整理的本机书籍</h3><p>先从「导入书籍」添加 EPUB / TXT / PDF 到本机书库。</p></div>`
          }
        </div>
        <div class="wkl-batch-foot">
          <button type="button" data-bact="merge" ${picked.size >= 2 ? '' : 'disabled'}>合并分卷 (${picked.size})</button>
          <button type="button" class="is-danger" data-bact="delete" ${picked.size >= 1 ? '' : 'disabled'}>删除所选书籍</button>
        </div>
      `;
      const input = overlay.querySelector('#wklBatchSearch');
      input?.addEventListener('input', () => {
        q = input.value;
        draw();
        const next = overlay.querySelector('#wklBatchSearch');
        if (next) {
          next.focus();
          try {
            next.setSelectionRange(q.length, q.length);
          } catch {}
        }
      });
      overlay.querySelectorAll('[data-bact]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const bact = btn.dataset.bact;
          haptics.play('selection');
          if (bact === 'close') {
            overlay.remove();
            return;
          }
          if (bact === 'all') {
            if (allPicked) list.forEach((b) => picked.delete(b.id));
            else list.forEach((b) => picked.add(b.id));
            draw();
            return;
          }
          if (bact === 'toggle') {
            const bid = btn.dataset.id;
            if (picked.has(bid)) picked.delete(bid);
            else picked.add(bid);
            draw();
            return;
          }
          if (bact === 'merge') {
            const ids = [...picked];
            overlay.remove();
            await openMergeDialog(ids);
            return;
          }
          if (bact === 'delete') {
            const ids = [...picked];
            if (!ids.length) return;
            for (const bid of ids) await localDB.deleteBook(bid);
            showToast(ctx, `已删除 ${ids.length} 本本地书籍`);
            overlay.remove();
            await refresh();
          }
        });
      });
    };
    document.body.appendChild(overlay);
    draw();
  }

  function openMoreMenu() {
    const body = `
      <div class="wkl-checkrow" data-nav="batch-organize"><div><b>批量整理（合订 / 批量删除）</b><small>多选本机书籍进行合订成分卷系列或批量移除</small></div></div>
      <div class="wkl-checkrow" data-nav="import-settings"><div><b>导入与目录设置</b><small>TXT 编码、章节/分卷正则、缺标题处理、实时预览</small></div></div>
      <div class="wkl-checkrow" data-nav="review"><div><b>导入审查与问题</b><small>最近一次导入结果、同系列合并建议、失败文件</small></div></div>
      <div class="wkl-checkrow" data-nav="maintenance"><div><b>维护与修复</b><small>重算排版索引、重建缺失封面、清理孤立存储碎片</small></div></div>
      <div class="wkl-checkrow" data-nav="json"><div><b>导出本地书库元数据</b><small>只导出书名/作者/标签/系列与进度，不含正文与文件</small></div></div>
    `;
    openModal({
      title: '更多操作',
      code: 'LOCAL / TOOLS',
      body,
      onMount: (sheet) => {
        sheet.querySelector('[data-nav="batch-organize"]')?.addEventListener('click', () => {
          closeModal();
          state.mergeMode = true;
          state.selected.clear();
          render();
        });
        sheet.querySelector('[data-nav="import-settings"]')?.addEventListener('click', () => {
          closeModal();
          openImportSettings();
        });
        sheet.querySelector('[data-nav="review"]')?.addEventListener('click', () => {
          closeModal();
          openLastReview();
        });
        sheet.querySelector('[data-nav="maintenance"]')?.addEventListener('click', () => {
          closeModal();
          openMaintenance();
        });
        sheet.querySelector('[data-nav="json"]')?.addEventListener('click', () => {
          closeModal();
          exportMetadata();
        });
      },
    });
  }

  function openImport() {
    runImportFromPicker({ sheet: null, options: readImportOptions() });
  }

  async function runImportFromPicker({ sheet, options }) {
    let files = [];
    if (options.storageMode === 'link' && typeof window.showOpenFilePicker === 'function') {
      try {
        const handles = await window.showOpenFilePicker({
          multiple: true,
          types: [
            {
              description: '电子书',
              accept: {
                'application/epub+zip': ['.epub'],
                'text/plain': ['.txt', '.md'],
                'application/pdf': ['.pdf'],
              },
            },
          ],
        });
        files = await Promise.all(
          handles.map(async (handle) => {
            const file = await handle.getFile();
            try {
              Object.defineProperty(file, '__wkHandle', { value: handle, configurable: true });
            } catch {
              /* 无法附加句柄时按复制处理 */
            }
            return file;
          })
        );
      } catch (error) {
        if (error?.name === 'AbortError') return;
        showToast(ctx, `${error?.message || error}；改为文件选择`);
      }
    }
    if (!files.length) {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.accept = '.epub,.txt,.md,.markdown,.pdf,application/epub+zip,text/plain,application/pdf';
      input.style.display = 'none';
      document.body.appendChild(input);
      const picked = await new Promise((resolve) => {
        let settled = false;
        const finish = (files) => {
          if (settled) return;
          settled = true;
          resolve(files);
        };
        input.addEventListener('change', () => finish([...(input.files || [])]), { once: true });
        input.addEventListener('cancel', () => finish([]), { once: true });
        input.click();
      });
      input.remove();
      files = picked;
    }
    if (!files.length) return;
    if (!sheet) {
      try {
        const result = await runImportWithProgress('正在导入书籍', async (onProgress) => {
          return await localDB.importFiles(files, { options: readImportOptions(), onProgress });
        });
        const okCount = result?.added?.length || 0;
        const failCount = result?.failures?.length || 0;
        const msg = failCount ? `已导入 ${okCount} 本，失败 ${failCount} 个` : `已导入 ${okCount} 本书籍`;
        showToast(ctx, msg);
      } catch (error) {
        showToast(ctx, '导入失败：' + (error?.message || String(error)));
      }
      return;
    }
    const progressEl = sheet.querySelector('#wklImportProgress');
    const resultEl = sheet.querySelector('#wklImportResult');
    const setProgress = (detail) => {
      if (!progressEl) return;
      progressEl.textContent = `${detail.stage === 'reading' ? '读取' : '解析'} ${detail.index + 1}/${detail.total} · ${detail.name || ''}`;
    };
    if (resultEl) {
      resultEl.innerHTML = `<div class="wkl-busy"><span class="wkl-spinner"></span><span>正在导入 ${files.length} 个文件…</span></div>`;
    }
    try {
      const result = await localDB.importFiles(files, { options: readImportOptions(), onProgress: setProgress });
      if (resultEl) {
        resultEl.innerHTML = `<p class="wkl-row__meta">完成：成功 ${result.added.length} 本，失败 ${result.failures.length} 个。</p>`;
      }
      closeModal();
      await refresh();
      openReview(result);
    } catch (error) {
      if (resultEl) resultEl.innerHTML = `<div class="wkl-error">${esc(error?.message || String(error))}</div>`;
    }
  }

  async function runImportWithProgress(label, task) {
    state.busyText = label;
    state.progress = 0;
    render();
    try {
      const result = await task((detail) => {
        if (!detail?.total) return;
        state.progress = Math.max(0, Math.min(1, (detail.index || 0) / detail.total));
        state.busyText = `${label} ${Math.min((detail.index || 0) + 1, detail.total)}/${detail.total}`;
        render();
      });
      return result;
    } finally {
      state.busyText = '';
      state.progress = 0;
      await refresh();
    }
  }

  /**
   * FIX-P1-04：本地导入「从网盘 / S3 导入」不再是空跳。
   * 旧实现打开 settings-pages 里不存在的 'settings/cloud-s3' 路由，函数直接返回 false，
   * 界面毫无反应（死链）。现在直接打开 cloud-ui 的真实 S3 浏览面板（section: s3-list）：
   *  - 已配置 Endpoint/Bucket/AK/SK 时自动触发一次真实 /api/cloud/s3/list；
   *  - 未配置时给出明确的「配置缺失」提示，而不是 href="#" 式空跳；
   *  - 面板加载失败时退回设置中心并说明入口路径。
   */
  function openCloudImport() {
    const cloud = typeof window !== 'undefined' ? window.wkCloudUI : null;
    let opened = false;
    if (cloud && typeof cloud.open === 'function') {
      try {
        opened = cloud.open({ section: 's3-list' }) !== false;
      } catch (error) {
        window.__wkCloudImportError = String(error?.message || error);
      }
    }
    if (opened) {
      window.__wkCloudImport = { source: 'local-import', opened: true, at: Date.now() };
      // 等面板挂载后：配置齐全就真实调用 list；缺配置就明确提示缺什么。
      setTimeout(() => {
        const panel = document.querySelector('#subpageHost .wk-cloud-page');
        if (!panel) return;
        const value = (field) => String(panel.querySelector(`[data-cloud-field="${field}"]`)?.value || '').trim();
        const missing = [];
        if (!value('s3Endpoint')) missing.push('Endpoint');
        if (!value('s3Bucket')) missing.push('Bucket');
        if (!value('s3Ak')) missing.push('AccessKey');
        if (!value('s3Sk')) missing.push('SecretKey');
        if (missing.length) {
          showToast(
            ctx,
            `S3 尚未配置（缺 ${missing.join(' / ')}）：请在 云同步 → S3 对象存储 填写后点「浏览对象」`,
            5200
          );
          return;
        }
        const listBtn = panel.querySelector('[data-cloud-action="s3-list"]');
        if (listBtn) {
          showToast(ctx, '正在调用 S3 list 读取对象…', 1600);
          listBtn.click();
        }
      }, 160);
      return;
    }
    if (typeof window.wkSettingsPages?.open === 'function') {
      try {
        if (window.wkSettingsPages.open('settings') !== false) {
          showToast(ctx, '云同步面板未就绪：请打开 设置 → 云同步 → S3 对象存储', 4200);
          window.__wkCloudImport = { source: 'local-import', opened: false, fallback: 'settings-hub', at: Date.now() };
          return;
        }
      } catch {}
    }
    showToast(ctx, '云同步面板不可用：请打开 设置 → 云同步 → S3 对象存储', 4200);
    window.__wkCloudImport = { source: 'local-import', opened: false, error: 'cloud-ui-unavailable', at: Date.now() };
  }

  /* ---------------------------- 导入审查 ---------------------------- */

  let lastReview = null;

  function mergeSuggestions(addedBooks) {
    const inSeries = new Set(state.series.flatMap((series) => series.bookIds.map(String)));
    const candidates = [...state.books.filter((book) => !inSeries.has(book.id)), ...addedBooks].filter(
      (book, index, list) => list.findIndex((item) => item.id === book.id) === index
    );
    const groups = new Map();
    for (const book of candidates) {
      const parsed = parseVolume(book.title);
      if (!parsed.matched) continue;
      const author = String(book.author || '').trim();
      const key = `${author}||${parsed.prefix}`;
      const group = groups.get(key) || { title: parsed.prefix, author, books: [] };
      group.books.push(book);
      groups.set(key, group);
    }
    return [...groups.values()]
      .filter((group) => group.books.length >= 2)
      .sort((a, b) => b.books.length - a.books.length || a.title.localeCompare(b.title, 'zh-CN'));
  }

  function openReview(result) {
    lastReview = { ...result, at: Date.now() };
    const suggestions = mergeSuggestions(result.added || []);
    const failureHtml = (result.failures || [])
      .map(
        (failure) =>
          `<div class="wkl-issue"><span class="wkl-issue__code">FAIL</span><div class="wkl-issue__msg"><b>${esc(failure.name)}</b><br>${esc(failure.error)}</div></div>`
      )
      .join('');
    const notices = (result.notices || []).slice(0, 12);
    const noticeHtml = notices
      .map(
        (notice) =>
          `<div class="wkl-issue"><span class="wkl-issue__code">${esc(notice.code || 'NOTE')}</span><div class="wkl-issue__msg">${esc(notice.message)}${notice.fileName ? `<br><span style="color:var(--wkl-muted)">${esc(notice.fileName)}</span>` : ''}</div></div>`
      )
      .join('');
    const body = `
      <p class="wkl-row__meta">成功导入 <b>${result.added?.length || 0}</b> 本 · 失败 <b>${result.failures?.length || 0}</b> 个 · 提示 <b>${notices.length}</b> 条</p>
      ${
        suggestions.length
          ? `<div class="wkl-section"><span>同系列分卷 / MERGE SUGGESTIONS</span><i></i></div>
             ${suggestions
               .map(
                 (group, index) => `
                 <div class="wkl-checkrow"><input type="checkbox" data-suggestion="${index}" checked><div><b>${esc(group.title)}</b> · ${esc(group.author || '未知作者')}<small>${group.books.map((book) => esc(book.title)).join(' / ')}</small></div></div>`
               )
               .join('')}
             <button class="wkl-btn wkl-btn--primary" data-act="apply-suggestions">合并勾选的分卷</button>`
          : `<p class="wkl-row__meta">未检测到同作者同系列的其它分卷，可稍后在书库中手动合订。</p>`
      }
      ${failureHtml ? `<div class="wkl-section"><span>未导入的文件 / FAILURES</span><i></i></div>${failureHtml}<button class="wkl-btn" data-act="retry-import">调整导入设置并重试</button>` : ''}
      ${noticeHtml ? `<div class="wkl-section"><span>已导入 · 需要了解 / NOTICES</span><i></i></div>${noticeHtml}` : ''}
      <div class="wkl-section"><span>下一步 / NEXT</span><i></i></div>
      <p class="wkl-row__meta">合并会创建独立合订本实体，各卷进度与文件保持不变；打开“管理分卷”可改名、排序、追加或拆散。</p>
    `;
    openModal({
      title: '导入完成',
      code: 'LOCAL / IMPORT REVIEW',
      body,
      onMount: (sheet) => {
        sheet.querySelector('[data-act="apply-suggestions"]')?.addEventListener('click', async () => {
          const checked = [...sheet.querySelectorAll('[data-suggestion]:checked')].map(
            (el) => suggestions[Number(el.dataset.suggestion)]
          );
          if (!checked.length) {
            showToast(ctx, '请先勾选要合并的分卷');
            return;
          }
          const seriesList = getSeries().slice();
          for (const group of checked) {
            if (group.books.length < 2) continue;
            const definition = createSeriesDefinition({
              name: group.title,
              bookIds: group.books.map((book) => book.id),
              volumes: group.books.map((book, index) => ({
                bookId: book.id,
                title: book.volumeLabel || book.title,
                order: index,
              })),
            });
            if (definition) seriesList.push(definition);
            for (const book of group.books) {
              await localDB.updateBook(book.id, {
                seriesName: definition.name,
                volumeLabel: book.volumeLabel || book.title,
              });
            }
          }
          saveSeries(seriesList);
          closeModal();
          await refresh();
          showToast(ctx, `已合并 ${checked.length} 组合订本`);
        });
        sheet.querySelector('[data-act="retry-import"]')?.addEventListener('click', () => {
          closeModal();
          openImportSettings();
        });
      },
    });
  }

  function openLastReview() {
    if (!lastReview) {
      showToast(ctx, '本次会话还没有导入记录');
      return;
    }
    openReview(lastReview);
  }

  /* ---------------------------- 书目编辑 ---------------------------- */

  async function openEditorById(id) {
    const book = localBookById(id);
    if (!book) {
      showToast(ctx, '书籍不存在或已被删除');
      return;
    }
    openEditor(book);
  }

  async function openEditor(book) {
    const allTags = [...new Set(state.books.flatMap((item) => item.tags || []))].slice(0, 24);
    let tags = [...(book.tags || [])];
    let pendingCover = null;
    let coverPreview = state.covers.get(book.id) || '';
    const body = `
      <div class="wkl-coverpick">
        <span class="wkl-cover" id="wklEditCover">${coverPreview ? `<img src="${esc(coverPreview)}" alt="">` : `<span class="wkl-cover__letter">${esc(String(book.title || '书')[0] || '书')}</span>`}</span>
        <div class="wkl-coverpick__acts">
          <button class="wkl-btn" data-act="pick-cover">更换封面</button>
          ${book.hasCover ? `<button class="wkl-btn" data-act="remove-cover">恢复默认</button>` : ''}
          <span class="wkl-row__meta" style="flex-basis:100%;">支持 JPG / PNG / WebP，≤ 8 MiB</span>
        </div>
      </div>
      <label class="wkl-field"><span>书名</span><input class="wkl-input" id="wklEditTitle" value="${esc(book.title)}" maxlength="300"></label>
      <label class="wkl-field"><span>作者</span><input class="wkl-input" id="wklEditAuthor" value="${esc(book.author)}" maxlength="120"></label>
      <label class="wkl-field"><span>简介</span><textarea class="wkl-textarea" id="wklEditDesc" maxlength="4000">${esc(book.description || '')}</textarea></label>
      <div class="wkl-field"><span>标签（点选已有 / 自定义添加）</span>
        <div class="wkl-chips" id="wklEditTags">${tags.map((tag) => `<button class="wkl-chip is-on" data-tag="${esc(tag)}">${esc(tag)} ×</button>`).join('')}</div>
        <div class="wkl-inline" style="margin-top:6px;"><input class="wkl-input" id="wklTagInput" placeholder="输入新标签，回车添加" maxlength="30"><button class="wkl-btn" data-act="add-tag">添加</button></div>
        <div class="wkl-chips" id="wklTagCloud" style="margin-top:6px;">${allTags
          .filter((tag) => !tags.includes(tag))
          .map((tag) => `<button class="wkl-chip" data-tag-add="${esc(tag)}">${esc(tag)}</button>`)
          .join('')}</div>
      </div>
      <div class="wkl-inline">
        <label class="wkl-field" style="flex:1;"><span>系列名（可选）</span><input class="wkl-input" id="wklEditSeries" value="${esc(book.seriesName || '')}" maxlength="120" placeholder="如：魔法禁书目录"></label>
        <label class="wkl-field" style="flex:0 0 120px;"><span>卷名</span><input class="wkl-input" id="wklEditVolume" value="${esc(book.volumeLabel || '')}" maxlength="40" placeholder="第 1 卷"></label>
      </div>
      <div class="wkl-section"><span>本地管理 / LOCAL</span><i></i></div>
      <div class="wkl-inline">
        <button class="wkl-btn" data-act="open-issues">导入问题</button>
        <button class="wkl-btn" data-act="open-series">${book.seriesName ? '管理分卷' : '合并分卷'}</button>
        <span class="wkl-tools__spacer"></span>
        <button class="wkl-btn wkl-btn--danger" data-act="delete">删除本书</button>
      </div>
      <p class="wkl-row__meta" style="margin-top:10px;">文件：${esc(book.fileName || '无')} · ${formatBytes(book.fileSize)} · ${esc((book.format || '').toUpperCase())} · ${book.chapterCount || 0} 章</p>
    `;
    const modal = openModal({
      title: '书籍信息',
      code: 'LOCAL / EDITOR',
      body,
      wide: true,
      foot: `<button class="wkl-btn" data-act="cancel">取消</button><button class="wkl-btn wkl-btn--primary" data-act="save">保存修改</button>`,
      onMount: (sheet) => {
        const coverEl = sheet.querySelector('#wklEditCover');
        const paintTags = () => {
          const host = sheet.querySelector('#wklEditTags');
          if (!host) return;
          host.innerHTML = tags
            .map((tag) => `<button class="wkl-chip is-on" data-tag="${esc(tag)}">${esc(tag)} ×</button>`)
            .join('');
          host.querySelectorAll('[data-tag]').forEach((btn) => {
            btn.addEventListener('click', () => {
              tags = tags.filter((tag) => tag !== btn.dataset.tag);
              paintTags();
            });
          });
          const cloud = sheet.querySelector('#wklTagCloud');
          if (cloud) {
            cloud.innerHTML = allTags
              .filter((tag) => !tags.includes(tag))
              .map((tag) => `<button class="wkl-chip" data-tag-add="${esc(tag)}">${esc(tag)}</button>`)
              .join('');
            bindCloud();
          }
        };
        const bindCloud = () => {
          sheet.querySelectorAll('[data-tag-add]').forEach((btn) => {
            btn.addEventListener('click', () => {
              tags = normalizeTags([...tags, btn.dataset.tagAdd]);
              paintTags();
            });
          });
        };
        bindCloud();
        paintTags();
        const addTag = () => {
          const input = sheet.querySelector('#wklTagInput');
          if (!input) return;
          tags = normalizeTags([...tags, input.value]);
          input.value = '';
          paintTags();
        };
        sheet.querySelector('[data-act="add-tag"]')?.addEventListener('click', addTag);
        sheet.querySelector('#wklTagInput')?.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            addTag();
          }
        });
        sheet.querySelector('[data-act="pick-cover"]')?.addEventListener('click', () => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'image/*';
          input.style.display = 'none';
          document.body.appendChild(input);
          input.addEventListener('change', () => {
            const file = input.files?.[0];
            input.remove();
            if (!file) return;
            if (file.size > 8 * 1024 * 1024) {
              showToast(ctx, '封面图片不能超过 8 MiB');
              return;
            }
            pendingCover = file;
            if (coverPreview) URL.revokeObjectURL(coverPreview);
            coverPreview = URL.createObjectURL(file);
            coverEl.innerHTML = `<img src="${esc(coverPreview)}" alt="">`;
          });
          input.click();
        });
        sheet.querySelector('[data-act="remove-cover"]')?.addEventListener('click', async () => {
          try {
            await localDB.removeCover(book.id);
            if (coverPreview && coverPreview.startsWith('blob:')) URL.revokeObjectURL(coverPreview);
            coverPreview = '';
            coverEl.innerHTML = `<span class="wkl-cover__letter">${esc(String(book.title || '书')[0] || '书')}</span>`;
            showToast(ctx, '已恢复默认封面');
            await refresh();
          } catch (error) {
            showToast(ctx, error?.message || String(error));
          }
        });
        sheet.querySelector('[data-act="open-issues"]')?.addEventListener('click', () => {
          closeModal();
          openIssues(book);
        });
        sheet.querySelector('[data-act="open-series"]')?.addEventListener('click', async () => {
          closeModal();
          await openSeriesFlowForBook(book);
        });
        sheet.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
          closeModal();
          await deleteBookFlow(book.id);
        });
        sheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
        sheet.querySelector('[data-act="save"]')?.addEventListener('click', async () => {
          const title = sheet.querySelector('#wklEditTitle')?.value || '';
          const author = sheet.querySelector('#wklEditAuthor')?.value || '';
          const description = sheet.querySelector('#wklEditDesc')?.value || '';
          const seriesName = sheet.querySelector('#wklEditSeries')?.value || '';
          const volumeLabel = sheet.querySelector('#wklEditVolume')?.value || '';
          if (!title.trim()) {
            showToast(ctx, '书名不能为空');
            return;
          }
          try {
            await localDB.updateBook(book.id, {
              title,
              author,
              description,
              tags,
              seriesName,
              volumeLabel,
              ...(pendingCover ? { coverBlob: pendingCover } : {}),
            });
            closeModal();
            await refresh();
            showToast(ctx, '书籍信息已保存');
          } catch (error) {
            showToast(ctx, error?.message || String(error));
          }
        });
      },
    });
    void modal;
  }

  async function deleteBookFlow(id) {
    const book = localBookById(id);
    if (!book) return;
    const ok = await openConfirm({
      title: `删除《${book.title}》？`,
      message: '将删除本机保存的书籍文件、封面与解析正文；已属于合订本的会先移出该卷。此操作不会影响服务端公共书库。',
      confirmLabel: '删除本机书籍',
      danger: true,
    });
    if (!ok) return;
    try {
      await localDB.deleteBook(id);
      const seriesList = getSeries();
      let changed = false;
      const nextSeries = [];
      for (const series of seriesList) {
        const ids = (series.bookIds || []).map(String).filter((bookId) => bookId !== String(id));
        if (ids.length === (series.bookIds || []).length) {
          nextSeries.push(series);
          continue;
        }
        changed = true;
        if (ids.length >= 2) {
          nextSeries.push({
            ...series,
            bookIds: ids,
            volumes: (series.volumes || []).filter((volume) => String(volume.bookId) !== String(id)),
          });
        }
      }
      if (changed) saveSeries(nextSeries);
      state.selected.delete(String(id));
      await refresh();
      showToast(ctx, '已删除本机书籍');
    } catch (error) {
      showToast(ctx, error?.message || String(error));
    }
  }

  /* ---------------------------- 合订本 ---------------------------- */

  async function openMergeDialog(ids) {
    const books = ids.map(localBookById).filter(Boolean);
    if (books.length < 2) {
      showToast(ctx, '请至少选择 2 本');
      return;
    }
    const suggestedName = parseVolume(books[0].title).matched ? parseVolume(books[0].title).prefix : books[0].title;
    const body = `
      <label class="wkl-field"><span>合订本书名</span><input class="wkl-input" id="wklSeriesName" value="${esc(suggestedName)}" maxlength="120"></label>
      <div class="wkl-section"><span>阅读顺序 / VOLUMES</span><i></i></div>
      ${books
        .map(
          (book, index) => `
        <div class="wkl-volrow" data-order-index="${index}">
          <span class="wkl-volrow__index">${String(index + 1).padStart(2, '0')}</span>
          <div class="wkl-volrow__main"><span class="wkl-volrow__title">${esc(book.title)}</span></div>
          <div class="wkl-volrow__acts">
            <button class="wkl-mini" data-move="up" ${index === 0 ? 'disabled' : ''} aria-label="上移">↑</button>
            <button class="wkl-mini" data-move="down" ${index === books.length - 1 ? 'disabled' : ''} aria-label="下移">↓</button>
          </div>
        </div>`
        )
        .join('')}
      <p class="wkl-row__meta">默认按卷名识别顺序排列；可在创建后继续调整。各卷进度与书签不会被改动。</p>
    `;
    openModal({
      title: '合并为合订本',
      code: 'LOCAL / SERIES',
      body,
      foot: `<button class="wkl-btn" data-act="cancel">取消</button><button class="wkl-btn wkl-btn--primary" data-act="create">创建合订本</button>`,
      onMount: (sheet) => {
        const order = books.slice();
        const rerender = () => {
          const container = sheet.querySelector('[data-order-index]');
          const parent = container?.parentElement;
          if (!parent) return;
          parent.querySelectorAll('.wkl-volrow').forEach((row) => row.remove());
          order.forEach((book, index) => {
            const row = document.createElement('div');
            row.className = 'wkl-volrow';
            row.dataset.orderIndex = String(index);
            row.innerHTML = `
              <span class="wkl-volrow__index">${String(index + 1).padStart(2, '0')}</span>
              <div class="wkl-volrow__main"><span class="wkl-volrow__title">${esc(book.title)}</span></div>
              <div class="wkl-volrow__acts">
                <button class="wkl-mini" data-move="up" ${index === 0 ? 'disabled' : ''} aria-label="上移">↑</button>
                <button class="wkl-mini" data-move="down" ${index === order.length - 1 ? 'disabled' : ''} aria-label="下移">↓</button>
              </div>`;
            parent.insertBefore(row, sheet.querySelector('.wkl-row__meta'));
            row.querySelectorAll('[data-move]').forEach((btn) => {
              btn.addEventListener('click', () => {
                const at = Number(row.dataset.orderIndex);
                const to = btn.dataset.move === 'up' ? at - 1 : at + 1;
                if (to < 0 || to >= order.length) return;
                [order[at], order[to]] = [order[to], order[at]];
                rerender();
              });
            });
          });
        };
        rerender();
        sheet.querySelector('[data-act="create"]')?.addEventListener('click', async () => {
          const name = sheet.querySelector('#wklSeriesName')?.value || suggestedName;
          try {
            const definition = createSeriesDefinition({
              name,
              bookIds: order.map((book) => book.id),
              volumes: order.map((book, index) => ({
                bookId: book.id,
                title: book.volumeLabel || book.title,
                order: index,
              })),
            });
            for (const book of order) {
              await localDB.updateBook(book.id, {
                seriesName: definition.name,
                volumeLabel: book.volumeLabel || book.title,
              });
            }
            saveSeries([...getSeries(), definition]);
            state.mergeMode = false;
            state.selected.clear();
            closeModal();
            await refresh();
            showToast(ctx, `已创建合订本《${definition.name}》`);
          } catch (error) {
            showToast(ctx, error?.message || String(error));
          }
        });
        sheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
      },
    });
  }

  async function openSeriesFlowForBook(book) {
    const existing = state.series.find((series) => series.bookIds.includes(book.id));
    if (existing) {
      openSeriesEditor(existing);
      return;
    }
    const candidates = state.books.filter(
      (item) => item.id !== book.id && !state.series.some((series) => series.bookIds.includes(item.id))
    );
    if (!candidates.length) {
      showToast(ctx, '没有其它可合并的本地书籍');
      return;
    }
    openMergeCandidateSheet(book, candidates);
  }

  function openMergeCandidateSheet(book, candidates) {
    const body = `
      <p class="wkl-row__meta">选择要与《${esc(book.title)}》合并的分卷：</p>
      ${candidates
        .map(
          (item) =>
            `<label class="wkl-checkrow"><input type="checkbox" data-candidate="${esc(item.id)}"><div><b>${esc(item.title)}</b><small>${esc(item.author)} · ${item.chapterCount || 0} 章</small></div></label>`
        )
        .join('')}
    `;
    openModal({
      title: '选择分卷',
      code: 'LOCAL / MERGE',
      body,
      foot: `<button class="wkl-btn" data-act="cancel">取消</button><button class="wkl-btn wkl-btn--primary" data-act="next">下一步</button>`,
      onMount: (sheet) => {
        sheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
        sheet.querySelector('[data-act="next"]')?.addEventListener('click', () => {
          const ids = [
            book.id,
            ...[...sheet.querySelectorAll('[data-candidate]:checked')].map((el) => el.dataset.candidate),
          ];
          if (ids.length < 2) {
            showToast(ctx, '请至少勾选 1 个分卷');
            return;
          }
          closeModal();
          openMergeDialog(ids);
        });
      },
    });
  }

  function openSeriesEditor(series) {
    const ordered = series.bookIds.slice();
    const titles = new Map(series.volumes.map((volume) => [volume.bookId, volume.title]));
    const candidates = state.books.filter(
      (book) =>
        !ordered.includes(book.id) &&
        !state.series.some((other) => other.id !== series.id && other.bookIds.includes(book.id))
    );
    const paintVolumes = (sheetEl) => {
      const host = sheetEl?.querySelector('#wklVolList');
      if (!host) return;
      host.innerHTML = ordered
        .map((bookId, index) => {
          const book = localBookById(bookId);
          return `
            <div class="wkl-volrow" draggable="true" data-vol-index="${index}" data-book-id="${esc(bookId)}">
              <span class="wkl-volrow__grip" aria-hidden="true">≡</span>
              <span class="wkl-volrow__index">${String(index + 1).padStart(2, '0')}</span>
              <div class="wkl-volrow__main">
                <span class="wkl-volrow__title">${esc(book?.title || '缺失文件')}</span>
                <input class="wkl-input" data-vol-title="${esc(bookId)}" value="${esc(titles.get(bookId) || book?.volumeLabel || '')}" maxlength="40" placeholder="分卷名称">
              </div>
              <div class="wkl-volrow__acts">
                <button class="wkl-mini" data-move="up" ${index === 0 ? 'disabled' : ''} aria-label="上移">↑</button>
                <button class="wkl-mini" data-move="down" ${index === ordered.length - 1 ? 'disabled' : ''} aria-label="下移">↓</button>
                <button class="wkl-mini" data-remove="1" aria-label="移出">×</button>
              </div>
            </div>`;
        })
        .join('');
      bindVolumeRows(sheetEl);
    };
    const bindVolumeRows = (sheetEl) => {
      const host = sheetEl?.querySelector('#wklVolList');
      if (!host) return;
      host.querySelectorAll('.wkl-volrow').forEach((row) => {
        const at = Number(row.dataset.volIndex);
        row.addEventListener('dragstart', (event) => {
          event.dataTransfer.setData('text/plain', String(at));
          event.dataTransfer.effectAllowed = 'move';
          row.classList.add('is-dragging');
        });
        row.addEventListener('dragend', () => row.classList.remove('is-dragging'));
        row.addEventListener('dragover', (event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
        });
        row.addEventListener('drop', (event) => {
          event.preventDefault();
          const from = Number(event.dataTransfer.getData('text/plain'));
          const to = at;
          if (!Number.isFinite(from) || from === to) return;
          const [moved] = ordered.splice(from, 1);
          ordered.splice(to, 0, moved);
          paintVolumes(sheetEl);
        });
        row.querySelectorAll('[data-move]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const to = btn.dataset.move === 'up' ? at - 1 : at + 1;
            if (to < 0 || to >= ordered.length) return;
            [ordered[at], ordered[to]] = [ordered[to], ordered[at]];
            paintVolumes(sheetEl);
          });
        });
        const titleInput = row.querySelector('[data-vol-title]');
        titleInput?.addEventListener('input', () => titles.set(row.dataset.bookId, titleInput.value));
        row.querySelector('[data-remove]')?.addEventListener('click', () => {
          if (ordered.length <= 2) {
            showToast(ctx, '至少保留 2 卷；如需拆散请使用「全部恢复为独立书籍」');
            return;
          }
          const removed = ordered.splice(at, 1)[0];
          titles.delete(removed);
          paintVolumes(sheetEl);
          showToast(ctx, '已移出该卷（保存后生效）');
        });
      });
    };

    const body = `
      <label class="wkl-field"><span>合订本书名</span><input class="wkl-input" id="wklSeriesTitle" value="${esc(series.name)}" maxlength="120"></label>
      <div class="wkl-section"><span>阅读顺序 · ${ordered.length} 卷</span><i></i></div>
      <div id="wklVolList"></div>
      <p class="wkl-row__meta">拖动左侧 ≡ 或使用 ↑↓ 调整顺序；移出的书会恢复独立显示。进度与书签随各卷保留。</p>
      ${
        candidates.length
          ? `<div class="wkl-section"><span>追加分卷 / ADD</span><i></i></div>
             ${candidates
               .map(
                 (book) =>
                   `<label class="wkl-checkrow"><input type="checkbox" data-add-vol="${esc(book.id)}"><div><b>${esc(book.title)}</b><small>${esc(book.author)} · ${book.chapterCount || 0} 章</small></div></label>`
               )
               .join('')}`
          : ''
      }
    `;
    openModal({
      title: '管理分卷',
      code: 'LOCAL / SERIES EDITOR',
      body,
      wide: true,
      foot: `<button class="wkl-btn wkl-btn--danger" data-act="unmerge">全部恢复为独立书籍</button><span class="wkl-tools__spacer"></span><button class="wkl-btn" data-act="cancel">取消</button><button class="wkl-btn wkl-btn--primary" data-act="save">保存</button>`,
      onMount: (mountSheet) => {
        paintVolumes(mountSheet);
        mountSheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
        mountSheet.querySelector('[data-act="unmerge"]')?.addEventListener('click', async () => {
          const ok = await openConfirm({
            title: '恢复为独立书籍？',
            message: '合订本将被拆散，各卷恢复独立显示；每卷的阅读进度、书签与文件都保持不变。',
            confirmLabel: '拆散合订本',
            danger: true,
          });
          if (!ok) return;
          saveSeries(getSeries().filter((item) => item.id !== series.id));
          for (const bookId of ordered) {
            try {
              await localDB.updateBook(bookId, { seriesName: '' });
            } catch {
              /* 单卷失败不阻断拆散 */
            }
          }
          closeModal();
          await refresh();
          showToast(ctx, '已拆散合订本，各卷保持独立');
        });
        mountSheet.querySelector('[data-act="save"]')?.addEventListener('click', async () => {
          const name = mountSheet.querySelector('#wklSeriesTitle')?.value || series.name;
          const added = [...mountSheet.querySelectorAll('[data-add-vol]:checked')].map((el) => el.dataset.addVol);
          for (const bookId of added) ordered.push(bookId);
          if (ordered.length < 2) {
            showToast(ctx, '合订本至少需要 2 卷');
            return;
          }
          const definition = normalizeSeriesDefinition({
            ...series,
            name,
            bookIds: ordered,
            volumes: ordered.map((bookId, index) => ({
              bookId,
              title: titles.get(bookId) || localBookById(bookId)?.volumeLabel || '',
              order: index,
            })),
            updatedAt: Date.now(),
          });
          const next = getSeries().map((item) => (item.id === definition.id ? definition : item));
          saveSeries(next);
          for (const [index, bookId] of ordered.entries()) {
            try {
              await localDB.updateBook(bookId, {
                seriesName: definition.name,
                volumeLabel: titles.get(bookId) || localBookById(bookId)?.volumeLabel || `第 ${index + 1} 卷`,
              });
            } catch {
              /* 忽略单卷元数据同步失败 */
            }
          }
          closeModal();
          await refresh();
          showToast(ctx, '合订本已保存');
        });
      },
    });
  }

  async function openSeriesToc(series) {
    const volumes = seriesVolumeBooks(series);
    if (!volumes.length) {
      showToast(ctx, '合订本没有可读分卷');
      return;
    }
    const loading = openModal({
      title: series.name,
      code: 'LOCAL / SERIES CONTENTS',
      body: `<div class="wkl-busy"><span class="wkl-spinner"></span><span>正在拼接 ${volumes.length} 卷目录…</span></div>`,
    });
    const booksWithChapters = [];
    for (const book of volumes) {
      const content = await localDB.getContent(book.id);
      booksWithChapters.push({ ...book, chapters: content?.chapters || [], toc: content?.toc || [] });
    }
    const bundle = stitchSeriesChapters(series, booksWithChapters);
    const items = [];
    for (const volume of bundle.volumes) {
      items.push(
        `<div class="wkl-toc__vol">${esc(volume.title)} · ${volume.chapterCount} 章 · ${volume.chars} 字</div>`
      );
      for (const chapter of bundle.chapters.slice(volume.chapterStart, volume.chapterEnd).slice(0, 200)) {
        items.push(
          `<div class="wkl-toc__item"><em>${chapter.globalIndex + 1}</em><span>${esc(chapter.title)}</span></div>`
        );
      }
    }
    closeModal();
    openModal({
      title: `${series.name} · 连续目录`,
      code: `LOCAL / SERIES · ${bundle.totalChapters} CHAPTERS`,
      body: `<p class="wkl-row__meta">跨卷拼接 ${bundle.volumes.length} 卷共 ${bundle.totalChapters} 章、${bundle.totalChars} 字；总进度按字数加权。阅读器接入后可直接按全局章节下标连续翻页。</p><div class="wkl-toc">${items.join('') || '<p class="wkl-row__meta">各卷还没有解析正文。</p>'}</div>`,
      wide: true,
    });
    void loading;
  }

  async function openTocById(id) {
    const book = localBookById(id);
    if (!book) {
      showToast(ctx, '书籍不存在或已被删除');
      return null;
    }
    await openToc(book);
    return book;
  }

  function openIssuesById(id) {
    const book = localBookById(id);
    if (!book) {
      showToast(ctx, '书籍不存在或已被删除');
      return;
    }
    openIssues(book);
  }

  async function openToc(book) {
    if (!book) return;
    const content = await localDB.getContent(book.id);
    const chapters = content?.chapters || [];
    let rawEpub = false;
    try {
      rawEpub = typeof localDB.hasRawEpub === 'function' ? await localDB.hasRawEpub(book.id) : false;
    } catch {
      rawEpub = false;
    }
    const body = `
      <p class="wkl-row__meta">${esc(book.title)} · ${esc(book.author)} · ${chapters.length} 章 · ${book.chars || 0} 字</p>
      <div class="wkl-toc">
        ${
          chapters
            .slice(0, 400)
            .map(
              (chapter, index) =>
                `<div class="wkl-toc__item"><em>${index + 1}</em><span>${esc(chapter.title || `第 ${index + 1} 章`)}</span></div>`
            )
            .join('') || '<p class="wkl-row__meta">这本书还没有可解析的章节（PDF 仅保存原件）。</p>'
        }
      </div>
      ${chapters.length > 400 ? `<p class="wkl-row__meta">仅显示前 400 章。</p>` : ''}
      <div class="wkl-section"><span>阅读入口 / READER</span><i></i></div>
      <p class="wkl-row__meta">${
        rawEpub
          ? '已保留原始 EPUB：阅读器将按 zip 条目还原原书 CSS、插图、注音与脚注。'
          : '没有可读的原始 EPUB（TXT/PDF 或文件已丢失），阅读器按解析后的纯文本排版。'
      }</p>
      <div class="wkl-inline"><button class="wkl-btn wkl-btn--primary" data-act="open-reader">开始阅读</button></div>
    `;
    openModal({
      title: '目录',
      code: 'LOCAL / CONTENTS',
      body,
      wide: true,
      onMount: (sheet) => {
        sheet.querySelector('[data-act="open-reader"]')?.addEventListener('click', async () => {
          const outcome = await openReader(book.id);
          showToast(ctx, outcome.message);
          if (outcome.ok) closeModal();
        });
      },
    });
  }

  async function openBookSheet(book) {
    if (!book) return;
    await openToc(book);
  }

  /* ---------------------------- 导入设置 ---------------------------- */

  function openImportSettings() {
    const options = readImportOptions();
    let previewOptions = { ...options };
    const body = `
      <div class="wkl-field"><span>本地书籍保存方式</span>
        <div class="wkl-chips" id="wklStorageChips">
          <button class="wkl-chip${options.storageMode === 'copy' ? ' is-on' : ''}" data-storage="copy">复制到本机</button>
          <button class="wkl-chip${options.storageMode === 'link' ? ' is-on' : ''}" data-storage="link">关联原文件</button>
        </div>
      </div>
      <label class="wkl-field"><span>TXT 编码</span>
        <select class="wkl-select" id="wklEncoding">
          ${[
            ['auto', '自动识别'],
            ['UTF-8', 'UTF-8'],
            ['GB18030', 'GB18030 / GBK'],
            ['Big5', 'Big5'],
            ['Big5-HKSCS', 'Big5-HKSCS'],
            ['UTF-16LE', 'UTF-16 LE'],
            ['UTF-16BE', 'UTF-16 BE'],
          ]
            .map(
              ([value, label]) =>
                `<option value="${value}"${options.encoding === value ? ' selected' : ''}>${label}</option>`
            )
            .join('')}
        </select>
      </label>
      <div class="wkl-field"><span>TXT 目录识别</span>
        <div class="wkl-chips" id="wklTocModeChips">
          <button class="wkl-chip${options.tocMode === 'auto' ? ' is-on' : ''}" data-tocmode="auto">自动识别</button>
          <button class="wkl-chip${options.tocMode === 'custom' ? ' is-on' : ''}" data-tocmode="custom">自定义规则</button>
        </div>
      </div>
      <div id="wklCustomRules" style="${options.tocMode === 'custom' ? '' : 'display:none;'}">
        <label class="wkl-field"><span>章节表达式（逐行匹配）</span><input class="wkl-input" id="wklChapterRule" value="${esc(options.chapterRule)}" maxlength="1024"></label>
        <label class="wkl-field"><span>分卷表达式（留空则不识别分卷）</span><input class="wkl-input" id="wklVolumeRule" value="${esc(options.volumeRule)}" maxlength="1024"></label>
        <div class="wkl-chips">
          <button class="wkl-chip" data-preset="chinese">常见中文</button>
          <button class="wkl-chip" data-preset="english">Chapter</button>
          <button class="wkl-chip" data-preset="brackets">【标题】</button>
        </div>
        <p class="wkl-row__meta">匹配行保留为完整标题；分卷规则优先。规则只作用于之后导入的书。</p>
      </div>
      <div class="wkl-field"><span>原书未提供标题时</span>
        <div class="wkl-chips" id="wklAutoTitleChips">
          <button class="wkl-chip" data-auto="1">补齐章名</button>
          <button class="wkl-chip" data-auto="0">标为正文片段</button>
        </div>
      </div>
      <div class="wkl-section"><span>预览目录 / TXT PREVIEW</span><i></i></div>
      <label class="wkl-field"><span>粘贴几段原文，查看识别结果</span><textarea class="wkl-textarea" id="wklSample" placeholder="第一章 初遇&#10;正文…&#10;第二章 再会&#10;正文…"></textarea></label>
      <div class="wkl-inline"><button class="wkl-btn" data-act="preview">预览目录</button><span class="wkl-row__meta" id="wklPreviewSummary"></span></div>
      <div id="wklPreviewList" class="wkl-toc" style="margin-top:8px;"></div>
    `;
    openModal({
      title: '导入与目录',
      code: 'LOCAL / IMPORT SETTINGS',
      body,
      wide: true,
      foot: `<button class="wkl-btn" data-act="cancel">取消</button><button class="wkl-btn wkl-btn--primary" data-act="save">保存</button>`,
      onMount: (sheet) => {
        const readDraft = () => ({
          storageMode: sheet.querySelector('[data-storage].is-on')?.dataset.storage || 'copy',
          encoding: sheet.querySelector('#wklEncoding')?.value || 'auto',
          tocMode: sheet.querySelector('[data-tocmode].is-on')?.dataset.tocmode || 'auto',
          chapterRule: sheet.querySelector('#wklChapterRule')?.value || LOCAL_CHAPTER_RULE,
          volumeRule: sheet.querySelector('#wklVolumeRule')?.value || LOCAL_VOLUME_RULE,
          autoTitles: sheet.querySelector('[data-auto].is-on')?.dataset.auto !== '0',
        });
        sheet.querySelectorAll('[data-storage]').forEach((btn) =>
          btn.addEventListener('click', () => {
            sheet.querySelectorAll('[data-storage]').forEach((b) => b.classList.toggle('is-on', b === btn));
          })
        );
        sheet.querySelectorAll('[data-tocmode]').forEach((btn) =>
          btn.addEventListener('click', () => {
            sheet.querySelectorAll('[data-tocmode]').forEach((b) => b.classList.toggle('is-on', b === btn));
            const custom = sheet.querySelector('#wklCustomRules');
            if (custom) custom.style.display = btn.dataset.tocmode === 'custom' ? '' : 'none';
          })
        );
        sheet.querySelectorAll('[data-auto]').forEach((btn) =>
          btn.addEventListener('click', () => {
            sheet.querySelectorAll('[data-auto]').forEach((b) => b.classList.toggle('is-on', b === btn));
          })
        );
        // 默认高亮：autoTitles
        const autoOn = sheet.querySelector(`[data-auto="${options.autoTitles ? '1' : '0'}"]`);
        if (autoOn) autoOn.classList.add('is-on');
        sheet.querySelectorAll('[data-preset]').forEach((btn) =>
          btn.addEventListener('click', () => {
            const kind = btn.dataset.preset;
            const chapter = sheet.querySelector('#wklChapterRule');
            const volume = sheet.querySelector('#wklVolumeRule');
            if (kind === 'brackets') {
              chapter.value = '^【.+】$';
              volume.value = LOCAL_VOLUME_RULE;
            } else if (kind === 'english') {
              chapter.value = '^chapter\\s+\\d+';
              volume.value = '^volume\\s+\\d+';
            } else {
              chapter.value = LOCAL_CHAPTER_RULE;
              volume.value = LOCAL_VOLUME_RULE;
            }
          })
        );
        sheet.querySelector('[data-act="preview"]')?.addEventListener('click', () => {
          const sample = sheet.querySelector('#wklSample')?.value || '';
          previewOptions = readDraft();
          const preview = previewTxtToc(sample, previewOptions);
          const summary = sheet.querySelector('#wklPreviewSummary');
          if (summary) {
            summary.textContent = `识别到 ${preview.volumeCount} 个卷名、${preview.chapterCount} 个章名（匹配标题 ${preview.matchedChapters} 行）`;
          }
          const list = sheet.querySelector('#wklPreviewList');
          if (list) {
            list.innerHTML =
              preview.items
                .map(
                  (item) =>
                    `<div class="wkl-toc__item"><em>${item.volume ? '卷' : '章'}</em><span>${esc(item.volume ? `${item.volume} / ${item.title}` : item.title)}</span></div>`
                )
                .join('') || '<p class="wkl-row__meta">没有识别出目录，请检查规则或原文。</p>';
          }
        });
        sheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
        sheet.querySelector('[data-act="save"]')?.addEventListener('click', () => {
          const next = saveImportOptions(readDraft());
          closeModal();
          showToast(
            ctx,
            `导入设置已保存（${next.encoding} · ${next.tocMode === 'custom' ? '自定义目录' : '自动目录'}）`
          );
        });
      },
    });
  }

  /* ---------------------------- 问题清单 ---------------------------- */

  function openIssues(book) {
    if (!book) return;
    const issues = book.issues || [];
    const ignored = new Set(book.ignoredIssues || []);
    const body = issues.length
      ? `${issues
          .map(
            (issue, index) => `
          <div class="wkl-issue">
            <span class="wkl-issue__code">${esc(issue.code || `#${index + 1}`)}</span>
            <div class="wkl-issue__msg">${esc(issue.message)}${issue.count ? `（×${issue.count}）` : ''}</div>
            <input type="checkbox" data-ignore="${esc(issue.code)}" ${ignored.has(issue.code) ? 'checked' : ''} aria-label="忽略此警告">
          </div>`
          )
          .join('')}
        <p class="wkl-row__meta">勾选后该书列表不再提示对应问题；不会修改正文或文件。</p>`
      : `<p class="wkl-row__meta">这本书没有记录导入问题。</p>`;
    openModal({
      title: `导入问题 · ${book.title}`,
      code: 'LOCAL / IMPORT ISSUES',
      body,
      wide: true,
      foot: `<button class="wkl-btn" data-act="cancel">关闭</button><button class="wkl-btn wkl-btn--primary" data-act="save">保存忽略项</button>`,
      onMount: (sheet) => {
        sheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
        sheet.querySelector('[data-act="save"]')?.addEventListener('click', async () => {
          const codes = [...sheet.querySelectorAll('[data-ignore]:checked')].map((el) => el.dataset.ignore);
          try {
            await localDB.setIgnoredIssues(book.id, codes);
            closeModal();
            await refresh();
            showToast(ctx, '已保存问题处理方式');
          } catch (error) {
            showToast(ctx, error?.message || String(error));
          }
        });
      },
    });
  }

  /* ---------------------------- 维护 ---------------------------- */

  function openMaintenance() {
    const body = `
      <p class="wkl-row__meta">维护只作用于本机 IndexedDB，不会请求服务端。建议在导入大量书籍后运行一次。</p>
      <div class="wkl-section"><span>任务 / TASKS</span><i></i></div>
      <label class="wkl-checkrow"><input type="checkbox" id="wklTaskReindex" checked><div><b>重算排版索引</b><small>按实际章节正文重算字数与目录镜像，修复旧导入的字数/目录偏差</small></div></label>
      <label class="wkl-checkrow"><input type="checkbox" id="wklTaskCover" checked><div><b>重建缺失封面</b><small>为没有封面的本机书生成纸面书名封面（PNG，写入 IndexedDB）</small></div></label>
      <label class="wkl-checkrow"><input type="checkbox" id="wklTaskOrphan" checked><div><b>整理孤立存储碎片</b><small>清理没有元数据引用的文件/封面/正文，并显示释放字节</small></div></label>
      <label class="wkl-checkrow"><input type="checkbox" id="wklTaskPurge"><div><b>清理已删除书籍的墓碑</b><small>墓碑用于云同步删除传播；确认所有设备已同步后可清理</small></div></label>
      <div class="wkl-section"><span>结果 / RESULTS</span><i></i></div>
      <div id="wklMaintResult" class="wkl-row__meta">尚未运行。</div>
      <div id="wklMaintProgress"></div>
    `;
    openModal({
      title: '维护与修复',
      code: 'LOCAL / MAINTENANCE',
      body,
      wide: true,
      foot: `<button class="wkl-btn" data-act="cancel">关闭</button><button class="wkl-btn wkl-btn--primary" data-act="run">开始整理</button>`,
      onMount: (sheet) => {
        sheet.querySelector('[data-act="cancel"]')?.addEventListener('click', () => closeModal());
        sheet.querySelector('[data-act="run"]')?.addEventListener('click', async () => {
          const runBtn = sheet.querySelector('[data-act="run"]');
          const resultEl = sheet.querySelector('#wklMaintResult');
          const progressEl = sheet.querySelector('#wklMaintProgress');
          const tasks = {
            reindex: sheet.querySelector('#wklTaskReindex')?.checked,
            cover: sheet.querySelector('#wklTaskCover')?.checked,
            orphan: sheet.querySelector('#wklTaskOrphan')?.checked,
            purge: sheet.querySelector('#wklTaskPurge')?.checked,
          };
          if (!Object.values(tasks).some(Boolean)) {
            showToast(ctx, '请至少选择一项任务');
            return;
          }
          runBtn.disabled = true;
          const lines = [];
          try {
            if (tasks.orphan) {
              if (progressEl)
                progressEl.innerHTML =
                  '<div class="wkl-busy"><span class="wkl-spinner"></span><span>清理孤立碎片…</span></div>';
              const swept = await localDB.sweepOrphans();
              lines.push(
                `孤立碎片：文件 ${swept.orphanFiles} · 封面 ${swept.orphanCovers} · 正文 ${swept.orphanContents}，释放 ${formatBytes(swept.freed)}`
              );
            }
            if (tasks.reindex) {
              const results = await localDB.reindexBooks((detail) => {
                if (progressEl) progressEl.textContent = `重算索引 ${detail.total ? '' : ''}${detail.title || ''}`;
              });
              lines.push(`重算索引：${results.length} 本`);
            }
            if (tasks.cover) {
              const covers = await localDB.rebuildMissingCovers((detail) => {
                if (progressEl) progressEl.textContent = `重建封面：${detail.title || ''}`;
              });
              const ok = covers.filter((item) => item.ok).length;
              lines.push(`重建封面：成功 ${ok} 本${covers.length !== ok ? `，失败 ${covers.length - ok} 本` : ''}`);
            }
            if (tasks.purge) {
              const purged = await localDB.purgeDeleted();
              lines.push(`清理墓碑：${purged.purged} 条`);
            }
            lines.push(`完成于 ${new Date().toLocaleTimeString()}`);
            resultEl.innerHTML = lines.map((line) => `<div>${esc(line)}</div>`).join('');
            if (progressEl) progressEl.innerHTML = '';
            await refresh();
          } catch (error) {
            resultEl.innerHTML = `<div class="wkl-error">${esc(error?.message || String(error))}</div>`;
          } finally {
            runBtn.disabled = false;
          }
        });
      },
    });
  }

  /* ---------------------------- 元数据导出 ---------------------------- */

  async function exportMetadata() {
    try {
      const records = await localDB.metadataSnapshot();
      const payload = {
        app: 'wenkuweb',
        kind: 'local-books-metadata',
        version: 1,
        exportedAt: new Date().toISOString(),
        books: records,
        series: state.series,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `wenku-local-books-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      showToast(ctx, `已导出 ${records.length} 本元数据（不含正文）`);
    } catch (error) {
      showToast(ctx, error?.message || String(error));
    }
  }

  /* ---------------------------- 阅读入口 ---------------------------- */

  async function openReader(bookId) {
    const book = await localDB.getBook(bookId);
    if (!book) return { ok: false, message: '书籍不存在' };
    if (book.deletedAt) return { ok: false, message: '书籍已删除' };
    const content = await localDB.getContent(bookId);
    let rawEpub = false;
    try {
      rawEpub = typeof localDB.hasRawEpub === 'function' ? await localDB.hasRawEpub(book.id) : false;
    } catch {
      rawEpub = false;
    }
    const payload = {
      book,
      chapters: content?.chapters || [],
      toc: content?.toc || [],
      rawEpub,
    };
    // 真实阅读：宿主（pages.js）优先，路由到 read.html?local=<id>。
    if (typeof ctx.onOpenBook === 'function') {
      try {
        const outcome = await ctx.onOpenBook(payload, 'local');
        return { ok: true, message: outcome?.message || '正在打开本机书籍' };
      } catch (error) {
        return { ok: false, message: error?.message || String(error) };
      }
    }
    if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) {
      location.assign(`/read.html?local=${encodeURIComponent(book.id)}`);
      return { ok: true, message: '正在打开本机书籍' };
    }
    return { ok: false, message: '当前页面没有可用的阅读器路由' };
  }

  /** 真合订本阅读：read.html?series=<id>，每卷在自己的原始 EPUB zip 里取资源。 */
  async function openSeriesReader(series) {
    if (!series) return { ok: false, message: '合订本不存在' };
    const volumes = seriesVolumeBooks(series);
    if (!volumes.length) return { ok: false, message: '合订本没有可读分卷' };
    const payload = {
      book: { id: String(series.id), seriesId: String(series.id), title: series.name || '合订本' },
      seriesId: String(series.id),
      series: { id: String(series.id), name: series.name || '合订本', volumes: series.volumes || [] },
      rawEpub: true,
    };
    if (typeof ctx.onOpenBook === 'function') {
      try {
        const outcome = await ctx.onOpenBook(payload, 'local');
        return { ok: true, message: outcome?.message || '正在打开合订本' };
      } catch (error) {
        return { ok: false, message: error?.message || String(error) };
      }
    }
    if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) {
      location.assign(`/read.html?series=${encodeURIComponent(series.id)}`);
      return { ok: true, message: '正在打开合订本' };
    }
    return { ok: false, message: '当前页面没有可用的阅读器路由' };
  }

  function openSeriesById(seriesId) {
    const series = state.series.find((item) => String(item.id) === String(seriesId));
    if (!series) return Promise.resolve({ ok: false, message: '合订本不存在' });
    return openSeriesReader(series);
  }

  /* ---------------------------- 通用弹层 ---------------------------- */

  let modalState = null;

  function openModal({ title, code = '', body = '', foot = '', wide = false, onMount = null }) {
    closeModal();
    const overlay = document.createElement('div');
    overlay.className = 'wkl-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', title);
    const sheet = document.createElement('div');
    sheet.className = 'wkl-sheet';
    if (wide) sheet.dataset.wide = '1';
    sheet.innerHTML = `
      <header class="wkl-sheet__head">
        <div style="min-width:0;flex:1;">
          ${code ? `<span class="wkl-code">${esc(code)}</span>` : ''}
          <h3>${esc(title)}</h3>
        </div>
        <button class="wkl-sheet__x" data-act="modal-close" aria-label="关闭">×</button>
      </header>
      <div class="wkl-sheet__body">${body}</div>
      ${foot ? `<footer class="wkl-sheet__foot">${foot}</footer>` : ''}
    `;
    overlay.appendChild(sheet);
    document.body.appendChild(overlay);
    hydrateArchiveIcons(sheet);
    const onKey = (event) => {
      if (event.key === 'Escape') closeModal();
    };
    const onBackdrop = (event) => {
      if (event.target === overlay) closeModal();
    };
    overlay.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
    sheet.querySelector('[data-act="modal-close"]')?.addEventListener('click', () => closeModal());
    modalState = { overlay, sheet, onKey };
    onMount?.(sheet, overlay);
    const focusable =
      sheet.querySelector('.wkl-sheet__body input, .wkl-sheet__body textarea, .wkl-sheet__body select') ||
      sheet.querySelector('.wkl-sheet__foot .wkl-btn--primary') ||
      sheet.querySelector('.wkl-sheet__foot .wkl-btn');
    if (focusable) setTimeout(() => focusable.focus({ preventScroll: true }), 40);
    return sheet;
  }

  function closeModal() {
    if (!modalState) return;
    const { overlay, onKey } = modalState;
    modalState = null;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  }

  function openConfirm({ title, message, confirmLabel = '确认', danger = false }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        closeModal();
        resolve(value);
      };
      openModal({
        title,
        code: 'LOCAL / CONFIRM',
        body: `<p class="wkl-row__meta" style="font-size:13px;line-height:1.6;">${esc(message)}</p>`,
        foot: `<button class="wkl-btn" data-act="no">取消</button><button class="wkl-btn ${danger ? 'wkl-btn--danger' : 'wkl-btn--primary'}" data-act="yes">${esc(confirmLabel)}</button>`,
        onMount: (sheet) => {
          sheet.querySelector('[data-act="no"]')?.addEventListener('click', () => done(false));
          sheet.querySelector('[data-act="yes"]')?.addEventListener('click', () => done(true));
          sheet.setAttribute('data-confirm', '1');
        },
      });
      const closeX = modalState?.sheet?.querySelector('[data-act="modal-close"]');
      closeX?.addEventListener('click', () => done(false), { once: true });
    });
  }

  function destroy() {
    closeModal();
    window.removeEventListener('wk:local-db-change', onChange);
    root.remove();
    // 等旧 DOM 的 <img> 完全卸载后再 revoke，避免浏览器报 blob ERR_FILE_NOT_FOUND。
    const urls = [...state.covers.values()];
    state.covers.clear();
    if (urls.length) {
      setTimeout(() => {
        for (const url of urls) {
          try {
            URL.revokeObjectURL(url);
          } catch {
            /* 忽略 */
          }
        }
      }, 1500);
    }
  }

  // 所有闭包变量（尤其 let modalState）初始化完成后，再启动首轮加载。
  refresh().catch((error) => {
    state.error = error?.message || String(error);
    state.loading = false;
    render();
  });
  return controller;
}

/* ------------------------------------------------------------------ */
/* 全局钩子                                                            */
/* ------------------------------------------------------------------ */

if (typeof window !== 'undefined' && window && typeof window === 'object') {
  let mounted = null;
  window.wkLocalBooks = {
    version: 'p6l-1+p2a-epub',
    db: localDB,
    mount(host, ctx = {}) {
      mounted = mountLocalUI(host, ctx);
      return mounted;
    },
    open(bookId) {
      if (!mounted) return Promise.resolve({ ok: false, message: '本地书库界面尚未挂载' });
      return mounted.openReader(bookId);
    },
    /** 打开合订本阅读（read.html?series=）；需先挂载本地书库界面。 */
    openSeries(seriesId) {
      if (!mounted) return Promise.resolve({ ok: false, message: '本地书库界面尚未挂载' });
      return mounted.openSeries(seriesId);
    },
    /** 直接暴露当前原始 EPUB zip 条目（验收/调试）：不读纯文本回退。 */
    async rawEpubEntries(bookId) {
      if (typeof localDB.listEpubEntries !== 'function') return null;
      return await localDB.listEpubEntries(bookId);
    },
    get mounted() {
      return mounted;
    },
  };
  window.wkLocalUI = window.wkLocalBooks;
}
