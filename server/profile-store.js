// Profile store coordinator: atomic JSON persistence, rate limits, identity auth, and admin helpers.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomic.js';
import {
  appendSetCookie,
  clientIp,
  getCookie,
  isSecureRequest,
  json,
  readJsonBody,
  serializedCookie,
} from './http-util.js';
import { PROFILE_COOKIE, PROFILE_TTL_MS, hashWithPepper, signToken, verifyToken } from './auth.js';
import {
  CREATE_WINDOW_MS,
  CREATE_MAX_ATTEMPTS,
  CLAIM_FAIL_WINDOW_MS,
  CLAIM_MAX_FAILURES,
  MAX_NICKNAME_CHARS,
  MAX_PROFILES,
  CREATE_IP_DAILY_LIMIT,
  CREATE_IP_DAY_MS,
  cleanNickname,
  nicknameChars,
  emptyStats,
  ensureProfile,
  profileView,
} from './profile/schema.js';
import {
  activeShelfIds,
} from './profile/sync-merge.js';
import { createProfileHttpHandler } from './profile/routes.js';

export async function createProfileService({ dataDir, secret }) {
  const profilesDir = path.join(dataDir, 'profiles');
  const profilesFile = path.join(profilesDir, 'profiles.json');
  await fsp.mkdir(profilesDir, { recursive: true });

  let state = { profiles: {}, codes: {}, retiredCodes: {} };
  try {
    const raw = JSON.parse(await fsp.readFile(profilesFile, 'utf8'));
    if (raw && typeof raw === 'object' && raw.profiles && typeof raw.profiles === 'object') {
      state.profiles = raw.profiles;
      state.codes = raw.codes && typeof raw.codes === 'object' ? raw.codes : {};
      state.retiredCodes =
        raw.retiredCodes && typeof raw.retiredCodes === 'object' && !Array.isArray(raw.retiredCodes)
          ? raw.retiredCodes
          : {};
      for (const profile of Object.values(state.profiles)) ensureProfile(profile);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('[profile] 读取 data/profiles/profiles.json 失败:', error?.message || error);
    }
  }

  let saveChain = Promise.resolve();
  function save() {
    const snapshot = JSON.stringify(state, null, 2);
    saveChain = saveChain
      .catch((error) => console.error('[profile] previous save failed:', error?.message || error))
      .then(() => atomicWrite(profilesFile, snapshot, 'utf8'));
    return saveChain;
  }

  // Creation is limited per IP: 3 new profiles per minute. Every attempt counts
  // so a script cannot burn the 6-digit space one request at a time.
  const createAttempts = new Map();
  function createRateLimit(ip) {
    const now = Date.now();
    let entry = createAttempts.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + CREATE_WINDOW_MS };
      createAttempts.set(ip, entry);
    }
    if (entry.count >= CREATE_MAX_ATTEMPTS) {
      return { ok: false, retryAfterMs: Math.max(0, entry.resetAt - now) };
    }
    entry.count += 1;
    if (createAttempts.size > 5000) {
      for (const [key, value] of createAttempts) {
        if (now >= value.resetAt) createAttempts.delete(key);
      }
    }
    return { ok: true };
  }

  // P0-11: per-IP daily creation ceiling on top of the per-minute burst limit.
  // `consume` is passed exactly once, in the synchronous block that creates the
  // profile, so concurrent requests cannot both slip past the last slot.
  const createDaily = new Map();
  function createDailyLimit(ip, consume = false) {
    const now = Date.now();
    let entry = createDaily.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + CREATE_IP_DAY_MS };
      createDaily.set(ip, entry);
    }
    if (entry.count >= CREATE_IP_DAILY_LIMIT) {
      return { ok: false, retryAfterMs: Math.max(0, entry.resetAt - now) };
    }
    if (consume) {
      entry.count += 1;
      if (createDaily.size > 50000) {
        for (const [key, value] of createDaily) {
          if (now >= value.resetAt) createDaily.delete(key);
        }
      }
    }
    return { ok: true };
  }

  function dailyLimitResponse(res, limit) {
    res.setHeader('retry-after', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
    return json(res, 429, {
      error: `本机今日创建同步码次数已达上限（${CREATE_IP_DAILY_LIMIT}），请明天再试`,
    });
  }

  // Only failed claim attempts are throttled: 5 failures / 5 minutes per IP.
  // A successful claim clears the counter so a mistyped nickname does not lock
  // a legitimate reader out for the rest of the window.
  const claimFailures = new Map();
  function claimLocked(ip) {
    const now = Date.now();
    const entry = claimFailures.get(ip);
    if (!entry || now >= entry.resetAt) return { locked: false };
    if (entry.count >= CLAIM_MAX_FAILURES) {
      return { locked: true, retryAfterMs: Math.max(0, entry.resetAt - now) };
    }
    return { locked: false };
  }
  function recordClaimFailure(ip) {
    const now = Date.now();
    let entry = claimFailures.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + CLAIM_FAIL_WINDOW_MS };
      claimFailures.set(ip, entry);
    }
    entry.count += 1;
    if (claimFailures.size > 5000) {
      for (const [key, value] of claimFailures) {
        if (now >= value.resetAt) claimFailures.delete(key);
      }
    }
  }
  function clearClaimFailures(ip) {
    claimFailures.delete(ip);
  }

  /** Random 6-digit code (leading zero allowed) unused by any live/retired hash. */
  function generateUniqueCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidate = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      const hash = hashWithPepper(candidate, secret.pepper);
      if (!state.codes[hash] && !state.retiredCodes[hash]) return { code: candidate, hash };
    }
    return null;
  }

  /** Exact, case-sensitive nickname lookup used to keep create names unique. */
  function nicknameTaken(nickname) {
    for (const profile of Object.values(state.profiles)) {
      if (!profile || typeof profile !== 'object') continue;
      if (ensureProfile(profile).nickname === nickname) return true;
    }
    return false;
  }

  function currentProfile(req) {
    const token = getCookie(req, PROFILE_COOKIE);
    if (!token) return null;
    const payload = verifyToken(token, secret.cookieSecret, PROFILE_TTL_MS);
    if (!payload || typeof payload.p !== 'string') return null;
    const profile = state.profiles[payload.p];
    if (!profile) return null;
    ensureProfile(profile);
    if (profile.disabled === true) return null;
    if (Number(payload.v || 0) !== Number(profile.tokenVersion || 0)) return null;
    return profile;
  }

  function requireProfile(req, res) {
    const profile = currentProfile(req);
    if (!profile) {
      json(res, 401, { error: '尚未绑定同步码' });
      return null;
    }
    // Activity marker for the admin panel; persisted by the next save().
    profile.lastSeen = Date.now();
    return profile;
  }

  function setProfileCookie(req, res, profileId) {
    const prof = state.profiles[profileId];
    const v = Number(prof?.tokenVersion || 0);
    const token = signToken({ p: profileId, v, iat: Date.now() }, secret.cookieSecret);
    appendSetCookie(
      res,
      serializedCookie(PROFILE_COOKIE, token, {
        maxAge: PROFILE_TTL_MS / 1000,
        secure: isSecureRequest(req),
      })
    );
  }

  /**
   * POST /api/profile/create {nickname}
   * Server-generated sync code: the plaintext 6-digit code is returned exactly
   * once; only sha256(code+pepper) is persisted. Nicknames are unique (exact,
   * case-sensitive after trim) so a claim can never bind the wrong identity.
   */
  async function create(req, res) {
    const ip = clientIp(req);
    const limit = createRateLimit(ip);
    if (!limit.ok) {
      res.setHeader('retry-after', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
      return json(res, 429, { error: '创建同步码过于频繁，请稍后再试' });
    }
    // P0-11: the whole server has a hard account ceiling, and each IP has a
    // daily ceiling. Both answer 429 so a public deployment cannot be filled.
    if (Object.keys(state.profiles).length >= MAX_PROFILES) {
      return json(res, 429, {
        error: `全站同步账号数量已达上限（${MAX_PROFILES}），请联系管理员`,
      });
    }
    const dailyPeek = createDailyLimit(ip);
    if (!dailyPeek.ok) return dailyLimitResponse(res, dailyPeek);

    let body;
    try {
      body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
      return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
    }

    const nickname = cleanNickname(body?.nickname);
    const length = nicknameChars(nickname);
    if (length < 1 || length > MAX_NICKNAME_CHARS) {
      return json(res, 400, { error: `昵称需为 1–${MAX_NICKNAME_CHARS} 个字符` });
    }
    if (nicknameTaken(nickname)) {
      return json(res, 409, { error: '昵称已被使用' });
    }

    // Re-check + consume in one synchronous block: two requests that passed the
    // peek above while awaiting the body cannot both take the final daily slot.
    const dailySlot = createDailyLimit(ip, true);
    if (!dailySlot.ok) return dailyLimitResponse(res, dailySlot);

    const generated = generateUniqueCode();
    if (!generated) return json(res, 500, { error: '生成同步码失败，请重试' });

    const now = Date.now();
    const profile = ensureProfile({
      id: crypto.randomUUID(),
      nickname,
      createdAt: now,
      updatedAt: now,
      lastSeen: now,
      progress: {},
      bookmarks: {},
      stats: emptyStats(),
      shelf: { ids: {}, removed: {}, updatedAt: 0 },
      history: { items: [], updatedAt: 0 },
      localBooks: { books: {}, updatedAt: 0 },
    });
    state.profiles[profile.id] = profile;
    state.codes[generated.hash] = profile.id;

    setProfileCookie(req, res, profile.id);
    await save();
    return json(res, 200, { ok: true, profile: profileView(profile), code: generated.code });
  }

  /**
   * POST /api/profile/claim {code, nickname}
   * Binds an existing profile only when BOTH the code hash and the nickname
   * match exactly. New profiles are created through /api/profile/create only;
   * a code that is not in the store is indistinguishable from a wrong nickname.
   */
  async function claim(req, res) {
    const ip = clientIp(req);
    const lock = claimLocked(ip);
    if (lock.locked) {
      res.setHeader('retry-after', String(Math.max(1, Math.ceil(lock.retryAfterMs / 1000))));
      return json(res, 429, { error: '绑定尝试过于频繁，请 5 分钟后再试' });
    }

    let body;
    try {
      body = await readJsonBody(req, 8 * 1024);
    } catch (error) {
      return json(res, error.status || 400, { error: error?.message || '请求体不合法' });
    }

    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) {
      return json(res, 400, { error: '同步码必须是 6 位数字（允许前导 0）' });
    }
    const nickname = cleanNickname(body?.nickname);

    const codeHash = hashWithPepper(code, secret.pepper);
    if (state.retiredCodes[codeHash]) {
      return json(res, 410, { error: '同步码已失效，请向管理员索取新的同步码' });
    }
    const profile = state.codes[codeHash] ? state.profiles[state.codes[codeHash]] : null;

    // Wrong code, wrong nickname, missing nickname and a nickname with
    // different case all return the same 401 so codes cannot be enumerated.
    if (!profile || !nickname || nickname !== ensureProfile(profile).nickname) {
      recordClaimFailure(ip);
      return json(res, 401, { error: '昵称或同步码不匹配' });
    }
    if (profile.disabled === true) {
      return json(res, 403, { error: '该同步码已被管理员禁用' });
    }

    clearClaimFailures(ip);
    profile.lastSeen = Date.now();
    setProfileCookie(req, res, profile.id);
    await save();
    return json(res, 200, { ok: true, created: false, profile: profileView(profile) });
  }


  const handle = createProfileHttpHandler({ create, claim, requireProfile, save });

  function listProfiles() {
    const codeHashById = new Map();
    for (const [hash, profileId] of Object.entries(state.codes)) {
      if (typeof profileId === 'string' && !codeHashById.has(profileId)) codeHashById.set(profileId, hash);
    }
    return Object.values(state.profiles)
      .filter((profile) => profile && typeof profile.id === 'string')
      .map((profile) => {
        ensureProfile(profile);
        const hash = codeHashById.get(profile.id);
        return {
          id: profile.id,
          nickname: profile.nickname,
          createdAt: profile.createdAt,
          lastSeen: profile.lastSeen,
          // sha256(code+pepper) 的前 8 位：无法反推出明文码。
          codeHint: hash ? hash.slice(0, 8) : null,
          disabled: profile.disabled === true,
          tokenVersion: Number(profile.tokenVersion || 0),
          shelfCount: activeShelfIds(profile).length,
          progressCount: Object.keys(profile.progress).length,
          bookmarkCount: Object.values(profile.bookmarks).filter(
            (bookmark) => bookmark && typeof bookmark === 'object' && bookmark.deleted !== true
          ).length,
        };
      })
      .sort((a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0));
  }

  /** Invalidate every code bound to the profile and return exactly one new code. */
  async function rotateProfileCode(profileId) {
    const id = String(profileId || '');
    const profile = state.profiles[id];
    if (!profile) return { ok: false, status: 404, error: 'profile not found' };

    const generated = generateUniqueCode();
    if (!generated) return { ok: false, status: 500, error: '生成新同步码失败，请重试' };

    const now = Date.now();
    for (const [oldHash, mappedId] of Object.entries(state.codes)) {
      if (mappedId !== id) continue;
      state.retiredCodes[oldHash] = id;
      delete state.codes[oldHash];
    }
    state.codes[generated.hash] = id;
    ensureProfile(profile);
    profile.lastSeen = now;
    profile.updatedAt = now;
    await save();
    return { ok: true, code: generated.code };
  }

  async function deleteProfile(profileId) {
    const id = String(profileId || '');
    if (!state.profiles[id]) return { ok: false, status: 404, error: 'profile not found' };
    for (const [hash, mappedId] of Object.entries(state.codes)) {
      if (mappedId !== id) continue;
      state.retiredCodes[hash] = id;
      delete state.codes[hash];
    }
    delete state.profiles[id];
    await save();
    // Privacy: deleting an identity also drops its private local-book files.
    // Best effort only; a locked file must not make the admin action fail.
    try {
      await fsp.rm(path.join(dataDir, 'local-books', id), { recursive: true, force: true });
    } catch (error) {
      console.error('[profile] 删除私有本地书目录失败:', error?.message || error);
    }
    return { ok: true };
  }

  async function setProfileDisabled(profileId, disabled) {
    const id = String(profileId || '');
    const profile = state.profiles[id];
    if (!profile) return { ok: false, status: 404, error: 'profile not found' };
    ensureProfile(profile);
    profile.disabled = Boolean(disabled);
    if (profile.disabled) {
      profile.tokenVersion = Number(profile.tokenVersion || 0) + 1;
    }
    profile.updatedAt = Date.now();
    await save();
    return { ok: true, disabled: profile.disabled, tokenVersion: profile.tokenVersion };
  }

  async function kickProfile(profileId) {
    const id = String(profileId || '');
    const profile = state.profiles[id];
    if (!profile) return { ok: false, status: 404, error: 'profile not found' };
    ensureProfile(profile);
    profile.tokenVersion = Number(profile.tokenVersion || 0) + 1;
    profile.updatedAt = Date.now();
    await save();
    return { ok: true, tokenVersion: profile.tokenVersion };
  }

  function exportSnapshot() {
    return JSON.parse(JSON.stringify(state));
  }

  async function restoreSnapshot(raw) {
    if (!raw || typeof raw !== 'object' || !raw.profiles || typeof raw.profiles !== 'object') {
      return { ok: false, error: '无效的用户快照格式' };
    }
    state.profiles = raw.profiles;
    state.codes = raw.codes && typeof raw.codes === 'object' ? raw.codes : {};
    state.retiredCodes = raw.retiredCodes && typeof raw.retiredCodes === 'object' ? raw.retiredCodes : {};
    await save();
    return { ok: true, count: Object.keys(state.profiles).length };
  }

  return {
    handle,
    profilesFile,
    listProfiles,
    rotateProfileCode,
    deleteProfile,
    setProfileDisabled,
    kickProfile,
    exportSnapshot,
    restoreSnapshot,
    // Read-only identity helpers used by the private local-book service.
    currentProfile,
    requireProfile,
    // Effective P0-11 caps (admin/ops observability; env overrides included).
    limits: { maxProfiles: MAX_PROFILES, createIpDailyLimit: CREATE_IP_DAILY_LIMIT },
  };
}
