/**
 * public/js/theme.js — 原色浅色 / 原色深色双主题控制器（v0.7.18）
 * 仅保留经典原色纸面的浅色与深色模式，已移除莫奈多主色及自定义取色逻辑。
 */
import { getAppPrefs, getThemeState, saveAppPrefs, saveThemeState } from './store.js';

const LEGACY_MONET_KEYS = [
  '--wk-primary',
  '--wk-on-primary',
  '--wk-primary-container',
  '--wk-on-primary-container',
  '--wk-secondary',
  '--wk-secondary-container',
  '--wk-on-secondary-container',
  '--wk-surface',
  '--wk-surface-dim',
  '--wk-surface-container-low',
  '--wk-surface-container',
  '--wk-surface-container-high',
  '--wk-surface-container-highest',
  '--wk-on-surface',
  '--wk-on-surface-variant',
  '--wk-outline',
  '--wk-outline-variant',
  '--wk-page-start',
  '--wk-page-end',
  '--wk-surface-top',
  '--wk-surface-bottom',
  '--wk-ink',
  '--wk-ink-secondary',
  '--wk-ink-muted',
  '--wk-ink-subtle',
  '--wk-border',
  '--wk-border-soft',
  '--wk-border-hair',
  '--wk-accent',
  '--wk-accent-soft',
  '--wk-glass-tint-rgb',
  '--wk-glass-bg',
  '--wk-glass-bg-strong',
  '--wk-glass-border',
  '--wk-dock-bg',
  '--wk-dark-tint-rgb',
  '--wk-switch-track-off',
  '--wk-switch-track-on',
  '--wk-switch-thumb',
];

export function getSeed() {
  return '';
}

export function applyThemeState(nextPatch = null) {
  const st = nextPatch ? saveThemeState(nextPatch) : getThemeState();
  const root = document.documentElement;
  const appPrefs = getAppPrefs();
  const sysDark = !!(
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );

  let mode = appPrefs.appearance?.themeMode;
  if (mode !== 'light' && mode !== 'dark') {
    mode = st.dark === true ? 'dark' : sysDark ? 'dark' : 'light';
  }
  let isDark = mode === 'dark';

  if (nextPatch && 'themeMode' in nextPatch) {
    mode = nextPatch.themeMode === 'dark' ? 'dark' : 'light';
    isDark = mode === 'dark';
    saveAppPrefs({ appearance: { themeMode: mode } });
    saveThemeState({ dark: isDark, source: 'original', seed: '' });
  } else if (nextPatch && 'dark' in nextPatch) {
    isDark = !!nextPatch.dark;
    mode = isDark ? 'dark' : 'light';
    saveAppPrefs({ appearance: { themeMode: mode } });
    saveThemeState({ dark: isDark, source: 'original', seed: '' });
  } else if (st.source !== 'original' || appPrefs.appearance?.themeMode !== mode) {
    saveAppPrefs({ appearance: { themeMode: mode } });
    saveThemeState({ dark: isDark, source: 'original', seed: '' });
  }

  if (isDark) root.setAttribute('data-theme', 'dark');
  else root.removeAttribute('data-theme');

  // 清除历史莫奈内联变量，严格落回 tokens.css 原色纸面
  LEGACY_MONET_KEYS.forEach((k) => root.style.removeProperty(k));
  root.removeAttribute('data-monet');

  const themeColor = isDark ? '#191919' : '#FDFCFA';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor);

  // 首帧引导缓存：供 index.html / read.html <head> 内联脚本防白闪
  try {
    localStorage.setItem(
      'wk.themeBoot',
      JSON.stringify({
        v: 1,
        dark: isDark,
        mode,
        monet: '',
        tokens: {},
        themeColor,
        at: Date.now(),
      })
    );
  } catch {}

  window.wkApplyVisualPrefs?.();
  window.dispatchEvent(new CustomEvent('wk:theme-change', { detail: { dark: isDark, mode, source: 'original' } }));
  return { dark: isDark, mode, source: 'original' };
}

export function applySeed() {
  return applyThemeState({ source: 'original', seed: '' });
}

export function renderPaletteView(container) {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  container.innerHTML = `
    <div class="palette-wrap">
      <section class="wk-panel palette-section archive-registration">
        <div class="archive-section__top"><span class="archive-code">APPEARANCE / ORIGINAL ONLY</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
        <h3 class="palette-title">原色主题</h3>
        <p class="palette-desc">仅保留原色浅色与原色深色两套经典纸面配色。</p>
        <div class="palette-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));margin-top:12px;">
          <button class="palette-card${!isDark ? ' is-on' : ''}" data-orig-mode="light" type="button">
            <span class="palette-card__bars"><i style="background:#FDFCFA"></i><i style="background:#EEEDE8"></i><i style="background:#181818"></i></span>
            <span class="palette-card__name">原色浅色</span>
          </button>
          <button class="palette-card${isDark ? ' is-on' : ''}" data-orig-mode="dark" type="button">
            <span class="palette-card__bars"><i style="background:#191919"></i><i style="background:#262626"></i><i style="background:#F2F2F0"></i></span>
            <span class="palette-card__name">原色深色</span>
          </button>
        </div>
      </section>
    </div>`;
  container.querySelectorAll('[data-orig-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyThemeState({ themeMode: btn.dataset.origMode });
      renderPaletteView(container);
    });
  });
}

function mountQuickSheet() {
  const grid = document.getElementById('themeGrid');
  const sheet = document.getElementById('themeSheet');
  if (!grid || !sheet) return;

  const paintQuick = () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const items = [
      { label: '原色浅色', mode: 'light', bars: ['#FDFCFA', '#EEEDE8', '#181818'] },
      { label: '原色深色', mode: 'dark', bars: ['#191919', '#262626', '#F2F2F0'] },
    ];
    grid.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
    grid.innerHTML = items
      .map((item) => {
        const bars = item.bars.map((c) => `<i style="background:${c}"></i>`).join('');
        const on = (item.mode === 'dark') === isDark;
        return `<button class="theme-card${on ? ' is-on' : ''}" data-orig-mode="${item.mode}" aria-label="${item.label}">
          <span class="theme-card__bars">${bars}</span>
          <span class="theme-card__name">${item.label}</span>
        </button>`;
      })
      .join('');
  };
  paintQuick();

  grid.addEventListener('click', (e) => {
    const card = e.target.closest('.theme-card');
    if (!card) return;
    applyThemeState({ themeMode: card.dataset.origMode || 'light' });
    paintQuick();
  });
  window.addEventListener('wk:theme-change', paintQuick);

  document.getElementById('themeBtn')?.addEventListener('click', () => {
    sheet.hidden = false;
    sheet.inert = false;
  });
  document.getElementById('themeClose')?.addEventListener('click', () => {
    sheet.hidden = true;
    sheet.inert = true;
  });
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) {
      sheet.hidden = true;
      sheet.inert = true;
    }
  });
}

applyThemeState();
mountQuickSheet();
if (new URLSearchParams(location.search).has('theme')) {
  const sheet = document.getElementById('themeSheet');
  if (sheet) {
    sheet.hidden = false;
    sheet.inert = false;
  }
}

window.wkTheme = {
  applySeed,
  applyThemeState,
  getSeed,
  getState: getThemeState,
  renderPaletteView,
};
