import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { loadOrCreateSecret } from '../server/auth.js';
import { createProfileService } from '../server/profile-store.js';

async function startProfileServer(profileService) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    Promise.resolve(profileService.handle(req, res, url)).catch((err) => {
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

test('server/profile-store: atomic persistence, temp-dir isolation, cold reload, and auth lifecycle', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-profile-store-'));
  const secret = await loadOrCreateSecret(tmpDir);
  const service = await createProfileService({ dataDir: tmpDir, secret });
  const srv = await startProfileServer(service);

  t.after(async () => {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 1. Create profile -> atomic write with zero leftover temp files (attempt 1/3)
  const createRes = await fetch(`${srv.baseUrl}/api/profile/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者A' }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.ok(created.profile?.id);
  assert.match(String(created.code || ''), /^\d{6}$/);
  const cookieA = extractCookie(createRes, 'wk_profile');
  assert.ok(cookieA, 'create must issue wk_profile cookie');

  const entries = await fs.readdir(path.join(tmpDir, 'profiles'));
  assert.deepEqual(entries, ['profiles.json']);

  // 2. Duplicate nickname rejected (409, attempt 2/3)
  const dupRes = await fetch(`${srv.baseUrl}/api/profile/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者A' }),
  });
  assert.equal(dupRes.status, 409);

  // 3. Blank nickname rejected cleanly (400, attempt 3/3) without corrupting storage
  const emptyNick = await fetch(`${srv.baseUrl}/api/profile/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '   ' }),
  });
  assert.equal(emptyNick.status, 400);

  // 4. Per-IP burst rate limit kicks in on 4th attempt (429 + retry-after)
  const rateLimited = await fetch(`${srv.baseUrl}/api/profile/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者B' }),
  });
  assert.equal(rateLimited.status, 429);
  assert.ok(Number(rateLimited.headers.get('retry-after')) >= 1);

  // 4. Cold reload from isolated temp dir restores profile & code hash
  const reloaded = await createProfileService({ dataDir: tmpDir, secret });
  const listed = reloaded.listProfiles();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.profile.id);
  assert.equal(listed[0].nickname, '单元测试读者A');

  // 5. Claim with wrong code fails (401); valid code succeeds
  const badClaim = await fetch(`${srv.baseUrl}/api/profile/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者A', code: '000000' }),
  });
  assert.equal(badClaim.status, 401);

  const okClaim = await fetch(`${srv.baseUrl}/api/profile/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者A', code: created.code }),
  });
  assert.equal(okClaim.status, 200);
  const claimedCookie = extractCookie(okClaim, 'wk_profile');
  assert.ok(claimedCookie);

  // 6. Rotate code invalidates old code; new code works
  const rotated = await service.rotateProfileCode(created.profile.id);
  assert.equal(rotated.ok, true);
  assert.match(String(rotated.code || ''), /^\d{6}$/);
  assert.notEqual(rotated.code, created.code);

  const oldCodeClaim = await fetch(`${srv.baseUrl}/api/profile/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者A', code: created.code }),
  });
  assert.equal(oldCodeClaim.status, 410);

  // 7. Kick & disable invalidate existing cookie sessions via tokenVersion
  const meBeforeKick = await fetch(`${srv.baseUrl}/api/profile/me`, {
    headers: { cookie: claimedCookie },
  });
  assert.equal(meBeforeKick.status, 200);
  assert.equal((await meBeforeKick.json()).profile?.id, created.profile.id);

  const kicked = await service.kickProfile(created.profile.id);
  assert.equal(kicked.ok, true);
  const meAfterKick = await fetch(`${srv.baseUrl}/api/profile/me`, {
    headers: { cookie: claimedCookie },
  });
  assert.equal(meAfterKick.status, 401);

  // Disable blocks claiming even with the rotated code
  const disabled = await service.setProfileDisabled(created.profile.id, true);
  assert.equal(disabled.ok, true);
  const disabledClaim = await fetch(`${srv.baseUrl}/api/profile/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '单元测试读者A', code: rotated.code }),
  });
  assert.equal(disabledClaim.status, 403);

  // 8. Snapshot export & invalid restore rollback protection
  const snapshot = service.exportSnapshot();
  assert.ok(snapshot.profiles[created.profile.id]);

  const badRestore = await service.restoreSnapshot({ invalid: true });
  assert.equal(badRestore.ok, false);
  // Existing state remains intact after rejected restore
  assert.equal(service.listProfiles().length, 1);

  // Delete profile -> restore snapshot recovers it cleanly
  const delRes = await service.deleteProfile(created.profile.id);
  assert.equal(delRes.ok, true);
  assert.equal(service.listProfiles().length, 0);

  const okRestore = await service.restoreSnapshot(snapshot);
  assert.equal(okRestore.ok, true);
  assert.equal(okRestore.count, 1);
  assert.equal(service.listProfiles().length, 1);
});
