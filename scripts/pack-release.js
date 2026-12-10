#!/usr/bin/env node
'use strict';

/**
 * GitHub Release 干净打包与隐私安全审计脚本 (scripts/pack-release.js)
 * 职责：
 *   1. 仅收录白名单开源文件（自动跳过 config.local.json / cache / data / backups / dist）
 *   2. 逐文件执行硬隐私与密钥扫描（拦截真实密钥、私钥、个人硬编码路径）
 *   3. 生成可直接上传 GitHub Release 的跨平台 zip 压缩包
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.join(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const VERSION = process.argv[2] || 'v1.0.0';
const PKG_NAME = `cross-agent-cloud-memory-${VERSION}`;

const INCLUDE_PATHS = [
  'cmem.js',
  'cmem.cmd',
  'start-console.cmd',
  'setup-env.cmd',
  'setup-env.sh',
  'config.example.json',
  'LICENSE',
  'README.md',
  '.gitignore',
  'sql',
  'lib',
  'hooks',
  'ui',
  'templates',
  'scripts',
  'docs',
];

const FORBIDDEN_PATTERNS = [
  { name: 'JWT / Supabase Key', re: /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/ },
  { name: 'sk- API Key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'PEM Private Key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{20,}/ },
  { name: 'Hardcoded Windows User Path', re: /[A-Za-z]:\\Users\\[^\\/\s"']+/ },
];

function collectFiles(relPath, out) {
  const full = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(full)) return;
  const st = fs.statSync(full);
  if (st.isFile()) {
    if (path.basename(full) === 'config.local.json') return;
    out.push({ rel: relPath.replace(/\\/g, '/'), full });
  } else if (st.isDirectory()) {
    for (const ent of fs.readdirSync(full)) {
      if (ent === 'node_modules' || ent === '.git' || ent === 'config.local.json') continue;
      collectFiles(path.join(relPath, ent), out);
    }
  }
}

const BINARY_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.ico', '.zip', '.pdf']);

function runPrivacyAudit(files) {
  const violations = [];
  for (const f of files) {
    // 跳过本脚本自身正则定义、sanitize.js 正则定义以及二进制图片
    if (f.rel === 'scripts/pack-release.js' || f.rel === 'lib/sanitize.js') continue;
    if (BINARY_EXTS.has(path.extname(f.full).toLowerCase())) continue;
    const raw = fs.readFileSync(f.full, 'utf8');
    for (const p of FORBIDDEN_PATTERNS) {
      const m = raw.match(p.re);
      if (m) {
        violations.push({ file: f.rel, rule: p.name, sample: m[0].slice(0, 60) });
      }
    }
  }
  return violations;
}

function main() {
  const files = [];
  for (const p of INCLUDE_PATHS) collectFiles(p, files);

  console.log(`[pack-release] 扫描待打包文件共 ${files.length} 个...`);
  const violations = runPrivacyAudit(files);
  if (violations.length) {
    console.error('❌ 隐私安全审计未通过，已拦截打包：');
    for (const v of violations) {
      console.error(`  - ${v.file} 命中 [${v.rule}]: ${v.sample}`);
    }
    process.exit(1);
  }
  console.log('✅ 隐私与密钥安全审计通过（0 违规项）');

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const stageDir = path.join(DIST_DIR, PKG_NAME);
  if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const f of files) {
    const dst = path.join(stageDir, f.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(f.full, dst);
  }

  const zipPath = path.join(DIST_DIR, `${PKG_NAME}.zip`);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'inherit', windowsHide: true }
    );
  } else {
    execFileSync('zip', ['-rq', zipPath, PKG_NAME], { cwd: DIST_DIR, stdio: 'inherit' });
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  const sizeKB = (fs.statSync(zipPath).size / 1024).toFixed(1);
  console.log(`✅ Release 压缩包已生成：${zipPath} (${sizeKB} KB)`);
}

main();
