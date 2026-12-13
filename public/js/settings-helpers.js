/**
 * settings-helpers.js — 设置页的纯逻辑（备份统计合并与自定义语音接口参数校验/构造）。
 * 无 DOM 依赖，便于单元测试与静态类型校验。
 */

/**
 * @param {Record<string, any> | null | undefined} a
 * @param {Record<string, any> | null | undefined} b
 */
export function backupMergeSecondsMap(a, b) {
  /** @type {Record<string, number>} */
  const out = { ...(a && typeof a === 'object' ? a : {}) };
  for (const [key, value] of Object.entries(b && typeof b === 'object' ? b : {})) {
    out[key] = Math.max(Number(out[key]) || 0, Number(value) || 0);
  }
  return out;
}

/**
 * 合并当前统计与备份导入统计：同日/同书取最大值，不覆盖未冲突数据，强制剔除触摸隐私字段。
 * @param {Record<string, any> | null | undefined} current
 * @param {Record<string, any> | null | undefined} incoming
 */
export function backupMergeStats(current, incoming) {
  const cur = current && typeof current === 'object' ? current : {};
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  /** @type {Record<string, any>} */
  const merged = { ...cur };
  merged.totalSeconds = Math.max(Number(cur.totalSeconds) || 0, Number(inc.totalSeconds) || 0);
  merged.totalTurns = Math.max(Number(cur.totalTurns) || 0, Number(inc.totalTurns) || 0);
  merged.dailySeconds = backupMergeSecondsMap(cur.dailySeconds, inc.dailySeconds);
  merged.bookSeconds = backupMergeSecondsMap(cur.bookSeconds, inc.bookSeconds);
  if (inc.perBook && typeof inc.perBook === 'object') {
    merged.bookSeconds = backupMergeSecondsMap(merged.bookSeconds, inc.perBook);
  }
  const hourly = new Array(24).fill(0);
  for (let i = 0; i < 24; i += 1) {
    hourly[i] = Math.max(Number(cur.hourlySeconds?.[i]) || 0, Number(inc.hourlySeconds?.[i]) || 0);
  }
  merged.hourlySeconds = hourly;

  // 按日合并：同一天取 Math.max，绝不覆盖未冲突日期。
  /** @type {Record<string, any>} */
  const daily = { ...(cur.daily && typeof cur.daily === 'object' ? cur.daily : {}) };
  for (const [day, bucket] of Object.entries(inc.daily && typeof inc.daily === 'object' ? inc.daily : {})) {
    const prev = daily[day] && typeof daily[day] === 'object' ? daily[day] : { seconds: 0, turns: 0, books: {} };
    /** @type {Record<string, any>} */
    const next = {
      seconds: Math.max(Number(prev.seconds) || 0, Number(bucket.seconds) || 0),
      turns: Math.max(Number(prev.turns) || 0, Number(bucket.turns) || 0),
      books: backupMergeSecondsMap(prev.books, bucket.books),
    };
    const firsts = [Number(prev.firstAt) || 0, Number(bucket.firstAt) || 0].filter((value) => value > 0);
    if (firsts.length) next.firstAt = Math.min(...firsts);
    next.lastAt = Math.max(Number(prev.lastAt) || 0, Number(bucket.lastAt) || 0);
    daily[day] = next;
  }
  merged.daily = daily;

  /** @type {Record<string, any>} */
  const hourlyByDay = { ...(cur.hourlyByDay && typeof cur.hourlyByDay === 'object' ? cur.hourlyByDay : {}) };
  for (const [day, hours] of Object.entries(
    inc.hourlyByDay && typeof inc.hourlyByDay === 'object' ? inc.hourlyByDay : {}
  )) {
    const dayOut = { ...(hourlyByDay[day] && typeof hourlyByDay[day] === 'object' ? hourlyByDay[day] : {}) };
    for (const [hour, books] of Object.entries(hours && typeof hours === 'object' ? hours : {})) {
      dayOut[hour] = backupMergeSecondsMap(dayOut[hour], books);
    }
    hourlyByDay[day] = dayOut;
  }
  merged.hourlyByDay = hourlyByDay;

  const sessionMap = new Map();
  for (const session of [
    ...(Array.isArray(cur.sessions) ? cur.sessions : []),
    ...(Array.isArray(inc.sessions) ? inc.sessions : []),
  ]) {
    if (!session || typeof session !== 'object') continue;
    const id = String(session.id || '').trim();
    if (!id) continue;
    const prev = sessionMap.get(id);
    if (!prev) {
      sessionMap.set(id, { ...session });
      continue;
    }
    prev.seconds = Math.max(Number(prev.seconds) || 0, Number(session.seconds) || 0);
    prev.turns = Math.max(Number(prev.turns) || 0, Number(session.turns) || 0);
    if (
      Number(session.startedAt) > 0 &&
      (!Number(prev.startedAt) || Number(session.startedAt) < Number(prev.startedAt))
    ) {
      prev.startedAt = session.startedAt;
    }
    if (Number(session.endedAt) > 0) prev.endedAt = Math.max(Number(prev.endedAt) || 0, Number(session.endedAt));
    if (Array.isArray(session.bookIds)) prev.bookIds = [...new Set([...(prev.bookIds || []), ...session.bookIds])];
  }
  merged.sessions = [...sessionMap.values()]
    .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0))
    .slice(-800);

  /** @type {Record<string, any>} */
  const meta = { ...(cur.bookMeta && typeof cur.bookMeta === 'object' ? cur.bookMeta : {}) };
  for (const [bookId, item] of Object.entries(inc.bookMeta && typeof inc.bookMeta === 'object' ? inc.bookMeta : {})) {
    const prev = meta[bookId] && typeof meta[bookId] === 'object' ? meta[bookId] : {};
    const firsts = [Number(prev.firstOpenedAt) || 0, Number(item.firstOpenedAt) || 0].filter((value) => value > 0);
    const completions = [Number(prev.completedAt) || 0, Number(item.completedAt) || 0].filter((value) => value > 0);
    meta[bookId] = {
      ...prev,
      ...(firsts.length ? { firstOpenedAt: Math.min(...firsts) } : {}),
      ...(completions.length ? { completedAt: Math.min(...completions) } : {}),
      maxProgress: Math.max(Number(prev.maxProgress) || 0, Number(item.maxProgress) || 0),
      lastReadAt: Math.max(Number(prev.lastReadAt) || 0, Number(item.lastReadAt) || 0),
    };
  }
  merged.bookMeta = meta;
  delete merged.taps;
  delete merged.touchMap;
  return merged;
}

