import assert from 'node:assert/strict';
import test from 'node:test';
import { __test__ as tts, handle as handleTts } from '../server/tts.js';

function mockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = '';
  return {
    headersSent: false,
    setHeader(k, v) {
      headers.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(k.toLowerCase());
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
    json() {
      return JSON.parse(body);
    },
  };
}

test('server/tts: voice catalog, speech/custom validation, SSML, Sec-MS-GEC, and audio frame parsing', async () => {
  const catalog = tts.voiceCatalog();
  assert.ok(Array.isArray(catalog.voices) && catalog.voices.length > 0);
  const firstVoice = catalog.voices[0];
  assert.ok(firstVoice.id && firstVoice.locale);

  const speech = tts.validateSpeechBody({ text: '  你好世界  ', voice: firstVoice.id, rate: '+20%', pitch: '+2Hz' });
  assert.equal(speech.error, undefined);
  assert.equal(speech.value.text, '你好世界');
  assert.equal(speech.value.voice.id, firstVoice.id);
  assert.ok(tts.validateSpeechBody({ text: '   ', voice: firstVoice.id }).error);
  assert.ok(tts.validateSpeechBody({ text: '你好', voice: 'unknown-voice' }).error);
  assert.ok(tts.validateSpeechBody({ text: '你好', voice: firstVoice.id, rate: 'fast' }).error);

  const ssml = tts.buildSsml(speech.value);
  assert.ok(ssml.includes('<speak') && ssml.includes(firstVoice.id) && ssml.includes('你好世界'));

  const params = tts.normalizeCustomParams({ speed: 1.1, hd: true, model: 'tts-1' });
  assert.deepEqual(params, { speed: 1.1, hd: true, model: 'tts-1' });
  assert.throws(() => tts.normalizeCustomParams({ 'bad key!': 1 }));

  assert.equal(tts.privateAddress('127.0.0.1'), true);
  assert.equal(tts.privateAddress('::ffff:7f00:1'), true);
  assert.equal(tts.privateAddress('93.184.216.34'), false);

  const custom = await tts.validateCustomBody({
    url: 'https://93.184.216.34/v1/audio',
    text: '朗读测试',
    voice: 'alloy',
    textField: 'input',
    params: { speed: 1 },
  });
  assert.equal(custom.error, undefined);
  assert.equal(custom.value.textField, 'input');
  assert.ok((await tts.validateCustomBody({ url: 'ftp://93.184.216.34/v1', text: 'x' })).error);
  assert.ok((await tts.validateCustomBody({ url: 'https://127.0.0.1/v1', text: 'x' })).error);

  const payload = tts.customPayload(custom.value);
  assert.equal(payload.input, '朗读测试');
  assert.equal(payload.voice, 'alloy');
  assert.equal(payload.speed, 1);

  const gec = tts.secMsGec(Date.UTC(2026, 11, 13, 10, 0, 0));
  assert.match(gec, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
  const stamp = tts.timestampHeader(new Date('2026-12-13T10:00:00Z'));
  assert.ok(stamp.includes('2026'));

  // Build synthetic binary WebSocket audio frame: 2-byte header len + header + audio bytes
  const headerBuf = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg', 'utf8');
  const audioBuf = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
  const frame = Buffer.alloc(2 + headerBuf.length + audioBuf.length);
  frame.writeUInt16BE(headerBuf.length, 0);
  headerBuf.copy(frame, 2);
  audioBuf.copy(frame, 2 + headerBuf.length);
  const parsed = tts.parseAudioFrame(frame);
  assert.equal(parsed?.path, 'audio');
  assert.deepEqual(parsed?.audio, audioBuf);
  assert.equal(tts.parseAudioFrame(Buffer.from([0x00])), null);
});

test('server/tts: handle routes /api/tts/voices, 405 method guard, and 404 unknown subpath', async () => {
  const ctx = {
    json: (res, code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    },
  };

  assert.equal(await handleTts({ method: 'GET' }, mockRes(), new URL('http://localhost/api/other'), ctx), false);

  const voicesRes = mockRes();
  assert.equal(await handleTts({ method: 'GET' }, voicesRes, new URL('http://localhost/api/tts/voices'), ctx), true);
  assert.equal(voicesRes.statusCode, 200);
  assert.ok(voicesRes.json().voices.length > 0);

  const badMethodRes = mockRes();
  await handleTts({ method: 'DELETE' }, badMethodRes, new URL('http://localhost/api/tts/voices'), ctx);
  assert.equal(badMethodRes.statusCode, 405);

  const badTtsMethod = mockRes();
  await handleTts({ method: 'GET' }, badTtsMethod, new URL('http://localhost/api/tts'), ctx);
  assert.equal(badTtsMethod.statusCode, 405);

  const statusRes = mockRes();
  await handleTts({ method: 'GET' }, statusRes, new URL('http://localhost/api/tts/custom/status'), ctx);
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.json().ok, true);

  const notFoundRes = mockRes();
  await handleTts({ method: 'GET' }, notFoundRes, new URL('http://localhost/api/tts/unknown'), ctx);
  assert.equal(notFoundRes.statusCode, 404);
});
