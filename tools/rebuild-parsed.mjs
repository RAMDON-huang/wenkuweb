#!/usr/bin/env node
/**
 * 手动重建/增量预解析 data/parsed/<bookId>/ 静态产物。
 * 用法：
 *   node tools/rebuild-parsed.mjs                 # 增量解析全部未解析书籍（按 sha256 幂等跳过）
 *   node tools/rebuild-parsed.mjs --force         # 强制全量重建
 *   node tools/rebuild-parsed.mjs --id <bookId>   # 仅解析指定书籍
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEpubToDisk } from '../server/chapter-parser.js';
import { atomicWrite } from '../server/atomic.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const EPUB_DIR = path.join(DATA, 'epub');
const PARSED_DIR = path.join(DATA, 'parsed');
const LIB_FILE = path.join(DATA, 'library.json');

const args = process.argv.slice(2);
const force = args.includes('--force');
const idIdx = args.indexOf('--id');
const onlyId = idIdx >= 0 ? args[idIdx + 1] : '';

const raw = JSON.parse(await fsp.readFile(LIB_FILE, 'utf8'));
const books = Array.isArray(raw) ? raw : raw.books || [];
const targets = onlyId ? books.filter((b) => b.id === onlyId) : books;

let okCount = 0;
let skipCount = 0;
let failCount = 0;
let dirty = false;

for (const book of targets) {
  const epubPath = path.join(EPUB_DIR, `${book.id}.epub`);
  if (!fs.existsSync(epubPath)) {
    console.warn(`[skip] ${book.id} (${book.title}): epub missing`);
    continue;
  }
  const t0 = Date.now();
  try {
    const res = await parseEpubToDisk({
      bookId: book.id,
      epubPath,
      parsedRoot: PARSED_DIR,
      bookMeta: book,
      force,
    });
    if (book.parsed !== true) {
      book.parsed = true;
      dirty = true;
    }
    if (res.skipped) {
      skipCount++;
      console.log(`[skip] ${book.id} (${book.title}) sha256 unchanged`);
    } else {
      okCount++;
      console.log(
        `[ok] ${book.id} (${book.title}): ${res.meta.chapters.length} ch, ${Date.now() - t0}ms`
      );
    }
  } catch (err) {
    failCount++;
    book.parsed = false;
    dirty = true;
    console.error(`[fail] ${book.id} (${book.title}):`, err?.message || err);
  }
}

if (dirty) {
  const out = Array.isArray(raw) ? books : { ...raw, books };
  await atomicWrite(LIB_FILE, JSON.stringify(out, null, 2), 'utf8');
}

console.log(`\n[rebuild-parsed] done: parsed=${okCount}, skipped=${skipCount}, failed=${failCount}`);
if (failCount > 0) process.exitCode = 1;
