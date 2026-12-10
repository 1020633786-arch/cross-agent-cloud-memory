'use strict';

/**
 * 跨Agent记忆治理内核 (lib/governance.js)
 * 职责：
 *   - 统一时区格式化（默认东八区 +08:00，支持配置）与跨端时间排序
 *   - 稳定锚点 ID 生成（类别 + 归一化标题 SHA1 哈希，杜绝行号漂移重复）
 *   - 严格写入门禁校验（必填字段、禁占位符、标题≤60字、禁字段串味）
 *   - open 条目按「最后活跃」超期自动收起 + 已完成但留有未解风险的保留风险行
 *   - 跨端活跃动态实时渲染（过滤未完结占位与口语水轮次、干净截断、不写死 md）
 *   - Fast Path 触发词检索（支持配置扩展自定义路由）、dup 查重、audit 冲突与过时体检
 */

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { cleanClip } = require('./sanitize');

function numEnv(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const OPEN_STALE_DAYS = numEnv('MEM_OPEN_STALE_DAYS', 30);
const OPEN_MAX_LINES = numEnv('MEM_OPEN_MAX_LINES', 12);
const FAST_LINE_CHARS = numEnv('MEM_FAST_LINE', 160);
const TITLE_MAX = numEnv('MEM_TITLE_MAX', 60);
const AUDIT_STALE_DAYS = numEnv('MEM_AUDIT_STALE_DAYS', 180);
const AUDIT_DUP_CHARS = numEnv('MEM_AUDIT_DUP_CHARS', 6);
const AUDIT_DUP_ASCII_CHARS = numEnv('MEM_AUDIT_DUP_ASCII_CHARS', 12);
const AUDIT_LESSON_CHARS = numEnv('MEM_AUDIT_LESSON_CHARS', 120);

const DEAD_RE = /^(已失效|已作废|已废弃|作废|superseded|dead)/i;
const DONE_RE = /^(已完成|完成|已关闭|已解决|已归档|关闭|done)$/i;
const NEXT_PLACEHOLDER_RE = /^（?待补/;
const PLACEHOLDER_RE = /（待补|^待补|^\s*(?:todo|tbd|待填|待定)\s*$/i;
const NO_RISK_RE = /^(无|无风险|已解决|已关闭|已消除|—|-|none|\s*)$/i;
const FIELD_IN_TITLE_RE = /(触发词|事实|后果|教训|归属|下一步|状态|风险|决策|理由|适用|失效原因)[:：]/;

const PLATFORM_ALIAS = {
  dsh: 'dsh',
  deepseek: 'dsh',
  'deepseek-harness': 'dsh',
  workbuddy: 'workbuddy',
  codebuddy: 'workbuddy',
  wb: 'workbuddy',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  cc: 'claude',
  antigravity: 'antigravity',
  agy: 'antigravity',
  cursor: 'cursor',
  codex: 'codex',
};

const KNOWN_PLATFORMS = new Set(['dsh', 'workbuddy', 'claude', 'antigravity', 'cursor', 'codex']);

const DEFAULT_FAST_PATH = [
  {
    words: ['更新', '升级', '装新版', '换版本', 'upgrade'],
    note: '更新前先留回滚点与旧版本备份，升级后先跑自检再切换',
  },
  {
    words: ['重启', '拉起', '关掉', '杀掉', 'kill', 'taskkill', 'restart'],
    note: '避免在宿主子进程内直接杀重启宿主自身，需脱离父进程树执行',
  },
  {
    words: ['归档', '取料', '上次', '别的会话', '说过', '没有记录', '不知道'],
    note: '断言「无记录」前先跑 cmem recall <关键词> 检索跨端历史，禁止整篇硬读大日志',
  },
  {
    words: ['批处理', 'cmd', 'bat', '脚本'],
    note: 'Windows .cmd/.bat 建议保持纯 ASCII，中文输出交由 Node 脚本负责以防编码乱码',
  },
  {
    words: ['目录', '改名', '移动', '搬到', '路径', 'rename'],
    note: '改动目录或路径前先全局搜索旧路径引用（脚本、Hook、配置），再移动',
  },
  {
    words: ['记忆', 'mem', 'cmem', '记下', '记住', '落盘'],
    note: '口头说「记下了」必须当场执行 cmem add 写入唯一事实源，否则换会话即丢失',
  },
  {
    words: ['并发', '同时写', '多端', '锁', '同步'],
    note: '多端并发写入统一走 cmem add/update/retire，避免手改本地缓存文件',
  },
  {
    words: ['结论', '机制', '原理'],
    note: '区分已验证事实与推测：机制解释应标注依据来源，避免把二手推断包装成定论',
  },
];

function getFastPathList(customRoutes) {
  if (!Array.isArray(customRoutes) || !customRoutes.length) return DEFAULT_FAST_PATH;
  const extras = customRoutes.filter((r) => r && Array.isArray(r.words) && r.words.length);
  return [...DEFAULT_FAST_PATH, ...extras];
}

// ---- 时间工具：默认东八区 (+08:00)，可配置时区偏移 ----

function toTzParts(dateOrMs, offsetHours = 8) {
  const ms =
    dateOrMs instanceof Date
      ? dateOrMs.getTime()
      : typeof dateOrMs === 'number'
        ? dateOrMs
        : typeof dateOrMs === 'string'
          ? Date.parse(dateOrMs)
          : Date.now();
  const validMs = Number.isFinite(ms) ? ms : Date.now();
  const shifted = new Date(validMs + offsetHours * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return {
    y: shifted.getUTCFullYear(),
    m: p(shifted.getUTCMonth() + 1),
    d: p(shifted.getUTCDate()),
    H: p(shifted.getUTCHours()),
    M: p(shifted.getUTCMinutes()),
  };
}

function bjtDate(dateOrMs, offsetHours = 8) {
  const x = toTzParts(dateOrMs, offsetHours);
  return `${x.y}-${x.m}-${x.d}`;
}

function bjtStamp(dateOrMs, offsetHours = 8) {
  const x = toTzParts(dateOrMs, offsetHours);
  return `${x.y}-${x.m}-${x.d} ${x.H}:${x.M}`;
}

function tsMs(isoOrMs) {
  if (typeof isoOrMs === 'number' && Number.isFinite(isoOrMs)) return isoOrMs;
  if (!isoOrMs) return 0;
  const parsed = Date.parse(String(isoOrMs));
  return Number.isFinite(parsed) ? parsed : 0;
}

function ageDays(dateObj) {
  if (!dateObj || Number.isNaN(dateObj.getTime())) return 0;
  return Math.floor((Date.now() - dateObj.getTime()) / 86400000);
}

// ---- 标题与稳定 ID ----

function cleanTitle(t) {
  let s = String(t || '').trim();
  for (;;) {
    const next = s.replace(/（(\d{4}-\d{2}-\d{2})）\s*（\1）/g, '（$1）');
    if (next === s) return s;
    s = next;
  }
}

function withDate(title, dateStr) {
  const t = cleanTitle(title);
  return /（\d{4}-\d{2}-\d{2}）\s*$/.test(t) ? t : `${t}（${dateStr || bjtDate()}）`;
}

function stripDate(s) {
  return cleanTitle(s).replace(/（\d{4}-\d{2}-\d{2}）/g, '').trim();
}

function titleDate(title) {
  const all = [...String(title || '').matchAll(/（(\d{4})-(\d{2})-(\d{2})）/g)];
  if (!all.length) return null;
  const m = all[all.length - 1];
  return new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00+08:00`);
}

function normalizeTitleForId(title) {
  return stripDate(title)
    .replace(/〔[^〕]*〕/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function makeAnchorId(category, title) {
  const norm = normalizeTitleForId(title);
  const hash = crypto.createHash('sha1').update(`${category}:${norm}`).digest('hex').slice(0, 10);
  return `${category}-${hash}`;
}

// ---- 平台与作用域判断 ----

function normPlatform(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (!k) return '';
  return PLATFORM_ALIAS[k] || k;
}

function parseScopeTokens(scope) {
  const s = String(scope || '').trim();
  if (!s || s.toLowerCase() === 'global') return { kind: 'global', tokens: [] };
  if (s.toLowerCase().startsWith('machine:')) {
    const val = s.slice('machine:'.length).trim();
    return { kind: 'machine', value: val, tokens: [val] };
  }
  if (s.toLowerCase().startsWith('platform:')) {
    const rest = s.slice('platform:'.length).trim();
    const tokens = rest.split(/[、，,/／\s]+/).map((x) => x.trim()).filter(Boolean);
    const hasPlatform = tokens.some((t) => KNOWN_PLATFORMS.has(normPlatform(t)));
    return { kind: hasPlatform ? 'platform' : 'topic', tokens };
  }
  const tokens = s.split(/[、，,/／\s]+/).map((x) => x.trim()).filter(Boolean);
  const hasPlatform = tokens.some((t) => KNOWN_PLATFORMS.has(normPlatform(t)));
  return { kind: hasPlatform ? 'platform' : 'topic', tokens };
}

function normalizeScopeInput(rawScope, deviceId) {
  const s = String(rawScope || '').trim();
  if (!s || s.toLowerCase() === 'global') return 'global';
  if (/^(machine|platform):/i.test(s)) {
    const idx = s.indexOf(':');
    const prefix = s.slice(0, idx).toLowerCase();
    const val = s.slice(idx + 1).trim();
    if (prefix === 'machine') return `machine:${val || deviceId || os.hostname() || 'LOCAL-PC'}`;
    const parsed = parseScopeTokens(val);
    if (parsed.kind === 'platform') return `platform:${parsed.tokens.map(normPlatform).join(',')}`;
    return val;
  }
  const parsed = parseScopeTokens(s);
  if (parsed.kind === 'platform') return `platform:${parsed.tokens.map(normPlatform).join(',')}`;
  return s;
}

function anchorScopeOkForBrief(scope, deviceId, platform) {
  const parsed = parseScopeTokens(scope);
  if (parsed.kind === 'global') return true;
  if (parsed.kind === 'machine') {
    return !deviceId || parsed.value.toLowerCase() === String(deviceId).toLowerCase();
  }
  if (parsed.kind === 'platform') {
    const cur = normPlatform(platform);
    return !cur || parsed.tokens.some((t) => normPlatform(t) === cur);
  }
  // 主题限定默认不进全局热区，命中任务词时由 fast / recall 展开
  return false;
}

function scopeVisibleForFast(scope, taskText, platform) {
  const parsed = parseScopeTokens(scope);
  if (parsed.kind === 'global') return true;
  const lower = String(taskText || '').toLowerCase();
  const cur = normPlatform(platform);
  if (parsed.kind === 'machine') return true;
  return parsed.tokens.some((w) => {
    if (w.length >= 2 && lower.includes(w.toLowerCase())) return true;
    if (cur && normPlatform(w) === cur) return true;
    return false;
  });
}

function scopeDisplay(scope) {
  const parsed = parseScopeTokens(scope);
  if (parsed.kind === 'global') return '';
  if (parsed.kind === 'platform') return parsed.tokens.join('、');
  if (parsed.kind === 'machine') return `设备:${parsed.value}`;
  return parsed.tokens.join('、');
}

// ---- 内容字段解析与回写 ----

const FIELD_NAMES = [
  '状态',
  '适用',
  '失效原因',
  '教训',
  '触发词',
  '下一步',
  '风险',
  '最后活跃',
  '已判不冲突',
  '结论',
  '事实',
  '后果',
  '归属',
  '决策',
  '理由',
  '进展',
];

const FIELD_LINE_RE = new RegExp(`^-\\s*(${FIELD_NAMES.join('|')})[:：]\\s*(.*)$`);

function parseAnchorFields(content) {
  const fields = {};
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(FIELD_LINE_RE);
    if (m) {
      const k = m[1];
      const v = m[2].trim();
      if (fields[k]) fields[k] = `${fields[k]}；${v}`;
      else fields[k] = v;
    }
  }
  return fields;
}

function upsertContentField(content, label, value) {
  const lines = String(content || '')
    .split(/\r?\n/)
    .filter((l, idx, arr) => !(idx === arr.length - 1 && l === ''));
  const re = new RegExp(`^-\\s*${label}[:：]\\s*`);
  const newLine = `- ${label}：${value}`;
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      lines[i] = newLine;
      replaced = true;
      break;
    }
  }
  if (!replaced) lines.push(newLine);
  return lines.join('\n');
}

function removeContentField(content, label) {
  const re = new RegExp(`^-\\s*${label}[:：]\\s*`);
  return String(content || '')
    .split(/\r?\n/)
    .filter((l) => !re.test(l))
    .join('\n');
}

// ---- open 活跃判定与未解风险判定 ----

function parseDateFromText(text) {
  if (!text) return null;
  const m = String(text).match(/(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return null;
  const hh = m[4] || '00';
  const mm = m[5] || '00';
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${hh}:${mm}:00+08:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function extractLastActiveDate(anchor, fields) {
  const f = fields || parseAnchorFields(anchor.content);
  if (f['最后活跃']) {
    const d = parseDateFromText(f['最后活跃']);
    if (d) return d;
  }
  if (f['状态'] && /最后活跃/.test(f['状态'])) {
    const d = parseDateFromText(f['状态']);
    if (d) return d;
  }
  const td = titleDate(anchor.title);
  if (td) return td;
  const ms = tsMs(anchor.updated_at);
  return ms ? new Date(ms) : null;
}

function hasUnresolvedRisk(fields) {
  const risk = String((fields && fields['风险']) || '').trim();
  return !!risk && !NO_RISK_RE.test(risk);
}

function isAnchorDead(anchor, fields) {
  const f = fields || parseAnchorFields(anchor.content);
  return (
    DEAD_RE.test(String(anchor.status || '')) ||
    !!String(anchor.dead_reason || '').trim() ||
    DEAD_RE.test(String(f['状态'] || '')) ||
    !!String(f['失效原因'] || '').trim()
  );
}

function classifyOpenAnchor(anchor, staleDays = OPEN_STALE_DAYS) {
  const fields = parseAnchorFields(anchor.content);
  const risk = String(fields['风险'] || '').trim();
  const unresolvedRisk = hasUnresolvedRisk(fields);

  if (isAnchorDead(anchor, fields)) {
    return { keep: false, why: '已失效', unresolvedRisk: false, riskText: '', fields };
  }

  const stText = String(fields['状态'] || '').trim();
  if (DONE_RE.test(String(anchor.status || '')) || DONE_RE.test(stText)) {
    return { keep: false, why: '已完成', unresolvedRisk, riskText: risk, fields };
  }

  const next = String(fields['下一步'] || '').trim();
  if (!next || NEXT_PLACEHOLDER_RE.test(next) || /^(无|—|-|待定)$/.test(next)) {
    return { keep: false, why: '无下一步', unresolvedRisk, riskText: risk, fields };
  }

  const lastActive = extractLastActiveDate(anchor, fields);
  if (lastActive && ageDays(lastActive) > staleDays) {
    return {
      keep: false,
      why: `超 ${staleDays} 天未活跃`,
      unresolvedRisk,
      riskText: risk,
      lastActive,
      fields,
    };
  }

  return { keep: true, lastActive, unresolvedRisk, riskText: risk, fields };
}

// ---- 写入校验与 KV 解析 ----

function parseKV(args) {
  const kv = {};
  const rest = [];
  for (const a of args) {
    const i = a.indexOf('=');
    if (i > 0 && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(a.slice(0, i))) {
      kv[a.slice(0, i).toLowerCase()] = a.slice(i + 1);
    } else {
      rest.push(a);
    }
  }
  if (rest.length) kv._ = rest.join(' ');
  return kv;
}

function rejectWrite(msg, hint) {
  const err = new Error(`[cmem] 拒绝写入：${msg}${hint ? `\n       ${hint}` : ''}`);
  err.exitCode = 2;
  throw err;
}

function checkTitle(raw, kind, strict) {
  if (raw == null || String(raw).trim() === '') {
    if (!strict) {
      return kind === 'pitfall'
        ? `坑（${bjtDate()}）`
        : kind === 'open'
          ? `未完成（${bjtDate()}）`
          : '（未命名条目）';
    }
    rejectWrite('缺 title', `用法：cmem add ${kind} title="概括这件事，不写细节"`);
  }
  const t = String(raw).trim();
  if (!strict) return t;
  if (/[\r\n]/.test(t)) rejectWrite('title 里不能有换行', '标题只放一行概括，细节放 fact / lesson / reason');
  if (t.length > TITLE_MAX) {
    rejectWrite(
      `title ${t.length} 字，超过 ${TITLE_MAX}`,
      '标题是索引项不是正文；把细节挪进 fact/lesson/reason，触发词挪进 trigger='
    );
  }
  const m = t.match(FIELD_IN_TITLE_RE);
  if (m) {
    rejectWrite(
      `title 里出现了字段名「${m[1]}：」`,
      '说明整段描述被塞进标题了；请拆成 title=… trigger=… fact=… 等字段'
    );
  }
  return t;
}

function mustField(kv, key, hint, strict) {
  const v = kv[key];
  if (v == null || String(v).trim() === '') {
    if (!strict) return `（待补 ${key}）`;
    rejectWrite(`缺 ${key}（${hint}）`, `补上 ${key}="…" 再跑；确需留半成品请显式加 MEM_LOOSE=1`);
  }
  const s = String(v).trim();
  if (strict && PLACEHOLDER_RE.test(s)) {
    rejectWrite(`${key} 含占位符「${s}」，不接受空壳进库`, `填写真实内容再跑；确需留半成品请加 MEM_LOOSE=1`);
  }
  return s;
}

function mayField(kv, key, strict) {
  const v = kv[key];
  if (v == null) return '';
  const s = String(v).trim();
  if (!s) return '';
  if (strict && PLACEHOLDER_RE.test(s)) {
    rejectWrite(`${key} 含占位符「${s}」，宁可不填也别填占位符`);
  }
  return s;
}

// ---- 触发词分词、重叠度与冲突体检 ----

function splitWords(s) {
  return String(s || '')
    .toLowerCase()
    .split(/[\s、，,。；;：:/\\|()（）「」【】\-]+/)
    .filter((w) => w.length >= 2);
}

function splitPhrases(s) {
  const out = [];
  for (const seg of String(s || '').split(/[、，,；;]+/)) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (/[\u4e00-\u9fff]/.test(trimmed) && /\s+/.test(trimmed)) {
      for (const tok of trimmed.split(/\s+/)) {
        if (tok) out.push(tok.toLowerCase());
      }
    } else {
      out.push(trimmed.toLowerCase());
    }
  }
  return out;
}

function specificTrigger(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  const asciiOnly = /^[\x20-\x7e]+$/.test(s);
  return asciiOnly ? s.length >= 5 : s.length >= 2;
}

function bigrams(s) {
  const clean = String(s || '').toLowerCase().replace(/[\s，。、；：（）()\-_]/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const x of a) if (b.has(x)) hit++;
  return (2 * hit) / (a.size + b.size);
}

function longestCommonSubstring(a, b) {
  if (!a || !b) return '';
  let prev = new Array(b.length + 1).fill(0);
  let cur = new Array(b.length + 1).fill(0);
  let best = 0;
  let endI = 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) {
          best = cur[j];
          endI = i;
        }
      } else {
        cur[j] = 0;
      }
    }
    const t = prev;
    prev = cur;
    cur = t;
    cur.fill(0);
  }
  return a.slice(endI - best, endI);
}

function isSignificantDup(s) {
  if (!s) return false;
  const asciiOnly = /^[\x20-\x7e]+$/.test(s);
  return asciiOnly ? s.length >= AUDIT_DUP_ASCII_CHARS : s.length >= AUDIT_DUP_CHARS;
}

function findOverlaps(title, triggers, pitfallAnchors, topN = 3) {
  const tSet = new Set(triggers);
  const titleBg = bigrams(stripDate(title));
  const scored = [];
  for (const a of pitfallAnchors) {
    if (isAnchorDead(a)) continue;
    const f = parseAnchorFields(a.content);
    const eTriggers = splitWords(a.triggers || f['触发词'] || '');
    const shared = eTriggers.filter((w) => tSet.has(w));
    const denom = Math.min(tSet.size, eTriggers.length) || 1;
    const tScore = tSet.size && eTriggers.length ? shared.length / denom : 0;
    const tiScore = dice(titleBg, bigrams(stripDate(a.title)));
    const flagged = (shared.length >= 2 && tScore >= 0.5) || tiScore >= 0.6;
    scored.push({
      entry: a,
      shared,
      tScore,
      tiScore,
      score: Math.max(tScore, tiScore),
      flagged,
    });
  }
  return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, topN);
}

function isDeclaredNonConflict(a, b) {
  const check = (decl, other) => {
    if (!decl) return false;
    const lowerDecl = decl.toLowerCase();
    if (other.id && lowerDecl.includes(other.id.toLowerCase())) return true;
    const otherTitle = stripDate(other.title).toLowerCase();
    if (otherTitle.length >= 4 && lowerDecl.includes(otherTitle)) return true;
    for (const seg of decl.split(/[；;、,]+/)) {
      const cleanSeg = seg.replace(/（[^）]*）/g, '').trim().toLowerCase();
      if (cleanSeg.length >= 6 && otherTitle.includes(cleanSeg)) return true;
    }
    return false;
  };
  return check(a.nonConflict, b) || check(b.nonConflict, a);
}

// ---- 跨端最近活跃动态挑选 ----

const TRIVIAL_TURN_Q_RE =
  /^(你好|您好|在吗|嗨|hi|hello|好|好的|可以|行|干|继续|嗯|哦|收到|谢谢|感谢|明白|知道了|懂了|没事|不用|算了|停|停止|暂停|取消|重试|再试|开始|开始吧|改吧|修吧|做吧|跑吧|查吧|看吧|哈哈+|呵呵+|ok|yes|no|y|n|a|b|c|d|1|2|3|continue|go|done|thanks|thx)[!！。.,，?？\s]*$/i;

function isPendingEvent(e) {
  if (!e) return true;
  if (e.role === 'turn_pending') return true;
  const sum = String(e.summary || '').trim();
  if (!sum) return true;
  if (/答:\s*(?:\(工具执行中\)|\(执行工具\))\s*$/.test(sum)) return true;
  return false;
}

function isTrivialActivityEvent(e) {
  const sum = String((e && e.summary) || '').trim();
  const m = sum.match(/^问:\s*([\s\S]*?)\s*\|\s*答:/);
  if (!m) return false;
  const q = m[1].trim();
  if (!q || q.length <= 2 || TRIVIAL_TURN_Q_RE.test(q)) return true;
  return false;
}

function pickRecentCrossDeviceActivity(events, limit = 3, offsetHours = 8) {
  const sorted = [...(events || [])].sort((a, b) => tsMs(b.ts) - tsMs(a.ts));
  const bestBySession = new Map();

  for (const e of sorted) {
    if (e.role === 'summary' && /^\[产出文档/.test(String(e.summary || ''))) continue;
    const key = `${e.platform}:${e.account}:${e.session_id}`;
    if (bestBySession.has(key)) continue;
    if (isPendingEvent(e) || isTrivialActivityEvent(e)) continue;
    bestBySession.set(key, e);
    if (bestBySession.size >= limit) break;
  }

  return [...bestBySession.values()].map((e) => ({
    tsBjt: bjtStamp(e.ts, offsetHours),
    platform: e.platform,
    account: e.account,
    sessionId: e.session_id,
    summary: cleanClip(e.summary, 130),
  }));
}

// ---- 体检引擎 ----

function analyzeAudit(anchors) {
  const governed = anchors.filter((a) => ['pitfall', 'decision', 'open'].includes(a.category));
  const items = governed.map((a) => {
    const f = parseAnchorFields(a.content);
    const dead = isAnchorDead(a, f);
    const scopeDisp = scopeDisplay(a.scope);
    const trigRaw = a.triggers || f['触发词'] || '';
    return {
      id: a.id,
      category: a.category,
      title: cleanTitle(a.title),
      scope: a.scope,
      scopeDisp,
      dead,
      deadReason: a.dead_reason || f['失效原因'] || '',
      fields: f,
      phrases: splitPhrases(trigRaw),
      lesson: String(f['教训'] || '').trim(),
      nonConflict: String(f['已判不冲突'] || '').trim(),
      shell: /（待补/.test(String(a.content || '')),
      lastActive: extractLastActiveDate(a, f),
    };
  });

  const live = items.filter((e) => !e.dead);
  const dead = items.filter((e) => e.dead);
  const scoped = live.filter((e) => !!e.scopeDisp);
  const stale = live.filter((e) => e.lastActive && ageDays(e.lastActive) > AUDIT_STALE_DAYS);
  const shells = live.filter((e) => e.shell);
  const fat = live
    .filter((e) => e.lesson.length > AUDIT_LESSON_CHARS)
    .sort((a, b) => b.lesson.length - a.lesson.length);

  const pairs = [];
  const clearedPairs = [];
  const checkPairs = (group, checkLesson) => {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (a.dead || b.dead) continue;
        const sig = [];
        const shared = a.phrases.filter((p) => b.phrases.includes(p) && specificTrigger(p));
        if (shared.length) sig.push(`同触发词：${shared.slice(0, 3).join('、')}`);
        if (checkLesson) {
          const lcs = longestCommonSubstring(a.lesson, b.lesson);
          if (isSignificantDup(lcs)) sig.push(`同教训片段：「${lcs}」`);
        }
        const ts = dice(bigrams(stripDate(a.title)), bigrams(stripDate(b.title)));
        if (ts >= 0.6) sig.push(`标题相似 ${ts.toFixed(2)}`);
        if (!sig.length) continue;

        if (isDeclaredNonConflict(a, b)) {
          clearedPairs.push({ a, b, sig });
        } else {
          pairs.push({ a, b, sig });
        }
      }
    }
  };

  checkPairs(items.filter((e) => e.category === 'pitfall'), true);
  checkPairs(items.filter((e) => e.category === 'decision'), false);

  return { live, dead, scoped, stale, shells, fat, pairs, clearedPairs };
}

function renderAuditReport(anchors, offsetHours = 8) {
  const r = analyzeAudit(anchors);
  const out = [];
  const shortTitle = (t) => (String(t).length > 56 ? `${String(t).slice(0, 56)}…` : String(t));

  out.push(`=== 跨Agent记忆库体检（${bjtStamp(Date.now(), offsetHours)}）===`);
  out.push(
    `有效 ${r.live.length} · 已失效 ${r.dead.length} · 限定范围 ${r.scoped.length} · ` +
      `超 ${AUDIT_STALE_DAYS} 天 ${r.stale.length} · 字段待补 ${r.shells.length} · ` +
      `教训过长 ${r.fat.length} · 互斥/重复嫌疑 ${r.pairs.length} 组` +
      (r.clearedPairs.length ? `（已判不冲突 ${r.clearedPairs.length} 组）` : '')
  );

  const section = (title, items, fmt, empty) => {
    out.push('');
    out.push(`## ${title}`);
    if (!items.length) {
      out.push(`（${empty || '无'}）`);
      return;
    }
    items.forEach((it) => out.push(fmt(it)));
  };

  section(
    '互斥 / 重复嫌疑（需人工判定：retire 一条，或标「已判不冲突」）',
    r.pairs,
    (p) =>
      `· [${p.a.id}] ${shortTitle(p.a.title)}\n` +
      `  ↔ [${p.b.id}] ${shortTitle(p.b.title)}\n` +
      `  ${p.sig.join('；')}\n` +
      `  → 若冲突：cmem retire ${p.a.id} reason="…"\n` +
      `  → 若互补不冲突：cmem update ${p.a.id} non_conflict="${stripDate(p.b.title)}"`
  );

  if (r.clearedPairs.length) {
    section(
      '已判不冲突（互补分工，不再告警）',
      r.clearedPairs,
      (p) =>
        `· [${p.a.id}] ${shortTitle(p.a.title)} ↔ [${p.b.id}] ${shortTitle(p.b.title)}（${p.sig.join('；')}）`
    );
  }

  section(
    '已失效（退出热区，仍可 recall 检索）',
    r.dead,
    (e) => `· [${e.id}] ${shortTitle(e.title)}\n  ${e.deadReason}`
  );

  section(
    '限定范围（不进默认热区，范围词或对应平台命中才展开）',
    r.scoped,
    (e) => `· [${e.id}] ${shortTitle(e.title)}  〔适用：${e.scopeDisp}〕`
  );

  section(
    `超 ${AUDIT_STALE_DAYS} 天未复核`,
    r.stale,
    (e) =>
      `· [${e.id}] ${shortTitle(e.title)}  已 ${ageDays(e.lastActive)} 天\n` +
      `  → cmem retire ${e.id} reason="…" 或 cmem update ${e.id} last_active=${bjtDate(Date.now(), offsetHours)}`
  );

  section(
    '字段待补',
    r.shells,
    (e) => `· [${e.id}] ${shortTitle(e.title)}\n  → 补齐字段，或 cmem retire ${e.id} reason="空壳未填"`
  );

  section(
    `教训超 ${AUDIT_LESSON_CHARS} 字`,
    r.fat,
    (e) => `· [${e.id}] ${shortTitle(e.title)}  教训 ${e.lesson.length} 字`
  );

  return { report: out.join('\n'), summary: r };
}

// ---- Fast Path 引擎 ----

function renderFastTable(customRoutes) {
  const list = getFastPathList(customRoutes);
  const out = ['=== 触发词表（命中即先查，不靠模型自觉）==='];
  for (const v of list) {
    out.push(v.words.join(' / '));
    if (v.route) out.push('  → 读规则路由');
    else if (v.note) out.push(`  → 查坑 · ${v.note}`);
    else out.push('  → 查坑');
  }
  out.push('');
  out.push('用法：cmem fast "升级依赖并重启服务" [--platform=claude]');
  return out.join('\n');
}

function renderFastResult(anchors, text, platform, customRoutes) {
  const q = String(text || '').trim();
  const listDef = getFastPathList(customRoutes);
  if (!q) return renderFastTable(customRoutes);

  const lower = q.toLowerCase();
  const matched = [];
  for (const v of listDef) {
    const hit = v.words.find((w) => lower.includes(w.toLowerCase()));
    if (hit) matched.push({ ...v, hit });
  }

  const pitfalls = anchors
    .filter((a) => a.category === 'pitfall')
    .map((a) => {
      const f = parseAnchorFields(a.content);
      return {
        id: a.id,
        title: cleanTitle(a.title),
        scope: a.scope,
        scopeDisp: scopeDisplay(a.scope),
        dead: isAnchorDead(a, f),
        phrases: splitPhrases(a.triggers || f['触发词'] || ''),
        lesson: String(f['教训'] || '').trim(),
      };
    });

  const picked = new Map();
  for (const m of matched) {
    for (const e of pitfalls) {
      const hay = `${e.title} ${e.phrases.join(' ')}`.toLowerCase();
      if (!m.words.some((w) => hay.includes(w.toLowerCase()))) continue;
      if (!picked.has(e.id)) picked.set(e.id, e);
    }
  }
  for (const e of pitfalls) {
    if (picked.has(e.id)) continue;
    if (e.phrases.some((p) => specificTrigger(p) && lower.includes(p.toLowerCase()))) {
      picked.set(e.id, e);
    }
  }

  const list = [...picked.values()];
  const shots = list.filter((e) => !e.dead && scopeVisibleForFast(e.scope, q, platform));
  const muted = list.filter((e) => e.dead || !scopeVisibleForFast(e.scope, q, platform));

  if (!matched.length && !list.length) {
    return '=== Fast Path（无触发词命中）===\n可以动手。不确定可先跑 cmem recall <关键词>；查看词表：cmem fast';
  }

  const out = [];
  const tags = matched.map((m) => m.hit);
  const platNorm = normPlatform(platform);
  const platTag = platNorm ? ` · 平台：${platNorm}` : '';
  out.push(`=== Fast Path（命中：${tags.join('、') || '原样触发词'}${platTag}）===`);

  if (shots.length) {
    out.push('');
    out.push(`先查 ${shots.length} 条坑（仅列教训，全文用 cmem recall 查）：`);
    for (const e of shots) {
      out.push(`· ${e.title}  [${e.id}]`);
      if (e.lesson && !NEXT_PLACEHOLDER_RE.test(e.lesson)) {
        out.push(`  教训：${cleanClip(e.lesson, FAST_LINE_CHARS)}`);
      }
    }
  }

  if (muted.length) {
    const deadN = muted.filter((e) => e.dead).length;
    const scopedN = muted.length - deadN;
    const bits = [];
    if (deadN) bits.push(`已失效 ${deadN}`);
    if (scopedN) bits.push(`限定范围 ${scopedN}`);
    out.push('');
    out.push(`· 另有 ${muted.length} 条未展开（${bits.join(' / ')}）：`);
    for (const e of muted) {
      const why = e.dead ? '已失效' : `适用：${e.scopeDisp}`;
      out.push(`  ${e.title}  [${e.id}]  〔${why}〕`);
    }
  }

  const notes = matched.filter((m) => m.note && !m.route);
  if (notes.length) {
    out.push('');
    for (const m of notes) out.push(`提醒 ${m.hit}：${m.note}`);
  }

  for (const m of matched.filter((x) => x.route)) {
    out.push('');
    out.push(`路由 ${m.hit}：按顺序执行：`);
    m.route.forEach((r, i) => out.push(`  ${i + 1}. ${r}`));
  }

  if (shots.length || muted.length) {
    const first = shots[0] || muted[0];
    const word = (matched[0] && matched[0].hit) || first.phrases.find(specificTrigger) || stripDate(first.title);
    out.push('');
    out.push(`全文：cmem recall ${word}`);
  }

  return out.join('\n');
}

// ---- 简报渲染引擎 ----

function renderOpenBlock(anchor) {
  const out = [`## ${cleanTitle(anchor.title)}  [${anchor.id}]`];
  const lines = String(anchor.content || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim());
  if (lines.length > OPEN_MAX_LINES) {
    out.push(...lines.slice(0, 4));
    out.push(`- …（+${lines.length - 4} 行，详见 cmem recall ${anchor.id}）`);
  } else {
    out.push(...lines);
  }
  return out;
}

function renderCloudBrief(anchors, events, opts = {}) {
  const rootDir = path.join(__dirname, '..');
  const deviceId = opts.deviceId || os.hostname() || 'LOCAL-PC';
  const curPlatform = normPlatform(opts.platform || 'antigravity') || 'antigravity';
  const showAll = !!opts.showAll;
  const offline = !!opts.offline;
  const cacheTimeIso = opts.cacheTimeIso || '';
  const forFile = !!opts.forFile;
  const offsetHours = Number.isFinite(opts.timezoneOffsetHours) ? opts.timezoneOffsetHours : 8;
  const storageLabel = opts.storageLabel || '统一存储源';
  const profileName = String(opts.profileName || '').trim();
  const cmemCmd = opts.cmemCmd || path.join(rootDir, 'cmem.cmd');
  const cmemJs = opts.cmemJs || path.join(rootDir, 'cmem.js');
  const fastList = getFastPathList(opts.fastPathRoutes);

  const out = [];
  const offlineTag = offline
    ? ` · 离线缓存模式（缓存时间 ${cacheTimeIso ? bjtStamp(cacheTimeIso, offsetHours) : '未知'}）`
    : '';

  if (forFile) {
    out.push(`=== 跨Agent云端记忆简报（设备: ${deviceId} · 平台: ${curPlatform}${offlineTag}）===`);
  } else {
    out.push(`=== 跨Agent云端记忆简报（${bjtStamp(Date.now(), offsetHours)} · ${curPlatform} · ${deviceId}${offlineTag}）===`);
  }

  // 1. 进行中与未完成事项
  const openAnchors = anchors
    .filter((a) => a.category === 'open')
    .filter((a) => showAll || anchorScopeOkForBrief(a.scope, deviceId, curPlatform));

  const keptOpens = [];
  const spilledOpens = [];
  const doneWithRisks = [];

  for (const a of openAnchors) {
    const c = classifyOpenAnchor(a);
    if (showAll || c.keep) {
      keptOpens.push(a);
    } else {
      spilledOpens.push({ anchor: a, why: c.why });
      if (c.why === '已完成' && c.unresolvedRisk) {
        doneWithRisks.push({ anchor: a, riskText: c.riskText });
      }
    }
  }

  out.push('');
  out.push(
    `--- 进行中与未完成事项（open：展开 ${keptOpens.length} 条` +
      (spilledOpens.length ? ` · 收起 ${spilledOpens.length} 条` : '') +
      '）---'
  );
  if (!keptOpens.length) {
    out.push('（当前无进行中的未完成事项）');
  } else {
    for (const a of keptOpens) {
      out.push('');
      out.push(...renderOpenBlock(a));
    }
  }

  if (doneWithRisks.length) {
    out.push('');
    out.push('· 已完成但留有未解风险：');
    for (const item of doneWithRisks) {
      out.push(`  - ${cleanTitle(item.anchor.title)} [${item.anchor.id}]：${cleanClip(item.riskText, 160)}`);
    }
  }

  if (!showAll && spilledOpens.length) {
    const groups = {};
    for (const s of spilledOpens) groups[s.why] = (groups[s.why] || 0) + 1;
    const summary = Object.entries(groups)
      .map(([k, v]) => `${k} ${v}`)
      .join(' / ');
    const list = spilledOpens.map((s) => `${cleanTitle(s.anchor.title)} [${s.anchor.id}]`).join(' · ');
    out.push('');
    out.push(`· 收起 ${spilledOpens.length} 条（${summary}）：${list}`);
    out.push('  看全文：cmem brief --all');
  }

  // 2. 跨端最近活跃会话动态
  const recent = pickRecentCrossDeviceActivity(events, 3, offsetHours);
  out.push('');
  out.push('--- 跨端最近活跃会话动态（实时渲染，不落盘 md）---');
  if (!recent.length) {
    out.push('（暂无近期跨端会话记录）');
  } else {
    for (const r of recent) {
      out.push(`· [${r.tsBjt} · ${r.platform}@${r.account} · ${r.sessionId}] ${r.summary}`);
    }
  }

  // 3. 偏好、环境与禁忌
  const userOrder = ['沟通偏好', '工作方式偏好', '环境与工具', '禁忌'];
  const activeUsers = anchors
    .filter((a) => a.category === 'user' && !isAnchorDead(a))
    .filter((a) => showAll || anchorScopeOkForBrief(a.scope, deviceId, curPlatform))
    .sort((a, b) => {
      const ia = userOrder.indexOf(stripDate(a.title));
      const ib = userOrder.indexOf(stripDate(b.title));
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });

  const activeEnvs = anchors
    .filter((a) => a.category === 'env' && !isAnchorDead(a))
    .filter((a) => showAll || anchorScopeOkForBrief(a.scope, deviceId, curPlatform));
  const omittedEnvs = anchors
    .filter((a) => a.category === 'env' && !isAnchorDead(a))
    .filter((a) => !showAll && !anchorScopeOkForBrief(a.scope, deviceId, curPlatform));

  out.push('');
  out.push(`--- 偏好、环境与禁忌${profileName ? `（${profileName}）` : ''} ---`);
  for (const u of activeUsers) {
    out.push('');
    out.push(`## ${cleanTitle(u.title)}`);
    out.push(String(u.content || '').trim());
  }
  if (opts.runtimeEnv) {
    out.push('');
    out.push('## 本机实时环境（启动时现场探测，不存库）');
    out.push(`- 当前代理：${opts.runtimeEnv.proxyText}`);
    out.push(`- 当前账户与主目录：${opts.runtimeEnv.account} · ${opts.runtimeEnv.homeDir}`);
  }
  for (const e of activeEnvs) {
    out.push('');
    out.push(`## ${cleanTitle(e.title)}`);
    out.push(String(e.content || '').trim());
  }
  if (omittedEnvs.length) {
    out.push('');
    out.push(
      `· 省略非当前平台环境小节：${omittedEnvs.map((e) => cleanTitle(e.title)).join(' · ')}（cmem brief --all 看全文）`
    );
  }

  // 4. 触发词与记忆库索引
  const activePitfalls = anchors.filter((a) => a.category === 'pitfall' && !isAnchorDead(a));
  const activeDecisions = anchors.filter((a) => a.category === 'decision' && !isAnchorDead(a));
  const audit = analyzeAudit(anchors);
  const triggerHeads = fastList.map((v) => v.words[0]).join(' · ');

  out.push('');
  out.push(`--- 触发词与记忆检索（唯一事实源：${storageLabel}）---`);
  out.push(`· 触发词（命中先跑 cmem fast "<任务>" --platform=${curPlatform}）：${triggerHeads}`);
  out.push(
    `· 已收录有效坑 (${activePitfalls.length} 条)：` +
      (activePitfalls.length
        ? activePitfalls.map((p) => cleanClip(stripDate(p.title), 26)).join(' | ')
        : '（暂无）')
  );
  out.push(
    `· 已收录有效决策 (${activeDecisions.length} 条)：` +
      (activeDecisions.length
        ? activeDecisions
            .slice(-8)
            .map((d) => cleanClip(stripDate(d.title), 22))
            .join(' | ') + (activeDecisions.length > 8 ? ` 等共 ${activeDecisions.length} 条` : '')
        : '（暂无）')
  );
  out.push(
    `· 命令入口：${cmemCmd}（或 node "${cmemJs}"）  常用：recall <词> | fast "<任务>" | add | update | retire | audit`
  );
  const auditHints = [];
  if (audit.pairs.length) auditHints.push(`疑似冲突 ${audit.pairs.length} 组`);
  if (audit.dead.length) auditHints.push(`已失效 ${audit.dead.length} 条`);
  if (audit.scoped.length) auditHints.push(`限定范围 ${audit.scoped.length} 条`);
  if (auditHints.length) {
    out.push(`· 体检：${auditHints.join(' · ')}（cmem audit 看清单）`);
  }

  return out.join('\n');
}

module.exports = {
  OPEN_STALE_DAYS,
  OPEN_MAX_LINES,
  TITLE_MAX,
  AUDIT_LESSON_CHARS,
  DEFAULT_FAST_PATH,
  getFastPathList,
  bjtDate,
  bjtStamp,
  tsMs,
  ageDays,
  cleanTitle,
  withDate,
  stripDate,
  titleDate,
  makeAnchorId,
  normPlatform,
  normalizeScopeInput,
  anchorScopeOkForBrief,
  scopeVisibleForFast,
  scopeDisplay,
  parseAnchorFields,
  upsertContentField,
  removeContentField,
  extractLastActiveDate,
  hasUnresolvedRisk,
  isAnchorDead,
  classifyOpenAnchor,
  parseKV,
  rejectWrite,
  checkTitle,
  mustField,
  mayField,
  splitWords,
  splitPhrases,
  findOverlaps,
  isPendingEvent,
  isTrivialActivityEvent,
  pickRecentCrossDeviceActivity,
  analyzeAudit,
  renderAuditReport,
  renderFastResult,
  renderCloudBrief,
};
