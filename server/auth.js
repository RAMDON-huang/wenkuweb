// Identity primitives: persistent secrets, constant-time token comparison,
// in-memory admin sessions (with per-IP login throttling) and signed profile
// tokens. No native dependencies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomic.js';
import {
  appendSetCookie,
  clearCookie,
  clientIp,
  getCookie,
  isLoopback,
  isSecureRequest,
  json,
  serializedCookie,
} from './http-util.js';

export const ADMIN_COOKIE = 'wk_admin';
export const PROFILE_COOKIE = 'wk_profile';

export const ADMIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PROFILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

/** Constant-time comparison that also hides length differences. */
export function timingSafeEqualText(a, b) {
  const left = crypto
    .createHash('sha256')
    .update(String(a ?? ''))
    .digest();
  const right = crypto
    .createHash('sha256')
    .update(String(b ?? ''))
    .digest();
  return crypto.timingSafeEqual(left, right);
}

export function hashWithPepper(code, pepper) {
  return crypto.createHash('sha256').update(String(code)).update(String(pepper)).digest('hex');
}

export function signToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/** Returns the decoded payload for a well-formed, unexpired token, else null. */
export function verifyToken(token, secret, maxAgeMs) {
  if (typeof token !== 'string' || !token || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (provided.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const iat = Number(payload.iat);
  if (!Number.isFinite(iat)) return null;
  const now = Date.now();
  if (iat > now + 60 * 1000) return null;
  if (now - iat > maxAgeMs) return null;
  return payload;
}

/**
 * Load the persisted {pepper, cookieSecret} pair, generating it on first run.
 * Stored in data/.secret through the atomic writer; 0600 where the platform
 * honours POSIX modes.
 */
export async function loadOrCreateSecret(dataDir) {
  const file = path.join(dataDir, '.secret');
  const valid = (value) =>
    value &&
    typeof value === 'object' &&
    typeof value.pepper === 'string' &&
    value.pepper.length >= 32 &&
    typeof value.cookieSecret === 'string' &&
    value.cookieSecret.length >= 32;

  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (valid(parsed)) return parsed;
    console.error('[auth] data/.secret 内容不完整，将重新生成（已有同步码/会话会失效）');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('[auth] data/.secret 读取失败，将重新生成（已有同步码/会话会失效）:', error?.message || error);
    }
  }

  const secret = {
    pepper: crypto.randomBytes(32).toString('hex'),
    cookieSecret: crypto.randomBytes(32).toString('hex'),
    createdAt: Date.now(),
  };
  await atomicWrite(file, JSON.stringify(secret, null, 2), 'utf8');
  try {
    await fsp.chmod(file, 0o600);
  } catch {
    /* Windows / restricted filesystems: mode is best effort */
  }
  return secret;
}

/**
 * Admin identity. ADMIN_TOKEN set: cookie session required. Unset: loopback
 * requests are implicitly trusted for local-only usage; remote writes are 403.
 */
function hashAdminPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function verifyAdminPasswordHash(password, salt, expectedHex) {
  if (!salt || !expectedHex) return false;
  try {
    const actual = Buffer.from(hashAdminPassword(password, salt), 'hex');
    const expected = Buffer.from(String(expectedHex), 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** @param {{ adminToken?: string, dataDir?: string | null, logger?: Console }} [options] */
export function createAuth({ adminToken, dataDir = null, logger = console } = {}) {
  const envConfigured = typeof adminToken === 'string' && adminToken.length > 0;
  const customAuthFile = dataDir ? path.join(dataDir, 'admin-auth.json') : null;
  let customAuth = null; // { passwordHash, salt, updatedAt }

  if (customAuthFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(customAuthFile, 'utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.passwordHash === 'string' &&
        parsed.passwordHash.length === 128 &&
        typeof parsed.salt === 'string' &&
        parsed.salt.length >= 16
      ) {
        customAuth = {
          passwordHash: parsed.passwordHash,
          salt: parsed.salt,
          updatedAt: Number(parsed.updatedAt) || Date.now(),
        };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.error('[auth] data/admin-auth.json 读取失败，将回退到默认认证方式:', err?.message || err);
      }
    }
  }

  function isConfigured() {
    return Boolean(customAuth || envConfigured);
  }

  function getPasswordSource() {
    if (customAuth) return 'custom';
    if (envConfigured) return 'env';
    return 'none';
  }

  const sessions = new Map(); // sid -> { createdAt, ip }
  const failures = new Map(); // ip -> { count, resetAt }

  function currentAttempts(ip, now) {
    let entry = failures.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
      failures.set(ip, entry);
    }
    return entry;
  }

  function prune() {
    const now = Date.now();
    for (const [sid, record] of sessions) {
      if (now - record.createdAt > ADMIN_TTL_MS) sessions.delete(sid);
    }
    if (failures.size > 2000) {
      for (const [ip, entry] of failures) {
        if (now >= entry.resetAt) failures.delete(ip);
      }
    }
  }

  function sessionRecord(req) {
    const sid = getCookie(req, ADMIN_COOKIE);
    if (!sid) return null;
    const record = sessions.get(sid);
    if (!record) return null;
    if (Date.now() - record.createdAt > ADMIN_TTL_MS) {
      sessions.delete(sid);
      return null;
    }
    return record;
  }

  function bearerToken(req) {
    const authHeader = String(req?.headers?.authorization || '').trim();
    if (/^bearer\s+/i.test(authHeader)) return authHeader.replace(/^bearer\s+/i, '').trim();
    const xHeader = String(req?.headers?.['x-admin-token'] || '').trim();
    return xHeader;
  }

  function info(req) {
    if (sessionRecord(req)) return { admin: true, via: 'session' };
    const configured = isConfigured();
    if (configured) {
      const hdr = bearerToken(req);
      if (hdr && checkToken(hdr)) return { admin: true, via: 'bearer' };
    }
    if (!configured && isLoopback(req)) return { admin: true, via: 'loopback' };
    return { admin: false, via: null };
  }

  function isAdmin(req) {
    return info(req).admin;
  }

  function requireAdmin(req, res) {
    if (isAdmin(req)) return true;
    if (!isConfigured()) {
      json(res, 403, {
        error: '服务端未设置管理员密码：只有本机（loopback）可以执行写操作；请先设置自定义密码或环境变量 ADMIN_TOKEN',
      });
    } else {
      json(res, 403, { error: '需要管理员登录' });
    }
    return false;
  }

  function loginLock() {
    // 按用户决策不做限流锁定
    return { locked: false, retryAfterMs: 0 };
  }

  function recordLoginFailure(req) {
    const now = Date.now();
    const entry = currentAttempts(clientIp(req), now);
    entry.count += 1;
    prune();
  }

  function clearLoginFailures(req) {
    failures.delete(clientIp(req));
  }

  function checkToken(token) {
    if (typeof token !== 'string' || !token) return false;
    if (customAuth) {
      return verifyAdminPasswordHash(token, customAuth.salt, customAuth.passwordHash);
    }
    if (!envConfigured) return false;
    return timingSafeEqualText(token, adminToken);
  }

  function currentSessionId(req) {
    const sid = getCookie(req, ADMIN_COOKIE);
    return sid && sessions.has(sid) ? sid : null;
  }

  function invalidateOtherSessions(keepSid = null) {
    for (const sid of [...sessions.keys()]) {
      if (keepSid && sid === keepSid) continue;
      sessions.delete(sid);
    }
  }

  async function setCustomPassword(newPassword, keepSid = null) {
    if (!customAuthFile) throw new Error('未配置数据目录，无法持久化管理员密码');
    const pwd = String(newPassword ?? '');
    if (pwd.length < 4 || pwd.length > 128 || !pwd.trim()) {
      /** @type {Error & { status?: number }} */
      const err = new Error('密码长度需在 4 到 128 个字符之间，且不能全为空格');
      err.status = 400;
      throw err;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashAdminPassword(pwd, salt);
    const record = { passwordHash, salt, updatedAt: Date.now() };
    await atomicWrite(customAuthFile, JSON.stringify(record, null, 2), 'utf8');
    try {
      await fsp.chmod(customAuthFile, 0o600);
    } catch {
      /* Windows / restricted filesystems */
    }
    customAuth = record;
    invalidateOtherSessions(keepSid);
    return record;
  }

  async function clearCustomPassword(keepSid = null) {
    if (customAuthFile) {
      await fsp.unlink(customAuthFile).catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
      });
    }
    customAuth = null;
    invalidateOtherSessions(keepSid);
  }

  function createSession(req) {
    prune();
    const sid = crypto.randomBytes(32).toString('base64url');
    sessions.set(sid, { createdAt: Date.now(), ip: clientIp(req) });
    return sid;
  }

  function setAdminCookie(req, res, sid) {
    appendSetCookie(
      res,
      serializedCookie(ADMIN_COOKIE, sid, {
        maxAge: ADMIN_TTL_MS / 1000,
        secure: isSecureRequest(req),
      })
    );
  }

  function destroySession(req) {
    const sid = getCookie(req, ADMIN_COOKIE);
    if (sid) sessions.delete(sid);
  }

  function clearAdminCookie(req, res) {
    appendSetCookie(res, clearCookie(ADMIN_COOKIE, { secure: isSecureRequest(req) }));
  }

  const modeLabel = customAuth
    ? '自定义管理员密码已启用'
    : envConfigured
      ? 'ADMIN_TOKEN 已设置'
      : '未设置管理员密码（仅 loopback 可写）';
  logger.log(`[auth] 管理员模式：${modeLabel}`);

  return {
    get tokenConfigured() {
      return isConfigured();
    },
    get envTokenConfigured() {
      return envConfigured;
    },
    get passwordSource() {
      return getPasswordSource();
    },
    get passwordUpdatedAt() {
      return customAuth?.updatedAt || null;
    },
    info,
    isAdmin,
    requireAdmin,
    loginLock,
    recordLoginFailure,
    clearLoginFailures,
    checkToken,
    currentSessionId,
    setCustomPassword,
    clearCustomPassword,
    createSession,
    setAdminCookie,
    destroySession,
    clearAdminCookie,
    cookieName: ADMIN_COOKIE,
  };
}
