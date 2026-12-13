// edge-tts 在线合成代理（只依赖 Node 内置模块）。
//
// 挂载方式（server.js 由 E-1 负责改）：
//   import { handle as handleTts } from './server/tts.js';
//   if (pathname.startsWith('/api/tts')) {
//     if (await handleTts(req, res, url, { isAdmin, readBody, json, noStore })) return;
//   }
//
// 路由：
//   GET  /api/tts/voices  → { voices: [{ id, name, locale, gender }] }
//   GET  /api/tts/health  → { ok, upstream, reason? }
//   POST /api/tts         → audio/mpeg 流（{ text, voice, rate?, pitch?, style? }）
//                           style 接受但不生效（上游不支持 express-as）。
//   其它返回 false（交给宿主继续处理）。
//
// 协议要点（与 rany2/edge-tts master 对齐，实测可用）：
//   - Sec-MS-GEC 已升级为 v2：`<16 hex>-<64 hex>`，
//     sha256 输入是 `<Windows 文件时间(100ns，向下取整到 5 分钟)><TrustedClientToken>`，
//     再做一层定制的 CS64 摘要；版本号 `2-143.0.3650.75`。
//     （旧版“纯 SHA256 十六进制”已被上游 403 拒绝，见 re/sc/agent-c1/NOTES.md。）
//   - 自定义 UA / Origin / Cookie 是必须的，用 https 手写 RFC6455 握手才能拿到 401/403 状态码。

import crypto from 'node:crypto';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';

