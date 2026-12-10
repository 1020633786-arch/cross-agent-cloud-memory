'use strict';

/**
 * 跨Agent水位线增量采集器 (lib/collector.js · L0 线索层)
 * 支持多客户端与可选多系统账户增量扫描：
 *   - Claude Code : ~/.claude/projects/<project>/*.jsonl
 *   - Antigravity : ~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl + *.md
 *   - WorkBuddy   : ~/.workbuddy/projects/<project>/*.jsonl
 *   - DSH         : ~/Documents/deepseek-harness/会话副本/*.md
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sanitizeSnippet, isExcludedPath } = require('./sanitize');

const DEFAULT_HIGH_VALUE_PATTERN =
  '(hook|SessionStart|PreInvocation|UserPromptSubmit|TODO|FIXME|bug|error|架构|决策|代理|proxy|deploy|migrate|rollback|数据库|supabase|postgres|sqlite|cmem|记忆)';

function buildHighValueRegex(customKeywords) {
  const extras = Array.isArray(customKeywords)
    ? customKeywords
        .map((k) => String(k || '').trim())
        .filter(Boolean)
        .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    : [];
  if (!extras.length) return new RegExp(DEFAULT_HIGH_VALUE_PATTERN, 'i');
  return new RegExp(`${DEFAULT_HIGH_VALUE_PATTERN}|(${extras.join('|')})`, 'i');
}

function discoverAccounts(extraAccounts) {
  const seen = new Set();
  const list = [];
  const add = (account, homeDir) => {
    if (!homeDir) return;
    const abs = path.resolve(homeDir);
    const key = abs.toLowerCase();
    if (seen.has(key) || !fs.existsSync(abs)) return;
    seen.add(key);
    list.push({ account: account || path.basename(abs) || 'local', homeDir: abs });
  };
  const curHome = os.homedir();
  add(path.basename(curHome) || 'local', curHome);
  if (Array.isArray(extraAccounts)) {
    for (const item of extraAccounts) {
      if (item && item.homeDir) {
        add(item.account || path.basename(item.homeDir), item.homeDir);
      }
    }
  }
  return list;
}

function normalizeIsoTs(raw, fallbackMs) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  } else if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw.trim());
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const fb = new Date(fallbackMs || Date.now());
  return Number.isNaN(fb.getTime()) ? new Date().toISOString() : fb.toISOString();
}

function extractFilesTouched(text) {
  const s = String(text || '');
  const matches = s.match(
    /(?:[A-Za-z]:\\[^\s`"')>]+|\/[\w./-]+\.(?:js|ts|tsx|py|go|rs|ps1|sh|md|json|yml|yaml|sql|cmd)|[A-Za-z0-9_-]+\.(?:js|ts|tsx|mjs|cjs|py|go|rs|ps1|sh|md|json|yml|yaml|sql|cmd))/g
  );
  if (!matches) return '';
  const uniq = [...new Set(matches.map((m) => path.basename(m.replace(/[,.;:]+$/, ''))))].slice(0, 5);
  return uniq.join(', ');
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    }
    return parts.join('\n').trim();
  }
  return '';
}

function parseDshMarkdownFile(filePath, account, deviceId, privacyCfg, highValueRe) {
  const fileName = path.basename(filePath);
  if (fileName === '索引.md') return [];

  let raw = '';
  let statMtime = Date.now();
  try {
    statMtime = fs.statSync(filePath).mtimeMs;
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return [];
  }

  const idMatch = fileName.match(/\(([0-9a-f]{8})\)\.md$/i);
  const sessionId = idMatch ? idMatch[1] : fileName.slice(0, 8);
  const dateMatch = fileName.match(/^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})/);
  const baseIso = dateMatch
    ? normalizeIsoTs(`${dateMatch[1]}T${dateMatch[2]}:${dateMatch[3]}:00+08:00`, statMtime)
    : normalizeIsoTs(statMtime);

  const lines = raw.split(/\r?\n/);
  const titleLine = lines.find((l) => l.startsWith('# ')) || '';
  const title = titleLine.replace(/^#\s+/, '').trim() || fileName;
  const workdirLine = lines.find((l) => l.includes('工作目录')) || '';

  if (isExcludedPath(workdirLine, privacyCfg) || isExcludedPath(title, privacyCfg)) {
    return [
      {
        id: `ev-dsh-${account}-${sessionId}-meta`,
        device_id: deviceId,
        account,
        platform: 'dsh',
        session_id: sessionId,
        title: sanitizeSnippet(title, { ...privacyCfg, maxSnippetChars: 80 }),
        ts: baseIso,
        role: 'summary',
        summary: `[隐私目录会话元数据] 标题：${sanitizeSnippet(title, { ...privacyCfg, maxSnippetChars: 80 })}（正文按隐私规则未上传）`,
        files_touched: '',
        source_ref: `${fileName}#L1`,
      },
    ];
  }

  const sections = [];
  let curRole = null;
  let curStartLine = 1;
  let curBuf = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s+用户\s*$/.test(line)) {
      if (curRole) sections.push({ role: curRole, line: curStartLine, text: curBuf.join('\n') });
      curRole = 'user';
      curStartLine = i + 1;
      curBuf = [];
    } else if (/^##\s+助手\s*$/.test(line)) {
      if (curRole) sections.push({ role: curRole, line: curStartLine, text: curBuf.join('\n') });
      curRole = 'assistant';
      curStartLine = i + 1;
      curBuf = [];
    } else if (curRole) {
      curBuf.push(line);
    }
  }
  if (curRole) sections.push({ role: curRole, line: curStartLine, text: curBuf.join('\n') });

  const turns = [];
  for (let i = 0; i < sections.length; i++) {
    if (sections[i].role !== 'user') continue;
    const u = sections[i];
    const a = sections[i + 1] && sections[i + 1].role === 'assistant' ? sections[i + 1] : null;
    turns.push({
      idx: turns.length + 1,
      line: u.line,
      userText: u.text,
      assistantText: a ? a.text : '',
    });
  }

  const events = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const combined = `${t.userText}\n${t.assistantText}`;
    const isFirstOrLast = i === 0 || i === turns.length - 1 || turns.length <= 4;
    const isHighValue = highValueRe.test(combined);
    if (!isFirstOrLast && !isHighValue) continue;

    const uClean = sanitizeSnippet(t.userText, { ...privacyCfg, maxSnippetChars: 140 });
    let aSource = t.assistantText;
    const hvMatch = aSource.match(highValueRe);
    if (hvMatch && aSource.length > 220) {
      const pos = Math.max(0, hvMatch.index - 60);
      aSource = aSource.slice(pos, pos + 260);
    }
    const aClean = sanitizeSnippet(aSource, { ...privacyCfg, maxSnippetChars: 180 });
    if (!uClean && !aClean) continue;

    const turnTs =
      i === turns.length - 1 && statMtime > Date.parse(baseIso) ? normalizeIsoTs(statMtime) : baseIso;

    events.push({
      id: `ev-dsh-${account}-${sessionId}-t${t.idx}`,
      device_id: deviceId,
      account,
      platform: 'dsh',
      session_id: sessionId,
      title: sanitizeSnippet(title, { ...privacyCfg, maxSnippetChars: 80 }),
      ts: turnTs,
      role: aClean ? 'turn' : 'turn_pending',
      summary: aClean ? `问: ${uClean || '(空)'} | 答: ${aClean}` : `问: ${uClean || '(空)'} | 答: (执行工具)`,
      files_touched: extractFilesTouched(combined),
      source_ref: `DSH:${fileName}#L${t.line}`,
    });
  }

  return events;
}

function parseAntigravitySession(rootInfo, sessionDirName, deviceId, privacyCfg, highValueRe) {
  const sessionPath = path.join(rootInfo.dir, sessionDirName);
  const shortId = sessionDirName.slice(0, 8);
  const events = [];

  const transcriptPath = path.join(sessionPath, '.system_generated', 'logs', 'transcript.jsonl');
  if (fs.existsSync(transcriptPath)) {
    try {
      const statMtime = fs.statSync(transcriptPath).mtimeMs;
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const steps = [];

      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (obj.type !== 'USER_INPUT' && obj.type !== 'PLANNER_RESPONSE') continue;
        const content = typeof obj.content === 'string' ? obj.content.trim() : '';
        if (!content) continue;
        steps.push({
          stepIndex: obj.step_index != null ? obj.step_index : steps.length,
          type: obj.type,
          createdAt: normalizeIsoTs(obj.created_at, statMtime),
          content,
        });
      }

      const turns = [];
      let curUser = null;
      let lastPlanner = null;

      for (const st of steps) {
        if (st.type === 'USER_INPUT') {
          if (curUser) turns.push({ user: curUser, planner: lastPlanner });
          curUser = st;
          lastPlanner = null;
        } else if (st.type === 'PLANNER_RESPONSE') {
          lastPlanner = st;
        }
      }
      if (curUser) turns.push({ user: curUser, planner: lastPlanner });

      const firstTitle = turns.length
        ? sanitizeSnippet(turns[0].user.content, { ...privacyCfg, maxSnippetChars: 60 })
        : `AGY-${shortId}`;

      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        const combined = `${t.user.content}\n${t.planner ? t.planner.content : ''}`;
        const isFirstOrLast = i === 0 || i === turns.length - 1 || turns.length <= 4;
        const isHighValue = highValueRe.test(combined);
        if (!isFirstOrLast && !isHighValue) continue;

        const uClean = sanitizeSnippet(t.user.content, { ...privacyCfg, maxSnippetChars: 140 });
        const aClean = t.planner
          ? sanitizeSnippet(t.planner.content, { ...privacyCfg, maxSnippetChars: 180 })
          : '';
        if (!uClean && !aClean) continue;

        events.push({
          id: `ev-agy-${rootInfo.account}-${shortId}-s${t.user.stepIndex}`,
          device_id: deviceId,
          account: rootInfo.account,
          platform: 'antigravity',
          session_id: shortId,
          title: firstTitle,
          ts: t.planner ? t.planner.createdAt : t.user.createdAt,
          role: aClean ? 'turn' : 'turn_pending',
          summary: aClean ? `问: ${uClean} | 答: ${aClean}` : `问: ${uClean} | 答: (工具执行中)`,
          files_touched: extractFilesTouched(combined),
          source_ref: `AGY(${rootInfo.account}):${shortId}#step${t.user.stepIndex}`,
        });
      }
    } catch (_) {
      /* 忽略单文件读取异常 */
    }
  }

  try {
    const mdFiles = fs
      .readdirSync(sessionPath)
      .filter((f) => f.endsWith('.md') && !f.includes('.metadata'));
    for (const f of mdFiles) {
      const fp = path.join(sessionPath, f);
      const st = fs.statSync(fp);
      const raw = fs.readFileSync(fp, 'utf8');
      const snippet = sanitizeSnippet(raw, { ...privacyCfg, maxSnippetChars: 240 });
      if (!snippet) continue;
      events.push({
        id: `ev-agy-${rootInfo.account}-${shortId}-art-${f.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}`,
        device_id: deviceId,
        account: rootInfo.account,
        platform: 'antigravity',
        session_id: shortId,
        title: `Artifact: ${f}`,
        ts: normalizeIsoTs(st.mtimeMs),
        role: 'summary',
        summary: `[产出文档 ${f}] ${snippet}`,
        files_touched: f,
        source_ref: `AGY(${rootInfo.account}):${shortId}/${f}`,
      });
    }
  } catch (_) {
    /* 忽略不可读目录 */
  }

  return events;
}

