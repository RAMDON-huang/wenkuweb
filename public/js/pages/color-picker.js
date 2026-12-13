// Image eyedropper and HSV glass sheet color picker.
import { extractPaletteFromImage, hsvToHex } from '../monet.js';
import { applySeed as applyThemeSeed, applyThemeState } from '../theme.js';
import { getThemeState } from '../store.js';
import { hydrateArchiveIcons } from '../archive-icons.js';
import { showJellySheet } from '../sheets.js';
import { haptics } from '../haptics.js';

export function createColorPickerModule(ctx) {
  const { toast } = ctx;
  /* ================= FIX-P2-03：图片吸管 / HSV 玻璃 Sheet / 弹层登记标记与斜滑 ================= */

  const PICKER_MIME = 'image/*';

  function stripSheetRegistration(root = document) {
    if (!root?.querySelectorAll) return;
    root
      .querySelectorAll('.wk-sheet-panel.archive-registration, .theme-sheet__panel.archive-registration')
      .forEach((el) => {
        el.classList.remove('archive-registration');
      });
  }

  function installSheetRegistrationCleanup() {
    stripSheetRegistration(document);
    try {
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.matches?.('.wk-sheet-panel.archive-registration, .theme-sheet__panel.archive-registration')) {
              node.classList.remove('archive-registration');
            }
            node
              .querySelectorAll?.('.wk-sheet-panel.archive-registration, .theme-sheet__panel.archive-registration')
              .forEach((el) => el.classList.remove('archive-registration'));
          }
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch {}
  }

  function themeSheetPanel() {
    return document.querySelector('#themeSheet .theme-sheet__panel');
  }

  function animateThemeSheet(panel, { reverse = false } = {}) {
    if (!panel || typeof panel.animate !== 'function') return null;
    const h = panel.getBoundingClientRect().height || 360;
    const offset = h + 12;
    const make = (p) => `translate3d(${(-18 * (1 - p)).toFixed(2)}px, ${(offset * (1 - p)).toFixed(2)}px, 0)`;
    const frames = reverse
      ? [{ transform: make(1) }, { transform: make(0) }]
      : [{ transform: make(0) }, { transform: make(1) }];
    const anim = panel.animate(frames, {
      duration: reverse ? 320 : 420,
      easing: reverse ? 'cubic-bezier(0.4, 0, 1, 1)' : 'cubic-bezier(0.18, 0.72, 0.18, 1)',
      fill: 'both',
    });
    anim.finished.then(() => anim.cancel()).catch(() => {});
    return anim;
  }

  function showThemeSheet() {
    const sheet = document.getElementById('themeSheet');
    if (!sheet) return;
    stripSheetRegistration(document);
    sheet.hidden = false;
    sheet.inert = false;
    animateThemeSheet(themeSheetPanel());
  }

  function closeThemeSheet() {
    const sheet = document.getElementById('themeSheet');
    if (!sheet || sheet.hidden) return;
    const panel = themeSheetPanel();
    if (!panel || typeof panel.animate !== 'function') {
      sheet.hidden = true;
      sheet.inert = true;
      return;
    }
    const anim = animateThemeSheet(panel, { reverse: true });
    const done = () => {
      sheet.hidden = true;
      sheet.inert = true;
    };
    if (anim?.finished) anim.finished.then(done).catch(done);
    else done();
  }

  /** #themeSheet 统一接入 showJellySheet 语义的 WAAPI 斜滑（替换旧 sheet-up 透明度动画）。 */
  function installThemeSheetMotion() {
    document.addEventListener(
      'click',
      (event) => {
        const btn = event.target.closest?.('#themeBtn');
        if (!btn) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        haptics.play('selection');
        showThemeSheet();
      },
      true
    );
    document.addEventListener(
      'click',
      (event) => {
        const closeBtn = event.target.closest?.('#themeClose');
        if (closeBtn) {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeThemeSheet();
          return;
        }
        const sheet = document.getElementById('themeSheet');
        if (sheet && !sheet.hidden && event.target === sheet) {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeThemeSheet();
        }
      },
      true
    );
    if (new URLSearchParams(location.search).has('theme')) showThemeSheet();
  }

  /** 图片吸管二级页：6 个候选色圆点 + 20px 白边圆环实时拖动采样（触觉 20×20 刻度）。 */
  function openImagePalettePicker(file) {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const result = extractPaletteFromImage(image, { maxSide: 256, maxColors: 64, desired: 6 });
      if (!result.imageData) {
        URL.revokeObjectURL(url);
        window.wkToast?.('图片读取失败，请换一张试试');
        return;
      }
      const overlay = document.createElement('aside');
      overlay.className = 'wk-palette-picker';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', '图片吸管取色');
      overlay.innerHTML = `
      <div class="wk-palette-picker__bar">
        <button type="button" class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-picker-back data-arch-icon="back" aria-label="返回"><svg></svg></button>
        <strong>图片吸管</strong>
        <span class="archive-code">PICKER / CELEBI 64 → 6</span>
      </div>
      <div class="wk-palette-picker__stage" id="pickerStage">
        <img class="wk-palette-picker__img" src="${url}" alt="">
        <i class="wk-picker-ring" id="pickerRing" hidden></i>
      </div>
      <div class="wk-picker-live">
        <i class="wk-picker-live__swatch" id="pickerSwatch"></i>
        <div class="wk-picker-live__copy">
          <span class="archive-code">LIVE / SAMPLE</span>
          <b id="pickerHex">#FFFFFF</b>
        </div>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" id="pickerApply">使用该颜色</button>
      </div>
      <div class="wk-picker-candidates" id="pickerCandidates" aria-label="候选主色">
        ${result.colors
          .map(
            (hex, index) =>
              `<button type="button" class="wk-picker-dot" data-picker-seed="${hex}" style="background:${hex}" aria-label="候选色 ${index + 1} ${hex}"></button>`
          )
          .join('')}
      </div>
      <p class="wk-picker-hint">拖动圆环在图片上采样；下方 6 个圆点为 Celebi 量化候选色。</p>`;
      document.body.appendChild(overlay);
      hydrateArchiveIcons(overlay);

      const stage = overlay.querySelector('#pickerStage');
      const ring = overlay.querySelector('#pickerRing');
      const swatch = overlay.querySelector('#pickerSwatch');
      const hexEl = overlay.querySelector('#pickerHex');
      let currentHex = result.colors[0] || '#547D98';
      let lastTick = 0;

      const applyCurrent = (hex) => {
        currentHex = hex;
        applyThemeSeed(hex);
        window.wkToast?.(`已应用主色 ${hex}`);
        cleanup();
      };
      const cleanup = () => {
        URL.revokeObjectURL(url);
        overlay.remove();
      };
      overlay.querySelector('[data-picker-back]')?.addEventListener('click', cleanup);
      overlay.querySelector('#pickerApply')?.addEventListener('click', () => applyCurrent(currentHex));
      overlay.querySelectorAll('[data-picker-seed]').forEach((dot) => {
        dot.addEventListener('click', () => applyCurrent(dot.dataset.pickerSeed));
      });

      const sampleAt = (clientX, clientY) => {
        const rect = stage.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
        const px = Math.min(result.width - 1, Math.max(0, Math.round(x * (result.width - 1))));
        const py = Math.min(result.height - 1, Math.max(0, Math.round(y * (result.height - 1))));
        const offset = (py * result.width + px) * 4;
        const data = result.imageData.data;
        const hex = rgbToHexLocal(data[offset], data[offset + 1], data[offset + 2]);
        currentHex = hex;
        if (hexEl) hexEl.textContent = hex;
        if (swatch) swatch.style.background = hex;
        if (ring) {
          ring.hidden = false;
          ring.style.left = `${x * 100}%`;
          ring.style.top = `${y * 100}%`;
        }
        const now = performance.now();
        if (now - lastTick > 90) {
          lastTick = now;
          haptics.play('selection');
        }
      };
      let dragging = false;
      stage?.addEventListener('pointerdown', (event) => {
        dragging = true;
        stage.setPointerCapture?.(event.pointerId);
        sampleAt(event.clientX, event.clientY);
      });
      stage?.addEventListener('pointermove', (event) => {
        if (dragging) sampleAt(event.clientX, event.clientY);
      });
      const stop = () => {
        dragging = false;
      };
      stage?.addEventListener('pointerup', stop);
      stage?.addEventListener('pointercancel', stop);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      window.wkToast?.('图片读取失败，请换一张试试');
    };
    image.src = url;
  }

  function rgbToHexLocal(r, g, b) {
    const to = (v) =>
      Math.max(0, Math.min(255, Math.round(v)))
        .toString(16)
        .padStart(2, '0');
    return `#${to(r)}${to(g)}${to(b)}`.toUpperCase();
  }

  /** 自选主色：showJellySheet + 52px 预览条 + #RRGGBB + H/S/V 三条玻璃滑块（不再唤起原生 <input type=color>）。 */
  function openHsvColorSheet(initialHex = '#887AA5') {
    const start = hexToHsvLocal(initialHex);
    showJellySheet({
      code: 'PALETTE / CUSTOM',
      title: '自选主色',
      heightFactor: 0.76,
      renderBody(body, close) {
        let h = start.h;
        let s = start.s;
        let v = start.v;
        const currentHex = () => hsvToHexLocal(h, s, v);
        const render = () => {
          const hex = currentHex();
          body.innerHTML = `
          <div class="wk-hsv-preview" id="hsvPreview" style="background:${hex}"><span>${hex}</span></div>
          <div class="wk-hsv-hexrow"><span class="archive-code">#RRGGBB</span><b id="hsvHex">${hex}</b></div>
          <div class="wk-sheet-field">
            <div class="wk-sheet-field__head"><span>H 色相</span><b id="hsvHOut">${Math.round(h)}°</b></div>
            <input type="range" class="wk-range" id="hsvH" min="0" max="360" step="1" value="${Math.round(h)}" aria-label="色相">
          </div>
          <div class="wk-sheet-field">
            <div class="wk-sheet-field__head"><span>S 饱和度</span><b id="hsvSOut">${Math.round(s)}%</b></div>
            <input type="range" class="wk-range" id="hsvS" min="0" max="100" step="1" value="${Math.round(s)}" aria-label="饱和度">
          </div>
          <div class="wk-sheet-field">
            <div class="wk-sheet-field__head"><span>V 明度</span><b id="hsvVOut">${Math.round(v)}%</b></div>
            <input type="range" class="wk-range" id="hsvV" min="0" max="100" step="1" value="${Math.round(v)}" aria-label="明度">
          </div>
          <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary wk-hsv-apply" id="hsvApply">应用主色 ${hex}</button>`;
          const sync = () => {
            const next = currentHex();
            const preview = body.querySelector('#hsvPreview');
            const label = body.querySelector('#hsvHex');
            if (preview) preview.style.background = next;
            if (preview) preview.querySelector('span').textContent = next;
            if (label) label.textContent = next;
            body.querySelector('#hsvHOut').textContent = `${Math.round(h)}°`;
            body.querySelector('#hsvSOut').textContent = `${Math.round(s)}%`;
            body.querySelector('#hsvVOut').textContent = `${Math.round(v)}%`;
            body.querySelector('#hsvApply').textContent = `应用主色 ${next}`;
          };
          body.querySelector('#hsvH')?.addEventListener('input', (e) => {
            h = Number(e.target.value);
            sync();
          });
          body.querySelector('#hsvS')?.addEventListener('input', (e) => {
            s = Number(e.target.value);
            sync();
          });
          body.querySelector('#hsvV')?.addEventListener('input', (e) => {
            v = Number(e.target.value);
            sync();
          });
          body.querySelector('#hsvApply')?.addEventListener('click', () => {
            applyThemeSeed(currentHex());
            haptics.play('success');
            close();
          });
        };
        render();
      },
    });
  }

  function hexToHsvLocal(hex) {
    const raw = String(hex || '#887AA5').replace('#', '');
    const num = parseInt(
      raw.length === 3
        ? raw
            .split('')
            .map((c) => c + c)
            .join('')
        : raw.padEnd(6, '0').slice(0, 6),
      16
    );
    const r = ((num >> 16) & 255) / 255;
    const g = ((num >> 8) & 255) / 255;
    const b = (num & 255) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    return { h, s: (max === 0 ? 0 : d / max) * 100, v: max * 100 };
  }

  function hsvToHexLocal(h, s, v) {
    const hh = ((Number(h) % 360) + 360) % 360;
    const ss = Math.max(0, Math.min(100, Number(s))) / 100;
    const vv = Math.max(0, Math.min(100, Number(v))) / 100;
    const c = vv * ss;
    const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
    const m = vv - c;
    let rgb = [0, 0, 0];
    if (hh < 60) rgb = [c, x, 0];
    else if (hh < 120) rgb = [x, c, 0];
    else if (hh < 180) rgb = [0, c, x];
    else if (hh < 240) rgb = [0, x, c];
    else if (hh < 300) rgb = [x, 0, c];
    else rgb = [c, 0, x];
    return rgbToHexLocal((rgb[0] + m) * 255, (rgb[1] + m) * 255, (rgb[2] + m) * 255);
  }

  /** 配色页接线：图片吸管 + HSV 自选色 + 无系统取色时回退 Original 并禁用按钮。 */
  function enhancePaletteView(container) {
    if (!container) return;
    const panel = container.querySelector('.palette-custom-actions');
    if (panel) {
      panel.innerHTML = `
      <button class="palette-action-pill" id="customColorBtn" type="button">自选主色</button>
      <button class="palette-action-pill" id="imageColorBtn" type="button">图片取色</button>`;
      panel.querySelector('#customColorBtn')?.addEventListener('click', () => {
        haptics.play('selection');
        const st = getThemeState();
        openHsvColorSheet(st?.seed || '#887AA5');
      });
      panel.querySelector('#imageColorBtn')?.addEventListener('click', () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = PICKER_MIME;
        input.hidden = true;
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          if (file) openImagePalettePicker(file);
          input.remove();
        });
        document.body.appendChild(input);
        input.click();
      });
    }
    // 浏览器没有动态系统取色 API：禁用「系统取色」，当前若为 system 则回退 Original 原色。
    const sysBtn = container.querySelector('[data-src="system"]');
    if (sysBtn) {
      sysBtn.disabled = true;
      sysBtn.classList.add('is-disabled');
      sysBtn.setAttribute('aria-disabled', 'true');
      sysBtn.title = '当前浏览器不支持系统取色，已回退原色';
    }
    try {
      if (getThemeState().source === 'system') applyThemeState({ source: 'original' });
    } catch {}
  }

  try {
    installSheetRegistrationCleanup();
    installThemeSheetMotion();
  } catch (error) {
    console.warn?.('[pages] P2-03 弹层/吸管接线失败：', error?.message || error);
  }

  // 调试/验收钩子：图片吸管与 HSV 玻璃 Sheet（真实 UI 仍从配色页按钮进入）。
  window.wkPalettePicker = {
    openImagePalettePicker,
    openHsvColorSheet,
    enhancePaletteView,
    extractPaletteFromImage,
  };

  return { enhancePaletteView };
}
