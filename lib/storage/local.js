'use strict';

/**
 * 本地文件存储适配器 (lib/storage/local.js)
 * 特点：零网络依赖、零账号注册、开箱即用；
 * 若将 storage.localDir 指向 OneDrive / iCloud / Dropbox / Syncthing 目录，
 * 即可零成本实现多设备自动同步。
 */

const fs = require('fs');
const path = require('path');

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const uniq = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const tmp = `${filePath}.tmp-${uniq}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (_) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch (__) {
      /* ignore */
    }
  }
}

function createLocalAdapter(sc, { normalizeRow }) {
  const dataDir = sc.localDir;
  const anchorsPath = path.join(dataDir, 'anchors.json');
  const eventsPath = path.join(dataDir, 'events.json');
  const syncStatePath = path.join(dataDir, 'sync_state.json');

  function ensureDir() {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  return {
    type: 'local',
    label: `本地目录 (${dataDir})`,
    isRemote: false,

    isConfigured() {
      return true;
    },

    async ping() {
      ensureDir();
      return {
        ok: true,
        via: `local(${dataDir})`,
        detail: '本地文件存储已就绪（零云端依赖）',
      };
    },

    async fetchAllAnchors() {
      const rows = readJsonSafe(anchorsPath, []);
      return { rows: Array.isArray(rows) ? rows : [], via: 'local-fs' };
    },

    async fetchRecentEvents(limit = 60) {
      const rows = readJsonSafe(eventsPath, []);
      const sorted = [...(Array.isArray(rows) ? rows : [])].sort(
        (a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0)
      );
      return { rows: sorted.slice(0, limit), via: 'local-fs' };
    },

    async fetchAllEvents() {
      const rows = readJsonSafe(eventsPath, []);
      const sorted = [...(Array.isArray(rows) ? rows : [])].sort(
        (a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0)
      );
      return { rows: sorted, via: 'local-fs' };
    },

    async upsertAnchors(rows) {
      if (!rows.length) return { via: 'local-fs' };
      ensureDir();
      const cur = readJsonSafe(anchorsPath, []);
      const map = new Map();
      for (const item of Array.isArray(cur) ? cur : []) map.set(item.id, item);
      for (const r of rows) {
        const norm = normalizeRow('anchors', r);
        map.set(norm.id, norm);
      }
      writeJsonAtomic(anchorsPath, [...map.values()]);
      return { via: 'local-fs' };
    },

    async upsertEvents(rows) {
      if (!rows.length) return { via: 'local-fs' };
      ensureDir();
      const cur = readJsonSafe(eventsPath, []);
      const map = new Map();
      for (const item of Array.isArray(cur) ? cur : []) map.set(item.id, item);
      for (const r of rows) {
        const norm = normalizeRow('events', r);
        map.set(norm.id, norm);
      }
      const sorted = [...map.values()].sort(
        (a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0)
      );
      writeJsonAtomic(eventsPath, sorted);
      return { via: 'local-fs' };
    },

    async deleteAnchor(id) {
      ensureDir();
      const cur = readJsonSafe(anchorsPath, []);
      const next = (Array.isArray(cur) ? cur : []).filter((a) => a.id !== id);
      writeJsonAtomic(anchorsPath, next);
      return { via: 'local-fs' };
    },

    async updateSyncState(stateRow) {
      ensureDir();
      const cur = readJsonSafe(syncStatePath, {});
      cur[stateRow.device_account] = stateRow;
      writeJsonAtomic(syncStatePath, cur);
      return { via: 'local-fs' };
    },
  };
}

module.exports = { createLocalAdapter };