function parseStructuredJsonlSession(root, projectDirName, fileName, filePath, deviceId, privacyCfg, highValueRe) {
  let raw = '';
  let statMtime = Date.now();
  try {
    statMtime = fs.statSync(filePath).mtimeMs;
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return [];
  }

  const lines = raw.split(/\r?\n/).filter(Boolean);
  const shortSid = fileName.replace(/\.jsonl$/i, '').slice(0, 8);
  let sessionTitle = '';
  const msgs = [];

  for (let i = 0; i < lines.length; i++) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch (_) {
      continue;
    }

    if (obj.type === 'ai-title' && obj.aiTitle) {
      sessionTitle = String(obj.aiTitle).trim();
      continue;
    }

    let role = '';
    let content = '';
    const ts = obj.timestamp || obj.ts || obj.createdAt;

    if (root.platform === 'claude') {
      if ((obj.type === 'user' || obj.type === 'assistant') && obj.message) {
        role = obj.message.role || obj.type;
        content = extractTextFromContent(obj.message.content);
      }
    } else if (root.platform === 'workbuddy') {
      if (obj.type === 'message' && (obj.role === 'user' || obj.role === 'assistant')) {
        role = obj.role;
        content = extractTextFromContent(obj.content);
      }
    }

    if (!role || !content) continue;
    const cleaned = sanitizeSnippet(content, { ...privacyCfg, maxSnippetChars: 360 });
    if (!cleaned) continue;

    msgs.push({
      lineNo: i + 1,
      role,
      text: cleaned,
      raw: content,
      ts: normalizeIsoTs(ts, statMtime),
    });
  }

  if (!msgs.length) return [];

  const turns = [];
  let curUser = null;
  let lastAssistant = null;
  for (const m of msgs) {
    if (m.role === 'user') {
      if (curUser) turns.push({ user: curUser, assistant: lastAssistant });
      curUser = m;
      lastAssistant = null;
    } else if (m.role === 'assistant') {
      lastAssistant = m;
    }
  }
  if (curUser) turns.push({ user: curUser, assistant: lastAssistant });

  const title =
    sessionTitle ||
    (turns[0]
      ? sanitizeSnippet(turns[0].user.text, { ...privacyCfg, maxSnippetChars: 60 })
      : `${root.platform}:${projectDirName}`);

  const events = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const combined = `${t.user.raw}\n${t.assistant ? t.assistant.raw : ''}`;
    const isFirstOrLast = i === 0 || i === turns.length - 1 || turns.length <= 4;
    const isHighValue = highValueRe.test(combined);
    if (!isFirstOrLast && !isHighValue) continue;

    const uClean = sanitizeSnippet(t.user.text, { ...privacyCfg, maxSnippetChars: 140 });
    const aClean = t.assistant
      ? sanitizeSnippet(t.assistant.text, { ...privacyCfg, maxSnippetChars: 180 })
      : '';
    if (!uClean && !aClean) continue;

    events.push({
      id: `ev-${root.platform}-${root.account}-${shortSid}-l${t.user.lineNo}`,
      device_id: deviceId,
      account: root.account,
      platform: root.platform,
      session_id: shortSid,
      title: sanitizeSnippet(title, { ...privacyCfg, maxSnippetChars: 80 }),
      ts: t.assistant ? t.assistant.ts : t.user.ts,
      role: aClean ? 'turn' : 'turn_pending',
      summary: aClean ? `问: ${uClean} | 答: ${aClean}` : `问: ${uClean} | 答: (工具执行中)`,
      files_touched: extractFilesTouched(combined),
      source_ref: `${root.platform}(${root.account}):${projectDirName}/${fileName}#L${t.user.lineNo}`,
    });
  }

  return events;
}

