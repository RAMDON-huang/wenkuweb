/**
 * public/js/dictionary.js — 本地 StarDict 词典引擎（子任务 B-2）
 *
 * 纯浏览器实现，不依赖服务端：
 *   - 解析 StarDict 文件组：同名 .ifo + .idx/.idx.gz + .dict/.dict.dz（.syn 可选）；
 *   - .dict.dz 用 DecompressionStream('gzip') 解压；
 *   - 索引与正文写入 IndexedDB，刷新后仍可查；正文按 Blob 切片读取，不整本进内存；
 *   - 多词典查询、启用/停用、删除。
 *
 * ES module：可 `import('/js/dictionary.js')`；同时挂到 window.wkDictionary。
 *
 * 对外契约（B-1）：
 *   init(): Promise<void>
 *   importFiles(files: FileList|File[]): Promise<{added: string[], errors: string[]}>
 *   list(): Promise<Array<{id,name,wordCount,size,enabled}>>
 *   remove(id): Promise<void>
 *   lookup(text): Promise<{ok:boolean, results:Array<{dict,word,definition}>}>
 *   ready: boolean
 * 额外只读项：
 *   hasDicts: boolean（是否已导入过任何词典，不区分启用状态）
 * 额外管理方法：
 *   setEnabled(id, enabled): Promise<void>
 * lookup 结果额外带 timing: {idbMs, queryMs, totalMs}，便于诊断，可忽略。
 * definition 为纯文本（已去 HTML 标记、多字段用换行分隔），直接按文本渲染。
 */

const DB_NAME = 'wk-star-dict';
const DB_VERSION = 1;
const STORE_META = 'dictionaries';
const STORE_INDEX = 'indexes';
const STORE_DATA = 'data';

const MAX_DICTS = 64;
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_DEFINITION_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 1000000;
const MAX_QUERY_RUNES = 128;
const MAX_RESULTS_PER_DICT = 8;
const MAX_WORD_BYTES = 255;
const MAX_LOADED_DICTS = 4;

const INDEX_MAGIC = 'WKDIDX01';
const INDEX_HEADER_BYTES = 32;
const INDEX_ENTRY_BYTES = 12;
const SUPPORTED_TYPES = new Set(['m', 'h', 'g', 't', 'x', 'y', 'k', 'w', 'n']);
const FILE_SUFFIXES = ['.idx.gz', '.dict.dz', '.idx', '.dict', '.ifo', '.syn', '.mdx', '.mdd', '.mobi', '.prc', '.azw'];

// MDict 2.x（MDX/MDD）限制：与 Flutter 版 dictionary_validation.dart 对齐。
const MDX_MAGIC = 'WKMDX01';
const MDX_MAX_FILE_BYTES = 512 * 1024 * 1024;
const MDX_MAX_HEADER_BYTES = 1024 * 1024;
const MDX_MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const MDX_MAX_KEYS_BYTES = 64 * 1024 * 1024;
const MDX_MAX_RECORDS_BYTES = 512 * 1024 * 1024;
const MDX_MAX_RESPONSE_IMAGES = 6;
const MDX_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MDX_MAX_IMAGE_TOTAL = 16 * 1024 * 1024;

// Kindle MOBI7 词典（PalmDOC 文本 + idx:orth 标记）。
const MOBI_MAX_TEXT_BYTES = 128 * 1024 * 1024;
const MOBI_MAX_DEFINITION_BYTES = 2 * 1024 * 1024;
const MOBI_MAX_MARKUP_HTML = 16 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* 模块状态                                                           */
/* ------------------------------------------------------------------ */

let database = null;
let dbPromise = null;
let initPromise = null;
let ready = false;
/** @type {Array<object>} 已导入词典的元数据（按导入顺序） */
let metas = [];
/** 已加载的索引/正文缓存（LRU，正文为 Blob 句柄，不是整本字节） */
const loaded = new Map();
const loading = new Map();
let mutationChain = Promise.resolve();
let strictDecoder = null;
let entityDecoder = null;

/* ------------------------------------------------------------------ */
/* IndexedDB 基础设施                                                  */
/* ------------------------------------------------------------------ */

function idbResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB 操作失败'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('词典数据库事务失败'));
    tx.onabort = () => reject(tx.error || new Error('词典数据库事务已中止'));
  });
}

function openDatabase() {
  if (database) return Promise.resolve(database);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前浏览器不支持 IndexedDB，无法保存本地词典'));
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(new Error(`词典数据库无法打开：${errorText(error)}`));
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of [STORE_META, STORE_INDEX, STORE_DATA]) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      database = request.result;
      database.onversionchange = () => {
        try {
          database.close();
        } catch {
          // 已被关闭
        }
        database = null;
        dbPromise = null;
      };
      resolve(database);
    };
    request.onerror = () => reject(new Error(`词典数据库打开失败：${request.error?.message || '未知错误'}`));
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

function validMeta(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    value.id.length <= 80 &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    value.name.length <= 160 &&
    Number.isSafeInteger(value.wordCount) &&
    value.wordCount >= 0 &&
    value.wordCount <= MAX_ENTRIES &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    typeof value.enabled === 'boolean' &&
    Number.isSafeInteger(value.order)
  );
}

async function readMetasFromDatabase() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_META, 'readonly');
  const done = transactionDone(tx);
  const raw = await idbResult(tx.objectStore(STORE_META).getAll());
  await done;
  return Array.isArray(raw) ? raw.filter(validMeta).sort((a, b) => a.order - b.order) : [];
}

function exclusive(task) {
  const run = mutationChain.then(task, task);
  mutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/* ------------------------------------------------------------------ */
/* 对外生命周期                                                        */
/* ------------------------------------------------------------------ */

/** 打开数据库并载入词典目录；可重复调用。 */
export function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const all = await readMetasFromDatabase();
    metas = all;
    ready = true;
  })().catch((error) => {
    ready = false;
    initPromise = null;
    throw error instanceof Error ? error : new Error(errorText(error));
  });
  return initPromise;
}

async function ensureInit() {
  if (!ready) await init();
}

/** 列出所有已导入词典（含停用项）。 */
export async function list() {
  await ensureInit();
  return metas.map((meta) => ({
    id: meta.id,
    name: meta.name,
    wordCount: meta.wordCount,
    size: meta.size,
    enabled: meta.enabled,
    format: meta.format || 'stardict',
  }));
}

/* ------------------------------------------------------------------ */
/* 导入                                                               */
/* ------------------------------------------------------------------ */

/**
 * 导入 StarDict 文件组。一次可选择多本词典的完整文件组，逐本提交：
 * 一本失败不影响其他本，也不替换已导入的词典。
 * added 为成功导入的词典显示名，errors 为逐文件/逐词典的明确错误。
 */
export function importFiles(files) {
  return exclusive(async () => {
    await ensureInit();
    const added = [];
    const errors = [];

    const selection = collectFileSelection(files, errors);
    const groups = groupSelection(selection, errors);

    for (const group of groups) {
      if (metas.length >= MAX_DICTS) {
        errors.push(`最多保留 ${MAX_DICTS} 部词典，请先删除不用的词典`);
        break;
      }
      try {
        let meta;
        if (group.format === 'mdict') meta = await importMdictGroup(group);
        else if (group.format === 'mobi') meta = await importMobiGroup(group);
        else meta = await importGroup(group);
        added.push(meta.name);
      } catch (error) {
        const label = group.label || (group.ifo && group.ifo.name) || (group.files[0] && group.files[0].name) || '词典';
        errors.push(`${label}：${errorText(error)}`);
      }
    }

    return { added, errors };
  });
}

function collectFileSelection(files, errors) {
  if (!files) {
    errors.push('请选择 StarDict（.ifo/.idx/.dict）、MDict（.mdx/.mdd）或 Kindle MOBI 词典文件');
    return [];
  }
  let items;
  try {
    items = Array.from(files);
  } catch {
    items = null;
  }
  if (!items && files && typeof files === 'object' && typeof files.name === 'string') items = [files];
  if (!items) {
    errors.push('请选择 StarDict（.ifo/.idx/.dict）、MDict（.mdx/.mdd）或 Kindle MOBI 词典文件');
    return [];
  }
  const result = [];
  for (const file of items) {
    if (!file || typeof file !== 'object' || typeof file.name !== 'string' || typeof file.arrayBuffer !== 'function') {
      errors.push('选择项中包含无法读取的文件');
      continue;
    }
    const name = file.name.split(/[\\/]/).pop() || '未命名文件';
    const parsed = splitSuffix(name);
    if (!parsed) {
      errors.push(`${name}：不是支持的词典文件（.ifo/.idx/.dict/.mdx/.mdd/.mobi/.prc）`);
      continue;
    }
    result.push({ ...parsed, name, file });
  }
  return result;
}

function splitSuffix(name) {
  const lower = name.toLowerCase();
  for (const suffix of FILE_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      return { suffix, stem: name.slice(0, name.length - suffix.length) };
    }
  }
  return null;
}

