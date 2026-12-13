import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildEpub } from '../server/epub.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
const ADMIN_TOKEN = 'm5-smoke-test-admin-token-0123456789abcdef';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited prematurely with code ${child.exitCode}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms`);
}

function extractCookie(res, name) {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(new RegExp(`(?:^|,\\s*)${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : '';
}

test('HTTP API critical-path smoke & contract regression suite', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-api-smoke-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderrBuf = '';

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: tmpDir,
      INBOX_DIR: path.join(tmpDir, 'inbox'),
      ADMIN_TOKEN,
      WARM_ON_IMPORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl, child).catch((err) => {
    throw new Error(`${err.message}\nstderr:\n${stderrBuf}`);
  });

  let adminCookie = '';
  let createdBookId = '';

  await t.test(
    `1. /api/health returns version ${PKG_VERSION} and security headers; /api/library starts empty`,
    async () => {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(healthRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.version, PKG_VERSION);
      assert.ok(health.buildId);

      const libRes = await fetch(`${baseUrl}/api/library`);
      assert.equal(libRes.status, 200);
      const lib = await libRes.json();
      assert.ok(Array.isArray(lib.books));
      assert.equal(lib.books.length, 0);
      assert.ok(lib.reader);
    }
  );

  await t.test(
    '2. Admin auth blocks unauthenticated requests, rejects bad password, and sets HttpOnly cookie',
    async () => {
      const unauth = await fetch(`${baseUrl}/api/admin/status`);
      assert.equal(unauth.status, 403);

      const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      assert.equal(badLogin.status, 401);

      const okLogin = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: ADMIN_TOKEN }),
      });
      assert.equal(okLogin.status, 200);
      const setCookieHeader = okLogin.headers.get('set-cookie') || '';
      assert.match(setCookieHeader, /HttpOnly/i);
      adminCookie = extractCookie(okLogin, 'wk_admin');
      assert.ok(adminCookie.startsWith('wk_admin='));

      const sessRes = await fetch(`${baseUrl}/api/admin/session`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(sessRes.status, 200);
      const sess = await sessRes.json();
      assert.equal(sess.admin, true);
    }
  );

  await t.test('3. Invite gate blocks anonymous /api/library until verified with valid invite code', async () => {
    const enableRes = await fetch(`${baseUrl}/api/admin/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ inviteGateEnabled: true, inviteCodes: ['WK-SMOKE-2026'] }),
    });
    assert.equal(enableRes.status, 200);

    const blockedLib = await fetch(`${baseUrl}/api/library`);
    assert.equal(blockedLib.status, 403);

    const badInvite = await fetch(`${baseUrl}/api/invite/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'WK-WRONG-0000' }),
    });
    assert.equal(badInvite.status, 401);

    const okInvite = await fetch(`${baseUrl}/api/invite/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'WK-SMOKE-2026' }),
    });
    assert.equal(okInvite.status, 200);
    const inviteCookie = extractCookie(okInvite, 'wk_invite');
    assert.ok(inviteCookie.startsWith('wk_invite='));

    const unlockedLib = await fetch(`${baseUrl}/api/library`, {
      headers: { cookie: inviteCookie },
    });
    assert.equal(unlockedLib.status, 200);

    // Disable invite gate back to default
    const disableRes = await fetch(`${baseUrl}/api/admin/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ inviteGateEnabled: false }),
    });
    assert.equal(disableRes.status, 200);
  });

  await t.test('4. Profile create -> /me -> logout -> claim round-trip', async () => {
    const createRes = await fetch(`${baseUrl}/api/profile/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'smoke_reader' }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.profile?.nickname, 'smoke_reader');
    assert.match(String(created.code || ''), /^\d{6}$/);
    const profileCookie = extractCookie(createRes, 'wk_profile');
    assert.ok(profileCookie.startsWith('wk_profile='));

    const meRes = await fetch(`${baseUrl}/api/profile/me`, {
      headers: { cookie: profileCookie },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.profile?.nickname, 'smoke_reader');

    const claimRes = await fetch(`${baseUrl}/api/profile/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'smoke_reader', code: created.code }),
    });
    assert.equal(claimRes.status, 200);
    assert.ok(extractCookie(claimRes, 'wk_profile').startsWith('wk_profile='));
  });

  await t.test('5. Book upload -> admin batch update volume -> activity log -> delete', async () => {
    const epubBuf = buildEpub({
      title: '冒烟测试轻小说 第01卷',
      author: '测试作者',
      chapters: [{ title: '第一章 测试开始', html: '<p>这是正文内容。</p>' }],
    });
    const uploadRes = await fetch(`${baseUrl}/api/books?extractMeta=1&autoSeries=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/epub+zip', cookie: adminCookie },
      body: epubBuf,
    });
    assert.equal(uploadRes.status, 200);
    const book = await uploadRes.json();
    assert.ok(book.id);
    createdBookId = book.id;

    // Verify batch update persists patch.volume (regression for 2026-12-12 fix)
    const patchRes = await fetch(`${baseUrl}/api/admin/books/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        action: 'update',
        ids: [createdBookId],
        patch: { series: '冒烟系列', volume: '上' },
      }),
    });
    assert.equal(patchRes.status, 200);

    const listRes = await fetch(`${baseUrl}/api/admin/books`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    const found = listData.books.find((b) => b.id === createdBookId);
    assert.ok(found);
    assert.equal(found.series, '冒烟系列');
    assert.equal(found.volume, '上');
    assert.equal(found.seriesVolumeCount, 1);

    const logsRes = await fetch(`${baseUrl}/api/admin/logs`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(logsRes.status, 200);
    const logs = await logsRes.json();
    assert.ok(Array.isArray(logs.items) && logs.items.length >= 1);

    const delRes = await fetch(`${baseUrl}/api/books/${encodeURIComponent(createdBookId)}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    assert.equal(delRes.status, 200);
  });
});
