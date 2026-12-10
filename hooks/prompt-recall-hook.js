#!/usr/bin/env node
'use strict';

/**
 * 每轮提问毫秒级自动召回 Hook (hooks/prompt-recall-hook.js)
 * 职责：
 *   - 监听 Antigravity (PreInvocation) / Claude Code & WorkBuddy (UserPromptSubmit)
 *   - 纯读本地 cache/ (project-map.json + anchors.json + events.json)，零网络请求、毫秒级返回
 *   - 零依赖中英文切词 + 平滑 IDF 加权打分，防止泛词霸屏
 *   - 护栏：跳过短闲聊/确认词、同轮去重、同会话已注入条目去重、严格字数上限、异常静默放行
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gov = require('../lib/governance');
const { cleanClip } = require('../lib/sanitize');

const ROOT_DIR = path.join(__dirname, '..');
const STATE_PATH = path.join(os.tmpdir(), 'cmem-oss-prompt-recall-state.json');

const TRIVIAL_RE =
  /^(好|好的|可以|行|干|继续|嗯|哦|收到|谢谢|感谢|明白|知道了|懂了|没事|不用|算了|停|停止|暂停|取消|重试|再试|开始|开始吧|改吧|修吧|做吧|跑吧|查吧|看吧|哈哈+|呵呵+|ok|yes|no|y|n|a|b|c|d|1|2|3|continue|go|done|thanks|thx)[!！。.,，?？\s]*$/i;

const CN_STOP = new Set([
  '现在', '这个', '那个', '这些', '那些', '怎么', '什么', '为什么', '有没有', '是不是',
  '如果', '需要', '可以', '一下', '一个', '有点', '之前', '以后', '然后', '还是', '就是',
  '其实', '到底', '应该', '已经', '感觉', '自己', '但是', '不过', '所以', '因为', '而且',
  '比如', '或者', '没有', '不是', '还有', '这么', '那么', '这里', '那里', '这样', '那样',
  '我们', '你们', '他们', '咱们', '时候', '问题', '事情', '东西', '地方', '方式', '办法',
  '真的', '居然', '刚才', '今天', '昨天', '明天', '上次', '下次', '每次', '一直', '直接',
  '可能', '大概', '估计', '看看', '帮我', '帮忙', '请问', '觉得', '记得', '忘了', '知道',
  '明白', '意思', '一些', '一点',
]);

const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'are', 'was',
  'you', 'your', 'can', 'will', 'just', 'how', 'why', 'what', 'when', 'where', 'true',
  'false', 'null', 'json', 'file', 'path', 'http', 'https', 'com', 'org', 'www',
]);

const DEFAULT_CONCEPT_BRIDGES = [
  {
    re: /(记忆系统|云端记忆|跨agent|简报|锚点|召回|同步)/i,
    extra: ['cmem', 'anchors', 'events', 'session-start', 'storage'],
  },
  {
    re: /(数据库|存储后端|后端切换|持久化)/i,
    extra: ['storage', 'supabase', 'postgres', 'sqlite', 'adapter', 'local'],
  },
  {
    re: /(代理|翻墙|网络超时|外网|proxy)/i,
    extra: ['proxy', 'https_proxy', 'connect', 'net.js'],
  },
  {
    re: /(部署|挂载|回滚|定时同步|计划任务)/i,
    extra: ['deployer', 'hooks.json', 'settings.json', 'rollback'],
  },
];

function getCacheDir() {
  return process.env.CMEM_CACHE_DIR ? path.resolve(process.env.CMEM_CACHE_DIR) : path.join(ROOT_DIR, 'cache');
}

function loadCustomBridges() {
  const cfgPath = process.env.CMEM_CONFIG || path.join(ROOT_DIR, 'config.local.json');
  const cfg = readJsonSafe(cfgPath, null);
  const rawList = cfg && cfg.governance && Array.isArray(cfg.governance.conceptBridges)
    ? cfg.governance.conceptBridges
    : [];
  const out = [];
  for (const b of rawList) {
    if (!b || !b.pattern || !Array.isArray(b.extra)) continue;
    try {
      out.push({ re: new RegExp(b.pattern, 'i'), extra: b.extra });
    } catch (_) {}
  }
  return [...DEFAULT_CONCEPT_BRIDGES, ...out];
}

function readStdinSafe() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (_) {
    return '';
  }
}

function readJsonSafe(p, fallback) {
  try {
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonSafe(p, data) {
  try {
    const tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    try {
      fs.renameSync(tmp, p);
    } catch (_) {
      fs.writeFileSync(p, JSON.stringify(data), 'utf8');
      try {
        fs.unlinkSync(tmp);
      } catch (__) {}
    }
  } catch (_) {}
}

function appendLog(logFile, line) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch (_) {}
}

function extractQueryTerms(prompt, bridges) {
  const raw = String(prompt || '').trim();
  const terms = new Map();

  const addTerm = (t, w) => {
    const k = String(t || '').trim().toLowerCase();
    if (!k || k.length < 2) return;
    if (CN_STOP.has(k) || EN_STOP.has(k)) return;
    const prev = terms.get(k) || 0;
    if (w > prev) terms.set(k, w);
  };

  // 1. 英文 / 数字 / 文件名 / 路径词
  const enMatches = raw.match(/[a-zA-Z0-9][a-zA-Z0-9_.\-]{1,36}/g) || [];
  for (const m of enMatches) {
    addTerm(m, m.includes('.') || m.includes('-') ? 4.0 : 3.0);
  }

  // 2. 中文切段 + 实词 + 2-gram / 3-gram
  const cnChunks =
    raw
      .replace(/[的地得了呢吧吗啊哦呀么和与及在把被给向从对让跟按用去到来都就也要会能想说看问做改写读跑找买装连下传放拿]/g, ' ')
      .match(/[\u4e00-\u9fff]{2,}/g) || [];

  for (const chunk of cnChunks) {
    if (chunk.length <= 4) {
      addTerm(chunk, chunk.length >= 3 ? 3.2 : 2.2);
    }
    if (chunk.length >= 3) {
      for (let i = 0; i <= chunk.length - 2; i++) {
        addTerm(chunk.slice(i, i + 2), 1.6);
      }
    }
    if (chunk.length >= 4) {
      for (let i = 0; i <= chunk.length - 3; i++) {
        addTerm(chunk.slice(i, i + 3), 2.5);
      }
    }
  }

  // 3. 高频概念桥接
  for (const b of bridges || DEFAULT_CONCEPT_BRIDGES) {
    if (b.re.test(raw)) {
      for (const ex of b.extra) addTerm(ex, 2.0);
    }
  }

  return [...terms.entries()].map(([term, weight]) => ({ term, weight }));
}

function computeIdfWeights(docsLower, terms) {
  const N = Math.max(1, docsLower.length);
  return terms.map(({ term, weight }) => {
    let df = 0;
    for (const d of docsLower) {
      if (d.includes(term)) df += 1;
    }
    const idf = Math.log((N + 1) / (df + 1)) + 0.5;
    return { term, weight: weight * idf };
  });
}

function scoreText(textLower, terms) {
  let score = 0;
  let hits = 0;
  for (const { term, weight } of terms) {
    if (textLower.includes(term)) {
      score += weight;
      hits += 1;
    }
  }
  return { score, hits };
}

function loadState() {
  const st = readJsonSafe(STATE_PATH, { sessions: {} });
  if (!st || typeof st !== 'object' || typeof st.sessions !== 'object') {
    return { sessions: {} };
  }
  const now = Date.now();
  for (const [k, v] of Object.entries(st.sessions)) {
    if (!v || now - Number(v.updatedAt || 0) > 24 * 3600 * 1000) {
      delete st.sessions[k];
    }
  }
  return st;
}

function buildRecallContext(prompt, convId, opts = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt || cleanPrompt.length < 4 || TRIVIAL_RE.test(cleanPrompt)) {
    return { text: '', reason: 'trivial' };
  }

  const cacheDir = opts.cacheDir || getCacheDir();
  const state = loadState();
  const sessKey = String(convId || 'default');
  const sess = state.sessions[sessKey] || { lastInputHash: '', injectedIds: [], updatedAt: 0 };
  const inputHash = crypto.createHash('sha1').update(cleanPrompt).digest('hex').slice(0, 16);

  if (!opts.ignoreDedup && sess.lastInputHash === inputHash) {
    return { text: '', reason: 'same-turn' };
  }

  const terms = extractQueryTerms(cleanPrompt, loadCustomBridges());
  if (!terms.length) {
    sess.lastInputHash = inputHash;
    sess.updatedAt = Date.now();
    state.sessions[sessKey] = sess;
    writeJsonSafe(STATE_PATH, state);
    return { text: '', reason: 'no-terms' };
  }

  const injectedSet = new Set(opts.ignoreDedup ? [] : sess.injectedIds || []);
  const curSessPrefix = String(convId || '').slice(0, 8).toLowerCase();

  // 1. L1 项目资产索引
  const projMap = readJsonSafe(path.join(cacheDir, 'project-map.json'), { items: [] });
  const assetPool = (projMap.items || []).filter((it) => it && !injectedSet.has(it.id));
  const assetDocs = assetPool.map((it) => `${it.project} ${it.relPath} ${it.summary}`.toLowerCase());
  const assetTerms = computeIdfWeights(assetDocs, terms);
  const assetHits = [];
  for (let i = 0; i < assetPool.length; i++) {
    const { score, hits } = scoreText(assetDocs[i], assetTerms);
    if (hits >= 2 && score >= 6.0) {
      assetHits.push({ item: assetPool[i], score, hits });
    }
  }
  assetHits.sort((a, b) => b.score - a.score);
  const topAssets = assetHits.slice(0, 3);

  // 2. L2 锚点
  const anchors = readJsonSafe(path.join(cacheDir, 'anchors.json'), []);
  const anchorPool = anchors.filter(
    (a) => a && !gov.isAnchorDead(a) && !injectedSet.has(a.id) && a.category !== 'user'
  );
  const anchorDocs = anchorPool.map((a) => `${a.title} ${a.triggers || ''} ${a.content}`.toLowerCase());
  const anchorTerms = computeIdfWeights(anchorDocs, terms);
  const anchorHits = [];
  for (let i = 0; i < anchorPool.length; i++) {
    const { score, hits } = scoreText(anchorDocs[i], anchorTerms);
    if (hits >= 2 && score >= 6.5) {
      anchorHits.push({ item: anchorPool[i], score, hits });
    }
  }
  anchorHits.sort((a, b) => b.score - a.score);
  const topAnchors = anchorHits.slice(0, 2);

  // 3. L0 跨端历史流水
  const events = readJsonSafe(path.join(cacheDir, 'events.json'), []);
  const eventPool = events.filter(
    (e) =>
      e &&
      !gov.isPendingEvent(e) &&
      !injectedSet.has(e.id) &&
      (!curSessPrefix || String(e.session_id || '').toLowerCase() !== curSessPrefix)
  );
  const eventDocs = eventPool.map((e) => `${e.title || ''} ${e.summary || ''} ${e.files_touched || ''}`.toLowerCase());
  const eventTerms = computeIdfWeights(eventDocs, terms);
  const eventHits = [];
  for (let i = 0; i < eventPool.length; i++) {
    const { score, hits } = scoreText(eventDocs[i], eventTerms);
    if (hits >= 2 && score >= 8.0) {
      const ageDays = (Date.now() - gov.tsMs(eventPool[i].ts)) / 86400000;
      const recencyBoost = ageDays <= 7 ? 0.5 : ageDays <= 30 ? 0.2 : 0;
      eventHits.push({ item: eventPool[i], score: score + recencyBoost, hits });
    }
  }
  eventHits.sort((a, b) => b.score - a.score);

  const topEvents = [];
  const sessCounter = {};
  for (const eh of eventHits) {
    const sid = eh.item.session_id || 'x';
    if ((sessCounter[sid] || 0) >= 2) continue;
    sessCounter[sid] = (sessCounter[sid] || 0) + 1;
    topEvents.push(eh);
    if (topEvents.length >= 3) break;
  }

  sess.lastInputHash = inputHash;
  sess.updatedAt = Date.now();

  if (!topAssets.length && !topAnchors.length && !topEvents.length) {
    state.sessions[sessKey] = sess;
    writeJsonSafe(STATE_PATH, state);
    return { text: '', reason: 'no-hit' };
  }

  const lines = ['=== 本轮自动记忆召回（按当前提问自动命中，防漏查/防重造轮子）==='];
  const newIds = [];

  if (topAssets.length) {
    lines.push('· [本机已落地模块]');
    for (const { item } of topAssets) {
      newIds.push(item.id);
      lines.push(`  - ${item.project}/${item.relPath}: ${cleanClip(item.summary, 110)}`);
    }
  }

  if (topAnchors.length) {
    lines.push('· [相关权威锚点]');
    for (const { item } of topAnchors) {
      newIds.push(item.id);
      const firstLine = String(item.content || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 2)
        .join('；');
      lines.push(`  - [${item.id}] ${gov.cleanTitle(item.title)} → ${cleanClip(firstLine, 120)}`);
    }
  }

  if (topEvents.length) {
    lines.push('· [跨Agent历史对话线索]');
    for (const { item } of topEvents) {
      newIds.push(item.id);
      lines.push(
        `  - [${gov.bjtStamp(item.ts)} · ${item.platform}@${item.account} · ${item.session_id}] ${cleanClip(item.summary, 140)}`
      );
    }
  }

  let block = lines.join('\n');
  if (block.length > 1050) {
    block = `${block.slice(0, 1049)}…`;
  }

  if (!opts.ignoreDedup) {
    sess.injectedIds = [...new Set([...(sess.injectedIds || []), ...newIds])].slice(-80);
    state.sessions[sessKey] = sess;
    writeJsonSafe(STATE_PATH, state);
  }

  return {
    text: block,
    reason: 'hit',
    counts: { assets: topAssets.length, anchors: topAnchors.length, events: topEvents.length },
  };
}

function runPromptRecallHook(opts = {}) {
  const t0 = Date.now();
  const platform = opts.platform || 'antigravity';
  const isAgy = platform === 'antigravity';
  const logFile =
    process.env.MEM_RECALL_LOG ||
    opts.logFile ||
    (platform === 'antigravity'
      ? path.join(os.homedir(), '.gemini', 'logs', 'prompt-recall.log')
      : platform === 'claude'
        ? path.join(os.homedir(), '.claude', 'logs', 'prompt-recall.log')
        : path.join(os.homedir(), '.codebuddy', 'logs', 'prompt-recall.log'));

  const emitEmpty = () => {
    process.stdout.write(JSON.stringify(isAgy ? { injectSteps: [] } : { continue: true }));
  };

  try {
    const rawIn = readStdinSafe().trim();
    let payload = {};
    if (rawIn) {
      try {
        payload = JSON.parse(rawIn);
      } catch (_) {}
    }

    const prompt = isAgy
      ? payload.lastUserInput || payload.prompt || ''
      : payload.prompt || payload.user_prompt || payload.message || payload.lastUserInput || '';
    const convId = payload.conversationId || payload.session_id || payload.sessionId || 'default';

    const res = buildRecallContext(prompt, convId, {
      ignoreDedup: process.env.CMEM_RECALL_NO_DEDUP === '1',
    });

    if (!res.text) {
      appendLog(logFile, `[${platform}] skip=${res.reason} (${Date.now() - t0}ms)`);
      emitEmpty();
      return;
    }

    appendLog(
      logFile,
      `[${platform}] HIT len=${res.text.length} a=${res.counts.assets} l2=${res.counts.anchors} l0=${res.counts.events} (${Date.now() - t0}ms)`
    );

    if (isAgy) {
      process.stdout.write(
        JSON.stringify({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: res.text,
              },
            },
          ],
        })
      );
    } else {
      process.stdout.write(
        JSON.stringify({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: res.text,
          },
        })
      );
    }
  } catch (err) {
    appendLog(logFile, `[${platform}] ERR ${err && err.message ? err.message : err}`);
    emitEmpty();
  }
}

if (require.main === module) {
  const platArg = process.argv.find((a) => a.startsWith('--platform=')) || '';
  const platform = platArg ? platArg.slice('--platform='.length) : 'antigravity';
  runPromptRecallHook({ platform });
}

module.exports = {
  runPromptRecallHook,
  buildRecallContext,
  extractQueryTerms,
};
