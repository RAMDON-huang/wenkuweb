import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProgressStore } from '../server/progress-store.js';

test('server/progress-store: save, load, knownUpdatedAt conflict, force overwrite, export/restore, and purge', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wk-progress-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const store = createProgressStore({ progressDir: dir });

  assert.deepEqual(await store.loadProgress('reader_a'), {});

  const first = await store.saveProgress('reader_a', 'book1', 'epubcfi(/6/2)', 25);
  assert.equal(first.stale, false);
  assert.equal(first.progress.cfi, 'epubcfi(/6/2)');
  assert.equal(first.progress.percent, 25);

  // knownUpdatedAt older than stored updatedAt -> rejected as stale
  const staleRes = await store.saveProgress('reader_a', 'book1', 'epubcfi(/6/4)', 10, {
    knownUpdatedAt: first.progress.updatedAt - 1000,
  });
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.progress.cfi, 'epubcfi(/6/2)');

  // force=true overrides even with stale knownUpdatedAt
  const forced = await store.saveProgress('reader_a', 'book1', 'epubcfi(/6/6)', 80, {
    knownUpdatedAt: 1,
    force: true,
  });
  assert.equal(forced.stale, false);
  assert.equal(forced.progress.percent, 80);

  const loaded = await store.loadProgress('reader_a');
  assert.equal(loaded.book1.percent, 80);

  const decorated = store.withProgress([{ id: 'book1' }, { id: 'book2' }], loaded);
  assert.equal(decorated[0].progress.percent, 80);
  assert.equal(decorated[1].progress, null);

  const exported = await store.exportAnonymousProgress();
  assert.ok(exported.reader_a?.book1);

  const restoredCount = await store.restoreAnonymousProgress({
    reader_b: { book1: { cfi: 'c', percent: 50, updatedAt: 1000 } },
    bad: { book1: {} }, // id shorter than 6 chars -> skipped
  });
  assert.equal(restoredCount, 1);

  const purged = await store.purgeProgressForBook('book1');
  assert.equal(purged, 2);
  assert.deepEqual(await store.loadProgress('reader_a'), {});
  assert.deepEqual(await store.loadProgress('reader_b'), {});
});
