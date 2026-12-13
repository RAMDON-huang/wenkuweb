import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_TOKEN = 'e2e-smoke-admin-token-0123456789abcdef';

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

test('Playwright E2E smoke suite (5 core user journeys)', { timeout: 90_000 }, async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wk-e2e-smoke-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderrBuf = '';

  // Seed 12 public-domain sample books into isolated temp DATA_DIR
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
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl, child).catch((err) => {
    throw new Error(`${err.message}\nstderr:\n${stderrBuf}`);
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err?.stack || err?.message || String(err));
  });

  let firstBook = null;

  await t.test('1. Home page loads cleanly without pageerror and renders shelf content', async () => {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    const libRes = await fetch(`${baseUrl}/api/library`);
    assert.equal(libRes.status, 200);
    const lib = await libRes.json();
    assert.ok(Array.isArray(lib.books) && lib.books.length >= 1, 'seeded library should contain books');
    firstBook = lib.books[0];

    await page.waitForSelector('#stage > *', { timeout: 10_000 });
    const stageChildCount = await page.locator('#stage > *').count();
    assert.ok(stageChildCount >= 1, 'shelf stage should render book elements');

    const focusTitle = ((await page.locator('#focusTitle').textContent()) || '').trim();
    assert.ok(focusTitle.length > 0, 'focused book title should be rendered');
    assert.deepEqual(pageErrors, [], `unexpected pageerror on home: ${pageErrors.join('\n')}`);
  });

  await t.test('2. Book detail page renders title and cover image', async () => {
    await page.waitForSelector('.bk.is-focus .bk-face, #discoverAltView .novel-row, #discoverAltView .grid-card', {
      timeout: 8000,
    });
    await page.evaluate(() => {
      const target =
        document.querySelector('.bk.is-focus .bk-face') ||
        document.querySelector('#discoverAltView .novel-row') ||
        document.querySelector('#discoverAltView .grid-card');
      target?.click();
    });

    await page.waitForSelector('.detail-page .detail-title', { timeout: 8000 });
    const detailTitle = ((await page.locator('.detail-page .detail-title').first().textContent()) || '').trim();
    assert.ok(detailTitle.length > 0, 'book detail page should render book title');

    const coverReady = await page.evaluate(async () => {
      const hero = document.querySelector('#detailHeroCover');
      if (!hero) return false;
      const rect = hero.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const img = hero.tagName === 'IMG' ? hero : hero.querySelector('img');
      if (img) {
        if (!img.complete) {
          await new Promise((r) => {
            img.addEventListener('load', r, { once: true });
            img.addEventListener('error', r, { once: true });
            setTimeout(r, 3000);
          });
        }
        return img.complete && img.naturalWidth > 0;
      }
      return true;
    });
    assert.equal(coverReady, true, 'book detail hero cover must be visible and loaded');
    assert.deepEqual(pageErrors, [], `unexpected pageerror on detail: ${pageErrors.join('\n')}`);
  });

  const readReaderSnapshot = async () =>
    page.evaluate(() => {
      const bodyClass = document.body.className || '';
      const themeMatch = bodyClass.match(/theme-\w+/);
      const chapterMeta = (document.getElementById('chapterMeta')?.textContent || '').trim();
      const pagePct = (document.getElementById('pagePct')?.textContent || '').trim();
      const pageMatch = chapterMeta.match(/(\d+)\s*\/\s*(\d+)/);
      const paperBg = getComputedStyle(document.body).getPropertyValue('--paper').trim();
      return {
        themeClass: themeMatch ? themeMatch[0] : '',
        dataTheme: document.documentElement.getAttribute('data-theme') || '',
        paperBg,
        chapterMeta,
        pagePct,
        currentPage: pageMatch ? Number(pageMatch[1]) : 0,
        totalPages: pageMatch ? Number(pageMatch[2]) : 0,
        chapterName: (document.getElementById('chapterName')?.textContent || '').trim(),
      };
    });

  let stateBeforeReload = null;

  await t.test('3. Reader loads book, turns pages, and switches theme with verified state transitions', async () => {
    await page.goto(`${baseUrl}/read.html?id=${encodeURIComponent(firstBook.id)}`, {
      waitUntil: 'domcontentloaded',
    });

    await page.waitForFunction(
      () => {
        const el = document.getElementById('bookTitle');
        const viewer = document.getElementById('viewer');
        const meta = document.getElementById('chapterMeta')?.textContent || '';
        return (
          el &&
          el.textContent &&
          !el.textContent.includes('加载中') &&
          viewer &&
          viewer.getAttribute('aria-busy') !== 'true' &&
          /\d+\s*\/\s*\d+/.test(meta)
        );
      },
      null,
      { timeout: 15_000 }
    );

    const readerTitle = ((await page.locator('#bookTitle').textContent()) || '').trim();
    assert.ok(readerTitle.length > 0, 'reader should display book title');

    // Capture initial baseline before any interaction
    const before = await readReaderSnapshot();
    assert.ok(before.themeClass, 'initial reader body should have a theme-* class');
    assert.ok(before.currentPage >= 1, `initial page should be >= 1, got ${before.chapterMeta}`);

    // Turn page forward (ArrowRight x2) and verify progress genuinely advances
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(350);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      (prevMeta) => (document.getElementById('chapterMeta')?.textContent || '').trim() !== prevMeta,
      before.chapterMeta,
      { timeout: 5000 }
    );

    // Switch theme via reader dock night toggle (persists theme to server & local state)
    await page.evaluate(() => {
      document.querySelector('.r-dock6__item[data-act="night"]')?.click();
    });
    await page.waitForFunction(
      (prevTheme) => {
        const m = (document.body.className || '').match(/theme-\w+/);
        return Boolean(m && m[0] !== prevTheme);
      },
      before.themeClass,
      { timeout: 5000 }
    );
    // Allow debounced progress/settings persistence to flush
    await page.waitForTimeout(800);

    const after = await readReaderSnapshot();
    assert.notEqual(
      after.themeClass,
      before.themeClass,
      `reader theme class must change after toggle (before=${before.themeClass}, after=${after.themeClass})`
    );
    assert.equal(after.themeClass, 'theme-night', 'toggling night button should activate theme-night');
    assert.notEqual(
      after.paperBg,
      before.paperBg,
      `--paper CSS variable must update on theme switch (before=${before.paperBg}, after=${after.paperBg})`
    );
    assert.ok(
      after.currentPage > before.currentPage || after.chapterName !== before.chapterName,
      `reading progress must advance after ArrowRight (before="${before.chapterMeta}", after="${after.chapterMeta}")`
    );

    stateBeforeReload = after;
    assert.deepEqual(pageErrors, [], `unexpected pageerror in reader: ${pageErrors.join('\n')}`);
  });

  await t.test('4. Reloading reader preserves exact switched theme and turned-page progress', async () => {
    assert.ok(stateBeforeReload, 'step 3 must record post-interaction reader state');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      (expectedPage) => {
        const el = document.getElementById('bookTitle');
        const viewer = document.getElementById('viewer');
        const meta = (document.getElementById('chapterMeta')?.textContent || '').trim();
        const m = meta.match(/(\d+)\s*\/\s*(\d+)/);
        const cur = m ? Number(m[1]) : 0;
        return (
          el &&
          el.textContent &&
          !el.textContent.includes('加载中') &&
          viewer &&
          viewer.getAttribute('aria-busy') !== 'true' &&
          cur === expectedPage
        );
      },
      stateBeforeReload.currentPage,
      { timeout: 15_000 }
    );

    const afterReload = await readReaderSnapshot();
    assert.equal(
      afterReload.themeClass,
      stateBeforeReload.themeClass,
      `switched theme must survive reload (expected=${stateBeforeReload.themeClass}, actual=${afterReload.themeClass})`
    );
    assert.equal(
      afterReload.paperBg,
      stateBeforeReload.paperBg,
      `--paper color must survive reload (expected=${stateBeforeReload.paperBg}, actual=${afterReload.paperBg})`
    );
    assert.equal(
      afterReload.currentPage,
      stateBeforeReload.currentPage,
      `turned page must survive reload (expected=${stateBeforeReload.currentPage}, actual=${afterReload.currentPage})`
    );
    assert.equal(
      afterReload.chapterName,
      stateBeforeReload.chapterName,
      `chapter name must survive reload (expected=${stateBeforeReload.chapterName}, actual=${afterReload.chapterName})`
    );
    assert.deepEqual(pageErrors, [], `unexpected pageerror after reader reload: ${pageErrors.join('\n')}`);
  });

  await t.test('5. /admin.html blocks unauthenticated access and loads management APIs after login', async () => {
    await page.goto(`${baseUrl}/admin.html`, { waitUntil: 'networkidle' });

    // Unauthenticated API check
    const unauthStatus = await page.evaluate(async () => {
      const r = await fetch('/api/admin/status');
      return r.status;
    });
    assert.equal(unauthStatus, 403, 'unauthenticated /api/admin/status must return 403');

    // Login view is visible, admin shell is hidden
    await page.waitForSelector('#login-view:not([hidden])', { timeout: 8000 });
    assert.equal(await page.locator('#admin-app').isHidden(), true, 'admin-app must stay hidden before login');

    // Wrong password shows error and stays on login view
    await page.fill('#admin-token-input', 'wrong-admin-password');
    await page.click('#login-submit');
    await page.waitForSelector('#login-error:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('#admin-app').isHidden(), true, 'admin-app must stay hidden after bad password');

    // Valid ADMIN_TOKEN unlocks admin console and loads management APIs
    await page.fill('#admin-token-input', ADMIN_TOKEN);
    await page.click('#login-submit');
    await page.waitForSelector('#admin-app:not([hidden])', { timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const kpis = document.getElementById('status-kpis');
        return kpis && kpis.children.length > 0;
      },
      null,
      { timeout: 10_000 }
    );

    const authedStatus = await page.evaluate(async () => {
      const r = await fetch('/api/admin/status');
      return { status: r.status, body: await r.json() };
    });
    assert.equal(authedStatus.status, 200);
    assert.equal(authedStatus.body.books?.total, 12, 'authenticated /api/admin/status should report 12 seeded books');
    assert.deepEqual(pageErrors, [], `unexpected pageerror on /admin.html: ${pageErrors.join('\n')}`);
  });
});
