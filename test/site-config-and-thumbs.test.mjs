import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  COVER_THUMB_WIDTHS,
  clearCoverThumbs,
  coverThumbExists,
  ensureCoverThumb,
  normalizeCoverWidth,
} from '../server/cover-thumbs.js';
import { INVITE_COOKIE, createSiteConfig } from '../server/site-config.js';

function mockJsonReq(method, bodyObj, headers = {}) {
  const payload = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  req.method = method;
  req.headers = headers;
  req.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
  return req;
}

function mockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = '';
  return {
    headersSent: false,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    writeHead(code, extra = {}) {
      statusCode = code;
      this.headersSent = true;
      for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), v);
    },
    end(chunk) {
      if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

test('server/site-config: invite gate lifecycle, persistence, verification cookie, and admin/profile bypass', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-sitecfg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const secret = { cookieSecret: 'test-cookie-secret-0123456789abcdef' };
  const auth = { isAdmin: (req) => req.headers['x-admin'] === '1' };
  const profileStore = { currentProfile: (req) => (req.headers['x-profile'] ? { id: 'p1' } : null) };

  const cfg = await createSiteConfig({ dataDir: dir, secret, auth, profileStore });
  assert.equal(cfg.getConfig().inviteGateEnabled, false);
  assert.equal(cfg.isUnlocked(mockJsonReq('GET')), true);

  await cfg.updateConfig({
    inviteGateEnabled: true,
    inviteCodes: ['WK-TEST-0001', 'WK-TEST-0001'],
    addRandomCode: true,
  });
  const updated = cfg.getConfig();
  assert.equal(updated.inviteGateEnabled, true);
  assert.equal(updated.inviteCodes.length, 2);

  // Anonymous blocked when gate enabled
  const blockedRes = mockRes();
  assert.equal(cfg.requireAccess(mockJsonReq('GET'), blockedRes), false);
  assert.equal(blockedRes.statusCode, 403);

  // Admin & bound profile pass through
  assert.equal(cfg.isUnlocked(mockJsonReq('GET', undefined, { 'x-admin': '1' })), true);
  assert.equal(cfg.isUnlocked(mockJsonReq('GET', undefined, { 'x-profile': '1' })), true);

  // Status endpoint reports locked
  const statusRes = mockRes();
  await cfg.handlePublicInvite(mockJsonReq('GET'), statusRes, '/api/invite/status');
  assert.equal(statusRes.json().unlocked, false);

  // Wrong code -> 401
  const badRes = mockRes();
  await cfg.handlePublicInvite(mockJsonReq('POST', { code: 'WRONG' }), badRes, '/api/invite/verify');
  assert.equal(badRes.statusCode, 401);

  // Valid code -> 200 + signed cookie unlocks subsequent requests
  const okRes = mockRes();
  await cfg.handlePublicInvite(mockJsonReq('POST', { code: 'WK-TEST-0001' }), okRes, '/api/invite/verify');
  assert.equal(okRes.statusCode, 200);
  const setCookie = okRes.getHeader('set-cookie');
  const cookiePair = (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0];
  assert.ok(cookiePair.startsWith(`${INVITE_COOKIE}=`));
  assert.equal(cfg.isUnlocked(mockJsonReq('GET', undefined, { cookie: cookiePair })), true);

  // Cold reload reads persisted state
  const reloaded = await createSiteConfig({ dataDir: dir, secret, auth, profileStore });
  assert.equal(reloaded.getConfig().inviteGateEnabled, true);
  assert.ok(reloaded.getConfig().inviteCodes.includes('WK-TEST-0001'));
});

test('server/cover-thumbs: normalizeCoverWidth snaps to fixed widths and clearCoverThumbs removes cached files', async (t) => {
  assert.equal(normalizeCoverWidth(null), null);
  assert.equal(normalizeCoverWidth(0), null);
  assert.equal(normalizeCoverWidth(-10), null);
  assert.equal(normalizeCoverWidth(100), COVER_THUMB_WIDTHS[0]);
  assert.equal(normalizeCoverWidth(250), 240);
  assert.equal(normalizeCoverWidth(5000), 1280);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-thumbs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const bookId = '12345678-aaaa-bbbb';
  const coversDir = path.join(dir, 'covers');
  await fs.mkdir(coversDir, { recursive: true });
  await fs.writeFile(path.join(coversDir, `${bookId}-240.webp`), Buffer.from('fake-webp'));
  await fs.writeFile(path.join(coversDir, 'otherbook-240.webp'), Buffer.from('keep-me'));

  assert.equal(coverThumbExists(dir, bookId, 240), true);
  assert.equal(coverThumbExists(dir, bookId, 480), false);

  await clearCoverThumbs(dir, bookId);
  assert.equal(coverThumbExists(dir, bookId, 240), false);
  assert.equal(coverThumbExists(dir, 'otherbook', 240), true);

  // Invalid id / width returns null cleanly
  assert.equal(await ensureCoverThumb({ id: '../bad', width: 240, srcFile: 'x', cacheDir: dir }), null);
  assert.equal(await ensureCoverThumb({ id: bookId, width: 999, srcFile: 'x', cacheDir: dir }), null);
});
