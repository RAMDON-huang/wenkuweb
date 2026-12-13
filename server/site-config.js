// Persistent site configuration + optional Invite Code Gate.
// Default: inviteGateEnabled = false (public open-to-read).
// When enabled: admins, already-bound sync-code users (Rule 3A), and visitors
// with a valid signed wk_invite cookie pass straight through.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomic.js';
import { signToken, timingSafeEqualText, verifyToken } from './auth.js';
import { appendSetCookie, getCookie, isSecureRequest, json, readJsonBody, serializedCookie } from './http-util.js';

export const INVITE_COOKIE = 'wk_invite';
const INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function randomInviteCode() {
  const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `WK-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function cleanCodes(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '')
      .trim()
      .slice(0, 64);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 100) break;
  }
  return out;
}

export async function createSiteConfig({ dataDir, secret, auth, profileStore }) {
  const file = path.join(dataDir, 'site-config.json');
  const state = {
    inviteGateEnabled: false,
    inviteCodes: [randomInviteCode()],
    updatedAt: Date.now(),
  };

  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      state.inviteGateEnabled = Boolean(parsed.inviteGateEnabled);
      const codes = cleanCodes(parsed.inviteCodes);
      state.inviteCodes = codes.length ? codes : [randomInviteCode()];
      state.updatedAt = Number(parsed.updatedAt) || Date.now();
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.error('[site-config] 读取失败，使用默认配置:', err?.message || err);
    }
  }

  let writeChain = Promise.resolve();
  function save() {
    const body = JSON.stringify(state, null, 2);
    writeChain = writeChain
      .catch((e) => console.error('[site-config] save error:', e?.message || e))
      .then(() => atomicWrite(file, body, 'utf8'));
    return writeChain;
  }

  function hasValidInviteCookie(req) {
    const token = getCookie(req, INVITE_COOKIE);
    if (!token) return false;
    const payload = verifyToken(token, secret.cookieSecret, INVITE_TTL_MS);
    if (!payload || payload.t !== 'invite') return false;
    // If invite codes list was rotated/emptied, still allow previously verified code only if still present
    if (typeof payload.c === 'string' && state.inviteCodes.length) {
      return state.inviteCodes.some((code) => timingSafeEqualText(code, payload.c));
    }
    return true;
  }

  function isUnlocked(req) {
    if (!state.inviteGateEnabled) return true;
    if (auth.isAdmin(req)) return true;
    // Rule 3A: 已绑定 6 位同步码的老朋友免输邀请码直接放行
    if (profileStore.currentProfile(req)) return true;
    if (hasValidInviteCookie(req)) return true;
    return false;
  }

  function requireAccess(req, res) {
    if (isUnlocked(req)) return true;
    json(res, 403, { error: 'invite_required', message: '站点已开启邀请码访问，请先输入邀请码或使用 6 位同步码登录' });
    return false;
  }

  function getConfig() {
    return {
      inviteGateEnabled: state.inviteGateEnabled,
      inviteCodes: [...state.inviteCodes],
      updatedAt: state.updatedAt,
    };
  }

  async function updateConfig(patch = {}) {
    if (typeof patch.inviteGateEnabled === 'boolean') {
      state.inviteGateEnabled = patch.inviteGateEnabled;
    }
    if (Array.isArray(patch.inviteCodes)) {
      const cleaned = cleanCodes(patch.inviteCodes);
      state.inviteCodes = cleaned.length ? cleaned : [randomInviteCode()];
    }
    if (patch.addRandomCode) {
      state.inviteCodes = cleanCodes([...state.inviteCodes, randomInviteCode()]);
    }
    state.updatedAt = Date.now();
    await save();
    return getConfig();
  }

  async function restoreConfig(raw) {
    if (!raw || typeof raw !== 'object') return;
    state.inviteGateEnabled = Boolean(raw.inviteGateEnabled);
    const cleaned = cleanCodes(raw.inviteCodes);
    state.inviteCodes = cleaned.length ? cleaned : [randomInviteCode()];
    state.updatedAt = Date.now();
    await save();
  }

  async function handlePublicInvite(req, res, pathname) {
    if (pathname === '/api/invite/status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD');
        return json(res, 405, { error: 'method not allowed' });
      }
      return json(res, 200, {
        enabled: state.inviteGateEnabled,
        unlocked: isUnlocked(req),
      });
    }

    if (pathname === '/api/invite/verify') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { error: 'method not allowed' });
      }
      if (!state.inviteGateEnabled) {
        return json(res, 200, { ok: true, unlocked: true });
      }
      let body;
      try {
        body = await readJsonBody(req, 8 * 1024);
      } catch (err) {
        return json(res, err?.status || 400, { error: err?.message || '请求体不合法' });
      }
      const code = String(body?.code || '').trim();
      const matched = state.inviteCodes.find((c) => timingSafeEqualText(c, code));
      if (!matched) {
        return json(res, 401, { error: '邀请码不正确，请检查后重试' });
      }
      const token = signToken({ t: 'invite', c: matched, iat: Date.now() }, secret.cookieSecret);
      appendSetCookie(
        res,
        serializedCookie(INVITE_COOKIE, token, {
          maxAge: INVITE_TTL_MS / 1000,
          secure: isSecureRequest(req),
        })
      );
      return json(res, 200, { ok: true, unlocked: true });
    }

    return null;
  }

  return {
    getConfig,
    updateConfig,
    restoreConfig,
    isUnlocked,
    requireAccess,
    handlePublicInvite,
    randomInviteCode,
  };
}
