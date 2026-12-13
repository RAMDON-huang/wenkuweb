import assert from 'node:assert/strict';
import test from 'node:test';
import { __test as cloud, handle as handleCloud } from '../server/cloud.js';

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

test('server/cloud: SSRF IP checks, URL validation, and pinned lookup host verification', async () => {
  assert.equal(cloud.isPrivateIp('127.0.0.1'), true);
  assert.equal(cloud.isPrivateIp('10.20.30.40'), true);
  assert.equal(cloud.isPrivateIp('172.16.0.1'), true);
  assert.equal(cloud.isPrivateIp('192.168.1.2'), true);
  assert.equal(cloud.isPrivateIp('169.254.169.254'), true);
  assert.equal(cloud.isPrivateIp('::1'), true);
  assert.equal(cloud.isPrivateIp('fe80::1'), true);
  assert.equal(cloud.isPrivateIp('fc00::1'), true);
  assert.equal(cloud.isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(cloud.isPrivateIp('93.184.216.34'), false);
  assert.equal(cloud.isPrivateIp('2606:2800:220:1:248:1893:25c8:1946'), false);

  await assert.rejects(() => cloud.validateTargetUrl('ftp://example.com/dav'), cloud.CloudError);
  await assert.rejects(
    () =>
      cloud.validateTargetUrl('https://internal.test/dav', {
        allowPrivate: false,
        lookup: async () => [{ address: '192.168.1.10', family: 4 }],
      }),
    cloud.CloudError
  );

  const ok = await cloud.validateTargetUrl('https://public.test/dav', {
    allowPrivate: false,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(ok.pinned.address, '93.184.216.34');

  const pinnedLookup = cloud.makePinnedLookup(ok.pinned);
  await new Promise((resolve, reject) => {
    pinnedLookup('public.test', { all: false }, (err, addr, family) => {
      if (err) reject(err);
      else {
        assert.equal(addr, '93.184.216.34');
        assert.equal(family, 4);
        resolve();
      }
    });
  });
  await new Promise((resolve) => {
    pinnedLookup('evil.test', { all: false }, (err) => {
      assert.equal(err?.code, 'EPINNEDHOST');
      resolve();
    });
  });
});

test('server/cloud: S3 path encoding, SigV4 signing, and WebDAV/S3 XML parsers', () => {
  assert.equal(cloud.normalizePrefix('/backups/wenku/'), 'backups/wenku');
  assert.equal(cloud.normalizeObjectKey('backups/2026.json'), 'backups/2026.json');
  assert.throws(() => cloud.normalizeObjectKey('../secret.json'), cloud.CloudError);
  assert.equal(cloud.s3Encode('中文 空格/a'), '%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC%2Fa');

  const pathStyle = cloud.s3ObjectUrl(
    { endpoint: new URL('https://s3.example.com'), bucket: 'my-bucket', pathStyle: true },
    'backups/test.json'
  );
  assert.equal(pathStyle.url.toString(), 'https://s3.example.com/my-bucket/backups/test.json');

  const vhostStyle = cloud.s3ObjectUrl(
    { endpoint: new URL('https://s3.example.com'), bucket: 'my-bucket', pathStyle: false },
    'backups/test.json'
  );
  assert.equal(vhostStyle.url.toString(), 'https://my-bucket.s3.example.com/backups/test.json');

  const signed = cloud.signS3Request({
    method: 'PUT',
    url: pathStyle.url,
    canonicalPath: pathStyle.canonicalPath,
    region: 'us-east-1',
    accessKey: 'AKIAEXAMPLE',
    secretKey: 'secret-key',
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    contentType: 'application/json',
    now: new Date('2026-12-13T10:00:00Z'),
  });
  assert.match(
    signed.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261213\/us-east-1\/s3\/aws4_request/
  );
  assert.equal(signed.headers['x-amz-date'], '20261213T100000Z');
  assert.equal(signed.amzDate, '20261213T100000Z');

  assert.equal(cloud.normalizeListPrefix('books/'), 'books/');
  assert.throws(() => cloud.normalizeListPrefix('../books/'), cloud.CloudError);
  assert.ok(cloud.buildBackupKey('backups', new Date('2026-12-13T10:00:00Z')).startsWith('backups/'));

  const s3Xml = `<?xml version="1.0" encoding="UTF-8"?>
  <ListBucketResult>
    <IsTruncated>false</IsTruncated>
    <Contents>
      <Key>backups/a.json</Key>
      <Size>128</Size>
      <LastModified>2026-12-13T08:00:00.000Z</LastModified>
      <ETag>"abc"</ETag>
    </Contents>
  </ListBucketResult>`;
  const parsedS3 = cloud.parseS3ListXml(s3Xml);
  assert.equal(parsedS3.entries.length, 1);
  assert.equal(parsedS3.entries[0].key, 'backups/a.json');
  assert.equal(parsedS3.entries[0].size, 128);
  assert.equal(parsedS3.entries[0].etag, 'abc');
  assert.equal(parsedS3.truncated, false);

  const davXml = `<?xml version="1.0" encoding="utf-8"?>
  <d:multistatus xmlns:d="DAV:">
    <d:response>
      <d:href>/dav/backups/</d:href>
      <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
    </d:response>
    <d:response>
      <d:href>/dav/backups/snap.json</d:href>
      <d:propstat><d:prop>
        <d:getcontentlength>512</d:getcontentlength>
        <d:getlastmodified>Sun, 13 Dec 2026 08:00:00 GMT</d:getlastmodified>
      </d:prop></d:propstat>
    </d:response>
  </d:multistatus>`;
  const davEntries = cloud.parseDavEntries(davXml, new URL('https://dav.example.com/dav/backups/'));
  assert.equal(davEntries.length, 1);
  assert.equal(davEntries[0].name, 'snap.json');
  assert.equal(davEntries[0].size, 512);
});

test('server/cloud: handle rejects non-admin and unknown /api/cloud routes', async () => {
  assert.equal(await handleCloud({ method: 'GET' }, mockRes(), new URL('http://localhost/api/other'), {}), false);

  const deniedRes = mockRes();
  const handled = await handleCloud(
    { method: 'POST', headers: {} },
    deniedRes,
    new URL('http://localhost/api/cloud/webdav/list'),
    {
      isAdmin: () => false,
    }
  );
  assert.equal(handled, true);
  assert.equal(deniedRes.statusCode, 403);

  const healthRes = mockRes();
  await handleCloud({ method: 'GET', headers: {} }, healthRes, new URL('http://localhost/api/cloud/health'), {
    isAdmin: () => true,
  });
  assert.equal(healthRes.statusCode, 200);

  const badMethodRes = mockRes();
  await handleCloud({ method: 'POST', headers: {} }, badMethodRes, new URL('http://localhost/api/cloud/health'), {
    isAdmin: () => true,
  });
  assert.equal(badMethodRes.statusCode, 405);

  const notFoundRes = mockRes();
  await handleCloud({ method: 'GET', headers: {} }, notFoundRes, new URL('http://localhost/api/cloud/nonexistent'), {
    isAdmin: () => true,
    noStore: () => {},
    json: (res, code, obj) => {
      res.writeHead(code);
      res.end(JSON.stringify(obj));
    },
  });
  assert.equal(notFoundRes.statusCode, 404);
});