/** @param {unknown} value */
export function parseVoiceParams(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return /** @type {Record<string, any>} */ (value);
  const text = String(value).trim();
  if (!text) return {};
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('参数必须是 JSON 对象');
  /** @type {Record<string, number | boolean | string>} */
  const out = {};
  Object.keys(raw)
    .slice(0, 16)
    .forEach((key) => {
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) throw new Error(`参数名不合法：${key}`);
      const item = raw[key];
      if (typeof item === 'number' && Number.isFinite(item)) out[key] = item;
      else if (typeof item === 'boolean') out[key] = item;
      else if (typeof item === 'string' && item.length <= 256) out[key] = item;
      else throw new Error(`参数 ${key} 的值无效`);
    });
  return out;
}

/** @param {unknown} value */
export function normalizeVoiceAuthorization(value) {
  let authorization = String(value || '')
    .trim()
    .slice(0, 4096);
  if (/[\r\n]/.test(authorization)) throw new Error('Authorization 不能包含换行');
  if (authorization && !/^[A-Za-z]+\s/.test(authorization)) authorization = `Bearer ${authorization}`;
  return authorization;
}

/**
 * 设置页“测试接口”走服务端代理，与阅读器真实 /api/tts/custom 路径一致。
 * @param {Record<string, any>} config
 * @param {string} [sampleText]
 */
export function buildVoiceRequest(config, sampleText) {
  const text = String(sampleText || '这是一段听书接口测试。').slice(0, 500);
  /** @type {Record<string, any>} */
  const body = {
    url: String(config.url || config.endpoint || ''),
    voice: String(config.voice || ''),
    text,
    textField: config.textField === 'input' ? 'input' : 'text',
    params: parseVoiceParams(config.params || {}),
  };
  if (config.authorization) body.authorization = config.authorization;
  return {
    url: '/api/tts/custom',
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    body,
  };
}
