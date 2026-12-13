/**
 * reader/note-modal.js — 阅读器批注输入弹窗（.wk-modal），替代原生 prompt()。
 * - 支持预填 value、确认 / 取消、Esc 取消、点遮罩取消、Ctrl/⌘+Enter 确认
 * - 微信 WebView / iOS PWA 不弹原生 prompt；textarea 显式 user-select:text 保证可输入
 * - 返回 Promise<string|null>：确认返回文本，取消 / Esc / 遮罩返回 null
 */

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function openNoteModal({
  title = '添加批注',
  message = '',
  placeholder = '写下你的想法…',
  value = '',
  confirmLabel = '保存',
  cancelLabel = '取消',
} = {}) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const mask = document.createElement('div');
    mask.className = 'wk-modal-backdrop r-note-modal';
    mask.innerHTML = `
      <section class="wk-modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h3 class="wk-modal__title">${esc(title)}</h3>
        ${message ? `<p class="wk-modal__msg">${esc(message)}</p>` : ''}
        <textarea class="wk-modal__input" rows="4" maxlength="500" placeholder="${esc(placeholder)}"
          aria-label="批注内容" enterkeyhint="done" autocapitalize="off" spellcheck="false">${esc(value)}</textarea>
        <div class="wk-modal__foot">
          <button type="button" class="wk-modal__btn" data-note-act="cancel">${esc(cancelLabel)}</button>
          <button type="button" class="wk-modal__btn wk-modal__btn--primary" data-note-act="ok">${esc(confirmLabel)}</button>
        </div>
      </section>`;
    document.body.appendChild(mask);
    const ta = mask.querySelector('textarea');
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      try {
        prevFocus?.focus?.({ preventScroll: true });
      } catch {}
      resolve(result);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        finish(ta.value.trim());
      }
    };
    document.addEventListener('keydown', onKey, true);
    mask.querySelector('[data-note-act="cancel"]').addEventListener('click', () => finish(null));
    mask.querySelector('[data-note-act="ok"]').addEventListener('click', () => finish(ta.value.trim()));
    mask.addEventListener('click', (event) => {
      if (event.target === mask) finish(null);
    });
    const focusInput = () => {
      try {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(ta.value.length, ta.value.length);
      } catch {}
    };
    requestAnimationFrame(focusInput);
    // iOS PWA / 微信：键盘弹起后把输入框滚回可视区
    ta.addEventListener('focus', () => {
      setTimeout(() => {
        try {
          ta.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } catch {}
      }, 260);
    });
    window.__wk = window.__wk || {};
    window.__wk.lastNoteModal = { at: Date.now(), prefilled: !!value };
  });
}
