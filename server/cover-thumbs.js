// On-demand cover thumbnails.
//
// The shelf used to download the original cover JPEG (600 KB – 2.3 MB each)
// for every card, which made the first visit transfer ~24 MB. This module
// resizes covers to WebP with cwebp and caches the result under
// `data/cache/covers/<bookId>-<width>.webp`. A missing cwebp (or any resize
// failure) lets the caller fall back to the original JPEG, so thumbnails are a
// pure optimization and never a hard dependency.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const COVER_THUMB_WIDTHS = Object.freeze([120, 240, 320, 480, 640, 960, 1280]);

const MAX_CONCURRENT = 3;
let running = 0;
const waiting = [];
const inFlight = new Map();
let cwebpAvailable = null;

function withSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      running += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          running -= 1;
          const next = waiting.shift();
          if (next) next();
        });
    };
    if (running < MAX_CONCURRENT) run();
    else waiting.push(run);
  });
}

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

async function hasCwebp() {
  if (cwebpAvailable !== null) return cwebpAvailable;
  try {
    await execFileAsync('cwebp', ['-version'], { timeout: 3000, stdio: 'ignore' });
    cwebpAvailable = true;
  } catch {
    cwebpAvailable = false;
  }
  return cwebpAvailable;
}

/** Snap a requested width to the fixed set so cache keys stay bounded. */
export function normalizeCoverWidth(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  let best = COVER_THUMB_WIDTHS[0];
  for (const width of COVER_THUMB_WIDTHS) {
    if (Math.abs(width - value) < Math.abs(best - value)) best = width;
  }
  return best;
}

function thumbsDir(cacheDir) {
  return path.join(cacheDir, 'covers');
}

/**
 * Return the path of a cached WebP thumbnail, generating it on first use.
 * Resolves to null when the thumbnail cannot be produced.
 */
export async function ensureCoverThumb({ id, width, srcFile, cacheDir }) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(id || ''))) return null;
  if (!COVER_THUMB_WIDTHS.includes(width)) return null;
  if (!(await hasCwebp())) return null;

  const srcStat = await fsp.stat(srcFile).catch(() => null);
  if (!srcStat?.isFile()) return null;

  const dir = thumbsDir(cacheDir);
  const dest = path.join(dir, `${id}-${width}.webp`);
  const cached = await fsp.stat(dest).catch(() => null);
  if (cached?.isFile() && cached.mtimeMs >= srcStat.mtimeMs && cached.size > 0) return dest;

  const key = dest;
  if (inFlight.has(key)) return inFlight.get(key);

  const job = withSlot(async () => {
    await fsp.mkdir(dir, { recursive: true });
    const temp = path.join(dir, `.tmp-${id}-${width}-${process.pid}-${Date.now().toString(36)}.webp`);
    try {
      await execFileAsync(
        'cwebp',
        ['-quiet', '-q', '80', '-m', '4', '-resize', String(width), '0', srcFile, '-o', temp],
        { timeout: 20000, maxBuffer: 1024 * 1024 }
      );
      const out = await fsp.stat(temp).catch(() => null);
      if (!out?.isFile() || out.size === 0) return null;
      await fsp.rename(temp, dest);
      return dest;
    } catch (error) {
      console.error(`[cover-thumb] ${id} ${width}px failed:`, error?.message || error);
      return null;
    } finally {
      fsp.rm(temp, { force: true }).catch(() => {});
    }
  }).finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}

/** Drop generated thumbnails after a cover is replaced or removed. */
export async function clearCoverThumbs(cacheDir, id) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(id || ''))) return;
  const dir = thumbsDir(cacheDir);
  let entries = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  const prefix = `${id}-`;
  await Promise.all(
    entries
      .filter((name) => name.startsWith(prefix) && name.endsWith('.webp'))
      .map((name) => fsp.rm(path.join(dir, name), { force: true }).catch(() => {}))
  );
}

export function coverThumbExists(cacheDir, id, width) {
  try {
    return fs.statSync(path.join(thumbsDir(cacheDir), `${id}-${width}.webp`)).size > 0;
  } catch {
    return false;
  }
}
