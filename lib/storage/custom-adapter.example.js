'use strict';

/**
 * 自定义存储适配器模板 (lib/storage/custom-adapter.example.js)
 *
 * 如果你不想用 Supabase，而是想对接：
 *   - 自建 PostgreSQL / MySQL / SQLite / Turso
 *   - Cloudflare Workers + D1
 *   - 阿里云 / 腾讯云轻量服务器自建 REST API
 *   - 飞书多维表格 / Notion Database / Git 仓库
 *
 * 使用步骤：
 *   1. 复制本文件为 my-adapter.js，实现下方 8 个方法
 *   2. 在 config.local.json 中配置：
 *      "storage": {
 *        "type": "custom",
 *        "adapterPath": "./my-adapter.js",
 *        "options": {
 *          "endpoint": "https://memory.example.com/api",
 *          "token": "your-bearer-token"
 *        }
 *      }
 */

const { httpRequest } = require('../net');

function createAdapter(sc, { normalizeRow }) {
  const endpoint = String((sc.options && sc.options.endpoint) || '').replace(/\/+$/, '');
  const token = String((sc.options && sc.options.token) || '');

  async function callApi(method, subPath, body, timeoutMs = 15000) {
    const res = await httpRequest(`${endpoint}${subPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
      proxy: sc.proxy,
      timeoutMs,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Custom Storage HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    }
    return { data: res.text ? JSON.parse(res.text) : null, via: res.via };
  }

  return {
    type: 'custom',
    label: `自定义后端 (${endpoint || '未配置'})`,
    isRemote: true,

    isConfigured() {
      return Boolean(endpoint && token);
    },

    async ping(timeoutMs = 8000) {
      const r = await callApi('GET', '/health', null, timeoutMs);
      return { ok: true, via: r.via, detail: 'custom backend ok' };
    },

    async fetchAllAnchors(timeoutMs) {
      const r = await callApi('GET', '/anchors', null, timeoutMs);
      return { rows: Array.isArray(r.data) ? r.data : [], via: r.via };
    },

    async fetchRecentEvents(limit = 60, timeoutMs) {
      const r = await callApi('GET', `/events?limit=${limit}`, null, timeoutMs);
      return { rows: Array.isArray(r.data) ? r.data : [], via: r.via };
    },

    async fetchAllEvents(timeoutMs) {
      const r = await callApi('GET', '/events?all=1', null, timeoutMs);
      return { rows: Array.isArray(r.data) ? r.data : [], via: r.via };
    },

    async upsertAnchors(rows, timeoutMs) {
      const payload = rows.map((r) => normalizeRow('anchors', r));
      const r = await callApi('POST', '/anchors/upsert', payload, timeoutMs);
      return { via: r.via };
    },

    async upsertEvents(rows, timeoutMs) {
      const payload = rows.map((r) => normalizeRow('events', r));
      const r = await callApi('POST', '/events/upsert', payload, timeoutMs);
      return { via: r.via };
    },

    async deleteAnchor(id, timeoutMs) {
      const r = await callApi('DELETE', `/anchors/${encodeURIComponent(id)}`, null, timeoutMs);
      return { via: r.via };
    },

    async updateSyncState(stateRow, timeoutMs) {
      const r = await callApi('POST', '/sync-state', stateRow, timeoutMs);
      return { via: r.via };
    },
  };
}

module.exports = { createAdapter };
