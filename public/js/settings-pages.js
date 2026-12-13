/**
 * 完整设置体系子页引擎（settings-pages.js）
 * 对照：pages.dart (SettingsPage) / feature_pages.dart / font_settings_page.dart /
 *       low_performance_page.dart / haptic_settings_page.dart / backup_page.dart
 */
import { haptics } from './haptics.js';
import { hydrateArchiveIcons } from './archive-icons.js';
import { applyThemeState } from './theme.js';
import { localDB } from './local-db.js';
import {
  FOLLOW_APP,
  appFontChoice,
  applyAppFont,
  deleteFont,
  downloadCatalogFont,
  ensureFontFace,
  ensureFontFaceForChoice,
  fontChoiceLabel,
  fontCssStack,
  fontFileAccept,
  fontOptions,
  getCatalogState,
  getCatalogSync,
  installAppFontRuntime,
  isBuiltinChoice,
  loadFontCatalog,
  readerFontLabel,
  uploadFontFile,
} from './fonts.js';

// App 界面字体在任意页面（书架 / 阅读器 / 设置）都要能立即生效；
// 这里只安装一次运行时，实际应用在 DOMContentLoaded 后接管 glass.js 的收尾。
installAppFontRuntime();
import {
  HAPTIC_CATEGORIES,
  getAppPrefs,
  saveAppPrefs,
  resetEffectsPrefs,
  getThemeState,
  getReaderSettings,
  saveReaderSettings,
  getHapticPrefs,
  saveHapticPrefs,
  saveHapticCategory,
  setAllHapticStrength,
  getHistory,
  getBookmarks,
  getShelfIds,
  getCategories,
  getStats,
  saveMomentPrefs,
  exportBackupPayload,
  parseBackupJson,
  applyBackupPayload,
} from './store.js';

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function notifyVisualPrefs() {
  window.wkApplyVisualPrefs?.();
  window.dispatchEvent(new CustomEvent('wk:prefs-change'));
}

/* ---------------- P2-09：界面语言 4 项（跟随系统 / 简中 / 港繁 / 台繁） ---------------- */

const LANGUAGE_OPTIONS = Object.freeze([
  { id: 'system', label: '跟随系统', hint: '按操作系统语言自动选择' },
  { id: 'zh-CN', label: '简体中文', hint: '简体字与大陆用语' },
  { id: 'zh-HK', label: '繁體中文 · 香港', hint: '香港字形与用词' },
  { id: 'zh-TW', label: '繁體中文 · 台灣', hint: '台灣字形与用词' },
]);

/** 系统语言 → 支持的 3 种中文（对齐 app_language.dart 的 chineseLocale）。 */
function detectSystemLanguage() {
  try {
    const raw = String(navigator.languages?.[0] || navigator.language || 'zh-CN').toLowerCase();
    if (/hk|mo|hant-hk/.test(raw)) return 'zh-HK';
    if (/tw|hant/.test(raw)) return 'zh-TW';
    return 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

function currentLanguageState() {
  const appearance = getAppPrefs().appearance || {};
  const followSystem = appearance.followSystem === true || appearance.language === 'system';
  const stored = ['zh-CN', 'zh-HK', 'zh-TW'].includes(appearance.language) ? appearance.language : 'zh-CN';
  return { followSystem, stored, effective: followSystem ? detectSystemLanguage() : stored };
}

/** 真实把语言写进页面：i18n 运行时优先，其次 documentElement。 */
function applyInterfaceLanguage(language, { persist = false } = {}) {
  const code = ['zh-CN', 'zh-HK', 'zh-TW'].includes(language) ? language : 'zh-CN';
  try {
    if (window.wkI18n?.setLang) window.wkI18n.setLang(code, { persist: false });
  } catch {
    /* ignore */
  }
  if (document.documentElement.lang !== code) document.documentElement.lang = code;
  if (document.documentElement.dataset.lang !== code) document.documentElement.dataset.lang = code;
  if (persist) {
    saveAppPrefs({ appearance: { language: code, followSystem: false } });
  }
  return code;
}

function setInterfaceLanguage(optionId) {
  if (optionId === 'system') {
    const effective = detectSystemLanguage();
    saveAppPrefs({ appearance: { language: effective, followSystem: true } });
    applyInterfaceLanguage(effective);
    return { followSystem: true, effective };
  }
  const code = ['zh-CN', 'zh-HK', 'zh-TW'].includes(optionId) ? optionId : 'zh-CN';
  saveAppPrefs({ appearance: { language: code, followSystem: false } });
  applyInterfaceLanguage(code);
  return { followSystem: false, effective: code };
}

/** 启动/系统语言变化时，若用户选择「跟随系统」则刷新界面语言。 */
function refreshFollowSystemLanguage() {
  const state = currentLanguageState();
  if (!state.followSystem) return state.effective;
  const applied = applyInterfaceLanguage(state.effective);
  try {
    const prefs = getAppPrefs();
    if (prefs.appearance?.language !== applied) saveAppPrefs({ appearance: { language: applied } });
  } catch {
    /* ignore */
  }
  return applied;
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', refreshFollowSystemLanguage, { once: true });
  } else {
    setTimeout(refreshFollowSystemLanguage, 0);
  }
  window.addEventListener('languagechange', refreshFollowSystemLanguage);
}

/* ---------------- P2-09：强制竖屏 ---------------- */

const FORCE_PORTRAIT_ATTR = 'data-wk-force-portrait';

function readForcePortrait() {
  return getAppPrefs().usage?.forcePortrait === true;
}

async function applyForcePortrait(enabled, { announce = false } = {}) {
  saveAppPrefs({ usage: { forcePortrait: !!enabled } });
  document.documentElement.setAttribute(FORCE_PORTRAIT_ATTR, enabled ? '1' : '0');
  let locked = false;
  try {
    if (enabled && screen.orientation?.lock) {
      await screen.orientation.lock('portrait-primary');
      locked = true;
    } else if (!enabled && screen.orientation?.unlock) {
      screen.orientation.unlock();
      locked = true;
    }
  } catch {
    locked = false;
  }
  window.dispatchEvent(new CustomEvent('wk:force-portrait-change', { detail: { enabled: !!enabled, locked } }));
  if (announce) {
    window.wkToast?.(
      enabled
        ? locked
          ? '已锁定竖屏'
          : '已记录强制竖屏偏好（当前浏览器不支持方向锁定，移动端 PWA 生效）'
        : '已恢复屏幕方向跟随系统'
    );
  }
  return { enabled: !!enabled, locked };
}

if (typeof document !== 'undefined') {
  document.documentElement.setAttribute(FORCE_PORTRAIT_ATTR, readForcePortrait() ? '1' : '0');
}

const SPREAD_STORAGE_KEY = 'wk.spread';
const SPREAD_MIN_VIEWPORT = 880;

/** 双页对开偏好：localStorage['wk.spread'] === '1'（阅读器 reader-engine.js 同键） */
function readSpreadPref() {
  try {
    const raw = window.localStorage.getItem(SPREAD_STORAGE_KEY);
    // N05：阅读器 readSpreadPreference() 在未写入时默认「开启」（null → true）。
    // 设置页原来把 null 当关闭，导致「界面显示已关、进阅读器却是双栏」。
    if (raw === null) return true;
    return raw === '1';
  } catch {
    return false;
  }
}

function spreadHintText(enabled) {
  const width = Number(window.innerWidth) || 0;
  const engine = window.wkSpread;
  if (!enabled) {
    return '当前关闭：开启后仅宽屏且横排分页时生效，竖排自动单栏。';
  }
  if (width > 0 && width < SPREAD_MIN_VIEWPORT) {
    return '阅读器保持单栏，窗口够宽后会自动切双页。';
  }
  if (engine && typeof engine.isActive === 'function') {
    return engine.isActive()
      ? `当前视口 ${width}px ≥ ${SPREAD_MIN_VIEWPORT}px：双页对开已生效。`
      : `当前视口 ${width}px ≥ ${SPREAD_MIN_VIEWPORT}px：偏好已开启，进入阅读器并选择「横排 + 分页」后生效。`;
  }
  return `当前视口 ${width}px ≥ ${SPREAD_MIN_VIEWPORT}px：进入阅读器并选择「横排 + 分页」后生效。`;
}

function makeFeatureEntry({ id = '', icon = 'settings', title, subtitle }) {
  return `
    <button class="wk-panel feature-entry archive-registration"${id ? ` id="${id}"` : ''}>
      <span class="feature-entry__icon" data-arch-icon="${icon}"><svg></svg></span>
      <div class="feature-entry__copy">
        <strong>${esc(title)}</strong>
        <span>${esc(subtitle)}</span>
      </div>
      <span class="feature-entry__arrow" data-arch-icon="chev-r"><svg></svg></span>
    </button>
  `;
}

/* ---------------- 1. 设置总页（SYSTEM / PREFERENCES） ---------------- */

export function renderSettingsHub(body, { pushRoute }) {
  const prefs = getAppPrefs();
  const hapticsPref = getHapticPrefs();
  const themeState = getThemeState();

  body.innerHTML = `
    <div class="settings-group-list">
      ${makeFeatureEntry({
        id: 'setUsageBtn',
        icon: 'layers',
        title: '使用方式',
        subtitle: `${prefs.usage.directReading ? '点书直读 · ' : ''}启动进入 ${
          { discover: '发现', shelf: '书架', local: '本地' }[prefs.usage.startPage] || '发现'
        }${prefs.usage.combinedShelf ? ' · 合并书架' : ''}`,
      })}
      ${makeFeatureEntry({
        id: 'setReadingBtn',
        icon: 'palette',
        title: '阅读与外观',
        subtitle: `外观：${prefs.appearance.themeMode === 'dark' ? '原色深色' : '原色浅色'}`,
      })}
      ${makeFeatureEntry({
        id: 'setEffectsBtn',
        icon: 'haptics',
        title: '性能与动效',
        subtitle: `模糊 ${prefs.effects.glassBlur} · 不透明 ${Math.round(prefs.effects.glassOpacity * 100)}% · 触感${
          hapticsPref.enabled ? '已开启' : '已关闭'
        }`,
      })}
      ${makeFeatureEntry({
        id: 'setStorageBtn',
        icon: 'archive',
        title: '数据与存储',
        subtitle: `${getHistory().length} 条阅读历史 · 备份与恢复`,
      })}
    </div>
  `;

  body.querySelector('#setUsageBtn')?.addEventListener('click', () => pushRoute('settings/usage'));
  body.querySelector('#setReadingBtn')?.addEventListener('click', () => pushRoute('settings/reading'));
  body.querySelector('#setEffectsBtn')?.addEventListener('click', () => pushRoute('settings/effects'));
  body.querySelector('#setStorageBtn')?.addEventListener('click', () => pushRoute('settings/storage'));

  hydrateArchiveIcons(body);
}

/* SYNC：本地 Tab 双区 3D 开关（localStorage 为主，appPrefs.usage 同步镜像）。 */
function localDual3dEnabled() {
  try {
    const raw = window.localStorage.getItem('wk.localDual3d');
    if (raw === '0') return false;
    if (raw === '1') return true;
    return getAppPrefs().usage.localDual3d !== false;
  } catch {
    return true;
  }
}

/* ---------------- 2. 使用方式（SYSTEM / USAGE） ---------------- */

export function renderUsageSettings(body) {
  const render = () => {
    const u = getAppPrefs().usage;
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">点书直接阅读</div>
              <div class="wk-switch-row__desc">点击书封或条目时跳过详情页，直接进入阅读器</div>
            </div>
            <button class="wk-switch" id="uDirectSwitch" role="switch" aria-checked="${u.directReading ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          ${
            u.directReading
              ? `<div style="padding-top:4px;">
                   <div class="wk-sheet-subhead">适用页面</div>
                   <div class="wk-choice-group">
                     ${[
                       { id: 'discover', label: '发现' },
                       { id: 'shelf', label: '书架' },
                       { id: 'local', label: '本地' },
                     ]
                       .map(
                         (p) =>
                           `<button class="wk-choice-chip${(u.directPages || []).includes(p.id) ? ' is-on' : ''}" data-dpage="${p.id}">${p.label}</button>`
                       )
                       .join('')}
                   </div>
                 </div>`
              : ''
          }
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row__title">启动页面</div>
          <div class="wk-switch-row__desc">每次打开轻小说文库默认进入的主页面</div>
          <div class="wk-choice-group">
            ${[
              { id: 'discover', label: '发现' },
              { id: 'shelf', label: '书架' },
              { id: 'local', label: '本地' },
            ]
              .map(
                (p) =>
                  `<button class="wk-choice-chip${u.startPage === p.id ? ' is-on' : ''}" data-start="${p.id}">${p.label}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">启动时继续阅读</div>
              <div class="wk-switch-row__desc">有最近阅读记录时自动打开上次读到的小说</div>
            </div>
            <button class="wk-switch" id="uResumeSwitch" role="switch" aria-checked="${u.openRecentOnLaunch ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">合并书架</div>
              <div class="wk-switch-row__desc">将本地书籍入口收敛进「书架」顶栏，减少底部栏位</div>
            </div>
            <button class="wk-switch" id="uCombineSwitch" role="switch" aria-checked="${u.combinedShelf ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">离线时自动适配</div>
              <div class="wk-switch-row__desc">断网时仅展示离线已缓存及本地自托管书籍</div>
            </div>
            <button class="wk-switch" id="uOfflineSwitch" role="switch" aria-checked="${u.adaptWhenOffline ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">本地阅读器模式</div>
              <div class="wk-switch-row__desc">隐藏发现推荐页，仅保留本地/书架与我的档案</div>
            </div>
            <button class="wk-switch" id="uLocalModeSwitch" role="switch" aria-checked="${u.localReaderMode ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">本地 Tab 双区 3D</div>
              <div class="wk-switch-row__desc">「本地」页上方显示立体书架、下方保留本机与公共书库列表；关闭后仅保留平铺列表</div>
            </div>
            <button class="wk-switch" id="uLocalDual3dSwitch" role="switch" aria-checked="${localDual3dEnabled() ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <div class="wk-switch-row" data-force-portrait-row>
            <div>
              <div class="wk-switch-row__title">强制竖屏</div>
              <div class="wk-switch-row__desc">手机 / PWA 中锁定竖屏阅读；桌面浏览器不支持方向锁定时仅记录偏好</div>
            </div>
            <button class="wk-switch" id="uForcePortraitSwitch" role="switch" aria-checked="${u.forcePortrait === true ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
        </div>
      </div>
    `;

    body.querySelector('#uDirectSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ usage: { directReading: !getAppPrefs().usage.directReading } });
      notifyVisualPrefs();
      render();
    });
    body.querySelectorAll('[data-dpage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptics.play('selection');
        const set = new Set(getAppPrefs().usage.directPages || []);
        if (set.has(btn.dataset.dpage)) set.delete(btn.dataset.dpage);
        else set.add(btn.dataset.dpage);
        saveAppPrefs({ usage: { directPages: [...set] } });
        render();
      });
    });
    body.querySelectorAll('[data-start]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptics.play('selection');
        saveAppPrefs({ usage: { startPage: btn.dataset.start } });
        render();
      });
    });
    body.querySelector('#uResumeSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ usage: { openRecentOnLaunch: !getAppPrefs().usage.openRecentOnLaunch } });
      render();
    });
    body.querySelector('#uCombineSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ usage: { combinedShelf: !getAppPrefs().usage.combinedShelf } });
      notifyVisualPrefs();
      render();
    });
    body.querySelector('#uOfflineSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ usage: { adaptWhenOffline: !getAppPrefs().usage.adaptWhenOffline } });
      render();
    });
    body.querySelector('#uLocalModeSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ usage: { localReaderMode: !getAppPrefs().usage.localReaderMode } });
      notifyVisualPrefs();
      render();
    });
    body.querySelector('#uLocalDual3dSwitch')?.addEventListener('click', () => {
      const next = !localDual3dEnabled();
      try {
        localStorage.setItem('wk.localDual3d', next ? '1' : '0');
      } catch {}
      saveAppPrefs({ usage: { localDual3d: next } });
      window.dispatchEvent(new CustomEvent('wk:local-dual-change'));
      render();
    });
    body.querySelector('#uForcePortraitSwitch')?.addEventListener('click', async () => {
      haptics.play('selection');
      await applyForcePortrait(!readForcePortrait(), { announce: true });
      render();
    });
  };
  render();
}

/* ---------------- 3. 阅读与外观（SYSTEM / READING） + 字体子页 ---------------- */