function collectIncremental(opts = {}) {
  const deviceId = opts.deviceId || os.hostname() || 'LOCAL-PC';
  const privacyCfg = opts.privacy || {};
  const cursors = { ...(opts.cursors || {}) };
  const forceAll = !!opts.forceAll;
  const highValueRe = buildHighValueRegex(opts.highValueKeywords);

  const accounts = discoverAccounts(opts.extraAccounts);
  const newEvents = [];
  const stats = {
    dshFilesScanned: 0,
    agySessionsScanned: 0,
    otherScanned: 0,
    newEventsCount: 0,
    accounts: accounts.map((a) => a.account),
  };

  // 1. 扫描 DSH 会话副本
  for (const acc of accounts) {
    const dshArchiveDir = path.join(acc.homeDir, 'Documents', 'deepseek-harness', '会话副本');
    if (!fs.existsSync(dshArchiveDir)) continue;

    let files = [];
    try {
      files = fs
        .readdirSync(dshArchiveDir)
        .filter((f) => f.endsWith('.md') && f !== '索引.md')
        .map((f) => {
          const full = path.join(dshArchiveDir, f);
          const st = fs.statSync(full);
          return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .sort((a, b) => b.name.localeCompare(a.name));
    } catch (_) {
      files = [];
    }

    const maxRecent = forceAll ? files.length : 35;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const cursorKey = `dsh:${acc.account}:${f.name}`;
      const sig = `${Math.floor(f.mtimeMs)}:${f.size}`;
      if (!forceAll && cursors[cursorKey] === sig) continue;

      let shouldInclude = i < maxRecent;
      if (!shouldInclude) {
        try {
          const raw = fs.readFileSync(f.full, 'utf8');
          if (highValueRe.test(raw)) shouldInclude = true;
        } catch (_) {
          shouldInclude = false;
        }
      }

      if (shouldInclude) {
        const evs = parseDshMarkdownFile(f.full, acc.account, deviceId, privacyCfg, highValueRe);
        newEvents.push(...evs);
        stats.dshFilesScanned++;
      }
      cursors[cursorKey] = sig;
    }
  }

  // 2. 扫描 Antigravity
  for (const acc of accounts) {
    const dir = path.join(acc.homeDir, '.gemini', 'antigravity', 'brain');
    if (!fs.existsSync(dir)) continue;

    let dirs = [];
    try {
      dirs = fs
        .readdirSync(dir)
        .filter((d) => d !== 'tempmediaStorage')
        .map((d) => {
          const full = path.join(dir, d);
          const tp = path.join(full, '.system_generated', 'logs', 'transcript.jsonl');
          const st = fs.existsSync(tp) ? fs.statSync(tp) : fs.statSync(full);
          return { name: d, full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch (_) {
      dirs = [];
    }

    for (const d of dirs) {
      const cursorKey = `agy:${acc.account}:${d.name}`;
      const sig = `${Math.floor(d.mtimeMs)}:${d.size}`;
      if (!forceAll && cursors[cursorKey] === sig) continue;

      const evs = parseAntigravitySession(
        { account: acc.account, dir },
        d.name,
        deviceId,
        privacyCfg,
        highValueRe
      );
      if (evs.length) {
        newEvents.push(...evs);
        stats.agySessionsScanned++;
      }
      cursors[cursorKey] = sig;
    }
  }

  // 3. 扫描 WorkBuddy / Claude Code (结构化 JSONL)
  const jsonlRoots = [];
  for (const acc of accounts) {
    jsonlRoots.push({
      platform: 'workbuddy',
      account: acc.account,
      dir: path.join(acc.homeDir, '.workbuddy', 'projects'),
    });
    jsonlRoots.push({
      platform: 'claude',
      account: acc.account,
      dir: path.join(acc.homeDir, '.claude', 'projects'),
    });
  }

  for (const root of jsonlRoots) {
    if (!fs.existsSync(root.dir)) continue;
    try {
      const projDirs = fs.readdirSync(root.dir);
      for (const pd of projDirs) {
        const fullProj = path.join(root.dir, pd);
        if (!fs.statSync(fullProj).isDirectory()) continue;
        const jFiles = fs.readdirSync(fullProj).filter((f) => f.endsWith('.jsonl'));
        for (const jf of jFiles) {
          const fp = path.join(fullProj, jf);
          const st = fs.statSync(fp);
          const cursorKey = `v2:${root.platform}:${root.account}:${pd}/${jf}`;
          const sig = `${Math.floor(st.mtimeMs)}:${st.size}`;
          if (!forceAll && cursors[cursorKey] === sig) continue;

          const evs = parseStructuredJsonlSession(
            root,
            pd,
            jf,
            fp,
            deviceId,
            privacyCfg,
            highValueRe
          );
          if (evs.length) {
            newEvents.push(...evs);
            stats.otherScanned++;
          }
          cursors[cursorKey] = sig;
        }
      }
    } catch (_) {
      /* 忽略不可访问目录 */
    }
  }

  const dedup = new Map();
  for (const ev of newEvents) dedup.set(ev.id, ev);
  const finalEvents = [...dedup.values()];
  stats.newEventsCount = finalEvents.length;

  return {
    newEvents: finalEvents,
    stats,
    updatedCursors: cursors,
  };
}

module.exports = {
  collectIncremental,
  discoverAccounts,
  normalizeIsoTs,
};