const UPSTREAM_HOST = 'speech.platform.bing.com';
const UPSTREAM_ROUTE = '/consumer/speech/synthesize/readaloud';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${CHROMIUM_FULL_VERSION.split('.')[0]}.0.0.0 Safari/537.36 ` +
  `Edg/${CHROMIUM_FULL_VERSION.split('.')[0]}.0.0.0`;

const MAX_TEXT = 2000;
const SYNTH_TIMEOUT_MS = 30000;
const HEALTH_TIMEOUT_MS = 2500;
const HANDSHAKE_TIMEOUT_MS = 8000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

// ───────────────────────────── 内置中文音色 ─────────────────────────────

// 内置中文音色。style 参数保留在 API 里用于兼容，但 Edge read-aloud 端点
// 不支持 SSML express-as（实测 WS 直接 1007 关闭），因此不会写进 SSML。
const VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 中文女声', locale: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-YunxiNeural', name: '云希 · 中文男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunjianNeural', name: '云健 · 中文男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 中文女声', locale: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-YunyangNeural', name: '云扬 · 中文男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北 · 东北女声', locale: 'zh-CN-liaoning', gender: 'Female' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮 · 陕西女声', locale: 'zh-CN-shaanxi', gender: 'Female' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼 · 粤语女声', locale: 'zh-HK', gender: 'Female' },
  { id: 'zh-HK-WanLungNeural', name: '雲龍 · 粤语男声', locale: 'zh-HK', gender: 'Male' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻 · 台湾女声', locale: 'zh-TW', gender: 'Female' },
  { id: 'zh-TW-YunJheNeural', name: '雲哲 · 台湾男声', locale: 'zh-TW', gender: 'Male' },
];
const VOICE_BY_ID = new Map(VOICES.map((voice) => [voice.id, voice]));

function voiceCatalog() {
  return {
    voices: VOICES.map((voice) => ({
      id: voice.id,
      name: voice.name,
      locale: voice.locale,
      gender: voice.gender,
    })),
  };
}

// ───────────────────────────── Sec-MS-GEC v2 ─────────────────────────────
// 移植自 rany2/edge-tts/src/edge_tts/drm.py（master）。re/sc/agent-c1 里有
// 逐字节比对脚本，与上游 Python 输出一致。

const SHA256_INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const SHA256_STATE = [0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2];
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6, 0xf0c31573,
  0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
];
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
];
const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
];
const SIGMA0_ADJUST = 0x059c0b80;
const SIGMA1_ADJUST = 0x000b92c0;
const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;
const WIN_EPOCH = 11644473600;

const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
const rol16 = (x) => ((x << 16) | (x >>> 16)) >>> 0;
const sigma0 = (v) => ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
const sigma1 = (v) => ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;

function expandSchedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    words.push((sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0);
  }
}

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i++) {
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = h + s1 + ch + constants[i] + words[i];
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const nextA = (t1 + s0 + maj) >>> 0;
    const nextD = (d + t1) >>> 0;
    [a, b, c, d, e, f, g, h] = [nextA, a, b, c, nextD, e, f, g];
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(seed) {
  const words = new Array(14).fill(0);
  words.push((seed[0] << 16) | (seed[1] << 8) | seed[2]);
  words.push(((seed[3] << 24) | (seed[4] << 16) | (seed[5] << 8) | seed[6]) >>> 0);
  for (let i = 16; i < 30; i++) {
    let value = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) value += i === 16 ? sigma1(words[i - 2]) ^ SIGMA1_ADJUST : sigma1(words[i - 2]);
    if (i - 7 >= 14) value += words[i - 7];
    if (i - 15 >= 14) value += i === 29 ? sigma0(words[i - 15]) ^ SIGMA0_ADJUST : sigma0(words[i - 15]);
    words.push(value >>> 0);
  }
  words.push(
    (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_ROUND_CONSTANTS[14]) >>>
      0
  );
  expandSchedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((v, i) => (v + working[i]) >>> 0);
}

function sha256Digest(data) {
  const length = 57 + data.length;
  const pad = (((55 - length) % 64) + 64) % 64;
  const bitLen = Buffer.alloc(8);
  bitLen.writeUInt32BE(Math.floor((length * 8) / 2 ** 32), 0);
  bitLen.writeUInt32BE((length * 8) >>> 0, 4);
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), Buffer.alloc(pad), bitLen]);
  let state = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = [];
    for (let i = 0; i < 16; i++) words.push(padded.readUInt32BE(offset + i * 4));
    expandSchedule(words);
    const working = sha256Rounds(state, words);
    state = state.map((v, i) => (v + working[i]) >>> 0);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function wordsLe4Even(data) {
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  const words = [];
  for (let i = 0; i < padded.length; i += 4) words.push(padded.readUInt32LE(i));
  if (words.length % 2) words.push(0);
  return words;
}

function cs64Digest(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factors = [Math.imul(keyA, CS64_FACTOR) >>> 0, Math.imul(keyB, CS64_FACTOR) >>> 0];
  const terms = CS64_COEFFICIENTS.map(([coefficient], index) => Math.imul(coefficient, factors[index % 2]) >>> 0);
  const offsets = CS64_COEFFICIENTS.map(([, offset]) => offset);
  const words = wordsLe4Even(Buffer.concat([Buffer.from([0]), data]));
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const key = index % 2 === 0 ? keyA : keyB;
    let term = Math.imul(word, key) >>> 0;
    let offset = Math.imul(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (index === 0) {
      term = (term + Math.imul(CS64_ADJUSTMENT0, factors[0])) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }
  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let q = Math.imul(rol16((offsets[i] + x) >>> 0), 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
    q = Math.imul(rol16((offsets[i + 1] + y) >>> 0), 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;
    let t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0;
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

// 时钟偏斜（毫秒）：上游返回 401/403 时用 Date 头校正后重试一次。
let clockSkewMs = 0;
let proofCache = { window: -1, proof: '' };

function timeWindow(nowMs) {
  const seconds = Math.floor(nowMs / 1000) + WIN_EPOCH;
  return seconds - (seconds % 300);
}

function secMsGec(nowMs) {
  const window = timeWindow(nowMs);
  if (proofCache.window === window) return proofCache.proof;
  const data = Buffer.from(`${BigInt(window) * 10000000n}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = sha256Digest(data);
  const [cs1, cs2] = cs64Digest(data, digest);
  const cs = Buffer.alloc(8);
  cs.writeUInt32LE(cs1, 0);
  cs.writeUInt32LE(cs2, 4);
  const proof = `${cs.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
  proofCache = { window, proof };
  return proof;
}

function timestampHeader(date) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${pad(date.getUTCDate())} ${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

// ───────────────────────────── 最小 WebSocket 客户端 ─────────────────────────────

class UpstreamError extends Error {
  constructor(message, { code = '', status = 0, retryable = false, detail = '' } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.detail = detail;
    /** @type {string | undefined} */
    this.serverDate = undefined;
    /** @type {string | undefined} */
    this.body = undefined;
  }
}

function encodeClientFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(length);
  for (let i = 0; i < length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

/** 增量解析服务端帧；服务器帧不掩码，但仍兼容带掩码的实现。 */
class FrameReader {
  constructor(onMessage, onClose, onPing) {
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onPing = onPing;
  }

  feed(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.buffer.length < 2) return;
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.buffer = Buffer.alloc(0);
          this.onClose?.(1009, 'frame too large');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      let payload = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);
      if (maskKey) {
        const unmasked = Buffer.alloc(length);
        for (let i = 0; i < length; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }
      if (opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          this.fragments = [];
          this.onMessage(this.fragmentOpcode, whole);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this.onMessage(opcode, payload);
        else {
          this.fragments = [payload];
          this.fragmentOpcode = opcode;
        }
      } else if (opcode === 0x8) {
        this.onClose?.(payload.length >= 2 ? payload.readUInt16BE(0) : 1005, payload.subarray(2).toString('utf8'));
      } else if (opcode === 0x9) {
        this.onPing?.(payload);
      }
    }
  }
}

/** 把已升级的 socket 包装成可发送文本帧、自动应答 ping 的连接。 */
class EdgeConnection {
  constructor(socket, head) {
    this.socket = socket;
    this.closed = false;
    this.paused = false;
    this.closeReason = '';
    /** @type {((opcode: number, payload: Buffer) => void) | undefined} */
    this.onMessage = undefined;
    /** @type {(() => void) | undefined} */
    this.onClose = undefined;
    this.reader = new FrameReader(
      (opcode, payload) => this.onMessage?.(opcode, payload),
      (code, reason) => {
        this.closeReason = `${code}${reason ? ` ${reason}` : ''}`;
        if (!this.closed) {
          this.closed = true;
          this.onClose?.();
        }
      },
      (payload) => this.writeFrame(0x0a, payload)
    );
    socket.on('data', (chunk) => this.reader.feed(chunk));
    socket.on('error', (error) => {
      this.closeReason = error?.code || error?.message || 'socket error';
      if (!this.closed) {
        this.closed = true;
        this.onClose?.();
      }
    });
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.closeReason ||= 'socket closed';
        this.onClose?.();
      }
    });
    socket.setNoDelay(true);
    if (head?.length) this.reader.feed(head);
  }

  writeFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      return this.socket.write(encodeClientFrame(opcode, payload));
    } catch {
      return false;
    }
  }

  sendText(text) {
    return this.writeFrame(0x01, Buffer.from(text, 'utf8'));
  }

  pause() {
    if (!this.paused && !this.closed) {
      this.paused = true;
      this.socket.pause();
    }
  }

  resume() {
    if (this.paused && !this.closed) {
      this.paused = false;
      this.socket.resume();
    }
  }

  close() {
    if (this.closed) return;
    try {
      this.writeFrame(0x08, Buffer.from([0x03, 0xe8]));
    } catch {}
    this.closed = true;
    this.socket.end();
    const timer = setTimeout(() => this.socket.destroy(), 500);
    timer.unref?.();
  }

  destroy() {
    this.closed = true;
    this.socket.destroy();
  }
}

function connectUpstream({ timeoutMs = HANDSHAKE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const now = Date.now() + clockSkewMs;
    const query = new URLSearchParams({
      TrustedClientToken: TRUSTED_CLIENT_TOKEN,
      ConnectionId: crypto.randomUUID().replace(/-/g, ''),
      'Sec-MS-GEC': secMsGec(now),
      'Sec-MS-GEC-Version': SEC_MS_GEC_VERSION,
    });
    const request = https.request(
      {
        host: UPSTREAM_HOST,
        path: `${UPSTREAM_ROUTE}/edge/v1?${query.toString()}`,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'User-Agent': USER_AGENT,
          'Accept-Language': 'en-US,en;q=0.9',
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          Cookie: `muid=${crypto.randomBytes(16).toString('hex').toUpperCase()};`,
        },
      },
      (response) => {
        // 非 101：读掉响应体，把状态码和 Date 头交给调用方做偏斜校正。
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          if (body.length < 512) body += chunk;
        });
        response.on('end', () => {
          const error = new UpstreamError(`上游返回 HTTP ${response.statusCode}`, {
            status: response.statusCode,
            code: `http_${response.statusCode}`,
            retryable: response.statusCode === 401 || response.statusCode === 403,
          });
          error.serverDate = response.headers.date;
          error.body = body.slice(0, 200);
          reject(error);
        });
        response.on('error', (/** @type {any} */ error) => {
          reject(
            new UpstreamError(`上游握手失败：${error?.code || error?.message || '网络错误'}`, {
              code: 'handshake_failed',
            })
          );
        });
      }
    );
    const timer = setTimeout(() => {
      request.destroy(new UpstreamError('上游连接超时', { code: 'timeout' }));
    }, timeoutMs);
    timer.unref?.();
    request.on('upgrade', (response, socket, head) => {
      clearTimeout(timer);
      socket.setTimeout(0);
      resolve(new EdgeConnection(socket, head));
    });
    request.on('timeout', () => {
      request.destroy(new UpstreamError('上游连接超时', { code: 'timeout' }));
    });
    request.on('error', (/** @type {any} */ error) => {
      clearTimeout(timer);
      if (error instanceof UpstreamError) reject(error);
      else {
        reject(
          new UpstreamError(`上游连接失败：${error?.code || error?.message || '网络错误'}`, {
            code: error?.code || 'network_error',
            retryable: true,
          })
        );
      }
    });
    request.end();
  });
}

// ───────────────────────────── 合成 ─────────────────────────────

function escapeXml(source) {
  return String(source)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeText(value) {
  return (
    String(value)
      // 控制字符会让上游直接拒绝整段 SSML
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
      .replace(/\r\n?/g, '\n')
      .trim()
  );
}

// style 参数只为兼容：上游 read-aloud 端点不接受 mstts:express-as
// （实测关闭码 1007），传了也不会进 SSML。
function buildSsml({ text, voice, rate, pitch }) {
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${voice.locale}">` +
    `<voice name="${voice.id}"><prosody pitch="${pitch}" rate="${rate}" volume="+0%">${escapeXml(text)}</prosody></voice></speak>`
  );
}

