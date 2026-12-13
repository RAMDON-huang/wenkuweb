// Admin & NAS Agent API routes:
// - Auth: Cookie session (/api/admin/login, /session, /logout) + Bearer/X-Admin-Token
// - Ops Status: /api/admin/status
// - Site Config & Invite Gate: /api/admin/config
// - Books Query/Dedupe & Batch Ops: /api/admin/books, /api/admin/books/batch
// - NAS Inbox Directory: /api/admin/inbox, /api/admin/inbox/scan
// - Library Health Check: /api/admin/health-check
// - User Control: /api/admin/profiles, /:id/disable, /:id/kick, /:id/rotate-code, DELETE /:id
// - Backup Snapshot: /api/admin/snapshot, /api/admin/snapshot/restore
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { json, readJsonBody } from './http-util.js';
import { extractEpubMeta, parseSeriesFromTitle, sha256Buffer } from './epub-meta.js';
import { readZip } from './zip.js';

const PROFILE_ID_PATTERN = '[A-Za-z0-9-]{8,64}';

async function dirSizeBytes(dir) {
  let total = 0;
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        total += await dirSizeBytes(full);
      } else if (ent.isFile()) {
        try {
          const st = await fsp.stat(full);
          total += st.size;
        } catch {}
      }
    }
  } catch {}
  return total;
}

