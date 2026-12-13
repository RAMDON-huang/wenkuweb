// Minimal ZIP reader/writer built on Node's zlib. No native dependencies.
// Reader supports the two methods used by EPUB/DOCX and virtually every
// txt/图片 ZIP found in the wild: stored (0) and deflate (8).
import zlib from 'node:zlib';

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipError';
  }
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function decodeZipName(bytes, utf8Flag) {
  if (utf8Flag) return bytes.toString('utf8');
  // ZIP without the UTF-8 flag: try strict UTF-8, then the Chinese legacy
  // encoding. Avoid replacing valid names with U+FFFD when we can do better.
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return bytes.toString('latin1');
    }
  }
}

function safeName(name) {
  const normalized = String(name || '')
    .replace(/\\/g, '/')
    .replace(/\0/g, '')
    .replace(/^\/+/, '');
  if (!normalized || normalized.endsWith('/')) return '';
  const parts = normalized.split('/').filter((part) => part && part !== '.' && part !== '..');
  return parts.join('/');
}

/**
 * Read a ZIP archive fully into memory.
 * @returns {{name:string, data:Buffer, size:number, method:number}[]}
 */
export function readZip(
  buf,
  { maxEntries = 2000, maxEntryBytes = 100 * 1024 * 1024, maxTotalBytes = 220 * 1024 * 1024 } = {}
) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('ZIP 文件不完整');
  let eocd = -1;
  const stop = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('不是有效的 ZIP 文件（找不到中央目录）');

  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('暂不支持 ZIP64 压缩包');
  }
  if (count > maxEntries) throw new ZipError(`ZIP 条目过多（${count}）`);
  if (cdOffset + cdSize > buf.length || cdOffset > buf.length) throw new ZipError('ZIP 中央目录越界');

  const entries = [];
  let pointer = cdOffset;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pointer + 46 > buf.length || buf.readUInt32LE(pointer) !== CD_SIG) {
      throw new ZipError('ZIP 中央目录损坏');
    }
    const flags = buf.readUInt16LE(pointer + 8);
    const method = buf.readUInt16LE(pointer + 10);
    const crc = buf.readUInt32LE(pointer + 16);
    const compSize = buf.readUInt32LE(pointer + 20);
    const size = buf.readUInt32LE(pointer + 24);
    const nameLen = buf.readUInt16LE(pointer + 28);
    const extraLen = buf.readUInt16LE(pointer + 30);
    const commentLen = buf.readUInt16LE(pointer + 32);
    const localOffset = buf.readUInt32LE(pointer + 42);
    const entryEnd = pointer + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > buf.length) throw new ZipError('ZIP 中央目录损坏');
    const name = safeName(decodeZipName(buf.subarray(pointer + 46, pointer + 46 + nameLen), flags & 0x800));

    pointer = entryEnd;
    if (!name) continue;
    if (flags & 0x1) throw new ZipError(`ZIP 含加密条目：${name}`);
    if (size > maxEntryBytes) throw new ZipError(`ZIP 条目过大：${name}`);
    if (total + size > maxTotalBytes) throw new ZipError('ZIP 解压后体积过大');
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LFH_SIG) {
      throw new ZipError(`ZIP 条目损坏：${name}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buf.length) throw new ZipError(`ZIP 条目越界：${name}`);

    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: maxEntryBytes });
      } catch (error) {
        throw new ZipError(`ZIP 解压失败：${name}（${error?.message || error}）`);
      }
    } else {
      // Unsupported methods (bzip2/lzma/...) are skipped instead of failing
      // the whole archive; conversion guards ensure enough readable entries.
      continue;
    }
    if (data.length !== size) throw new ZipError(`ZIP 条目长度不符：${name}`);
    if (crc32(data) !== crc) throw new ZipError(`ZIP 条目校验失败：${name}`);
    total += data.length;
    entries.push({ name, data, size: data.length, method });
  }
  return entries;
}

/**
 * Write a ZIP archive. `mimetype` must be first and stored for EPUB.
 * @param {{name:string, data:Buffer|string, store?:boolean}[]} files
 */
export function writeZip(files) {
  if (!Array.isArray(files) || !files.length) throw new ZipError('ZIP 至少需要一个文件');
  const locals = [];
  const centrals = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = 0x21; // 1980-01-01, the conventional "no time" value.

  for (const file of files) {
    const nameBuf = Buffer.from(String(file.name), 'utf8');
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? '');
    const crc = crc32(data);
    const method = file.store ? 0 : 8;
    const compressed = method === 0 ? data : zlib.deflateRawSync(data, { level: 9 });
    const flags = 0x0800; // UTF-8 file name

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LFH_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CD_SIG, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, eocd]);
}
