// 5-tab reading statistics and reading report page.
import {
  getStats,
  getBookmarks,
  getHistory,
  getAppPrefs,
  saveAppPrefs,
  STATS_RANGE_PERIODS,
  getStatsRange,
  saveStatsRange,
  getStatsView,
  saveStatsView,
  getTouchMap,
  getTouchSnapshot,
  clearTouchMap,
  setTouchEnabled,
} from '../store.js';
import { coverUrl, showJellySheet, showConfirmModal } from '../sheets.js';
import { haptics } from '../haptics.js';
import { hydrateArchiveIcons } from '../archive-icons.js';
import { runStatsEntrance } from '../stats-motion.js';
import { runCountUp, observeCoverArrival } from '../motion.js';
import {
  STATS_TABS,
  statsPad2,
  STATS_DAY_MS,
  statsCivilKey,
  statsKeyParts,
  statsDateLabel,
  statsDurationText,
  statsDurationParts,
  statsRangeLabel,
  statsRangeSubLabel,
  buildStatsModel,
  chartEscape,
  emptyState,
  buildRhythmCurve,
  bindRhythmCursor,
  buildBars,
  buildRowBars,
  buildDualBars,
  buildRadialChart,
  buildCalendar,
  bindCalendar,
  buildGantt,
  buildTreemap,
  buildTouchHeat,
} from './stats-charts.js';

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function createStatsPageModule(ctx) {
  const { pagesState, buildSubpageHeader, formatDuration, openSubroute } = ctx;
  /* ---------------- 统计页 ---------------- */

  function statsTabIconSvg(id) {
    const paths = {
      overview:
        '<rect class="st-ico-sq st-ico-sq1" x="4.6" y="4.6" width="6" height="6" rx="1.2"/><rect class="st-ico-sq st-ico-sq2" x="13.4" y="4.6" width="6" height="6" rx="1.2"/><rect class="st-ico-sq st-ico-sq3" x="4.6" y="13.4" width="6" height="6" rx="1.2"/><rect class="st-ico-sq st-ico-sq4" x="13.4" y="13.4" width="6" height="6" rx="1.2"/>',
      marks: '<path class="st-ico-mark" d="M7 4.8h10a1 1 0 0 1 1 1v14.4l-6-3.6-6 3.6V5.8a1 1 0 0 1 1-1Z"/>',
      rhythm:
        '<line class="st-ico-bar st-ico-bar1" x1="5.6" y1="19" x2="5.6" y2="12.5"/><line class="st-ico-bar st-ico-bar2" x1="12" y1="19" x2="12" y2="5.4"/><line class="st-ico-bar st-ico-bar3" x1="18.4" y1="19" x2="18.4" y2="9.8"/>',
      books:
        '<path class="st-ico-page-l" d="M4.5 5.6h6.1c.8 0 1.4.6 1.4 1.4v11.6c0-.9-.6-1.6-1.6-1.6H4.5z"/><path class="st-ico-page-r" d="M19.5 5.6h-6.1c-.8 0-1.4.6-1.4 1.4v11.6c0-.9.6-1.6 1.6-1.6h5.9z"/>',
      touch:
        '<circle class="st-ico-ripple" cx="9.75" cy="6.6" r="2.6"/><path class="st-ico-hand" d="M8.4 12.3V7.1a1.35 1.35 0 0 1 2.7 0v4.2m0-3.5a1.35 1.35 0 0 1 2.7 0v3.8m0-2.4a1.35 1.35 0 0 1 2.7 0v5.2c0 3.4-2.2 5.9-5.5 5.9-2.7 0-4.1-1.5-5.1-3.6l-1.4-2.9a1.35 1.35 0 0 1 2.2-1.4l1.7 1.7"/>',
    };
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[id] || paths.overview}</svg>`;
  }

  function playStatsTabIcon(btn, tabId) {
    const svg = btn?.querySelector('svg');
    if (!svg || typeof svg.animate !== 'function') return;
    if (document.documentElement.classList.contains('wk-reduce-motion')) return;
    const spring = 'cubic-bezier(0.28, 1.42, 0.36, 1)';
    if (tabId === 'overview') {
      svg.querySelectorAll('.st-ico-sq').forEach((sq, i) => {
        sq.animate(
          [
            { transform: 'scale(0.55) rotate(-14deg)', opacity: 0.45 },
            { transform: 'scale(1.16) rotate(4deg)', opacity: 1, offset: 0.58 },
            { transform: 'scale(1) rotate(0deg)', opacity: 1 },
          ],
          { duration: 380, delay: i * 38, easing: spring }
        );
      });
    } else if (tabId === 'marks') {
      svg
        .querySelector('.st-ico-mark')
        ?.animate(
          [
            { transform: 'translateY(0) scale(1, 1)' },
            { transform: 'translateY(2.6px) scale(0.92, 0.84)', offset: 0.32 },
            { transform: 'translateY(-1.8px) scale(1.06, 1.1)', offset: 0.68 },
            { transform: 'translateY(0) scale(1, 1)' },
          ],
          { duration: 420, easing: spring }
        );
    } else if (tabId === 'rhythm') {
      svg.querySelectorAll('.st-ico-bar').forEach((bar, i) => {
        bar.animate(
          [
            { transform: 'scaleY(0.38)' },
            { transform: 'scaleY(1.26)', offset: 0.48 },
            { transform: 'scaleY(0.86)', offset: 0.76 },
            { transform: 'scaleY(1)' },
          ],
          { duration: 440, delay: i * 55, easing: spring }
        );
      });
    } else if (tabId === 'books') {
      svg
        .querySelector('.st-ico-page-l')
        ?.animate(
          [
            { transform: 'rotate(0deg) scaleX(0.75)' },
            { transform: 'rotate(-9deg) scaleX(1.08)', offset: 0.52 },
            { transform: 'rotate(0deg) scaleX(1)' },
          ],
          { duration: 420, easing: spring }
        );
      svg
        .querySelector('.st-ico-page-r')
        ?.animate(
          [
            { transform: 'rotate(0deg) scaleX(0.75)' },
            { transform: 'rotate(9deg) scaleX(1.08)', offset: 0.52 },
            { transform: 'rotate(0deg) scaleX(1)' },
          ],
          { duration: 420, delay: 40, easing: spring }
        );
    } else if (tabId === 'touch') {
      svg
        .querySelector('.st-ico-hand')
        ?.animate(
          [
            { transform: 'translateY(0) scale(1)' },
            { transform: 'translateY(2.4px) scale(0.88)', offset: 0.35 },
            { transform: 'translateY(-1.2px) scale(1.08)', offset: 0.72 },
            { transform: 'translateY(0) scale(1)' },
          ],
          { duration: 400, easing: spring }
        );
      svg.querySelector('.st-ico-ripple')?.animate(
        [
          { transform: 'scale(0.35)', opacity: 0.85 },
          { transform: 'scale(1.85)', opacity: 0 },
        ],
        { duration: 460, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
    }
  }

  const statsCv = (key, text, className = 'font-display-num') =>
    `<strong class="${className}" data-cv-key="${key}">${chartEscape(text)}</strong>`;

  function openStatsRangeSheet(onApply) {
    const cfg = getStatsRange();
    const mask = document.createElement('div');
    mask.className = 'wk-modal-backdrop';
    mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay stats-range-modal" role="dialog" aria-modal="true" aria-label="统计日期区间">
      <div class="archive-section__top"><span class="archive-code">READING / DATE RANGE</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">统计日期</h3>
      <p class="wk-modal__msg">统计页所有数字都只读取所选区间内的真实阅读记录。</p>
      <div class="stats-choice-list">
        ${STATS_RANGE_PERIODS.map(
          (
            days
          ) => `<button type="button" class="stats-choice${!cfg.from && cfg.period === days ? ' is-on' : ''}" data-stats-range="${days}">
            <span>近 ${days} 天</span><span class="stats-choice__mark">${!cfg.from && cfg.period === days ? '●' : ''}</span>
          </button>`
        ).join('')}
        <button type="button" class="stats-choice${cfg.from ? ' is-on' : ''}" data-stats-range="custom">
          <span>自定义区间</span><span class="stats-choice__mark">${cfg.from ? '●' : ''}</span>
        </button>
      </div>
      <div class="st5-grid2" data-stats-custom style="margin-top:12px;display:${cfg.from ? 'grid' : 'none'};">
        <label class="st5-note" style="display:flex;flex-direction:column;gap:6px;">开始日期
          <input type="date" id="statsFromDate" value="${cfg.from || ''}" style="height:38px;padding:0 10px;border-radius:6px;border:0.7px solid var(--wk-outline-variant);background:var(--wk-container-low);color:var(--wk-on-surface);">
        </label>
        <label class="st5-note" style="display:flex;flex-direction:column;gap:6px;">结束日期
          <input type="date" id="statsUntilDate" value="${cfg.until || ''}" style="height:38px;padding:0 10px;border-radius:6px;border:0.7px solid var(--wk-outline-variant);background:var(--wk-container-low);color:var(--wk-on-surface);">
        </label>
      </div>
      <div class="wk-modal__foot">
        <button type="button" class="wk-glass-text-btn" data-act="close">取消</button>
        <button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="apply" style="display:${cfg.from ? 'inline-flex' : 'none'};">应用区间</button>
      </div>
    </div>`;
    document.body.appendChild(mask);
    const customBox = mask.querySelector('[data-stats-custom]');
    const applyBtn = mask.querySelector('[data-act="apply"]');
    const close = () => mask.remove();
    mask.querySelector('[data-act="close"]')?.addEventListener('click', close);
    mask.addEventListener('click', (event) => {
      if (event.target === mask) close();
    });
    mask.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
    mask.querySelectorAll('[data-stats-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.statsRange === 'custom') {
          customBox.style.display = 'grid';
          applyBtn.style.display = 'inline-flex';
          mask.querySelectorAll('[data-stats-range]').forEach((item) => item.classList.toggle('is-on', item === btn));
          mask.querySelectorAll('.stats-choice__mark').forEach((mark) => (mark.textContent = ''));
          btn.querySelector('.stats-choice__mark').textContent = '●';
          const fromInput = mask.querySelector('#statsFromDate');
          const untilInput = mask.querySelector('#statsUntilDate');
          if (!fromInput.value) {
            const end = new Date();
            const start = new Date(end.getTime() - 29 * STATS_DAY_MS);
            fromInput.value = start.toISOString().slice(0, 10);
            untilInput.value = end.toISOString().slice(0, 10);
          }
          haptics.play('selection');
          return;
        }
        const days = Number(btn.dataset.statsRange);
        if (STATS_RANGE_PERIODS.includes(days)) {
          saveStatsRange({ period: days, from: null, until: null });
          haptics.play('selection');
        }
        close();
        onApply?.();
      });
    });
    applyBtn?.addEventListener('click', () => {
      const from = mask.querySelector('#statsFromDate')?.value;
      const until = mask.querySelector('#statsUntilDate')?.value;
      if (!from || !until) return;
      if (from > until) {
        mask.querySelector('[data-stats-custom]')?.prepend(
          Object.assign(document.createElement('p'), {
            className: 'st5-note',
            textContent: '开始日期不能晚于结束日期。',
            style: 'color:var(--wk-error,#b3261e);grid-column:1/-1;',
          })
        );
        return;
      }
      saveStatsRange({ from, until });
      haptics.play('selection');
      close();
      onApply?.();
    });
  }

  function openStatsViewSheet(onApply) {
    const mask = document.createElement('div');
    mask.className = 'wk-modal-backdrop';
    const view = getStatsView();
    const rows = [
      ['rhythm', '阅读节律', '日时长曲线、月份、周节律与 24h 玫瑰图'],
      ['calendar', '阅读日历', '完整日历、连续天数与活跃占比'],
      ['breadth', '阅读广度与相伴书单', '每日阅读本数、相伴书单与单书时间贡献'],
      ['progress', '阅读进度', '书页足迹、初见与合卷、甘特足迹'],
      ['collection', '藏书构成', '在线/本地/作者与题材阅读时长 Treemap'],
      ['excerpts', '摘录与书签', '本期记号数量、夜读记号与最近引用'],
      ['insight', '最投入的一天', 'M2 总览的高亮卡、活跃占比圆环'],
      ['library', '当前文库', 'M2 总览的当前日期与有阅读记录的书数'],
    ];
    mask.innerHTML = `
    <div class="wk-modal wk-panel archive-registration wenku-glass wenku-glass--overlay stats-view-modal" role="dialog" aria-modal="true" aria-label="自定义统计视图">
      <div class="archive-section__top"><span class="archive-code">DASHBOARD / MODULES</span><i class="archive-section__rule"></i><b class="archive-section__dot"></b></div>
      <h3 class="wk-modal__title">我的统计视图</h3>
      <p class="wk-modal__msg">模块开关会持久化；数据仍然来自本机真实阅读记录。</p>
      <div class="stats-view-list">
        ${rows
          .map(
            ([key, title, desc]) => `<div class="stats-view-row">
          <div class="stats-view-row__copy"><strong>${title}</strong><span>${desc}</span></div>
          <button type="button" class="wk-switch" role="switch" data-stats-module="${key}" aria-checked="${view[key] ? 'true' : 'false'}"><span class="wk-switch__thumb"></span></button>
        </div>`
          )
          .join('')}
      </div>
      <div class="wk-modal__foot"><button type="button" class="wk-glass-text-btn wk-glass-text-btn--primary" data-act="close">完成</button></div>
    </div>`;
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.querySelector('[data-act="close"]')?.addEventListener('click', close);
    mask.addEventListener('click', (event) => {
      if (event.target === mask) close();
    });
    mask.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
    mask.querySelectorAll('[data-stats-module]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.statsModule;
        if (!key) return;
        const next = btn.getAttribute('aria-checked') !== 'true';
        btn.setAttribute('aria-checked', next ? 'true' : 'false');
        pagesState.statsModules = saveStatsView({ [key]: next });
        haptics.play('selection');
        onApply?.();
      });
    });
  }

  async function openMomentsView(mode = 'auto') {
    haptics.play('selection');
    try {
      const { openReadingMoments } = await import('../reading-moment.js');
      return await openReadingMoments({ books: pagesState.books, mode });
    } catch (err) {
      console.error('[stats] reading moments', err);
      return null;
    }
  }

  /** N20：今日（UTC 日键，与 store 写入一致）已累计的阅读秒数。 */
  function todayReadingSeconds() {
    try {
      const stats = getStats();
      const key = statsCivilKey(Date.now());
      const bucket = stats.daily && typeof stats.daily === 'object' ? stats.daily[key] : null;
      const sec = Number(bucket?.seconds ?? stats.dailySeconds?.[key]) || 0;
      return Math.max(0, Math.round(sec));
    } catch {
      return 0;
    }
  }

  function momentPreviewText() {
    try {
      const state = getReadingMomentsStateSafe();
      const count = Object.keys(state.moments || {}).length;
      if (count) return `已珍藏 ${count} 个时刻 · 账本与里程碑`;
      // N20：今日已经读满 5 分钟却仍提示「阅读满 5 分钟后…」会自相矛盾。
      // 过了门槛就改说真实原因（纪念在读到书尾/离开阅读时揭幕），没过门槛才提示门槛。
      if (todayReadingSeconds() >= 300) return '已达记录门槛 · 读到书尾或离开阅读时会记下第一个时刻';
      return '阅读满 5 分钟后，这里会记下第一个时刻';
    } catch {
      return '阅读满 5 分钟后，这里会记下第一个时刻';
    }
  }

  function getReadingMomentsStateSafe() {
    try {
      const raw = JSON.parse(localStorage.getItem('reading_moments_v1') || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  function momentEntryHtml({ code = 'READING / MOMENTS', title = '阅读纪念', desc = '' } = {}) {
    return `<button type="button" class="st5-entry wk-stats-empty" data-moment-entry>
    <span class="st5-entry__copy"><strong>${chartEscape(title)}</strong><span>${chartEscape(desc || momentPreviewText())}</span></span>
    <span class="archive-code">${chartEscape(code)}</span>
    <span class="st5-entry__chev" data-arch-icon="chev-r"><svg></svg></span>
  </button>`;
  }

  /* ---------- 总览 Tab（保留 M2 布局与字段） ---------- */

  function renderStatsOverviewTab(model) {
    const overview = model;
    const duration = statsDurationParts(overview.periodSeconds);
    const ratio = overview.activeRatio;
    const ratioLabel = ratio == null ? '—' : `${Math.round(ratio * 100)}%`;
    const ringRadius = 22.4;
    const ringCircumference = 2 * Math.PI * ringRadius;
    const ringDash = ((ratio == null ? 0 : ratio) * ringCircumference).toFixed(2);
    const peakTitle =
      overview.peak.seconds > 0 && overview.peak.key
        ? `${statsDateLabel(overview.peak.key)}，是这段时间最投入的一天`
        : '让下一次翻页成为起点';
    const insightFoot =
      ratio == null
        ? '尚未开始记录'
        : `活跃占比 ${Math.round(ratio * 100)}%  ·  ${
            overview.activeDays === 0 ? '暂无活跃日' : `活跃日平均 ${statsDurationText(overview.activeAverageSeconds)}`
          }${overview.peak.seconds > 0 ? `  ·  峰值 ${statsDurationText(overview.peak.seconds)}` : ''}`;
    const showInsight = pagesState.statsModules?.insight !== false;
    const showLibrary = pagesState.statsModules?.library !== false;
    const delta = overview.periodSeconds - overview.prevSeconds;
    const prevLabel = `上一个 ${model.range.days} 天：${statsDurationText(overview.prevSeconds)}`;
    const deltaLabel =
      overview.prevSeconds === 0 && overview.periodSeconds === 0
        ? '暂无对比'
        : `${delta >= 0 ? '本期增加' : '本期减少'} ${statsDurationText(Math.abs(delta))}`;

    return `
    <section class="stats-overview" data-stats-overview>
      <div class="stats-section-head">
        <div class="archive-section__top">
          <span class="archive-code">READING / AT A GLANCE</span>
          <i class="archive-section__rule"></i>
          <b class="archive-section__dot"></b>
        </div>
        <h2 class="archive-section__title stats-overview__title">阅读总览</h2>
      </div>

      <div class="st5-card stats-hero-card" data-st5="row">
        <div class="stats-hero">
          <p class="stats-label">所选区间 · 阅读时长</p>
          <div class="stats-duration" data-stats-duration>
            ${statsCv('overview-duration', duration.value)}<span>${duration.unit}</span>
          </div>
        </div>

        <div class="st5-note" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:4px;" data-stats-prev>
          <span class="st5-delta ${delta > 0 ? 'is-up' : delta < 0 ? 'is-down' : ''}">${chartEscape(deltaLabel)}</span>
          <span>${chartEscape(prevLabel)}</span>
        </div>

        <div class="stats-metric-grid stats-metric-grid--trio">
          <div class="stats-metric" data-st5="row" data-stats-active-days>
            <span class="stats-label">活跃天数</span>
            <div class="stats-metric__value">${statsCv('overview-active-days', String(overview.activeDays))}<em>天</em></div>
          </div>
          <div class="stats-metric" data-st5="row" data-stats-period-books>
            <span class="stats-label">读过的书</span>
            <div class="stats-metric__value">${statsCv('overview-period-books', String(overview.periodBooks))}<em>本</em></div>
          </div>
          <div class="stats-metric" data-st5="row" data-stats-average>
            <span class="stats-label">日均阅读</span>
            <div class="stats-metric__value">${statsCv('overview-average', String(Math.floor(overview.averageSeconds / 60)))}<em>分钟</em></div>
          </div>
        </div>
      </div>

      ${
        showInsight
          ? `<aside class="stats-insight" data-st5="row" data-stats-insight>
        <div class="stats-insight__top">
          <p class="stats-insight__title">${esc(peakTitle)}</p>
          <div class="stats-ring" role="img" aria-label="活跃占比 ${ratioLabel}">
            <svg viewBox="0 0 56 56" aria-hidden="true">
              <circle class="stats-ring__track" cx="28" cy="28" r="${ringRadius}"></circle>
              <circle class="stats-ring__value" cx="28" cy="28" r="${ringRadius}" style="stroke-dasharray:${ringDash} ${ringCircumference.toFixed(2)}"></circle>
            </svg>
            <span>${ratioLabel}</span>
          </div>
        </div>
        <p class="stats-insight__foot">${esc(insightFoot)}</p>
      </aside>`
          : ''
      }

      ${
        showLibrary
          ? `<div class="st5-card stats-library" data-st5="row" data-stats-library>
        <p class="stats-label">当前文库 · ${overview.libraryDate}</p>
        <div class="st5-kpis" style="margin-top:16px;">
          <div class="stats-metric stats-metric--reading">
            <span class="stats-label">有阅读记录</span>
            <div class="stats-metric__value">${statsCv('overview-reading-books', String(overview.readingBooks))}<em>本</em></div>
          </div>
          <div class="st5-kpi">
            <span class="stats-label">藏书数</span>
            <div class="stats-metric__value">${statsCv('overview-volumes', String(overview.volumeCount))}<em>本</em></div>
          </div>
          <div class="st5-kpi">
            <span class="stats-label">保存的记号</span>
            <div class="stats-metric__value">${statsCv('overview-marks', String(overview.savedMarks))}<em>条</em></div>
          </div>
        </div>
      </div>`
          : ''
      }

      ${momentEntryHtml({ code: 'READING / MOMENTS', title: '阅读纪念', desc: momentPreviewText() })}
      <button type="button" class="stats-card st5-card stats-report-card" data-st5="row" data-report-entry>
        <span class="archive-code" style="display:block;">REPORT / 8 LAYOUTS</span>
        <span class="archive-section__title" style="display:block;margin:6px 0 4px;font-size:17px;font-weight:700;">把这段时间，装订成一份阅读报告</span>
        <span class="meta" style="display:block;font-size:12px;color:var(--wk-on-surface-variant);">真实读取阅读统计、相伴书单与阅读历史 · 8 套版式即时预览 · 2× 高清 PNG 导出</span>
      </button>
    </section>`;
  }
  /* ---------- 记号 Tab ---------- */

  function renderStatsMarksTab(model) {
    const marks = model.marks;
    const top = marks.topBooks;
    return `
    <section class="stats-card st5-card" data-stats-marks>
      <div class="st5-head"><span class="archive-code">READING / ECHOES</span><span class="st5-head__code">${model.range.custom ? 'CUSTOM RANGE' : `LAST ${model.range.period} DAYS`}</span></div>
      <h3 class="archive-section__title" style="margin:0;">书页回声</h3>
      <div class="st5-mark-total">
        ${statsCv('marks-total', String(marks.total), 'font-display-num')}
        <span>条书签与摘录 · 分布在这段时间</span>
      </div>
      <div class="st5-kpis">
        <div class="st5-kpi"><span class="st5-kpi__label">本期新建</span><div class="st5-kpi__value">${statsCv('marks-in-range', String(marks.inRange))}<em>条</em></div></div>
        <div class="st5-kpi"><span class="st5-kpi__label">夜读期间</span><div class="st5-kpi__value">${statsCv('marks-night', String(marks.night))}<em>条</em></div></div>
      </div>
      <button type="button" class="tool-pill" data-open-bookmarks style="margin-top:12px;align-self:flex-start;">打开书签与摘录库</button>
    </section>

    <section class="stats-card st5-card" style="margin-top:14px;">
      <span class="archive-code">01 / MARKS BY BOOK</span>
      <h3 class="archive-section__title" style="margin:0;">按书分布</h3>
      ${
        top.length
          ? `<div class="st5-rows">${top
              .map((row) => {
                const max = Math.max(1, ...top.map((item) => item.count));
                return `<div class="st5-row wk-stats-empty">
                  <span class="st5-row__label">${esc(row.title)}</span>
                  <span class="st5-row__track"><i data-st5="hbar" style="width:${Math.max(4, (row.count / max) * 100)}%"></i></span>
                  <span class="st5-row__value">${row.count} 条</span>
                </div>`;
              })
              .join('')}</div>`
          : emptyState('这段时间还没有新记号', '在阅读器里点「书签」或长按划词，记号会按书归到这里。')
      }
    </section>

    <section class="stats-card st5-card" style="margin-top:14px;">
      <span class="archive-code">02 / RECENT EXCERPTS</span>
      <h3 class="archive-section__title" style="margin:0;">最近留下的句子</h3>
      ${
        marks.recent.length
          ? `<div style="display:flex;flex-direction:column;gap:10px;">${marks.recent
              .map(
                (mark) => `<div class="st5-quote">
                <p>${esc(mark.quote || '（页签位置标记）')}</p>
                <span>${esc(mark.bookTitle || '')}${mark.chapterLabel ? ` · ${esc(mark.chapterLabel)}` : ''} · ${new Date(Number(mark.createdAt) || Date.now()).toLocaleDateString()}</span>
              </div>`
              )
              .join('')}</div>`
          : emptyState('还没有摘录', '长按正文划词即可保存句子与批注。')
      }
    </section>

    ${momentEntryHtml({ code: 'READING / MOMENTS', title: '阅读纪念', desc: momentPreviewText() })}
  `;
  }

  /* ---------- 节律 Tab ---------- */

  function renderStatsRhythmTab(model) {
    const view = pagesState.statsModules || {};
    const curve = buildRhythmCurve(model);
    const monthly = buildBars({
      values: model.months.map((month) => month.seconds),
      labels: model.months.map((month) => month.label),
      label: '月份之间阅读时长',
    });
    const weekday = buildBars({
      values: model.weekdayTotals,
      labels: ['一', '二', '三', '四', '五', '六', '日'],
      label: '一周的阅读节律',
    });
    const radial = buildRadialChart(model);
    const calendar = buildCalendar(model);
    const sessionRows = model.sessionBuckets
      .filter((bucket) => bucket.count > 0)
      .map((bucket) => ({ label: bucket.label, seconds: bucket.count, count: bucket.count }));
    const nightMonths = model.months.map((month) => {
      let night = 0;
      model.days.forEach((day) => {
        const { y, m } = statsKeyParts(day.key);
        if (`${y}-${statsPad2(m)}` !== month.key) return;
        if (!model.hasHourlyDetail) return;
        const detail = model.stats.hourlyByDay?.[day.key] || {};
        [22, 23, 0, 1, 2, 3, 4, 5].forEach((hour) => {
          Object.values(detail[hour] || {}).forEach((seconds) => {
            night += Math.max(0, Math.round(Number(seconds) || 0));
          });
        });
      });
      return Math.min(month.seconds, night);
    });

    return `
    <div class="st5-grid2">
      ${
        view.rhythm !== false
          ? `<section class="stats-card st5-card st5-chart--wide" data-stats-rhythm>
        <div class="st5-head"><span class="archive-code">READING / RHYTHM</span><span class="st5-head__code">${model.range.custom ? 'CUSTOM RANGE' : `LAST ${model.range.period} DAYS`}</span></div>
        <h3 class="archive-section__title" style="margin:0;">阅读节律</h3>
        <p class="st5-note">日时长曲线 · 7 日均值虚线 · 点选或拖拽查看任意一天</p>
        ${
          curve
            ? `<div class="st5-chart" data-rhythm-host>${curve.html}</div>
               <div class="st5-legend"><span><i></i>每日时长</span><span><i class="is-avg"></i>7 日均值</span></div>
               <div class="st5-chart-foot"><span>峰值 ${statsDurationText(model.peak.seconds)}</span><span>日均 ${statsDurationText(model.averageSeconds)}</span></div>`
            : emptyState('所选区间还没有阅读时长', '读上几分钟，这条曲线就会按真实记录生长。')
        }
      </section>`
          : ''
      }

      ${
        view.rhythm !== false
          ? `<section class="stats-card st5-card">
        <span class="archive-code">01 / MONTHS</span>
        <h3 class="archive-section__title" style="margin:0;">月份之间</h3>
        ${
          model.months.some((month) => month.seconds > 0)
            ? `${monthly}
               <div class="st5-mini-list">${model.months
                 .map((month, index) => {
                   const prev = model.months[index - 1];
                   const delta =
                     prev && prev.seconds ? Math.round(((month.seconds - prev.seconds) / prev.seconds) * 100) : null;
                   return `<div class="st5-mini-row"><span>${month.label}</span><span>${statsDurationText(month.seconds)}${delta == null ? '' : ` · ${delta >= 0 ? '+' : ''}${delta}%`}</span></div>`;
                 })
                 .join('')}</div>`
            : emptyState('还没有月度数据', '不同月份的阅读时长会在这里按月比较。')
        }
      </section>
      <section class="stats-card st5-card">
        <span class="archive-code">02 / WEEKDAY</span>
        <h3 class="archive-section__title" style="margin:0;">一周的阅读节律</h3>
        ${
          model.weekdayTotals.some((value) => value > 0)
            ? weekday
            : emptyState('还没有周节律', '工作日与周末的阅读习惯会在这里显现。')
        }
      </section>`
          : ''
      }

      <section class="stats-card st5-card st5-chart--wide">
        <span class="archive-code">03 / 24H CLOCK</span>
        <h3 class="archive-section__title" style="margin:0;">一天里的阅读时刻</h3>
        ${
          radial
            ? `${radial.html}<div class="st5-legend"><span><i></i>日常时段</span><span><i class="is-night"></i>22:00–06:00 夜读</span></div>
               <p class="st5-note">夜读 ${statsDurationText(model.nightSeconds)} · 占区间 ${Math.round(model.nightRatio * 100)}%</p>`
            : emptyState('还没有 24 小时记录', '开始阅读后，24 小时玫瑰图会按真实时段展开。')
        }
      </section>

      <section class="stats-card st5-card">
        <span class="archive-code">04 / LAST PAGE</span>
        <h3 class="archive-section__title" style="margin:0;">最晚的那一页</h3>
        ${
          model.lastPage
            ? `<div class="st5-mini-list">
                 <div class="st5-mini-row"><span>最晚阅读时刻（06:00 切日）</span><span>${new Date(model.lastPage.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span></div>
                 <div class="st5-mini-row"><span>归属阅读日</span><span>${statsDateLabel(model.lastPage.cutKey)}</span></div>
                 <div class="st5-mini-row"><span>那一刻</span><span>${model.lastPage.title ? esc(model.lastPage.title) : '仍在翻页'}</span></div>
               </div>`
            : emptyState('还没有翻页记录', '真实阅读时刻会记录在这里。')
        }
      </section>

      <section class="stats-card st5-card">
        <span class="archive-code">05 / SESSIONS</span>
        <h3 class="archive-section__title" style="margin:0;">一次阅读的长度</h3>
        ${
          model.sessions.length
            ? `<div class="st5-mini-row" style="margin-bottom:10px;"><span>最长一次连续阅读</span><span>${statsDurationText(model.longestSession?.seconds || 0)}</span></div>
               ${buildRowBars(sessionRows, {
                 chart: 'session-bars',
                 barKind: 'hbar',
                 empty: '这段时间还没有连续阅读会话',
                 formatter: (row) => `${row.count} 次`,
               })}
               <p class="st5-note">共 ${model.sessions.length} 次连续阅读 · 横条长度 = 该时长区间的会话次数</p>`
            : emptyState('还没有会话记录', '间隔不超过 3 分钟的连续阅读会合并为一次会话。')
        }
      </section>

      <section class="stats-card st5-card st5-chart--wide">
        <span class="archive-code">06 / NIGHT PAGES</span>
        <h3 class="archive-section__title" style="margin:0;">夜色里的书页</h3>
        ${
          model.nightSeconds > 0
            ? `<div class="st5-kpis">
                 <div class="st5-kpi"><span class="st5-kpi__label">夜读时长</span><div class="st5-kpi__value">${statsCv('rhythm-night', statsDurationText(model.nightSeconds))}</div></div>
                 <div class="st5-kpi"><span class="st5-kpi__label">夜读占比</span><div class="st5-kpi__value">${statsCv('rhythm-night-ratio', `${Math.round(model.nightRatio * 100)}%`)}</div></div>
                 <div class="st5-kpi"><span class="st5-kpi__label">夜读记号</span><div class="st5-kpi__value">${statsCv('rhythm-night-marks', String(model.marks.night))}</div></div>
               </div>
               ${model.months.length ? buildBars({ values: model.months.map((month) => month.seconds), nightValues: nightMonths, labels: model.months.map((month) => month.label), label: '月总量与夜读叠加' }) : ''}
               <div class="st5-legend"><span><i class="is-night"></i>夜读</span><span><i></i>其他时段</span></div>
               ${
                 model.nightTop.length
                   ? `<div class="st5-mini-list">${model.nightTop.map((row) => `<div class="st5-mini-row"><span>${esc(row.title)}</span><span>${statsDurationText(row.seconds)}</span></div>`).join('')}</div>`
                   : ''
               }`
            : emptyState('这段时间没有夜读', '22:00 之后的阅读会在这里单独统计。')
        }
      </section>

      ${
        view.calendar !== false
          ? `<section class="stats-card st5-card st5-chart--wide" data-stats-calendar>
        <span class="archive-code">07 / CALENDAR</span>
        <h3 class="archive-section__title" style="margin:0;">阅读日历</h3>
        <div class="st5-kpis" style="margin-bottom:6px;">
          <div class="st5-kpi"><span class="st5-kpi__label">截至期末连续</span><div class="st5-kpi__value">${statsCv('rhythm-current-streak', String(streakForModel(model).current))}<em>天</em></div></div>
          <div class="st5-kpi"><span class="st5-kpi__label">区间最长连续</span><div class="st5-kpi__value">${statsCv('rhythm-longest-streak', String(streakForModel(model).longest))}<em>天</em></div></div>
          <div class="st5-kpi"><span class="st5-kpi__label">活跃占比</span><div class="st5-kpi__value">${statsCv('rhythm-active-ratio', `${Math.round((model.activeRatio || 0) * 100)}%`)}</div></div>
        </div>
        ${calendar.html}
      </section>`
          : ''
      }
    </div>`;
  }

  function streakForModel(model) {
    let longest = 0;
    let run = 0;
    model.days.forEach((day) => {
      if (day.seconds <= 0) {
        run = 0;
        return;
      }
      run += 1;
      if (run > longest) longest = run;
    });
    let cursor = model.days.length - 1;
    let current = 0;
    while (cursor >= 0 && model.days[cursor].seconds > 0) {
      current += 1;
      cursor -= 1;
    }
    return { longest, current };
  }

  /* ---------- 书目 Tab ---------- */

  function renderStatsBooksTab(model) {
    const view = pagesState.statsModules || {};
    const breadthValues = model.days.map((day) => day.bookCount);
    const breadthBars = buildBars({
      values: breadthValues,
      labels: model.days.map((day) => String(statsKeyParts(day.key).d)),
      label: '每日阅读本数',
    });
    const distribution = [0, 1, 2, 3, 4, 5]
      .map((count) => ({ count, days: model.days.filter((day) => Math.min(5, day.bookCount) === count).length }))
      .filter((row) => row.days > 0);
    const maxBookSec = Math.max(1, ...model.bookRows.map((row) => row.seconds));
    const topBooks = model.bookRows.slice(0, 5);
    const footprintBars = buildBars({
      values: model.progressBuckets.map((bucket) => bucket.count),
      labels: model.progressBuckets.map((bucket) => bucket.label),
      label: '书页足迹分布',
    });
    const monthlyFirst = new Map();
    const monthlyDone = new Map();
    [...model.firstSeen].forEach((row) => {
      const key = statsCivilKey(row.firstOpenedAt).slice(0, 7);
      monthlyFirst.set(key, (monthlyFirst.get(key) || 0) + 1);
    });
    [...model.completions].forEach((row) => {
      const key = statsCivilKey(row.completedAt).slice(0, 7);
      monthlyDone.set(key, (monthlyDone.get(key) || 0) + 1);
    });
    const monthKeys = [...new Set([...monthlyFirst.keys(), ...monthlyDone.keys()])].sort();
    const firstDoneBars = monthKeys.length
      ? buildDualBars({
          first: monthKeys.map((key) => monthlyFirst.get(key) || 0),
          done: monthKeys.map((key) => monthlyDone.get(key) || 0),
          labels: monthKeys.map((key) => `${Number(key.slice(5))}月`),
          label: '本期的初见与完成',
        })
      : '';
    const collection = model.collection;
    const progressRows = model.progressBuckets.map((bucket) => ({ label: bucket.label, seconds: bucket.count }));

    return `
    <div class="st5-grid2">
      ${
        view.breadth !== false
          ? `<section class="stats-card st5-card st5-chart--wide">
        <span class="archive-code">01 / BREADTH</span>
        <h3 class="archive-section__title" style="margin:0;">阅读的广度</h3>
        <p class="st5-note">每日同时阅读的书本数，按真实分书时长统计。</p>
        ${model.days.some((day) => day.bookCount > 0) ? breadthBars : emptyState('还没有分书数据', '开始阅读后，这里会显示每天读过几本书。')}
        ${
          distribution.length
            ? `<div class="st5-mini-list">${distribution
                .map(
                  (row) =>
                    `<div class="st5-mini-row"><span>一天读 ${row.count === 5 ? '5+' : row.count} 本</span><span>${row.days} 天</span></div>`
                )
                .join('')}</div>`
            : ''
        }
      </section>

      <section class="stats-card st5-card">
        <span class="archive-code">02 / TIME BY BOOK</span>
        <h3 class="archive-section__title" style="margin:0;">时间留给了这些书</h3>
        ${
          topBooks.length
            ? `<div class="st5-booklist">${topBooks
                .map(
                  (book) => `<div class="st5-book wk-stats-empty">
                <img class="st5-book__cover" src="${book.cover || coverUrl(book, 240)}" alt="" onerror="this.style.visibility='hidden'">
                <span class="st5-book__body">
                  <span class="st5-book__title">${esc(book.title)}</span>
                  <span class="st5-book__meta">${esc(book.author)} · ${Math.round(book.percent * 100)}%</span>
                  <span class="st5-book__bar"><i data-st5="hbar" style="width:${Math.max(3, (book.seconds / maxBookSec) * 100).toFixed(1)}%"></i></span>
                </span>
                <span class="st5-book__value">${statsDurationText(book.seconds)}</span>
              </div>`
                )
                .join('')}</div>
             <div class="st5-mini-list" style="margin-top:10px;">${model.bookRows
               .slice(0, 8)
               .map(
                 (book) =>
                   `<div class="st5-mini-row"><span>${esc(book.title)}</span><span>${Math.round((book.seconds / Math.max(1, model.periodSeconds)) * 100)}%</span></div>`
               )
               .join('')}</div>`
            : emptyState('还没有单书时长', '读过的书会按真实时长排序。')
        }
      </section>`
          : ''
      }

      <section class="stats-card st5-card">
        <span class="archive-code">03 / DAILY BOOKS</span>
        <h3 class="archive-section__title" style="margin:0;">一天读几本</h3>
        ${
          distribution.length
            ? `<div class="st5-mini-list">${distribution
                .map(
                  (row) =>
                    `<div class="st5-mini-row"><span>一天 ${row.count === 5 ? '5+' : row.count} 本</span><span>${row.days} 天</span></div>`
                )
                .join('')}</div>`
            : emptyState('还没有阅读分布', '按天统计的阅读本数会出现在这里。')
        }
      </section>

      ${
        view.progress !== false
          ? `<section class="stats-card st5-card st5-chart--wide" data-stats-gantt>
        <span class="archive-code">04 / FIRST TO LAST</span>
        <h3 class="archive-section__title" style="margin:0;">从初见到合卷</h3>
        <p class="st5-note">圆点 = 第一次翻开 · 菱形 = 读完合卷 · 横条 = 真实阅读跨度</p>
        ${buildGantt(model)}
      </section>

      <section class="stats-card st5-card st5-chart--wide">
        <span class="archive-code">05 / PAGE FOOTPRINT</span>
        <h3 class="archive-section__title" style="margin:0;">书页足迹</h3>
        ${
          progressRows.some((row) => row.seconds > 0)
            ? `${footprintBars}
               ${firstDoneBars ? `<p class="archive-code" style="margin-top:12px;">本期的初见与完成</p>${firstDoneBars}` : ''}
               <div class="st5-mini-list" style="margin-top:10px;">
                 <div class="st5-mini-row"><span>本期初见</span><span>${model.firstSeen.length} 本</span></div>
                 <div class="st5-mini-row"><span>本期合卷</span><span>${model.completions.length} 本</span></div>
                 ${model.firstSeen
                   .slice(0, 4)
                   .map(
                     (row) =>
                       `<div class="st5-mini-row"><span>初见 · ${esc(row.title)}</span><span>${statsDateLabel(statsCivilKey(row.firstOpenedAt))}</span></div>`
                   )
                   .join('')}
                 ${model.completions
                   .slice(0, 4)
                   .map(
                     (row) =>
                       `<div class="st5-mini-row"><span>合卷 · ${esc(row.title)}</span><span>${statsDateLabel(statsCivilKey(row.completedAt))}</span></div>`
                   )
                   .join('')}
               </div>`
            : emptyState('还没有书页足迹', '读书进度会按 4 段分布汇总。')
        }
      </section>`
          : ''
      }

      ${
        view.collection !== false
          ? `<section class="stats-card st5-card st5-chart--wide" data-stats-collection>
        <span class="archive-code">06 / COLLECTION</span>
        <h3 class="archive-section__title" style="margin:0;">我的藏书</h3>
        <div class="st5-grid3">
          <div class="st5-kpi"><span class="st5-kpi__label">在线</span><div class="st5-kpi__value">${statsCv('books-online', String(collection.online))}<em>本</em></div></div>
          <div class="st5-kpi"><span class="st5-kpi__label">本地</span><div class="st5-kpi__value">${statsCv('books-local', String(collection.local))}<em>本</em></div></div>
          <div class="st5-kpi"><span class="st5-kpi__label">已知作者</span><div class="st5-kpi__value">${statsCv('books-authors', String(collection.authors))}<em>位</em></div></div>
        </div>
        <div class="st5-row__track" style="height:9px;margin:10px 0 4px;"><i data-st5="hbar" style="width:${collection.total ? Math.round((collection.local / collection.total) * 100) : 0}%"></i></div>
        <p class="st5-note">本地 ${collection.local} 本 · 在线 ${collection.online} 本 · 共 ${collection.total} 本</p>
        ${
          collection.topAuthors.length
            ? `<p class="archive-code" style="margin-top:8px;">藏书最多的作者</p>
               <div class="st5-mini-list">${collection.topAuthors.map((row) => `<div class="st5-mini-row"><span>${esc(row.author)}</span><span>${row.count} 本</span></div>`).join('')}</div>`
            : ''
        }
        <p class="archive-code" style="margin-top:14px;">这段时间的阅读口味</p>
        <p class="st5-note">按书的题材标签汇总区间真实阅读时长。</p>
        ${buildTreemap(collection.genres)}
      </section>`
          : ''
      }

      <section class="stats-card st5-card st5-chart--wide">
        <span class="archive-code">07 / COMPANION SHELF</span>
        <h3 class="archive-section__title" style="margin:0;">相伴书单</h3>
        ${
          model.books.length
            ? `<div class="companion-list">${[...model.books]
                .sort((a, b) => (b.progress?.percent || 0) - (a.progress?.percent || 0))
                .map((book) => {
                  const percent = Math.min(100, Math.round((book.progress?.percent || 0) * 100));
                  const sec = model.stats.bookSeconds?.[book.id] || 0;
                  return `<div class="companion-row"><div class="companion-row__top"><strong>${esc(book.title)}</strong><span class="archive-code">${percent}% · ${formatDuration(sec)}</span></div><div class="companion-bar"><i style="width:${percent}%"></i></div></div>`;
                })
                .join('')}</div>`
            : emptyState('书库还是空的', '导入 EPUB 后，这里会按阅读进度列出相伴书单。')
        }
      </section>

      ${
        view.excerpts !== false
          ? `<section class="stats-card st5-card st5-chart--wide">
        <span class="archive-code">08 / EXCERPTS</span>
        <h3 class="archive-section__title" style="margin:0;">摘录与书签</h3>
        <div class="st5-kpis">
          <div class="st5-kpi"><span class="st5-kpi__label">全部记号</span><div class="st5-kpi__value">${statsCv('books-marks', String(model.marks.total))}<em>条</em></div></div>
          <div class="st5-kpi"><span class="st5-kpi__label">本期新建</span><div class="st5-kpi__value">${statsCv('books-marks-range', String(model.marks.inRange))}<em>条</em></div></div>
        </div>
        <button type="button" class="tool-pill" data-open-bookmarks style="align-self:flex-start;margin-top:6px;">打开书签与摘录库</button>
      </section>`
          : ''
      }
    </div>`;
  }

  /* ---------- 触摸 Tab ---------- */

  function renderStatsTouchTab(model) {
    const map = getTouchMap();
    const portrait = getTouchSnapshot('portrait');
    const landscape = getTouchSnapshot('landscape');
    const preferred =
      pagesState.touchOrientation || (portrait.total === 0 && landscape.total > 0 ? 'landscape' : 'portrait');
    pagesState.touchOrientation = preferred;
    const snapshot = preferred === 'landscape' ? landscape : portrait;
    const total = portrait.total + landscape.total;
    const started = map.startedAt ? new Date(map.startedAt) : null;
    const pct = (value) => (snapshot.total > 0 ? Math.round((value / snapshot.total) * 100) : 0);
    return `
    <section class="stats-card st5-card" data-stats-touch>
      <div class="st5-touch-status">
        <span class="st5-touch-status__copy">
          <strong>${map.enabled ? '记录已开启' : '记录已暂停'}</strong>
          <span>正文触碰起点 · 本机累计</span>
        </span>
        <button type="button" class="wk-switch" role="switch" data-touch-enabled aria-checked="${map.enabled ? 'true' : 'false'}"><span class="wk-switch__thumb"></span></button>
      </div>
      <p class="st5-note">不受日期筛选，不保存轨迹、书名或正文，不随文库备份与同步。关闭后停止新增，但保留现有矩阵。</p>
    </section>

    <section class="stats-card st5-card" style="margin-top:14px;">
      <span class="archive-code">READING / FINGERPRINT</span>
      <h3 class="archive-section__title" style="margin:0;">指尖落点</h3>
      <div class="st5-mark-total"><strong data-cv-key="touch-total">${total}</strong><span>累计触碰${started ? ` · 始于 ${started.getFullYear()}.${statsPad2(started.getMonth() + 1)}.${statsPad2(started.getDate())}` : ''}</span></div>
      ${
        total > 0
          ? `<div class="st5-seg" role="tablist" aria-label="屏幕方向">
              <button type="button" class="${preferred === 'portrait' ? 'is-on' : ''}" data-touch-orientation="portrait" role="tab" aria-selected="${preferred === 'portrait'}">竖屏</button>
              <button type="button" class="${preferred === 'landscape' ? 'is-on' : ''}" data-touch-orientation="landscape" role="tab" aria-selected="${preferred === 'landscape'}">横屏</button>
            </div>
            ${buildTouchHeat(snapshot)}
            <div class="st5-touch-legend"><span>少</span>${[0, 1, 2, 3, 4].map((level) => `<i class="st5-cal__cell lv${level}"></i>`).join('')}<span>多</span></div>
            <div class="st5-touch-facts">
              <strong>${snapshot.busiestZone ? `常驻${snapshot.busiestZone}` : '还没有足够触碰'}</strong>
              <span>${preferred === 'portrait' ? '竖屏' : '横屏'} ${snapshot.total} 次 · 覆盖 ${snapshot.occupied} / ${snapshot.cells.length} 格</span>
              <div class="st5-mini-row"><span>左区 ${pct(snapshot.left)}%</span><span>中区 ${pct(snapshot.middle)}%</span><span>右区 ${pct(snapshot.right)}%</span></div>
              <div class="st5-zone-bar" aria-hidden="true">
                <i class="st5-zone-bar__l" style="width:${pct(snapshot.left)}%"></i>
                <i class="st5-zone-bar__m" style="width:${pct(snapshot.middle)}%"></i>
                <i class="st5-zone-bar__r" style="width:${pct(snapshot.right)}%"></i>
              </div>
              <span style="font-size:10.5px;">点击、滑动、长按都只计一次起点；颜色表示当前方向的相对频次（对数着色，无 300 点截断）。</span>
            </div>`
          : emptyState('还没有点按记录', '阅读时在左右区域点按翻页，指纹会在这里积累。')
      }
      ${
        total > 0
          ? `<button type="button" class="tool-text" data-touch-clear style="align-self:flex-start;margin-top:6px;">清空触摸记录</button>`
          : ''
      }
    </section>`;
  }

  /* ---------- 统计页装配 ---------- */

  function buildStatsPage(page) {
    const rightHtml = `
    <button type="button" class="icon-btn icon-btn--sm wenku-glass wenku-glass--btn stats-report-btn" data-report-entry aria-label="制作图片报告" title="制作图片报告">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M6.8 3.4h7.1l4 4v13.2H6.8z"/><path d="M13.9 3.4v4h4"/><path d="M9.4 11.4h6M9.4 14.4h6M9.4 17.4h3.8"/>
      </svg>
    </button>`;
    page.classList.add('stats-route');
    buildSubpageHeader(page, '统计', 'PERSONAL / READING RECORDS', rightHtml);
    const wrap = document.createElement('div');
    wrap.className = 'subpage-body stats-page';
    pagesState.statsModules = getStatsView();
    if (!pagesState.statsTab || !STATS_TABS.some((tab) => tab.id === pagesState.statsTab))
      pagesState.statsTab = 'overview';

    const contentEl = document.createElement('div');
    contentEl.className = 'stats-content';
    const bottomEl = document.createElement('div');
    bottomEl.className = 'stats-bottom';
    bottomEl.setAttribute('data-stats-bottom', '');
    bottomEl.innerHTML = `
    <div class="stats-tools">
      <button type="button" class="stats-tool stats-tool--range" id="statsRangeBtn" aria-label="选择统计日期区间">
        <span class="stats-tool__glyph" data-arch-icon="clock"><svg></svg></span>
        <span class="stats-tool__text" id="statsRangeLabel"></span>
        <span class="archive-code" id="statsRangeSub" style="margin-left:8px;"></span>
        <svg class="stats-tool__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </button>
      <button type="button" class="stats-tool stats-tool--view" id="statsViewBtn" aria-label="自定义统计视图">
        <span class="stats-tool__glyph" data-arch-icon="sliders"><svg></svg></span>
        <span class="stats-tool__text">视图</span>
      </button>
    </div>
    <div class="stats-tabbar" id="statsSeg" role="tablist" aria-label="统计分类">
      <span class="stats-tabbar__pill" aria-hidden="true"></span>
      ${STATS_TABS.map(
        (
          tab
        ) => `<button type="button" class="stats-tab${pagesState.statsTab === tab.id ? ' is-active' : ''}" data-stab="${tab.id}" role="tab" aria-selected="${pagesState.statsTab === tab.id ? 'true' : 'false'}">
            <span class="stats-tab__icon">${statsTabIconSvg(tab.id)}</span>
            <span class="stats-tab__label">${tab.label}</span>
            <i class="stats-tab__bar"></i>
          </button>`
      ).join('')}
    </div>`;
    wrap.append(contentEl, bottomEl);
    hydrateArchiveIcons(bottomEl);

    // 1:1 GlassDock 液态玻璃弹簧物理引擎（对齐 9554.mp4：按压膨胀 + 左右拖动手势 + 速度拉伸形变 + 邻近高光）
    const statsBar = bottomEl.querySelector('#statsSeg');
    const statsPill = statsBar?.querySelector('.stats-tabbar__pill');
    const statsTabBtns = [...(statsBar?.querySelectorAll('.stats-tab') || [])];
    const makeSpring = (v0 = 0, stiffness = 390, damping = 28) => ({
      value: v0,
      target: v0,
      vel: 0,
      stiffness,
      damping,
      active: false,
      jumpTo(v) {
        this.value = v;
        this.target = v;
        this.vel = 0;
        this.active = false;
      },
      setTarget(t, boostVel = 0) {
        this.target = t;
        if (boostVel) this.vel += boostVel;
        this.active = true;
      },
      step(dt) {
        if (!this.active) return;
        const clamped = Math.min(0.032, Math.max(0.004, dt));
        const acc = (this.target - this.value) * this.stiffness - this.vel * this.damping;
        this.vel += acc * clamped;
        this.value += this.vel * clamped;
        if (Math.abs(this.target - this.value) < 0.0008 && Math.abs(this.vel) < 0.002) {
          this.value = this.target;
          this.vel = 0;
          this.active = false;
        }
      },
    });

    const initialTabIdx = Math.max(
      0,
      STATS_TABS.findIndex((t) => t.id === pagesState.statsTab)
    );
    const dockPos = makeSpring(initialTabIdx, 410, 27);
    const dockPress = makeSpring(0, 520, 30);
    const dockStretch = makeSpring(0, 320, 22);
    let dockRaf = 0;
    let dockLastT = 0;
    let dockDragging = false;
    let dockPointerId = null;
    let dockStartX = 0;
    let dockLastX = 0;
    let dockLastMoveT = 0;
    let dockVelPx = 0;
    let dockSuppressClickUntil = 0;

    const paintStatsDock = () => {
      if (!statsBar || !statsPill || !statsTabBtns.length) return;
      const n = statsTabBtns.length;
      const pos = Math.max(0, Math.min(n - 1, dockPos.value));
      const idx0 = Math.floor(pos);
      const idx1 = Math.min(n - 1, idx0 + 1);
      const frac = pos - idx0;
      const b0 = statsTabBtns[idx0];
      const b1 = statsTabBtns[idx1];
      if (!b0 || !b1 || !b0.offsetWidth) return;

      const left = b0.offsetLeft + (b1.offsetLeft - b0.offsetLeft) * frac;
      const width = b0.offsetWidth + (b1.offsetWidth - b0.offsetWidth) * frac;
      const pressure = Math.max(0, Math.min(1, dockPress.value));
      const flow = dockStretch.value;
      const travelSpeed = Math.min(1.6, Math.abs(dockPos.vel) * 0.14 + Math.abs(flow) * 0.012);

      const pillSx = (1 + travelSpeed * 0.16 + pressure * 0.04).toFixed(4);
      const pillSy = (1 - travelSpeed * 0.07 + pressure * 0.05).toFixed(4);
      statsPill.style.width = `${width.toFixed(2)}px`;
      statsPill.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0) scale(${pillSx}, ${pillSy})`;
      statsPill.style.setProperty('--pill-energy', Math.min(1, pressure * 0.85 + travelSpeed * 0.95).toFixed(3));

      const moving = dockPos.active || dockPress.active || dockStretch.active || dockDragging || pressure > 0.003;
      if (moving && !reduceStatsMotion()) {
        const tx = (flow * 0.14).toFixed(2);
        const ty = (-pressure * 1.1).toFixed(2);
        const sx = (1 + pressure * 0.026 + Math.abs(flow) * 0.0012).toFixed(4);
        const sy = (1 + pressure * 0.068 - Math.abs(flow) * 0.0005).toFixed(4);
        statsBar.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${sx}, ${sy})`;
      } else {
        statsBar.style.transform = '';
      }

      for (let i = 0; i < n; i++) {
        const prox = Math.max(0, Math.min(1, 1 - Math.abs(pos - i)));
        statsTabBtns[i].style.setProperty('--dock-prox', prox.toFixed(3));
      }
    };

    const ensureStatsDockRaf = () => {
      if (dockRaf) return;
      dockLastT = performance.now();
      const tick = (now) => {
        const dt = (now - dockLastT) / 1000;
        dockLastT = now;
        dockPos.step(dt);
        dockPress.step(dt);
        dockStretch.step(dt);
        paintStatsDock();
        if (dockPos.active || dockPress.active || dockStretch.active || dockDragging) {
          dockRaf = requestAnimationFrame(tick);
        } else {
          dockRaf = 0;
        }
      };
      dockRaf = requestAnimationFrame(tick);
    };

    const syncStatsTabPill = (animatePill = true) => {
      const idx = Math.max(
        0,
        STATS_TABS.findIndex((t) => t.id === pagesState.statsTab)
      );
      if (!animatePill || reduceStatsMotion()) {
        dockPos.jumpTo(idx);
        paintStatsDock();
        return;
      }
      const dir = Math.sign(idx - dockPos.value) || 0;
      dockPos.setTarget(idx, dir * 2.2);
      dockStretch.setTarget(0, dir * 18);
      ensureStatsDockRaf();
    };

    const switchStatsTab = (nextTab, velocityBoost = 0) => {
      const nextIdx = STATS_TABS.findIndex((t) => t.id === nextTab);
      if (nextIdx < 0) return;
      const prevIdx = STATS_TABS.findIndex((t) => t.id === pagesState.statsTab);
      const targetBtn = statsTabBtns[nextIdx];
      if (pagesState.statsTab === nextTab) {
        dockPos.setTarget(nextIdx, velocityBoost);
        ensureStatsDockRaf();
        if (targetBtn) playStatsTabIcon(targetBtn, nextTab);
        return;
      }
      const slideDir = nextIdx >= prevIdx ? 1 : -1;
      pagesState.statsTab = nextTab;
      haptics.play('selection');
      renderContent({ slideDir, animatePill: true });
      dockPos.setTarget(nextIdx, velocityBoost || slideDir * 2.4);
      dockStretch.setTarget(0, slideDir * 22);
      ensureStatsDockRaf();
      if (targetBtn) playStatsTabIcon(targetBtn, nextTab);
      page.querySelector('.subpage-body')?.scrollTo?.({ top: 0, behavior: 'smooth' });
      page.scrollTo?.({ top: 0, behavior: 'smooth' });
    };

    if (statsBar) {
      const posFromClientX = (clientX) => {
        const r = statsBar.getBoundingClientRect();
        const pad = 8;
        const segW = Math.max(24, (r.width - pad * 2) / Math.max(1, statsTabBtns.length));
        return Math.max(0, Math.min(statsTabBtns.length - 1, (clientX - r.left - pad) / segW - 0.5));
      };
      statsBar.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        dockPointerId = e.pointerId;
        dockDragging = false;
        dockStartX = dockLastX = e.clientX;
        dockLastMoveT = performance.now();
        dockVelPx = 0;
        statsBar.classList.add('is-pressed');
        if (!reduceStatsMotion()) {
          dockPress.setTarget(1);
          ensureStatsDockRaf();
        }
      });
      statsBar.addEventListener('pointermove', (e) => {
        if (e.pointerId !== dockPointerId) return;
        const dxTotal = e.clientX - dockStartX;
        if (!dockDragging && Math.abs(dxTotal) > 6) {
          dockDragging = true;
          statsBar.classList.add('is-dragging');
          try {
            statsBar.setPointerCapture(e.pointerId);
          } catch {}
        }
        if (!dockDragging) return;
        const now = performance.now();
        const dt = Math.max(8, now - dockLastMoveT);
        dockVelPx = ((e.clientX - dockLastX) / dt) * 1000;
        dockLastX = e.clientX;
        dockLastMoveT = now;
        const p = posFromClientX(e.clientX);
        dockPos.setTarget(p);
        dockStretch.setTarget(Math.max(-24, Math.min(24, dockVelPx * 0.025)));
        ensureStatsDockRaf();
      });
      const endStatsDock = (e) => {
        if (dockPointerId === null || (e && e.pointerId !== dockPointerId)) return;
        const wasDrag = dockDragging;
        dockDragging = false;
        dockPointerId = null;
        statsBar.classList.remove('is-pressed', 'is-dragging');
        dockPress.setTarget(0);
        dockStretch.setTarget(0);
        if (wasDrag) {
          dockSuppressClickUntil = performance.now() + 180;
          const idx = Math.round(dockPos.target);
          const tab = STATS_TABS[Math.max(0, Math.min(STATS_TABS.length - 1, idx))];
          if (tab) switchStatsTab(tab.id, Math.max(-6, Math.min(6, dockVelPx / 120)));
        } else {
          ensureStatsDockRaf();
        }
      };
      statsBar.addEventListener('pointerup', endStatsDock);
      statsBar.addEventListener('pointercancel', endStatsDock);
    }

    let statsContentAnim = null;
    let statsGhostEl = null;
    const reduceStatsMotion = () =>
      document.documentElement.classList.contains('wk-reduce-motion') ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

    const playStatsTabSlide = (direction) => {
      // 清理旧残影，只做轻量淡入，杜绝切 Tab 时上一屏卡片/手机轮廓半透明叠在底层
      statsContentAnim?.cancel?.();
      statsGhostEl?.remove?.();
      statsGhostEl = null;
      wrap.querySelectorAll('.stats-tab-ghost').forEach((el) => el.remove());
      if (!direction || reduceStatsMotion() || typeof contentEl.animate !== 'function') return;
      statsContentAnim = contentEl.animate([{ opacity: 0.25 }, { opacity: 1 }], {
        duration: 160,
        easing: 'ease-out',
        fill: 'none',
      });
      statsContentAnim.finished
        .catch(() => {})
        .finally(() => {
          statsContentAnim = null;
        });
    };

    const playStatsNumberRoll = () => {
      // 直接展示真实终值，避免数字滚动中途与卡片下方静态汇总数字打架
    };

    const renderContent = ({ slideDir = 0, animatePill = true } = {}) => {
      const prevHtml = slideDir ? contentEl.innerHTML : '';
      const model = buildStatsModel();
      let bodyHtml = '';
      if (pagesState.statsTab === 'overview') bodyHtml = renderStatsOverviewTab(model);
      else if (pagesState.statsTab === 'marks') bodyHtml = renderStatsMarksTab(model);
      else if (pagesState.statsTab === 'rhythm') bodyHtml = renderStatsRhythmTab(model);
      else if (pagesState.statsTab === 'books') bodyHtml = renderStatsBooksTab(model);
      else bodyHtml = renderStatsTouchTab(model);

      wrap.dataset.statsTab = pagesState.statsTab;
      contentEl.innerHTML = bodyHtml;
      const rangeBtnEl = bottomEl.querySelector('#statsRangeBtn');
      const rangeLabelEl = bottomEl.querySelector('#statsRangeLabel');
      const rangeSubEl = bottomEl.querySelector('#statsRangeSub');
      const rangeChevEl = rangeBtnEl?.querySelector('.stats-tool__chev');
      const isTouchTab = pagesState.statsTab === 'touch';
      if (rangeBtnEl) {
        rangeBtnEl.disabled = isTouchTab;
        rangeBtnEl.classList.toggle('is-static', isTouchTab);
      }
      if (rangeLabelEl) rangeLabelEl.textContent = isTouchTab ? '本机累计' : statsRangeLabel(model.range);
      if (rangeSubEl) rangeSubEl.textContent = isTouchTab ? '' : statsRangeSubLabel(model.range);
      if (rangeChevEl) rangeChevEl.style.display = isTouchTab ? 'none' : '';
      bottomEl.querySelectorAll('[data-stab]').forEach((btn) => {
        const on = btn.dataset.stab === pagesState.statsTab;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      hydrateArchiveIcons(contentEl);
      requestAnimationFrame(() => syncStatsTabPill(animatePill));
      playStatsTabSlide(slideDir, prevHtml);

      const openBookmarks = () => openSubroute('bookmarks');
      wrap.querySelectorAll('[data-open-bookmarks]').forEach((btn) => btn.addEventListener('click', openBookmarks));
      wrap
        .querySelectorAll('[data-moment-entry]')
        .forEach((btn) => btn.addEventListener('click', () => openMomentsView('auto')));

      // 阅读日历点选
      bindCalendar(wrap);
      // 节律曲线游标
      if (pagesState.statsTab === 'rhythm') {
        const host = wrap.querySelector('[data-rhythm-host]');
        if (host) {
          const chart = buildRhythmCurve(model);
          if (chart) bindRhythmCursor(host, chart);
        }
      }
      // 触摸：方向切换 / 开关 / 清空
      if (pagesState.statsTab === 'touch') {
        wrap.querySelectorAll('[data-touch-orientation]').forEach((btn) => {
          btn.addEventListener('click', () => {
            pagesState.touchOrientation = btn.dataset.touchOrientation === 'landscape' ? 'landscape' : 'portrait';
            renderContent();
          });
        });
        wrap.querySelector('[data-touch-enabled]')?.addEventListener('click', (event) => {
          const btn = event.currentTarget;
          const next = btn.getAttribute('aria-checked') !== 'true';
          btn.setAttribute('aria-checked', next ? 'true' : 'false');
          setTouchEnabled(next);
          haptics.play('selection');
        });
        wrap.querySelector('[data-touch-clear]')?.addEventListener('click', async () => {
          const ok = await showConfirmModal({
            code: 'TOUCH / CLEAR',
            title: '清空触摸指纹？',
            message: '竖屏和横屏的触碰次数都会清空，阅读记录不受影响。',
            confirmLabel: '清空',
            danger: true,
          });
          if (!ok) return;
          clearTouchMap();
          haptics.play('success');
          renderContent();
        });
      }

      const openReadingReport = async () => {
        haptics.play('selection');
        try {
          const { openReportStudio } = await import('../report-cards.js');
          openReportStudio({
            books: pagesState.books,
            stats: getStats(),
            history: getHistory(),
            bookmarks: getBookmarks(),
            now: new Date(),
            range: getStatsRange(),
          });
        } catch (err) {
          console.error('[stats] report studio', err);
        }
      };
      wrap.querySelectorAll('[data-report-entry]').forEach((btn) => btn.addEventListener('click', openReadingReport));
      const headerReportBtn = page.querySelector('.stats-report-btn');
      if (headerReportBtn && headerReportBtn.dataset.bound !== '1') {
        headerReportBtn.dataset.bound = '1';
        headerReportBtn.addEventListener('click', openReadingReport);
      }

      // 动效：每次切页重放交错入场、图表生长、圆环描边、数字滚动，并挂载滚动可见触发器
      runStatsEntrance(wrap, { tab: pagesState.statsTab, replay: true });
      runCountUp(wrap);
      playStatsNumberRoll(contentEl);
      // 滚动到下方图表时再触发一次丝滑上浮与条形/曲线揭示
      if (typeof IntersectionObserver === 'function' && !reduceStatsMotion()) {
        const revealEls = [
          ...contentEl.querySelectorAll('.st5-section, .st5-card, .stats-insight, .stats-library, .stats-moment-entry'),
        ];
        const io = new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              const el = entry.target;
              io.unobserve(el);
              el.classList.add('is-revealed');
              el.querySelectorAll('[data-st5="hbar"], [data-st5="bar"]').forEach((bar, idx) => {
                if (bar.dataset.st5ScrollDone) return;
                bar.dataset.st5ScrollDone = '1';
                const isV = bar.classList.contains('st5-bars__seg');
                bar.animate(
                  [
                    { transform: isV ? 'scaleY(0)' : 'scaleX(0)', opacity: 0.4 },
                    { transform: isV ? 'scaleY(1)' : 'scaleX(1)', opacity: 1 },
                  ],
                  {
                    duration: 480,
                    delay: Math.min(260, idx * 28),
                    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                    fill: 'backwards',
                  }
                );
              });
            });
          },
          { threshold: 0.12 }
        );
        revealEls.forEach((el) => io.observe(el));
      }
      requestAnimationFrame(() => window.wkSyncSegs?.(wrap));
    };

    bottomEl.querySelectorAll('[data-stab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (performance.now() < dockSuppressClickUntil) return;
        switchStatsTab(btn.dataset.stab);
      });
    });
    bottomEl.querySelector('#statsRangeBtn')?.addEventListener('click', () => {
      haptics.play('selection');
      openStatsRangeSheet(() => renderContent({ slideDir: 0, animatePill: false }));
    });
    bottomEl.querySelector('#statsViewBtn')?.addEventListener('click', () => {
      haptics.play('selection');
      openStatsViewSheet(() => renderContent({ slideDir: 0, animatePill: false }));
    });

    renderContent({ slideDir: 0, animatePill: false });
    page.appendChild(wrap);
    requestAnimationFrame(() => syncStatsTabPill(false));
  }

  return { buildStatsPage, openMomentsView };
}
