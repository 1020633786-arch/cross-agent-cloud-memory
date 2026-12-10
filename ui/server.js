#!/usr/bin/env node
'use strict';

/**
 * 跨Agent云端记忆系统 · 本地可视化控制台服务 (ui/server.js)
 * 零第三方依赖，仅监听本机 127.0.0.1（默认端口 18910，被占用自动递增）
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { resolveProxy } = require('../lib/net');
const { createStorageAdapter, normalizeStorageConfig } = require('../lib/storage');
const gov = require('../lib/governance');
const {
  getDefaultPaths,
  deploySelectedPlatforms,
  rollbackLast,
  getAutoSyncStatus,
  setAutoSyncTask,
} = require('../lib/deployer');

const ROOT_DIR = path.join(__dirname, '..');
const CONFIG_PATH = process.env.CMEM_CONFIG || path.join(ROOT_DIR, 'config.local.json');
const CACHE_DIR = process.env.CMEM_CACHE_DIR ? path.resolve(process.env.CMEM_CACHE_DIR) : path.join(ROOT_DIR, 'cache');
const HTML_PATH = path.join(__dirname, 'index.html');

function resolveDeviceId(cfg) {
  const raw = String((cfg && cfg.deviceId) || '').trim();
  if (raw && raw.toLowerCase() !== 'auto') return raw;
  return os.hostname() || 'LOCAL-PC';
}

function loadConfig() {
  const dflt = {
    deviceId: 'auto',
    profileName: '',
    timezoneOffsetHours: 8,
    storage: { type: 'local', localDir: './data', supabaseUrl: '', supabaseServiceKey: '', adapterPath: '' },
    proxy: '',
    indexRoots: [],
    extraAccounts: [],
    privacy: { excludePathKeywords: ['private', 'secrets', '.ssh'], redactRegexes: [], maxSnippetChars: 320 },
  };
  try {
    if (!fs.existsSync(CONFIG_PATH)) return dflt;
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...dflt, ...parsed, storage: { ...dflt.storage, ...(parsed.storage || {}) } };
  } catch (_) {
    return dflt;
  }
}

function readJsonSafe(p, dflt) {
  try {
    if (!fs.existsSync(p)) return dflt;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return dflt;
  }
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function pickFolderDialog(initialDir) {
  if (process.platform !== 'win32') return '';
  const safeInit = String(initialDir || '').replace(/'/g, "''");
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$f.Description = "请选择对应目录"',
    '$f.ShowNewFolderButton = $true',
    `if ('${safeInit}' -and (Test-Path '${safeInit}')) { $f.SelectedPath = '${safeInit}' }`,
    '$top = New-Object System.Windows.Forms.Form',
    '$top.TopMost = $true',
    'if ($f.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }',
  ].join('; ');

  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    });
    return String(out || '').trim();
  } catch (_) {
    return '';
  }
}

async function handleApi(req, res) {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/api/state') {
    const cfg = loadConfig();
    const sc = normalizeStorageConfig(cfg, ROOT_DIR);
    const proxy = resolveProxy(cfg.proxy);
    const anchors = readJsonSafe(path.join(CACHE_DIR, 'anchors.json'), []);
    const events = readJsonSafe(path.join(CACHE_DIR, 'events.json'), []);
    const projMap = readJsonSafe(path.join(CACHE_DIR, 'project-map.json'), { items: [] });
    const defaults = getDefaultPaths();
    const autoSync = getAutoSyncStatus();

    let backendOk = false;
    let backendVia = '';
    let backendErr = '';
    let storageLabel = sc.type;
    try {
      const adapter = createStorageAdapter(cfg, ROOT_DIR);
      storageLabel = adapter.label;
      if (adapter.isConfigured()) {
        const pingRes = await adapter.ping(6000);
        backendOk = !!pingRes.ok;
        backendVia = pingRes.via || adapter.type;
      } else {
        backendErr = '尚未填写凭据';
      }
    } catch (e) {
      backendErr = e.message;
    }

    return sendJson(res, 200, {
      deviceId: resolveDeviceId(cfg),
      profileName: cfg.profileName || '',
      storageType: sc.type,
      storageLabel,
      storageForm: {
        type: sc.type,
        localDir: (cfg.storage && cfg.storage.localDir) || './data',
        supabaseUrl: (cfg.storage && cfg.storage.supabaseUrl) || '',
        hasSupabaseKey: Boolean(
          cfg.storage &&
            cfg.storage.supabaseServiceKey &&
            !String(cfg.storage.supabaseServiceKey).includes('paste-your')
        ),
        adapterPath: (cfg.storage && cfg.storage.adapterPath) || '',
        proxy: cfg.proxy || '',
      },
      proxy: proxy ? `${proxy.raw} (${proxy.source})` : '直连',
      backendOk,
      backendVia,
      backendErr,
      anchorCount: anchors.length,
      eventCount: events.length,
      assetCount: (projMap.items || []).length,
      autoSync,
      defaults,
      isWindows: process.platform === 'win32',
    });
  }

  if (req.method === 'POST' && url === '/api/config') {
    try {
      const body = await readBodyJson(req);
      const cur = loadConfig();
      const next = {
        ...cur,
        profileName: body.profileName !== undefined ? String(body.profileName).trim() : cur.profileName,
        proxy: body.proxy !== undefined ? String(body.proxy).trim() : cur.proxy,
        storage: {
          ...(cur.storage || {}),
          type: body.type || (cur.storage && cur.storage.type) || 'local',
          localDir: body.localDir !== undefined ? String(body.localDir).trim() || './data' : cur.storage.localDir,
          supabaseUrl: body.supabaseUrl !== undefined ? String(body.supabaseUrl).trim() : cur.storage.supabaseUrl,
          adapterPath: body.adapterPath !== undefined ? String(body.adapterPath).trim() : cur.storage.adapterPath,
        },
      };
      if (body.supabaseServiceKey && String(body.supabaseServiceKey).trim()) {
        next.storage.supabaseServiceKey = String(body.supabaseServiceKey).trim();
      }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true, configPath: CONFIG_PATH });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  if (req.method === 'GET' && url === '/api/memory') {
    const cfg = loadConfig();
    const adapter = createStorageAdapter(cfg, ROOT_DIR);
    const anchors = readJsonSafe(path.join(CACHE_DIR, 'anchors.json'), []);
    const events = readJsonSafe(path.join(CACHE_DIR, 'events.json'), []);
    const brief = gov.renderCloudBrief(anchors, events, {
      deviceId: resolveDeviceId(cfg),
      platform: 'antigravity',
      profileName: cfg.profileName,
      timezoneOffsetHours: cfg.timezoneOffsetHours || 8,
      storageLabel: adapter.label,
      cmemCmd: path.join(ROOT_DIR, 'cmem.cmd'),
      cmemJs: path.join(ROOT_DIR, 'cmem.js'),
    });
    const audit = gov.analyzeAudit(anchors);
    return sendJson(res, 200, {
      brief,
      anchors: anchors.slice(0, 100),
      events: events.slice(0, 60),
      auditSummary: {
        live: audit.live.length,
        dead: audit.dead.length,
        scoped: audit.scoped.length,
        pairs: audit.pairs.length,
      },
    });
  }

  if (req.method === 'POST' && url === '/api/pick-folder') {
    const body = await readBodyJson(req);
    const picked = pickFolderDialog(body.initialDir || '');
    return sendJson(res, 200, { path: picked });
  }

  if (req.method === 'POST' && url === '/api/deploy') {
    const body = await readBodyJson(req);
    const result = deploySelectedPlatforms(body);
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && url === '/api/rollback') {
    try {
      const result = rollbackLast();
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && url === '/api/sync') {
    try {
      const cmemJs = path.join(ROOT_DIR, 'cmem.js');
      const out = execFileSync(process.execPath, [cmemJs, 'sync'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 45000,
        env: { ...process.env, CMEM_CONFIG: CONFIG_PATH, CMEM_CACHE_DIR: CACHE_DIR },
      });
      const anchors = readJsonSafe(path.join(CACHE_DIR, 'anchors.json'), []);
      const events = readJsonSafe(path.join(CACHE_DIR, 'events.json'), []);
      return sendJson(res, 200, {
        ok: true,
        log: out.trim(),
        anchorCount: anchors.length,
        eventCount: events.length,
      });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && url === '/api/auto-sync') {
    try {
      const body = await readBodyJson(req);
      const status = setAutoSyncTask(!!body.enabled);
      return sendJson(res, 200, { ok: true, autoSync: status });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  sendJson(res, 404, { error: 'Not found' });
}

function startServer(port = Number(process.env.CMEM_UI_PORT) || 18910) {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/')) {
        return await handleApi(req, res);
      }
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < 18930) {
      startServer(port + 1);
    } else {
      console.error(`[控制台启动失败] ${err.message}`);
      process.exit(1);
    }
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log('=== 跨Agent云端记忆系统 · 本地控制台已启动 ===');
    console.log(`访问地址: ${url}`);
    if (!process.argv.includes('--no-open') && process.platform === 'win32') {
      try {
        spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
      } catch (_) {}
    }
  });

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { startServer };