function groupSelection(selection, errors) {
  const groups = new Map();
  const mddFiles = [];
  for (const item of selection) {
    if (item.suffix === '.mdd') {
      mddFiles.push(item);
      continue;
    }
    if (item.suffix === '.mobi' || item.suffix === '.prc' || item.suffix === '.azw') {
      const key = `mobi:${item.stem.toLowerCase()}`;
      if (!groups.has(key)) {
        groups.set(key, { label: item.stem || item.name, format: 'mobi', kind: item.suffix, files: [] });
      }
      groups.get(key).files.push(item);
      continue;
    }
    if (item.suffix === '.mdx') {
      const key = `mdict:${item.stem.toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, { label: item.stem || item.name, format: 'mdict', files: [] });
      groups.get(key).files.push(item);
      continue;
    }
    const key = `stardict:${item.stem.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { label: item.stem || item.name, format: 'stardict', ifo: null, files: [] });
    groups.get(key).files.push(item);
  }

  // .mdd 资源：同名优先；只有一个 .mdx 时全部挂到它；多个 .mdx 且无法归属时报错。
  const mdictGroups = [...groups.values()].filter((group) => group.format === 'mdict');
  if (mddFiles.length && !mdictGroups.length) {
    errors.push(`${mddFiles[0].name}：.mdd 需要与同名 .mdx 一起选择`);
  }
  for (const mdd of mddFiles) {
    const sameStem = mdictGroups.filter((group) => group.label.toLowerCase() === mdd.stem.toLowerCase());
    if (sameStem.length === 1) {
      sameStem[0].files.push(mdd);
    } else if (mdictGroups.length === 1) {
      mdictGroups[0].files.push(mdd);
    } else if (!mdictGroups.length) {
      // 已统一报错
    } else {
      errors.push(`${mdd.name}：找到多个 .mdx，无法判断 .mdd 属于哪一部词典`);
    }
  }

  for (const group of groups.values()) {
    if (group.format === 'mdict') {
      const mdx = group.files.filter((item) => item.suffix === '.mdx');
      if (mdx.length > 1) {
        errors.push(`${group.label}：选择了多个同名 .mdx 文件，请分开导入`);
        group.skip = true;
        continue;
      }
      group.mdx = mdx[0] || null;
      group.label = group.mdx ? group.mdx.stem || group.mdx.name : group.label;
      group.resources = group.files.filter((item) => item.suffix === '.mdd');
      continue;
    }
    if (group.format === 'mobi') {
      if (group.files.length > 1) {
        errors.push(`${group.label}：一次只能导入一个同名 MOBI 词典文件`);
        group.skip = true;
      }
      continue;
    }
    const ifos = group.files.filter((item) => item.suffix === '.ifo');
    if (ifos.length > 1) {
      errors.push(`${group.label}：选择了多个同名 .ifo 文件，请分开导入`);
      group.skip = true;
      continue;
    }
    group.ifo = ifos[0] || null;
    if (group.ifo) group.label = group.ifo.stem || group.ifo.name;
    if (!group.ifo) {
      const hasCore = group.files.some((item) => item.suffix !== '.ifo');
      if (hasCore) errors.push(`${group.label}：缺少 .ifo 文件，请把同一词库的 .ifo/.idx/.dict 一起选择`);
      group.skip = true;
    }
  }
  return [...groups.values()].filter((group) => !group.skip);
}

function pickOne(group, suffixes, label) {
  const found = group.files.filter((item) => suffixes.includes(item.suffix));
  if (!found.length) throw new Error(`缺少${label}文件（${suffixes.join(' / ')}）`);
  if (found.length > 1) throw new Error(`同时选择了多个${label}文件，请只保留一份（${suffixes.join(' / ')}）`);
  return found[0];
}

async function importGroup(group) {
  const ifoEntry = group.ifo;
  const idxEntry = pickOne(group, ['.idx', '.idx.gz'], '词条索引');
  const dictEntry = pickOne(group, ['.dict', '.dict.dz'], '词典正文');

  for (const item of group.files) {
    if (!Number.isFinite(item.file.size) || item.file.size <= 0) throw new Error('文件为空，无法导入');
    if (item.file.size > MAX_SOURCE_BYTES) throw new Error('单个词典文件需要在 512 MiB 以内');
  }

  const ifo = parseIfo(await readTextFile(ifoEntry.file, 1024 * 1024, 'IFO 文件'));
  const info = readIfoInfo(ifo);

  const sourceBytes = group.files.reduce((sum, item) => sum + item.file.size, 0);
  if (sourceBytes > 1024 * 1024 * 1024) throw new Error('一次导入的词典文件不能超过 1 GiB');

  // 词条索引
  const idxBytes =
    idxEntry.suffix === '.idx.gz'
      ? await decompressToBytes(idxEntry.file, MAX_INDEX_BYTES, '词条索引')
      : await readBytes(idxEntry.file, MAX_INDEX_BYTES, '词条索引');
  if (idxBytes.byteLength !== info.idxfilesize) {
    throw new Error('索引大小与 .ifo 记录的 idxfilesize 不一致');
  }
  const baseEntries = parseIdx(idxBytes, info);
  let entries = baseEntries;

  // 同义词（可选）
  const synEntry = group.files.find((item) => item.suffix === '.syn') || null;
  if (synEntry) {
    if (info.synwordcount == null) throw new Error('.syn 同义词文件存在，但 .ifo 缺少 synwordcount');
    const synBytes = await readBytes(synEntry.file, MAX_INDEX_BYTES, '同义词索引');
    entries = appendSynonyms(synBytes, baseEntries, info.synwordcount);
  } else if (info.synwordcount != null && info.synwordcount > 0) {
    throw new Error('.ifo 声明了 synwordcount，但缺少同名 .syn 同义词文件');
  }

  // 词典正文：.dict 直接作为 Blob 存入 IndexedDB；.dict.dz 只在这里解压一次
  let dataBlob;
  let dataLength;
  if (dictEntry.suffix === '.dict') {
    dataBlob = dictEntry.file;
    dataLength = dictEntry.file.size;
  } else {
    dataBlob = await decompressToBlob(dictEntry.file, MAX_SOURCE_BYTES, '词典正文');
    dataLength = dataBlob.size;
  }
  if (!Number.isFinite(dataLength) || dataLength <= 0) throw new Error('词典正文为空');
  if (dataLength > MAX_SOURCE_BYTES) throw new Error('词典正文超过 512 MiB');

  for (const entry of baseEntries) checkEntryRange(entry, dataLength);

  // 与 StarDict 一致的排序：ASCII 大小写折叠优先，再比原串
  for (const entry of entries) entry.fold = foldAscii(entry.word);
  entries.sort((a, b) => (a.fold < b.fold ? -1 : a.fold > b.fold ? 1 : a.word < b.word ? -1 : a.word > b.word ? 1 : 0));

  const indexBuffer = buildIndexBuffer(entries);
  const order = metas.reduce((max, meta) => Math.max(max, meta.order), 0) + 1;
  const meta = {
    id: createId(),
    name: clampRunes(info.bookname.trim(), 160) || '导入词典',
    wordCount: baseEntries.length,
    size: sourceBytes,
    enabled: true,
    format: 'stardict',
    createdAt: Date.now(),
    order,
    sameType: info.sameType || '',
    offsetBits: info.offsetBits,
    dataBytes: dataLength,
  };

  const db = await openDatabase();
  const tx = db.transaction([STORE_META, STORE_INDEX, STORE_DATA], 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore(STORE_META).add(meta);
  tx.objectStore(STORE_INDEX).put({ id: meta.id, index: indexBuffer });
  tx.objectStore(STORE_DATA).put({ id: meta.id, data: dataBlob, length: dataLength });
  await done;

  metas = [...metas, meta].sort((a, b) => a.order - b.order);
  return meta;
}

/* ------------------------------------------------------------------ */
/* MDict（.mdx / .mdd）解析                                            */
/* ------------------------------------------------------------------ */

function beNumber(bytes, offset, width) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (width === 8) {
    const high = view.getUint32(offset);
    const low = view.getUint32(offset + 4);
    if (high > 0x1fffff) throw new Error('MDX 数字超出支持范围');
    return high * 0x100000000 + low;
  }
  if (width === 4) return view.getUint32(offset);
  if (width === 2) return view.getUint16(offset);
  if (width === 1) return view.getUint8(offset);
  throw new Error('MDX 数字宽度无效');
}

function decodeMdictHeader(bytes) {
  let text;
  if (bytes.length >= 2 && bytes[bytes.length - 1] === 0 && bytes[bytes.length - 2] === 0 && bytes.length % 2 === 0) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let out = '';
    for (let i = 0; i < bytes.length - 2; i += 2) out += String.fromCharCode(view.getUint16(i, true));
    text = out;
  } else {
    if (!bytes.length || bytes[bytes.length - 1] !== 0) throw new Error('MDX 文件头不完整');
    text = decodeUtf8(bytes.subarray(0, bytes.length - 1), 'MDX 文件头');
  }
  const fields = new Map();
  const re = /(\w+)="(.*?)"/gs;
  let match;
  while ((match = re.exec(text))) fields.set(match[1], match[2]);
  return fields;
}

function mdictEncoding(fields, isMdd) {
  const declared = (fields.get('Encoding') || (isMdd ? 'UTF-16' : 'UTF-8')).toUpperCase();
  if (declared === 'UTF-8' || declared === 'UTF8') return { encoding: 'utf-8', utf16: false };
  if (declared === 'UTF-16' || declared === 'UTF-16LE' || declared === 'UTF-16BE') {
    return { encoding: 'utf-16le', utf16: true };
  }
  throw new Error(`暂不支持此 MDX 编码：${declared}`);
}

function decodeMdictWord(bytes, encoding, label = 'MDX 词头') {
  if (encoding === 'utf-16le') {
    if (bytes.length % 2) throw new Error(`${label}的 UTF-16 长度无效`);
    try {
      return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`${label}不是有效的 UTF-16 文本`);
    }
  }
  return decodeUtf8(bytes, label);
}

async function inflateZlib(bytes, expected, label) {
  if (!bytes || bytes.length < 8) throw new Error(`${label}数据块不完整`);
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持 DecompressionStream，无法解压 MDX');
  }
  let stream;
  try {
    stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  } catch {
    throw new Error(`${label}解压失败，文件可能已损坏`);
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (expected && total > expected) {
        try {
          await reader.cancel();
        } catch {}
        throw new Error(`${label}展开后超过声明大小`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('超过声明大小')) throw error;
    throw new Error(`${label}解压失败，文件可能已损坏`);
  }
  if (expected && total !== expected) throw new Error(`${label}展开长度与声明不一致`);
  if (!total) throw new Error(`${label}解压后为空`);
  if (chunks.length === 1) return chunks[0];
  const output = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.byteLength;
  }
  return output;
}

function readKeyTerm(bytes, cursor, utf16, unit) {
  let end = cursor;
  if (utf16) {
    while (end + 1 < bytes.length) {
      if (bytes[end] === 0 && bytes[end + 1] === 0) break;
      end += 2;
    }
    if (end + 1 >= bytes.length) throw new Error('MDX 词头缺少 UTF-16 结束符');
    return { bytes: bytes.subarray(cursor, end), next: end + unit };
  }
  end = bytes.indexOf(0, cursor);
  if (end < 0) throw new Error('MDX 词头缺少结束符');
  return { bytes: bytes.subarray(cursor, end), next: end + 1 };
}