export function renderReadingSettings(body, { pushRoute }) {
  const render = () => {
    const app = getAppPrefs().appearance;
    const languageState = currentLanguageState();
    const themeSt = getThemeState();
    const readerSt = getReaderSettings();

    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row__title">原色主题</div>
          <div class="wk-seg" id="appThemeModeSeg" style="width:100%;">
            <button class="wk-seg__btn${app.themeMode !== 'dark' ? ' is-active' : ''}" data-tmode="light" style="flex:1;">原色浅色</button>
            <button class="wk-seg__btn${app.themeMode === 'dark' ? ' is-active' : ''}" data-tmode="dark" style="flex:1;">原色深色</button>
          </div>
        </div>

        <div class="wk-panel settings-card archive-registration" data-lang-card>
          <div class="wk-switch-row__title">界面语言 · 4 项</div>
          <div class="wk-switch-row__desc">跟随系统或固定为简体 / 香港繁體 / 台灣繁體；切换后全站文案立即生效。</div>
          <button type="button" class="wk-choice-chip${languageState.followSystem ? ' is-on' : ''}" id="langFollowBtn" data-lang-option="system" aria-pressed="${languageState.followSystem ? 'true' : 'false'}" style="width:100%;justify-content:space-between;height:38px;margin:4px 0 8px;">
            <span>跟随系统</span>
            <small style="font-weight:400;color:var(--wk-on-surface-variant,#646b62);">${languageState.followSystem ? `当前：${languageState.effective}` : detectSystemLanguage()}</small>
          </button>
          <div class="wk-seg" id="appLangSeg" style="width:100%;">
            <button class="wk-seg__btn${!languageState.followSystem && languageState.effective === 'zh-CN' ? ' is-active' : ''}" data-lang="zh-CN" style="flex:1;">简体中文</button>
            <button class="wk-seg__btn${!languageState.followSystem && languageState.effective === 'zh-HK' ? ' is-active' : ''}" data-lang="zh-HK" style="flex:1;">繁體中文 · 香港</button>
            <button class="wk-seg__btn${!languageState.followSystem && languageState.effective === 'zh-TW' ? ' is-active' : ''}" data-lang="zh-TW" style="flex:1;">繁體中文 · 台灣</button>
          </div>
          <p class="wk-switch-row__desc" style="margin:6px 0 0;">已选：<strong>${languageState.followSystem ? '跟随系统' : languageState.effective}</strong></p>
        </div>

        <div class="wk-panel settings-card archive-registration" id="spreadCard">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">双页对开</div>
              <div class="wk-switch-row__desc">≥880px 且横排分页时左右双栏对开；竖排 / 滚动 / 窄屏自动单栏</div>
            </div>
            <button class="wk-switch" id="spreadSwitch" role="switch" aria-checked="${readSpreadPref() ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <p class="wk-switch-row__desc" id="spreadHint" style="margin:0;"></p>
        </div>

        ${makeFeatureEntry({
          id: 'goFontsBtn',
          icon: 'book',
          title: '字体设置',
          subtitle: `App：${fontChoiceLabel(app.appFont)} · 阅读器：${readerFontLabel(readerSt)}`,
        })}

        ${makeFeatureEntry({
          id: 'goMomentsBtn',
          icon: 'wand',
          title: '阅读纪念',
          subtitle: '纪念风格、阅读里程碑与书页终点',
        })}

        ${makeFeatureEntry({
          id: 'goDictionaryBtn',
          icon: 'book',
          title: '离线词典',
          subtitle: (() => {
            const count = Number(window.wkDictionaryCount || 0);
            return count > 0
              ? `已导入 ${count} 部 StarDict 词典 · 本机 IndexedDB`
              : 'StarDict 词库管理 · 本机 IndexedDB';
          })(),
        })}

        ${makeFeatureEntry({
          id: 'goIllustLayoutBtn',
          icon: 'image',
          title: '插图排版',
          subtitle: '插图宽度 / 对齐 / 最大高度 / 图注 / 点击查看大图',
        })}

        ${makeFeatureEntry({
          id: 'goVoiceBtn',
          icon: 'waveform',
          title: '自定义语音接口',
          subtitle: 'OpenAI / 自建 JSON 语音接口 · 与阅读器听书共用一份配置',
        })}
      </div>
    `;

    body.querySelectorAll('[data-tmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptics.play('selection');
        const mode = btn.dataset.tmode;
        applyThemeState({ themeMode: mode });
        render();
      });
    });
    body.querySelectorAll('[data-lang]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        // i18n.js 在 document 上还挂着旧的三语委托；这里停止冒泡，避免它把
        // 「跟随系统」归一成简体后覆盖刚写入的偏好。
        event.stopPropagation();
        haptics.play('selection');
        setInterfaceLanguage(btn.dataset.lang);
        render();
      });
    });
    body.querySelector('#langFollowBtn')?.addEventListener('click', (event) => {
      event.stopPropagation();
      haptics.play('selection');
      const next = currentLanguageState().followSystem ? null : 'system';
      if (next) setInterfaceLanguage('system');
      else {
        // 再次点击「跟随系统」= 固定为当前系统语言，避免误触后无法退出。
        setInterfaceLanguage(detectSystemLanguage());
      }
      render();
    });
    body.querySelector('#goPaletteBtn')?.addEventListener('click', () => pushRoute('palette'));
    body.querySelector('#goFontsBtn')?.addEventListener('click', () => pushRoute('settings/fonts'));
    body.querySelector('#goMomentsBtn')?.addEventListener('click', () => openSettingsSubpage('settings/moments'));
    body.querySelector('#goDictionaryBtn')?.addEventListener('click', () => openSettingsSubpage('settings/dictionary'));
    body
      .querySelector('#goIllustLayoutBtn')
      ?.addEventListener('click', () => openSettingsSubpage('settings/illust-layout'));
    body.querySelector('#goVoiceBtn')?.addEventListener('click', () => openSettingsSubpage('settings/voice'));

    const spreadHintEl = body.querySelector('#spreadHint');
    const paintSpreadHint = () => {
      if (!spreadHintEl) return;
      spreadHintEl.textContent = spreadHintText(readSpreadPref());
    };
    paintSpreadHint();
    body.querySelector('#spreadSwitch')?.addEventListener('click', () => {
      haptics.play('selection');
      const next = !readSpreadPref();
      try {
        window.localStorage.setItem(SPREAD_STORAGE_KEY, next ? '1' : '0');
      } catch {
        /* 隐私模式不可写时保持当前行为 */
      }
      try {
        if (window.wkSpread && typeof window.wkSpread.setEnabled === 'function') {
          window.wkSpread.setEnabled(next);
        }
      } catch (error) {
        console.warn('[settings] wkSpread.setEnabled 调用失败：', error);
      }
      window.dispatchEvent(new CustomEvent('wk:spread-change', { detail: { enabled: next } }));
      render();
    });
    // 视口跨过 880px 阈值时刷新说明（元素被重渲染后自行解绑）
    const onSpreadResize = () => {
      if (!spreadHintEl || !spreadHintEl.isConnected) {
        window.removeEventListener('resize', onSpreadResize);
        return;
      }
      paintSpreadHint();
    };
    window.addEventListener('resize', onSpreadResize, { passive: true });

    hydrateArchiveIcons(body);
    requestAnimationFrame(() => window.wkSyncSegs?.(body));
  };
  render();
}

/* ---------------- 3.1 字体子页（APP 字体 / 阅读器正文字体分离） ---------------- */

const READER_SAMPLE_TEXT = '雨声敲打着图书馆的旧玻璃窗，书脊背面的编号在暖黄灯光下泛出柔和光泽。';
const APP_SAMPLE_TEXT = '「所谓轻小说，就是在深夜的台灯下依然能闻到纸页微光的梦。」';

function fontSizeLabel(bytes) {
  const size = Number(bytes) || 0;
  if (size <= 0) return '体积未知';
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KiB`;
  return `${(size / 1048576).toFixed(1)} MiB`;
}

function fontSourceLabel(source) {
  const raw = String(source || '').trim();
  if (!raw || raw === 'upload') return '本地导入';
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
    if (url.hostname) return url.hostname.replace(/^www\./, '');
  } catch {}
  return raw.length > 42 ? `${raw.slice(0, 42)}…` : raw;
}

function fontLicenseLabel(license) {
  const raw = String(license || '').trim();
  if (!raw) return '许可见来源';
  return raw.length > 28 ? `${raw.slice(0, 28)}…` : raw;
}

function readerRawChoice() {
  const reader = getReaderSettings();
  if (reader.fontFamily != null && reader.fontFamily !== '') return reader.fontFamily;
  return reader.font || 'serif';
}

function downloadStageText(id, state) {
  const seconds = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
  if (state.stage === 'validating') return '正在校验并写入字体缓存…';
  return `正在下载并校验… ${seconds}s（最长约 60s）`;
}

export function renderFontSettings(body) {
  let catalog = getCatalogSync();
  const initialState = getCatalogState();
  let catalogError = initialState.error || '';
  let loading = initialState.loading;
  let busy = '';
  let upload = null;
  let pendingDelete = '';
  let deleteTimer = 0;
  let ticker = 0;
  let warmKey = '';
  const downloads = new Map();
  const rowErrors = new Map();
  let appNotice = '';
  let readerNotice = '';

  const ensureTicker = () => {
    if (ticker) return;
    ticker = setInterval(() => {
      if (!body.isConnected || !downloads.size) {
        clearInterval(ticker);
        ticker = 0;
        return;
      }
      body.querySelectorAll('[data-font-elapsed]').forEach((el) => {
        const state = downloads.get(el.dataset.fontElapsed);
        if (state) el.textContent = downloadStageText(el.dataset.fontElapsed, state);
      });
    }, 1000);
  };

  const warmPreviews = () => {
    // 对账前不注入任何缓存字体：先等 /api/fonts 返回，避免失效缓存触发 404
    if (!getCatalogState().validatedAt) return;
    const entries = catalog.filter((entry) => entry.downloaded || entry.custom);
    const key = entries.map((entry) => entry.id).join(',');
    if (key === warmKey) return;
    warmKey = key;
    const queue = entries.slice();
    const idle =
      typeof window.requestIdleCallback === 'function'
        ? (fn) => window.requestIdleCallback(fn, { timeout: 1200 })
        : (fn) => setTimeout(fn, 160);
    const run = async () => {
      if (!body.isConnected) return;
      const entry = queue.shift();
      if (!entry) return;
      // 字体可能在预览队列等待期间被删除：先复核目录，避免发出必然 404 的文件请求
      if (!getCatalogSync().some((font) => font.id === entry.id)) {
        idle(run);
        return;
      }
      try {
        await ensureFontFace(entry);
      } catch {}
      idle(run);
    };
    if (queue.length) idle(run);
  };

  const chipHtml = (options, attr, selected) =>
    options
      .map(
        (option) =>
          `<button class="wk-choice-chip${selected === option.id ? ' is-on' : ''}${
            option.kind === 'missing' ? ' is-missing' : ''
          }" data-${attr}="${esc(option.id)}" title="${esc(option.sub || option.name)}"${
            busy ? ' disabled' : ''
          }>${esc(option.name)}</button>`
      )
      .join('');

  const catalogRowHtml = (entry) => {
    const downloading = downloads.get(entry.id);
    const failure = rowErrors.get(entry.id);
    const available = entry.downloaded || entry.custom;
    let action = '';
    if (downloading) {
      action = `<span class="font-status-line font-status-line--nowrap" data-font-elapsed="${esc(
        entry.id
      )}">${downloadStageText(entry.id, downloading)}</span>`;
    } else if (available) {
      action = `<button class="wk-glass-text-btn wk-glass-text-btn--danger" data-font-delete="${esc(
        entry.id
      )}"${busy ? ' disabled' : ''}>${pendingDelete === entry.id ? '再次点击确认' : '删除'}</button>`;
    } else {
      action = `<button class="wk-glass-text-btn" data-font-download="${esc(
        entry.id
      )}"${busy ? ' disabled' : ''}>${failure ? '重试下载' : '下载'}</button>`;
    }
    return `
      <div class="font-catalog-row${available ? ' is-downloaded' : ''}" data-font-row="${esc(entry.id)}">
        <div class="font-catalog-row__copy">
          <div class="font-catalog-row__name">${esc(entry.name)}${
            entry.downloaded ? '<span class="font-badge">已下载</span>' : ''
          }${entry.custom ? '<span class="font-badge font-badge--muted">导入</span>' : ''}${
            downloading ? '<span class="font-badge font-badge--muted">下载中</span>' : ''
          }</div>
          <div class="font-catalog-row__meta">来源 ${esc(fontSourceLabel(entry.source))} · 许可 ${esc(
            fontLicenseLabel(entry.license)
          )} · ${fontSizeLabel(entry.size)}</div>
          ${failure ? `<div class="font-error">${esc(failure)}</div>` : ''}
          ${downloading ? '<div class="font-dl-progress" aria-hidden="true"><i></i></div>' : ''}
          ${
            available
              ? `<div class="font-catalog-row__preview" style="font-family:${fontCssStack(
                  entry.id,
                  catalog
                )}">${esc(READER_SAMPLE_TEXT.slice(0, 18))}…</div>`
              : ''
          }
        </div>
        <div class="font-catalog-row__action">${action}</div>
      </div>`;
  };

  const paint = () => {
    const appChoice = appFontChoice();
    const readerChoice = readerRawChoice();
    const appOptions = fontOptions({ reader: false, list: catalog });
    const readerOptions = fontOptions({ reader: true, list: catalog });
    if (!appOptions.some((option) => option.id === appChoice)) {
      appOptions.push({ id: appChoice, name: fontChoiceLabel(appChoice), kind: 'missing' });
    }
    if (!readerOptions.some((option) => option.id === readerChoice)) {
      readerOptions.push({
        id: readerChoice,
        name: fontChoiceLabel(readerChoice),
        kind: readerChoice === FOLLOW_APP ? 'follow' : 'missing',
      });
    }
    const appAvailable =
      isBuiltinChoice(appChoice) || appOptions.some((option) => option.id === appChoice && option.kind !== 'missing');
    const catalogEntries = catalog.filter((entry) => !entry.custom);
    const customEntries = catalog.filter((entry) => entry.custom);
    const errorPanel = catalogError
      ? `<div class="wk-panel settings-card archive-registration">
           <div class="wk-switch-row">
             <div>
               <div class="wk-switch-row__title">字体目录暂不可用</div>
               <div class="wk-switch-row__desc font-error">${esc(catalogError)}</div>
             </div>
             <button class="wk-glass-text-btn" id="fontRetryBtn"${loading ? ' disabled' : ''}>${
               loading ? '读取中…' : '重试'
             }</button>
           </div>
         </div>`
      : '';

    body.innerHTML = `
      <div class="settings-stack" id="fontSettingsRoot">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">App 界面字体</div>
          <div class="wk-choice-group" id="appFontChoices">${chipHtml(appOptions, 'app-font', appChoice)}</div>
          <div class="font-preview-box" id="appFontPreview" style="font-family:${fontCssStack(appChoice, catalog)}">
            ${APP_SAMPLE_TEXT}<span class="font-preview-box__tail">—— App 界面即时预览</span>
          </div>
          <div class="font-status-line${appAvailable ? '' : ' font-error'}" id="appFontStatus">${
            appAvailable
              ? `已应用到页面标题与正文；当前：${esc(fontChoiceLabel(appChoice))}`
              : `当前选择「${esc(fontChoiceLabel(appChoice))}」未下载，界面暂时回退系统字体。`
          }</div>
          ${appNotice ? `<div class="font-status-line font-error">${esc(appNotice)}</div>` : ''}
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">阅读器正文字体</div>
          <div class="wk-choice-group" id="readerFontChoices">${chipHtml(
            readerOptions,
            'reader-font',
            readerChoice
          )}</div>
          <div class="font-preview-box" id="readerFontPreview" style="font-family:${fontCssStack(
            readerChoice,
            catalog
          )}">${READER_SAMPLE_TEXT}</div>
          <div class="font-status-line">${
            readerChoice === FOLLOW_APP
              ? `正文跟随 App 界面字体（当前：${esc(fontChoiceLabel(appChoice))}）`
              : `阅读器正文通过 --r-font-family 使用「${esc(readerFontLabel(getReaderSettings()))}」，进入阅读页生效。`
          }</div>
          ${readerNotice ? `<div class="font-status-line font-error">${esc(readerNotice)}</div>` : ''}
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">导入本地字体</div>
              <div class="wk-switch-row__desc">选择 TTF / OTF 字体文件（单款 32 MiB 以内），上传后可在上面分别设为 App 或阅读器字体。</div>
            </div>
            <button class="wk-glass-text-btn" id="fontUploadBtn"${busy ? ' disabled' : ''}>选择字体文件</button>
          </div>
          <input type="file" id="fontFileInput" accept="${fontFileAccept()}" hidden>
          <div class="font-status-line${upload && upload.kind === 'error' ? ' font-error' : ''}" id="fontUploadState">${
            upload ? esc(upload.text) : '支持 TTF、OTF；字体只会保存在本机服务端目录中。'
          }</div>
        </div>

        ${errorPanel}

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">可下载字体 · ${catalogEntries.length} 款</div>
          ${
            loading && !catalogEntries.length
              ? '<div class="font-status-line">正在读取字体目录…</div>'
              : catalogEntries.length
                ? `<div class="font-catalog" id="fontCatalogList">${catalogEntries.map(catalogRowHtml).join('')}</div>`
                : `<div class="font-status-line">${catalogError ? '字体目录暂不可用，稍后重试。' : '字体目录为空。'}</div>`
          }
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">我的字体</div>
          ${
            customEntries.length
              ? `<div class="font-catalog" id="fontCustomList">${customEntries.map(catalogRowHtml).join('')}</div>`
              : '<div class="font-status-line">尚未导入字体。上传 TTF / OTF 后会出现在这里。</div>'
          }
        </div>
      </div>
    `;
    if (downloads.size) ensureTicker();
    warmPreviews();
  };

  const reloadCatalog = async (force) => {
    loading = true;
    catalogError = '';
    paint();
    try {
      catalog = await loadFontCatalog({ force });
      catalogError = '';
    } catch (err) {
      catalogError = (err && err.message) || '字体目录读取失败';
    }
    loading = false;
    paint();
  };

  const chooseApp = async (id) => {
    if (busy) return;
    busy = `app:${id}`;
    appNotice = '';
    paint();
    try {
      if (!isBuiltinChoice(id)) await ensureFontFaceForChoice(id, catalog);
      saveAppPrefs({ appearance: { appFont: id } });
      applyAppFont();
      notifyVisualPrefs();
      haptics.play('selection');
    } catch (err) {
      appNotice = `「${fontChoiceLabel(id)}」应用失败：${(err && err.message) || '字体加载失败'}`;
      haptics.play('error');
    }
    busy = '';
    paint();
  };

  const chooseReader = async (id) => {
    if (busy) return;
    busy = `reader:${id}`;
    readerNotice = '';
    paint();
    try {
      if (id !== FOLLOW_APP && !isBuiltinChoice(id)) await ensureFontFaceForChoice(id, catalog);
      saveReaderSettings({ fontFamily: id, font: id });
      haptics.play('selection');
    } catch (err) {
      readerNotice = `「${fontChoiceLabel(id)}」选择失败：${(err && err.message) || '字体加载失败'}`;
      haptics.play('error');
    }
    busy = '';
    paint();
  };

  const startDownload = async (id) => {
    if (busy || downloads.has(id)) return;
    rowErrors.delete(id);
    downloads.set(id, { startedAt: Date.now(), stage: 'downloading' });
    paint();
    try {
      await downloadCatalogFont(id, {
        onStage: (stage) => {
          const state = downloads.get(id);
          if (!state) return;
          state.stage = stage;
          const el = [...body.querySelectorAll('[data-font-elapsed]')].find((node) => node.dataset.fontElapsed === id);
          if (el) el.textContent = downloadStageText(id, state);
        },
      });
      catalog = getCatalogSync();
      haptics.play('success');
    } catch (err) {
      rowErrors.set(id, (err && err.message) || '字体下载未完成，请稍后重试');
      haptics.play('error');
    } finally {
      downloads.delete(id);
      paint();
    }
  };

  const requestDelete = async (id) => {
    if (busy) return;
    if (pendingDelete !== id) {
      pendingDelete = id;
      clearTimeout(deleteTimer);
      deleteTimer = setTimeout(() => {
        pendingDelete = '';
        if (body.isConnected) paint();
      }, 4000);
      paint();
      return;
    }
    pendingDelete = '';
    clearTimeout(deleteTimer);
    busy = `delete:${id}`;
    paint();
    try {
      // 与源实现一致：先把引用回到默认，再删字体，避免删除过程中再注入已删字体
      if (appFontChoice() === id) {
        saveAppPrefs({ appearance: { appFont: 'system' } });
        applyAppFont();
        notifyVisualPrefs();
      }
      if (readerRawChoice() === id) {
        saveReaderSettings({ fontFamily: FOLLOW_APP, font: FOLLOW_APP });
      }
      await deleteFont(id);
      catalog = getCatalogSync();
      haptics.play('success');
    } catch (err) {
      rowErrors.set(id, (err && err.message) || '删除字体失败，请重试');
      haptics.play('error');
    }
    busy = '';
    paint();
  };

  const startUpload = async (file) => {
    if (!file || busy) return;
    if (busy === 'upload') return;
    busy = 'upload';
    upload = { kind: 'working', text: `正在校验并上传「${file.name}」…` };
    paint();
    try {
      const entry = await uploadFontFile(file, {
        onStage: (stage) => {
          if (stage === 'refreshing') upload = { kind: 'working', text: '字体已上传，正在刷新目录…' };
          const el = body.querySelector('#fontUploadState');
          if (el && upload) el.textContent = upload.text;
        },
      });
      catalog = getCatalogSync();
      upload = { kind: 'ok', text: `已导入「${entry.name}」，可在上方选择 App 或阅读器字体。` };
      haptics.play('success');
    } catch (err) {
      upload = { kind: 'error', text: (err && err.message) || '字体导入失败，请重试' };
      haptics.play('error');
    }
    busy = '';
    paint();
  };

  const onClick = (event) => {
    const button = event.target.closest('button');
    if (!button || !body.contains(button) || button.disabled) return;
    const data = button.dataset;
    if (data.appFont) chooseApp(data.appFont);
    else if (data.readerFont) chooseReader(data.readerFont);
    else if (data.fontDownload) startDownload(data.fontDownload);
    else if (data.fontDelete) requestDelete(data.fontDelete);
    else if (button.id === 'fontUploadBtn') body.querySelector('#fontFileInput')?.click();
    else if (button.id === 'fontRetryBtn') reloadCatalog(true);
  };

  const onChange = (event) => {
    if (event.target?.id !== 'fontFileInput') return;
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) startUpload(file);
  };

  paint();
  if (!body.__wkFontsBound) {
    body.__wkFontsBound = true;
    body.addEventListener('click', onClick);
    body.addEventListener('change', onChange);
  }
  // 先用缓存保证已下载字体立刻可选，再后台刷新真实目录（含 downloaded 最新状态）
  loadFontCatalog()
    .then((list) => {
      if (!body.isConnected) return;
      catalog = list;
      catalogError = '';
      loading = false;
      paint();
    })
    .catch((err) => {
      if (!body.isConnected) return;
      catalogError = (err && err.message) || '字体目录读取失败';
      loading = false;
      paint();
    });
}

/* ---------------- 4. 性能与动效（SYSTEM / EFFECTS） + 低性能模式 + 7 分类震动 ---------------- */

export function renderEffectsSettings(body, { pushRoute }) {
  const render = () => {
    const eff = getAppPrefs().effects;
    const hp = getHapticPrefs();
    const strengthMap = { off: '已关闭', light: '轻柔', standard: '标准', strong: '清晰' };

    body.innerHTML = `
      <div class="settings-stack">
        ${makeFeatureEntry({
          id: 'goLowPerfBtn',
          icon: 'sliders',
          title: '低性能设备模式',
          subtitle: eff.lowPerf?.enabled
            ? '已开启 · 按轻量预设精简玻璃与重绘开销'
            : '已关闭 · 完整渲染立体书架与光学玻璃',
        })}

        ${makeFeatureEntry({
          id: 'goFrameRateBtn',
          icon: 'speed',
          title: '帧率与刷新上限偏好',
          subtitle: '自动 / 高刷流畅 / 省电 30fps · 实测 FPS 与动画帧步进',
        })}

        <div class="wk-panel settings-card settings-slider-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">视觉效果 · 玻璃外观</div>
              <div class="wk-switch-row__desc">实时调节悬浮层模糊半径与乳白玻璃不透明度</div>
            </div>
            <button class="wk-glass-text-btn" id="resetGlassBtn">恢复默认</button>
          </div>
          <div class="glass-preview-stage">
            <div class="glass-preview-pill wenku-glass wenku-glass--overlay">液态玻璃实时预览</div>
          </div>
          <label class="wk-range-row">
            <span>模糊度</span>
            <input type="range" id="glassBlurRange" min="0" max="24" step="1" value="${eff.glassBlur}">
            <output id="glassBlurOut">${eff.glassBlur}</output>
          </label>
          <label class="wk-range-row">
            <span>不透明度</span>
            <input type="range" id="glassOpacityRange" min="0" max="100" step="1" value="${Math.round(eff.glassOpacity * 100)}">
            <output id="glassOpacityOut">${Math.round(eff.glassOpacity * 100)}%</output>
          </label>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">减少动态效果</div>
              <div class="wk-switch-row__desc">关闭折纸转场、果冻缩放及封面飞行等高帧动画</div>
            </div>
            <button class="wk-switch" id="reduceMotionSwitch" role="switch" aria-checked="${eff.reduceMotion ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
        </div>

        ${makeFeatureEntry({
          id: 'goHapticsBtn',
          icon: 'haptics',
          title: '触感反馈',
          subtitle: hp.enabled ? `已开启（${strengthMap[hp.strength] || '标准'}）· 7 类交互分级试振` : '已关闭',
        })}
      </div>
    `;

    body.querySelector('#goLowPerfBtn')?.addEventListener('click', () => pushRoute('settings/low-perf'));
    body.querySelector('#goFrameRateBtn')?.addEventListener('click', () => openSettingsSubpage('settings/frame-rate'));
    body.querySelector('#goHapticsBtn')?.addEventListener('click', () => pushRoute('settings/haptics'));
    body.querySelector('#resetGlassBtn')?.addEventListener('click', () => {
      haptics.play('action');
      resetEffectsPrefs();
      notifyVisualPrefs();
      render();
    });
    body.querySelector('#glassBlurRange')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      body.querySelector('#glassBlurOut').textContent = String(v);
      saveAppPrefs({ effects: { glassBlur: v } });
      notifyVisualPrefs();
    });
    body.querySelector('#glassOpacityRange')?.addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      body.querySelector('#glassOpacityOut').textContent = `${pct}%`;
      saveAppPrefs({ effects: { glassOpacity: Number((pct / 100).toFixed(2)) } });
      notifyVisualPrefs();
    });
    body.querySelector('#reduceMotionSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ effects: { reduceMotion: !getAppPrefs().effects.reduceMotion } });
      notifyVisualPrefs();
      render();
    });
    hydrateArchiveIcons(body);
  };
  render();
}

export function renderLowPerfSettings(body) {
  const render = () => {
    const lp = getAppPrefs().effects.lowPerf || {};
    // P2-09：6 个开关按「玻璃与模糊 / 交互动效 / 书架呈现」3 组语义分组。
    const groups = [
      {
        id: 'glass',
        title: '玻璃与模糊',
        desc: '关闭后减少实时合成开销，卡片与弹层改用纯实心纸面。',
        items: [
          { key: 'keepGlass', title: '保留液态玻璃背景色透光', desc: '关闭后卡片/底栏直接使用纯实心纸面' },
          { key: 'keepBlur', title: '保留弹层实时高斯模糊', desc: '影响底部抽屉与快速搜索菜单' },
          { key: 'keepEdgeBlur', title: '保留边缘折射滤镜', desc: '影响悬浮 Dock 与主胶囊按钮折射光晕' },
        ],
      },
      {
        id: 'motion',
        title: '交互动效',
        desc: '决定页面转场、弹簧与折纸图标的动态开销。',
        items: [
          { key: 'keepMotion', title: '保留转场与弹簧动效', desc: '关闭后跳过页面与菜单的弹簧过渡' },
          { key: 'keepIconMotion', title: '保留折纸三段动态图标', desc: '关闭后点击按钮图标不再播放弹性拆解' },
        ],
      },
      {
        id: 'shelf',
        title: '书架呈现',
        desc: '立体书架是低性能设备上最重的合成层。',
        items: [{ key: 'keep3dShelf', title: '保留立体 3D 书架', desc: '关闭后自动切换为轻量平面书籍封面横滑轮播' }],
      },
    ];

    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">开启低性能设备模式</div>
              <div class="wk-switch-row__desc">关闭耗时的毛玻璃合成与 3D 透视书架，显著提升老旧手机帧率</div>
            </div>
            <button class="wk-switch" id="lpMasterSwitch" role="switch" aria-checked="${lp.enabled ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          ${
            lp.enabled
              ? `<div style="display:flex;justify-content:flex-end;">
                   <button class="wk-glass-text-btn" id="lpPresetBtn">恢复轻量预设（全部关闭）</button>
                 </div>`
              : ''
          }
        </div>

        ${groups
          .map(
            (group) => `
        <div class="wk-panel settings-card archive-registration" data-lpgroup="${group.id}" style="${lp.enabled ? '' : 'opacity:0.5;pointer-events:none;'}">
          <div class="wk-sheet-subhead">${group.title}</div>
          <p class="wk-switch-row__desc" style="margin:0 0 4px;">${group.desc}</p>
          ${group.items
            .map(
              (it) => `
            <div class="wk-switch-row">
              <div>
                <div class="wk-switch-row__title">${it.title}</div>
                <div class="wk-switch-row__desc">${it.desc}</div>
              </div>
              <button class="wk-switch" data-lpkey="${it.key}" role="switch" aria-checked="${lp[it.key] ? 'true' : 'false'}">
                <span class="wk-switch__thumb"></span>
              </button>
            </div>`
            )
            .join('')}
        </div>`
          )
          .join('')}
      </div>
    `;

    body.querySelector('#lpMasterSwitch')?.addEventListener('click', () => {
      saveAppPrefs({ effects: { lowPerf: { enabled: !getAppPrefs().effects.lowPerf.enabled } } });
      notifyVisualPrefs();
      render();
    });
    body.querySelector('#lpPresetBtn')?.addEventListener('click', () => {
      haptics.play('action');
      saveAppPrefs({
        effects: {
          lowPerf: {
            enabled: true,
            keepGlass: false,
            keepBlur: false,
            keepEdgeBlur: false,
            keepMotion: false,
            keepIconMotion: false,
            keep3dShelf: false,
          },
        },
      });
      notifyVisualPrefs();
      render();
    });
    body.querySelectorAll('[data-lpkey]').forEach((sw) => {
      sw.addEventListener('click', () => {
        const k = sw.dataset.lpkey;
        const cur = !!getAppPrefs().effects.lowPerf[k];
        saveAppPrefs({ effects: { lowPerf: { [k]: !cur } } });
        notifyVisualPrefs();
        render();
      });
    });
  };
  render();
}

