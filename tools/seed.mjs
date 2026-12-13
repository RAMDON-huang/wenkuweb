#!/usr/bin/env node
/**
 * 显式灌入内置 12 本轻量示例书库（从 samples/ 读取并写入 data/）。
 * 安全保护：若目标 data/library.json 已存在，默认拒绝覆盖，防止误覆盖用户书库；
 * 如确实需要重置，请显式传入 --force。
 *
 * 用法：
 *   node tools/seed.mjs          # 仅在 data/library.json 不存在时灌入
 *   node tools/seed.mjs --force  # 强制覆盖
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from '../server/atomic.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SAMPLES_DIR = path.join(ROOT, 'samples');
const SAMPLES_INDEX = path.join(SAMPLES_DIR, 'index.json');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const force = process.argv.includes('--force');

const targetLib = path.join(DATA_DIR, 'library.json');
if (!force && fs.existsSync(targetLib)) {
  console.log(`[seed] 跳过：${targetLib} 已存在（保护现有书库不被覆盖；如需强制重置请加 --force）。`);
  process.exit(0);
}

if (!fs.existsSync(SAMPLES_INDEX)) {
  console.error(`[seed] 错误：未找到示例清单 ${SAMPLES_INDEX}。`);
  process.exit(1);
}

function deterministicUuid(key) {
  const hex = crypto.createHash('sha256').update(`wenkuweb-sample:${key}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

const rawIndex = JSON.parse(await fsp.readFile(SAMPLES_INDEX, 'utf8'));
if (!Array.isArray(rawIndex) || rawIndex.length === 0) {
  console.error(`[seed] 错误：${SAMPLES_INDEX} 为空或格式无效。`);
  process.exit(1);
}

const epubDir = path.join(DATA_DIR, 'epub');
const coversDir = path.join(DATA_DIR, 'covers');
await fsp.mkdir(epubDir, { recursive: true });
await fsp.mkdir(coversDir, { recursive: true });

const baseTs = Date.now();
const library = [];

for (let i = 0; i < rawIndex.length; i += 1) {
  const item = rawIndex[i];
  const file = String(item?.file || '').trim();
  if (!file) {
    console.error(`[seed] 错误：samples/index.json 第 ${i + 1} 项缺少 file 字段。`);
    process.exit(1);
  }
  const srcEpub = path.join(SAMPLES_DIR, file);
  if (!fs.existsSync(srcEpub)) {
    console.error(`[seed] 错误：未找到示例文件 ${srcEpub}。`);
    process.exit(1);
  }

  const id = deterministicUuid(file);
  const dstEpub = path.join(epubDir, `${id}.epub`);
  await fsp.copyFile(srcEpub, dstEpub);
  const stat = await fsp.stat(dstEpub);

  const stem = path.basename(file, path.extname(file));
  const srcCover = path.join(SAMPLES_DIR, `${stem}.jpg`);
  let hasCover = false;
  if (fs.existsSync(srcCover)) {
    await fsp.copyFile(srcCover, path.join(coversDir, `${id}.jpg`));
    hasCover = true;
  }

  library.push({
    id,
    title: String(item.title || stem),
    author: String(item.author || '佚名'),
    size: stat.size,
    hasCover,
    addedAt: baseTs + i * 10,
  });
}

await atomicWrite(targetLib, `${JSON.stringify(library, null, 2)}\n`);
console.log(`[seed] 已将 ${library.length} 本内置示例书写入 ${DATA_DIR}。`);
