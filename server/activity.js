import fsp from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 1024 * 1024;

/**
 * 轻量活动日志：追加写 JSONL，记录书库录入与系列巡检。
 * @param {{ file?: string, maxEntries?: number, logger?: Console }} [options]
 */
export function createActivityLog({ file, maxEntries = 2000, logger = console } = {}) {
  let chain = Promise.resolve();

  async function readAll() {
    try {
      const text = await fsp.readFile(file, 'utf8');
      const out = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line));
        } catch {
          /* 跳过损坏行 */
        }
      }
      return out;
    } catch (error) {
      if (error?.code !== 'ENOENT') logger.error?.('[activity] 读取失败:', error?.message || error);
      return [];
    }
  }

  function append(entry) {
    chain = chain
      .then(async () => {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const record = { at: Date.now(), ...entry };
        await fsp.appendFile(file, JSON.stringify(record) + '\n', 'utf8');
        const st = await fsp.stat(file).catch(() => null);
        if (st && st.size > MAX_BYTES) {
          const entries = await readAll();
          await fsp.writeFile(
            file,
            entries
              .slice(-maxEntries)
              .map((e) => JSON.stringify(e))
              .join('\n') + '\n',
            'utf8'
          );
        }
      })
      .catch((error) => logger.error?.('[activity] 写入失败:', error?.message || error));
    return chain;
  }

  async function list({ limit = 100, offset = 0, type = '' } = {}) {
    await chain.catch(() => {});
    const entries = await readAll();
    const filtered = type ? entries.filter((e) => e.type === type) : entries;
    const total = filtered.length;
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const end = Math.max(0, total - safeOffset);
    const start = Math.max(0, end - safeLimit);
    return { total, items: filtered.slice(start, end).reverse() };
  }

  return { append, list, file };
}
