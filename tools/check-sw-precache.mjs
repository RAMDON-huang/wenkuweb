#!/usr/bin/env node
/**
 * 静态 + 动态依赖检查：解析 index.html / read.html 与 pages.js / reader.js / shelf.js 等入口的
 * 静态 import/export from 以及动态 import('...') 依赖（含传递依赖），与 public/sw.js 的
 * PRECACHE_URLS 逐项比对，缺一个即以非零状态码退出。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SW_PATH = path.join(PUBLIC_DIR, 'sw.js');

const swSrc = fs.readFileSync(SW_PATH, 'utf8');
const listMatch = swSrc.match(/const\s+PRECACHE_URLS\s*=\s*\[([\s\S]*?)\];/);
if (!listMatch) {
  console.error('[check-sw-precache] FAIL: cannot parse PRECACHE_URLS in public/sw.js');
  process.exit(1);
}

const precacheUrls = new Set();
for (const m of listMatch[1].matchAll(/['"]([^'"]+)['"]/g)) {
  precacheUrls.add(m[1]);
}

// 1. 校验 PRECACHE_URLS 中每一项在 public/ 下真实存在
const nonExistent = [];
for (const url of precacheUrls) {
  const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
  const full = path.join(PUBLIC_DIR, rel);
  if (!fs.existsSync(full)) nonExistent.push(url);
}

// 2. 收集 index.html / read.html 静态引用的脚本与样式
const staticDeps = new Set(['/', '/index.html', '/read.html', '/manifest.webmanifest']);
const dynamicDeps = new Set();
for (const htmlFile of ['index.html', 'read.html']) {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, htmlFile), 'utf8');
  for (const m of html.matchAll(/(?:src|href)=["'](\/(?:css|js|vendor|branding)\/[^"'?#]+)["']/g)) {
    staticDeps.add(m[1]);
  }
}

// 3. 递归解析 JS 入口的静态 import / export from 与动态 import('...') 依赖
const entryScripts = ['/js/pages.js', '/js/reader.js', '/js/shelf.js', '/js/glass.js', '/js/theme.js'];
const visited = new Set();
const staticImportRe = /(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm;
const dynamicImportRe = /\bimport\s*\(\s*['"]((?:\.|\.\.|\/js)\/[^'"]+)['"]\s*\)/gm;

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function resolveSpec(fromUrl, spec) {
  const clean = spec.split(/[?#]/)[0];
  if (clean.startsWith('/')) return path.posix.normalize(clean);
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromUrl), clean));
}

function walkJs(urlPath, viaDynamic = false) {
  if (viaDynamic) dynamicDeps.add(urlPath);
  else staticDeps.add(urlPath);
  if (visited.has(urlPath)) return;
  visited.add(urlPath);
  const full = path.join(PUBLIC_DIR, urlPath.replace(/^\/+/, ''));
  if (!fs.existsSync(full)) {
    console.error(`[check-sw-precache] FAIL: imported file not found on disk: ${urlPath}`);
    process.exit(1);
  }
  const code = stripComments(fs.readFileSync(full, 'utf8'));
  for (const m of code.matchAll(staticImportRe)) {
    const resolved = resolveSpec(urlPath, m[1]);
    if (resolved.startsWith('/js/')) {
      walkJs(resolved, viaDynamic);
    }
  }
  for (const m of code.matchAll(dynamicImportRe)) {
    const resolved = resolveSpec(urlPath, m[1]);
    if (resolved.startsWith('/js/')) {
      walkJs(resolved, true);
    }
  }
}

for (const entry of entryScripts) {
  walkJs(entry, false);
}

const allRequired = new Set([...staticDeps, ...dynamicDeps]);
const missing = [...allRequired].filter((u) => !precacheUrls.has(u)).sort();

if (nonExistent.length || missing.length) {
  if (nonExistent.length) {
    console.error('[check-sw-precache] FAIL: PRECACHE_URLS contains missing files:', nonExistent);
  }
  if (missing.length) {
    console.error('[check-sw-precache] FAIL: static/dynamic dependencies missing from PRECACHE_URLS:', missing);
  }
  process.exit(1);
}

console.log(
  `[check-sw-precache] OK: ${precacheUrls.size} precached URLs cover all ${allRequired.size} dependencies (static=${staticDeps.size}, dynamic=${dynamicDeps.size}: ${[...dynamicDeps].sort().join(', ')}).`
);
