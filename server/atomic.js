// Single atomic write helper. The temp name is unique per caller so two
// concurrent writers (progress debounce + sendBeacon, multi-tab save) can never
// race on the same `.tmp` path and turn a normal save into ENOENT.
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

function tempName(file) {
  const suffix = `${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(5).toString('hex')}`;
  return `${file}.${suffix}.tmp`;
}

async function renameWithRetry(temp, file) {
  try {
    await fsp.rename(temp, file);
    return;
  } catch (firstError) {
    // Windows antivirus/indexers can transiently lock either path.
    await new Promise((resolve) => setTimeout(resolve, 25));
    try {
      await fsp.rename(temp, file);
      return;
    } catch (secondError) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      secondError.firstError = firstError;
      throw secondError;
    }
  }
}

/**
 * Write a file atomically: unique temp in the same directory, fsync-ish write,
 * then rename with one retry. Throws on failure; callers decide the response.
 */
export async function atomicWrite(file, data, encoding) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = tempName(file);
  try {
    await fsp.writeFile(temp, data, encoding);
    await renameWithRetry(temp, file);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