async function parseMdictDescriptor(bytes, isMdd) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (bytes.length < 32) throw new Error('MDX/MDD 文件过短，可能已损坏');
  if (bytes.length > MDX_MAX_FILE_BYTES) throw new Error('MDX/MDD 文件超过 512 MiB');
  const headerLength = beNumber(bytes, 0, 4);
  if (headerLength < 2 || headerLength > MDX_MAX_HEADER_BYTES) throw new Error('MDX/MDD 文件头大小无效');
  if (4 + headerLength + 4 > bytes.length) throw new Error('MDX/MDD 文件头不完整');
  const fields = decodeMdictHeader(bytes.subarray(4, 4 + headerLength));
  const version = Number.parseFloat(fields.get('GeneratedByEngineVersion') || '');
  if (!Number.isFinite(version) || version < 1 || version >= 3) {
    throw new Error('暂只支持 MDX/MDD 1.x、2.x，暂不支持 3.0 格式');
  }
  const rawEncrypted = fields.get('Encrypted') || 'No';
  const encrypted = rawEncrypted === 'No' ? 0 : rawEncrypted === 'Yes' ? 1 : Number(rawEncrypted);
  if (!Number.isFinite(encrypted) || encrypted < 0 || (encrypted & ~3) !== 0) throw new Error('MDX 加密标记无效');
  if (encrypted & 1) throw new Error('暂不支持正文加密的 MDX/MDD，请使用未加密词典');
  const width = version >= 2 ? 8 : 4;
  const { encoding, utf16 } = mdictEncoding(fields, isMdd);
  const unit = utf16 ? 2 : 1;
  let cursor = 4 + headerLength + 4;
  const read = (size) => {
    if (cursor + size > bytes.length) throw new Error('MDX/MDD 文件不完整或越界');
    const value = beNumber(bytes, cursor, size);
    cursor += size;
    return value;
  };

  const keyBlockCount = read(width);
  const entryCount = read(width);
  if (keyBlockCount < 1 || keyBlockCount > entryCount || entryCount < 1 || entryCount > MAX_ENTRIES) {
    throw new Error('MDX 词条或索引块数量无效');
  }
  let declaredKeyInfoSize = null;
  let keyInfoCompressedSize = 0;
  let keyBlockBytes;
  if (version >= 2) {
    declaredKeyInfoSize = read(width);
    keyInfoCompressedSize = read(width);
    keyBlockBytes = read(width);
    cursor += 4; // adler32
    if (keyInfoCompressedSize < 0 || keyInfoCompressedSize > MDX_MAX_BLOCK_BYTES + 65536) {
      throw new Error('MDX 索引说明大小无效');
    }
  } else {
    keyBlockBytes = read(width);
  }
  if (keyBlockBytes < 8 || keyBlockBytes > MDX_MAX_KEYS_BYTES) throw new Error('MDX 索引大小无效');
  const keyInfoStart = cursor;
  const keyBlocksStart = keyInfoStart + (version >= 2 ? keyInfoCompressedSize : 0);
  const keyBlocksEnd = keyBlocksStart + keyBlockBytes;
  if (keyBlocksEnd > bytes.length) throw new Error('MDX 索引块超出文件范围');
  cursor = keyBlocksEnd;

  const recordBlockCount = read(width);
  const recordEntryCount = read(width);
  const recordInfoSize = read(width);
  const recordBytes = read(width);
  if (recordBlockCount < 1 || recordBlockCount > MAX_ENTRIES || recordEntryCount !== entryCount) {
    throw new Error('MDX 正文块与词条数量不一致');
  }
  if (recordInfoSize !== recordBlockCount * width * 2 || recordInfoSize > MDX_MAX_BLOCK_BYTES) {
    throw new Error('MDX 正文块目录大小无效');
  }
  if (recordBytes < 8 || recordBytes > MDX_MAX_FILE_BYTES) throw new Error('MDX 正文大小无效');
  const recordInfoStart = cursor;
  const recordDataStart = recordInfoStart + recordInfoSize;
  if (recordDataStart + recordBytes > bytes.length) throw new Error('MDX 正文数据不完整');

  const recordBlocks = [];
  let compressedRecords = 0;
  for (let i = 0; i < recordBlockCount; i += 1) {
    const compressed = beNumber(bytes, recordInfoStart + i * width * 2, width);
    const expanded = beNumber(bytes, recordInfoStart + i * width * 2 + width, width);
    if (compressed < 8 || compressed > MDX_MAX_BLOCK_BYTES + 65536 || expanded < 8 || expanded > MDX_MAX_BLOCK_BYTES) {
      throw new Error('MDX 单个正文块大小无效');
    }
    recordBlocks.push({
      compressedOffset: recordDataStart + compressedRecords,
      compressedSize: compressed,
      expandedSize: expanded,
      payloadSize: expanded - 8,
    });
    compressedRecords += compressed;
  }
  if (compressedRecords !== recordBytes) throw new Error('MDX 正文块长度与文件声明不一致');
  let payloadTotal = 0;
  for (const block of recordBlocks) payloadTotal += block.payloadSize;

  const keyEntries = [];
  if (version >= 2) {
    let keyInfo;
    const compressedInfo = bytes.subarray(keyInfoStart, keyBlocksStart);
    if (compressedInfo.length < 8) throw new Error('MDX 索引说明不完整');
    const compression = beNumber(compressedInfo, 0, 4);
    if (compression === 1) throw new Error('暂不支持 LZO 压缩的 MDX，请使用 zlib 版本');
    if (compression !== 0 && compression !== 2) throw new Error('暂不支持此 MDX 索引压缩方式');
    if (compression === 0) {
      keyInfo = compressedInfo.subarray(8);
    } else {
      keyInfo = await inflateZlib(compressedInfo.subarray(8), declaredKeyInfoSize - 8, 'MDX 索引说明');
    }
    if (keyInfo.length + 8 !== declaredKeyInfoSize) throw new Error('MDX 索引说明长度与声明不一致');
    let pos = 0;
    const num = (size) => {
      if (pos + size > keyInfo.length) throw new Error('MDX 索引说明不完整');
      const value = beNumber(keyInfo, pos, size);
      pos += size;
      return value;
    };
    const total = num(width);
    if (total !== entryCount) throw new Error('MDX 索引说明词条数量不一致');
    const blocks = [];
    for (let i = 0; i < keyBlockCount; i += 1) {
      const count = num(width);
      if (count < 1 || count > MAX_ENTRIES) throw new Error('MDX 索引块词条数量无效');
      const firstLength = num(version >= 2 ? 2 : 1);
      const lastLength = num(version >= 2 ? 2 : 1);
      const first = readKeyTerm(keyInfo, pos, utf16, unit);
      if (first.bytes.length !== firstLength * unit) throw new Error('MDX 索引首词长度无效');
      pos = first.next;
      const last = readKeyTerm(keyInfo, pos, utf16, unit);
      if (last.bytes.length !== lastLength * unit) throw new Error('MDX 索引末词长度无效');
      pos = last.next;
      const compressed = num(width);
      const expanded = num(width);
      if (
        compressed < 8 ||
        compressed > MDX_MAX_BLOCK_BYTES + 65536 ||
        expanded < 8 ||
        expanded > MDX_MAX_BLOCK_BYTES
      ) {
        throw new Error('MDX 索引块大小无效');
      }
      blocks.push({ count, compressed, expanded });
    }
    let compressedKeys = 0;
    let expandedKeys = 0;
    for (const block of blocks) {
      compressedKeys += block.compressed;
      expandedKeys += block.expanded;
    }
    if (compressedKeys !== keyBlockBytes) throw new Error('MDX 索引块长度与文件声明不一致');
    if (expandedKeys > MDX_MAX_KEYS_BYTES) throw new Error('MDX 索引展开后超过 64 MiB');
    let blockCursor = keyBlocksStart;
    for (const block of blocks) {
      const compressed = bytes.subarray(blockCursor, blockCursor + block.compressed);
      blockCursor += block.compressed;
      // 索引块展开长度包含 8 字节块头，zlib 负载是 expanded - 8。
      const compression = beNumber(compressed, 0, 4);
      if (compression === 1) throw new Error('暂不支持 LZO 压缩的 MDX 索引');
      if (compression !== 0 && compression !== 2) throw new Error('暂不支持此 MDX 索引压缩方式');
      const expanded = await inflateZlib(compressed.subarray(8), Math.max(1, block.expanded - 8), 'MDX 索引块');
      let p = 0;
      const num2 = (size) => {
        if (p + size > expanded.length) throw new Error('MDX 索引块不完整');
        const value = beNumber(expanded, p, size);
        p += size;
        return value;
      };
      const count = num2(width);
      if (count !== block.count) throw new Error('MDX 索引块词条数量不一致');
      for (let i = 0; i < count; i += 1) {
        const offset = num2(width);
        const term = readKeyTerm(expanded, p, utf16, unit);
        p = term.next;
        const word = decodeMdictWord(term.bytes, encoding);
        if (!word.trim() || utf8ByteLength(word) > 1024) throw new Error('MDX 词头为空或过长');
        if (offset < 0 || offset >= payloadTotal) throw new Error('MDX 词条正文位置超出范围');
        keyEntries.push({ word, offset, size: 0 });
      }
      if (p !== expanded.length) throw new Error('MDX 索引块包含多余数据');
    }
  } else {
    // 1.x：索引块自描述，但压缩块没有独立长度；仅支持单块，多块明确报错。
    if (keyBlockCount > 1) throw new Error('暂不支持多索引块的 MDict 1.x 词典，请使用 2.x 版本');
    const block = bytes.subarray(keyBlocksStart, keyBlocksEnd);
    if (block.length < 8) throw new Error('MDX 1.x 索引块不完整');
    const expanded = await inflateZlib(block.subarray(8), 0, 'MDX 1.x 索引块');
    let p = 0;
    if (expanded.length < 4) throw new Error('MDX 1.x 索引块过短');
    const count = beNumber(expanded, 0, 4);
    p = 4;
    if (count < 1 || count > entryCount) throw new Error('MDX 1.x 词条数量无效');
    for (let i = 0; i < count; i += 1) {
      const term = readKeyTerm(expanded, p, utf16, unit);
      p = term.next;
      if (p + 4 > expanded.length) throw new Error('MDX 1.x 索引块不完整');
      const offset = beNumber(expanded, p, 4);
      p += 4;
      const word = decodeMdictWord(term.bytes, encoding);
      if (!word.trim()) throw new Error('MDX 词头为空');
      if (offset < 0 || offset >= payloadTotal) throw new Error('MDX 词条正文位置超出范围');
      keyEntries.push({ word, offset, size: 0 });
    }
    if (keyEntries.length !== entryCount) throw new Error('MDX 词条数量与文件声明不一致');
  }
  if (keyEntries.length !== entryCount) throw new Error('MDX 词条数量与文件声明不一致');

  keyEntries.sort((a, b) => {
    const folded = compareFold(a.word, b.word);
    if (folded !== 0) return folded;
    return a.word === b.word ? a.offset - b.offset : a.word < b.word ? -1 : 1;
  });
  for (const entry of keyEntries) entry.fold = foldAscii(entry.word);
  const offsets = [...new Set(keyEntries.map((entry) => entry.offset))].sort((a, b) => a - b);
  if (offsets.length > MAX_ENTRIES) throw new Error('MDX 词条位置过多');
  const title = mdictTitle(fields, isMdd);
  return {
    version,
    isMdd: !!isMdd,
    encoding,
    utf16,
    title,
    entryCount,
    keyBlockCount,
    recordBlocks,
    payloadTotal,
    recordOffsets: Uint32Array.from(offsets),
    entries: keyEntries,
    recordDataStart,
    header: {
      title: fields.get('Title') || fields.get('BookName') || '',
      description: fields.get('Description') || '',
      encoding: fields.get('Encoding') || '',
    },
  };
}

