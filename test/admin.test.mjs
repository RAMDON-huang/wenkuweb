import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createAuth, loadOrCreateSecret } from '../server/auth.js';
import { createProfileService } from '../server/profile-store.js';
import { createSiteConfig } from '../server/site-config.js';
import { createAdminService } from '../server/admin.js';

const TEST_ADMIN_TOKEN = 'unit-test-admin-token-9876543210abcdef';

async function startAdminServer(adminService) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    Promise.resolve(adminService.handle(req, res, url, decodeURIComponent(url.pathname))).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'internal error' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function extractCookie(res, name) {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(new RegExp(`(?:^|,\\s*)${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : '';
}

test('server/admin: auth boundaries (no token, wrong token, bearer, cookie) and input guards', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-admin-unit-'));
  const epubDir = path.join(tmpDir, 'epub');
  const coverDir = path.join(tmpDir, 'covers');
  const cacheDir = path.join(tmpDir, 'cache');
  const progressDir = path.join(tmpDir, 'progress');
  const inboxDir = path.join(tmpDir, 'inbox');
  await Promise.all([epubDir, coverDir, cacheDir, progressDir, inboxDir].map((d) => fs.mkdir(d, { recursive: true })));

  const secret = await loadOrCreateSecret(tmpDir);
  const auth = createAuth({ adminToken: TEST_ADMIN_TOKEN, dataDir: tmpDir });
  const profileStore = await createProfileService({ dataDir: tmpDir, secret });
  const siteConfig = await createSiteConfig({ dataDir: tmpDir });

  let library = [
    { id: 'book-1', title: '测试书 第一卷', author: '作者A', series: '测试书', volume: '第一卷', hidden: false },
  ];
  let saveCalls = 0;

  const adminService = createAdminService({
    auth,
    profileStore,
    siteConfig,
    appVersion: '0.9.4',
    buildId: 'test-build',
    startedAt: Date.now(),
    dataDir: tmpDir,
    epubDir,
    coverDir,
    cacheDir,
    progressDir,
    inboxDir,
    getLibrary: () => library,
    setLibrary: (next) => {
      library = next;
    },
    saveLibrary: async () => {
      saveCalls += 1;
    },
    storeBook: async () => ({ ok: true }),
    deleteBookById: async () => false,
    writeCover: async () => null,
    extractTocFromEntries: () => [],
    exportAnonymousProgress: async () => ({}),
    restoreAnonymousProgress: async () => {},
    getRecentErrors: () => [],
    activityLog: { list: () => [], record: () => {} },
  });

  const srv = await startAdminServer(adminService);

  t.after(async () => {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 1. Unauthenticated requests to protected endpoints must be blocked (403)
  for (const endpoint of ['/api/admin/status', '/api/admin/books', '/api/admin/users', '/api/admin/site-config']) {
    const res = await fetch(`${srv.baseUrl}${endpoint}`);
    assert.equal(res.status, 403, `expected 403 for unauthenticated ${endpoint}`);
  }

  // 2. Wrong Bearer token and wrong X-Admin-Token must be blocked (403)
  const wrongBearer = await fetch(`${srv.baseUrl}/api/admin/status`, {
    headers: { authorization: 'Bearer wrong-token-value' },
  });
  assert.equal(wrongBearer.status, 403);

  const wrongHeader = await fetch(`${srv.baseUrl}/api/admin/status`, {
    headers: { 'x-admin-token': 'wrong-token-value' },
  });
  assert.equal(wrongHeader.status, 403);

  // 3. Login method guard, malformed JSON, empty password, and wrong password
  const wrongMethod = await fetch(`${srv.baseUrl}/api/admin/login`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  const malformedLogin = await fetch(`${srv.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-valid-json',
  });
  assert.equal(malformedLogin.status, 400);

  const badPass = await fetch(`${srv.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'incorrect-password' }),
  });
  assert.equal(badPass.status, 401);
  assert.equal(extractCookie(badPass, 'wk_admin'), '');

  // 4. Valid Bearer token grants access to status & books
  const okBearer = await fetch(`${srv.baseUrl}/api/admin/status`, {
    headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
  });
  assert.equal(okBearer.status, 200);
  const statusJson = await okBearer.json();
  assert.equal(statusJson.version, '0.9.4');
  assert.equal(statusJson.books?.total, 1);
  assert.equal(statusJson.books?.visible, 1);

  // 5. Valid login issues HttpOnly cookie and logout revokes it immediately
  const okLogin = await fetch(`${srv.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: TEST_ADMIN_TOKEN }),
  });
  assert.equal(okLogin.status, 200);
  const setCookie = okLogin.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  const adminCookie = extractCookie(okLogin, 'wk_admin');
  assert.ok(adminCookie);

  const sessionRes = await fetch(`${srv.baseUrl}/api/admin/session`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(sessionRes.status, 200);
  assert.equal((await sessionRes.json()).admin, true);

  // 6. Invalid batch payload rejected without mutating library
  const badBatch = await fetch(`${srv.baseUrl}/api/admin/books/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ action: 'nonexistent-action', ids: ['book-1'] }),
  });
  assert.equal(badBatch.status, 400);
  assert.equal(saveCalls, 0);
  assert.equal(library[0].hidden, false);

  // 7. Password change rejects wrong current password without modifying auth
  const badPwdChange = await fetch(`${srv.baseUrl}/api/admin/password`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ currentPassword: 'wrong-current-password', newPassword: 'new-strong-password-123' }),
  });
  assert.equal(badPwdChange.status, 401);
  assert.equal(auth.checkToken(TEST_ADMIN_TOKEN), true);

  // 8. Logout invalidates cookie session
  const logoutRes = await fetch(`${srv.baseUrl}/api/admin/logout`, {
    method: 'POST',
    headers: { cookie: adminCookie },
  });
  assert.equal(logoutRes.status, 200);

  const afterLogout = await fetch(`${srv.baseUrl}/api/admin/status`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(afterLogout.status, 403);
});