export function renderHapticSettings(body) {
  const render = () => {
    const prefs = getHapticPrefs();
    const masterStrength = prefs.enabled ? prefs.strength : 'off';

    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">全局触感反馈</div>
              <div class="wk-switch-row__desc">关闭后立即静默全部 7 类交互震动</div>
            </div>
            <button class="wk-switch" id="hpMasterSwitch" role="switch" aria-checked="${prefs.enabled ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <div class="wk-sheet-subhead" style="margin-top:4px;">全局默认强度</div>
          <div class="wk-seg wk-seg--compact" id="hpAllStrengthSeg" style="width:100%;">
            <button class="wk-seg__btn${masterStrength === 'off' ? ' is-active' : ''}" data-hs="off" style="flex:1;">关闭</button>
            <button class="wk-seg__btn${masterStrength === 'light' ? ' is-active' : ''}" data-hs="light" style="flex:1;">轻柔</button>
            <button class="wk-seg__btn${masterStrength === 'standard' ? ' is-active' : ''}" data-hs="standard" style="flex:1;">标准</button>
            <button class="wk-seg__btn${masterStrength === 'strong' ? ' is-active' : ''}" data-hs="strong" style="flex:1;">清晰</button>
          </div>
        </div>

        ${HAPTIC_CATEGORIES.map((c) => {
          const cat = prefs.categories?.[c.id] || { enabled: true, strength: 'follow' };
          return `
            <div class="wk-panel haptic-cat-card archive-registration" data-hcat="${c.id}">
              <div class="haptic-cat-card__top">
                <div>
                  <div class="wk-switch-row__title">${c.title}</div>
                  <div class="wk-switch-row__desc">${c.desc}</div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                  <button class="wk-glass-text-btn" data-hpreview="${c.id}">试振</button>
                  <button class="wk-switch" data-htoggle="${c.id}" role="switch" aria-checked="${cat.enabled ? 'true' : 'false'}">
                    <span class="wk-switch__thumb"></span>
                  </button>
                </div>
              </div>
              <div class="wk-seg wk-seg--compact" data-hseg="${c.id}">
                <button class="wk-seg__btn${cat.strength === 'follow' ? ' is-active' : ''}" data-val="follow">跟随默认</button>
                <button class="wk-seg__btn${cat.strength === 'light' ? ' is-active' : ''}" data-val="light">轻柔</button>
                <button class="wk-seg__btn${cat.strength === 'standard' ? ' is-active' : ''}" data-val="standard">标准</button>
                <button class="wk-seg__btn${cat.strength === 'strong' ? ' is-active' : ''}" data-val="strong">清晰</button>
              </div>
            </div>`;
        }).join('')}
      </div>
    `;

    body.querySelector('#hpMasterSwitch')?.addEventListener('click', () => {
      const next = saveHapticPrefs({ enabled: !getHapticPrefs().enabled });
      if (next.enabled) haptics.preview('selection', next);
      render();
    });
    body.querySelectorAll('#hpAllStrengthSeg .wk-seg__btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = setAllHapticStrength(btn.dataset.hs);
        if (next.enabled) haptics.preview('selection', next);
        render();
      });
    });
    body.querySelectorAll('[data-htoggle]').forEach((sw) => {
      sw.addEventListener('click', () => {
        const id = sw.dataset.htoggle;
        const cur = getHapticPrefs().categories?.[id]?.enabled ?? true;
        saveHapticCategory(id, { enabled: !cur });
        if (!cur) haptics.previewCategory(id);
        render();
      });
    });
    body.querySelectorAll('[data-hpreview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptics.previewCategory(btn.dataset.hpreview);
        window.wkToast?.('已触发试振反馈（桌面浏览器仅记录 cue 时序）');
      });
    });
    body.querySelectorAll('[data-hseg] .wk-seg__btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.closest('[data-hseg]')?.dataset.hseg;
        saveHapticCategory(id, { strength: btn.dataset.val });
        haptics.previewCategory(id);
        render();
      });
    });

    requestAnimationFrame(() => window.wkSyncSegs?.(body));
  };
  render();
}

/* ---------------- 5. 数据与存储（SYSTEM / STORAGE） + 备份与恢复 ---------------- */

export function renderStorageSettings(body, { pushRoute }) {
  body.innerHTML = `
    <div class="settings-group-list">
      ${makeFeatureEntry({
        id: 'goHistoryBtn',
        icon: 'clock',
        title: '阅读历史',
        subtitle: `当前共 ${getHistory().length} 条本地阅读足迹，支持单条清除或清空`,
      })}
      ${makeFeatureEntry({
        id: 'goBackupBtn',
        icon: 'archive',
        title: '备份与恢复',
        subtitle: '导出书架、分类、书签、统计与设置 JSON，或从备份合并恢复',
      })}
      ${makeFeatureEntry({
        id: 'goOfflineCacheBtn',
        icon: 'cloudDownload',
        title: '离线缓存管理',
        subtitle: '统计 SW Cache / IndexedDB 已缓存 EPUB、封面与 TOC 体积，支持按书删除',
      })}
      ${makeFeatureEntry({
        id: 'goIllustCacheBtn',
        icon: 'image',
        title: '清理插图缓存',
        subtitle: '不影响书架、正文缓存和阅读记录',
      })}
    </div>
  `;
  body.querySelector('#goHistoryBtn')?.addEventListener('click', () => pushRoute('history'));
  body.querySelector('#goBackupBtn')?.addEventListener('click', () => pushRoute('settings/backup'));
  body.querySelector('#goOfflineCacheBtn')?.addEventListener('click', () => openSettingsSubpage('settings/cache'));
  body
    .querySelector('#goIllustCacheBtn')
    ?.addEventListener('click', () => openSettingsSubpage('settings/illust-cache'));
  hydrateArchiveIcons(body);
}

/* ---------- P2-09：备份覆盖阅读纪念 / 报告配置 / 插图位置 / 最近搜索 ---------- */

const BACKUP_EXTRA_STORAGE = Object.freeze({
  readingMoments: 'reading_moments_v1',
  recentSearches: 'wk.recentSearches',
  illustrationPlacements: 'wk.illustrationPlacements',
  illustrationLayout: 'wk.illustrationLayoutV1',
  quoteCard: 'reading_quote_card_v1',
  statsRange: 'reading_statistics_range_v1',
  statsView: 'reading_statistics_view_v1',
  reportOptions: 'reading_report_options_v1',
});

function readBackupJson(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function writeBackupJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function backupMergeSecondsMap(a, b) {
  const out = { ...(a && typeof a === 'object' ? a : {}) };
  for (const [key, value] of Object.entries(b && typeof b === 'object' ? b : {})) {
    out[key] = Math.max(Number(out[key]) || 0, Number(value) || 0);
  }
  return out;
}

function backupMergeStats(current, incoming) {
  const cur = current && typeof current === 'object' ? current : {};
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  const merged = { ...cur };
  merged.totalSeconds = Math.max(Number(cur.totalSeconds) || 0, Number(inc.totalSeconds) || 0);
  merged.totalTurns = Math.max(Number(cur.totalTurns) || 0, Number(inc.totalTurns) || 0);
  merged.dailySeconds = backupMergeSecondsMap(cur.dailySeconds, inc.dailySeconds);
  merged.bookSeconds = backupMergeSecondsMap(cur.bookSeconds, inc.bookSeconds);
  if (inc.perBook && typeof inc.perBook === 'object')
    merged.bookSeconds = backupMergeSecondsMap(merged.bookSeconds, inc.perBook);
  const hourly = new Array(24).fill(0);
  for (let i = 0; i < 24; i += 1) {
    hourly[i] = Math.max(Number(cur.hourlySeconds?.[i]) || 0, Number(inc.hourlySeconds?.[i]) || 0);
  }
  merged.hourlySeconds = hourly;

  // 按日合并：同一天取 Math.max，绝不覆盖未冲突日期。
  const daily = { ...(cur.daily && typeof cur.daily === 'object' ? cur.daily : {}) };
  for (const [day, bucket] of Object.entries(inc.daily && typeof inc.daily === 'object' ? inc.daily : {})) {
    const prev = daily[day] && typeof daily[day] === 'object' ? daily[day] : { seconds: 0, turns: 0, books: {} };
    const next = {
      seconds: Math.max(Number(prev.seconds) || 0, Number(bucket.seconds) || 0),
      turns: Math.max(Number(prev.turns) || 0, Number(bucket.turns) || 0),
      books: backupMergeSecondsMap(prev.books, bucket.books),
    };
    const firsts = [Number(prev.firstAt) || 0, Number(bucket.firstAt) || 0].filter((value) => value > 0);
    if (firsts.length) next.firstAt = Math.min(...firsts);
    next.lastAt = Math.max(Number(prev.lastAt) || 0, Number(bucket.lastAt) || 0);
    daily[day] = next;
  }
  merged.daily = daily;

  const hourlyByDay = { ...(cur.hourlyByDay && typeof cur.hourlyByDay === 'object' ? cur.hourlyByDay : {}) };
  for (const [day, hours] of Object.entries(
    inc.hourlyByDay && typeof inc.hourlyByDay === 'object' ? inc.hourlyByDay : {}
  )) {
    const dayOut = { ...(hourlyByDay[day] && typeof hourlyByDay[day] === 'object' ? hourlyByDay[day] : {}) };
    for (const [hour, books] of Object.entries(hours && typeof hours === 'object' ? hours : {})) {
      dayOut[hour] = backupMergeSecondsMap(dayOut[hour], books);
    }
    hourlyByDay[day] = dayOut;
  }
  merged.hourlyByDay = hourlyByDay;

  const sessionMap = new Map();
  for (const session of [
    ...(Array.isArray(cur.sessions) ? cur.sessions : []),
    ...(Array.isArray(inc.sessions) ? inc.sessions : []),
  ]) {
    if (!session || typeof session !== 'object') continue;
    const id = String(session.id || '').trim();
    if (!id) continue;
    const prev = sessionMap.get(id);
    if (!prev) {
      sessionMap.set(id, { ...session });
      continue;
    }
    prev.seconds = Math.max(Number(prev.seconds) || 0, Number(session.seconds) || 0);
    prev.turns = Math.max(Number(prev.turns) || 0, Number(session.turns) || 0);
    if (
      Number(session.startedAt) > 0 &&
      (!Number(prev.startedAt) || Number(session.startedAt) < Number(prev.startedAt))
    )
      prev.startedAt = session.startedAt;
    if (Number(session.endedAt) > 0) prev.endedAt = Math.max(Number(prev.endedAt) || 0, Number(session.endedAt));
    if (Array.isArray(session.bookIds)) prev.bookIds = [...new Set([...(prev.bookIds || []), ...session.bookIds])];
  }
  merged.sessions = [...sessionMap.values()]
    .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0))
    .slice(-800);

  const meta = { ...(cur.bookMeta && typeof cur.bookMeta === 'object' ? cur.bookMeta : {}) };
  for (const [bookId, item] of Object.entries(inc.bookMeta && typeof inc.bookMeta === 'object' ? inc.bookMeta : {})) {
    const prev = meta[bookId] && typeof meta[bookId] === 'object' ? meta[bookId] : {};
    const firsts = [Number(prev.firstOpenedAt) || 0, Number(item.firstOpenedAt) || 0].filter((value) => value > 0);
    const completions = [Number(prev.completedAt) || 0, Number(item.completedAt) || 0].filter((value) => value > 0);
    meta[bookId] = {
      ...prev,
      ...(firsts.length ? { firstOpenedAt: Math.min(...firsts) } : {}),
      ...(completions.length ? { completedAt: Math.min(...completions) } : {}),
      maxProgress: Math.max(Number(prev.maxProgress) || 0, Number(item.maxProgress) || 0),
      lastReadAt: Math.max(Number(prev.lastReadAt) || 0, Number(item.lastReadAt) || 0),
    };
  }
  merged.bookMeta = meta;
  delete merged.taps;
  delete merged.touchMap;
  return merged;
}

/** 导出负载：在 store.js 既有字段上追加 P2-09 要求覆盖的用户数据。 */
function buildBackupPayload() {
  const payload = exportBackupPayload();
  payload.readingMoments = readBackupJson(BACKUP_EXTRA_STORAGE.readingMoments, null);
  payload.recentSearches = readBackupJson(BACKUP_EXTRA_STORAGE.recentSearches, []);
  payload.illustrationPlacements = readBackupJson(BACKUP_EXTRA_STORAGE.illustrationPlacements, null);
  payload.illustrationLayout = readBackupJson(BACKUP_EXTRA_STORAGE.illustrationLayout, null);
  payload.quoteCard = readBackupJson(BACKUP_EXTRA_STORAGE.quoteCard, null);
  payload.bookmarkCategories = Array.isArray(payload.collections?.categories) ? payload.collections.categories : [];
  payload.backupExtras = {
    hasReadingMoments: !!payload.readingMoments,
    recentSearches: Array.isArray(payload.recentSearches) ? payload.recentSearches.length : 0,
    illustrationBooks: payload.illustrationPlacements?.books
      ? Object.keys(payload.illustrationPlacements.books).length
      : 0,
  };
  // 隐私红线：任何情况下都不导出触摸数据。
  delete payload.taps;
  delete payload.touchMap;
  if (payload.stats) {
    delete payload.stats.taps;
    delete payload.stats.touchMap;
  }
  return payload;
}

function applyBackupExtras(payload, { restorePrefs = true } = {}) {
  const data = payload?.data || payload;
  if (!data || typeof data !== 'object') return { stats: null, extras: [] };
  const extras = [];

  // 1) stats：按日 Math.max / 数组并集合并，保留未被备份覆盖的日期。
  let mergedStats = null;
  if (data.stats && typeof data.stats === 'object') {
    mergedStats = backupMergeStats(getStats(), data.stats);
    writeBackupJson('wk.stats', mergedStats);
    extras.push('stats');
  }

  // 2) 阅读纪念：milestones/presented 并集，偏好保留本机值。
  if (data.readingMoments && typeof data.readingMoments === 'object') {
    const cur = readBackupJson(BACKUP_EXTRA_STORAGE.readingMoments, {}) || {};
    const moments = { ...(cur.moments && typeof cur.moments === 'object' ? cur.moments : {}) };
    for (const [id, item] of Object.entries(data.readingMoments.moments || {})) {
      if (!item || typeof item !== 'object') continue;
      const prev = moments[id];
      if (!prev) moments[id] = item;
      else if (Number(item.earnedAt) > 0 && (!prev.earnedAt || Number(item.earnedAt) < Number(prev.earnedAt)))
        prev.earnedAt = item.earnedAt;
    }
    const presented = [
      ...new Set([
        ...(Array.isArray(cur.presented) ? cur.presented : []),
        ...(Array.isArray(data.readingMoments.presented) ? data.readingMoments.presented : []),
      ]),
    ];
    writeBackupJson(BACKUP_EXTRA_STORAGE.readingMoments, {
      ...cur,
      version: 1,
      moments,
      presented,
      prefs: cur.prefs || data.readingMoments.prefs || {},
    });
    extras.push('readingMoments');
  }

  // 3) 最近搜索：按 query 并集，保留最近 20 条。
  if (Array.isArray(data.recentSearches)) {
    const cur = readBackupJson(BACKUP_EXTRA_STORAGE.recentSearches, []);
    const map = new Map();
    for (const raw of [...(Array.isArray(cur) ? cur : []), ...data.recentSearches]) {
      const query = String(typeof raw === 'string' ? raw : (raw?.query ?? raw?.text ?? ''))
        .trim()
        .slice(0, 120);
      if (!query) continue;
      const at = Number(typeof raw === 'object' ? (raw.at ?? raw.updatedAt) : 0) || 0;
      const prev = map.get(query);
      if (!prev || at > (prev.at || 0)) map.set(query, { query, at });
    }
    const merged = [...map.values()].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 20);
    writeBackupJson(BACKUP_EXTRA_STORAGE.recentSearches, merged);
    extras.push('recentSearches');
  }

  // 4) 手动插图位置：按书 + 插图 id 并集（墓碑保留）。
  if (data.illustrationPlacements && typeof data.illustrationPlacements === 'object') {
    const cur = readBackupJson(BACKUP_EXTRA_STORAGE.illustrationPlacements, {}) || {};
    const books = { ...(cur.books && typeof cur.books === 'object' ? cur.books : {}) };
    for (const [bookId, bucket] of Object.entries(data.illustrationPlacements.books || {})) {
      const prev = books[bookId] && typeof books[bookId] === 'object' ? books[bookId] : { placements: [], removed: [] };
      const byId = new Map((prev.placements || []).map((item) => [item.id, item]));
      for (const item of bucket?.placements || []) {
        if (!item || !item.id) continue;
        if (!byId.has(item.id) || Number(item.updatedAt) > Number(byId.get(item.id).updatedAt)) byId.set(item.id, item);
      }
      const removed = new Map((prev.removed || []).map((item) => [item.id, item]));
      for (const item of bucket?.removed || []) {
        if (!item?.id) continue;
        if (!removed.has(item.id) || Number(item.updatedAt) > Number(removed.get(item.id).updatedAt))
          removed.set(item.id, item);
      }
      books[bookId] = { placements: [...byId.values()], removed: [...removed.values()] };
    }
    writeBackupJson(BACKUP_EXTRA_STORAGE.illustrationPlacements, { ...cur, version: 1, books });
    extras.push('illustrationPlacements');
  }

  // 5) 非硬件偏好：报告配置 / 统计区间与视图 / 摘录卡 / 插图版式。
  if (restorePrefs) {
    for (const key of ['statsRange', 'statsView', 'reportOptions', 'quoteCard', 'illustrationLayout']) {
      if (data[key] === undefined || data[key] === null) continue;
      if (key === 'illustrationLayout') {
        const cur = readBackupJson(BACKUP_EXTRA_STORAGE[key], {}) || {};
        writeBackupJson(BACKUP_EXTRA_STORAGE[key], { ...cur, ...data[key] });
      } else {
        writeBackupJson(BACKUP_EXTRA_STORAGE[key], data[key]);
      }
      extras.push(key);
    }
    if (data.prefs?.statsRange) {
      writeBackupJson(BACKUP_EXTRA_STORAGE.statsRange, data.prefs.statsRange);
      extras.push('prefs.statsRange');
    }
    if (data.prefs?.statsView) {
      writeBackupJson(BACKUP_EXTRA_STORAGE.statsView, data.prefs.statsView);
      extras.push('prefs.statsView');
    }
    if (data.prefs?.reportOptions) {
      writeBackupJson(BACKUP_EXTRA_STORAGE.reportOptions, data.prefs.reportOptions);
      extras.push('prefs.reportOptions');
    }
  }

  // 6) 书签分类（与 collections.categories 合并，保留本机分类）。
  if (Array.isArray(data.bookmarkCategories) && data.bookmarkCategories.length) {
    const collections = readBackupJson('wk.collections', {}) || {};
    const cats = Array.isArray(collections.categories) ? collections.categories : [];
    for (const item of data.bookmarkCategories) {
      if (!item?.id || !item?.name) continue;
      if (!cats.some((cat) => cat.id === item.id || cat.name === item.name)) cats.push(item);
    }
    collections.categories = cats;
    writeBackupJson('wk.collections', collections);
    extras.push('bookmarkCategories');
  }

  return { stats: mergedStats, extras };
}

export function renderBackupSettings(body, { onRestored }) {
  let restorePrefs = true;
  let parsedBackup = null;

  const render = () => {
    const shelfCount = getShelfIds().length;
    const catCount = getCategories().length;
    const bmCount = getBookmarks().length;
    const histCount = getHistory().length;

    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">当前本地档案摘要</div>
          <p class="wk-switch-row__desc" style="margin:0;">
            书架收藏 ${shelfCount} 本 · 分类 ${catCount} 个 · 书签批注 ${bmCount} 条 · 阅读历史 ${histCount} 条
          </p>
          <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:4px;">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="backupDownloadBtn">导出 JSON 文件</button>
            <button class="wk-glass-text-btn" id="backupCopyBtn">复制备份文本</button>
          </div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">导入并合并恢复</div>
          <div style="display:flex;align-items:center;gap:8px;">
            <button class="wk-glass-text-btn" id="backupPickFileBtn">选择 .json 备份文件</button>
            <input type="file" id="backupFileInp" accept=".json,application/json" hidden>
          </div>
          <textarea class="backup-textarea" id="backupInputArea" placeholder="或直接在此粘贴此前导出的 Wenku8 JSON 备份文本…"></textarea>
          <div id="backupPreviewHost"></div>
          <div class="wk-switch-row">
            <div>
              <div class="wk-switch-row__title">同时恢复外观与阅读偏好</div>
              <div class="wk-switch-row__desc">包括原色深浅模式、玻璃设置、触感偏好及排版字号</div>
            </div>
            <button class="wk-switch" id="backupPrefsSwitch" role="switch" aria-checked="${restorePrefs ? 'true' : 'false'}">
              <span class="wk-switch__thumb"></span>
            </button>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button class="wk-glass-text-btn" id="backupParseBtn">校验预览</button>
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" id="backupRestoreBtn"${parsedBackup ? '' : ' disabled style="opacity:0.5;"'}>确认合并恢复</button>
          </div>
        </div>
      </div>
    `;

    const previewHost = body.querySelector('#backupPreviewHost');
    const paintPreview = () => {
      const btnRestore = body.querySelector('#backupRestoreBtn');
      if (!parsedBackup) {
        previewHost.innerHTML = '';
        if (btnRestore) {
          btnRestore.disabled = true;
          btnRestore.style.opacity = '0.5';
        }
        return;
      }
      const s = parsedBackup.summary;
      const data = parsedBackup.data || {};
      const extras = [];
      if (data.readingMoments) extras.push(`阅读纪念 ${Object.keys(data.readingMoments.moments || {}).length} 枚`);
      if (Array.isArray(data.recentSearches) && data.recentSearches.length)
        extras.push(`最近搜索 ${data.recentSearches.length} 条`);
      if (data.illustrationPlacements?.books)
        extras.push(`插图定位 ${Object.keys(data.illustrationPlacements.books).length} 本`);
      previewHost.innerHTML = `
        <div class="backup-summary">
          <strong>校验通过</strong>（导出于 ${esc(String(s.exportedAt).slice(0, 19).replace('T', ' '))}）<br>
          内含：书架 ${s.shelfCount} 本 · 分类 ${s.categoryCount} 个 · 书签 ${s.bookmarkCount} 条 · 历史 ${s.historyCount} 条${
            s.hasPrefs ? ' · 含界面与阅读偏好' : ''
          }${extras.length ? ` · ${extras.join(' · ')}` : ''}
        </div>`;
      if (btnRestore) {
        btnRestore.disabled = false;
        btnRestore.style.opacity = '1';
      }
    };

    const parseRaw = (raw) => {
      try {
        parsedBackup = parseBackupJson(raw);
        haptics.play('success');
        paintPreview();
      } catch (err) {
        parsedBackup = null;
        paintPreview();
        haptics.play('error');
        const msg =
          err instanceof SyntaxError || /JSON|Unexpected token|Expected/i.test(String(err?.message || ''))
            ? 'JSON 格式不正确，请检查是否缺少引号、逗号或括号。'
            : err?.message || '备份内容校验失败';
        previewHost.innerHTML = `<p style="color:#b8322f;font-size:12px;margin:0;">${esc(msg)}</p>`;
      }
    };

    body.querySelector('#backupInputArea')?.addEventListener('input', () => {
      if (parsedBackup || previewHost.innerHTML) {
        parsedBackup = null;
        paintPreview();
      }
    });

    paintPreview();

    body.querySelector('#backupDownloadBtn')?.addEventListener('click', () => {
      const payload = JSON.stringify(buildBackupPayload(), null, 2);
      const blob = new Blob([payload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `wenkuweb-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      haptics.play('success');
      window.wkToast?.('已下载 JSON 备份文件');
    });

    body.querySelector('#backupCopyBtn')?.addEventListener('click', async () => {
      const payload = JSON.stringify(buildBackupPayload(), null, 2);
      const area = body.querySelector('#backupInputArea');
      if (area) area.value = payload;
      try {
        await navigator.clipboard?.writeText(payload);
        haptics.play('success');
        window.wkToast?.('备份 JSON 已复制到剪贴板');
      } catch {
        window.wkToast?.('已生成到下方文本框，请全选复制');
      }
    });

    const fileInp = body.querySelector('#backupFileInp');
    body.querySelector('#backupPickFileBtn')?.addEventListener('click', () => fileInp?.click());
    fileInp?.addEventListener('change', async () => {
      const f = fileInp.files?.[0];
      if (!f) return;
      const text = await f.text();
      const area = body.querySelector('#backupInputArea');
      if (area) area.value = text;
      parseRaw(text);
    });

    body.querySelector('#backupParseBtn')?.addEventListener('click', () => {
      parseRaw(body.querySelector('#backupInputArea')?.value || '');
    });

    body.querySelector('#backupPrefsSwitch')?.addEventListener('click', () => {
      restorePrefs = !restorePrefs;
      render();
    });

    body.querySelector('#backupRestoreBtn')?.addEventListener('click', () => {
      if (!parsedBackup) return;
      applyBackupPayload(parsedBackup, { restorePrefs });
      const extrasResult = applyBackupExtras(parsedBackup, { restorePrefs });
      applyThemeState();
      notifyVisualPrefs();
      haptics.play('success');
      window.wkToast?.('备份已合并恢复');
      parsedBackup = null;
      onRestored?.();
      render();
    });
  };

  render();
}

/* ================================================================== */
/* 6. 扩展设置子页（P6-L）：阅读纪念 / 离线词典 / 自定义语音接口 /      */
/*    帧率偏好 / 离线缓存管理 / 清理插图缓存                           */
/*                                                                     */
/* pages.js 的 openSubroute 只认固定路由，因此这里沿用 cloud-ui.js 的  */
/* 做法：独立 .subpage 覆盖层 + #settings/<id> 哈希路由 + history 钩子。*/
/* 页面内容是真实组件与真实数据（IndexedDB / Cache Storage / fetch）。 */
/* ================================================================== */

const SETTINGS_EXTRA_STYLE_ID = 'wk-settings-extra-style';

function ensureSettingsExtraStyle() {
  if (typeof document === 'undefined' || document.getElementById(SETTINGS_EXTRA_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = SETTINGS_EXTRA_STYLE_ID;
  style.textContent = `
.wksub-page{position:fixed;inset:0;z-index:12001;display:flex;flex-direction:column;background:var(--wk-surface,#fdfcfa);color:var(--wk-on-surface,#181818);will-change:transform,opacity}
.wksub-page[data-wksub-entering="1"]{animation:wksub-in .24s cubic-bezier(.2,1.04,.34,1)}
@keyframes wksub-in{from{transform:translateX(14px);opacity:.4}to{transform:none;opacity:1}}
.wksub-page .archive-header-bar{flex:0 0 auto}
.wksub-page .subpage-body{flex:1 1 auto;overflow:auto;overscroll-behavior:contain;padding:0 0 96px}
.wksub-page .settings-stack{max-width:760px;margin:0 auto;padding:16px 16px 28px}
.wks-how{display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px dashed color-mix(in srgb,var(--wk-outline-variant,#d8dbd5) 70%,transparent);font-size:12.5px;line-height:1.5}
.wks-how:last-child{border-bottom:0}
.wks-how__main{flex:1;min-width:0}
.wks-how__main b{display:block;font-weight:600;font-size:13px}
.wks-how__main small{display:block;color:var(--wk-on-surface-variant,#646b62);font-size:11px;margin-top:2px}
.wks-stat{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:6px 0 10px}
.wks-stat div{padding:10px;border:1px solid var(--wk-outline-variant,#d8dbd5);border-radius:12px}
.wks-stat strong{display:block;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
.wks-stat span{display:block;font-size:10.5px;color:var(--wk-on-surface-variant,#646b62);margin-top:2px}
.wks-themegrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.wks-theme{border:1px solid var(--wk-outline-variant,#d8dbd5);border-radius:12px;overflow:hidden;background:transparent;padding:0;text-align:left;color:inherit;cursor:pointer;position:relative}
.wks-theme img{display:block;width:100%;aspect-ratio:9/16;object-fit:cover}
.wks-theme span{display:block;padding:7px 8px;font-size:11.5px;line-height:1.3;font-weight:600}
.wks-theme small{display:block;padding:0 8px 8px;font-size:9.5px;color:var(--wk-on-surface-variant,#646b62)}
.wks-theme.is-on{outline:2px solid var(--wk-primary,#181818);outline-offset:-2px}
.wks-preview{position:relative;margin-top:12px;border-radius:14px;overflow:hidden;border:1px solid var(--wk-outline-variant,#d8dbd5);min-height:150px;display:flex;align-items:flex-end}
.wks-preview img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.9}
.wks-preview figcaption{position:relative;z-index:1;margin:10px;padding:9px 11px;border-radius:10px;background:rgba(253,252,250,.9);color:#181818;font-size:12px;line-height:1.5;max-width:88%}
.wks-list{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.wks-row{display:flex;align-items:center;gap:10px;padding:9px 10px;border:1px solid var(--wk-outline-variant,#d8dbd5);border-radius:11px;font-size:12.5px;min-width:0}
.wks-row__main{flex:1;min-width:0}
.wks-row__main b{display:block;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wks-row__main small{display:block;color:var(--wk-on-surface-variant,#646b62);font-size:10.5px;margin-top:1px}
.wks-pill{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:6px;border:1px solid var(--wk-outline-variant,#d8dbd5);font-size:10px;color:var(--wk-on-surface-variant,#646b62)}
.wks-input{width:100%;min-height:34px;padding:6px 9px;border:1px solid var(--wk-outline-variant,#d8dbd5);border-radius:9px;background:transparent;color:inherit;font:inherit;font-size:12.5px;outline:none}
.wks-textarea{min-height:110px;line-height:1.55;font-family:var(--wk-mono,Consolas,monospace);font-size:12px}
.wks-field{display:block;margin-bottom:10px}
.wks-field > span{display:block;font-size:11px;color:var(--wk-on-surface-variant,#646b62);margin-bottom:4px}
.wks-error{margin-top:8px;padding:8px 10px;border-radius:9px;border:1px solid color-mix(in srgb,#a34b3f 32%,var(--wk-outline-variant,#d8dbd5));background:color-mix(in srgb,#a34b3f 7%,transparent);color:#8f4036;font-size:11.5px;line-height:1.5;white-space:pre-wrap}
.wks-ok{margin-top:8px;padding:8px 10px;border-radius:9px;border:1px solid color-mix(in srgb,#3f7d58 32%,var(--wk-outline-variant,#d8dbd5));background:color-mix(in srgb,#3f7d58 7%,transparent);color:#2f6b47;font-size:11.5px;line-height:1.5}
.wks-progress{height:3px;border-radius:2px;background:color-mix(in srgb,var(--wk-on-surface,#181818) 10%,transparent);overflow:hidden;margin-top:8px}
.wks-progress i{display:block;height:100%;background:var(--wk-primary,#181818);transition:width .2s ease}
.wks-fps{font-family:var(--wk-mono,Consolas,monospace);font-size:26px;font-weight:700;letter-spacing:-.5px}
.wks-hint{font-size:11px;line-height:1.55;color:var(--wk-on-surface-variant,#646b62);margin:8px 0 0}
.wks-hint code{font-family:var(--wk-mono,Consolas,monospace);font-size:10.5px}
@media (min-width:720px){
  .wks-themegrid{grid-template-columns:repeat(4,minmax(0,1fr))}
  .wks-stat{grid-template-columns:repeat(4,minmax(0,1fr))}
  .wksub-page .settings-stack{padding:18px 24px 32px}
}
@media (prefers-reduced-motion:reduce){.wksub-page[data-wksub-entering="1"]{animation:none}}
`;
  document.head.appendChild(style);
}

async function renderMomentsPage(body) {
  body.innerHTML = `<div class="settings-stack"><div class="wk-panel settings-card archive-registration"><p class="wks-hint">正在载入阅读纪念账本…</p></div></div>`;
  let mod = null;
  try {
    mod = await import('/js/reading-moment.js');
  } catch (error) {
    body.innerHTML = `<div class="settings-stack"><div class="wk-panel settings-card archive-registration">
      <div class="wks-error">阅读纪念模块加载失败：${esc(error?.message || String(error))}</div>
    </div></div>`;
    return;
  }
  const render = () => {
    let ledger = null;
    let state = null;
    let error = '';
    try {
      const outcome = mod.evaluateMoments({ books: [] });
      ledger = outcome.ledger;
      state = outcome.state;
    } catch (failure) {
      error = failure?.message || String(failure);
    }
    if (!state || !ledger) {
      body.innerHTML = `<div class="settings-stack"><div class="wk-panel settings-card archive-registration"><div class="wks-error">账本读取失败：${esc(
        error
      )}</div></div></div>`;
      return;
    }
    const prefs = state.prefs || {};
    const theme = mod.getMomentTheme(prefs.themeId);
    const moments = Object.values(state.moments || {}).sort(
      (left, right) => Number(right.earnedAt) - Number(left.earnedAt)
    );
    const presented = new Set(state.presented || []);
    const toggle = (key, title, desc, disabled = false) => `
      <div class="wks-how">
        <div class="wks-how__main"><b>${esc(title)}</b><small>${esc(desc)}</small></div>
        <button class="wk-switch" data-moment-pref="${key}" role="switch" aria-checked="${prefs[key] ? 'true' : 'false'}" ${
          disabled ? 'disabled' : ''
        }><span class="wk-switch__thumb"></span></button>
      </div>`;
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wks-stat">
            <div><strong>${ledger.validDays}</strong><span>有效阅读日（≥300s）</span></div>
            <div><strong>${ledger.currentStreak}</strong><span>当前连续 · 最长 ${ledger.longestStreak}</span></div>
            <div><strong>${ledger.totalHours}</strong><span>累计小时</span></div>
            <div><strong>${moments.length}</strong><span>已解锁纪念</span></div>
          </div>
          <p class="wks-hint">账本只从真实阅读记录累计：每日有效阅读满 5 分钟计为有效日，不为任何缺失日期补造历史。</p>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">纪念开关</div>
          ${toggle('enabled', '阅读纪念弹窗', '读到书尾或离开阅读时，庆祝新的时刻')}
          ${toggle('milestones', '阅读里程碑', '首个阅读日、连续阅读与累计时光', !prefs.enabled)}
          ${toggle('completions', '书页终点', '读完一本书，或读到连载的当前结尾', !prefs.enabled)}
          ${toggle('confetti', '轻盈礼花', '960ms 揭幕；跟随系统减少动态效果设置', !prefs.enabled)}
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">纪念风格 · 8 套</div>
          <div class="wks-themegrid">
            ${mod.MOMENT_THEMES.map(
              (item) => `
              <button class="wks-theme${item.id === prefs.themeId ? ' is-on' : ''}" data-moment-theme-pick="${item.id}" aria-label="${esc(
                item.label
              )}">
                <img src="/assets/report/${esc(item.art)}" alt="${esc(item.label)}预览" loading="lazy">
                <span>${esc(item.label)}</span>
              </button>`
            ).join('')}
          </div>
          <figure class="wks-preview" style="background:${esc(theme.bg)};color:${esc(theme.fg)};">
            <img src="/assets/report/${esc(theme.art)}" alt="${esc(theme.label)}">
            <figcaption id="wksMomentPreviewText">当前主题：${esc(theme.label)}<br>预览只展示主题与礼花效果，不消耗真实待提醒记录。</figcaption>
          </figure>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-moment-action="preview">预览一次揭幕</button>
            <button class="wk-glass-text-btn" data-moment-action="history">查看珍藏历史</button>
            <button class="wk-glass-text-btn" data-moment-action="settings">完整纪念设置</button>
          </div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">珍藏账本</div>
          ${
            moments.length
              ? `<div class="wks-list">${moments
                  .slice(0, 20)
                  .map(
                    (moment) => `
                <div class="wks-row">
                  <div class="wks-row__main">
                    <b>${esc(mod.momentTitle(moment))}</b>
                    <small>${esc(mod.momentSubtitle(moment))} · ${moment.earnedAt ? new Date(Number(moment.earnedAt)).toLocaleDateString() : ''}</small>
                  </div>
                  <span class="wks-pill">${presented.has(moment.id) ? '已珍藏' : '待揭幕'}</span>
                </div>`
                  )
                  .join('')}</div>`
              : `<p class="wks-hint">还没有解锁记录。读满第一个 5 分钟，就会收到第一枚纪念。</p>`
          }
        </div>
      </div>
    `;
    body.querySelectorAll('[data-moment-pref]').forEach((button) => {
      button.addEventListener('click', () => {
        if (button.disabled) return;
        haptics.play('selection');
        const key = button.dataset.momentPref;
        saveMomentPrefs({ [key]: !prefs[key] });
        render();
      });
    });
    body.querySelectorAll('[data-moment-theme-pick]').forEach((button) => {
      button.addEventListener('click', () => {
        haptics.play('selection');
        saveMomentPrefs({ themeId: button.dataset.momentThemePick });
        render();
      });
    });
    const previewMoment = moments[0] || {
      id: 'preview:first_day',
      kind: 'firstDay',
      value: 1,
      earnedAt: ledger.firstDayMs || Date.now(),
    };
    body.querySelector('[data-moment-action="preview"]')?.addEventListener('click', async () => {
      haptics.play('action');
      try {
        await mod.showMomentDialog(previewMoment, { preview: true, themeId: prefs.themeId || 'archive' });
      } catch (failure) {
        window.wkToast?.(`预览失败：${failure?.message || failure}`, 3200);
      }
    });
    body.querySelector('[data-moment-action="history"]')?.addEventListener('click', () => {
      haptics.play('selection');
      mod.showMomentsHistory({ books: [] });
    });
    body.querySelector('[data-moment-action="settings"]')?.addEventListener('click', () => {
      haptics.play('selection');
      mod.showMomentsSettings({ books: [] });
    });
    hydrateArchiveIcons(body);
  };
  render();
}

/* --------------------------- 离线词典管理 --------------------------- */

async function renderDictionaryPage(body) {
  body.innerHTML = `<div class="settings-stack"><div class="wk-panel settings-card archive-registration"><div class="wk-sheet-subhead">正在载入词典模块…</div></div></div>`;
  let mod = null;
  let loadError = '';
  try {
    mod = await import('/js/dictionary.js');
    window.wkDictionary = mod.default || window.wkDictionary || mod;
  } catch (error) {
    loadError = error?.message || String(error);
  }
  const render = async () => {
    if (!mod) {
      body.innerHTML = `
        <div class="settings-stack"><div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">离线词典</div>
          <p class="wks-hint">词典模块加载失败：${esc(loadError || '未知错误')}</p>
          <p class="wks-hint">离线词典保存在本机 IndexedDB，不依赖服务端。需要支持 ES Module 的现代浏览器。</p>
        </div></div>`;
      return;
    }
    let list = [];
    let listError = '';
    try {
      list = await mod.list();
      window.wkDictionaryCount = list.length;
    } catch (error) {
      listError = error?.message || String(error);
    }
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">离线词典 · StarDict / MDict / MOBI</div>
          <p class="wks-hint">支持 StarDict（.ifo / .idx / .dict / .dict.dz）、MDict（.mdx + .mdd）与 Kindle 词典（.mobi / .prc / .azw）；数据只写入本机 IndexedDB，可在阅读器长按正文查词时使用。</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-dict-action="import">导入词典文件</button>
            <button class="wk-glass-text-btn" data-dict-action="refresh">刷新列表</button>
          </div>
          <input type="file" id="wksDictInput" multiple accept=".ifo,.idx,.dict,.dict.dz,.syn,.dz,.zip,.tar.gz,.tgz,.mdx,.mdd,.mobi,.prc,.azw" hidden>
          <div id="wksDictStatus"></div>
          ${
            listError
              ? `<div class="wks-error">读取词典列表失败：${esc(listError)}</div>`
              : list.length
                ? `<div class="wks-list">${list
                    .map(
                      (item) => `
                      <div class="wks-row">
                        <div class="wks-row__main"><b>${esc(item.name)}</b><small>${Number(item.wordCount || 0).toLocaleString()} 词条 · ${formatBytesForSettings(
                          item.size
                        )}</small></div>
                        <button class="wk-glass-text-btn" data-dict-toggle="${esc(item.id)}">${item.enabled ? '停用' : '启用'}</button>
                        <button class="wk-glass-text-btn" data-dict-remove="${esc(item.id)}">删除</button>
                      </div>`
                    )
                    .join('')}</div>`
                : `<p class="wks-hint" style="margin-top:12px;">还没有导入词典。选择一本 StarDict 的文件组，或一份 .mdx（配合 .mdd 图片资源）/ .mobi 词典即可。</p>`
          }
        </div>
      </div>
    `;
    const input = body.querySelector('#wksDictInput');
    body.querySelector('[data-dict-action="import"]')?.addEventListener('click', () => input?.click());
    body.querySelector('[data-dict-action="refresh"]')?.addEventListener('click', () => render());
    input?.addEventListener('change', async () => {
      const files = [...(input.files || [])];
      if (!files.length) return;
      const status = body.querySelector('#wksDictStatus');
      if (status) status.innerHTML = '<p class="wks-hint">正在导入词典（大词库可能需要几十秒）…</p>';
      try {
        const result = await mod.importFiles(files);
        const added = Array.isArray(result?.added) ? result.added : [];
        const errors = Array.isArray(result?.errors) ? result.errors : [];
        if (status) {
          status.innerHTML = `${added.length ? `<div class="wks-ok">已导入 ${added.length} 部：${esc(added.join('、'))}</div>` : ''}${
            errors.length ? `<div class="wks-error">${errors.map((item) => esc(item)).join('<br>')}</div>` : ''
          }`;
        }
        haptics.play(added.length ? 'success' : 'error');
        await render();
      } catch (error) {
        if (status) status.innerHTML = `<div class="wks-error">导入失败：${esc(error?.message || String(error))}</div>`;
        haptics.play('error');
      }
    });
    body.querySelectorAll('[data-dict-toggle]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          const id = button.dataset.dictToggle;
          const item = list.find((entry) => entry.id === id);
          if (mod.setEnabled) await mod.setEnabled(id, !item?.enabled);
          else if (!item?.enabled) throw new Error('当前词典模块不支持启用/停用');
          await render();
        } catch (error) {
          window.wkToast?.(`操作失败：${error?.message || error}`, 3200);
        }
      });
    });
    body.querySelectorAll('[data-dict-remove]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          await mod.remove(button.dataset.dictRemove);
          window.wkToast?.('词典已删除');
          await render();
        } catch (error) {
          window.wkToast?.(`删除失败：${error?.message || error}`, 3200);
        }
      });
    });
  };
  await render();
}

function formatBytesForSettings(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / 1048576).toFixed(1)} MiB`;
}

/* --------------------------- 自定义语音接口 --------------------------- */

/**
 * P1-01：`wk.ttsCustomV1` 是听书自定义语音的唯一权威 store。
 * 设置页与 tts.js 的面板都写这一份；tts.js 在 read.html 启动时读取并直接用于
 * POST /api/tts/custom 的 body（url/voice/params/textField/authorization）。
 * 旧结构（endpoint/apiKey/format）在读取时原地归一化，不丢用户已存配置。
 */
const VOICE_PREF_KEY = 'wk.ttsCustomV1';

function parseVoiceParams(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  const text = String(value).trim();
  if (!text) return {};
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('参数必须是 JSON 对象');
  const out = {};
  Object.keys(raw)
    .slice(0, 16)
    .forEach((key) => {
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) throw new Error(`参数名不合法：${key}`);
      const item = raw[key];
      if (typeof item === 'number' && Number.isFinite(item)) out[key] = item;
      else if (typeof item === 'boolean') out[key] = item;
      else if (typeof item === 'string' && item.length <= 256) out[key] = item;
      else throw new Error(`参数 ${key} 的值无效`);
    });
  return out;
}

function normalizeVoiceAuthorization(value) {
  let authorization = String(value || '')
    .trim()
    .slice(0, 4096);
  if (/[\r\n]/.test(authorization)) throw new Error('Authorization 不能包含换行');
  if (authorization && !/^[A-Za-z]+\s/.test(authorization)) authorization = `Bearer ${authorization}`;
  return authorization;
}

function readVoiceConfig() {
  const fallback = {
    version: 1,
    enabled: false,
    name: '',
    url: '',
    endpoint: '',
    voice: 'zh-CN-XiaoxiaoNeural',
    textField: 'text',
    params: {},
    authorization: '',
    apiKey: '',
    apiKeyHeader: 'Authorization',
    format: 'json',
    updatedAt: 0,
  };
  try {
    const raw = JSON.parse(localStorage.getItem(VOICE_PREF_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return fallback;
    const url = String(raw.url || raw.endpoint || '').trim();
    const textField = raw.textField === 'input' || raw.format === 'json' ? 'input' : 'text';
    return {
      ...fallback,
      ...raw,
      version: 1,
      enabled: raw.enabled !== false && !!url,
      name: typeof raw.name === 'string' ? raw.name : '',
      url,
      endpoint: url,
      textField,
      params: raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params) ? raw.params : {},
      authorization: String(raw.authorization ?? raw.apiKey ?? ''),
      apiKey: String(raw.apiKey ?? raw.authorization ?? ''),
    };
  } catch {
    return fallback;
  }
}

function saveVoiceConfig(patch) {
  const previous = readVoiceConfig();
  const url = String(patch.url ?? patch.endpoint ?? previous.url ?? '').trim();
  if (url && !/^https?:\/\/[^\s]+$/i.test(url)) {
    throw new Error('接口地址需要以 http:// 或 https:// 开头');
  }
  const authorization = normalizeVoiceAuthorization(patch.authorization ?? patch.apiKey ?? previous.authorization);
  const params = patch.params !== undefined ? parseVoiceParams(patch.params) : previous.params || {};
  const textField =
    patch.textField === 'input' || patch.format === 'json'
      ? 'input'
      : patch.textField === 'text'
        ? 'text'
        : previous.textField;
  if (patch.enabled === true && !url) throw new Error('启用自定义接口前请先填写接口地址');
  const next = {
    ...previous,
    ...patch,
    version: 1,
    url,
    endpoint: url,
    voice: String(patch.voice ?? previous.voice ?? '')
      .trim()
      .slice(0, 80),
    textField,
    params,
    authorization,
    apiKey: authorization,
    // 保存有效地址即启用（用户可再用开关显式停用；启用前必须有 URL）
    enabled: patch.enabled !== undefined ? patch.enabled === true : url ? true : previous.enabled,
    updatedAt: Date.now(),
  };
  try {
    localStorage.setItem(VOICE_PREF_KEY, JSON.stringify(next));
  } catch {
    /* 忽略隐私模式写入失败 */
  }
  window.__wkVoiceConfig = next;
  window.dispatchEvent(new CustomEvent('wk:voice-config-change', { detail: next }));
  return next;
}

/** 设置页“测试接口”也走服务端代理，和阅读器真实的 /api/tts/custom 路径一致。 */
function buildVoiceRequest(config, sampleText) {
  const text = String(sampleText || '这是一段听书接口测试。').slice(0, 500);
  const body = {
    url: String(config.url || config.endpoint || ''),
    voice: String(config.voice || ''),
    text,
    textField: config.textField === 'input' ? 'input' : 'text',
    params: parseVoiceParams(config.params || {}),
  };
  if (config.authorization) body.authorization = config.authorization;
  return {
    url: '/api/tts/custom',
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    body,
  };
}

function renderVoicePage(body) {
  const render = () => {
    const config = readVoiceConfig();
    const paramsText = config.params && Object.keys(config.params).length ? JSON.stringify(config.params, null, 2) : '';
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wks-how">
            <div class="wks-how__main"><b>启用自定义语音接口</b><small>保存后写入本机唯一配置 <code>wk.ttsCustomV1</code>，阅读器听书直接调用服务端 <code>/api/tts/custom</code>；失败自动回退在线音色 / 系统语音</small></div>
            <button class="wk-switch" data-voice-toggle="enabled" role="switch" aria-checked="${config.enabled ? 'true' : 'false'}"><span class="wk-switch__thumb"></span></button>
          </div>
          <label class="wks-field"><span>服务名称</span><input class="wks-input" data-voice-field="name" value="${esc(config.name)}" placeholder="例如 自建语音接口" maxlength="60"></label>
          <label class="wks-field"><span>接口地址 Endpoint</span><input class="wks-input" data-voice-field="url" value="${esc(config.url)}" placeholder="https://tts.example.com/v1/audio/speech" autocomplete="off" spellcheck="false"></label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <label class="wks-field" style="flex:1;"><span>音色 Voice</span><input class="wks-input" data-voice-field="voice" value="${esc(config.voice)}" placeholder="alloy / zh-CN-XiaoxiaoNeural"></label>
            <label class="wks-field" style="flex:0 0 170px;"><span>文本字段</span>
              <select class="wks-input" data-voice-field="textField">
                <option value="text"${config.textField !== 'input' ? ' selected' : ''}>text（通用）</option>
                <option value="input"${config.textField === 'input' ? ' selected' : ''}>input（OpenAI 兼容）</option>
              </select>
            </label>
          </div>
          <label class="wks-field"><span>参数 JSON（合并进请求体，可留空）</span>
            <textarea class="wks-input wks-textarea" data-voice-field="params" spellcheck="false" placeholder='{"model":"tts-1","response_format":"mp3"}'>${esc(paramsText)}</textarea>
          </label>
          <label class="wks-field"><span>Authorization（只存本机，可留空）</span><input class="wks-input" data-voice-field="authorization" type="password" value="${esc(
            config.authorization
          )}" autocomplete="off" placeholder="Bearer sk-…"></label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-voice-action="save">保存配置</button>
            <button class="wk-glass-text-btn" data-voice-action="test">测试接口</button>
          </div>
          <div id="wksVoiceStatus"></div>
          <p class="wks-hint">与阅读器听书共用同一份配置：保存地址 / 音色 / 参数后，打开 read.html 的听书会直接把这些字段放进 <code>/api/tts/custom</code> 的请求体。<br>接口由本站服务端代理请求（避免浏览器 CORS）；密钥只保存在本机 localStorage，不进入 Profile 同步。</p>
        </div>
      </div>
    `;
    const readFields = () => {
      const fields = {};
      body.querySelectorAll('[data-voice-field]').forEach((el) => {
        fields[el.dataset.voiceField] = el.value;
      });
      return fields;
    };
    const commit = () => {
      const fields = readFields();
      const next = saveVoiceConfig({
        name: fields.name,
        url: fields.url,
        voice: fields.voice,
        textField: fields.textField,
        params: fields.params,
        authorization: fields.authorization,
      });
      return next;
    };
    body.querySelector('[data-voice-action="save"]')?.addEventListener('click', () => {
      try {
        const next = commit();
        haptics.play('success');
        window.wkToast?.(next.enabled ? '语音接口配置已保存并启用' : '语音接口配置已保存（未启用）');
        render();
      } catch (error) {
        haptics.play('error');
        const status = body.querySelector('#wksVoiceStatus');
        if (status) status.innerHTML = `<div class="wks-error">保存失败：${esc(error?.message || error)}</div>`;
      }
    });
    body.querySelector('[data-voice-toggle="enabled"]')?.addEventListener('click', () => {
      try {
        saveVoiceConfig({ enabled: !readVoiceConfig().enabled });
        haptics.play('selection');
        render();
      } catch (error) {
        haptics.play('error');
        const status = body.querySelector('#wksVoiceStatus');
        if (status) status.innerHTML = `<div class="wks-error">${esc(error?.message || error)}</div>`;
      }
    });
    body.querySelector('[data-voice-action="test"]')?.addEventListener('click', async () => {
      const status = body.querySelector('#wksVoiceStatus');
      let config;
      try {
        config = commit();
      } catch (error) {
        if (status) status.innerHTML = `<div class="wks-error">${esc(error?.message || error)}</div>`;
        return;
      }
      if (!config.url) {
        if (status) status.innerHTML = '<div class="wks-error">请先填写接口地址</div>';
        return;
      }
      if (status) status.innerHTML = '<div class="wks-hint">正在通过 /api/tts/custom 请求接口…</div>';
      haptics.play('action');
      const { url, init, body: payload } = buildVoiceRequest(config, '夜色落在纸页上，这是一段语音接口测试。');
      window.__wkVoiceTestPayload = payload;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const started = performance.now();
      try {
        const response = await fetch(url, { ...init, signal: controller.signal, credentials: 'same-origin' });
        const buffer = await response.arrayBuffer();
        const elapsed = Math.round(performance.now() - started);
        if (!response.ok) {
          let detail = '';
          try {
            detail = JSON.parse(new TextDecoder().decode(buffer))?.error || '';
          } catch {
            /* 非 JSON 错误体 */
          }
          throw new Error(`HTTP ${response.status}${detail ? ` · ${detail}` : ''}`);
        }
        const type = response.headers.get('content-type') || '未知类型';
        if (status) {
          status.innerHTML = `<div class="wks-ok">接口可用：HTTP ${response.status} · ${esc(type)} · ${formatBytesForSettings(
            buffer.byteLength
          )} · ${elapsed}ms</div>`;
        }
        haptics.play('success');
      } catch (error) {
        const message = error?.name === 'AbortError' ? '请求超时（20s）' : error?.message || String(error);
        if (status) {
          status.innerHTML = `<div class="wks-error">接口测试失败：${esc(message)}<br>服务端会拒绝非 https 或内网地址；第三方接口需自身可用。</div>`;
        }
        haptics.play('error');
      } finally {
        clearTimeout(timer);
      }
    });
  };
  render();
}

/* --------------------------- 帧率偏好 --------------------------- */

const FRAME_RATE_KEY = 'wk.frameRatePref';
const FRAME_RATE_MODES = Object.freeze([
  { id: 'auto', label: '自动', cap: 0, desc: '跟随浏览器与屏幕刷新，不人为限制 rAF' },
  { id: 'high', label: '高刷流畅', cap: 120, desc: '动画帧步进上限 120fps，适合 120Hz 屏幕' },
  { id: 'eco', label: '省电 30fps', cap: 30, desc: 'Canvas 与 3D 书架动画最多 30fps，降低耗电与发热' },
]);

function readFrameRatePref() {
  try {
    const raw = JSON.parse(localStorage.getItem(FRAME_RATE_KEY) || 'null');
    const mode = FRAME_RATE_MODES.find((item) => item.id === raw?.mode)?.id || 'auto';
    return { mode, updatedAt: Number(raw?.updatedAt) || 0 };
  } catch {
    return { mode: 'auto', updatedAt: 0 };
  }
}

function applyFrameRatePref(mode) {
  const chosen = FRAME_RATE_MODES.find((item) => item.id === mode) || FRAME_RATE_MODES[0];
  const payload = { mode: chosen.id, cap: chosen.cap, updatedAt: Date.now() };
  try {
    localStorage.setItem(FRAME_RATE_KEY, JSON.stringify(payload));
  } catch {
    /* 忽略 */
  }
  window.__wkFrameRate = payload;
  document.documentElement.dataset.frameRate = chosen.id;
  window.wkFrameRate?.refresh?.();
  window.dispatchEvent(new CustomEvent('wk:frame-rate-change', { detail: payload }));
  return payload;
}

/* --------------------- P1-08：全局 rAF 帧率调速器 ---------------------
 * 帧率偏好不再只是设置页里的一个数字：这里包装 window.requestAnimationFrame，
 * 省电模式把每个回调链实际节流到 >= 1000/30ms（实测约 33ms），自动模式原样透传。
 * 设置页的「实测 FPS」、3D 书架、Canvas、听书跟随动画都走同一个 rAF。
 */
function installFrameRateGovernor() {
  if (window.__wkFrameRateGovernorInstalled) return window.wkFrameRate;
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  let mode = readFrameRatePref().mode;
  let cap = FRAME_RATE_MODES.find((item) => item.id === mode)?.cap || 0;
  let overrideCap = 0;
  const intervals = [];
  const state = { calls: 0, callbacks: 0, throttled: 0, lastTs: 0 };

  const effectiveCap = () => overrideCap || cap;
  const refresh = () => {
    mode = readFrameRatePref().mode;
    cap = FRAME_RATE_MODES.find((item) => item.id === mode)?.cap || 0;
    document.documentElement.dataset.frameRate = mode;
    return effectiveCap();
  };
  refresh();
  window.addEventListener('wk:frame-rate-change', refresh);
  window.addEventListener('storage', (event) => {
    if (event && event.key === FRAME_RATE_KEY) refresh();
  });
  document.documentElement.dataset.frameRate = mode;

  // 队列式调度：所有回调共用同一 30fps 时钟（先到先服务），避免“每个新 rAF 首帧立即执行”
  // 把节流击穿；回调内部再次 rAF 时会排到同一时钟的下一拍。
  const pending = new Map();
  let nextHandle = 1;
  let loopHandle = 0;
  let lastDispatchTs = 0;
  function scheduleLoop() {
    if (loopHandle) return;
    loopHandle = nativeRaf(dispatchLoop);
  }
  function dispatchLoop(ts) {
    loopHandle = 0;
    const limit = effectiveCap();
    if (!limit) {
      // 偏好被切回自动：把队列原样交还原生 rAF。
      const batch = [...pending.entries()];
      pending.clear();
      for (const [, callback] of batch) {
        try {
          nativeRaf(callback);
        } catch (error) {
          setTimeout(() => {
            throw error;
          }, 0);
        }
      }
      lastDispatchTs = 0;
      return;
    }
    const minDelta = 1000 / limit - 1;
    if (lastDispatchTs && ts - lastDispatchTs < minDelta) {
      scheduleLoop();
      return;
    }
    const delta = lastDispatchTs ? ts - lastDispatchTs : 0;
    lastDispatchTs = ts;
    if (delta > 0) {
      intervals.push(delta);
      if (intervals.length > 600) intervals.shift();
    }
    const batch = [...pending.entries()];
    pending.clear();
    for (const [, callback] of batch) {
      state.callbacks += 1;
      state.lastTs = ts;
      try {
        callback(ts);
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
    if (pending.size) scheduleLoop();
  }

  window.requestAnimationFrame = function walletFrameRateRaf(callback) {
    if (typeof callback !== 'function') return nativeRaf(callback);
    state.calls += 1;
    if (!effectiveCap()) {
      state.callbacks += 1;
      return nativeRaf(callback);
    }
    const handle = nextHandle++;
    pending.set(handle, callback);
    scheduleLoop();
    return handle;
  };
  window.cancelAnimationFrame = function walletFrameRateCancel(handle) {
    if (pending.has(handle)) {
      pending.delete(handle);
      return;
    }
    nativeCancel(handle);
  };

  function measure(durationMs = 800) {
    return new Promise((resolve) => {
      const stamps = [];
      const started = performance.now();
      const step = (now) => {
        stamps.push(now);
        if (now - started >= durationMs) {
          const deltas = stamps
            .slice(1)
            .map((value, index) => value - stamps[index])
            .filter((value) => value > 0);
          const total = deltas.reduce((sum, value) => sum + value, 0);
          const sorted = deltas.slice().sort((a, b) => a - b);
          resolve({
            mode,
            cap: effectiveCap(),
            effectiveCap: effectiveCap(),
            frames: stamps.length,
            avgIntervalMs: deltas.length ? Math.round((total / deltas.length) * 10) / 10 : 0,
            medianMs: sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10 : 0,
            minMs: sorted.length ? Math.round(sorted[0] * 10) / 10 : 0,
            maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
            avgFps: total > 0 ? Math.round((1000 * deltas.length) / total) : 0,
            durationMs: Math.round(now - started),
            overrideCap,
          });
          return;
        }
        window.requestAnimationFrame(step);
      };
      window.requestAnimationFrame(step);
    });
  }

  const api = {
    installed: true,
    get mode() {
      return mode;
    },
    get cap() {
      return effectiveCap();
    },
    get overrideCap() {
      return overrideCap;
    },
    get throttledCallbacks() {
      return state.throttled;
    },
    setOverride(value) {
      overrideCap = Math.max(0, Number(value) || 0);
      return effectiveCap();
    },
    refresh,
    measure,
    stats() {
      return {
        mode,
        cap,
        overrideCap,
        calls: state.calls,
        callbacks: state.callbacks,
        throttled: state.throttled,
        avgIntervalMs: intervals.length
          ? Math.round((intervals.reduce((sum, value) => sum + value, 0) / intervals.length) * 10) / 10
          : 0,
      };
    },
  };
  window.__wkFrameRateGovernorInstalled = true;
  window.wkFrameRate = api;
  return api;
}

installFrameRateGovernor();

/* --------------------- P1-08：离线自适应（低性能 + 恢复） ---------------------
 * adaptWhenOffline=true 且断网：临时打开低性能（玻璃/动效降级）并把 rAF 覆盖到 30fps；
 * online 后恢复用户原来的低性能与帧率偏好。可用 window.__wkOfflineAdapt 查看状态。
 */
function applyOfflineAdaptation() {
  const usage = getAppPrefs().usage || {};
  const enabled = usage.adaptWhenOffline === true;
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const current = window.__wkOfflineAdapt || null;
  if (enabled && offline && !current?.active) {
    const before = {
      lowPerf: !!getAppPrefs().effects?.lowPerf?.enabled,
      frameRateMode: window.wkFrameRate?.mode || readFrameRatePref().mode,
    };
    saveAppPrefs({ effects: { lowPerf: { enabled: true } } });
    notifyVisualPrefs();
    document.documentElement.dataset.wkOffline = '1';
    document.documentElement.classList.add('wk-offline-adapted', 'wk-reduce-motion');
    const cap = window.wkFrameRate?.setOverride(30) || 30;
    window.__wkOfflineAdapt = { active: true, lowPerf: true, before, cap, at: Date.now() };
    window.dispatchEvent(new CustomEvent('wk:offline-adapt', { detail: window.__wkOfflineAdapt }));
    return window.__wkOfflineAdapt;
  }
  if (current?.active && (!offline || !enabled)) {
    const before = current.before || {};
    saveAppPrefs({ effects: { lowPerf: { enabled: !!before.lowPerf } } });
    notifyVisualPrefs();
    delete document.documentElement.dataset.wkOffline;
    document.documentElement.classList.remove('wk-offline-adapted');
    if (!current.keptReduceMotion) document.documentElement.classList.remove('wk-reduce-motion');
    window.wkFrameRate?.setOverride(0);
    window.__wkOfflineAdapt = { active: false, restored: true, before, at: Date.now() };
    window.dispatchEvent(new CustomEvent('wk:offline-adapt', { detail: window.__wkOfflineAdapt }));
    return window.__wkOfflineAdapt;
  }
  return current;
}

window.wkOfflineAdapt = {
  refresh: applyOfflineAdaptation,
  get state() {
    return window.__wkOfflineAdapt || null;
  },
};
window.addEventListener('online', applyOfflineAdaptation);
window.addEventListener('offline', applyOfflineAdaptation);
if (typeof window !== 'undefined') setTimeout(applyOfflineAdaptation, 0);

function measureRafFps(durationMs = 1200) {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve({ frames: 0, avgFps: 0, maxMs: 0, longFrames: 0 });
      return;
    }
    const started = performance.now();
    const deltas = [];
    let last = started;
    let frames = 0;
    const tick = (now) => {
      const delta = now - last;
      last = now;
      if (delta > 0) deltas.push(delta);
      frames += 1;
      if (now - started >= durationMs) {
        const total = deltas.reduce((sum, value) => sum + value, 0);
        const sorted = deltas.slice().sort((a, b) => a - b);
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0;
        resolve({
          frames,
          avgFps: total > 0 ? Math.round((1000 * deltas.length) / total) : 0,
          p95Ms: Math.round(p95 * 10) / 10,
          maxMs: Math.round((sorted[sorted.length - 1] || 0) * 10) / 10,
          longFrames: deltas.filter((value) => value > 25).length,
          durationMs: Math.round(now - started),
        });
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function renderFrameRatePage(body) {
  let measureToken = 0;
  const render = (measured = null) => {
    const pref = readFrameRatePref();
    const current = FRAME_RATE_MODES.find((item) => item.id === pref.mode) || FRAME_RATE_MODES[0];
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">帧率与刷新上限偏好</div>
          <div class="wks-list">
            ${FRAME_RATE_MODES.map(
              (item) => `
              <button class="wks-row" data-frame-mode="${item.id}" style="text-align:left;background:transparent;color:inherit;cursor:pointer;${
                item.id === pref.mode ? 'border-color:var(--wk-primary,#181818);' : ''
              }">
                <span class="wks-pill">${item.cap ? `${item.cap}fps` : 'AUTO'}</span>
                <div class="wks-row__main"><b>${esc(item.label)}</b><small>${esc(item.desc)}</small></div>
                <span class="wks-pill">${item.id === pref.mode ? '当前' : '选择'}</span>
              </button>`
            ).join('')}
          </div>
          <div style="margin-top:12px;padding:12px;border:1px solid var(--wk-outline-variant,#d8dbd5);border-radius:12px;">
            <div style="display:flex;align-items:baseline;gap:10px;">
              <span class="wks-fps" id="wksFpsValue">${measured ? measured.avgFps : '—'}</span>
              <span class="wks-pill">实测 FPS</span>
              <span class="wks-pill">长帧 ${measured ? measured.longFrames : '—'} 帧</span>
            </div>
            <p class="wks-hint" id="wksFpsDetail">${
              measured
                ? `采样 ${measured.durationMs}ms / ${measured.frames} 帧 · P95 ${measured.p95Ms}ms · 最大 ${measured.maxMs}ms`
                : '点击下方按钮在当前页面实测 1.2 秒 requestAnimationFrame 帧率。'
            }</p>
            <div class="wks-progress"><i id="wksFpsBar" style="width:${measured ? Math.min(100, (measured.avgFps / 60) * 100) : 0}%"></i></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
            <button class="wk-glass-text-btn wk-glass-text-btn--primary" data-frame-action="measure">实测当前帧率</button>
            <button class="wk-glass-text-btn" data-frame-action="apply">重新应用偏好</button>
          </div>
          <p class="wks-hint">浏览器无法直接改写硬件屏幕刷新率：此偏好会真实包装 window.requestAnimationFrame，对全站动画（3D 书架 / Canvas / 听书跟随）统一节流；省电 30fps 下实测回调间隔约 33ms，自动模式透传。系统最终调度仍可能降频。</p>
        </div>
      </div>
    `;
    body.querySelectorAll('[data-frame-mode]').forEach((button) => {
      button.addEventListener('click', () => {
        haptics.play('selection');
        applyFrameRatePref(button.dataset.frameMode);
        render(measured);
        window.wkToast?.(`帧率偏好：${FRAME_RATE_MODES.find((item) => item.id === button.dataset.frameMode)?.label}`);
      });
    });
    body.querySelector('[data-frame-action="apply"]')?.addEventListener('click', () => {
      applyFrameRatePref(readFrameRatePref().mode);
      window.wkToast?.('已重新应用帧率偏好');
    });
    body.querySelector('[data-frame-action="measure"]')?.addEventListener('click', async () => {
      const token = ++measureToken;
      const value = body.querySelector('#wksFpsValue');
      const detail = body.querySelector('#wksFpsDetail');
      if (value) value.textContent = '…';
      if (detail) detail.textContent = '正在采样 1.2 秒…';
      const measuredResult = await measureRafFps(1200);
      if (token !== measureToken) return;
      render(measuredResult);
      haptics.play('success');
    });
    hydrateArchiveIcons(body);
    void current;
  };
  applyFrameRatePref(readFrameRatePref().mode);
  render();
}

/* --------------------------- 离线缓存管理 --------------------------- */

async function cacheStorageSnapshot(limitPerCache = 400) {
  if (typeof caches === 'undefined') return { supported: false, caches: [] };
  const names = await caches.keys();
  const list = [];
  for (const name of names) {
    const cache = await caches.open(name);
    const requests = await cache.keys();
    let bytes = 0;
    let measured = 0;
    for (const request of requests.slice(0, limitPerCache)) {
      try {
        const response = await cache.match(request);
        if (!response) continue;
        const header = Number(response.headers.get('content-length'));
        if (Number.isFinite(header) && header > 0) {
          bytes += header;
        } else {
          const blob = await response.clone().blob();
          bytes += blob.size;
        }
        measured += 1;
      } catch {
        /* 单个条目读取失败不影响统计 */
      }
    }
    list.push({
      name,
      entries: requests.length,
      bytes,
      measured,
      truncated: requests.length > limitPerCache,
    });
  }
  return { supported: true, caches: list };
}

async function renderCachePage(body) {
  let busy = false;
  const render = async () => {
    body.innerHTML = `<div class="settings-stack"><div class="wk-panel settings-card archive-registration"><div class="wks-progress"><i style="width:40%"></i></div><p class="wks-hint">正在统计缓存与 IndexedDB…</p></div></div>`;
    const [usage, cacheSnapshot, books] = await Promise.all([
      localDB.usage().catch((error) => ({ error: error?.message || String(error) })),
      cacheStorageSnapshot().catch((error) => ({
        supported: false,
        error: error?.message || String(error),
        caches: [],
      })),
      localDB.listBooks().catch(() => []),
    ]);
    const quotaPercent = usage?.quota > 0 ? Math.min(100, Math.round((usage.usage / usage.quota) * 100)) : 0;
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">本机存储概览</div>
          <div class="wks-stat">
            <div><strong>${usage?.quota ? formatBytesForSettings(usage.quota) : '—'}</strong><span>浏览器配额</span></div>
            <div><strong>${usage?.usage ? formatBytesForSettings(usage.usage) : '—'}</strong><span>已用（含缓存）</span></div>
            <div><strong>${formatBytesForSettings(usage?.totalBytes || 0)}</strong><span>私有书库（文件+封面）</span></div>
            <div><strong>${books.length}</strong><span>本机书籍</span></div>
          </div>
          <div class="wks-progress"><i style="width:${quotaPercent}%"></i></div>
          <p class="wks-hint">配额由浏览器给出，${usage?.persisted ? '已授予持久化存储。' : '未授予持久化存储，系统空间紧张时可能清理。'} 私有书库${usage?.tombstoneCount ? `含 ${usage.tombstoneCount} 条待同步墓碑。` : '当前无待同步墓碑。'}</p>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">IndexedDB 本机书籍</div>
          ${
            books.length
              ? `<div class="wks-list">${books
                  .map(
                    (book) =>
                      `<div class="wks-row"><div class="wks-row__main"><b>${esc(book.title)}</b><small>${esc(
                        book.format.toUpperCase()
                      )} · ${formatBytesForSettings(book.fileSize)} · ${book.chapterCount || 0} 章</small></div><button class="wk-glass-text-btn" data-cache-delete="${esc(
                        book.id
                      )}">删除</button></div>`
                  )
                  .join('')}</div>`
              : `<p class="wks-hint">本机还没有私有书籍。</p>`
          }
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">Service Worker / Cache Storage</div>
          ${
            cacheSnapshot.supported
              ? cacheSnapshot.caches.length
                ? `<div class="wks-list">${cacheSnapshot.caches
                    .map(
                      (cache) =>
                        `<div class="wks-row"><div class="wks-row__main"><b>${esc(cache.name)}</b><small>${cache.entries} 个条目 · ${formatBytesForSettings(
                          cache.bytes
                        )}${cache.truncated ? `（仅统计前 ${cache.measured} 条）` : ''}</small></div><button class="wk-glass-text-btn" data-cache-drop="${esc(
                          cache.name
                        )}">删除缓存</button></div>`
                    )
                    .join('')}</div>
                <button class="wk-glass-text-btn" data-cache-action="clear-all" style="margin-top:10px;">清空全部 Cache Storage</button>
                <p class="wks-hint">清空后离线外壳会在下次访问时重新下载；不会删除私有书库中的 EPUB 正文。</p>`
                : '<p class="wks-hint">当前没有 Cache Storage 缓存。</p>'
              : `<p class="wks-hint">此浏览器不支持 Cache Storage${cacheSnapshot.error ? `：${esc(cacheSnapshot.error)}` : ''}。</p>`
          }
        </div>
      </div>
    `;
    body.querySelectorAll('[data-cache-delete]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        try {
          await localDB.deleteBook(button.dataset.cacheDelete);
          window.wkToast?.('已删除本机书籍');
          await render();
        } catch (error) {
          window.wkToast?.(`删除失败：${error?.message || error}`, 3200);
        } finally {
          busy = false;
        }
      });
    });
    body.querySelectorAll('[data-cache-drop]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        try {
          const deleted = await caches.delete(button.dataset.cacheDrop);
          window.wkToast?.(deleted ? '缓存已删除' : '缓存不存在', 2400);
          await render();
        } catch (error) {
          window.wkToast?.(`删除失败：${error?.message || error}`, 3200);
        } finally {
          busy = false;
        }
      });
    });
    body.querySelector('[data-cache-action="clear-all"]')?.addEventListener('click', async () => {
      if (busy) return;
      const ok = window.confirm?.('清空全部 Cache Storage？离线外壳会在下次访问时重新下载。');
      if (!ok) return;
      busy = true;
      try {
        const names = await caches.keys();
        for (const name of names) await caches.delete(name);
        try {
          const cc = await import('./chapter-cache.js');
          await cc.clearChapterCache();
        } catch {}
        window.wkToast?.(`已清理 ${names.length} 个缓存与已读章节缓存`, 2600);
        await render();
      } catch (error) {
        window.wkToast?.(`清理失败：${error?.message || error}`, 3200);
      } finally {
        busy = false;
      }
    });
  };
  await render();
}

/* --------------------------- 清理插图缓存 --------------------------- */

const IMAGE_URL_RE = /\.(png|jpe?g|webp|gif|avif|svg)(\?|$)/i;

async function scanIllustrationCache(perCacheLimit = 300) {
  if (typeof caches === 'undefined')
    return { supported: false, caches: [], totalEntries: 0, totalBytes: 0, samples: [] };
  const names = await caches.keys();
  const cachesOut = [];
  const samples = [];
  let totalEntries = 0;
  let totalBytes = 0;
  for (const name of names) {
    const cache = await caches.open(name);
    const requests = await cache.keys();
    const matched = [];
    for (const request of requests.slice(0, perCacheLimit)) {
      const url = request.url;
      let isImage = IMAGE_URL_RE.test(url);
      if (!isImage) {
        try {
          const response = await cache.match(request);
          const type = response?.headers.get('content-type') || '';
          isImage = /^image\//i.test(type);
        } catch {
          isImage = false;
        }
      }
      if (!isImage) continue;
      let bytes = 0;
      try {
        const response = await cache.match(request);
        const header = Number(response?.headers.get('content-length'));
        if (Number.isFinite(header) && header > 0) bytes = header;
        else {
          const blob = await response.clone().blob();
          bytes = blob.size;
        }
      } catch {
        bytes = 0;
      }
      matched.push({ request, url, bytes });
      if (samples.length < 20) samples.push({ cache: name, url, bytes });
    }
    const bytes = matched.reduce((sum, item) => sum + item.bytes, 0);
    cachesOut.push({ name, entries: matched.length, bytes, truncated: requests.length > perCacheLimit, matched });
    totalEntries += matched.length;
    totalBytes += bytes;
  }
  return { supported: true, caches: cachesOut, totalEntries, totalBytes, samples };
}

async function renderIllustCachePage(body) {
  let busy = false;
  const render = async () => {
    body.innerHTML = `<div class="settings-stack"><div class="wk-panel settings-card archive-registration"><p class="wks-hint">正在扫描 Cache Storage 中的插图…</p></div></div>`;
    const snapshot = await scanIllustrationCache().catch((error) => ({
      supported: false,
      error: error?.message || String(error),
      caches: [],
      totalEntries: 0,
      totalBytes: 0,
      samples: [],
    }));
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">插图缓存</div>
          <div class="wks-stat">
            <div><strong>${snapshot.totalEntries}</strong><span>已缓存插图</span></div>
            <div><strong>${formatBytesForSettings(snapshot.totalBytes)}</strong><span>占用体积</span></div>
          </div>
          ${
            !snapshot.supported
              ? `<p class="wks-hint">此浏览器不支持 Cache Storage${snapshot.error ? `：${esc(snapshot.error)}` : ''}。</p>`
              : snapshot.caches.some((cache) => cache.entries > 0)
                ? `<div class="wks-list">${snapshot.caches
                    .filter((cache) => cache.entries > 0)
                    .map(
                      (cache) =>
                        `<div class="wks-row"><div class="wks-row__main"><b>${esc(cache.name)}</b><small>${cache.entries} 张插图 · ${formatBytesForSettings(
                          cache.bytes
                        )}</small></div><button class="wk-glass-text-btn" data-illust-clear="${esc(cache.name)}">清理</button></div>`
                    )
                    .join('')}</div>
                   <div style="margin-top:10px;"><button class="wk-glass-text-btn wk-glass-text-btn--primary" data-illust-action="clear-all">清理全部插图缓存</button></div>
                   ${
                     snapshot.samples.length
                       ? `<div class="wk-sheet-subhead" style="margin-top:12px;">样例</div><div class="wks-list">${snapshot.samples
                           .slice(0, 6)
                           .map(
                             (item) =>
                               `<div class="wks-row"><div class="wks-row__main"><b>${esc(
                                 item.url.split('/').pop()?.slice(0, 60) || item.url.slice(0, 60)
                               )}</b><small>${esc(item.cache)} · ${formatBytesForSettings(item.bytes)}</small></div></div>`
                           )
                           .join('')}</div>`
                       : ''
                   }`
                : `<p class="wks-hint">没有找到插图缓存。${snapshot.caches.length ? `已扫描 ${snapshot.caches.length} 个缓存。` : ''}</p>`
          }
          <p class="wks-hint">只清理图片响应，不影响书架、正文缓存与阅读记录；插图下次查看时会重新下载。</p>
        </div>
      </div>
    `;
    const clearCache = async (name) => {
      if (busy) return;
      busy = true;
      try {
        const cache = await caches.open(name);
        const requests = await cache.keys();
        let removed = 0;
        for (const request of requests) {
          if (IMAGE_URL_RE.test(request.url)) {
            if (await cache.delete(request)) removed += 1;
            continue;
          }
          const response = await cache.match(request);
          if (response && /^image\//i.test(response.headers.get('content-type') || '')) {
            if (await cache.delete(request)) removed += 1;
          }
        }
        try {
          const cc = await import('./chapter-cache.js');
          await cc.clearAssetCache();
        } catch {}
        window.wkToast?.(`已清理 ${removed} 张插图`, 2600);
        await render();
      } catch (error) {
        window.wkToast?.(`清理失败：${error?.message || error}`, 3200);
      } finally {
        busy = false;
      }
    };
    body.querySelectorAll('[data-illust-clear]').forEach((button) => {
      button.addEventListener('click', () => {
        haptics.play('action');
        clearCache(button.dataset.illustClear);
      });
    });
    body.querySelector('[data-illust-action="clear-all"]')?.addEventListener('click', async () => {
      if (!window.confirm?.('清理全部插图缓存？插图下次查看时会重新下载。')) return;
      haptics.play('action');
      for (const cache of snapshot.caches) {
        if (cache.entries > 0) await clearCache(cache.name);
      }
    });
  };
  await render();
}

/* --------------------------- 插图排版 --------------------------- */

const ILLUSTRATION_LAYOUT_KEY = 'wk.illustrationLayoutV1';
const ILLUSTRATION_DEFAULT_LAYOUT = Object.freeze({
  fit: 'auto',
  align: 'center',
  caption: true,
  zoom: true,
  maxHeight: 360,
});

function readIllustrationLayout() {
  try {
    const raw = JSON.parse(localStorage.getItem(ILLUSTRATION_LAYOUT_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { ...ILLUSTRATION_DEFAULT_LAYOUT };
    return {
      fit: ['auto', 'full', 'half'].includes(raw.fit) ? raw.fit : 'auto',
      align: ['center', 'left', 'right'].includes(raw.align) ? raw.align : 'center',
      caption: raw.caption !== false,
      zoom: raw.zoom !== false,
      maxHeight: Math.max(120, Math.min(720, Number(raw.maxHeight) || 360)),
    };
  } catch {
    return { ...ILLUSTRATION_DEFAULT_LAYOUT };
  }
}

function saveIllustrationLayout(patch) {
  const next = { ...readIllustrationLayout(), ...patch };
  try {
    localStorage.setItem(ILLUSTRATION_LAYOUT_KEY, JSON.stringify(next));
  } catch {
    /* 忽略 */
  }
  applyIllustrationLayout(next);
  return next;
}

function applyIllustrationLayout(layout) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty(
    '--wk-illustration-fit',
    layout.fit === 'full' ? '100%' : layout.fit === 'half' ? '48%' : 'auto'
  );
  root.style.setProperty('--wk-illustration-align', layout.align);
  root.style.setProperty('--wk-illustration-max-height', `${layout.maxHeight}px`);
  root.style.setProperty('--wk-illustration-caption', layout.caption ? 'block' : 'none');
  window.dispatchEvent(new CustomEvent('wk:illustration-layout-change', { detail: layout }));
}

function readRemovedIllustrations() {
  try {
    const raw = JSON.parse(localStorage.getItem('wk.b1.autoIllustrationRemoved') || 'null');
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const [bookId, keys] of Object.entries(raw)) {
      if (Array.isArray(keys) && keys.length) out[bookId] = keys.slice(0, 500);
    }
    return out;
  } catch {
    return {};
  }
}

function countIllustrationMarkers(chapters) {
  let count = 0;
  for (const chapter of Array.isArray(chapters) ? chapters : []) {
    const text = typeof chapter?.text === 'string' ? chapter.text : '';
    const matches = text.match(/\[插图\]/g);
    if (matches) count += matches.length;
  }
  return count;
}

async function renderIllustLayoutPage(body) {
  let localBooks = [];
  try {
    localBooks = await localDB.listBooks();
  } catch {
    localBooks = [];
  }
  const bookStats = [];
  for (const book of localBooks.slice(0, 30)) {
    try {
      const content = await localDB.getContent(book.id);
      bookStats.push({
        id: book.id,
        title: book.title,
        count: countIllustrationMarkers(content?.chapters),
        format: book.format,
      });
    } catch {
      bookStats.push({ id: book.id, title: book.title, count: 0, format: book.format });
    }
  }
  const render = () => {
    const layout = readIllustrationLayout();
    applyIllustrationLayout(layout);
    const removed = readRemovedIllustrations();
    const removedCount = Object.values(removed).reduce((sum, keys) => sum + keys.length, 0);
    const previewStyle = [
      `max-height:${layout.maxHeight}px`,
      `width:${layout.fit === 'full' ? '100%' : layout.fit === 'half' ? '48%' : 'auto'}`,
      `margin-left:${layout.align === 'right' ? 'auto' : layout.align === 'center' ? 'auto' : '0'}`,
      `margin-right:${layout.align === 'left' ? 'auto' : 'auto'}`,
      `display:block`,
    ].join(';');
    body.innerHTML = `
      <div class="settings-stack">
        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">插图版式</div>
          <div class="wks-field"><span>宽度</span>
            <div class="wks-list" style="flex-direction:row;flex-wrap:wrap;">
              ${[
                ['auto', '自适应（不超过正文宽度）'],
                ['full', '通栏铺满'],
                ['half', '半栏（与文字并排）'],
              ]
                .map(
                  ([value, label]) =>
                    `<button class="wks-pill" data-illust-fit="${value}" style="height:30px;padding:0 12px;${
                      layout.fit === value ? 'border-color:var(--wk-primary,#181818);font-weight:600;' : ''
                    }">${label}</button>`
                )
                .join('')}
            </div>
          </div>
          <div class="wks-field"><span>对齐</span>
            <div class="wks-list" style="flex-direction:row;flex-wrap:wrap;">
              ${[
                ['center', '居中'],
                ['left', '左对齐（文字绕排）'],
                ['right', '右对齐（文字绕排）'],
              ]
                .map(
                  ([value, label]) =>
                    `<button class="wks-pill" data-illust-align="${value}" style="height:30px;padding:0 12px;${
                      layout.align === value ? 'border-color:var(--wk-primary,#181818);font-weight:600;' : ''
                    }">${label}</button>`
                )
                .join('')}
            </div>
          </div>
          <label class="wks-field"><span>最大高度：${layout.maxHeight}px</span>
            <input class="wks-input" type="range" id="wksIllustHeight" min="120" max="720" step="20" value="${layout.maxHeight}">
          </label>
          <div class="wks-how">
            <div class="wks-how__main"><b>显示插图说明</b><small>有图注时在插图下方显示来源/说明文字</small></div>
            <button class="wk-switch" data-illust-pref="caption" role="switch" aria-checked="${layout.caption ? 'true' : 'false'}"><span class="wk-switch__thumb"></span></button>
          </div>
          <div class="wks-how">
            <div class="wks-how__main"><b>点击查看大图</b><small>点击插图进入全屏查看器（滚轮/双指缩放、拖拽平移）</small></div>
            <button class="wk-switch" data-illust-pref="zoom" role="switch" aria-checked="${layout.zoom ? 'true' : 'false'}"><span class="wk-switch__thumb"></span></button>
          </div>
          <p class="wks-hint">版式通过 CSS 变量 <code>--wk-illustration-*</code> 与 <code>wk:illustration-layout-change</code> 事件暴露，阅读器接入后立即生效；不会改写 EPUB 原图或正文。</p>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">实时预览</div>
          <div style="padding:10px;border:1px solid var(--wk-outline-variant,#d8dbd5);border-radius:12px;background:color-mix(in srgb,var(--wk-surface,#fdfcfa) 70%,transparent);">
            <p style="margin:0 0 8px;font-size:12px;line-height:1.6;color:var(--wk-on-surface-variant,#646b62);">雨声敲打着图书馆的旧玻璃窗，书脊背面的编号在暖黄灯光下泛出柔和光泽。插图会按上面的版式排在正文之间。</p>
            <img src="/assets/report/char_book.webp" alt="插图版式预览" style="${previewStyle};border-radius:10px;object-fit:cover;">
            ${layout.caption ? '<p style="margin:6px 0 0;font-size:11px;color:var(--wk-on-surface-variant,#646b62);">图注 · 本卷插图</p>' : ''}
          </div>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">本机书籍插图标记</div>
          ${
            bookStats.length
              ? `<div class="wks-list">${bookStats
                  .map(
                    (item) =>
                      `<div class="wks-row"><div class="wks-row__main"><b>${esc(item.title)}</b><small>${esc(
                        String(item.format || '').toUpperCase()
                      )} · 解析到 ${item.count} 处插图标记</small></div><span class="wks-pill">${item.count} 图</span></div>`
                  )
                  .join('')}</div>`
              : '<p class="wks-hint">本机书库还没有导入书籍；插图标记会在导入 EPUB 时从正文中解析。</p>'
          }
          <p class="wks-hint">EPUB 插图以 <code>[插图] 文件名</code> 标记保留在章节正文中；阅读器集成后可按此版式渲染或全屏查看。</p>
        </div>

        <div class="wk-panel settings-card archive-registration">
          <div class="wk-sheet-subhead">自动插图隐藏记录</div>
          <p class="wks-hint">阅读器长按移除的自动插图记录在本机（<code>wk.b1.autoIllustrationRemoved</code>），共 ${removedCount} 条。</p>
          ${
            removedCount
              ? `<button class="wk-glass-text-btn" data-illust-action="restore-removed">恢复全部已隐藏的自动插图</button>`
              : ''
          }
        </div>
      </div>
    `;
    body.querySelectorAll('[data-illust-fit]').forEach((button) => {
      button.addEventListener('click', () => {
        haptics.play('selection');
        saveIllustrationLayout({ fit: button.dataset.illustFit });
        render();
      });
    });
    body.querySelectorAll('[data-illust-align]').forEach((button) => {
      button.addEventListener('click', () => {
        haptics.play('selection');
        saveIllustrationLayout({ align: button.dataset.illustAlign });
        render();
      });
    });
    body.querySelector('#wksIllustHeight')?.addEventListener('input', (event) => {
      saveIllustrationLayout({ maxHeight: Number(event.target.value) });
      const value = readIllustrationLayout().maxHeight;
      const label = body.querySelector('#wksIllustHeight')?.closest('.wks-field')?.querySelector('span');
      if (label) label.textContent = `最大高度：${value}px`;
      const image = body.querySelector('img[alt="插图版式预览"]');
      if (image) image.style.maxHeight = `${value}px`;
    });
    body.querySelectorAll('[data-illust-pref]').forEach((button) => {
      button.addEventListener('click', () => {
        haptics.play('selection');
        const key = button.dataset.illustPref;
        saveIllustrationLayout({ [key]: !readIllustrationLayout()[key] });
        render();
      });
    });
    body.querySelector('[data-illust-action="restore-removed"]')?.addEventListener('click', () => {
      try {
        localStorage.removeItem('wk.b1.autoIllustrationRemoved');
      } catch {
        /* 忽略 */
      }
      window.dispatchEvent(new CustomEvent('wk:illustration-removed-restored'));
      window.wkToast?.('已恢复全部自动插图');
      render();
    });
    hydrateArchiveIcons(body);
  };
  render();
}

/* --------------------------- 子页路由壳 --------------------------- */

const SETTINGS_EXTRA_ROUTES = Object.freeze({
  'settings/moments': { title: '阅读纪念', code: 'SETTINGS / MOMENTS', render: renderMomentsPage },
  'settings/dictionary': { title: '离线词典', code: 'SETTINGS / DICTIONARY', render: renderDictionaryPage },
  'settings/voice': { title: '自定义语音接口', code: 'SETTINGS / SPEECH', render: renderVoicePage },
  'settings/illust-layout': { title: '插图排版', code: 'SETTINGS / ILLUSTRATIONS', render: renderIllustLayoutPage },
  'settings/frame-rate': { title: '帧率与刷新上限', code: 'SETTINGS / FRAME RATE', render: renderFrameRatePage },
  'settings/cache': { title: '离线缓存管理', code: 'SETTINGS / CACHE', render: renderCachePage },
  'settings/illust-cache': { title: '清理插图缓存', code: 'SETTINGS / ILLUSTRATIONS', render: renderIllustCachePage },
});

const SETTINGS_EXTRA_PREFIX = 'settings/';

let settingsExtraPageEl = null;
let settingsExtraPreviousHash = '';
let settingsExtraRoute = '';

function isSettingsExtraRoute(route) {
  return Object.prototype.hasOwnProperty.call(SETTINGS_EXTRA_ROUTES, route);
}

function settingsExtraHash() {
  return typeof location !== 'undefined' ? String(location.hash || '').replace(/^#/, '') : '';
}

function settingsExtraPageMarkup(route) {
  const meta = SETTINGS_EXTRA_ROUTES[route];
  return `
    <header class="archive-header-bar">
      <button class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn" data-wksub-back data-arch-icon="chev-l" aria-label="返回">
        <svg><use href="#i-chev-l"/></svg>
      </button>
      <div class="archive-header-bar__copy">
        <h1 class="archive-route-title">${esc(meta.title)}</h1>
        <span class="archive-code">${esc(meta.code)}</span>
      </div>
      <div style="min-width:40px;display:flex;justify-content:flex-end;"></div>
    </header>
    <div class="subpage-body"><div class="settings-stack" data-wksub-body><div class="wk-panel settings-card archive-registration"><p class="wks-hint">正在载入…</p></div></div></div>
  `;
}

/**
 * 打开扩展设置子页（阅读纪念 / 离线词典 / 语音接口 / 帧率 / 缓存 / 插图缓存）。
 * 不依赖 pages.js 的路由表：以覆盖层 + 哈希实现，支持深链接与浏览器返回。
 */
export function openSettingsSubpage(route, { standalone = false } = {}) {
  if (typeof document === 'undefined') return false;
  if (!isSettingsExtraRoute(route)) return false;
  ensureSettingsExtraStyle();
  const host = document.getElementById('subpageHost');
  if (!host) return false;
  if (settingsExtraPageEl && settingsExtraPageEl.isConnected && settingsExtraRoute === route) return true;
  if (settingsExtraPageEl && settingsExtraPageEl.isConnected) {
    settingsExtraPageEl.remove();
    settingsExtraPageEl = null;
  }
  const basePage = host.querySelector('.subpage[data-route="settings"]');
  const asStandalone = standalone || !basePage;
  settingsExtraPreviousHash =
    typeof location !== 'undefined' && location.hash && !isSettingsExtraRoute(settingsExtraHash())
      ? location.hash
      : '#settings';
  const section = document.createElement('section');
  section.className = 'subpage archive-atmosphere wksub-page';
  section.dataset.route = route;
  section.dataset.wksubStandalone = asStandalone ? '1' : '0';
  section.dataset.wksubEntering = '1';
  section.innerHTML = settingsExtraPageMarkup(route);
  host.appendChild(section);
  settingsExtraPageEl = section;
  settingsExtraRoute = route;
  section.querySelector('[data-wksub-back]')?.addEventListener('click', () => closeSettingsSubpage());
  hydrateArchiveIcons(section);
  const body = section.querySelector('[data-wksub-body]');
  if (body) {
    try {
      const outcome = SETTINGS_EXTRA_ROUTES[route].render(body);
      if (outcome && typeof outcome.catch === 'function') {
        outcome.catch((error) => {
          body.innerHTML = `<div class="wk-panel settings-card archive-registration"><div class="wks-error">页面加载失败：${esc(
            error?.message || String(error)
          )}</div></div>`;
        });
      }
    } catch (error) {
      body.innerHTML = `<div class="wk-panel settings-card archive-registration"><div class="wks-error">页面加载失败：${esc(
        error?.message || String(error)
      )}</div></div>`;
    }
  }
  try {
    history.replaceState(null, '', `#${route}`);
  } catch {
    /* 忽略 */
  }
  setTimeout(() => {
    if (section.isConnected) delete section.dataset.wksubEntering;
  }, 280);
  return true;
}

export function closeSettingsSubpage() {
  const section = settingsExtraPageEl;
  if (!section) return false;
  const standalone = section.dataset.wksubStandalone === '1';
  settingsExtraPageEl = null;
  settingsExtraRoute = '';
  section.remove();
  if (standalone && typeof window.wkNavigate === 'function') {
    window.wkNavigate('settings');
    return true;
  }
  try {
    history.replaceState(null, '', settingsExtraPreviousHash || '#settings');
  } catch {
    /* 忽略 */
  }
  return true;
}

function ensureSettingsExtraVisible() {
  const route = settingsExtraHash();
  if (!isSettingsExtraRoute(route)) return;
  if (settingsExtraPageEl && settingsExtraPageEl.isConnected && settingsExtraRoute === route) return;
  openSettingsSubpage(route, { standalone: !document.querySelector('.subpage[data-route="settings"]') });
}

/** pages.js 不认这些路由：包装 pushState/replaceState + hashchange 接管深链接。 */
function hookSettingsExtraHistory() {
  if (typeof window === 'undefined' || window.__wkSettingsExtraHooked) return;
  window.__wkSettingsExtraHooked = true;
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    if (typeof original !== 'function') continue;
    history[method] = function patched(state, title, url) {
      const result = original.call(history, state, title, url);
      try {
        if (typeof url === 'string') {
          const route = String(url).replace(/^[^#]*#/, '');
          if (isSettingsExtraRoute(route)) setTimeout(ensureSettingsExtraVisible, 0);
        }
      } catch {
        /* 忽略 */
      }
      return result;
    };
  }
  window.addEventListener('hashchange', () => {
    const route = settingsExtraHash();
    if (isSettingsExtraRoute(route)) {
      ensureSettingsExtraVisible();
      return;
    }
    if (settingsExtraPageEl && settingsExtraPageEl.isConnected) {
      settingsExtraPageEl.remove();
      settingsExtraPageEl = null;
      settingsExtraRoute = '';
    }
  });
  window.addEventListener('wk:settings-subpage', (event) => {
    const route = event?.detail?.route;
    if (typeof route === 'string') openSettingsSubpage(route);
  });
}

/* 设置子页启动：挂 history 钩子 + 深链接兜底。 */
if (typeof window !== 'undefined' && window && typeof document !== 'undefined') {
  hookSettingsExtraHistory();
  const boot = () => {
    const route = settingsExtraHash();
    if (isSettingsExtraRoute(route)) ensureSettingsExtraVisible();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
  window.wkSettingsPages = {
    open: (route, options) => openSettingsSubpage(route, options),
    close: () => closeSettingsSubpage(),
    isOpen: () => !!(settingsExtraPageEl && settingsExtraPageEl.isConnected),
    routes: Object.keys(SETTINGS_EXTRA_ROUTES),
    prefix: SETTINGS_EXTRA_PREFIX,
    version: 'p6l-1',
  };
  // P2-09 acceptance hook: full backup export/merge without a download.
  window.__wkSettingsBackup = {
    build: () => buildBackupPayload(),
    mergeExtras: (payload, options) => applyBackupExtras(payload, options),
    languages: () => LANGUAGE_OPTIONS.map((item) => item.id),
    languageState: () => currentLanguageState(),
    forcePortrait: () => readForcePortrait(),
  };
}

if (typeof document !== 'undefined' && !window.__wkSwitchRowDelegated) {
  window.__wkSwitchRowDelegated = true;
  document.addEventListener('click', (event) => {
    if (event.target.closest('button, a, input, select, textarea, label')) return;
    const row = event.target.closest('.wk-switch-row, .palette-switch-row');
    if (!row) return;
    const sw = row.querySelector('button.wk-switch, button[role="switch"]');
    if (sw && !sw.disabled) {
      sw.click();
    }
  });
}