function mdictTitle(fields, isMdd) {
  const raw = fields.get('Title') || fields.get('BookName') || fields.get('Description') || '';
  const text = htmlToText(raw) || (isMdd ? 'MDD 资源' : 'MDX 词典');
  return clampRunes(text.trim(), 160) || 'MDX 词典';
}

function utf8ByteLength(text) {
  return new TextEncoder().encode(text).length;
}

async function buildMdictIndex(descriptor, entries) {
  const encoder = new TextEncoder();
  const count = entries.length;
  const wordStarts = new Uint32Array(count + 1);
  const wordParts = [];
  let wordBytes = 0;
  for (let i = 0; i < count; i++) {
    const bytes = encoder.encode(entries[i].word);
    wordStarts[i] = wordBytes;
    wordParts.push(bytes);
    wordBytes += bytes.length;
  }
  wordStarts[count] = wordBytes;
  const offsets = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const value = entries[i].offset;
    if (value > 0xffffffff) throw new Error('MDX 词条位置超过 4 GiB');
    offsets[i] = value;
  }
  const headerBytes = 40;
  const wordsOffset = headerBytes + (count + 1) * 4;
  const offsetsOffset = wordsOffset + wordBytes;
  const total = offsetsOffset + count * 4;
  if (total > MAX_INDEX_BYTES) throw new Error('词典索引超过 64 MiB，暂不能导入');
  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  bytes.set(encoder.encode(MDX_MAGIC), 0);
  view.setUint32(8, count);
  view.setUint32(12, wordsOffset);
  view.setUint32(16, wordBytes);
  view.setUint32(20, offsetsOffset);
  view.setUint32(24, total);
  view.setUint32(28, descriptor.recordBlocks.length);
  view.setUint32(32, descriptor.payloadTotal);
  view.setUint32(36, descriptor.recordOffsets.length);
  new Uint32Array(buffer, headerBytes, count + 1).set(wordStarts);
  let position = wordsOffset;
  for (const part of wordParts) {
    bytes.set(part, position);
    position += part.length;
  }
  // offsetsOffset 可能不是 4 的倍数（UTF-8 词头长度不定），用 DataView 写入。
  for (let i = 0; i < count; i += 1) view.setUint32(offsetsOffset + i * 4, offsets[i]);
  return buffer;
}

function parseMdictIndexBuffer(buffer, descriptor) {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 40) throw new Error('MDX 索引缺失或损坏，请重新导入');
  const magic = new TextDecoder().decode(bytes.subarray(0, MDX_MAGIC.length));
  if (magic !== MDX_MAGIC) throw new Error('MDX 索引格式有误，请重新导入');
  const view = new DataView(buffer);
  const count = view.getUint32(8);
  const wordsOffset = view.getUint32(12);
  const wordsLength = view.getUint32(16);
  const offsetsOffset = view.getUint32(20);
  const total = view.getUint32(24);
  if (!count || count > MAX_ENTRIES || total !== bytes.byteLength) throw new Error('MDX 索引结构有误，请重新导入');
  if (wordsOffset < 40 || offsetsOffset !== wordsOffset + wordsLength || offsetsOffset + count * 4 > total) {
    throw new Error('MDX 索引结构有误，请重新导入');
  }
  const wordStarts = new Uint32Array(buffer, 40, count + 1);
  if (wordStarts[0] !== 0 || wordStarts[count] !== wordsLength) throw new Error('MDX 索引词头表有误');
  return { count, wordsOffset, wordsLength, offsetsOffset, wordStarts, bytes, buffer, descriptor };
}

function readMdictWord(reader, index) {
  const start = reader.wordStarts[index];
  const end = reader.wordStarts[index + 1];
  if (end < start || end > reader.wordsLength) throw new Error('MDX 索引词头越界');
  return decodeUtf8(new Uint8Array(reader.buffer, reader.wordsOffset + start, end - start), 'MDX 词头');
}

function readMdictOffset(reader, index) {
  const view = new DataView(reader.buffer, reader.offsetsOffset + index * 4, 4);
  return view.getUint32(0);
}

async function readMdictBlock(reader, blockIndex) {
  const cache = reader.blockCache;
  if (cache.has(blockIndex)) return cache.get(blockIndex);
  const block = reader.descriptor.recordBlocks[blockIndex];
  if (!block) throw new Error('MDX 正文块不存在');
  const slice = reader.data.slice(block.compressedOffset, block.compressedOffset + block.compressedSize);
  const compressed = new Uint8Array(await slice.arrayBuffer());
  if (compressed.length !== block.compressedSize) throw new Error('MDX 正文块读取不完整');
  if (compressed.length < 8) throw new Error('MDX 正文块不完整');
  const compression = beNumber(compressed, 0, 4);
  let payload;
  if (compression === 0) {
    payload = compressed.subarray(8);
  } else if (compression === 2) {
    payload = await inflateZlib(compressed.subarray(8), block.payloadSize, 'MDX 正文块');
  } else if (compression === 1) {
    throw new Error('暂不支持 LZO 压缩的 MDX 正文');
  } else {
    throw new Error('暂不支持此 MDX 正文压缩方式');
  }
  if (payload.length !== block.payloadSize) throw new Error('MDX 正文块展开长度与声明不一致');
  cache.set(blockIndex, payload);
  while (cache.size > 8) cache.delete(cache.keys().next().value);
  return payload;
}

function findMdictBlock(reader, offset) {
  const blocks = reader.descriptor.recordBlocks;
  let low = 0;
  let high = blocks.length;
  let start = 0;
  const starts = reader.blockStarts;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= offset) low = mid + 1;
    else high = mid;
  }
  const index = Math.max(0, low - 1);
  start = starts[index];
  return { index, start, block: blocks[index] };
}

async function readMdictRecord(reader, offset, maximum) {
  const offsets = reader.descriptor.recordOffsets;
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (offsets[mid] <= offset) low = mid + 1;
    else high = mid;
  }
  const end = low < offsets.length ? offsets[low] : reader.descriptor.payloadTotal;
  const length = end - offset;
  if (length <= 0 || length > maximum) throw new Error('MDX 词条长度无效或超过限制');
  const chunks = [];
  let cursor = offset;
  let remaining = length;
  while (remaining > 0) {
    const found = findMdictBlock(reader, cursor);
    const payload = await readMdictBlock(reader, found.index);
    const local = cursor - found.start;
    if (local < 0 || local >= payload.length) throw new Error('MDX 词条位置越界');
    const take = Math.min(remaining, payload.length - local);
    chunks.push(payload.subarray(local, local + take));
    cursor += take;
    remaining -= take;
  }
  if (chunks.length === 1) return chunks[0];
  const output = new Uint8Array(length);
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.length;
  }
  return output;
}

function mdictResourceKey(source) {
  let value = String(source || '').trim();
  if (!value || value.length > 1024) return null;
  value = value.split('#')[0].split('?')[0].replace(/%20/gi, ' ');
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
  if (!IMAGE_EXT_RE.test(value)) return null;
  return value.replace(/\\/g, '/').replace(/^\/+/, '');
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

async function findMdictEntry(reader, word) {
  const target = foldAscii(String(word || '').trim());
  if (!target) return -1;
  let low = 0;
  let high = reader.count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (foldAscii(readMdictWord(reader, middle)) < target) low = middle + 1;
    else high = middle;
  }
  if (low < reader.count && foldAscii(readMdictWord(reader, low)) === target) {
    return low;
  }
  return -1;
}

function sanitizeMdictHtml(value) {
  if (!value) return '';
  let html = String(value)
    .replace(/<\s*(script|style|iframe|object|embed|form|noscript)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|style|iframe|object|embed|form|noscript)[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '$1="#"');
  html = html.replace(/<a\b[^>]*href\s*=\s*("|')entry:\/\/([^"']+)\1[^>]*>/gi, (match, quote, word) => {
    return `<a data-entry="${decodeEntities(word)}" href="#">`;
  });
  return html;
}

async function resolveMdictDefinition(reader, word) {
  let current = word;
  const visited = new Set();
  for (let link = 0; link < 8; link += 1) {
    if (visited.has(current)) throw new Error('MDX 词条链接循环，无法读取');
    visited.add(current);
    const index = await findMdictEntry(reader, current);
    if (index < 0) throw new Error('MDX 词条指向的内容不存在');
    const offset = readMdictOffset(reader, index);
    const bytes = await readMdictRecord(reader, offset, MAX_DEFINITION_BYTES);
    const raw = new TextDecoder(reader.descriptor.encoding, { fatal: false }).decode(bytes).trim();
    if (!raw.startsWith('@@@LINK=')) return { word: current, raw };
    current = raw.slice(8).trim();
    if (!current) throw new Error('MDX @@@LINK 目标为空');
  }
  throw new Error('MDX 词条链接层级过多');
}

async function queryMdict(dict, target) {
  const reader = dict.mdict || dict;
  const { count } = reader;
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (foldAscii(readMdictWord(reader, middle)) < target) low = middle + 1;
    else high = middle;
  }
  const results = [];
  const seen = new Set();
  let totalBytes = 0;
  for (let i = low; i < count && results.length < MAX_RESULTS_PER_DICT; i += 1) {
    const word = readMdictWord(reader, i);
    if (foldAscii(word) !== target) break;
    const offset = readMdictOffset(reader, i);
    if (seen.has(offset)) continue;
    seen.add(offset);
    const resolved = await resolveMdictDefinition(reader, word);
    const html = sanitizeMdictHtml(resolved.raw);
    const definition = htmlToText(html);
    totalBytes += definition.length;
    if (totalBytes > MAX_DEFINITION_BYTES) break;
    const images = await readMdictImages(reader, html);
    const related = mdictRelated(html);
    results.push({
      word: resolved.word,
      definition,
      html,
      images,
      related,
      resourceWarning: images.length === 0 && /<img\b/i.test(html),
    });
  }
  return results;
}

