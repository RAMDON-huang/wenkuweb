#!/usr/bin/env node
/**
 * 版本单一事实源校验（M2 回归测试）
 * 以 package.json 的 version 为唯一事实源，校验所有静态版本引用保持严格一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const expected = String(pkg.version || '').trim();

const failures = [];

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expected)) {
  failures.push(`package.json version is not valid semver: ${JSON.stringify(expected)}`);
}

function checkRegex(relPath, re, desc) {
  const full = path.join(ROOT, relPath);
  const src = fs.readFileSync(full, 'utf8');
  const m = src.match(re);
  if (!m) {
    failures.push(`${relPath}: cannot find ${desc}`);
    return;
  }
  const actual = m[1];
  if (actual !== expected) {
    failures.push(`${relPath}: ${desc} is "${actual}", expected "${expected}" (from package.json)`);
  }
}

checkRegex(
  'docker-compose.yml',
  /image:\s*wenkuweb:\$\{WENKUWEB_VERSION:-([^}]+)\}/,
  'docker-compose default WENKUWEB_VERSION tag'
);

checkRegex(
  '.env.example',
  /^WENKUWEB_VERSION=([^\s#]+)/m,
  '.env.example WENKUWEB_VERSION'
);

checkRegex(
  'public/js/pages.js',
  /let\s+ADMIN_VERSION\s*=\s*['"]([^'"]+)['"]\s*;/,
  'pages.js fallback ADMIN_VERSION'
);

checkRegex(
  'public/admin.html',
  /id="sidebar-meta">v([^<\s]+)/,
  'admin.html initial sidebar-meta version'
);

if (failures.length > 0) {
  console.error(`[check-version] FAIL (${failures.length} mismatches):`);
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log(`[check-version] OK: all version references match package.json (${expected}).`);
