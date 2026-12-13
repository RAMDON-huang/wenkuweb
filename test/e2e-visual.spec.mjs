import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_TOKEN = 'e2e-visual-admin-token-0123456789abcdef';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited prematurely with code ${child.exitCode}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms`);
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) return undefined;
  for (const candidate of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function rgbLuminance(rgbStr) {
  const m = String(rgbStr || '').match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/i);
  if (!m) return -1;
  return 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
}

test('Playwright headless visual & layout regression suite (desktop + mobile)', { timeout: 90_000 }, async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wk-e2e-visual-'));
  const dumpDir = process.env.VISUAL_DUMP_DIR ? path.resolve(process.env.VISUAL_DUMP_DIR) : null;
  if (dumpDir) await fsp.mkdir(dumpDir, { recursive: true });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderrBuf = '';

  execFileSync(process.execPath, [path.join(ROOT, 'tools/seed.mjs')], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: tmpDir },
    stdio: 'pipe',
  });

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: tmpDir,
      INBOX_DIR: path.join(tmpDir, 'inbox'),
      ADMIN_TOKEN,
      WARM_ON_IMPORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  let browser;
  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForHealth(baseUrl, child);
  const libRes = await fetch(`${baseUrl}/api/library`);
  const lib = await libRes.json();
  assert.ok(Array.isArray(lib.books) && lib.books.length > 0, 'seeded library should contain books');
  const firstBookId = lib.books[0].id;

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function captureAndVerify(page, name, minBytes = 5000) {
    const png = await page.screenshot({ fullPage: false });
    assert.ok(png.length >= minBytes, `${name} screenshot too small (${png.length} bytes), possible blank render`);
    assert.equal(png[0], 0x89);
    assert.equal(png[1], 0x50);
    assert.equal(png[2], 0x4e);
    assert.equal(png[3], 0x47);
    if (dumpDir) {
      await fsp.writeFile(path.join(dumpDir, `${name}.png`), png);
    }
  }

  for (const vp of [
    { label: 'desktop', width: 1280, height: 800 },
    { label: 'mobile', width: 390, height: 844 },
  ]) {
    await t.test(
      `Viewport ${vp.label} (${vp.width}x${vp.height}): home, reader themes, and admin visual checks`,
      async () => {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
        page.on('response', (res) => {
          if (res.status() >= 500) errors.push(`HTTP ${res.status()} ${res.url()}`);
        });

        try {
          // 1. Home page layout & cover decoding
          await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('img[src*="/cover"]', { timeout: 10000 });
          await page.waitForFunction(
            () =>
              [...document.querySelectorAll('img[src*="/cover"]')].some((img) => img.complete && img.naturalWidth > 0),
            null,
            { timeout: 10000 }
          );
          const homeMetrics = await page.evaluate(() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const imgs = [...document.querySelectorAll('img[src*="/cover"]')];
            const decoded = imgs.filter((img) => img.complete && img.naturalWidth > 0).length;
            return { overflow, imgCount: imgs.length, decoded };
          });
          assert.ok(homeMetrics.overflow <= 1, `[${vp.label}] home horizontal overflow=${homeMetrics.overflow}px`);
          assert.ok(homeMetrics.decoded > 0, `[${vp.label}] at least one cover should decode cleanly`);
          await captureAndVerify(page, `home-${vp.label}`);

          // 2. Reader light vs night visual theme contrast
          await page.goto(`${baseUrl}/read.html?id=${encodeURIComponent(firstBookId)}`, {
            waitUntil: 'domcontentloaded',
          });
          await page.waitForFunction(
            () => {
              const viewer = document.getElementById('viewer');
              const meta = document.getElementById('chapterMeta')?.textContent || '';
              return viewer && viewer.getAttribute('aria-busy') !== 'true' && /\d+\s*\/\s*\d+/.test(meta);
            },
            null,
            { timeout: 15000 }
          );
          const dayState = await page.evaluate(() => ({
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            bg: getComputedStyle(document.body).backgroundColor,
          }));
          assert.ok(dayState.overflow <= 1, `[${vp.label}] reader horizontal overflow=${dayState.overflow}px`);
          await captureAndVerify(page, `reader-day-${vp.label}`);

          // Verify tap zones:
          // 1) Tapping bottom-right turns page (even near bottom edge, no longer intercepted by toolbar)
          const metaBeforeRightTap = await page.evaluate(
            () => document.getElementById('chapterMeta')?.textContent || ''
          );
          await page.mouse.click(Math.round(vp.width * 0.9), Math.round(vp.height * 0.95));
          await page.waitForFunction(
            (prev) => (document.getElementById('chapterMeta')?.textContent || '') !== prev,
            metaBeforeRightTap,
            { timeout: 5000 }
          );

          // 2) Ensure toolbar is hidden, then tapping center on text page opens toolbar
          await page.evaluate(() => {
            if (!document.body.classList.contains('chrome-off')) {
              window.__wk?.toggleChrome?.(true);
            }
          });
          await page.waitForFunction(() => document.body.classList.contains('chrome-off'), null, { timeout: 3000 });
          await page.mouse.click(Math.round(vp.width * 0.5), Math.round(vp.height * 0.5));
          await page.waitForFunction(() => !document.body.classList.contains('chrome-off'), null, { timeout: 3000 });

          // Switch to night theme via reader dock toggle and verify real luminance drop
          await page.evaluate(() => {
            document.querySelector('.r-dock6__item[data-act="night"]')?.click();
          });
          await page.waitForFunction(() => document.body.classList.contains('theme-night'), null, { timeout: 5000 });
          await page.waitForTimeout(300);
          const nightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
          const dayLum = rgbLuminance(dayState.bg);
          const nightLum = rgbLuminance(nightBg);
          assert.ok(
            dayLum > nightLum && nightLum >= 0 && nightLum < 90,
            `[${vp.label}] expected dark reader background (day=${dayState.bg}, night=${nightBg})`
          );
          await captureAndVerify(page, `reader-night-${vp.label}`);

          // 3. Admin login screen visual & overflow check
          await page.goto(`${baseUrl}/admin.html`, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('body', { timeout: 5000 });
          await page.waitForTimeout(300);
          const adminOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          assert.ok(adminOverflow <= 1, `[${vp.label}] admin horizontal overflow=${adminOverflow}px`);
          await captureAndVerify(page, `admin-${vp.label}`);

          assert.deepEqual(
            errors,
            [],
            `[${vp.label}] unexpected browser errors: ${errors.join('; ')} | stderr=${stderrBuf}`
          );
        } finally {
          await context.close();
        }
      }
    );
  }
});
