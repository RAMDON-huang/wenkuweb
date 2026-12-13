import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptsGzip,
  appendSetCookie,
  appendVary,
  cleanText,
  clearCookie,
  clientIp,
  getCookie,
  isLoopback,
  isSecureRequest,
  normalizeIp,
  parseCookies,
  serializedCookie,
} from '../server/http-util.js';

function createMockHeadersRes() {
  const headers = new Map();
  return {
    headersSent: false,
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
  };
}

test('server/http-util: cookie parsing and serialization', () => {
  const req = { headers: { cookie: 'a=1; quoted="hello"; empty=; b=2=3' } };
  assert.deepEqual(parseCookies(req), {
    __proto__: null,
    a: '1',
    quoted: 'hello',
    empty: '',
    b: '2=3',
  });
  assert.equal(getCookie(req, 'quoted'), 'hello');
  assert.equal(getCookie(req, 'missing'), null);

  const cookie = serializedCookie('sid', 'abc', { maxAge: 60.9, secure: true, sameSite: 'Strict' });
  assert.equal(cookie, 'sid=abc; Path=/; HttpOnly; SameSite=Strict; Max-Age=60; Secure');
  assert.equal(clearCookie('sid'), 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');

  const res = createMockHeadersRes();
  appendSetCookie(res, 'a=1');
  appendSetCookie(res, 'b=2');
  assert.deepEqual(res.getHeader('set-cookie'), ['a=1', 'b=2']);
});

test('server/http-util: Vary deduplication, gzip check, IP normalization, and cleanText', () => {
  const res = createMockHeadersRes();
  res.setHeader('Vary', 'Accept-Encoding, cookie');
  const merged = appendVary(res, 'Cookie', 'Origin, accept-encoding');
  assert.equal(merged, 'Accept-Encoding, cookie, Origin');

  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'deflate, gzip, br' } }), true);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'br' } }), false);

  assert.equal(normalizeIp('::ffff:192.168.1.5'), '192.168.1.5');
  assert.equal(normalizeIp('::1'), '127.0.0.1');
  assert.equal(clientIp({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), '127.0.0.1');
  assert.equal(isLoopback({ socket: { remoteAddress: '::1' } }), true);
  assert.equal(isLoopback({ socket: { remoteAddress: '10.0.0.1' } }), false);

  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https, http' }, socket: {} }), true);
  assert.equal(isSecureRequest({ headers: {}, socket: { encrypted: true } }), true);
  assert.equal(isSecureRequest({ headers: {}, socket: {} }), false);

  assert.equal(cleanText('  hi\u0000\nworld  ', 5), 'hiwor');
});
