// PDF text extraction. Prefers the system `pdftotext` (Poppler); when that
// tool is absent, falls back to a small pure-Node parser: inflate FlateDecode
// streams with zlib and collect Tj/TJ text, honouring ToUnicode CMaps where
// present. No native module is required.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export class PdfError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PdfError';
  }
}

let pdftotextState;
function hasPdftotext() {
  if (pdftotextState !== undefined) return pdftotextState;
  try {
    const result = spawnSync('pdftotext', ['-v'], {
      timeout: 4000,
      windowsHide: true,
      encoding: 'utf8',
    });
    if (result.error && /** @type {any} */ (result.error).code === 'ENOENT') {
      pdftotextState = false;
    } else {
      const output = `${result.stdout || ''}${result.stderr || ''}`;
      pdftotextState = !result.error && (/pdftotext/i.test(output) || result.status === 0);
    }
  } catch {
    pdftotextState = false;
  }
  return pdftotextState;
}

function decodeWithPdftotext(buffer) {
  const tmp = path.join(os.tmpdir(), `wk-pdf-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  try {
    fs.writeFileSync(tmp, buffer);
    const result = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', tmp, '-'], {
      timeout: 120000,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return null;
    const text = result.stdout.toString('utf8').replace(/\r\n?/g, '\n');
    return text.trim() ? text : null;
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

function decodeUtf16be(buffer) {
  if (!buffer.length) return '';
  if (buffer.length % 2) buffer = buffer.subarray(0, buffer.length - 1);
  return Buffer.from(buffer).swap16().toString('utf16le');
}

function hexToUnicode(hex) {
  if (!hex || hex.length % 2) return '';
  try {
    return decodeUtf16be(Buffer.from(hex, 'hex'));
  } catch {
    return '';
  }
}

function parseToUnicodeMap(text) {
  const map = new Map();
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(pair[1].toLowerCase(), hexToUnicode(pair[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1];
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/g;
    for (const match of body.matchAll(re)) {
      const start = parseInt(match[1], 16);
      const end = parseInt(match[2], 16);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 65535) continue;
      const width = match[1].length;
      if (match[3]) {
        const base = match[3];
        for (let code = start; code <= end; code++) {
          const hex = code.toString(16).padStart(width, '0');
          const offset = code - start;
          const value = hexToUnicode(base);
          if (!value) continue;
          // Increment the final UTF-16 code unit for bfrange defaults.
          const chars = [...value];
          if (chars.length)
            chars[chars.length - 1] = String.fromCharCode(chars[chars.length - 1].charCodeAt(0) + offset);
          map.set(hex, chars.join(''));
        }
      } else if (match[4]) {
        const targets = [...match[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((item) => item[1]);
        for (let i = 0; i < targets.length && start + i <= end; i++) {
          const hex = (start + i).toString(16).padStart(width, '0');
          map.set(hex, hexToUnicode(targets[i]));
        }
      }
    }
  }
  return map;
}

function parsePdfObjects(buffer) {
  const latin = buffer.toString('latin1');
  const objects = new Map();
  const objectRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = objectRe.exec(latin))) {
    const bodyStart = objectRe.lastIndex;
    const endObj = latin.indexOf('endobj', bodyStart);
    if (endObj < 0) break;
    const body = latin.slice(bodyStart, endObj);
    const streamAt = body.indexOf('stream');
    const dict = streamAt >= 0 ? body.slice(0, streamAt) : body;
    let data = null;
    if (streamAt >= 0) {
      let dataStart = bodyStart + streamAt + 6;
      if (latin[dataStart] === '\r') dataStart++;
      if (latin[dataStart] === '\n') dataStart++;
      const endStream = latin.indexOf('endstream', dataStart);
      if (endStream >= 0) {
        let dataEnd = endStream;
        if (latin[dataEnd - 1] === '\n') dataEnd--;
        if (latin[dataEnd - 1] === '\r') dataEnd--;
        data = buffer.subarray(dataStart, dataEnd);
      }
    }
    objects.set(`${match[1]} ${match[2]}`, {
      num: Number(match[1]),
      gen: Number(match[2]),
      dict,
      data,
    });
    objectRe.lastIndex = endObj + 6;
  }
  return { latin, objects };
}

function inflateObjectData(object) {
  if (!object?.data || !object.data.length) return null;
  if (!/\/FlateDecode\b/.test(object.dict)) return null;
  try {
    return zlib.inflateSync(object.data, { maxOutputLength: 128 * 1024 * 1024 });
  } catch {
    try {
      return zlib.inflateRawSync(object.data, { maxOutputLength: 128 * 1024 * 1024 });
    } catch {
      return null;
    }
  }
}

/** FlateDecode when compressed; raw stream data for legal uncompressed PDFs. */
function objectStreamData(object) {
  if (!object?.data || !object.data.length) return null;
  if (/\/FlateDecode\b/.test(object.dict)) return inflateObjectData(object);
  if (/\/Filter\b/.test(object.dict)) return null; // unsupported filter (DCT/ASCII85/...)
  return object.data;
}

function collectCmaps(objects) {
  const merged = new Map();
  for (const object of objects.values()) {
    if (!object.data) continue;
    const content = objectStreamData(object);
    if (!content) continue;
    const text = content.toString('latin1');
    if (!/begincmap|beginbfchar|beginbfrange/.test(text)) continue;
    for (const [key, value] of parseToUnicodeMap(text)) merged.set(key, value);
  }
  return merged;
}

function readLiteralString(content, start) {
  const bytes = [];
  let depth = 0;
  let i = start + 1;
  for (; i < content.length; ) {
    const ch = content[i];
    if (ch === '\\') {
      const next = content[i + 1];
      if (next === undefined) {
        i++;
        break;
      }
      const escapes = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
      if (escapes[next] !== undefined) {
        bytes.push(escapes[next]);
        i += 2;
        continue;
      }
      if (next === '\n') {
        i += 2;
        continue;
      }
      if (next === '\r') {
        i += content[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      const octal = /^[0-7]{1,3}/.exec(content.slice(i + 1, i + 4));
      if (octal) {
        bytes.push(parseInt(octal[0], 8) & 0xff);
        i += 1 + octal[0].length;
        continue;
      }
      bytes.push(next.charCodeAt(0) & 0xff);
      i += 2;
      continue;
    }
    if (ch === '(') {
      if (depth > 0) bytes.push(0x28);
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) {
        i++;
        break;
      }
      depth--;
      bytes.push(0x29);
      i++;
      continue;
    }
    bytes.push(content.charCodeAt(i) & 0xff);
    i++;
  }
  return { bytes: Buffer.from(bytes), next: i };
}

function readHexString(content, start) {
  let i = start + 1;
  let hex = '';
  while (i < content.length && content[i] !== '>') {
    const ch = content[i];
    if (/[0-9a-fA-F]/.test(ch)) hex += ch;
    i++;
  }
  i++;
  if (hex.length % 2) hex += '0';
  return { hex, next: i };
}

const WIN_ANSI = {
  128: '\u20ac',
  130: '\u201a',
  131: '\u0192',
  132: '\u201e',
  133: '\u2026',
  134: '\u2020',
  135: '\u2021',
  136: '\u02c6',
  137: '\u2030',
  138: '\u0160',
  139: '\u2039',
  140: '\u0152',
  142: '\u017d',
  145: '\u2018',
  146: '\u2019',
  147: '\u201c',
  148: '\u201d',
  149: '\u2022',
  150: '\u2013',
  151: '\u2014',
  152: '\u02dc',
  153: '\u2122',
  154: '\u0161',
  155: '\u203a',
  156: '\u0153',
  158: '\u017e',
  159: '\u0178',
};

function decodePdfBytes(bytes, cmap) {
  if (!bytes.length) return '';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16be(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');

  if (cmap.size) {
    // Two-byte CIDs are by far the common case for CJK Type0 fonts.
    if (bytes.length % 2 === 0) {
      const chars = [];
      let mapped = 0;
      for (let i = 0; i < bytes.length; i += 2) {
        const key = bytes.readUInt16BE(i).toString(16).padStart(4, '0');
        const value = cmap.get(key);
        if (value !== undefined) {
          chars.push(value);
          mapped++;
        } else {
          chars.push(String.fromCharCode(bytes.readUInt16BE(i)));
        }
      }
      if (mapped >= Math.ceil(bytes.length / 2) * 0.8) return chars.join('');
    }
    const chars = [];
    let mapped = 0;
    for (let i = 0; i < bytes.length; i++) {
      const key = bytes[i].toString(16).padStart(2, '0');
      const value = cmap.get(key);
      if (value !== undefined) {
        chars.push(value);
        mapped++;
      } else {
        chars.push(WIN_ANSI[bytes[i]] ?? String.fromCharCode(bytes[i]));
      }
    }
    if (mapped) return chars.join('');
  }

  let out = '';
  for (const byte of bytes) out += WIN_ANSI[byte] ?? String.fromCharCode(byte);
  return out;
}

function tokenText(token, cmap) {
  if (!token) return '';
  if (token.kind === 'literal') return decodePdfBytes(token.bytes, cmap);
  if (token.kind === 'hex') {
    const hex = token.hex.toLowerCase();
    if (cmap.size) {
      if (hex.length % 4 === 0) {
        const chars = [];
        let mapped = 0;
        for (let i = 0; i < hex.length; i += 4) {
          const key = hex.slice(i, i + 4);
          if (cmap.has(key)) {
            chars.push(cmap.get(key));
            mapped++;
          } else {
            chars.push(String.fromCharCode(parseInt(key, 16)));
          }
        }
        if (mapped >= Math.ceil(hex.length / 4) * 0.8) return chars.join('');
      }
      if (hex.length % 2 === 0) {
        const chars = [];
        let mapped = 0;
        for (let i = 0; i < hex.length; i += 2) {
          const key = hex.slice(i, i + 2);
          if (cmap.has(key)) {
            chars.push(cmap.get(key));
            mapped++;
          } else {
            chars.push(String.fromCharCode(parseInt(key, 16)));
          }
        }
        if (mapped) return chars.join('');
      }
    }
    return decodePdfBytes(Buffer.from(hex, 'hex'), cmap);
  }
  return '';
}

function extractContentText(content, cmap) {
  let out = '';
  let i = 0;
  let pendingStrings = [];
  let pendingNumbers = [];
  let inArray = 0;
  let arrayItems = [];

  const append = (text) => {
    if (!text) return;
    if (out && !/[\s]$/.test(out) && !/^[\s]/.test(text)) {
      // Adjacent text-showing runs separated by positioning usually need a
      // space; repeated calls without Td are more often one continuous run.
      out += text;
    } else {
      out += text;
    }
  };

  while (i < content.length) {
    const ch = content[i];
    if (ch === '%') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '(') {
      const parsed = readLiteralString(content, i);
      const token = { kind: 'literal', bytes: parsed.bytes };
      if (inArray) arrayItems.push(token);
      else pendingStrings.push(token);
      i = parsed.next;
      continue;
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const parsed = readHexString(content, i);
      const token = { kind: 'hex', hex: parsed.hex };
      if (inArray) arrayItems.push(token);
      else pendingStrings.push(token);
      i = parsed.next;
      continue;
    }
    if (ch === '<' && content[i + 1] === '<') {
      i += 2;
      continue;
    }
    if (ch === '>' && content[i + 1] === '>') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      inArray++;
      arrayItems = [];
      i++;
      continue;
    }
    if (ch === ']') {
      if (inArray > 0) inArray--;
      if (!inArray) {
        pendingStrings.push({ kind: 'array', items: arrayItems });
        arrayItems = [];
      }
      i++;
      continue;
    }
    if (ch === '/') {
      i++;
      while (i < content.length && !/[\s/<>[\]()%{}]/.test(content[i])) i++;
      continue;
    }
    if (/[-+.0-9]/.test(ch) && /[-+.0-9]/.test(content.slice(i, i + 2))) {
      const match = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(content.slice(i, i + 32));
      if (match) {
        const value = Number(match[0]);
        if (Number.isFinite(value)) {
          if (inArray) arrayItems.push({ kind: 'num', value });
          else pendingNumbers.push(value);
        }
        i += match[0].length;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const operator = /^[A-Za-z'"*]+/.exec(content.slice(i, i + 8));
    if (!operator) {
      i++;
      continue;
    }
    const op = operator[0];
    i += op.length;
    switch (op) {
      case 'Tj':
      case "'":
      case '"': {
        if (op !== 'Tj' && out && !out.endsWith('\n')) out += '\n';
        const token = pendingStrings.pop();
        append(tokenText(token, cmap));
        pendingStrings = [];
        pendingNumbers = [];
        break;
      }
      case 'TJ': {
        let token = /** @type {any} */ (pendingStrings.pop());
        if (!token && arrayItems.length) token = { kind: 'array', items: arrayItems };
        arrayItems = [];
        if (token?.kind === 'array') {
          for (const item of token.items) {
            if (item.kind === 'num') {
              if (item.value < -140 && out && !out.endsWith(' ')) out += ' ';
            } else {
              append(tokenText(item, cmap));
            }
          }
        } else if (token) {
          append(tokenText(token, cmap));
        }
        pendingStrings = [];
        pendingNumbers = [];
        break;
      }
      case 'Td':
      case 'TD': {
        const y = pendingNumbers[pendingNumbers.length - 1];
        if (y !== undefined && Math.abs(y) > 0.01 && out && !out.endsWith('\n')) out += '\n';
        pendingNumbers = [];
        pendingStrings = [];
        break;
      }
      case 'T*': {
        if (out && !out.endsWith('\n')) out += '\n';
        pendingNumbers = [];
        pendingStrings = [];
        break;
      }
      case 'ET': {
        if (out && !out.endsWith('\n')) out += '\n';
        pendingNumbers = [];
        pendingStrings = [];
        break;
      }
      case 'BT':
        pendingNumbers = [];
        pendingStrings = [];
        break;
      default:
        pendingNumbers = [];
        pendingStrings = [];
    }
  }
  return out;
}

function pageReferences(objects) {
  const find = (value) => objects.get(value);
  const pages = [];
  const visited = new Set();
  const walk = (ref) => {
    if (!ref || visited.has(ref)) return;
    visited.add(ref);
    const object = find(ref);
    if (!object) return;
    if (/\/Type\s*\/Pages\b/.test(object.dict)) {
      const kids = /\/Kids\s*\[([\s\S]*?)\]/.exec(object.dict);
      if (kids) {
        for (const child of kids[1].matchAll(/(\d+)\s+(\d+)\s+R/g)) walk(`${child[1]} ${child[2]}`);
      }
      return;
    }
    if (/\/Type\s*\/Page\b/.test(object.dict)) {
      const refs = [];
      const contents = /\/Contents\s*(\[[\s\S]*?\]|\d+\s+\d+\s+R)/.exec(object.dict);
      if (contents) {
        for (const item of contents[1].matchAll(/(\d+)\s+(\d+)\s+R/g)) refs.push(`${item[1]} ${item[2]}`);
      }
      pages.push({ ref, contents: refs });
    }
  };

  const catalog = [...objects.values()].find((object) => /\/Type\s*\/Catalog\b/.test(object.dict));
  const rootRef = catalog ? /\/Pages\s+(\d+\s+\d+\s+R)/.exec(catalog.dict)?.[1] : null;
  if (rootRef) walk(rootRef);
  if (!pages.length) {
    for (const [ref, object] of objects) {
      if (!/\/Type\s*\/Page\b/.test(object.dict)) continue;
      const refs = [];
      const contents = /\/Contents\s*(\[[\s\S]*?\]|\d+\s+\d+\s+R)/.exec(object.dict);
      if (contents) for (const item of contents[1].matchAll(/(\d+)\s+(\d+)\s+R/g)) refs.push(`${item[1]} ${item[2]}`);
      pages.push({ ref, contents: refs });
    }
    pages.sort((a, b) => objects.get(a.ref).num - objects.get(b.ref).num);
  }
  return pages;
}

function cleanupText(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function extractWithZlib(buffer) {
  const { latin, objects } = parsePdfObjects(buffer);
  if (!objects.size) return null;
  const cmap = collectCmaps(objects);
  const pages = pageReferences(objects);
  const pageTexts = [];
  for (const page of pages) {
    let text = '';
    for (const ref of page.contents) {
      const object = objects.get(ref);
      const data = objectStreamData(object);
      if (!data) continue;
      text += extractContentText(data.toString('latin1'), cmap);
      if (text && !text.endsWith('\n')) text += '\n';
    }
    const cleaned = cleanupText(text);
    if (cleaned) pageTexts.push(cleaned);
  }

  if (!pageTexts.length) {
    // Some generators omit a usable page tree; scan text-bearing streams.
    const chunks = [];
    for (const object of objects.values()) {
      if (/\/Subtype\s*\/Image\b|\/Type\s*\/Metadata\b|\/Subtype\s*\/XML\b/.test(object.dict)) continue;
      const data = objectStreamData(object);
      if (!data) continue;
      const text = cleanupText(extractContentText(data.toString('latin1'), cmap));
      if (text && /Tj|TJ/.test(data.toString('latin1'))) chunks.push(text);
    }
    if (!chunks.length) return null;
    return chunks.join('\n\n');
  }
  return pageTexts.join('\n\n');
}

/**
 * @returns {{text:string, tool:'pdftotext'|'zlib', pages:number}}
 */
export function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) throw new PdfError('PDF 文件不完整');
  if (!/%PDF-/.test(buffer.subarray(0, 1024).toString('latin1'))) throw new PdfError('不是有效的 PDF 文件');

  if (hasPdftotext()) {
    const text = decodeWithPdftotext(buffer);
    if (text) {
      const pages = text.split(/\f/).filter((page) => page.trim()).length || 1;
      return { text, tool: 'pdftotext', pages };
    }
  }

  const fallback = extractWithZlib(buffer);
  if (fallback) {
    const pages = fallback.split(/\n{2,}/).filter(Boolean).length;
    return { text: fallback, tool: 'zlib', pages };
  }
  throw new PdfError('PDF 中没有可提取的文本（系统未安装 pdftotext，内置解析也未找到 Tj/TJ 文本）');
}

function hasPdftotextAsync() {
  if (pdftotextState !== undefined) return Promise.resolve(pdftotextState);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      pdftotextState = ok;
      resolve(ok);
    };
    let child;
    try {
      child = spawn('pdftotext', ['-v'], { windowsHide: true });
    } catch {
      return finish(false);
    }
    let output = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish(false);
    }, 4000);
    child.stdout?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(/pdftotext/i.test(output) || code === 0);
    });
  });
}

async function decodeWithPdftotextAsync(buffer) {
  const tmp = path.join(os.tmpdir(), `wk-pdf-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  const MAX_OUT = 256 * 1024 * 1024;
  try {
    await fsp.writeFile(tmp, buffer);
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let child;
      try {
        child = spawn('pdftotext', ['-layout', '-enc', 'UTF-8', tmp, '-'], { windowsHide: true });
      } catch {
        return finish(null);
      }
      const chunks = [];
      let total = 0;
      let overflow = false;
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        finish(null);
      }, 120000);
      child.stdout?.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_OUT) {
          overflow = true;
          chunks.length = 0;
          try {
            child.kill('SIGKILL');
          } catch {}
          return;
        }
        if (!overflow) chunks.push(chunk);
      });
      child.stderr?.on('data', () => {});
      child.on('error', () => {
        clearTimeout(timer);
        finish(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (overflow || code !== 0) return finish(null);
        const text = Buffer.concat(chunks).toString('utf8').replace(/\r\n?/g, '\n');
        finish(text.trim() ? text : null);
      });
    });
  } catch {
    return null;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Non-blocking PDF extraction for HTTP request handlers (avoids freezing the
 * Node.js event loop while pdftotext runs on large documents).
 * @returns {Promise<{text:string, tool:'pdftotext'|'zlib', pages:number}>}
 */
export async function extractPdfTextAsync(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) throw new PdfError('PDF 文件不完整');
  if (!/%PDF-/.test(buffer.subarray(0, 1024).toString('latin1'))) throw new PdfError('不是有效的 PDF 文件');

  if (await hasPdftotextAsync()) {
    const text = await decodeWithPdftotextAsync(buffer);
    if (text) {
      const pages = text.split(/\f/).filter((page) => page.trim()).length || 1;
      return { text, tool: 'pdftotext', pages };
    }
  }

  const fallback = extractWithZlib(buffer);
  if (fallback) {
    const pages = fallback.split(/\n{2,}/).filter(Boolean).length;
    return { text: fallback, tool: 'zlib', pages };
  }
  throw new PdfError('PDF 中没有可提取的文本（系统未安装 pdftotext，内置解析也未找到 Tj/TJ 文本）');
}

export function pdftotextAvailable() {
  return hasPdftotext();
}