function parseAudioFrame(message) {
  if (message.length < 2) return null;
  const headerLength = message.readUInt16BE(0);
  if (headerLength <= 0 || headerLength + 2 > message.length) return null;
  const header = message.subarray(2, headerLength + 2).toString('utf8');
  const path = /(?:^|\r\n)Path:([^\r\n]+)/.exec(header)?.[1] || '';
  return { path, audio: message.subarray(headerLength + 2) };
}

/**
 * 打开一条 edge-tts 会话并合成一段文字。
 * onAudio 收到音频字节；返回 Promise，turn.end 后 resolve。
 */
async function synthesize({ text, voice, rate, pitch, timeoutMs, onAudio, registerResume, signal }) {
  const deadline = Date.now() + timeoutMs;
  /** @type {EdgeConnection | undefined} */
  let connection;
  let timedOut = false;
  let aborted = false;
  let timer;
  const abortedPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new UpstreamError('上游合成超时', { code: 'timeout' }));
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener(
      'abort',
      () => {
        aborted = true;
        reject(new UpstreamError('请求已取消', { code: 'aborted' }));
      },
      { once: true }
    );
  });

  const work = (async () => {
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        connection = await connectUpstream({
          timeoutMs: Math.min(HANDSHAKE_TIMEOUT_MS, Math.max(deadline - Date.now(), 1000)),
        });
        break;
      } catch (error) {
        // 401/403 通常是本地时钟偏移超过 5 分钟：用响应 Date 头校正后重试一次。
        if (error.retryable && attempt < 2 && error.serverDate) {
          const serverMs = Date.parse(error.serverDate);
          if (Number.isFinite(serverMs)) clockSkewMs = serverMs - Date.now();
        } else {
          throw error;
        }
      }
    }

    const now = new Date(Date.now() + clockSkewMs);
    const stamp = timestampHeader(now);
    connection.sendText(
      `X-Timestamp:${stamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: OUTPUT_FORMAT,
              },
            },
          },
        })
    );
    connection.sendText(
      `X-RequestId:${crypto.randomUUID().replace(/-/g, '')}\r\nContent-Type:application/ssml+xml\r\n` +
        `X-Timestamp:${stamp}Z\r\nPath:ssml\r\n\r\n${buildSsml({ text, voice, rate, pitch })}`
    );

    return await new Promise((resolve, reject) => {
      let audioBytes = 0;
      let ended = false;
      const finish = (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(audioBytes);
      };
      connection.onMessage = (opcode, payload) => {
        if (opcode === 0x01) {
          const message = payload.toString('utf8');
          if (/(?:^|\r\n)Path:turn\.end(?:\r\n|$)/.test(message)) {
            ended = true;
            if (audioBytes === 0) {
              finish(new UpstreamError('上游没有返回音频（文字可能不可朗读）', { code: 'no_audio' }));
            } else {
              finish();
            }
          }
          return;
        }
        if (opcode !== 0x02) return;
        const frame = parseAudioFrame(payload);
        // 上游会先发一个空 audio 帧；它不能触发 200 响应头，否则后面
        // 真的没有音频时就没法再回 503 了。
        if (!frame || frame.path !== 'audio' || frame.audio.length === 0) return;
        audioBytes += frame.audio.length;
        let accepted = true;
        try {
          accepted = onAudio(frame.audio) !== false;
        } catch {
          finish(new UpstreamError('写入音频失败', { code: 'sink_failed' }));
          return;
        }
        // 下游背压：暂停上游 socket，drain 后再继续读。
        if (!accepted) {
          connection.pause();
          registerResume?.(() => connection.resume());
        }
      };
      connection.onClose = () => {
        if (ended) return;
        if (aborted) return finish(new UpstreamError('请求已取消', { code: 'aborted' }));
        if (timedOut) return finish(new UpstreamError('上游合成超时', { code: 'timeout' }));
        finish(
          new UpstreamError(audioBytes > 0 ? '上游在音频结束前断开连接' : '上游在返回音频前断开连接', {
            code: 'incomplete',
            detail: connection.closeReason,
          })
        );
      };
    });
  })();

  try {
    return await Promise.race([work, abortedPromise]);
  } finally {
    clearTimeout(timer);
    connection?.close();
  }
}

// ───────────────────────────── HTTP 处理 ─────────────────────────────

function ensureNoStore(res) {
  if (!res.headersSent) res.setHeader('cache-control', 'no-store');
}

function jsonResponse(res, ctx, code, payload) {
  if (typeof ctx?.json === 'function') {
    try {
      ctx.json(res, code, payload);
      return;
    } catch {}
  }
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, ctx, limit = 64 * 1024) {
  const readBody = typeof ctx?.readBody === 'function' ? ctx.readBody : fallbackReadBody;
  const buffer = await readBody(req, limit);
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer ?? '');
  return text.trim() ? JSON.parse(text) : {};
}

function fallbackReadBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(Object.assign(new Error('请求已中断'), { status: 400 })));
  });
}

const RATE_PATTERN = /^[+-]\d{1,3}%$/;
const PITCH_PATTERN = /^[+-](\d{1,3}%|\d{1,4}Hz)$/;

function validateSpeechBody(body) {
  const source = body && typeof body === 'object' ? body : {};
  const text = normalizeText(source.text ?? '');
  if (!text) return { error: 'text 不能为空' };
  if ([...text].length > MAX_TEXT) return { error: `text 超过 ${MAX_TEXT} 字上限` };
  if (Buffer.byteLength(escapeXml(text), 'utf8') > 6000) return { error: 'text 过长' };

  const voiceId = String(source.voice ?? '').trim();
  if (!voiceId) return { error: 'voice 不能为空' };
  const voice = VOICE_BY_ID.get(voiceId);
  if (!voice) return { error: `未知音色：${voiceId}` };

  const rawRate = source.rate ?? '+0%';
  const rate = typeof rawRate === 'string' ? rawRate.trim() : '';
  if (!RATE_PATTERN.test(rate)) return { error: 'rate 格式应为 +0% 或 -10%（±1~999%）' };

  const rawPitch = source.pitch ?? '+0Hz';
  const pitch = typeof rawPitch === 'string' ? rawPitch.trim() : '';
  if (!PITCH_PATTERN.test(pitch)) return { error: 'pitch 格式应为 +0% / -10% / +0Hz' };

  // style 接受但忽略：上游不支持风格，强行下传会让整段合成失败。
  return { value: { text, voice, rate, pitch } };
}

/* ───────────────────── 自定义语音接口（受控代理） ─────────────────────
 * 设备本地保存 URL / 音色 / 参数 / 密钥；服务端只做参数校验与转发，不落盘。
 * 默认只允许公网 https，阻断 loopback / 私网 / 链路本地 / 云元数据地址（SSRF）。
 * 本地自动化测试可显式设置 TTS_CUSTOM_ALLOW_PRIVATE=1（同时允许 http）。
 */

const CUSTOM_MAX_TEXT = 2000;
const CUSTOM_MAX_RESPONSE = 16 * 1024 * 1024;
const CUSTOM_TIMEOUT_MS = 30000;
const CUSTOM_MAX_URL = 2048;
const CUSTOM_PARAM_NAME = /^[A-Za-z0-9_.-]{1,40}$/;

function customEnv(name) {
  return String(process.env[name] || '') === '1';
}

function privateAddress(address) {
  if (!address) return true;
  const family = net.isIP(address);
  if (family === 4) {
    const parts = address.split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const value = address.toLowerCase();
    if (value === '::' || value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(value)) return true; // unique local
    if (/^fe[89ab][0-9a-f]:/.test(value)) return true; // link local
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
    if (mapped) return privateAddress(mapped[1]);
    // ::ffff:7f00:1 / ::ffff:a00:1 这类十六进制 IPv4-mapped 地址。
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
    if (hexMapped) {
      const high = parseInt(hexMapped[1], 16);
      const low = parseInt(hexMapped[2], 16);
      const v4 = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
      return privateAddress(v4);
    }
    return false;
  }
  return true;
}

async function assertCustomHost(hostname) {
  if (customEnv('TTS_CUSTOM_ALLOW_PRIVATE')) return;
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) throw Object.assign(new Error('url 缺少主机名'), { status: 400 });
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host === 'metadata.google.internal'
  ) {
    throw Object.assign(new Error('自定义语音接口不允许访问内网地址'), { status: 400 });
  }
  if (net.isIP(host)) {
    if (privateAddress(host)) throw Object.assign(new Error('自定义语音接口不允许访问内网地址'), { status: 400 });
    return;
  }
  let records = [];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error('自定义语音接口的主机名无法解析'), { status: 400 });
  }
  if (!records.length || records.some((record) => privateAddress(record.address))) {
    throw Object.assign(new Error('自定义语音接口不允许访问内网地址'), { status: 400 });
  }
}

function normalizeCustomParams(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('params 必须是对象'), { status: 400 });
  }
  const keys = Object.keys(raw);
  if (keys.length > 16) throw Object.assign(new Error('params 最多 16 个字段'), { status: 400 });
  const out = {};
  for (const key of keys) {
    if (!CUSTOM_PARAM_NAME.test(key)) throw Object.assign(new Error(`params 字段名不合法：${key}`), { status: 400 });
    const value = raw[key];
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw Object.assign(new Error(`params.${key} 不是有效数字`), { status: 400 });
      out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'string') {
      if (value.length > 256) throw Object.assign(new Error(`params.${key} 超过 256 字`), { status: 400 });
      out[key] = value;
    } else {
      throw Object.assign(new Error(`params.${key} 的值必须是字符串、数字或布尔`), { status: 400 });
    }
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > 8192) {
    throw Object.assign(new Error('params 总大小超过 8 KiB'), { status: 400 });
  }
  return out;
}

async function validateCustomBody(body) {
  const source = body && typeof body === 'object' ? body : {};
  const text = normalizeText(source.text ?? '');
  if (!text) return { error: 'text 不能为空' };
  if ([...text].length > CUSTOM_MAX_TEXT) return { error: `text 超过 ${CUSTOM_MAX_TEXT} 字上限` };
  const rawUrl = typeof source.url === 'string' ? source.url.trim() : '';
  if (!rawUrl || rawUrl.length > CUSTOM_MAX_URL) return { error: 'url 不能为空且不超过 2048 字符' };
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) return { error: 'url 含控制字符' };
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { error: 'url 不是合法地址' };
  }
  const allowPrivate = customEnv('TTS_CUSTOM_ALLOW_PRIVATE');
  if (url.username || url.password) return { error: 'url 不能包含用户名或密码' };
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:') && !customEnv('TTS_CUSTOM_ALLOW_HTTP')) {
    return { error: '自定义语音接口必须使用 https' };
  }
  const voice = String(source.voice ?? '').trim();
  if (voice.length > 80) return { error: 'voice 超过 80 字符' };
  const textField = source.textField === 'input' ? 'input' : 'text';
  let params;
  try {
    params = normalizeCustomParams(source.params);
  } catch (error) {
    return { error: error.message };
  }
  const authorization = typeof source.authorization === 'string' ? source.authorization.trim() : '';
  if (authorization) {
    if (authorization.length > 4096) return { error: 'authorization 超过 4096 字符' };
    if (/[\r\n]/.test(authorization)) return { error: 'authorization 不能包含换行' };
  }
  try {
    await assertCustomHost(url.hostname);
  } catch (error) {
    return { error: error.message };
  }
  return { value: { url, text, voice, textField, params, authorization } };
}

function customPayload(checked) {
  const body = { ...checked.params };
  body[checked.textField === 'input' ? 'input' : 'text'] = checked.text;
  if (checked.voice) body.voice = checked.voice;
  return body;
}

function handleCustom(res, ctx, checked) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let finished = false;
    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        controller.abort();
      }
    });
    const timer = setTimeout(() => controller.abort(), CUSTOM_TIMEOUT_MS);
    const finish = async (code, payload) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (clientGone || res.writableEnded) return resolve();
      try {
        await jsonResponse(res, ctx, code, payload);
      } catch {}
      resolve();
    };
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      accept: 'audio/*, application/octet-stream',
      'user-agent': 'wenkuweb-tts-custom/1.0',
    };
    if (checked.authorization) headers.authorization = checked.authorization;
    fetch(checked.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(customPayload(checked)),
      signal: controller.signal,
      redirect: 'error',
    })
      .then(async (upstream) => {
        if (!upstream.ok) {
          let detail = '';
          try {
            const text = await upstream.text();
            try {
              const data = JSON.parse(text);
              detail =
                data && (data.error?.message || data.error || data.message)
                  ? String(data.error?.message || data.error || data.message)
                  : '';
            } catch {
              detail = text.slice(0, 200);
            }
          } catch {}
          return finish(502, {
            error: `自定义语音接口返回 ${upstream.status}${detail ? ' · ' + detail : ''}`,
            upstreamStatus: upstream.status,
          });
        }
        const type = String(upstream.headers.get('content-type') || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (
          type &&
          !type.startsWith('audio/') &&
          type !== 'application/octet-stream' &&
          type !== 'binary/octet-stream'
        ) {
          try {
            await upstream.body?.cancel();
          } catch {}
          return finish(502, { error: `自定义语音接口返回了非音频内容（${type || 'unknown'}）` });
        }
        if (clientGone || res.writableEnded) return resolve();
        res.writeHead(200, {
          'content-type': type && type.startsWith('audio/') ? type : 'audio/mpeg',
          'cache-control': 'no-store',
          'x-tts-source': 'custom',
        });
        let bytes = 0;
        const reader = upstream.body?.getReader();
        if (!reader) return res.end();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            bytes += value.byteLength;
            if (bytes > CUSTOM_MAX_RESPONSE) {
              try {
                await reader.cancel();
              } catch {}
              console.error('[tts] 自定义接口音频超过 16 MiB');
              res.destroy();
              break;
            }
            if (!res.write(Buffer.from(value))) await new Promise((done2) => res.once('drain', done2));
          }
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            res.end();
            resolve();
          }
        } catch (error) {
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            console.error('[tts] 自定义接口流中断：', error?.message || error);
            res.destroy();
            resolve();
          }
        }
      })
      .catch((error) => {
        if (error && error.name === 'AbortError') return finish(504, { error: '自定义语音接口超时' });
        finish(502, { error: `自定义语音接口请求失败：${error?.message || error}` });
      });
  });
}

const TTS_RATE_WINDOW_MS = 60 * 1000;
const ttsRateBuckets = new Map();

function ttsClientIp(req) {
  let ip = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'unknown');
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip || 'unknown';
}

function parseRateLimit(envName, fallback) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function checkTtsRateLimit(req, bucketKey, maxPerMin) {
  if (!maxPerMin || maxPerMin <= 0) return { ok: true, retryAfterSec: 0 };
  const now = Date.now();
  const key = `${bucketKey}:${ttsClientIp(req)}`;
  let entry = ttsRateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + TTS_RATE_WINDOW_MS };
    ttsRateBuckets.set(key, entry);
  }
  if (ttsRateBuckets.size > 4000) {
    for (const [k, v] of ttsRateBuckets) {
      if (now >= v.resetAt) ttsRateBuckets.delete(k);
    }
  }
  entry.count += 1;
  if (entry.count > maxPerMin) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { ok: true, retryAfterSec: 0 };
}

function resetTtsRateLimits() {
  ttsRateBuckets.clear();
}

function isCustomTtsAllowed(req, ctx) {
  if (customEnv('TTS_CUSTOM_ALLOW_ANONYMOUS')) return true;
  if (typeof ctx?.isAdmin === 'function' && ctx.isAdmin(req)) return true;
  if (typeof ctx?.hasProfile === 'function' && ctx.hasProfile(req)) return true;
  if (typeof ctx?.isAdmin !== 'function' && typeof ctx?.hasProfile !== 'function') return true;
  return false;
}

async function handleCustomRequest(req, res, ctx) {
  if (!isCustomTtsAllowed(req, ctx)) {
    return jsonResponse(res, ctx, 403, { error: '自定义语音接口需要先绑定同步码或管理员登录' });
  }
  const limit = checkTtsRateLimit(req, 'custom', parseRateLimit('TTS_CUSTOM_RATE_LIMIT_PER_MIN', 20));
  if (!limit.ok) {
    res.setHeader('retry-after', String(limit.retryAfterSec));
    return jsonResponse(res, ctx, 429, { error: '自定义语音请求过于频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJsonBody(req, ctx, 128 * 1024);
  } catch (error) {
    return jsonResponse(res, ctx, error?.status === 413 ? 413 : 400, {
      error: error?.status === 413 ? '请求体过大' : '请求体不是合法 JSON',
    });
  }
  const checked = await validateCustomBody(body);
  if (checked.error) return jsonResponse(res, ctx, 400, { error: checked.error });
  return handleCustom(res, ctx, checked.value);
}

function describeUpstreamError(error) {
  if (!(error instanceof UpstreamError)) {
    return error?.message ? `上游异常：${error.message}` : '上游异常';
  }
  const detail = error.detail ? `（${error.detail}）` : '';
  return `${error.message}${detail}`;
}

async function handleSynthesize(req, res, ctx) {
  const limit = checkTtsRateLimit(req, 'synth', parseRateLimit('TTS_RATE_LIMIT_PER_MIN', 60));
  if (!limit.ok) {
    res.setHeader('retry-after', String(limit.retryAfterSec));
    return jsonResponse(res, ctx, 429, { error: '语音合成请求过于频繁，请稍后再试' });
  }
  // 自动化验收注入口：模拟上游 503，验证客户端降级链路。生产默认关闭。
  if (customEnv('TTS_TEST_FORCE_503')) {
    return jsonResponse(res, ctx, 503, { error: '测试注入：上游不可用' });
  }
  let body;
  try {
    body = await readJsonBody(req, ctx);
  } catch (error) {
    return jsonResponse(res, ctx, error?.status === 413 ? 413 : 400, {
      error: error?.status === 413 ? '请求体过大' : '请求体不是合法 JSON',
    });
  }
  const checked = validateSpeechBody(body);
  if (checked.error) return jsonResponse(res, ctx, 400, { error: checked.error });

  const controller = new AbortController();
  let started = false;
  let clientGone = false;
  // 客户端提前断开时立刻释放上游连接
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort();
    }
  });

  try {
    await synthesize({
      ...checked.value,
      timeoutMs: SYNTH_TIMEOUT_MS,
      signal: controller.signal,
      registerResume: (resume) => res.once('drain', resume),
      onAudio: (chunk) => {
        if (clientGone) return true;
        if (!started) {
          started = true;
          res.writeHead(200, {
            'content-type': 'audio/mpeg',
            'cache-control': 'no-store',
            'x-tts-voice': checked.value.voice.id,
          });
        }
        return res.write(chunk);
      },
    });
    if (!clientGone) {
      if (started) res.end();
      else jsonResponse(res, ctx, 503, { error: '上游没有返回音频' });
    }
  } catch (error) {
    if (clientGone) return;
    if (started) {
      // 已经写出 200 + 部分音频：只能中断，不能再改状态码。
      console.error('[tts] 合成中断：', error?.code || '', error?.message || error);
      res.destroy();
    } else {
      console.error('[tts] 合成失败：', error?.code || '', error?.message || error);
      jsonResponse(res, ctx, 503, { error: describeUpstreamError(error) });
    }
  }
}

let healthCache = { at: 0, payload: null };

async function handleHealth(res, ctx) {
  const now = Date.now();
  if (!healthCache.payload || now - healthCache.at > 10000) {
    let connection;
    try {
      connection = await connectUpstream({ timeoutMs: HEALTH_TIMEOUT_MS });
      healthCache = { at: now, payload: { ok: true, upstream: true } };
    } catch (error) {
      healthCache = {
        at: now,
        payload: { ok: true, upstream: false, reason: describeUpstreamError(error) },
      };
    } finally {
      connection?.destroy();
    }
  }
  return jsonResponse(res, ctx, 200, healthCache.payload);
}

/**
 * 挂载入口：命中则处理并返回 true，否则返回 false。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @param {{ isAdmin?: (req: any) => boolean, requireAccess?: (req: any, res: any) => boolean, readBody?: Function, json?: Function, noStore?: Function }} [ctx]
 */
export async function handle(req, res, url, ctx = {}) {
  // url 正常是 URL 对象；也兼容宿主只传解码后的 pathname 字符串。
  const pathname = typeof url === 'string' ? url : url?.pathname || '';
  if (pathname !== '/api/tts' && !pathname.startsWith('/api/tts/')) return false;
  ensureNoStore(res);

  if (typeof ctx.requireAccess === 'function' && !ctx.requireAccess(req, res)) {
    return true;
  }

  try {
    if (pathname === '/api/tts/voices') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET');
        await jsonResponse(res, ctx, 405, { error: '只支持 GET' });
      } else {
        await jsonResponse(res, ctx, 200, voiceCatalog());
      }
      return true;
    }

    if (pathname === '/api/tts/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET');
        await jsonResponse(res, ctx, 405, { error: '只支持 GET' });
      } else {
        await handleHealth(res, ctx);
      }
      return true;
    }

    if (pathname === '/api/tts/custom') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        await jsonResponse(res, ctx, 405, { error: '只支持 POST' });
      } else {
        await handleCustomRequest(req, res, ctx);
      }
      return true;
    }

    if (pathname === '/api/tts/custom/status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET');
        await jsonResponse(res, ctx, 405, { error: '只支持 GET' });
      } else {
        await jsonResponse(res, ctx, 200, {
          ok: true,
          allowPrivate: customEnv('TTS_CUSTOM_ALLOW_PRIVATE'),
          allowHttp: customEnv('TTS_CUSTOM_ALLOW_HTTP') || customEnv('TTS_CUSTOM_ALLOW_PRIVATE'),
          maxText: CUSTOM_MAX_TEXT,
          maxResponse: CUSTOM_MAX_RESPONSE,
          timeoutMs: CUSTOM_TIMEOUT_MS,
        });
      }
      return true;
    }

    if (pathname === '/api/tts') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        await jsonResponse(res, ctx, 405, { error: '只支持 POST' });
      } else {
        await handleSynthesize(req, res, ctx);
      }
      return true;
    }

    // /api/tts/xxx：本模块的命名空间，未知子路径直接 404。
    await jsonResponse(res, ctx, 404, { error: '未知的 TTS 接口' });
    return true;
  } catch (error) {
    // 兜底：任何未预料的异常都不能冒泡到宿主进程。
    console.error('[tts] 未捕获异常：', error?.stack || error);
    if (!res.headersSent) jsonResponse(res, ctx, 500, { error: '内部错误' });
    else res.destroy();
    return true;
  }
}

export const __test__ = {
  voiceCatalog,
  validateSpeechBody,
  validateCustomBody,
  normalizeCustomParams,
  privateAddress,
  customPayload,
  secMsGec,
  buildSsml,
  parseAudioFrame,
  timestampHeader,
  normalizeText,
  VOICES,
  clockSkewMs: () => clockSkewMs,
  setClockSkewMs: (value) => {
    clockSkewMs = value;
  },
  resetRateLimits: resetTtsRateLimits,
};
