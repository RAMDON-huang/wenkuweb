import { json, readJsonBody } from '../http-util.js';

/**
 * 匿名访客阅读进度路由（GET / PUT / POST /api/progress/:id）。
 * @param {{
 *   ensureReader: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => string,
 *   loadProgress: (readerId: string) => Promise<Record<string, any>>,
 *   saveProgress: (readerId: string, bookId: string, cfi: string, percent: number, opts?: { knownUpdatedAt?: number, force?: boolean }) => Promise<any>,
 * }} deps
 */
export function createProgressRoutes({ ensureReader, loadProgress, saveProgress }) {
  /**
   * 命中则处理并返回 true，否则返回 false。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} pathname
   */
  async function handle(req, res, pathname) {
    const progMatch = pathname.match(/^\/api\/progress\/([A-Za-z0-9-]{8,64})$/);
    if (!progMatch) return false;
    const id = progMatch[1];
    if (req.method === 'GET') {
      const readerId = ensureReader(req, res);
      const all = await loadProgress(readerId);
      json(res, 200, all[id] || {});
      return true;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const readerId = ensureReader(req, res);
      const body = await readJsonBody(req);
      const cfi = typeof body.cfi === 'string' ? body.cfi.slice(0, 500) : '';
      const percent = Number(body.percent);
      const knownUpdatedAt = Number(body.knownUpdatedAt || 0);
      const force = body.force === true;
      if (!cfi) {
        json(res, 400, { error: 'cfi required' });
        return true;
      }
      const result = await saveProgress(readerId, id, cfi, Number.isFinite(percent) ? percent : 0, {
        knownUpdatedAt,
        force,
      });
      if (result?.stale) {
        json(res, 200, { ok: false, stale: true, progress: result.progress });
        return true;
      }
      json(res, 200, { ok: true, updatedAt: result?.progress?.updatedAt || Date.now() });
      return true;
    }
    return false;
  }

  return { handle };
}