function mdictRelated(html) {
  const out = [];
  const re = /data-entry\s*=\s*("([^"]*)"|'([^']*)')/gi;
  let match;
  while ((match = re.exec(html)) && out.length < 12) {
    const value = decodeEntities(match[2] != null ? match[2] : match[3] || '').trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

async function readMdictImages(reader, html) {
  const images = [];
  if (!reader.mddReaders || !reader.mddReaders.length) return images;
  const re = /<img\b[^>]*\bsrc\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const keys = [];
  let match;
  while ((match = re.exec(html)) && keys.length < MDX_MAX_RESPONSE_IMAGES) {
    const source = match[2] != null ? match[2] : match[3] != null ? match[3] : match[4] || '';
    const key = mdictResourceKey(source);
    if (key && !keys.includes(key)) keys.push(key);
  }
  let totalBytes = 0;
  for (const key of keys) {
    for (const mdd of reader.mddReaders) {
      const variants = [key, '\\' + key.replace(/\//g, '\\'), key.replace(/\\/g, '/')];
      let bytes = null;
      for (const variant of variants) {
        const index = await findMdictEntry(mdd.reader, variant);
        if (index < 0) continue;
        bytes = await readMdictRecord(mdd.reader, readMdictOffset(mdd.reader, index), MDX_MAX_IMAGE_BYTES);
        break;
      }
      if (!bytes) continue;
      totalBytes += bytes.length;
      if (totalBytes > MDX_MAX_IMAGE_TOTAL) return images;
      const ext = (key.split('.').pop() || '').toLowerCase();
      const mime = IMAGE_MIME[ext] || 'application/octet-stream';
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      images.push({ key, mime, dataUrl: `data:${mime};base64,${btoa(binary)}` });
      break;
    }
  }
  return images;
}

async function importMdictGroup(group) {
  const mdxEntry = group.mdx;
  if (!mdxEntry) throw new Error('缺少 .mdx 文件');
  const mdxBytes = await readBytes(mdxEntry.file, MDX_MAX_FILE_BYTES, 'MDX 文件');
  const parsedMdx = await parseMdictDescriptor(mdxBytes, false);
  const entries = parsedMdx.entries;
  delete parsedMdx.entries;
  const descriptor = parsedMdx;
  for (const entry of entries) entry.fold = foldAscii(entry.word);
  const indexBuffer = await buildMdictIndex(descriptor, entries);
  const id = createId('mdx');
  const order = metas.reduce((max, meta) => Math.max(max, meta.order), 0) + 1;
  const resourceRecords = [];
  for (let i = 0; i < group.resources.length; i += 1) {
    const resource = group.resources[i];
    if (i >= 8) throw new Error('最多附带 8 个 .mdd 资源文件');
    const bytes = await readBytes(resource.file, MDX_MAX_FILE_BYTES, 'MDD 文件');
    const parsedMdd = await parseMdictDescriptor(bytes, true);
    const mddEntries = parsedMdd.entries;
    delete parsedMdd.entries;
    for (const entry of mddEntries) entry.fold = foldAscii(entry.word);
    const mddIndex = await buildMdictIndex(parsedMdd, mddEntries);
    resourceRecords.push({
      id: `${id}::mdd::${i}`,
      name: resource.name,
      size: resource.file.size,
      dataBytes: parsedMdd.payloadTotal,
      index: mddIndex,
      descriptor: parsedMdd,
      blob: bodyBlobOf(resource.file),
    });
  }
  const meta = {
    id,
    name: clampRunes(descriptor.title.trim(), 160) || 'MDX 词典',
    wordCount: entries.length,
    size: mdxBytes.length + group.resources.reduce((sum, item) => sum + item.file.size, 0),
    enabled: true,
    format: 'mdict',
    createdAt: Date.now(),
    order,
    encoding: descriptor.encoding,
    utf16: descriptor.utf16,
    version: descriptor.version,
    dataBytes: descriptor.payloadTotal,
    recordCount: descriptor.recordBlocks.length,
    resources: resourceRecords.map((record) => ({
      id: record.id,
      name: record.name,
      size: record.size,
      dataBytes: record.dataBytes,
    })),
  };
  const db = await openDatabase();
  const tx = db.transaction([STORE_META, STORE_INDEX, STORE_DATA], 'readwrite');
  const done = transactionDone(tx);
  try {
    tx.objectStore(STORE_META).add(meta);
    tx.objectStore(STORE_INDEX).put({ id, kind: 'mdict', index: indexBuffer, descriptor });
    tx.objectStore(STORE_DATA).put({
      id,
      kind: 'mdict',
      data: bodyBlobOf(mdxEntry.file),
      length: descriptor.payloadTotal,
    });
    for (const record of resourceRecords) {
      tx.objectStore(STORE_INDEX).put({
        id: record.id,
        kind: 'mdd',
        index: record.index,
        descriptor: record.descriptor,
      });
      tx.objectStore(STORE_DATA).put({ id: record.id, kind: 'mdd', data: record.blob, length: record.dataBytes });
    }
    await done;
  } catch (error) {
    try {
      tx.abort();
    } catch {}
    throw error;
  }
  metas = [...metas, meta].sort((a, b) => a.order - b.order);
  return meta;
}

function bodyBlobOf(file) {
  return file instanceof Blob ? file : new Blob([file]);
}

async function loadMdictDictionary(meta) {
  const db = await openDatabase();
  const tx = db.transaction([STORE_INDEX, STORE_DATA], 'readonly');
  const done = transactionDone(tx);
  const [indexRecord, dataRecord] = await Promise.all([
    idbResult(tx.objectStore(STORE_INDEX).get(meta.id)),
    idbResult(tx.objectStore(STORE_DATA).get(meta.id)),
  ]);
  const resourceRecords = await Promise.all(
    (meta.resources || []).map((resource) =>
      Promise.all([
        idbResult(tx.objectStore(STORE_INDEX).get(resource.id)),
        idbResult(tx.objectStore(STORE_DATA).get(resource.id)),
      ])
    )
  );
  await done;
  if (!indexRecord || !(indexRecord.index instanceof ArrayBuffer) || !indexRecord.descriptor) {
    throw new Error('MDX 索引缺失或损坏，请重新导入');
  }
  if (!dataRecord || !(dataRecord.data instanceof Blob)) throw new Error('MDX 正文缺失，请重新导入');
  const reader = parseMdictIndexBuffer(indexRecord.index, indexRecord.descriptor);
  reader.data = dataRecord.data;
  reader.blockCache = new Map();
  reader.blockStarts = [];
  let start = 0;
  for (const block of indexRecord.descriptor.recordBlocks) {
    reader.blockStarts.push(start);
    start += block.payloadSize;
  }
  reader.mddReaders = [];
  resourceRecords.forEach(([index, data], i) => {
    if (!index || !(index.index instanceof ArrayBuffer) || !data || !(data.data instanceof Blob)) return;
    const mdd = parseMdictIndexBuffer(index.index, index.descriptor);
    mdd.data = data.data;
    mdd.blockCache = new Map();
    mdd.blockStarts = [];
    let offset = 0;
    for (const block of index.descriptor.recordBlocks) {
      mdd.blockStarts.push(offset);
      offset += block.payloadSize;
    }
    reader.mddReaders.push({ meta: meta.resources[i], reader: mdd });
  });
  reader.format = 'mdict';
  reader.meta = meta;
  return reader;
}

/** 验收辅助：不经过 IndexedDB，直接从字节构造 MDict reader（Node/CDP 单测用）。 */
async function openMdictForTest(bytes, mddBytesList = []) {
  const parsed = await parseMdictDescriptor(bytes, false);
  const entries = parsed.entries;
  delete parsed.entries;
  for (const entry of entries) entry.fold = foldAscii(entry.word);
  const indexBuffer = await buildMdictIndex(parsed, entries);
  const reader = parseMdictIndexBuffer(indexBuffer, parsed);
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes]);
  reader.data = blob;
  reader.blockCache = new Map();
  reader.blockStarts = [];
  let start = 0;
  for (const block of parsed.recordBlocks) {
    reader.blockStarts.push(start);
    start += block.payloadSize;
  }
  reader.mddReaders = [];
  for (const mddBytes of mddBytesList) {
    const mddParsed = await parseMdictDescriptor(mddBytes, true);
    const mddEntries = mddParsed.entries;
    delete mddParsed.entries;
    for (const entry of mddEntries) entry.fold = foldAscii(entry.word);
    const mddIndexBuffer = await buildMdictIndex(mddParsed, mddEntries);
    const mdd = parseMdictIndexBuffer(mddIndexBuffer, mddParsed);
    mdd.data = mddBytes instanceof Blob ? mddBytes : new Blob([mddBytes]);
    mdd.blockCache = new Map();
    mdd.blockStarts = [];
    let mddStart = 0;
    for (const block of mddParsed.recordBlocks) {
      mdd.blockStarts.push(mddStart);
      mddStart += block.payloadSize;
    }
    reader.mddReaders.push({ meta: { name: 'mdd' }, reader: mdd });
  }
  return reader;
}

/* ------------------------------------------------------------------ */
/* Kindle MOBI7 词典（PalmDOC + idx:orth）                              */
/* ------------------------------------------------------------------ */

function palmDocDecompress(input) {
  let out = new Uint8Array(Math.max(input.length * 4, 1024));
  let o = 0;
  let i = 0;
  const ensure = (size) => {
    if (o + size <= out.length) return;
    let next = out.length * 2;
    while (next < o + size) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(out.subarray(0, o));
    out = grown;
  };
  while (i < input.length) {
    const c = input[i++];
    if (c === 0) {
      ensure(1);
      out[o++] = 0;
    } else if (c <= 8) {
      ensure(c);
      for (let n = 0; n < c && i < input.length; n += 1) out[o++] = input[i++];
    } else if (c <= 0x7f) {
      ensure(1);
      out[o++] = c;
    } else if (c <= 0xbf) {
      ensure(2);
      out[o++] = c;
      if (i < input.length) out[o++] = input[i++];
    } else if (c >= 0xc0) {
      ensure(2);
      out[o++] = 0x20;
      out[o++] = c ^ 0x80;
    }
  }
  return out.subarray(0, o);
}

function mobiRecords(bytes) {
  if (bytes.length < 78) throw new Error('MOBI 文件过短，可能已损坏');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = String.fromCharCode(...bytes.subarray(60, 64));
  const creator = String.fromCharCode(...bytes.subarray(64, 68));
  if (type !== 'BOOK' && creator !== 'MOBI' && creator !== 'TEXt') {
    throw new Error('不是 MOBI/PRC 电子书（PalmDB 类型不是 BOOK/MOBI）');
  }
  const count = view.getUint16(76, false);
  if (count < 2 || count > 65535) throw new Error('MOBI 记录数量无效');
  const tableEnd = 78 + count * 8;
  if (tableEnd > bytes.length) throw new Error('MOBI 记录表不完整');
  const records = [];
  for (let i = 0; i < count; i += 1) {
    const offset = view.getUint32(78 + i * 8, false);
    if (offset >= bytes.length) throw new Error('MOBI 记录位置越界');
    records.push(offset);
  }
  records.push(bytes.length);
  return { records, count };
}

function mobiExth(bytes, start, end) {
  const fields = new Map();
  if (start + 12 > end) return fields;
  if (String.fromCharCode(...bytes.subarray(start, start + 4)) !== 'EXTH') return fields;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(start + 8, false);
  if (count > 4096) throw new Error('MOBI EXTH 数量无效');
  let pos = start + 12;
  for (let i = 0; i < count && pos + 8 <= end; i += 1) {
    const type = view.getUint32(pos, false);
    const length = view.getUint32(pos + 4, false);
    if (length < 8 || pos + length > end) throw new Error('MOBI EXTH 记录损坏');
    const value = bytes.subarray(pos + 8, pos + length);
    if (!fields.has(type)) fields.set(type, value);
    pos += length;
  }
  return fields;
}

function decodeMobiText(bytes, encoding) {
  if (encoding === 65001) return decodeUtf8(bytes, 'MOBI 文本');
  if (encoding === 1252) {
    try {
      return new TextDecoder('windows-1252').decode(bytes);
    } catch {
      return String.fromCharCode(...bytes);
    }
  }
  throw new Error('暂不支持此 MOBI 文本编码（仅支持 UTF-8 / Windows-1252）');
}

async function parseMobiDictionary(bytes) {
  if (bytes.length > MOBI_MAX_TEXT_BYTES * 2) throw new Error('MOBI 文件超过安全大小');
  const { records, count } = mobiRecords(bytes);
  const record0 = bytes.subarray(records[0], records[1]);
  if (record0.length < 32) throw new Error('MOBI 头部记录不完整');
  const view = new DataView(record0.buffer, record0.byteOffset, record0.byteLength);
  const compression = view.getUint16(0, false);
  const textLength = view.getUint32(4, false);
  const textRecords = view.getUint16(8, false);
  const encryption = view.getUint16(12, false);
  if (encryption !== 0) throw new Error('这部 MOBI 词典受 DRM 保护，请使用无 DRM 的合法原文件');
  if (compression !== 1 && compression !== 2) {
    if (compression === 17480) throw new Error('暂不支持 HUFF/CDIC 压缩的 MOBI，请转换为 MDX 或 StarDict');
    throw new Error('暂不支持此 MOBI 压缩方式');
  }
  if (textLength < 1 || textLength > MOBI_MAX_TEXT_BYTES) throw new Error('MOBI 文本长度无效');
  if (textRecords < 1 || records[1 + textRecords] == null) throw new Error('MOBI 文本记录数量无效');
  const chunks = [];
  let total = 0;
  for (let i = 1; i <= textRecords; i += 1) {
    const raw = bytes.subarray(records[i], records[i + 1]);
    const decompressed = compression === 2 ? palmDocDecompress(raw) : raw;
    chunks.push(decompressed);
    total += decompressed.length;
    if (total > MOBI_MAX_TEXT_BYTES) throw new Error('MOBI 解压后超过 128 MiB');
  }
  const joined = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) {
    joined.set(chunk, position);
    position += chunk.length;
  }
  let textBytes = joined;
  if (compression === 2 && textLength < joined.length) textBytes = joined.subarray(0, textLength);
  if (record0.length < 24 || String.fromCharCode(...record0.subarray(16, 20)) !== 'MOBI') {
    throw new Error('不是 MOBI7 电子书（缺少 MOBI 头）');
  }
  const mobiHeaderLength = view.getUint32(20, false);
  const encoding = view.getUint32(28, false);
  const text = decodeMobiText(textBytes, encoding);
  const exthStart = records[0] + 16 + mobiHeaderLength;
  const exth = mobiExth(bytes, exthStart, records[1]);
  const pdbName = String.fromCharCode(...bytes.subarray(0, 32))
    .replace(/\0+$/, '')
    .trim();
  const titleBytes = exth.get(503) || exth.get(100);
  const title =
    (titleBytes ? decodeMobiText(titleBytes, encoding) : pdbName)
      .replace(/<[^>]+>/g, '')
      .trim()
      .slice(0, 160) || 'MOBI 词典';
  const dictionaryShortName = exth.get(401) ? decodeMobiText(exth.get(401), encoding).trim() : '';
  let indxDetected = false;
  for (let i = 1; i < count; i += 1) {
    const start = records[i];
    if (start + 4 > bytes.length) break;
    const magic = String.fromCharCode(...bytes.subarray(start, start + 4));
    if (magic === 'INDX' || magic === 'TAGX') {
      indxDetected = true;
      break;
    }
  }
  const entries = extractMobiOrthEntries(text);
  if (!entries.length) {
    if (indxDetected || dictionaryShortName) {
      throw new Error('检测到 MOBI 词头索引（INDX/TAGX），但未找到 idx:orth 基础词条，暂无法查询');
    }
    throw new Error('这不是带词头索引的 MOBI7 词典；普通 MOBI 小说不能作为词典导入');
  }
  return {
    title,
    encoding,
    textBytes: textBytes.length,
    entries,
    indexKind: 'idx:orth',
    dictionaryShortName,
    indxDetected,
  };
}

