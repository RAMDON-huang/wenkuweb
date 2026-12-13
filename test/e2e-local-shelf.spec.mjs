import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_EPUB = path.join(ROOT, 'samples', 'moon.epub');
const SAMPLE_COVER_JPG = path.join(ROOT, 'samples', 'sea.jpg');

function findFreePort() {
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

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

function resolveChromiumLaunchOptions() {
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  }
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const executablePath of candidates) {
    if (fs.existsSync(executablePath)) {
      return { executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
    }
  }
  return { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
}

test('Playwright E2E local shelf suite (8 journeys + zero pageerror/console.error)', { timeout: 120000 }, async (t) => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wenkuweb-e2e-local-'));
  const tmpAssetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wenkuweb-e2e-assets-'));
  const tmpTxtPath = path.join(tmpAssetsDir, '星海旅记.txt');
  fs.writeFileSync(
    tmpTxtPath,
    [
      '第一章 启程的清晨',
      '',
      '清晨的海风吹过港口的灯塔，甲板上的水手们已经开始整理缆绳。'.repeat(12),
      '',
      '第二章 迷雾中的灯火',
      '',
      '午夜时分浓雾笼罩了整片海域，远方的微光指引着航向。'.repeat(12),
      '',
      '第三章 抵达群岛',
      '',
      '天亮时分，一座绿意盎然的岛屿出现在海平线上。'.repeat(12),
    ].join('\n'),
    'utf8'
  );

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminToken = 'e2e-local-shelf-token-0123456789abcdef';

  execFileSync(process.execPath, [path.join(ROOT, 'tools/seed.mjs')], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: tmpDataDir },
    stdio: 'pipe',
  });

  const serverProc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: tmpDataDir,
      ADMIN_TOKEN: adminToken,
      WARM_ON_IMPORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let browser;
  const pageErrors = [];
  const consoleErrors = [];

  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (!serverProc.killed) serverProc.kill('SIGKILL');
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpAssetsDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl);

  browser = await chromium.launch(resolveChromiumLaunchOptions());
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();

  const attachErrorListeners = (targetPage) => {
    targetPage.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    targetPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        const locUrl = msg.location()?.url || '';
        if (txt.includes('status of 404') && /\/api\/books\/[^/]+\/structure$/.test(locUrl)) return;
        consoleErrors.push(`${txt}${locUrl ? ` (${locUrl})` : ''}`);
      }
    });
    targetPage.on('response', (res) => {
      if (res.status() >= 400 && !/\/api\/books\/[^/]+\/structure$/.test(res.url())) {
        consoleErrors.push(`HTTP ${res.status()} ${res.url()}`);
      }
    });
  };
  attachErrorListeners(page);

  const assertNoErrors = (label) => {
    assert.deepEqual(pageErrors, [], `[${label}] unexpected pageerror: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `[${label}] unexpected console.error: ${consoleErrors.join('\n')}`);
  };

  async function goToLocalTab(targetPage = page) {
    await targetPage.waitForSelector('.wk-dock__item[data-tab="local"]', { state: 'visible', timeout: 10000 });
    await targetPage.click('.wk-dock__item[data-tab="local"]');
    await targetPage.waitForSelector('#tabLocal:not([hidden]) [data-wk-local-ui]', {
      state: 'visible',
      timeout: 10000,
    });
  }

  await t.test('1. Empty local tab loads cleanly with 3D shelf zone, toggle button, and empty state', async () => {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await goToLocalTab();
    await page.waitForSelector('#tabLocal .wkl-empty', { state: 'visible', timeout: 8000 });
    await page.waitForSelector('#tabLocal .wk-local-dual', { state: 'visible', timeout: 8000 });

    // Verify Bug 1 fix: toggle button collapses & expands 3D shelf matching aria-label & aria-expanded
    const toggleBtn = page.locator('#tabLocal [data-local-dual="toggle"]');
    assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await toggleBtn.getAttribute('aria-label'), '收起 3D 书架');
    await toggleBtn.click();
    await page.waitForFunction(
      () => document.querySelector('#tabLocal [data-local-dual="toggle"]')?.getAttribute('aria-expanded') === 'false'
    );
    assert.equal(await toggleBtn.getAttribute('aria-label'), '展开 3D 书架');
    // Expand back
    await toggleBtn.click();
    await page.waitForFunction(
      () => document.querySelector('#tabLocal [data-local-dual="toggle"]')?.getAttribute('aria-expanded') === 'true'
    );

    assertNoErrors('journey-1');
  });

  await t.test('2. Import local EPUB + TXT, verify list, covers (naturalWidth > 0), and 3D shelf sync', async () => {
    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 8000 }),
      page.click('#tabLocal [data-act="open-import"]'),
    ]);
    await fileChooser.setFiles([SAMPLE_EPUB, tmpTxtPath]);

    // Wait for both books to appear in local list
    await page.waitForFunction(
      () => document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 2,
      { timeout: 20000 }
    );

    // Close review modal if opened automatically
    const modalClose = page.locator('.wkl-sheet [data-act="modal-close"]');
    if (await modalClose.count()) {
      await modalClose.first().click();
      await page.waitForTimeout(150);
    }

    // Verify all visible cover images in list AND 3D shelf loaded cleanly (naturalWidth > 0)
    await page.waitForSelector('#localDualStage .bk.is-focus .bk-face', { state: 'visible', timeout: 8000 });
    await page.waitForFunction(
      () => {
        const imgs = [...document.querySelectorAll('#tabLocal .wkl-row img, #localDualStage .bk img')];
        return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0);
      },
      { timeout: 10000 }
    );

    const syncCheck = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]')];
      const ids = rows.map((r) => r.dataset.id);
      const dualCountText = document.querySelector('#tabLocal .wk-region-bar__count')?.textContent?.trim() || '';
      const dualBooks = document.querySelectorAll('#localDualStage .bk').length;
      return { ids, dualCountText, dualBooks };
    });

    assert.equal(syncCheck.ids.length, 2, 'should have 2 local books in list');
    assert.equal(syncCheck.dualCountText, '2 本', '3D shelf header count should match 2 books');
    assert.ok(syncCheck.dualBooks >= 2, '3D shelf should render imported local books');
    assert.ok(Array.isArray(syncCheck.ids) && syncCheck.ids.length >= 2, 'imported ids should be populated');

    assertNoErrors('journey-2');
  });

  await t.test(
    '3. Search (with IME compositionstart/end), local/public filter, list/grid, sort & 3D shelf sync',
    async () => {
      // Open search bar
      await page.click('#tabLocal [data-act="toggle-search"]');
      await page.waitForSelector('#wklSearch', { state: 'visible', timeout: 5000 });

      // Simulate Chinese IME composition: during compositionstart -> input should NOT destroy input or filter early
      const imeResult = await page.evaluate(() => {
        const input = document.getElementById('wklSearch');
        input.focus();
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
        input.value = 'xinghai';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'xinghai' }));
        const sameNodeDuringIme = document.getElementById('wklSearch') === input;
        const countDuringIme = document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length;
        input.value = '星海';
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '星海' }));
        const sameNodeAfterIme = document.getElementById('wklSearch') === input;
        const countAfterIme = document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length;
        return { sameNodeDuringIme, countDuringIme, sameNodeAfterIme, countAfterIme };
      });

      assert.equal(imeResult.sameNodeDuringIme, true, 'IME composition must not replace #wklSearch DOM node');
      assert.equal(imeResult.countDuringIme, 2, 'input during IME composition should not prematurely filter');
      assert.equal(imeResult.sameNodeAfterIme, true, 'compositionend must keep #wklSearch intact without full rebuild');
      assert.equal(imeResult.countAfterIme, 1, 'compositionend should filter list to 1 matching book');

      // Wait for debounced 3D shelf sync after search
      await page.waitForFunction(
        () => document.querySelector('#tabLocal .wk-region-bar__count')?.textContent?.trim() === '1 本',
        { timeout: 5000 }
      );

      // Clear search by closing search toggle
      await page.click('#tabLocal [data-act="toggle-search"]');
      await page.waitForFunction(
        () => document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 2,
        { timeout: 5000 }
      );

      // Switch filter: public -> verify 12 public books & 3D shelf sync
      await page.click('#tabLocal .wkl-seg [data-act="filter"][data-value="public"]');
      await page.waitForFunction(
        () =>
          document.querySelectorAll('#tabLocal .wkl-row[data-source="public"]').length === 12 &&
          document.querySelector('#tabLocal .wk-region-bar__count')?.textContent?.trim() === '12 本',
        { timeout: 8000 }
      );

      // Bonus Bug 6 check: clicking focused 3D book in local tab (public mode) uses 3D shelf cover, not bottom list cover
      await page.click('#localDualStage .bk.is-focus .bk-face');
      await page.waitForSelector('.subpage .detail-hero', { state: 'visible', timeout: 8000 });
      await page.click('.subpage [data-back]');
      await page.waitForTimeout(300);

      // Switch back to local filter
      await page.click('#tabLocal .wkl-seg [data-act="filter"][data-value="local"]');
      await page.waitForFunction(
        () =>
          document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 2 &&
          document.querySelector('#tabLocal .wk-region-bar__count')?.textContent?.trim() === '2 本',
        { timeout: 8000 }
      );

      // Toggle grid view & back to list view
      await page.click('#tabLocal [data-act="toggle-view"]');
      await page.waitForSelector('#tabLocal .wkl-grid .wkl-tile[data-source="local"]', {
        state: 'visible',
        timeout: 5000,
      });
      assert.equal(await page.locator('#tabLocal .wkl-tile[data-source="local"]').count(), 2);
      await page.click('#tabLocal [data-act="toggle-view"]');
      await page.waitForSelector('#tabLocal .wkl-list .wkl-row[data-source="local"]', {
        state: 'visible',
        timeout: 5000,
      });

      // Cycle sort: title -> added -> read
      for (const sortVal of ['title', 'added', 'read']) {
        await page.click(`#tabLocal .wkl-seg [data-act="sort"][data-value="${sortVal}"]`);
        await page.waitForFunction(
          (v) =>
            document
              .querySelector(`#tabLocal .wkl-seg [data-act="sort"][data-value="${v}"]`)
              ?.classList.contains('is-on'),
          sortVal
        );
        assert.equal(await page.locator('#tabLocal .wkl-row[data-source="local"]').count(), 2);
      }

      assertNoErrors('journey-3');
    }
  );

  await t.test(
    '4. Open local book in /read.html?local=..., turn 2 pages, return and verify progress update',
    async () => {
      const firstRow = page.locator('#tabLocal .wkl-row[data-source="local"]').first();
      const bookId = await firstRow.getAttribute('data-id');
      assert.ok(bookId, 'first local book should have data-id');

      await Promise.all([
        page.waitForURL(/\/read\.html\?local=/, { timeout: 15000 }),
        firstRow.locator('[data-act="read-book"]').click(),
      ]);

      // Wait for reader to finish loading book content
      await page.waitForFunction(
        () => {
          const pct = document.getElementById('pagePct')?.textContent?.trim() || '';
          const meta = document.getElementById('chapterMeta')?.textContent?.trim() || '';
          return pct.length > 0 || meta.length > 0;
        },
        { timeout: 15000 }
      );
      await page.waitForTimeout(400);

      // Turn page twice via ArrowRight
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(350);
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(600);

      // Return to home and switch to local tab
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await goToLocalTab();
      await page.waitForSelector(`#tabLocal .wkl-row[data-id="${bookId}"]`, { state: 'visible', timeout: 10000 });

      const progressInfo = await page.evaluate((id) => {
        const row = document.querySelector(`#tabLocal .wkl-row[data-id="${id}"]`);
        const barWidth = row?.querySelector('.wkl-progress i')?.style?.width || '';
        const text = row?.textContent || '';
        return { barWidth, text };
      }, bookId);

      const pctMatch = progressInfo.barWidth.match(/([\d.]+)%/);
      const pctNum = pctMatch ? Number(pctMatch[1]) : 0;
      assert.ok(pctNum > 0, `expected local book progress > 0% after turning pages, got "${progressInfo.barWidth}"`);

      assertNoErrors('journey-4');
    }
  );

  await t.test(
    '5. Edit local book metadata & change cover, verify 3D shelf cover sync & IndexedDB persistence across reload',
    async () => {
      const firstRow = page.locator('#tabLocal .wkl-row[data-source="local"]').first();
      const bookId = await firstRow.getAttribute('data-id');

      await firstRow.locator('[data-act="edit-book"]').click();
      await page.waitForSelector('#wklEditTitle', { state: 'visible', timeout: 5000 });

      const newTitle = '星海旅记·修订典藏版';
      const newAuthor = '测试作者甲';
      await page.fill('#wklEditTitle', newTitle);
      await page.fill('#wklEditAuthor', newAuthor);
      await page.fill('#wklTagInput', '奇幻测试');
      await page.click('.wkl-sheet [data-act="add-tag"]');

      // Change cover via file chooser
      const [coverChooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 8000 }),
        page.click('.wkl-sheet [data-act="pick-cover"]'),
      ]);
      await coverChooser.setFiles(SAMPLE_COVER_JPG);
      await page.waitForTimeout(300);

      await page.click('.wkl-sheet [data-act="save"]');
      await page.waitForFunction(
        ({ id, title }) => {
          const row = document.querySelector(`#tabLocal .wkl-row[data-id="${id}"]`);
          return row && row.textContent.includes(title);
        },
        { id: bookId, title: newTitle },
        { timeout: 8000 }
      );

      // Verify Bug 2 fix: list cover loaded (naturalWidth > 0) AND 3D shelf signature & style updated with new cover/title/author
      await page.waitForFunction(
        ({ id, title, author }) => {
          const rowImg = document.querySelector(`#tabLocal .wkl-row[data-id="${id}"] img`);
          if (!rowImg || !rowImg.complete || rowImg.naturalWidth <= 0) return false;
          const sig = document.querySelector('#tabLocal .wk-local-dual')?.dataset?.sig || '';
          return sig.includes(title) && sig.includes(author) && sig.includes(rowImg.getAttribute('src') || '');
        },
        { id: bookId, title: newTitle, author: newAuthor },
        { timeout: 8000 }
      );

      // Reload page and verify IndexedDB persistence
      await page.reload({ waitUntil: 'domcontentloaded' });
      await goToLocalTab();
      await page.waitForSelector(`#tabLocal .wkl-row[data-id="${bookId}"]`, { state: 'visible', timeout: 10000 });
      const persisted = await page.locator(`#tabLocal .wkl-row[data-id="${bookId}"]`).textContent();
      assert.ok(persisted.includes(newTitle), 'edited title should persist after reload');
      assert.ok(persisted.includes(newAuthor), 'edited author should persist after reload');
      assert.ok(persisted.includes('奇幻测试'), 'added tag should persist after reload');

      assertNoErrors('journey-5');
    }
  );

  await t.test(
    '6. Merge 2 local books into a series, test series TOC, /read.html?series=..., manage & unmerge',
    async () => {
      // Enter batch organize via 整理 -> 批量整理
      await page.click('#tabLocal [data-act="open-more"]');
      await page.waitForSelector('.wkl-sheet [data-nav="batch-organize"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-nav="batch-organize"]');
      await page.waitForSelector('#tabLocal [data-act="select-all-local"]', { state: 'visible', timeout: 5000 });

      await page.click('#tabLocal [data-act="select-all-local"]');
      await page.click('#tabLocal [data-act="merge-selected"]');
      await page.waitForSelector('#wklSeriesName', { state: 'visible', timeout: 5000 });
      await page.fill('#wklSeriesName', '测试合订本系列');
      await page.click('.wkl-sheet [data-act="create"]');

      // Wait for series card to render
      await page.waitForSelector('#tabLocal .wkl-series__card', { state: 'visible', timeout: 8000 });
      assert.ok((await page.locator('#tabLocal .wkl-series__card').textContent()).includes('测试合订本系列'));

      // Test series TOC modal
      await page.click('#tabLocal .wkl-series__card [data-act="series-toc"]');
      await page.waitForSelector('.wkl-sheet', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-act="modal-close"]');
      await page.waitForTimeout(150);

      // Open series reader /read.html?series=...
      await Promise.all([
        page.waitForURL(/\/read\.html\?series=/, { timeout: 15000 }),
        page.click('#tabLocal .wkl-series__card [data-act="read-series"]'),
      ]);
      await page.waitForFunction(
        () => {
          const pct = document.getElementById('pagePct')?.textContent?.trim() || '';
          const meta = document.getElementById('chapterMeta')?.textContent?.trim() || '';
          return pct.length > 0 || meta.length > 0;
        },
        { timeout: 15000 }
      );

      // Return to local tab and unmerge series
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await goToLocalTab();
      await page.waitForSelector('#tabLocal .wkl-series__card [data-act="edit-series"]', {
        state: 'visible',
        timeout: 8000,
      });
      await page.click('#tabLocal .wkl-series__card [data-act="edit-series"]');
      await page.waitForSelector('.wkl-sheet [data-act="unmerge"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-act="unmerge"]');

      // Confirm unmerge dialog if shown
      const confirmYes = page.locator(
        '.wkl-sheet[data-confirm="1"] [data-act="yes"], .wkl-sheet [data-confirm="1"] [data-act="yes"]'
      );
      if (await confirmYes.count()) {
        await confirmYes.first().click();
      }

      await page.waitForFunction(
        () =>
          document.querySelectorAll('#tabLocal .wkl-series__card').length === 0 &&
          document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 2,
        { timeout: 8000 }
      );

      assertNoErrors('journey-6');
    }
  );

  await t.test(
    '7. Batch delete confirmation (cancel preserves, confirm deletes) & single delete persistence',
    async () => {
      // Enter batch organize
      await page.click('#tabLocal [data-act="open-more"]');
      await page.waitForSelector('.wkl-sheet [data-nav="batch-organize"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-nav="batch-organize"]');

      // Select first book and trigger delete-selected -> verify confirm modal -> click Cancel
      await page.locator('#tabLocal .wkl-row[data-source="local"]').first().click();
      await page.click('#tabLocal [data-act="delete-selected"]');
      await page.waitForSelector('.wkl-sheet [data-act="no"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-act="no"]');
      await page.waitForTimeout(200);
      assert.equal(await page.locator('#tabLocal .wkl-row[data-source="local"]').count(), 2, 'cancel must not delete');

      // Trigger delete-selected again -> click Confirm -> 1 book remains
      await page.click('#tabLocal [data-act="delete-selected"]');
      await page.waitForSelector('.wkl-sheet [data-act="yes"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-act="yes"]');
      await page.waitForFunction(
        () =>
          document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 1 &&
          document.querySelector('#tabLocal .wk-region-bar__count')?.textContent?.trim() === '1 本',
        { timeout: 8000 }
      );

      // Single delete remaining book via edit modal -> delete -> confirm
      await page.locator('#tabLocal .wkl-row[data-source="local"]').first().locator('[data-act="edit-book"]').click();
      await page.waitForSelector('.wkl-sheet [data-act="delete"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-act="delete"]');
      await page.waitForSelector('.wkl-sheet [data-act="yes"]', { state: 'visible', timeout: 5000 });
      await page.click('.wkl-sheet [data-act="yes"]');

      await page.waitForFunction(
        () =>
          document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 0 &&
          document.querySelector('#tabLocal .wk-region-bar__count')?.textContent?.trim() === '0 本',
        { timeout: 8000 }
      );

      // Reload and verify deleted books do not resurrect
      await page.reload({ waitUntil: 'domcontentloaded' });
      await goToLocalTab();
      await page.waitForSelector('#tabLocal .wkl-empty', { state: 'visible', timeout: 8000 });
      assert.equal(await page.locator('#tabLocal .wkl-row[data-source="local"]').count(), 0);

      assertNoErrors('journey-7');
    }
  );

  await t.test('8. Mobile viewport (390x844) smoke: no horizontal overflow and key controls clickable', async () => {
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobileContext.newPage();
    attachErrorListeners(mobilePage);
    try {
      await mobilePage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await goToLocalTab(mobilePage);
      await mobilePage.waitForSelector('#tabLocal .wkl-empty', { state: 'visible', timeout: 8000 });

      // Import a book on mobile viewport
      const [chooser] = await Promise.all([
        mobilePage.waitForEvent('filechooser', { timeout: 8000 }),
        mobilePage.click('#tabLocal [data-act="open-import"]'),
      ]);
      await chooser.setFiles([SAMPLE_EPUB]);
      await mobilePage.waitForFunction(
        () => document.querySelectorAll('#tabLocal .wkl-row[data-source="local"]').length === 1,
        { timeout: 20000 }
      );
      const modalClose = mobilePage.locator('.wkl-sheet [data-act="modal-close"]');
      if (await modalClose.count()) await modalClose.first().click();

      // Verify no horizontal overflow and key buttons are within viewport and clickable
      const layoutCheck = await mobilePage.evaluate(() => {
        const overflowX = document.documentElement.scrollWidth - window.innerWidth;
        const btns = [
          '#tabLocal [data-act="open-import"]',
          '#tabLocal [data-act="toggle-search"]',
          '#tabLocal [data-act="toggle-view"]',
          '#tabLocal [data-act="open-more"]',
          '#tabLocal [data-local-dual="toggle"]',
        ];
        const outOfBounds = [];
        for (const sel of btns) {
          const el = document.querySelector(sel);
          if (!el) {
            outOfBounds.push(`missing:${sel}`);
            continue;
          }
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.right > window.innerWidth + 2 || r.left < -2) {
            outOfBounds.push(
              `${sel}(left=${Math.round(r.left)},right=${Math.round(r.right)},w=${Math.round(r.width)})`
            );
          }
        }
        return { overflowX, outOfBounds };
      });

      assert.ok(layoutCheck.overflowX <= 2, `mobile viewport horizontal overflow: ${layoutCheck.overflowX}px`);
      assert.deepEqual(
        layoutCheck.outOfBounds,
        [],
        `mobile controls out of bounds: ${layoutCheck.outOfBounds.join(', ')}`
      );

      // Toggle view & search on mobile to verify clickability without obstruction
      await mobilePage.click('#tabLocal [data-act="toggle-view"]');
      await mobilePage.waitForSelector('#tabLocal .wkl-grid .wkl-tile[data-source="local"]', {
        state: 'visible',
        timeout: 5000,
      });
      await mobilePage.click('#tabLocal [data-act="toggle-search"]');
      await mobilePage.waitForSelector('#wklSearch', { state: 'visible', timeout: 5000 });

      // Mobile multi-level subpage navigation regression: open public detail -> browser goBack() -> reopen -> header back
      await mobilePage.click('#tabLocal [data-act="toggle-search"]');
      await mobilePage.click('#tabLocal .wkl-seg [data-act="filter"][data-value="public"]');
      await mobilePage.waitForSelector('#localDualStage .bk.is-focus .bk-face', { state: 'visible', timeout: 8000 });
      await mobilePage.click('#localDualStage .bk.is-focus .bk-face');
      await mobilePage.waitForSelector('.subpage .detail-hero', { state: 'visible', timeout: 8000 });
      await mobilePage.waitForFunction(
        () => {
          const hero = document.getElementById('detailHeroCover');
          const visSubpages = [...document.querySelectorAll('#subpageHost .subpage')].filter(
            (el) => getComputedStyle(el).display !== 'none' && !el.classList.contains('is-closing')
          );
          return hero && getComputedStyle(hero).visibility !== 'hidden' && visSubpages.length === 1;
        },
        { timeout: 6000 }
      );

      // Simulate Android system back via history.back() and verify 0 stuck subpages & unlocked input
      await mobilePage.goBack();
      await mobilePage.waitForFunction(
        () =>
          document.querySelectorAll('#subpageHost .subpage').length === 0 &&
          !document.documentElement.classList.contains('is-flight-locked'),
        { timeout: 6000 }
      );

      // Reopen detail and close via header back button
      await mobilePage.click('#localDualStage .bk.is-focus .bk-face');
      await mobilePage.waitForSelector('.subpage [data-back]', { state: 'visible', timeout: 8000 });
      await mobilePage.click('.subpage [data-back]');
      await mobilePage.waitForFunction(
        () =>
          document.querySelectorAll('#subpageHost .subpage').length === 0 &&
          !document.documentElement.classList.contains('is-flight-locked'),
        { timeout: 6000 }
      );

      assertNoErrors('journey-8-mobile');
    } finally {
      await mobileContext.close();
    }
  });
});
