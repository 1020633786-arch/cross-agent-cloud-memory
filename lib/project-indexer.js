'use strict';

/**
 * 零 API 成本项目资产索引器 (lib/project-indexer.js · L1 磁盘事实层)
 * 职责：
 *   - 扫描套件自身及 config.local.json 中 indexRoots 配置的项目目录
 *   - 提取文件首部注释或 Markdown 标题，生成精简清单 cache/project-map.json
 *   - 供每轮自动召回与 recall 检索使用，防止 AI 失忆后重复造轮子
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isExcludedPath, redactSecrets, cleanClip } = require('./sanitize');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'backups',
  'cache',
  'data',
  'runtime',
  'dist',
  'build',
  'logs',
  'tmp',
  'temp',
  'screenshots',
  '__pycache__',
  '.venv',
  'venv',
]);

const SKIP_FILES = new Set([
  'config.local.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

const CODE_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.ps1',
  '.sh',
  '.cmd',
  '.bat',
  '.md',
  '.sql',
]);

function extractHeadSummary(filePath, ext) {
  let raw = '';
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2400);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    raw = buf.slice(0, bytes).toString('utf8').replace(/^\uFEFF/, '');
  } catch (_) {
    return '';
  }

  const lines = raw.split(/\r?\n/);

  if (ext === '.md') {
    const heads = [];
    for (const l of lines) {
      const m = l.trim().match(/^#{1,3}\s+(.+)/);
      if (m && m[1]) {
        heads.push(m[1].trim());
        if (heads.length >= 3) break;
      }
    }
    return cleanClip(redactSecrets(heads.join(' · ')), 160);
  }

  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.go', '.rs'].includes(ext)) {
    const docMatch = raw.match(/\/\*\*?([\s\S]*?)\*\//);
    if (docMatch && docMatch[1]) {
      const docLines = docMatch[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\*+\s?/, '').trim())
        .filter((l) => l && !/^[-=]{3,}$/.test(l))
        .slice(0, 8);
      if (docLines.length) return cleanClip(redactSecrets(docLines.join(' | ')), 240);
    }
    const sl = lines
      .slice(0, 12)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('//'))
      .map((l) => l.replace(/^\/\/+\s?/, '').trim())
      .filter(Boolean)
      .slice(0, 3);
    return cleanClip(redactSecrets(sl.join(' | ')), 160);
  }

  if (ext === '.py' || ext === '.sh') {
    const cl = lines
      .slice(0, 15)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('#') && !l.startsWith('#!'))
      .map((l) => l.replace(/^#+\s?/, '').trim())
      .filter(Boolean)
      .slice(0, 3);
    return cleanClip(redactSecrets(cl.join(' | ')), 160);
  }

  if (ext === '.ps1') {
    const blk = raw.match(/<#([\s\S]*?)#>/);
    if (blk && blk[1]) {
      const bLines = blk[1]
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^[-=]{3,}$/.test(l))
        .slice(0, 4);
      if (bLines.length) return cleanClip(redactSecrets(bLines.join(' | ')), 180);
    }
    const cl = lines
      .slice(0, 15)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('#') && !l.startsWith('#!'))
      .map((l) => l.replace(/^#+\s?/, '').trim())
      .filter(Boolean)
      .slice(0, 3);
    return cleanClip(redactSecrets(cl.join(' | ')), 160);
  }

  if (ext === '.cmd' || ext === '.bat') {
    const clues = [];
    for (const l of lines.slice(0, 30)) {
      const t = l.trim();
      if (/^(rem|::)\s+/i.test(t)) {
        clues.push(t.replace(/^(rem|::)\s+/i, '').trim());
      } else if (/^echo\s+\[?/i.test(t) && !/^echo\s+(off|on)$/i.test(t)) {
        clues.push(t.replace(/^echo\s+/i, '').trim());
      }
      if (clues.length >= 3) break;
    }
    return cleanClip(redactSecrets(clues.join(' | ')), 160);
  }

  if (ext === '.sql') {
    const sl = lines
      .slice(0, 15)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('--') || /^create\s+table/i.test(l))
      .map((l) => l.replace(/^--+\s?/, '').trim())
      .filter(Boolean)
      .slice(0, 3);
    return cleanClip(redactSecrets(sl.join(' | ')), 160);
  }

  return '';
}

function scanProjectTree(rootPath, projectName, privacyCfg, maxDepth = 3, maxFiles = 30) {
  const items = [];
  if (!rootPath || !fs.existsSync(rootPath)) return items;

  function walk(dir, depth) {
    if (depth > maxDepth || items.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }

    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    for (const ent of entries) {
      if (items.length >= maxFiles) break;
      const name = ent.name;
      if (name.startsWith('.') || SKIP_DIRS.has(name) || SKIP_FILES.has(name)) continue;
      if (name.includes('.bak') || name.endsWith('.log')) continue;

      const full = path.join(dir, name);
      if (isExcludedPath(full, privacyCfg)) continue;

      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (!CODE_EXTS.has(ext)) continue;
        let st;
        try {
          st = fs.statSync(full);
        } catch (_) {
          continue;
        }
        if (st.size === 0 || st.size > 2 * 1024 * 1024) continue;

        const rel = path.relative(rootPath, full).replace(/\\/g, '/');
        const summary = extractHeadSummary(full, ext);
        items.push({
          id: `asset:${projectName}/${rel}`,
          project: projectName,
          relPath: rel,
          absPath: full,
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          mtimeMs: Math.round(st.mtimeMs),
          summary: summary || `${projectName} 模块文件 ${rel}`,
        });
      }
    }
  }

  walk(rootPath, 0);
  return items;
}

function buildProjectIndex(opts = {}) {
  const rootDir = opts.rootDir || path.join(__dirname, '..');
  const privacy = opts.privacy || {};
  const indexRoots = Array.isArray(opts.indexRoots) ? opts.indexRoots : [];
  const allItems = [];

  // 1. 记忆系统自身模块
  allItems.push(...scanProjectTree(rootDir, 'cross-agent-cloud-memory', privacy, 2, 35));

  // 2. 用户在 config.local.json 中配置的自定义项目目录
  for (const entry of indexRoots) {
    const spec = typeof entry === 'string' ? { path: entry } : entry;
    if (!spec || !spec.path) continue;
    const abs = path.resolve(spec.path);
    if (!fs.existsSync(abs) || isExcludedPath(abs, privacy)) continue;
    const name = spec.name || path.basename(abs);
    allItems.push(...scanProjectTree(abs, name, privacy, spec.maxDepth || 2, spec.maxFiles || 25));
  }

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    deviceHostname: os.hostname(),
    total: allItems.length,
    items: allItems,
  };
}

function saveProjectIndex(cacheDir, opts = {}) {
  const data = buildProjectIndex(opts);
  fs.mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, 'project-map.json');
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (_) {
    fs.writeFileSync(target, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch (__) {}
  }
  return data;
}

function renderProjectMapCompact(indexData) {
  const items = (indexData && Array.isArray(indexData.items) && indexData.items) || [];
  if (!items.length) return '';
  const groups = new Map();
  for (const it of items) {
    const p = it.project || 'other';
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(it);
  }
  const lines = [];
  for (const [proj, arr] of groups.entries()) {
    const names = arr
      .slice(0, 6)
      .map((x) => path.basename(x.relPath === 'package.json' ? x.project : x.relPath))
      .join(', ');
    const more = arr.length > 6 ? ` 等${arr.length}个` : '';
    lines.push(`· ${proj}: ${names}${more}`);
  }
  return lines.join('\n');
}

module.exports = {
  buildProjectIndex,
  saveProjectIndex,
  renderProjectMapCompact,
};