function extractMobiOrthEntries(text) {
  const entries = [];
  const blocks = text.match(/<idx:entry\b[^>]*>[\s\S]*?<\/idx:entry>/gi) || [];
  let total = 0;
  for (const block of blocks) {
    const orth = /<idx:orth\b[^>]*>([\s\S]*?)<\/idx:orth>/i.exec(block);
    if (!orth) continue;
    const word = htmlToText(orth[1]).trim();
    if (!word || utf8ByteLength(word) > 1024) continue;
    const html = sanitizeMdictHtml(block.replace(orth[0], ''));
    total += html.length;
    if (total > MOBI_MAX_MARKUP_HTML) throw new Error('MOBI 词典释义总长度超过 16 MiB');
    entries.push({ word, html, definition: htmlToText(html) });
    if (entries.length > MAX_ENTRIES) throw new Error('MOBI 词条超过 100 万');
  }
  return entries;
}

async function importMobiGroup(group) {
  const fileEntry = group.files[0];
  if (!fileEntry) throw new Error('缺少 MOBI 文件');
  const bytes = await readBytes(fileEntry.file, MOBI_MAX_TEXT_BYTES * 2, 'MOBI 文件');
  const parsed = await parseMobiDictionary(bytes);
  const entries = parsed.entries.slice().sort((a, b) => {
    const folded = compareFold(a.word, b.word);
    return folded !== 0 ? folded : a.word < b.word ? -1 : 1;
  });
  const order = metas.reduce((max, meta) => Math.max(max, meta.order), 0) + 1;
  const id = createId('mobi');
  const meta = {
    id,
    name: clampRunes(parsed.title, 160) || 'MOBI 词典',
    wordCount: entries.length,
    size: bytes.length,
    enabled: true,
    format: 'mobi',
    createdAt: Date.now(),
    order,
    encoding: parsed.encoding,
    indexKind: parsed.indexKind,
  };
  const db = await openDatabase();
  const tx = db.transaction([STORE_META, STORE_INDEX], 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore(STORE_META).add(meta);
  tx.objectStore(STORE_INDEX).put({
    id,
    kind: 'mobi',
    entries: entries.map((entry) => ({ word: entry.word, html: entry.html, definition: entry.definition })),
  });
  await done;
  metas = [...metas, meta].sort((a, b) => a.order - b.order);
  return meta;
}

async function loadMobiDictionary(meta) {
  const db = await openDatabase();
  const tx = db.transaction(STORE_INDEX, 'readonly');
  const done = transactionDone(tx);
  const record = await idbResult(tx.objectStore(STORE_INDEX).get(meta.id));
  await done;
  if (!record || record.kind !== 'mobi' || !Array.isArray(record.entries)) {
    throw new Error('MOBI 词典索引缺失或损坏，请重新导入');
  }
  const entries = record.entries;
  const folded = entries.map((entry) => foldAscii(entry.word));
  return { format: 'mobi', meta, entries, folded };
}

function queryMobi(dict, target) {
  const { entries, folded } = dict;
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (folded[middle] < target) low = middle + 1;
    else high = middle;
  }
  const results = [];
  let total = 0;
  for (let i = low; i < entries.length && results.length < MAX_RESULTS_PER_DICT; i += 1) {
    if (folded[i] !== target) break;
    const entry = entries[i];
    total += entry.definition.length;
    if (total > MAX_DEFINITION_BYTES) break;
    results.push({
      word: entry.word,
      definition: entry.definition,
      html: entry.html,
      images: [],
      related: [],
      resourceWarning: /<img\b/i.test(entry.html),
    });
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* 兼容旧 StarDict 流程                                                */
/* ------------------------------------------------------------------ */

function parseIfo(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  if (!lines.length || lines[0] !== "StarDict's dict ifo file") {
    throw new Error('不是有效的 StarDict 普通词典 .ifo 文件');
  }
  const fields = new Map();
  let firstField = true;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const equal = line.indexOf('=');
    if (equal <= 0) throw new Error('.ifo 字段格式有误');
    const key = line.slice(0, equal).trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('.ifo 字段名无效');
    if (fields.has(key)) throw new Error(`.ifo 字段重复：${key}`);
    if (firstField && key !== 'version') throw new Error('.ifo 首个字段必须是 version');
    firstField = false;
    fields.set(key, line.slice(equal + 1).trim());
  }
  return fields;
}

function readIfoInfo(fields) {
  const version = fields.get('version');
  if (version !== '2.4.2' && version !== '3.0.0') {
    throw new Error('仅支持 StarDict 2.4.2 和 3.0.0 普通词典');
  }
  const bookname = fields.get('bookname');
  if (!bookname || !bookname.trim()) throw new Error('.ifo 缺少有效的 bookname');
  if (bookname.length > 160) throw new Error('.ifo 的 bookname 过长');

  const integer = (key, maximum, { allowZero = false } = {}) => {
    const raw = fields.get(key);
    if (raw == null || !/^[0-9]+$/.test(raw)) throw new Error(`.ifo 缺少有效的 ${key}`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > maximum) {
      throw new Error(`.ifo 的 ${key} 超出支持范围`);
    }
    return value;
  };

  const wordcount = integer('wordcount', MAX_ENTRIES);
  const idxfilesize = integer('idxfilesize', MAX_INDEX_BYTES);

  let offsetBits = 32;
  const bits = fields.get('idxoffsetbits');
  if (bits != null) {
    if (bits !== '32' && bits !== '64') throw new Error('.ifo 的 idxoffsetbits 只能是 32 或 64');
    if (bits === '64' && version !== '3.0.0') throw new Error('idxoffsetbits=64 需要 StarDict 3.0.0');
    offsetBits = Number(bits);
  }

  let sameType = null;
  const rawType = fields.get('sametypesequence');
  if (rawType != null) {
    checkTypes(rawType);
    sameType = rawType;
  }

  let synwordcount = null;
  if (fields.has('synwordcount')) synwordcount = integer('synwordcount', MAX_ENTRIES, { allowZero: true });

  return { version, bookname, wordcount, idxfilesize, offsetBits, sameType, synwordcount };
}

function parseIdx(bytes, info) {
  // 上界：UTF-8 最长 255 字节词头 + NUL + offset + size
  if (bytes.byteLength > MAX_INDEX_BYTES) throw new Error('词条索引超过 64 MiB');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  const offsetWidth = info.offsetBits === 64 ? 8 : 4;
  let cursor = 0;
  while (cursor < bytes.length) {
    const wordEnd = bytes.indexOf(0, cursor);
    if (wordEnd < 0) throw new Error('词条索引缺少词头结束符');
    const wordBytes = bytes.subarray(cursor, wordEnd);
    if (!wordBytes.length || wordBytes.length > MAX_WORD_BYTES) throw new Error('词条索引包含长度无效的词头');
    const word = decodeUtf8(wordBytes, '索引词条');
    const next = wordEnd + 1 + offsetWidth + 4;
    if (next > bytes.length) throw new Error('词条索引不完整');
    let offset;
    if (offsetWidth === 8) {
      const high = view.getUint32(wordEnd + 1);
      const low = view.getUint32(wordEnd + 5);
      if (high > 0x1fffff) throw new Error('词条正文偏移超出支持范围');
      offset = high * 0x100000000 + low;
    } else {
      offset = view.getUint32(wordEnd + 1);
    }
    const size = view.getUint32(wordEnd + 1 + offsetWidth);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('词条正文偏移无效');
    if (size > MAX_DEFINITION_BYTES) throw new Error('单词条正文超过 2 MiB');
    entries.push({ word, offset, size });
    if (entries.length > info.wordcount) throw new Error('词条数量与 .ifo 的 wordcount 不一致');
    cursor = next;
  }
  if (entries.length !== info.wordcount) throw new Error('词条数量与 .ifo 的 wordcount 不一致');
  return entries;
}

function appendSynonyms(bytes, baseEntries, expected) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = baseEntries.slice();
  let cursor = 0;
  let count = 0;
  while (cursor < bytes.length) {
    const wordEnd = bytes.indexOf(0, cursor);
    if (wordEnd < 0) throw new Error('同义词索引缺少词头结束符');
    const wordBytes = bytes.subarray(cursor, wordEnd);
    if (!wordBytes.length || wordBytes.length > MAX_WORD_BYTES) throw new Error('同义词索引包含长度无效的词头');
    if (wordEnd + 5 > bytes.length) throw new Error('同义词索引不完整');
    const word = decodeUtf8(wordBytes, '同义词');
    const target = view.getUint32(wordEnd + 1);
    if (target >= baseEntries.length) throw new Error('同义词指向不存在的原词条');
    const source = baseEntries[target];
    entries.push({ word, offset: source.offset, size: source.size });
    count++;
    if (count > expected) throw new Error('同义词数量与 .ifo 的 synwordcount 不一致');
    cursor = wordEnd + 5;
  }
  if (count !== expected) throw new Error('同义词数量与 .ifo 的 synwordcount 不一致');
  return entries;
}

