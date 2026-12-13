// Shared pure utilities for the 3D shelf and discover modules.
import { coverUrl } from '../sheets.js';

export const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const pad2 = (n) => String(n).padStart(2, '0');
export const pad3 = (n) => String(n).padStart(3, '0');
export const wkCode = (id) => 'WK-' + String(id).replace(/-/g, '').slice(0, 5).toUpperCase();
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const mod = (n, m) => ((n % m) + m) % m;

export function shelfCoverUrl(book) {
  if (!book) return '';
  if (book.customCoverUrl) return book.customCoverUrl;
  if (book.source === 'local') return '';
  if (book.isSeries && book.coverBookId) {
    return coverUrl({ id: book.coverBookId, coverVersion: book.coverVersion || 0, hasCover: book.hasCover }, 360);
  }
  return coverUrl(book, 360);
}
