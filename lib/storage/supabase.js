'use strict';

/**
 * Supabase PostgREST 云端存储适配器 (lib/storage/supabase.js)
 * 特点：零依赖纯原生 HTTPS + 自动探测系统代理 + RLS 行级安全锁
 */

const { httpRequest } = require('../net');

function createSupabaseAdapter(sc, { normalizeRow }) {
  const baseUrl = String(sc.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(sc.supabaseServiceKey || '').trim();

  function isConfigured() {
    return !!(
      baseUrl &&
      baseUrl.startsWith('http') &&
      !baseUrl.includes('your-project-id') &&
      !baseUrl.includes('你的项目ID') &&
      key &&
      !key.includes('paste-your') &&
      !key.includes('在这里粘贴')
    );
  }

  async function request(tableOrPath, options = {}) {
    if (!isConfigured()) {
      throw new Error('未配置有效的 Supabase URL 或 Service Role Key，请先在 config.local.json 或控制台填写');
    }
    const query = options.query ? `?${options.query}` : '';
    const url = `${baseUrl}/rest/v1/${tableOrPath}${query}`;
    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(options.prefer ? { Prefer: options.prefer } : {}),
      ...(options.headers || {}),
    };

    const res = await httpRequest(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
      proxy: sc.proxy,
      timeoutMs: options.timeoutMs || 20000,
    });

    let data = null;
    if (res.text) {
      try {
        data = JSON.parse(res.text);
      } catch (_) {
        data = res.text;
      }
    }

    if (res.status < 200 || res.status >= 300) {
      const detail =
        typeof data === 'object' && data !== null ? JSON.stringify(data) : String(res.text || '');
      throw new Error(`Supabase HTTP ${res.status} (${res.via}): ${detail.slice(0, 300)}`);
    }

    return { status: res.status, data, via: res.via };
  }

  async function fetchAll(table, orderCol, timeoutMs = 20000) {
    const pageSize = 1000;
    let offset = 0;
    const all = [];
    let via = '';
    while (true) {
      const q = `select=*&order=${orderCol}.desc&limit=${pageSize}&offset=${offset}`;
      const res = await request(table, { method: 'GET', query: q, timeoutMs });
      via = res.via;
      const rows = Array.isArray(res.data) ? res.data : [];
      all.push(...rows);
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    return { rows: all, via };
  }

  async function upsertBatch(table, rows, batchSize = 100, timeoutMs = 20000) {
    if (!rows.length) return { via: '' };
    const normalized = rows.map((r) => normalizeRow(table, r));
    let via = '';
    for (let i = 0; i < normalized.length; i += batchSize) {
      const chunk = normalized.slice(i, i + batchSize);
      const res = await request(table, {
        method: 'POST',
        query: 'on_conflict=id',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: chunk,
        timeoutMs,
      });
      via = res.via;
    }
    return { via };
  }

  return {
    type: 'supabase',
    label: 'Supabase 云端 (Postgres + RLS)',
    isRemote: true,

    isConfigured,

    async ping(timeoutMs = 8000) {
      const res = await request('anchors', {
        method: 'GET',
        query: 'select=id&limit=1',
        timeoutMs,
      });
      return { ok: true, via: res.via, detail: `HTTP ${res.status}` };
    },

    async fetchAllAnchors(timeoutMs = 20000) {
      return fetchAll('anchors', 'updated_at', timeoutMs);
    },

    async fetchRecentEvents(limit = 60, timeoutMs = 15000) {
      const res = await request('events', {
        method: 'GET',
        query: `select=*&order=ts.desc&limit=${limit}`,
        timeoutMs,
      });
      return { rows: Array.isArray(res.data) ? res.data : [], via: res.via };
    },

    async fetchAllEvents(timeoutMs = 20000) {
      return fetchAll('events', 'ts', timeoutMs);
    },

    async upsertAnchors(rows, timeoutMs = 15000) {
      return upsertBatch('anchors', rows, 100, timeoutMs);
    },

    async upsertEvents(rows, timeoutMs = 20000) {
      return upsertBatch('events', rows, 100, timeoutMs);
    },

    async deleteAnchor(id, timeoutMs = 10000) {
      const res = await request('anchors', {
        method: 'DELETE',
        query: `id=eq.${encodeURIComponent(id)}`,
        prefer: 'return=minimal',
        timeoutMs,
      });
      return { via: res.via };
    },

    async updateSyncState(stateRow, timeoutMs = 10000) {
      const res = await request('sync_state', {
        method: 'POST',
        query: 'on_conflict=device_account',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: [stateRow],
        timeoutMs,
      });
      return { via: res.via };
    },
  };
}

module.exports = { createSupabaseAdapter };
