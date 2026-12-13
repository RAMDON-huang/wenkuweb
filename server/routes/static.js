import fs from 'node:fs';
import path from 'node:path';
import { json, sendFile } from '../http-util.js';

/**
 * Browser/CDN cache policy for the static shell. HTML and sw.js must stay
 * fresh so a deploy is picked up immediately; versionless JS/CSS must also
 * revalidate (the service worker owns long-lived offline caching) so a CDN
 * edge can never keep serving a previous deploy for an hour; fonts and images
 * rarely change and can be cached for a week.
 * @param {string} pathname
 */
export function staticCacheControl(pathname) {
  if (pathname === '/' || pathname.endsWith('.html') || pathname === '/sw.js') return 'no-cache';
  if (pathname === '/manifest.webmanifest') return 'public, max-age=86400';
  if (pathname.startsWith('/js/') || pathname.startsWith('/css/')) return 'no-cache';
  if (
    pathname.startsWith('/vendor/') ||
    pathname.startsWith('/fonts/') ||
    pathname.startsWith('/branding/') ||
    pathname.startsWith('/assets/')
  ) {
    return 'public, max-age=604800';
  }
  return 'no-cache';
}

/**
 * 静态资源与页面壳分发路由（含路径越界拦截与 BUILD_ID 注入）。
 * @param {{ publicDir: string, buildId: string }} options
 */
export function createStaticRoutes({ publicDir, buildId }) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} pathname
   */
  async function handle(req, res, pathname) {
    const rel =
      pathname === '/' ? '/index.html' : pathname === '/admin' || pathname === '/admin/' ? '/admin.html' : pathname;
    const file = path.normalize(path.join(publicDir, rel));
    if (!file.startsWith(publicDir + path.sep) && file !== publicDir) {
      return json(res, 403, { error: 'forbidden' });
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      return json(res, 404, { error: 'not found' });
    }
    // sw.js：注入本次构建号，保证每次部署 SW 内容都变化（浏览器才会更新 SW）。
    if (pathname === '/sw.js') {
      const src = fs.readFileSync(file, 'utf8').replace(/__BUILD_ID__/g, buildId);
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        Pragma: 'no-cache',
      });
      res.end(src);
      return;
    }
    // index.html / read.html / admin.html：注入当前 BUILD_ID，供前端自动比对 /api/health 并在命中旧缓存时自清重载。
    if (rel === '/index.html' || rel === '/read.html' || rel === '/admin.html') {
      const html = fs.readFileSync(file, 'utf8').replace(/__BUILD_ID__/g, buildId);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        Pragma: 'no-cache',
      });
      res.end(html);
      return;
    }
    await sendFile(res, file, { cache: staticCacheControl(pathname) });
  }

  return { handle };
}