function checkEntryRange(entry, dataLength) {
  if (
    !Number.isSafeInteger(entry.offset) ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 0 ||
    entry.size > MAX_DEFINITION_BYTES ||
    entry.offset < 0 ||
    entry.offset > dataLength - entry.size
  ) {
    throw new Error('词条正文偏移超出 .dict 范围');
  }
}

function buildIndexBuffer(entries) {
  const encoder = new TextEncoder();
  const count = entries.length;
  const wordStarts = new Uint32Array(count + 1);
  const wordParts = [];
  let wordBytes = 0;
  for (let i = 0; i < count; i++) {
    const bytes = encoder.encode(entries[i].word);
    wordStarts[i] = wordBytes;
    wordParts.push(bytes);
    wordBytes += bytes.length;
  }
  wordStarts[count] = wordBytes;

  const wordStartsOffset = INDEX_HEADER_BYTES;
  const wordsOffset = wordStartsOffset + (count + 1) * 4;
  const entriesOffset = wordsOffset + wordBytes;
  const total = entriesOffset + count * INDEX_ENTRY_BYTES;
  if (total > MAX_INDEX_BYTES) throw new Error('词典索引超过 64 MiB，暂不能导入');

  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  bytes.set(encoder.encode(INDEX_MAGIC), 0);
  const view = new DataView(buffer);
  view.setUint32(8, count);
  view.setUint32(12, wordStartsOffset);
  view.setUint32(16, wordsOffset);
  view.setUint32(20, entriesOffset);
  view.setUint32(24, total);
  view.setUint32(28, 1);
  new Uint32Array(buffer, wordStartsOffset, count + 1).set(wordStarts);
  let position = wordsOffset;
  for (const part of wordParts) {
    bytes.set(part, position);
    position += part.length;
  }
  let entryPosition = entriesOffset;
  for (const entry of entries) {
    view.setUint32(entryPosition, entry.offset % 0x100000000);
    view.setUint32(entryPosition + 4, Math.floor(entry.offset / 0x100000000));
    view.setUint32(entryPosition + 8, entry.size);
    entryPosition += INDEX_ENTRY_BYTES;
  }
  return buffer;
}

/* ------------------------------------------------------------------ */
/* 删除 / 启用                                                         */
/* ------------------------------------------------------------------ */

