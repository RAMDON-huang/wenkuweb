import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAdminService } from '../server/admin.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function mockRes() {
  const headers = {};
  let statusCode = 200;
  let body = '';
  return {
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[k.toLowerCase()];
    },
    writeHead(code, h = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
    },
    end(chunk = '') {
      body += String(chunk || '');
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

function resolvePythonExecutable() {
  const candidates = process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 3000 });
    if (probe.status === 0) return bin;
  }
  return 'python3';
}

test('tools/inspect_series.py exits cleanly without network calls when INSPECT_CATALOG_URL is unset', () => {
  const env = { ...process.env };
  delete env.INSPECT_CATALOG_URL;
  delete env.INSPECT_DL_BASE_URL;
  const pythonBin = resolvePythonExecutable();
  const res = spawnSync(pythonBin, [path.join(ROOT, 'tools', 'inspect_series.py'), '--dry-run'], {
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.status, 0, `expected exit 0 (${pythonBin}), got ${res.status}, stderr=${res.stderr}`);
  assert.match(res.stdout, /INSPECT_CATALOG_URL/, `expected unconfigured hint in stdout, got: ${res.stdout}`);
});

test('GET /api/admin/inspect/latest reports configured=false when INSPECT_CATALOG_URL is unset', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-inspect-test-'));
  const prevUrl = process.env.INSPECT_CATALOG_URL;
  delete process.env.INSPECT_CATALOG_URL;
  try {
    const admin = createAdminService({
      dataDir: tmpDir,
      epubDir: path.join(tmpDir, 'epub'),
      coverDir: path.join(tmpDir, 'covers'),
      inboxDir: path.join(tmpDir, 'inbox'),
      parsedDir: path.join(tmpDir, 'parsed'),
      tocCacheDir: path.join(tmpDir, 'toc'),
      auth: { requireAdmin: () => true },
      profileStore: {},
      siteConfig: { getConfig: () => ({}) },
      importService: {},
      activityLog: { list: async () => ({ items: [] }) },
      readLib: () => [],
      writeLib: async () => {},
      readProgressMap: () => ({}),
      deleteBookRecord: async () => {},
      clearCoverThumbs: async () => {},
      inspectEpubDir: () => ({}),
      getServerHealth: () => ({}),
      appVersion: '0.9.4',
      buildId: 'test',
      startedAt: Date.now(),
    });

    const req = { method: 'GET', headers: {} };
    const res = mockRes();
    await admin.handle(req, res, new URL('http://127.0.0.1/api/admin/inspect/latest'), '/api/admin/inspect/latest');
    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.equal(data.configured, false);
    assert.equal(data.lastRunAt, null);
    assert.deepEqual(data.series, []);
  } finally {
    if (prevUrl !== undefined) process.env.INSPECT_CATALOG_URL = prevUrl;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
