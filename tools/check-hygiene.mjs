#!/usr/bin/env node
/**
 * 开源基座卫生与脱敏门禁校验（M1 + M3 回归测试）
 * 校验项：
 * 1. 根目录必备开源文件（LICENSE、.gitignore、.env.example）存在且包含关键条目
 * 2. package.json 元信息（非 private、license=SEE LICENSE IN LICENSE、engines.node>=22.0.0）
 * 3. 个人 NAS 补丁说明（LOCAL-CHANGES-*.md、NOTES-PATCHES.md）已移除
 * 4. 公开配置、文档、脚本与运行时代码不含个人部署路径/域名及硬编码第三方盗版/网盘源残留
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF_REL = 'tools/check-hygiene.mjs';
const failures = [];

function check(cond, msg) {
  if (!cond) failures.push(msg);
}

// 1. LICENSE
const licensePath = path.join(ROOT, 'LICENSE');
if (!fs.existsSync(licensePath)) {
  failures.push('missing LICENSE in repository root');
} else {
  const lic = fs.readFileSync(licensePath, 'utf8');
  check(lic.includes('MIT + NO CLAUDE License (MITNC-1.0)'), 'LICENSE missing MITNC-1.0 header');
  check(
    lic.includes('SPDX-License-Identifier: LicenseRef-MITNC-1.0'),
    'LICENSE missing LicenseRef-MITNC-1.0 SPDX header'
  );
}

// 2. .gitignore
const gitignorePath = path.join(ROOT, '.gitignore');
if (!fs.existsSync(gitignorePath)) {
  failures.push('missing .gitignore in repository root');
} else {
  const gi = fs.readFileSync(gitignorePath, 'utf8');
  const lines = gi.split(/\r?\n/).map((l) => l.trim());
  for (const required of ['data/', '.env', '!.env.example', 'node_modules/']) {
    check(lines.includes(required), `.gitignore missing required entry: ${required}`);
  }
}

// 3. .env.example
const envExamplePath = path.join(ROOT, '.env.example');
const REQUIRED_ENV_KEYS = [
  'ADMIN_TOKEN',
  'PORT',
  'HOST',
  'DATA_DIR',
  'INBOX_DIR',
  'SEED_DATA',
  'WENKUWEB_VERSION',
  'WARM_ON_IMPORT',
  'WARM_INCLUDE_FILE',
  'MAX_IMPORT_MB',
  'BUILD_ID',
  'INSPECT_CATALOG_URL',
  'INSPECT_DL_BASE_URL',
];
if (!fs.existsSync(envExamplePath)) {
  failures.push('missing .env.example in repository root');
} else {
  const envText = fs.readFileSync(envExamplePath, 'utf8');
  for (const key of REQUIRED_ENV_KEYS) {
    const re = new RegExp(`^#?\\s*${key}=`, 'm');
    check(re.test(envText), `.env.example missing env variable template: ${key}`);
  }
}

// 4. package.json
const pkgPath = path.join(ROOT, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
check(pkg.private !== true, 'package.json must not have "private": true for open-source release');
check(
  pkg.license === 'SEE LICENSE IN LICENSE',
  `package.json license expected "SEE LICENSE IN LICENSE", got ${JSON.stringify(pkg.license)}`
);
check(
  pkg.engines?.node === '>=22.0.0',
  `package.json engines.node expected ">=22.0.0", got ${JSON.stringify(pkg.engines?.node)}`
);

// 4b. CI & OSS governance files (M6)
for (const rel of [
  '.github/workflows/ci.yml',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'public/vendor/THIRD-PARTY-NOTICES.md',
]) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
    failures.push(`missing required CI/OSS governance file: ${rel}`);
  }
}

// 4c. Documentation consistency (M7)
const readmeText = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
for (const staleRef of ['re/REA-DELTA.md', 'step1-install-cloudflared.sh', 'step2-quick-tunnel-notls.sh']) {
  check(!readmeText.includes(staleRef), `README.md references nonexistent file: ${staleRef}`);
}
const changelogText = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
check(changelogText.includes(`## v${pkg.version}`), `CHANGELOG.md missing release heading "## v${pkg.version}"`);

// 5. Personal patch notes removed
const rootEntries = fs.readdirSync(ROOT);
for (const name of rootEntries) {
  if (/^LOCAL-CHANGES.*\.md$/i.test(name) || name === 'NOTES-PATCHES.md') {
    failures.push(`personal deployment note still present: ${name}`);
  }
}

// 6. Sensitive personal NAS deployment strings & hardcoded third-party catalog/netdisk domains
const SENSITIVE_PATTERNS = [
  { label: 'personal domain (book.ramdon.icu)', re: /book\.ramdon\.icu/i },
  { label: 'NAS volume path (/vol1/ or /vol2/)', re: /\/vol[12]\// },
  { label: 'personal harness path (fn-deepseek)', re: /fn-deepseek/i },
  { label: 'personal deploy script (update-wenku.sh)', re: /update-wenku\.sh/i },
  { label: 'hardcoded third-party catalog (mojimoon)', re: /mojimoon/i },
  { label: 'hardcoded netdisk domain (lanzov.com)', re: /lanzov\.com/i },
];

const TEXT_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.sh',
  '.html',
  '.css',
  '.txt',
  '.example',
]);
const SCAN_DIRS = ['docs', 'server', 'public', 'tools'];
const SKIP_DIRS = new Set(['vendor', 'fonts', 'branding', 'assets', 'node_modules', '.git']);

function scanFile(absPath) {
  const rel = path.relative(ROOT, absPath).split(path.sep).join('/');
  if (rel === SELF_REL) return;
  const text = fs.readFileSync(absPath, 'utf8');
  for (const { label, re } of SENSITIVE_PATTERNS) {
    if (re.test(text)) {
      failures.push(`sensitive string [${label}] found in ${rel}`);
    }
  }
}

function walkDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkDir(full);
    } else if (ent.isFile() && TEXT_EXTS.has(path.extname(ent.name).toLowerCase())) {
      scanFile(full);
    }
  }
}

for (const name of rootEntries) {
  const full = path.join(ROOT, name);
  const st = fs.statSync(full);
  if (
    st.isFile() &&
    (TEXT_EXTS.has(path.extname(name).toLowerCase()) ||
      name === 'Dockerfile' ||
      name === '.gitignore' ||
      name === '.dockerignore')
  ) {
    scanFile(full);
  }
}
for (const d of SCAN_DIRS) {
  walkDir(path.join(ROOT, d));
}

if (failures.length > 0) {
  console.error(`[check-hygiene] FAIL (${failures.length} issues):`);
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log('[check-hygiene] OK: LICENSE, .gitignore, .env.example, package.json metadata, and hygiene scan passed.');
