#!/usr/bin/env node
'use strict';

/**
 * 跨Agent云端记忆系统 (Cross-Agent Cloud Memory) · cmem.js
 * 零第三方依赖 · 可插拔存储后端（local / supabase / custom）
 *
 * 常用命令：
 *   node cmem.js init                                      # 从模板初始化 config.local.json（默认 local 零配置模式）
 *   node cmem.js status                                    # 检查代理探测、存储后端与本地缓存状态
 *   node cmem.js brief [--platform=<p>] [--all] [--offline] [--out=<path>]
 *   node cmem.js fast ["<任务>"] [--platform=<p>]          # 触发词快速查坑 / 规则路由
 *   node cmem.js recall <关键词...> [--full] [--platform=<p>] [--account=<acc>]
 *   node cmem.js add <pitfall|open|decision|user|env> title="..." ...
 *   node cmem.js update <id|标题片段> key=value ...
 *   node cmem.js retire <id|标题片段> reason="..."
 *   node cmem.js revive <id|标题片段>
 *   node cmem.js dup title="..." [trigger="..."]
 *   node cmem.js audit                                     # 冲突 / 失效 / 超期体检
 *   node cmem.js ls [category] [--all]
 *   node cmem.js history [id|标题片段]
 *   node cmem.js collect [--all]                           # 跨端 L0 会话水位线增量采集
 *   node cmem.js index                                     # 刷新 L1 磁盘项目资产索引
 *   node cmem.js push | pull [--full] | sync               # 与唯一事实源双向同步
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveProxy } = require('./lib/net');
const { createStorageAdapter } = require('./lib/storage');
const { redactSecrets, cleanClip } = require('./lib/sanitize');
const { collectIncremental } = require('./lib/collector');
const { saveProjectIndex, renderProjectMapCompact } = require('./lib/project-indexer');
const gov = require('./lib/governance');

const ROOT_DIR = __dirname;
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config.local.json');
const EXAMPLE_CONFIG_PATH = path.join(ROOT_DIR, 'config.example.json');
const DEFAULT_CACHE_DIR = path.join(ROOT_DIR, 'cache');

function resolveDeviceId(cfg) {
  const raw = String((cfg && cfg.deviceId) || '').trim();
  if (raw && raw.toLowerCase() !== 'auto') return raw;
  return os.hostname() || 'LOCAL-PC';
}

function getTzOffset(cfg) {
  return Number.isFinite(cfg && cfg.timezoneOffsetHours) ? cfg.timezoneOffsetHours : 8;
}

function loadConfig() {
  const cfgPath = process.env.CMEM_CONFIG || DEFAULT_CONFIG_PATH;
  const fallback = {
    deviceId: resolveDeviceId(null),
    profileName: '',
    timezoneOffsetHours: 8,
    storage: { type: 'local', localDir: './data' },
    proxy: '',
    indexRoots: [],
    extraAccounts: [],
    collector: { highValueKeywords: [] },
    privacy: { excludePathKeywords: ['private', 'secrets', '.ssh'], redactRegexes: [], maxSnippetChars: 320 },
    governance: { fastPathRoutes: [], conceptBridges: [] },
  };
  if (!fs.existsSync(cfgPath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const merged = { ...fallback, ...parsed };
    merged.deviceId = resolveDeviceId(merged);
    return merged;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return { ...fallback, readOnlyFallback: true };
    }
    console.error(`[cmem] 读取配置失败 (${cfgPath}): ${err.message}`);
    process.exit(2);
  }
}

function getCacheDir(args) {
  const custom = (args.find((a) => a.startsWith('--cache-dir=')) || '').slice('--cache-dir='.length);
  const envDir = process.env.CMEM_CACHE_DIR || '';
  const dir = custom ? path.resolve(custom) : envDir ? path.resolve(envDir) : DEFAULT_CACHE_DIR;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return { dir, isCustom: Boolean(custom || envDir) };
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const uniq = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const tmp = `${filePath}.tmp-${uniq}`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (_) {
    fs.writeFileSync(filePath, text, 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch (__) {}
  }
}

function writeJsonAtomic(filePath, data) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2));
}

function readPending(cacheDir) {
  const p = readJsonSafe(path.join(cacheDir, 'pending.json'), { anchorIds: [], eventIds: [] });
  return {
    anchorIds: Array.isArray(p.anchorIds) ? p.anchorIds : [],
    eventIds: Array.isArray(p.eventIds) ? p.eventIds : [],
  };
}

function writePending(cacheDir, pending) {
  writeJsonAtomic(path.join(cacheDir, 'pending.json'), {
    anchorIds: [...new Set(pending.anchorIds || [])],
    eventIds: [...new Set(pending.eventIds || [])],
  });
}

function readMeta(cacheDir) {
  return readJsonSafe(path.join(cacheDir, 'meta.json'), {});
}

function writeMeta(cacheDir, patch) {
  const cur = readMeta(cacheDir);
  writeJsonAtomic(path.join(cacheDir, 'meta.json'), { ...cur, ...patch });
}

function getCacheTimestampIso(cacheDir) {
  const meta = readMeta(cacheDir);
  if (meta.lastOnlineSyncAt) return meta.lastOnlineSyncAt;
  const ap = path.join(cacheDir, 'anchors.json');
  if (fs.existsSync(ap)) {
    try {
      return new Date(fs.statSync(ap).mtimeMs).toISOString();
    } catch (_) {}
  }
  return '';
}

function sortEventsDesc(events) {
  return [...events].sort((a, b) => gov.tsMs(b.ts) - gov.tsMs(a.ts));
}

function mergeEvents(existingEvents, incomingEvents) {
  const map = new Map();
  for (const e of existingEvents) map.set(e.id, e);
  for (const e of incomingEvents) map.set(e.id, e);
  return sortEventsDesc([...map.values()]);
}

function mergeAnchorsRemoteAuthoritative(localAnchors, remoteAnchors, pendingAnchorIds) {
  const dirtySet = new Set(pendingAnchorIds || []);
  const localMap = new Map();
  for (const a of localAnchors) localMap.set(a.id, a);

  const outMap = new Map();
  for (const r of remoteAnchors) outMap.set(r.id, r);

  for (const id of dirtySet) {
    const loc = localMap.get(id);
    if (!loc) continue;
    const rem = outMap.get(id);
    if (
      !rem ||
      Number(loc.version || 0) > Number(rem.version || 0) ||
      (Number(loc.version || 0) === Number(rem.version || 0) &&
        gov.tsMs(loc.updated_at) > gov.tsMs(rem.updated_at))
    ) {
      outMap.set(id, loc);
    }
  }
  return [...outMap.values()];
}

function probeRuntimeEnv(cfg) {
  const proxy = resolveProxy(cfg && cfg.proxy);
  const homeDir = os.homedir();
  const account = path.basename(homeDir) || process.env.USERNAME || process.env.USER || 'local';
  return {
    account,
    homeDir,
    proxyText: proxy ? `${proxy.raw}（来源：${proxy.source}）` : '未检测到系统代理（直连）',
  };
}

function resolveDshBriefPath(cfg) {
  if (cfg && cfg.dshBriefPath) return path.resolve(cfg.dshBriefPath);
  return path.join(os.homedir(), 'Documents', 'MEMORY-BRIEF.md');
}

function refreshDshBriefQuiet(cfg, storage, cacheDir, isCustomCache, opts = {}) {
  if (isCustomCache) return false;
  const briefPath = resolveDshBriefPath(cfg);
  if (!fs.existsSync(briefPath) && !(cfg && cfg.dshBriefPath)) return false;
  try {
    const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
    const events = readJsonSafe(path.join(cacheDir, 'events.json'), []);
    if (!anchors.length) return false;
    let text = gov.renderCloudBrief(anchors, events, {
      deviceId: resolveDeviceId(cfg),
      platform: 'dsh',
      forFile: true,
      offline: !!opts.offline,
      cacheTimeIso: getCacheTimestampIso(cacheDir),
      runtimeEnv: probeRuntimeEnv(cfg),
      profileName: cfg.profileName,
      timezoneOffsetHours: getTzOffset(cfg),
      storageLabel: storage.label,
      fastPathRoutes: cfg.governance && cfg.governance.fastPathRoutes,
      cmemCmd: path.join(ROOT_DIR, 'cmem.cmd'),
      cmemJs: path.join(ROOT_DIR, 'cmem.js'),
    });
    const projMap = readJsonSafe(path.join(cacheDir, 'project-map.json'), null);
    const compactMap = renderProjectMapCompact(projMap);
    if (compactMap) {
      text += `\n\n--- 本机已落地项目模块索引（L1 自动扫描）---\n${compactMap}`;
    }
    const prev = fs.existsSync(briefPath) ? fs.readFileSync(briefPath, 'utf8') : '';
    if (prev !== `${text}\n`) {
      writeTextAtomic(briefPath, `${text}\n`);
    }
    return true;
  } catch (_) {
    return false;
  }
}

function resolveAnchorTarget(anchors, ref) {
  const needle = String(ref || '').trim();
  if (!needle) {
    gov.rejectWrite('缺少目标锚点 ID 或标题片段', '用法：cmem retire <id|标题片段> reason="…"');
  }
  const exact = anchors.find((a) => a.id === needle);
  if (exact) return exact;

  const lower = needle.toLowerCase();
  const hits = anchors.filter(
    (a) =>
      a.id.toLowerCase().includes(lower) ||
      gov.cleanTitle(a.title).toLowerCase().includes(lower)
  );
  if (hits.length === 1) return hits[0];
  if (!hits.length) {
    gov.rejectWrite(`找不到匹配的锚点：「${needle}」`, '运行 cmem ls 查看所有锚点 ID');
  }
  const list = hits
    .slice(0, 8)
    .map((h) => `  [${h.id}] (${h.category}/${h.status}) ${gov.cleanTitle(h.title)}`)
    .join('\n');
  gov.rejectWrite(`「${needle}」命中 ${hits.length} 条，拒绝猜测，请指定精确 ID：\n${list}`);
}

function appendAnchorSnapshot(cacheDir, oldAnchor, action) {
  if (!oldAnchor || !oldAnchor.id) return;
  try {
    const histPath = path.join(cacheDir, 'anchor-history.jsonl');
    const rec = {
      saved_at: new Date().toISOString(),
      action,
      id: oldAnchor.id,
      version: oldAnchor.version || 1,
      status: oldAnchor.status,
      title: oldAnchor.title,
      scope: oldAnchor.scope,
      triggers: oldAnchor.triggers || '',
      dead_reason: oldAnchor.dead_reason || '',
      content: oldAnchor.content || '',
    };
    fs.appendFileSync(histPath, `${JSON.stringify(rec)}\n`, 'utf8');
  } catch (_) {}
}

async function persistAndPushAnchor(cfg, storage, cacheDir, isCustomCache, anchors, anchor) {
  const idx = anchors.findIndex((a) => a.id === anchor.id);
  if (idx >= 0) anchors[idx] = anchor;
  else anchors.push(anchor);

  writeJsonAtomic(path.join(cacheDir, 'anchors.json'), anchors);

  let synced = false;
  let via = '';
  let syncErr = '';
  if (storage.isConfigured()) {
    try {
      const r = await storage.upsertAnchors([anchor], 10000);
      via = r.via || storage.type;
      synced = true;
      const pending = readPending(cacheDir);
      pending.anchorIds = pending.anchorIds.filter((id) => id !== anchor.id);
      writePending(cacheDir, pending);
      writeMeta(cacheDir, { lastOnlineSyncAt: new Date().toISOString() });
    } catch (err) {
      syncErr = err.message;
      const pending = readPending(cacheDir);
      pending.anchorIds.push(anchor.id);
      writePending(cacheDir, pending);
    }
  } else {
    const pending = readPending(cacheDir);
    pending.anchorIds.push(anchor.id);
    writePending(cacheDir, pending);
  }

  refreshDshBriefQuiet(cfg, storage, cacheDir, isCustomCache, { offline: !synced });
  return { synced, via, syncErr };
}

// ---- 命令实现 ----

function cmdInit() {
  const target = process.env.CMEM_CONFIG || DEFAULT_CONFIG_PATH;
  if (fs.existsSync(target)) {
    console.log(`配置文件已存在：${target}（未覆盖）`);
    return;
  }
  fs.copyFileSync(EXAMPLE_CONFIG_PATH, target);
  console.log(`✅ 已初始化配置文件：${target}`);
  console.log('   默认启用 local 本地存储模式（零云端依赖，直接可用）。');
  console.log('   若需接 Supabase 或自建数据库，可编辑该文件或启动 Web 控制台配置。');
}

async function cmdStatus(cfg, storage, cacheDir) {
  const proxy = resolveProxy(cfg.proxy);
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const events = readJsonSafe(path.join(cacheDir, 'events.json'), []);
  const cursors = readJsonSafe(path.join(cacheDir, 'cursors.json'), {});
  const pending = readPending(cacheDir);
  const meta = readMeta(cacheDir);

  console.log('=== 跨Agent云端记忆系统 · 状态检查 ===');
  console.log(`存储后端模式 : ${storage.type} (${storage.label})`);
  console.log(`本机设备 ID  : ${resolveDeviceId(cfg)}`);
  console.log(`本地缓存目录 : ${cacheDir}`);
  console.log(
    `系统代理探测 : ${proxy ? `${proxy.raw} (来源: ${proxy.source})` : '未检测到代理（直连）'}`
  );
  console.log(`本地 L2 锚点 : ${anchors.length} 条（待上传离线修改: ${pending.anchorIds.length} 条）`);
  console.log(
    `本地 L0 线索 : ${events.length} 条（水位线游标 ${Object.keys(cursors).length} 个 · 待上传: ${pending.eventIds.length} 条）`
  );
  if (meta.lastOnlineSyncAt) {
    console.log(`上次后端同步 : ${gov.bjtStamp(meta.lastOnlineSyncAt, getTzOffset(cfg))}`);
  }

  if (!storage.isConfigured()) {
    console.log('后端连接状态 : 待配置（请编辑 config.local.json 或在控制台切换存储后端）');
    return;
  }

  try {
    const res = await storage.ping(8000);
    console.log(`后端连通测试 : ✅ 成功 (${res.detail} via ${res.via})`);
  } catch (err) {
    console.log(`后端连通测试 : ❌ 失败 (${err.message})`);
  }
}

function cmdCollect(cfg, cacheDir, forceAll) {
  const cursorsPath = path.join(cacheDir, 'cursors.json');
  const eventsPath = path.join(cacheDir, 'events.json');
  const cursors = readJsonSafe(cursorsPath, {});
  const existingEvents = readJsonSafe(eventsPath, []);

  const { newEvents, stats, updatedCursors } = collectIncremental({
    deviceId: resolveDeviceId(cfg),
    privacy: cfg.privacy || {},
    extraAccounts: cfg.extraAccounts || [],
    highValueKeywords: (cfg.collector && cfg.collector.highValueKeywords) || [],
    cursors,
    forceAll,
  });

  const allEvents = mergeEvents(existingEvents, newEvents);
  writeJsonAtomic(eventsPath, allEvents);
  writeJsonAtomic(cursorsPath, updatedCursors);

  if (newEvents.length) {
    const pending = readPending(cacheDir);
    for (const e of newEvents) pending.eventIds.push(e.id);
    writePending(cacheDir, pending);
  }

  const accStats = {};
  for (const ev of allEvents) {
    const k = `${ev.platform}(${ev.account})`;
    accStats[k] = (accStats[k] || 0) + 1;
  }

  console.log('=== L0 跨Agent增量采集完成 ===');
  console.log(
    `本次扫描: DSH=${stats.dshFilesScanned} · Antigravity=${stats.agySessionsScanned} · WorkBuddy/Claude=${stats.otherScanned}`
  );
  console.log(`新增/更新线索: ${newEvents.length} 条 | 本地缓存线索: ${allEvents.length} 条`);
  if (Object.keys(accStats).length) {
    console.log(
      `来源分布: ${Object.entries(accStats)
        .map(([k, v]) => `${k}=${v}`)
        .join(' · ')}`
    );
  }
  return { newEvents, allEvents, accounts: stats.accounts };
}

async function cmdPush(cfg, storage, cacheDir, opts = {}) {
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const events = readJsonSafe(path.join(cacheDir, 'events.json'), []);
  const pending = readPending(cacheDir);

  let anchorsToPush = anchors;
  let eventsToPush = events;
  if (opts.onlyPending) {
    const aSet = new Set(pending.anchorIds);
    const eSet = new Set(pending.eventIds);
    anchorsToPush = anchors.filter((a) => aSet.has(a.id));
    eventsToPush = events.filter((e) => eSet.has(e.id));
  }

  let via1 = '';
  let via2 = '';
  if (anchorsToPush.length) {
    console.log(`正在推送 L2 锚点 ${anchorsToPush.length} 条到 ${storage.type}...`);
    via1 = (await storage.upsertAnchors(anchorsToPush)).via;
  }
  if (eventsToPush.length) {
    console.log(`正在推送 L0 线索 ${eventsToPush.length} 条到 ${storage.type}...`);
    via2 = (await storage.upsertEvents(eventsToPush)).via;
  }

  const pushedA = new Set(anchorsToPush.map((a) => a.id));
  const pushedE = new Set(eventsToPush.map((e) => e.id));
  writePending(cacheDir, {
    anchorIds: pending.anchorIds.filter((id) => !pushedA.has(id)),
    eventIds: pending.eventIds.filter((id) => !pushedE.has(id)),
  });

  const deviceId = resolveDeviceId(cfg);
  const curAccount = path.basename(os.homedir()) || 'local';
  const accounts = [...new Set([curAccount, ...(cfg.extraAccounts || []).map((x) => x.account).filter(Boolean)])];
  await storage.updateSyncState({
    device_account: `${deviceId}:ALL`,
    last_push_at: new Date().toISOString(),
    event_count: events.length,
    anchor_count: anchors.length,
    meta: { platforms: ['claude', 'antigravity', 'workbuddy', 'dsh'], accounts },
  });

  writeMeta(cacheDir, { lastOnlineSyncAt: new Date().toISOString() });
  console.log(
    `✅ 推送完成 (后端: ${via1 || via2 || storage.type} | 锚点 ${anchorsToPush.length} 条, 线索 ${eventsToPush.length} 条)`
  );
}

async function cmdPull(cfg, storage, cacheDir, opts = {}) {
  const quiet = !!opts.quiet;
  const fullEvents = !!opts.fullEvents;
  if (!quiet) console.log(`正在从 ${storage.type} 拉取最新记忆到 ${cacheDir} ...`);

  const localAnchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const localEvents = readJsonSafe(path.join(cacheDir, 'events.json'), []);
  const pending = readPending(cacheDir);

  const resAnchors = await storage.fetchAllAnchors();
  const mergedAnchors = mergeAnchorsRemoteAuthoritative(localAnchors, resAnchors.rows, pending.anchorIds);
  writeJsonAtomic(path.join(cacheDir, 'anchors.json'), mergedAnchors);

  let remoteEvents = [];
  if (fullEvents || !localEvents.length) {
    const resEvents = await storage.fetchAllEvents();
    remoteEvents = resEvents.rows;
  } else {
    const resEvents = await storage.fetchRecentEvents(200);
    remoteEvents = resEvents.rows;
  }

  const mergedEvents = mergeEvents(localEvents, remoteEvents);
  writeJsonAtomic(path.join(cacheDir, 'events.json'), mergedEvents);
  writeMeta(cacheDir, { lastOnlineSyncAt: new Date().toISOString() });

  if (!quiet) {
    console.log(
      `✅ 拉取完成 (${resAnchors.via}): L2 锚点 ${mergedAnchors.length} 条, L0 线索拉取 ${remoteEvents.length} 条 (本地缓存共 ${mergedEvents.length} 条)`
    );
  }
  return { anchors: mergedAnchors, events: mergedEvents, via: resAnchors.via };
}

async function cmdSync(cfg, storage, cacheDir, isCustomCache) {
  cmdCollect(cfg, cacheDir, false);
  const idx = saveProjectIndex(cacheDir, {
    rootDir: ROOT_DIR,
    indexRoots: cfg.indexRoots || [],
    privacy: cfg.privacy || {},
  });
  console.log(`✅ 已刷新 L1 项目资产索引: ${idx.total} 个模块`);
  await cmdPush(cfg, storage, cacheDir, { onlyPending: true });
  await cmdPull(cfg, storage, cacheDir, { fullEvents: false });
  const refreshed = refreshDshBriefQuiet(cfg, storage, cacheDir, isCustomCache, { offline: false });
  if (refreshed) {
    console.log(`✅ 已同步刷新简报文件: ${resolveDshBriefPath(cfg)}`);
  }
}

async function cmdBrief(cfg, storage, cacheDir, isCustomCache, opts = {}) {
  const platform = opts.platform || process.env.MEM_PLATFORM || 'antigravity';
  const showAll = !!opts.showAll;
  const forceOffline = !!opts.offline;
  const outPath = opts.outPath || '';
  const briefTimeoutMs = Number(process.env.CMEM_BRIEF_TIMEOUT_MS) || 3500;

  let anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  let events = readJsonSafe(path.join(cacheDir, 'events.json'), []);
  let offline = forceOffline;

  if (!forceOffline && storage.isConfigured()) {
    try {
      const pending = readPending(cacheDir);
      const [resAnchors, resEvents] = await Promise.all([
        storage.fetchAllAnchors(briefTimeoutMs),
        storage.fetchRecentEvents(60, briefTimeoutMs),
      ]);
      anchors = mergeAnchorsRemoteAuthoritative(anchors, resAnchors.rows, pending.anchorIds);
      events = mergeEvents(events, resEvents.rows);
      writeJsonAtomic(path.join(cacheDir, 'anchors.json'), anchors);
      writeJsonAtomic(path.join(cacheDir, 'events.json'), events);
      writeMeta(cacheDir, { lastOnlineSyncAt: new Date().toISOString() });
      offline = false;
    } catch (_) {
      offline = true;
    }
  } else if (!storage.isConfigured()) {
    offline = true;
  }

  const text = gov.renderCloudBrief(anchors, events, {
    deviceId: resolveDeviceId(cfg),
    platform,
    showAll,
    offline,
    cacheTimeIso: getCacheTimestampIso(cacheDir),
    runtimeEnv: probeRuntimeEnv(cfg),
    forFile: !!outPath,
    profileName: cfg.profileName,
    timezoneOffsetHours: getTzOffset(cfg),
    storageLabel: storage.label,
    fastPathRoutes: cfg.governance && cfg.governance.fastPathRoutes,
    cmemCmd: path.join(ROOT_DIR, 'cmem.cmd'),
    cmemJs: path.join(ROOT_DIR, 'cmem.js'),
  });

  if (outPath) {
    const abs = path.resolve(outPath);
    const prev = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    if (prev !== `${text}\n`) {
      writeTextAtomic(abs, `${text}\n`);
    }
    console.log(`已生成记忆简报：${abs}（${text.length} 字符${offline ? ' · 离线缓存' : ''}）`);
  } else {
    console.log(text);
  }
}

async function cmdRecall(cfg, storage, cacheDir, keywords, opts = {}) {
  if (!keywords.length) {
    console.error('用法: node cmem.js recall <关键词> [更多关键词...] [--full] [--platform=<p>] [--account=<acc>]');
    process.exit(2);
  }

  let anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  let events = readJsonSafe(path.join(cacheDir, 'events.json'), []);

  if (!anchors.length && !events.length && storage.isConfigured()) {
    try {
      const pulled = await cmdPull(cfg, storage, cacheDir, { quiet: true, fullEvents: true });
      anchors = pulled.anchors;
      events = pulled.events;
    } catch (_) {}
  }

  const showFull = !!opts.full;
  const platFilter = opts.platform ? gov.normPlatform(opts.platform) : '';
  const accFilter = opts.account ? String(opts.account).toLowerCase() : '';
  const tz = getTzOffset(cfg);

  const kwLower = keywords.map((k) => k.toLowerCase());
  const matchAll = (text) => {
    const s = String(text || '').toLowerCase();
    return kwLower.every((k) => s.includes(k));
  };

  const hitAnchors = anchors.filter((a) =>
    matchAll(`${a.id} ${a.title} ${a.triggers || ''} ${a.content} ${a.source_ref || ''}`)
  );
  const hitEvents = sortEventsDesc(events).filter((e) => {
    if (platFilter && gov.normPlatform(e.platform) !== platFilter) return false;
    if (accFilter && String(e.account || '').toLowerCase() !== accFilter) return false;
    return matchAll(
      `${e.title || ''} ${e.summary} ${e.files_touched || ''} ${e.account} ${e.platform} ${e.session_id}`
    );
  });

  const projMap = readJsonSafe(path.join(cacheDir, 'project-map.json'), { items: [] });
  const hitAssets = (projMap.items || []).filter((it) =>
    matchAll(`${it.project} ${it.relPath} ${it.summary}`)
  );

  console.log(`=== 跨Agent统一记忆召回（关键词：${keywords.join(' + ')}）===`);
  console.log('');

  if (hitAssets.length) {
    console.log(`--- [0] L1 本机已落地项目模块（磁盘事实，命中 ${hitAssets.length} 个）---`);
    for (const it of hitAssets.slice(0, showFull ? 20 : 6)) {
      console.log(`· ${it.project}/${it.relPath} (${it.sizeKB}KB): ${cleanClip(it.summary, showFull ? 300 : 140)}`);
    }
    console.log('');
  }

  console.log(`--- [1] L2 现行锚点（最高权威，命中 ${hitAnchors.length} 条）---`);
  if (!hitAnchors.length) {
    console.log('  （无直接命中锚点）');
  } else {
    for (const a of hitAnchors) {
      const deadTag = gov.isAnchorDead(a) ? ' 〔已失效，仅供历史参考〕' : '';
      console.log(`· [${a.id} | ${a.category} | ${a.scope}] ${gov.cleanTitle(a.title)}${deadTag}`);
      const lines = String(a.content || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const shown = showFull ? lines : lines.slice(0, 6);
      for (const l of shown) {
        console.log(`    ${showFull ? l : cleanClip(l, 220)}`);
      }
      if (!showFull && lines.length > shown.length) {
        console.log(`    …（+${lines.length - shown.length} 行，加 --full 看全文）`);
      }
    }
  }

  console.log('');
  const evCap = showFull ? 30 : 8;
  console.log(
    `--- [2] L0 跨Agent会话线索（命中 ${hitEvents.length} 条，展示前 ${Math.min(evCap, hitEvents.length)} 条）---`
  );
  if (!hitEvents.length) {
    console.log('  （无命中会话线索）');
  } else {
    for (const e of hitEvents.slice(0, evCap)) {
      console.log(
        `· [${gov.bjtStamp(e.ts, tz)} | ${e.platform}@${e.account} | ${e.session_id}] ${e.title}`
      );
      console.log(`    ${showFull ? e.summary : cleanClip(e.summary, 240)}`);
      console.log(`    定位: ${e.source_ref}${e.files_touched ? ` | 涉及文件: ${e.files_touched}` : ''}`);
    }
    if (hitEvents.length > evCap) {
      console.log(`  … 另有 ${hitEvents.length - evCap} 条历史线索（加 --full 查看更多）`);
    }
  }
}

async function cmdAdd(cfg, storage, cacheDir, isCustomCache, kind, rawArgs) {
  const validKinds = ['pitfall', 'open', 'decision', 'user', 'env'];
  if (!kind || !validKinds.includes(kind)) {
    console.error('用法：cmem add pitfall|open|decision|user|env title="..." <key=value>...');
    process.exit(2);
  }
  const strict = process.env.MEM_LOOSE !== '1';
  const kv = gov.parseKV(rawArgs);
  const tz = getTzOffset(cfg);
  const dateStr = gov.bjtDate(Date.now(), tz);
  const stampStr = gov.bjtStamp(Date.now(), tz);
  const deviceId = resolveDeviceId(cfg);
  const account = path.basename(os.homedir()) || 'local';
  const nowIso = new Date().toISOString();

  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const titleBase = gov.checkTitle(kv.title || (kind === 'decision' ? kv._ : ''), kind, strict);
  const fullTitle = kind === 'user' || kind === 'env' ? gov.cleanTitle(titleBase) : gov.withDate(titleBase, dateStr);
  const id = gov.makeAnchorId(kind, fullTitle);

  const existing = anchors.find((a) => a.id === id);
  if (existing) {
    if (gov.isAnchorDead(existing)) {
      gov.rejectWrite(`已存在同标题失效条目 [${existing.id}]`, `若需恢复请跑：cmem revive ${existing.id}`);
    }
    gov.rejectWrite(
      `已存在同标题有效条目 [${existing.id}]：${existing.title}`,
      `若需修改请跑：cmem update ${existing.id} ...`
    );
  }

  const contentLines = [];
  let triggers = '';
  const scope = gov.normalizeScopeInput(gov.mayField(kv, 'scope', strict), deviceId);
  let dup = [];
  let lessonLen = 0;

  if (kind === 'pitfall') {
    const trigger = gov.mustField(kv, 'trigger', '这个词出现时该想起这条坑', strict);
    const fact = gov.mustField(kv, 'fact', '当时发生了什么', strict);
    const lesson = gov.mustField(kv, 'lesson', '下次该怎么做（只留能改变行为的那句）', strict);
    const consequence = gov.mayField(kv, 'consequence', strict);
    const owner = gov.mayField(kv, 'owner', strict);
    const nonConflict = gov.mayField(kv, 'non_conflict', strict);

    triggers = trigger;
    lessonLen = lesson.length;
    dup = gov
      .findOverlaps(fullTitle, gov.splitWords(trigger), anchors.filter((a) => a.category === 'pitfall'), 3)
      .filter((c) => c.flagged);

    contentLines.push(`- 触发词：${trigger}`);
    if (scope !== 'global') contentLines.push(`- 适用：${gov.scopeDisplay(scope)}`);
    contentLines.push(`- 事实：${fact}`);
    if (consequence) contentLines.push(`- 后果：${consequence}`);
    contentLines.push(`- 教训：${lesson}`);
    if (owner) contentLines.push(`- 归属：${owner}`);
    if (nonConflict) contentLines.push(`- 已判不冲突：${nonConflict}`);
  } else if (kind === 'open') {
    const next = gov.mustField(kv, 'next', '下一步做什么——没有下一步的「未完成」等于没记', strict);
    const statusText = gov.mayField(kv, 'status', strict) || '进行中';
    const risk = gov.mayField(kv, 'risk', strict) || '无';
    const lastActive = gov.mayField(kv, 'last_active', strict) || stampStr;
    triggers = gov.mayField(kv, 'trigger', strict);

    contentLines.push(`- 状态：${statusText}`);
    contentLines.push(`- 最后活跃：${lastActive}`);
    if (scope !== 'global') contentLines.push(`- 适用：${gov.scopeDisplay(scope)}`);
    contentLines.push(`- 下一步：${next}`);
    contentLines.push(`- 风险：${risk}`);
  } else if (kind === 'decision') {
    const reason = gov.mustField(kv, 'reason', '为什么这么定——理由比结论重要', strict);
    const decision = gov.mayField(kv, 'decision', strict) || titleBase;
    triggers = gov.mayField(kv, 'trigger', strict);
    const nonConflict = gov.mayField(kv, 'non_conflict', strict);

    if (scope !== 'global') contentLines.push(`- 适用：${gov.scopeDisplay(scope)}`);
    contentLines.push(`- 决策：${decision}`);
    contentLines.push(`- 理由：${reason}`);
    if (triggers) contentLines.push(`- 触发词：${triggers}`);
    if (nonConflict) contentLines.push(`- 已判不冲突：${nonConflict}`);
  } else {
    const body = gov.mustField(kv, 'content', '偏好或环境说明正文', strict);
    triggers = gov.mayField(kv, 'trigger', strict);
    contentLines.push(body);
  }

  const anchor = {
    id,
    category: kind,
    title: fullTitle,
    content: redactSecrets(contentLines.join('\n'), cfg.privacy),
    triggers,
    scope,
    status: 'active',
    dead_reason: '',
    source_device: `${deviceId}:${account}`,
    source_ref: `cmem:${dateStr}`,
    version: 1,
    updated_at: nowIso,
  };

  const res = await persistAndPushAnchor(cfg, storage, cacheDir, isCustomCache, anchors, anchor);
  console.log(
    `已写入 [${anchor.id}] (${kind})：${anchor.title}` +
      (res.synced ? ` ✅ 已同步存储源 (${res.via})` : ` ⚠ 离线暂存本地 (${res.syncErr || '未配置后端'})`)
  );

  if (lessonLen > gov.AUDIT_LESSON_CHARS) {
    console.log(`⚠ 教训已 ${lessonLen} 字（阈值 ${gov.AUDIT_LESSON_CHARS}），建议压成一句能改变行为的话`);
  }
  if (dup.length) {
    console.log(`⚠ 疑似与 ${dup.length} 条已有坑重叠（只提示，不拦截）：`);
    dup.forEach((c) => console.log(`  [${c.entry.id}] ${gov.cleanTitle(c.entry.title)}`));
    console.log(`  若互补不冲突：cmem update ${anchor.id} non_conflict="${gov.stripDate(dup[0].entry.title)}"`);
    console.log(`  若旧条已过时：cmem retire ${dup[0].entry.id} reason="…"`);
  }
}

async function cmdUpdate(cfg, storage, cacheDir, isCustomCache, rawArgs) {
  const ref = rawArgs[0];
  const kv = gov.parseKV(rawArgs.slice(1));
  const strict = process.env.MEM_LOOSE !== '1';
  const tz = getTzOffset(cfg);
  const deviceId = resolveDeviceId(cfg);
  const account = path.basename(os.homedir()) || 'local';
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const target = resolveAnchorTarget(anchors, ref);

  const updated = { ...target };
  let content = String(updated.content || '');
  let changed = false;

  if (kv.title) {
    updated.title = gov.withDate(gov.checkTitle(kv.title, updated.category, strict), gov.bjtDate(Date.now(), tz));
    changed = true;
  }
  if (kv.scope !== undefined) {
    updated.scope = gov.normalizeScopeInput(kv.scope, deviceId);
    if (updated.scope === 'global') content = gov.removeContentField(content, '适用');
    else content = gov.upsertContentField(content, '适用', gov.scopeDisplay(updated.scope));
    changed = true;
  }
  if (kv.trigger !== undefined || kv.triggers !== undefined) {
    const tv = gov.mayField(kv, kv.trigger !== undefined ? 'trigger' : 'triggers', strict);
    updated.triggers = tv;
    if (tv) content = gov.upsertContentField(content, '触发词', tv);
    changed = true;
  }

  const fieldMap = [
    ['status', '状态'],
    ['next', '下一步'],
    ['risk', '风险'],
    ['last_active', '最后活跃'],
    ['non_conflict', '已判不冲突'],
    ['fact', '事实'],
    ['consequence', '后果'],
    ['lesson', '教训'],
    ['owner', '归属'],
    ['decision', '决策'],
    ['reason', '理由'],
    ['conclusion', '结论'],
  ];

  for (const [k, label] of fieldMap) {
    if (kv[k] === undefined) continue;
    const val = gov.mayField(kv, k, strict);
    if (!val && k === 'non_conflict') {
      content = gov.removeContentField(content, label);
    } else if (val) {
      content = gov.upsertContentField(content, label, val);
    }
    if (k === 'status') {
      if (/^(已完成|完成|已关闭|已解决|已归档|关闭|done)$/i.test(val)) {
        updated.status = 'done';
      } else if (/^(进行中|未完成|待确认|active)$/i.test(val)) {
        updated.status = 'active';
      }
    }
    changed = true;
  }

  if (kv.content) {
    content = redactSecrets(kv.content, cfg.privacy);
    changed = true;
  }

  if (!changed) {
    gov.rejectWrite(
      '未提供任何要更新的字段',
      '可更新字段：status= next= risk= last_active= non_conflict= scope= trigger= fact= lesson= reason= title= content='
    );
  }

  if (updated.category === 'open' && kv.last_active === undefined) {
    content = gov.upsertContentField(content, '最后活跃', gov.bjtStamp(Date.now(), tz));
  }

  updated.content = redactSecrets(content, cfg.privacy);
  updated.version = Number(updated.version || 1) + 1;
  updated.updated_at = new Date().toISOString();
  updated.source_device = `${deviceId}:${account}`;

  appendAnchorSnapshot(cacheDir, target, 'update');
  const res = await persistAndPushAnchor(cfg, storage, cacheDir, isCustomCache, anchors, updated);
  console.log(
    `已更新 [${updated.id}] (v${updated.version})：${gov.cleanTitle(updated.title)}` +
      (res.synced ? ` ✅ 已同步存储源 (${res.via})` : ` ⚠ 离线暂存 (${res.syncErr || '未配置后端'})`)
  );
}

async function cmdRetire(cfg, storage, cacheDir, isCustomCache, rawArgs) {
  const ref = rawArgs[0];
  const kv = gov.parseKV(rawArgs.slice(1));
  const strict = process.env.MEM_LOOSE !== '1';
  const reason = gov.mustField(kv, 'reason', '为什么失效、被谁取代', strict);
  const tz = getTzOffset(cfg);

  const deviceId = resolveDeviceId(cfg);
  const account = path.basename(os.homedir()) || 'local';
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const target = resolveAnchorTarget(anchors, ref);

  const deadReason = `已失效（${gov.bjtDate(Date.now(), tz)}），${reason}`;
  const updated = {
    ...target,
    status: 'dead',
    dead_reason: deadReason,
    content: gov.upsertContentField(target.content, '失效原因', deadReason),
    version: Number(target.version || 1) + 1,
    updated_at: new Date().toISOString(),
    source_device: `${deviceId}:${account}`,
  };

  appendAnchorSnapshot(cacheDir, target, 'retire');
  const res = await persistAndPushAnchor(cfg, storage, cacheDir, isCustomCache, anchors, updated);
  console.log(
    `已判失效 [${updated.id}]：${gov.cleanTitle(updated.title)}` +
      (res.synced ? ` ✅ 已同步存储源 (${res.via})` : ` ⚠ 离线暂存 (${res.syncErr || '未配置后端'})`)
  );
  console.log(`撤回：cmem revive ${updated.id}`);
}

async function cmdRevive(cfg, storage, cacheDir, isCustomCache, rawArgs) {
  const ref = rawArgs[0];
  const tz = getTzOffset(cfg);
  const deviceId = resolveDeviceId(cfg);
  const account = path.basename(os.homedir()) || 'local';
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const target = resolveAnchorTarget(anchors, ref);

  let content = gov.removeContentField(target.content, '失效原因');
  if (target.category === 'open') {
    content = gov.upsertContentField(content, '状态', '进行中');
    content = gov.upsertContentField(content, '最后活跃', gov.bjtStamp(Date.now(), tz));
  }

  const updated = {
    ...target,
    status: 'active',
    dead_reason: '',
    content,
    version: Number(target.version || 1) + 1,
    updated_at: new Date().toISOString(),
    source_device: `${deviceId}:${account}`,
  };

  appendAnchorSnapshot(cacheDir, target, 'revive');
  const res = await persistAndPushAnchor(cfg, storage, cacheDir, isCustomCache, anchors, updated);
  console.log(
    `已撤回失效 [${updated.id}]：${gov.cleanTitle(updated.title)}` +
      (res.synced ? ` ✅ 已同步存储源 (${res.via})` : ` ⚠ 离线暂存 (${res.syncErr || '未配置后端'})`)
  );
}

async function cmdDeleteAnchor(cfg, storage, cacheDir, isCustomCache, ids) {
  if (!ids.length) {
    console.error('用法：cmem delete-anchor <id1> [id2...]');
    process.exit(2);
  }
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const idSet = new Set(ids);
  for (const a of anchors) {
    if (idSet.has(a.id)) appendAnchorSnapshot(cacheDir, a, 'delete');
  }
  for (const id of ids) {
    if (storage.isConfigured()) {
      await storage.deleteAnchor(id, 10000);
    }
  }
  const remaining = anchors.filter((a) => !idSet.has(a.id));
  writeJsonAtomic(path.join(cacheDir, 'anchors.json'), remaining);
  const pending = readPending(cacheDir);
  pending.anchorIds = pending.anchorIds.filter((id) => !idSet.has(id));
  writePending(cacheDir, pending);
  refreshDshBriefQuiet(cfg, storage, cacheDir, isCustomCache);
  console.log(`已永久删除 ${ids.length} 条锚点（剩余 ${remaining.length} 条）`);
}

function cmdFast(cfg, cacheDir, text, platform) {
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const customRoutes = cfg.governance && cfg.governance.fastPathRoutes;
  console.log(gov.renderFastResult(anchors, text, platform || process.env.MEM_PLATFORM || '', customRoutes));
}

function cmdDup(cacheDir, rawArgs) {
  const kv = gov.parseKV(rawArgs);
  const title = kv.title || kv._ || '';
  const trigger = kv.trigger || '';
  if (!title && !trigger) {
    console.error('用法：cmem dup title="…" [trigger="词1、词2"]');
    process.exit(2);
  }
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []).filter((a) => a.category === 'pitfall');
  const hits = gov.findOverlaps(title, gov.splitWords(trigger || title), anchors, 5);
  if (!hits.length) {
    console.log('未发现明显重叠的已有坑。');
    return;
  }
  console.log(`=== 查重结果（共 ${hits.length} 条相关）===`);
  for (const h of hits) {
    const tag = h.flagged ? '⚠ 疑似重叠' : '· 轻度相关';
    console.log(
      `${tag} [${h.entry.id}] ${gov.cleanTitle(h.entry.title)} (标题=${h.tiScore.toFixed(2)}, 触发=${h.tScore.toFixed(2)})`
    );
  }
}

function cmdAudit(cfg, cacheDir) {
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const { report } = gov.renderAuditReport(anchors, getTzOffset(cfg));
  console.log(report);
}

function cmdLs(cacheDir, category, showAll) {
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const filtered = anchors
    .filter((a) => !category || a.category === category)
    .filter((a) => showAll || !gov.isAnchorDead(a))
    .sort((a, b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
  console.log(`=== 记忆锚点清单（共 ${filtered.length} 条${showAll ? ' · 含失效' : ' · 仅有效'}）===`);
  for (const a of filtered) {
    const sc = gov.scopeDisplay(a.scope);
    console.log(`[${a.id}] (${a.category}/${a.status}${sc ? ` · ${sc}` : ''}) ${gov.cleanTitle(a.title)}`);
  }
}

function cmdHistory(cfg, cacheDir, ref) {
  const histPath = path.join(cacheDir, 'anchor-history.jsonl');
  if (!fs.existsSync(histPath)) {
    console.log('（暂无本地修改历史快照）');
    return;
  }
  const tz = getTzOffset(cfg);
  const needle = String(ref || '').trim().toLowerCase();
  const rows = fs
    .readFileSync(histPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean)
    .filter(
      (r) =>
        !needle ||
        String(r.id || '').toLowerCase().includes(needle) ||
        String(r.title || '').toLowerCase().includes(needle)
    );

  if (!rows.length) {
    console.log(needle ? `（未找到与「${ref}」相关的历史快照）` : '（暂无历史快照）');
    return;
  }
  const shown = rows.slice(-10).reverse();
  console.log(`=== 锚点修改前快照（共命中 ${rows.length} 条，展示最近 ${shown.length} 条）===`);
  for (const r of shown) {
    console.log(
      `· [${gov.bjtStamp(r.saved_at, tz)} | ${r.action} 前 | ${r.id} v${r.version} (${r.status})] ${gov.cleanTitle(r.title)}`
    );
    const lines = String(r.content || '')
      .split(/\r?\n/)
      .filter((x) => x.trim());
    for (const l of lines.slice(0, 6)) console.log(`    ${l}`);
    if (lines.length > 6) console.log(`    …（+${lines.length - 6} 行）`);
  }
}

function printUsage() {
  console.log('跨Agent云端记忆系统 (Cross-Agent Cloud Memory) · cmem');
  console.log('用法: node cmem.js <命令> [参数]');
  console.log('');
  console.log('初始化与状态:');
  console.log('  init                                    初始化 config.local.json（默认 local 零配置模式）');
  console.log('  status                                  检查存储后端、代理探测与本地缓存状态');
  console.log('');
  console.log('查询与简报:');
  console.log('  brief [--platform=<p>] [--all] [--offline] [--out=<path>]');
  console.log('  fast ["<任务>"] [--platform=<p>]        触发词查坑 / 规则路由');
  console.log('  recall <关键词...> [--full] [--platform=<p>] [--account=<acc>]');
  console.log('  ls [pitfall|open|decision|user|env] [--all]');
  console.log('');
  console.log('写入与治理（严格门禁，自动同步唯一事实源）:');
  console.log('  add pitfall title="…" trigger="…" fact="…" lesson="…" [scope=…]');
  console.log('  add open title="…" next="…" [risk=…] [status=…] [scope=…]');
  console.log('  add decision title="…" reason="…" [decision=…] [trigger=…] [scope=…]');
  console.log('  add user|env title="…" content="…" [scope=…]');
  console.log('  update <id|标题片段> [status=…] [next=…] [risk=…] [non_conflict=…] [scope=…]');
  console.log('  retire <id|标题片段> reason="…"');
  console.log('  revive <id|标题片段>');
  console.log('  dup title="…" [trigger="…"]');
  console.log('  audit                                   冲突 / 失效 / 超期体检');
  console.log('  history [id|标题片段]                    查看修改前本地快照');
  console.log('');
  console.log('跨Agent采集与同步:');
  console.log('  collect [--all] | index | push | pull [--full] | sync');
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = (args[0] || 'status').toLowerCase();

  if (cmd === 'init') {
    cmdInit();
    return;
  }

  const cfg = loadConfig();
  const storage = createStorageAdapter(cfg, ROOT_DIR);
  const { dir: cacheDir, isCustom: isCustomCache } = getCacheDir(args);

  const getFlag = (prefix) => {
    const hit = args.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : '';
  };
  const restArgs = args.slice(1).filter((a) => !a.startsWith('--'));

  try {
    if (cmd === 'status') {
      await cmdStatus(cfg, storage, cacheDir);
    } else if (cmd === 'collect') {
      cmdCollect(cfg, cacheDir, args.includes('--all'));
    } else if (cmd === 'index') {
      const idx = saveProjectIndex(cacheDir, {
        rootDir: ROOT_DIR,
        indexRoots: cfg.indexRoots || [],
        privacy: cfg.privacy || {},
      });
      console.log(`✅ L1 项目资产索引已刷新：共 ${idx.total} 个模块 (${path.join(cacheDir, 'project-map.json')})`);
    } else if (cmd === 'push') {
      await cmdPush(cfg, storage, cacheDir, { onlyPending: args.includes('--pending') });
    } else if (cmd === 'pull') {
      await cmdPull(cfg, storage, cacheDir, { fullEvents: args.includes('--full') });
    } else if (cmd === 'sync') {
      await cmdSync(cfg, storage, cacheDir, isCustomCache);
    } else if (cmd === 'brief') {
      await cmdBrief(cfg, storage, cacheDir, isCustomCache, {
        platform: getFlag('--platform='),
        showAll: args.includes('--all'),
        offline: args.includes('--offline'),
        outPath: getFlag('--out='),
      });
    } else if (cmd === 'recall') {
      await cmdRecall(cfg, storage, cacheDir, restArgs, {
        full: args.includes('--full'),
        platform: getFlag('--platform='),
        account: getFlag('--account='),
      });
    } else if (cmd === 'fast') {
      cmdFast(cfg, cacheDir, restArgs.join(' '), getFlag('--platform='));
    } else if (cmd === 'add') {
      await cmdAdd(cfg, storage, cacheDir, isCustomCache, restArgs[0], restArgs.slice(1));
    } else if (cmd === 'update') {
      await cmdUpdate(cfg, storage, cacheDir, isCustomCache, restArgs);
    } else if (cmd === 'retire') {
      await cmdRetire(cfg, storage, cacheDir, isCustomCache, restArgs);
    } else if (cmd === 'revive') {
      await cmdRevive(cfg, storage, cacheDir, isCustomCache, restArgs);
    } else if (cmd === 'delete-anchor') {
      await cmdDeleteAnchor(cfg, storage, cacheDir, isCustomCache, restArgs);
    } else if (cmd === 'dup') {
      cmdDup(cacheDir, restArgs);
    } else if (cmd === 'audit') {
      cmdAudit(cfg, cacheDir);
    } else if (cmd === 'ls') {
      cmdLs(cacheDir, restArgs[0] || '', args.includes('--all'));
    } else if (cmd === 'history') {
      cmdHistory(cfg, cacheDir, restArgs.join(' '));
    } else {
      printUsage();
    }
  } catch (err) {
    console.error(err.exitCode === 2 ? err.message : `[cmem 错误] ${err.message}`);
    process.exit(err.exitCode || 1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { loadConfig };