export function remove(id) {
  return exclusive(async () => {
    await ensureInit();
    const meta = metas.find((item) => item.id === id);
    if (!meta) return;
    const db = await openDatabase();
    const tx = db.transaction([STORE_META, STORE_INDEX, STORE_DATA], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(STORE_META).delete(id);
    tx.objectStore(STORE_INDEX).delete(id);
    tx.objectStore(STORE_DATA).delete(id);
    for (const resource of meta.resources || []) {
      tx.objectStore(STORE_INDEX).delete(resource.id);
      tx.objectStore(STORE_DATA).delete(resource.id);
    }
    await done;
    metas = metas.filter((item) => item.id !== id);
    loaded.delete(id);
    loading.delete(id);
  });
}

/** 启用/停用词典（B-1 的词典管理页可直接用）。 */
export function setEnabled(id, enabled) {
  return exclusive(async () => {
    await ensureInit();
    const current = metas.find((meta) => meta.id === id);
    if (!current) return;
    const next = Boolean(enabled);
    if (current.enabled === next) return;
    const db = await openDatabase();
    const updated = { ...current, enabled: next };
    const tx = db.transaction(STORE_META, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(STORE_META).put(updated);
    await done;
    metas = metas.map((meta) => (meta.id === id ? updated : meta));
    if (!next) {
      loaded.delete(id);
      loading.delete(id);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 查询                                                               */
/* ------------------------------------------------------------------ */

/**
 * 在所有已启用词典中查词。空查询/超长查询返回 ok:false；查无结果返回 ok:true + 空数组。
 * 单本词典读取失败只影响它自己：结果里带 errors，其他词典照常返回。
 */
export async function lookup(text) {
  const started = now();
  await ensureInit();

  const query = typeof text === 'string' ? text.trim() : '';
  if (!query) return earlyFailure('请输入要查询的词语', started);
  if (exceedsRunes(query, MAX_QUERY_RUNES)) return earlyFailure('请选择一个词语或较短的句子查询', started);

  const enabled = metas.filter((meta) => meta.enabled);
  if (!enabled.length) {
    return earlyFailure(metas.length ? '还没有启用的词典' : '还没有导入词典', started);
  }

  const target = foldAscii(query);
  const perDictionary = await Promise.all(
    enabled.map(async (meta) => {
      try {
        const loadStarted = now();
        const dict = await loadDictionary(meta);
        const loadDone = now();
        const queryStarted = now();
        const definitions =
          meta.format === 'mdict'
            ? await queryMdict(dict, target)
            : meta.format === 'mobi'
              ? queryMobi(dict, target)
              : await queryDictionary(dict, target);
        const queryDone = now();
        return {
          meta,
          definitions,
          idbMs: loadDone - loadStarted,
          queryMs: queryDone - queryStarted,
          error: null,
        };
      } catch (error) {
        return { meta, definitions: [], idbMs: 0, queryMs: 0, error: errorText(error) };
      }
    })
  );

  const results = [];
  const errors = [];
  let idbMs = 0;
  let queryMs = 0;
  for (const item of perDictionary) {
    idbMs += item.idbMs;
    queryMs += item.queryMs;
    if (item.error) {
      errors.push({ dict: item.meta.name, error: item.error });
      continue;
    }
    for (const definition of item.definitions) {
      results.push({
        dict: item.meta.name,
        word: definition.word,
        definition: definition.definition,
        // MDict/MOBI 额外字段；StarDict 仍只有 dict/word/definition。
        ...(definition.html ? { html: definition.html } : {}),
        ...(definition.images && definition.images.length ? { images: definition.images } : {}),
        ...(definition.related && definition.related.length ? { related: definition.related } : {}),
        ...(definition.resourceWarning ? { resourceWarning: true } : {}),
      });
    }
  }
  const timing = {
    idbMs: roundMs(idbMs),
    queryMs: roundMs(queryMs),
    totalMs: roundMs(now() - started),
  };
  if (!results.length && errors.length === enabled.length) {
    return {
      ok: false,
      results,
      errors,
      error: `所有启用的词典都无法读取：${errors[0].error}`,
      timing,
    };
  }
  return errors.length ? { ok: true, results, errors, timing } : { ok: true, results, timing };
}

function earlyFailure(message, started) {
  return {
    ok: false,
    results: [],
    error: message,
    timing: { idbMs: 0, queryMs: 0, totalMs: roundMs(now() - started) },
  };
}

function loadDictionary(meta) {
  const cached = loaded.get(meta.id);
  if (cached) {
    loaded.delete(meta.id);
    loaded.set(meta.id, cached);
    return Promise.resolve(cached);
  }
  const pending = loading.get(meta.id);
  if (pending) return pending;

  const job = (async () => {
    let dict;
    if (meta.format === 'mdict') {
      dict = await loadMdictDictionary(meta);
    } else if (meta.format === 'mobi') {
      dict = await loadMobiDictionary(meta);
    } else {
      const db = await openDatabase();
      const tx = db.transaction([STORE_INDEX, STORE_DATA], 'readonly');
      const done = transactionDone(tx);
      const [indexRecord, dataRecord] = await Promise.all([
        idbResult(tx.objectStore(STORE_INDEX).get(meta.id)),
        idbResult(tx.objectStore(STORE_DATA).get(meta.id)),
      ]);
      await done;
      if (!indexRecord || !(indexRecord.index instanceof ArrayBuffer)) {
        throw new Error('词典索引缺失或损坏，请重新导入');
      }
      if (!dataRecord || !(dataRecord.data instanceof Blob)) {
        throw new Error('词典正文缺失，请重新导入');
      }
      if (dataRecord.length !== meta.dataBytes || dataRecord.length !== dataRecord.data.size) {
        throw new Error('词典正文大小与索引记录不一致，请重新导入');
      }
      dict = parseIndexBuffer(indexRecord.index, meta, dataRecord.data, dataRecord.length);
    }
    loaded.set(meta.id, dict);
    while (loaded.size > MAX_LOADED_DICTS) loaded.delete(loaded.keys().next().value);
    return dict;
  })().catch((error) => {
    loaded.delete(meta.id);
    throw error;
  });
  loading.set(meta.id, job);
  job.then(
    () => loading.delete(meta.id),
    () => loading.delete(meta.id)
  );
  return job;
}

function parseIndexBuffer(buffer, meta, data, dataLength) {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < INDEX_HEADER_BYTES) throw new Error('词典索引头不完整，请重新导入');
  for (let i = 0; i < INDEX_MAGIC.length; i++) {
    if (bytes[i] !== INDEX_MAGIC.charCodeAt(i)) throw new Error('词典索引格式有误，请重新导入');
  }
  const view = new DataView(buffer);
  const version = view.getUint32(28);
  const count = view.getUint32(8);
  const wordStartsOffset = view.getUint32(12);
  const wordsOffset = view.getUint32(16);
  const entriesOffset = view.getUint32(20);
  const total = view.getUint32(24);
  if (version !== 1 || count < 1 || count > MAX_ENTRIES + MAX_ENTRIES) throw new Error('词典索引版本或词条数无效');
  if (
    total !== bytes.byteLength ||
    wordStartsOffset !== INDEX_HEADER_BYTES ||
    wordStartsOffset + (count + 1) * 4 > wordsOffset ||
    wordsOffset > entriesOffset ||
    entriesOffset + count * INDEX_ENTRY_BYTES > total
  ) {
    throw new Error('词典索引结构有误，请重新导入');
  }
  const wordStarts = new Uint32Array(buffer, wordStartsOffset, count + 1);
  if (wordStarts[0] !== 0 || wordStarts[count] !== entriesOffset - wordsOffset) {
    throw new Error('词典索引词头表有误，请重新导入');
  }
  for (let i = 1; i <= count; i++) {
    if (wordStarts[i] < wordStarts[i - 1]) throw new Error('词典索引词头表乱序，请重新导入');
  }
  return {
    meta,
    buffer,
    bytes,
    view,
    count,
    wordStarts,
    wordsOffset,
    entriesOffset,
    data,
    dataLength,
    wordsLength: entriesOffset - wordsOffset,
  };
}

function readWord(dict, index) {
  const start = dict.wordStarts[index];
  const end = dict.wordStarts[index + 1];
  if (end < start || end > dict.wordsLength) throw new Error('词典索引词头越界，请重新导入');
  return decodeUtf8(new Uint8Array(dict.buffer, dict.wordsOffset + start, end - start), '索引词条');
}

function readEntry(dict, index) {
  const position = dict.entriesOffset + index * INDEX_ENTRY_BYTES;
  const low = dict.view.getUint32(position);
  const high = dict.view.getUint32(position + 4);
  const size = dict.view.getUint32(position + 8);
  const offset = high * 0x100000000 + low;
  checkEntryRange({ offset, size }, dict.dataLength);
  return { offset, size };
}

async function queryDictionary(dict, target) {
  const { count } = dict;
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (foldAscii(readWord(dict, middle)) < target) low = middle + 1;
    else high = middle;
  }

  const results = [];
  const seen = new Set();
  let totalBytes = 0;
  for (let i = low; i < count; i++) {
    const word = readWord(dict, i);
    if (foldAscii(word) !== target) break;
    const entry = readEntry(dict, i);
    const key = `${entry.offset}:${entry.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    totalBytes += entry.size;
    if (totalBytes > MAX_DEFINITION_BYTES) break;
    if (results.length >= MAX_RESULTS_PER_DICT) break;
    const bytes = new Uint8Array(await dict.data.slice(entry.offset, entry.offset + entry.size).arrayBuffer());
    results.push({ word, definition: decodeDefinition(bytes, dict.meta.sameType) });
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* StarDict 释义解码                                                   */
/* ------------------------------------------------------------------ */

function checkTypes(types) {
  if (typeof types !== 'string' || !/^[a-zA-Z]{1,32}$/.test(types)) throw new Error('StarDict 词条类型序列无效');
  for (const type of types) {
    if (type === 'l') throw new Error('暂不支持使用系统区域编码的 l 字段，请使用 UTF-8 词典');
    if (!SUPPORTED_TYPES.has(type)) throw new Error(`暂不支持 StarDict ${type} 字段（资源或二进制内容）`);
  }
}

function decodeDefinition(bytes, sameType) {
  if (!bytes.length) return '';
  const sequence = sameType ? sameType.split('') : null;
  if (sequence) checkTypes(sameType);
  const fields = [];
  let cursor = 0;
  let index = 0;
  while (cursor < bytes.length || (sequence && index < sequence.length)) {
    let type;
    if (sequence) {
      type = sequence[index];
    } else {
      if (cursor >= bytes.length) break;
      type = String.fromCharCode(bytes[cursor]);
      if (type === '\u0000') {
        // 容忍部分词库末尾的 NUL 填充
        cursor++;
        continue;
      }
      if (type === 'l') throw new Error('暂不支持使用系统区域编码的 l 字段，请使用 UTF-8 词典');
      if (!SUPPORTED_TYPES.has(type)) throw new Error(`暂不支持 StarDict ${type} 字段（资源或二进制内容）`);
      cursor++;
    }
    const last = sequence ? index === sequence.length - 1 : false;
    let end;
    if (last) {
      end = bytes.length;
    } else {
      end = bytes.indexOf(0, cursor);
      if (end < 0) end = bytes.length; // 容忍最后一个无类型字段缺少 NUL
    }
    let raw = decodeUtf8(bytes.subarray(cursor, end), '词条释义');
    if (last) raw = raw.replace(/\u0000+$/, '');
    fields.push(htmlToText(raw));
    cursor = end >= bytes.length ? bytes.length : end + 1;
    index++;
    if (index > 64) throw new Error('单词条字段过多，无法显示');
  }
  if (sequence && index !== sequence.length) throw new Error('单词条字段数量与 sametypesequence 不一致');
  return fields
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function htmlToText(value) {
  if (!value) return '';
  let text = value.replace(/\r\n?/g, '\n');
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\/(p|div|li|ul|ol|tr|td|th|h[1-6]|section|dd|dt|blockquote)\s*>/gi, '\n');
  text = text.replace(/<[^>]*>/g, '');
  text = decodeEntities(text);
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(value) {
  if (!/[&]/.test(value)) return value;
  if (!entityDecoder && typeof document !== 'undefined' && document.createElement) {
    entityDecoder = document.createElement('textarea');
  }
  if (entityDecoder) {
    // textarea 的内容按 RCDATA 解析，不会执行 HTML；此处只做实体解码。
    entityDecoder.innerHTML = value;
    return entityDecoder.value;
  }
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return named[entity.toLowerCase()] ?? match;
  });
}

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */

async function readBytes(file, maxBytes, label) {
  if (file.size > maxBytes) throw new Error(`${label}超过支持的大小`);
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength > maxBytes) throw new Error(`${label}超过支持的大小`);
  if (!buffer.byteLength) throw new Error(`${label}为空`);
  return new Uint8Array(buffer);
}

async function readTextFile(file, maxBytes, label) {
  const bytes = await readBytes(file, maxBytes, label);
  return decodeUtf8(bytes, label);
}

async function decompressToBytes(file, maxBytes, label) {
  const chunks = await decompressChunks(file, maxBytes, label);
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.byteLength;
  }
  return output;
}

async function decompressToBlob(file, maxBytes, label) {
  const chunks = await decompressChunks(file, maxBytes, label);
  return new Blob(chunks);
}

async function decompressChunks(file, maxBytes, label) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持 DecompressionStream，无法解压 .gz 文件');
  }
  let stream;
  try {
    stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
  } catch (error) {
    throw new Error(`${label}解压失败，文件可能已损坏（${errorText(error)}）`);
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // 已取消
        }
        throw new Error(`${label}展开后超过支持的大小`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('超过支持的大小')) throw error;
    throw new Error(`${label}解压失败，文件可能已损坏`);
  }
  if (!total) throw new Error(`${label}解压后为空`);
  return chunks;
}

function decodeUtf8(bytes, label) {
  if (!strictDecoder) strictDecoder = new TextDecoder('utf-8', { fatal: true });
  try {
    return strictDecoder.decode(bytes);
  } catch {
    throw new Error(`${label}不是有效的 UTF-8 文本`);
  }
}

function compareFold(a, b) {
  const left = foldAscii(a);
  const right = foldAscii(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function foldAscii(value) {
  let output = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    output += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i];
  }
  return output;
}

function clampRunes(value, maximum) {
  const runes = [...value];
  return runes.length <= maximum ? value : runes.slice(0, maximum).join('');
}

function exceedsRunes(value, maximum) {
  let count = 0;
  for (const _ of value) {
    count++;
    if (count > maximum) return true;
  }
  return false;
}

function createId(prefix = 'star') {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

function now() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function errorText(error) {
  if (error instanceof Error) {
    if (error.name === 'QuotaExceededError') return '浏览器存储空间不足，无法保存词典';
    return error.message || '词典操作失败';
  }
  return String(error || '词典操作失败');
}

/* ------------------------------------------------------------------ */
/* 公开对象                                                           */
/* ------------------------------------------------------------------ */

const api = {
  init,
  importFiles,
  list,
  remove,
  lookup,
  setEnabled,
  formats: ['stardict', 'mdict', 'mobi'],
  get ready() {
    return ready;
  },
  get hasDicts() {
    return metas.length > 0;
  },
};

/** 调试/验收用纯函数：不依赖 IndexedDB，可在浏览器或 Node 直接跑 fixture。 */
export const __test__ = {
  parseMdictDescriptor,
  parseMdictIndexBuffer,
  buildMdictIndex,
  openMdictForTest,
  queryMdict,
  mdictResourceKey,
  sanitizeMdictHtml,
  parseMobiDictionary,
  extractMobiOrthEntries,
  queryMobi,
  palmDocDecompress,
  foldAscii,
  htmlToText,
  splitSuffix,
};

if (typeof window !== 'undefined') {
  window.wkDictionary = api;
}