function normalizeTitleKey(book) {
  const t = String(book.title || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  const a = String(book.author || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  return `${t}::${a}`;
}

export function createAdminService({
  auth,
  profileStore,
  siteConfig,
  appVersion,
  buildId,
  startedAt,
  dataDir,
  epubDir,
  coverDir,
  cacheDir,
  progressDir,
  inboxDir,
  getLibrary,
  setLibrary,
  saveLibrary,
  storeBook,
  deleteBookById,
  writeCover,
  extractTocFromEntries,
  exportAnonymousProgress,
  restoreAnonymousProgress,
  getRecentErrors,
  activityLog,
}) {
  async function listInboxFiles() {
    await fsp.mkdir(inboxDir, { recursive: true });
    let entries = [];
    try {
      entries = await fsp.readdir(inboxDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const books = getLibrary();
    const byHash = new Map();
    for (const b of books) {
      if (b.sha256) byHash.set(b.sha256, b.id);
    }

    const files = [];
    for (const ent of entries) {
      if (!ent.isFile() || !/\.epub$/i.test(ent.name)) continue;
      const full = path.join(inboxDir, ent.name);
      try {
        const st = await fsp.stat(full);
        const buf = await fsp.readFile(full);
        const hash = sha256Buffer(buf);
        const matchedBookId = byHash.get(hash) || null;
        files.push({
          name: ent.name,
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          sha256: hash,
          alreadyInLibrary: Boolean(matchedBookId),
          matchedBookId,
        });
      } catch {}
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
    return files;
  }

  async function handle(req, res, url, decodedPathname) {
    const pathname = decodedPathname || url.pathname;

    /* ---- Auth ---- */
    if (pathname === '/api/admin/login') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      if (!auth.tokenConfigured) {
        return json(res, 400, {
          error: '服务端未设置管理员密码，无法远程登录；未设置时仅本机可直接进入后台并设置密码',
        });
      }

      let body;
      try {
        body = await readJsonBody(req, 8 * 1024);
      } catch (error) {
        return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
      }

      const token =
        typeof body?.password === 'string' ? body.password : typeof body?.token === 'string' ? body.token : '';
      if (!token || !auth.checkToken(token)) {
        return json(res, 401, { error: '管理员密码不正确' });
      }

      const sid = auth.createSession(req);
      auth.setAdminCookie(req, res, sid);
      return json(res, 200, { ok: true, admin: true });
    }

    if (pathname === '/api/admin/session') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      const info = auth.info(req);
      return json(res, 200, {
        admin: info.admin,
        via: info.via,
        tokenConfigured: auth.tokenConfigured,
        envTokenConfigured: auth.envTokenConfigured,
        passwordSource: auth.passwordSource,
        passwordUpdatedAt: auth.passwordUpdatedAt,
      });
    }

    if (pathname === '/api/admin/logout') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      auth.destroySession(req);
      auth.clearAdminCookie(req, res);
      return json(res, 200, { ok: true });
    }

    /* ---- Everything below requires admin ---- */
    if (!auth.requireAdmin(req, res)) return;

    /* ---- Admin Custom Password ---- */
    if (pathname === '/api/admin/password') {
      if (req.method === 'PUT' || req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req, 8 * 1024);
        } catch (err) {
          return json(res, err?.status || 400, { error: err?.message || '请求体不合法' });
        }
        const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
        const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
        if (auth.tokenConfigured) {
          if (!currentPassword) {
            return json(res, 400, { error: '请输入当前密码' });
          }
          if (!auth.checkToken(currentPassword)) {
            return json(res, 401, { error: '当前密码不正确' });
          }
        }
        let keepSid = auth.currentSessionId(req);
        try {
          await auth.setCustomPassword(newPassword, keepSid);
        } catch (err) {
          return json(res, err?.status || 400, { error: err?.message || '设置密码失败' });
        }
        if (!keepSid) {
          keepSid = auth.createSession(req);
          auth.setAdminCookie(req, res, keepSid);
        }
        activityLog?.append?.({ type: 'ops', title: '管理员密码设置', detail: '已更新管理员自定义密码' });
        return json(res, 200, {
          ok: true,
          tokenConfigured: auth.tokenConfigured,
          envTokenConfigured: auth.envTokenConfigured,
          passwordSource: auth.passwordSource,
          passwordUpdatedAt: auth.passwordUpdatedAt,
        });
      }

      if (req.method === 'DELETE') {
        let body = {};
        try {
          body = (await readJsonBody(req, 8 * 1024)) || {};
        } catch {
          body = {};
        }
        const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
        if (auth.tokenConfigured && currentPassword && !auth.checkToken(currentPassword)) {
          return json(res, 401, { error: '当前密码不正确' });
        }
        const keepSid = auth.currentSessionId(req);
        await auth.clearCustomPassword(keepSid);
        activityLog?.append?.({
          type: 'ops',
          title: '管理员密码设置',
          detail: auth.envTokenConfigured
            ? '已清除自定义密码，恢复使用环境变量 ADMIN_TOKEN'
            : '已清除自定义密码（恢复为仅本机可写）',
        });
        return json(res, 200, {
          ok: true,
          tokenConfigured: auth.tokenConfigured,
          envTokenConfigured: auth.envTokenConfigured,
          passwordSource: auth.passwordSource,
          passwordUpdatedAt: auth.passwordUpdatedAt,
        });
      }

      res.setHeader('allow', 'PUT, POST, DELETE');
      return json(res, 405, { error: 'method not allowed' });
    }

    /* ---- Ops Status Dashboard ---- */
    if (pathname === '/api/admin/status') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      const books = getLibrary();
      const hiddenCount = books.filter((b) => b.hidden === true).length;
      const seriesSet = new Set(books.map((b) => (b.series || '').trim()).filter(Boolean));
      const profiles = profileStore.listProfiles();
      const disabledProfiles = profiles.filter((p) => p.disabled).length;
      const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const activeLast7d = profiles.filter((p) => (p.lastSeen || 0) >= weekAgo).length;

      const [epubBytes, coverBytes, cacheBytes, progressBytes, profilesBytes] = await Promise.all([
        dirSizeBytes(epubDir),
        dirSizeBytes(coverDir),
        dirSizeBytes(cacheDir),
        dirSizeBytes(progressDir),
        dirSizeBytes(path.join(dataDir, 'profiles')),
      ]);

      let inboxPending = 0;
      try {
        const ents = await fsp.readdir(inboxDir, { withFileTypes: true });
        inboxPending = ents.filter((e) => e.isFile() && /\.epub$/i.test(e.name)).length;
      } catch {}

      const cfg = siteConfig.getConfig();
      return json(res, 200, {
        version: appVersion,
        buildId,
        nodeVersion: process.version,
        startedAt,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        books: {
          total: books.length,
          visible: books.length - hiddenCount,
          hidden: hiddenCount,
          seriesCount: seriesSet.size,
          totalEpubBytes: epubBytes,
        },
        profiles: {
          total: profiles.length,
          disabled: disabledProfiles,
          activeLast7d,
        },
        disk: {
          epubBytes,
          coverBytes,
          cacheBytes,
          progressBytes,
          profilesBytes,
          totalBytes: epubBytes + coverBytes + cacheBytes + progressBytes + profilesBytes,
        },
        inbox: {
          dir: inboxDir,
          pendingCount: inboxPending,
        },
        inviteGate: {
          enabled: cfg.inviteGateEnabled,
          codeCount: cfg.inviteCodes.length,
        },
        recentErrors: getRecentErrors(),
      });
    }

    /* ---- Site Config & Invite Gate ---- */
    if (pathname === '/api/admin/config') {
      if (req.method === 'GET') {
        return json(res, 200, siteConfig.getConfig());
      }
      if (req.method === 'PATCH' || req.method === 'PUT') {
        let body;
        try {
          body = await readJsonBody(req, 32 * 1024);
        } catch (err) {
          return json(res, err?.status || 400, { error: err?.message || '请求体不合法' });
        }
        const next = await siteConfig.updateConfig(body || {});
        return json(res, 200, { ok: true, config: next });
      }
      res.setHeader('allow', 'GET, PATCH');
      return json(res, 405, { error: 'method not allowed' });
    }

    /* ---- Books Query / Dedupe (includes hidden books) ---- */
    if (pathname === '/api/admin/books') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const sha = (url.searchParams.get('sha256') || '').trim().toLowerCase();
      const library = getLibrary();
      // 「第1卷 / 第一卷」只有该系列全库至少有 2 卷时才展示。
      // 先按全库统计再过滤，避免搜索后只看到 1 本而把多卷系列误判为单行本。
      const seriesVolumeCounts = new Map();
      for (const b of library) {
        const name = String(b.series || '').trim();
        if (!name) continue;
        seriesVolumeCounts.set(name, (seriesVolumeCounts.get(name) || 0) + 1);
      }
      let books = library.map((b) => {
        const name = String(b.series || '').trim();
        if (!name) return b;
        return { ...b, seriesVolumeCount: seriesVolumeCounts.get(name) || 1 };
      });
      if (sha) {
        books = books.filter((b) => String(b.sha256 || '').toLowerCase() === sha);
      }
      if (q) {
        books = books.filter((b) => {
          const hay =
            `${b.title || ''} ${b.author || ''} ${b.series || ''} ${(b.tags || []).join(' ')} ${b.id || ''}`.toLowerCase();
          return hay.includes(q);
        });
      }
      books.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      return json(res, 200, { books, total: books.length });
    }

    /* ---- Batch Books Operations ---- */
    if (pathname === '/api/admin/books/batch') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      let body;
      try {
        body = await readJsonBody(req, 512 * 1024);
      } catch (err) {
        return json(res, err?.status || 400, { error: err?.message || '请求体不合法' });
      }
      const action = String(body?.action || '').trim();
      const ids = Array.isArray(body?.ids) ? body.ids.map((x) => String(x)) : [];
      const idSet = new Set(ids);
      const books = getLibrary();

      if (action === 'hide' || action === 'unhide') {
        if (!idSet.size) return json(res, 400, { error: '请先选择书籍' });
        let affected = 0;
        const hiddenVal = action === 'hide';
        for (const b of books) {
          if (idSet.has(b.id)) {
            b.hidden = hiddenVal;
            b.updatedAt = Date.now();
            affected += 1;
          }
        }
        await saveLibrary();
        return json(res, 200, { ok: true, action, affected });
      }

      if (action === 'update') {
        if (!idSet.size) return json(res, 400, { error: '请先选择书籍' });
        const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {};
        let affected = 0;
        for (const b of books) {
          if (!idSet.has(b.id)) continue;
          if (typeof patch.author === 'string' && patch.author.trim()) {
            b.author = patch.author.trim().slice(0, 80);
          }
          if (typeof patch.series === 'string') {
            b.series = patch.series.trim().slice(0, 80);
          }
          if (typeof patch.volume === 'string') {
            b.volume = patch.volume.trim().slice(0, 40);
          }
          if (Array.isArray(patch.tags)) {
            b.tags = patch.tags
              .map((t) =>
                String(t || '')
                  .trim()
                  .slice(0, 40)
              )
              .filter(Boolean)
              .slice(0, 30);
          }
          if (typeof patch.hidden === 'boolean') {
            b.hidden = patch.hidden;
          }
          b.updatedAt = Date.now();
          affected += 1;
        }
        await saveLibrary();
        return json(res, 200, { ok: true, action, affected });
      }

      if (action === 'auto-series') {
        let affected = 0;
        const targets = idSet.size ? books.filter((b) => idSet.has(b.id)) : books;
        const updated = [];
        for (const b of targets) {
          const parsed = parseSeriesFromTitle(b.title);
          if (parsed.series) {
            b.series = parsed.series;
            if (parsed.volume) b.volume = parsed.volume;
            b.updatedAt = Date.now();
            affected += 1;
            updated.push({ id: b.id, title: b.title, series: b.series, volume: b.volume || '' });
          }
        }
        await saveLibrary();
        return json(res, 200, { ok: true, action, affected, updated });
      }

      if (action === 'delete') {
        if (!idSet.size) return json(res, 400, { error: '请先选择书籍' });
        let affected = 0;
        for (const id of idSet) {
          const deleted = await deleteBookById(id);
          if (deleted) affected += 1;
        }
        return json(res, 200, { ok: true, action, affected });
      }

      return json(res, 400, { error: `不支持的批量操作: ${action}` });
    }

    /* ---- NAS Inbox Directory ---- */
    if (pathname === '/api/admin/inbox') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      const files = await listInboxFiles();
      return json(res, 200, { dir: inboxDir, files });
    }

    if (pathname === '/api/admin/inbox/scan') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      let body = {};
      try {
        body = (await readJsonBody(req, 128 * 1024)) || {};
      } catch {
        body = {};
      }
      const selected = Array.isArray(body.files) && body.files.length ? new Set(body.files.map(String)) : null;
      const removeAfterImport = body.removeAfterImport === true;
      const skipDuplicates = body.skipDuplicates !== false;
      const autoSeries = body.autoSeries !== false;

      await fsp.mkdir(inboxDir, { recursive: true });
      const inboxFiles = await listInboxFiles();
      const targets = selected ? inboxFiles.filter((f) => selected.has(f.name)) : inboxFiles;

      const imported = [];
      const skipped = [];
      const failed = [];

      for (const item of targets) {
        if (skipDuplicates && item.alreadyInLibrary) {
          skipped.push({ name: item.name, reason: 'duplicate_sha256', matchedBookId: item.matchedBookId });
          if (removeAfterImport) {
            await fsp.rm(path.join(inboxDir, item.name), { force: true }).catch(() => {});
          }
          continue;
        }
        const fullPath = path.join(inboxDir, item.name);
        try {
          const buffer = await fsp.readFile(fullPath);
          if (buffer.length < 4 || buffer.subarray(0, 2).toString() !== 'PK') {
            failed.push({ name: item.name, error: '不是有效的 EPUB/ZIP 文件' });
            continue;
          }
          const meta = extractEpubMeta(buffer, item.name);
          if (!meta.ok) {
            failed.push({ name: item.name, error: meta.error });
            continue;
          }
          const seriesInfo = autoSeries ? parseSeriesFromTitle(meta.title) : { series: '', volume: '' };
          const book = await storeBook({
            title: meta.title,
            author: meta.author,
            summary: meta.summary,
            series: seriesInfo.series || undefined,
            volume: seriesInfo.volume || undefined,
            buffer,
            hasCover: Boolean(meta.coverBuffer),
            sha256: item.sha256,
          });
          if (meta.coverBuffer) {
            await writeCover(book.id, meta.coverBuffer);
          }
          if (removeAfterImport) {
            await fsp.rm(fullPath, { force: true }).catch(() => {});
          }
          imported.push({
            name: item.name,
            id: book.id,
            title: book.title,
            author: book.author,
            series: book.series || '',
          });
        } catch (err) {
          failed.push({ name: item.name, error: String(err?.message || err) });
        }
      }

      for (const item of imported) {
        activityLog?.append({
          type: 'import',
          source: 'inbox',
          title: item.title,
          author: item.author,
          series: item.series || '',
          detail: `收件箱入库：${item.name}`,
          meta: { id: item.id, file: item.name },
        });
      }
      activityLog?.append({
        type: 'scan',
        source: 'inbox',
        title: '收件箱扫描',
        detail: `导入 ${imported.length} 本 · 跳过 ${skipped.length} · 失败 ${failed.length}`,
        meta: { imported: imported.length, skipped: skipped.length, failed: failed.length, removeAfterImport },
      });
      return json(res, 200, { ok: true, imported, skipped, failed });
    }

    /* ---- Activity Log（书库录入 / 巡检记录） ---- */
    if (pathname === '/api/admin/logs') {
      if (req.method === 'GET') {
        if (!auth.requireAdmin(req, res)) return;
        const limit = Number(url.searchParams.get('limit') || 100);
        const offset = Number(url.searchParams.get('offset') || 0);
        const type = String(url.searchParams.get('type') || '').trim();
        const result = activityLog ? await activityLog.list({ limit, offset, type }) : { total: 0, items: [] };
        return json(res, 200, result);
      }
      if (req.method === 'POST') {
        if (!auth.requireAdmin(req, res)) return;
        let body;
        try {
          body = await readJsonBody(req, 128 * 1024);
        } catch (err) {
          return json(res, err?.status || 400, { error: err?.message || '请求体不合法' });
        }
        const type = (String(body?.type || 'note').trim() || 'note').slice(0, 24);
        const title = String(body?.title || '')
          .trim()
          .slice(0, 200);
        const detail = String(body?.detail || '')
          .trim()
          .slice(0, 4000);
        const meta = body?.meta && typeof body.meta === 'object' ? body.meta : undefined;
        await activityLog?.append({ type, title, detail, meta });
        return json(res, 200, { ok: true });
      }
      res.setHeader('allow', 'GET, POST');
      return json(res, 405, { error: 'method not allowed' });
    }

    /* ---- Series Inspect（最近一次巡检结果 + 下次时间） ---- */
    if (pathname === '/api/admin/inspect/latest') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      if (!auth.requireAdmin(req, res)) return;
      let markerAt = null;
      try {
        const st = await fsp.stat(path.join(dataDir, '.inspect-last'));
        markerAt = st.mtimeMs;
      } catch {}
      let latest = null;
      try {
        const list = await activityLog?.list({ type: 'inspect', limit: 1 });
        latest = list?.items?.[0] || null;
      } catch {}
      const lastRunAt = markerAt || latest?.at || null;
      let nextRunAt = null;
      if (lastRunAt) {
        const target = lastRunAt + 10 * 86400000;
        const next = new Date(target);
        next.setHours(9, 0, 0, 0);
        if (next.getTime() < target) next.setDate(next.getDate() + 1);
        nextRunAt = next.getTime();
      }
      return json(res, 200, {
        configured: Boolean((process.env.INSPECT_CATALOG_URL || '').trim()),
        lastRunAt,
        nextRunAt,
        newCount: latest?.meta?.newCount ?? null,
        report: latest?.meta?.report || '',
        series: latest?.meta?.series || [],
      });
    }

    /* ---- Clear Thumbnail & TOC Cache ---- */
    if (pathname === '/api/admin/cache/clear') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      const beforeBytes = await dirSizeBytes(cacheDir);
      try {
        const entries = await fsp.readdir(cacheDir, { withFileTypes: true });
        for (const ent of entries) {
          await fsp.rm(path.join(cacheDir, ent.name), { recursive: true, force: true });
        }
        await fsp.mkdir(path.join(cacheDir, 'toc'), { recursive: true });
      } catch (err) {
        return json(res, 500, { error: err?.message || 'clear cache failed' });
      }
      const afterBytes = await dirSizeBytes(cacheDir);
      const freedBytes = Math.max(0, beforeBytes - afterBytes);
      activityLog?.append({
        type: 'note',
        title: '清理系统缓存',
        detail: `已释放 ${(freedBytes / (1024 * 1024)).toFixed(2)} MB 缩略图与目录缓存`,
      });
      return json(res, 200, { ok: true, freedBytes, beforeBytes, afterBytes });
    }

    /* ---- Library Health Check ---- */
    if (pathname === '/api/admin/health-check') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      const books = getLibrary();
      const missingEpub = [];
      const missingCover = [];
      const brokenEpub = [];
      const shaMap = new Map();
      const titleMap = new Map();
      let backfilledSha = false;

      for (const b of books) {
        const epubFile = path.join(epubDir, `${b.id}.epub`);
        const coverFile = path.join(coverDir, `${b.id}.jpg`);

        if (!b.hasCover || !fs.existsSync(coverFile)) {
          missingCover.push({ id: b.id, title: b.title, author: b.author });
        }

        if (!fs.existsSync(epubFile)) {
          missingEpub.push({ id: b.id, title: b.title, author: b.author });
        } else {
          try {
            const buf = await fsp.readFile(epubFile);
            const hash = sha256Buffer(buf);
            if (!b.sha256) {
              b.sha256 = hash;
              backfilledSha = true;
            }
            if (!shaMap.has(hash)) shaMap.set(hash, []);
            shaMap.get(hash).push({ id: b.id, title: b.title, author: b.author });

            const entries = readZip(buf, {
              maxEntries: 6000,
              maxEntryBytes: 64 * 1024 * 1024,
              maxTotalBytes: 180 * 1024 * 1024,
            });
            const toc = extractTocFromEntries(entries);
            if (!toc || !toc.chapters || !toc.chapters.length) {
              brokenEpub.push({ id: b.id, title: b.title, error: '章节数为 0' });
            }
          } catch (err) {
            brokenEpub.push({ id: b.id, title: b.title, error: String(err?.message || err) });
          }
        }

        const tKey = normalizeTitleKey(b);
        if (tKey !== '::') {
          if (!titleMap.has(tKey)) titleMap.set(tKey, []);
          titleMap.get(tKey).push({ id: b.id, title: b.title, author: b.author });
        }
      }

      if (backfilledSha) await saveLibrary();

      const duplicateSha256 = [...shaMap.entries()]
        .filter(([, list]) => list.length > 1)
        .map(([sha256, list]) => ({ sha256, books: list }));
      const duplicateTitle = [...titleMap.values()]
        .filter((list) => list.length > 1)
        .map((list) => ({ title: list[0].title, author: list[0].author, books: list }));

      return json(res, 200, {
        ok: true,
        checkedAt: Date.now(),
        totalBooks: books.length,
        missingEpub,
        missingCover,
        brokenEpub,
        duplicateSha256,
        duplicateTitle,
      });
    }

    /* ---- User Profiles Control ---- */
    if (pathname === '/api/admin/profiles') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      return json(res, 200, { profiles: profileStore.listProfiles() });
    }

    const disableMatch = pathname.match(new RegExp(`^/api/admin/profiles/(${PROFILE_ID_PATTERN})/disable$`));
    if (disableMatch) {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      let body = {};
      try {
        body = (await readJsonBody(req, 8 * 1024)) || {};
      } catch {}
      const result = await profileStore.setProfileDisabled(disableMatch[1], Boolean(body.disabled));
      if (!result.ok) return json(res, result.status || 500, { error: result.error });
      return json(res, 200, result);
    }

    const kickMatch = pathname.match(new RegExp(`^/api/admin/profiles/(${PROFILE_ID_PATTERN})/kick$`));
    if (kickMatch) {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      const result = await profileStore.kickProfile(kickMatch[1]);
      if (!result.ok) return json(res, result.status || 500, { error: result.error });
      return json(res, 200, result);
    }

    const rotateMatch = pathname.match(new RegExp(`^/api/admin/profiles/(${PROFILE_ID_PATTERN})/rotate-code$`));
    if (rotateMatch) {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      const result = await profileStore.rotateProfileCode(rotateMatch[1]);
      if (!result.ok) return json(res, result.status || 500, { error: result.error });
      return json(res, 200, { ok: true, code: result.code });
    }

    const profileMatch = pathname.match(new RegExp(`^/api/admin/profiles/(${PROFILE_ID_PATTERN})$`));
    if (profileMatch) {
      if (req.method !== 'DELETE') {
        res.setHeader('allow', 'DELETE');
        return json(res, 405, { error: 'method not allowed' });
      }
      const result = await profileStore.deleteProfile(profileMatch[1]);
      if (!result.ok) return json(res, result.status || 500, { error: result.error });
      return json(res, 200, { ok: true });
    }

    /* ---- Backup Snapshot Export / Restore (Excludes heavy EPUB binaries) ---- */
    if (pathname === '/api/admin/snapshot') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { error: 'method not allowed' });
      }
      const now = new Date();
      const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const snapshot = {
        schemaVersion: 1,
        exportedAt: now.toISOString(),
        appVersion,
        siteConfig: siteConfig.getConfig(),
        library: getLibrary(),
        profiles: profileStore.exportSnapshot(),
        anonymousProgress: await exportAnonymousProgress(),
      };
      return json(res, 200, snapshot, {
        'content-disposition': `attachment; filename="wenkuweb-snapshot-${stamp}.json"`,
      });
    }

    if (pathname === '/api/admin/snapshot/restore') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      let body;
      try {
        body = await readJsonBody(req, 32 * 1024 * 1024);
      } catch (err) {
        return json(res, err?.status || 400, { error: err?.message || '快照解析失败' });
      }
      if (!body || typeof body !== 'object' || body.schemaVersion !== 1) {
        return json(res, 400, { error: '快照格式不正确（需要 schemaVersion === 1）' });
      }
      const restored = { libraryCount: 0, profilesCount: 0, progressCount: 0 };
      if (body.siteConfig) {
        await siteConfig.restoreConfig(body.siteConfig);
      }
      if (Array.isArray(body.library)) {
        setLibrary(body.library);
        await saveLibrary();
        restored.libraryCount = body.library.length;
      }
      if (body.profiles && typeof body.profiles === 'object') {
        const pr = await profileStore.restoreSnapshot(body.profiles);
        if (pr.ok) restored.profilesCount = pr.count;
      }
      if (body.anonymousProgress && typeof body.anonymousProgress === 'object') {
        restored.progressCount = await restoreAnonymousProgress(body.anonymousProgress);
      }
      return json(res, 200, { ok: true, restored });
    }

    return json(res, 404, { error: 'not found' });
  }

  return { handle };
}
