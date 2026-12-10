'use strict';

/**
 * 可插拔存储适配层入口 (lib/storage/index.js)
 *
 * 设计理念：核心是「记忆治理协议 + L0/L1/L2 分层 + 宿主 Hook 自动注入」，
 * 数据库只是可替换的后端实现。
 *
 * 内置适配器：
 *   - local    : 零配置本地 JSON 文件（解压即用；指向 OneDrive/iCloud/Syncthing 即可免费跨机同步）
 *   - supabase : 默认云端方案（Supabase Postgres + PostgREST + RLS 行级安全）
 *   - custom   : 用户自定义适配器（配置 storage.adapterPath 指向自定义 .js，对接 MySQL/SQLite/D1/自建 API）
 */

const path = require('path');
const { createLocalAdapter } = require('./local');
const { createSupabaseAdapter } = require('./supabase');

const TABLE_COLS = {
  anchors: [
    'id',
    'category',
    'title',
    'content',
    'triggers',
    'scope',
    'status',
    'dead_reason',
    'source_device',
    'source_ref',
    'version',
    'updated_at',
  ],
  events: [
    'id',
    'device_id',
    'account',
    'platform',
    'session_id',
    'title',
    'ts',
    'role',
    'summary',
    'files_touched',
    'source_ref',
  ],
};

function normalizeRow(table, row) {
  const cols = TABLE_COLS[table];
  if (!cols) return row;
  const obj = {};
  for (const c of cols) obj[c] = row[c] !== undefined ? row[c] : null;
  return obj;
}

function normalizeStorageConfig(cfg, rootDir) {
  const raw = (cfg && cfg.storage) || {};
  // 向后兼容直接在顶层写 supabaseUrl / supabaseServiceKey 的配置
  const supabaseUrl = raw.supabaseUrl || (cfg && cfg.supabaseUrl) || '';
  const supabaseServiceKey = raw.supabaseServiceKey || (cfg && cfg.supabaseServiceKey) || '';

  let type = String(raw.type || '').trim().toLowerCase();
  if (!type) {
    const looksLikeSupabase =
      supabaseUrl &&
      !supabaseUrl.includes('your-project-id') &&
      supabaseServiceKey &&
      !supabaseServiceKey.includes('paste-your');
    type = looksLikeSupabase ? 'supabase' : 'local';
  }

  return {
    type,
    localDir: raw.localDir ? path.resolve(rootDir, raw.localDir) : path.join(rootDir, 'data'),
    supabaseUrl,
    supabaseServiceKey,
    adapterPath: raw.adapterPath ? path.resolve(rootDir, raw.adapterPath) : '',
    options: raw.options || {},
    proxy: cfg && cfg.proxy,
  };
}

function createStorageAdapter(cfg, rootDir) {
  const sc = normalizeStorageConfig(cfg, rootDir);

  if (sc.type === 'supabase') {
    return createSupabaseAdapter(sc, { normalizeRow });
  }

  if (sc.type === 'custom') {
    if (!sc.adapterPath) {
      throw new Error('storage.type 为 custom 时必须配置 storage.adapterPath');
    }
    const mod = require(sc.adapterPath);
    const factory = typeof mod === 'function' ? mod : mod.createAdapter;
    if (typeof factory !== 'function') {
      throw new Error(`自定义存储适配器 ${sc.adapterPath} 必须导出工厂函数或 createAdapter(config, helpers)`);
    }
    return factory(sc, { normalizeRow });
  }

  return createLocalAdapter(sc, { normalizeRow });
}

module.exports = {
  TABLE_COLS,
  normalizeRow,
  normalizeStorageConfig,
  createStorageAdapter,
};
