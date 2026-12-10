#!/usr/bin/env node
'use strict';

/**
 * 统一跨Agent SessionStart Hook 核心 (hooks/session-start-hook.js)
 *
 * 数据源：直接调用 cmem.js brief（优先拉取已配置存储后端，断网自动降级本地 cache/ 并标注离线时间）
 * 支持宿主协议：
 *   - claude      → hookSpecificOutput.additionalContext（含 9,800 字符截断保护）
 *   - workbuddy   → hookSpecificOutput.additionalContext
 *   - antigravity → injectSteps[].systemMessage.systemMessage（严格遵守 protojson 字段规范）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_CMEM_JS = path.join(__dirname, '..', 'cmem.js');

const PLATFORM_CONFIG = {
  workbuddy: {
    protocol: 'claude-compatible',
    logFile: path.join(os.homedir(), '.codebuddy', 'logs', 'session-start-memory.log'),
    maxChars: 0,
  },
  claude: {
    protocol: 'claude-compatible',
    logFile: path.join(os.homedir(), '.claude', 'logs', 'session-start-memory.log'),
    maxChars: 9800,
  },
  antigravity: {
    protocol: 'antigravity',
    logFile: path.join(os.homedir(), '.gemini', 'logs', 'session-start-memory.log'),
    maxChars: 0,
  },
};

function readStdinSafe() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (_) {
    return '';
  }
}

function appendLog(logFile, line) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch (_) {}
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function emitDegraded(protocol) {
  if (protocol === 'antigravity') {
    emit({ injectSteps: [] });
  } else {
    emit({ continue: true });
  }
}

function runSessionStartHook(opts) {
  const platform = (opts && opts.platform) || 'claude';
  const cfg = PLATFORM_CONFIG[platform] || PLATFORM_CONFIG.claude;
  const logFile = process.env.MEM_HOOK_LOG || (opts && opts.logFile) || cfg.logFile;
  const cmemJs = process.env.CMEM_JS || (opts && opts.cmemJs) || DEFAULT_CMEM_JS;
  const maxChars = opts && typeof opts.maxChars === 'number' ? opts.maxChars : cfg.maxChars;

  let eventHint = '';
  const rawIn = readStdinSafe().trim();
  if (rawIn) {
    try {
      const parsed = JSON.parse(rawIn);
      if (parsed && (parsed.hookEventName || parsed.hook_event_name || parsed.source)) {
        eventHint = ` event=${parsed.hookEventName || parsed.hook_event_name || parsed.source}`;
      }
    } catch (_) {}
  }

  const tag = `[cmem:${platform}] pid=${process.pid} ppid=${process.ppid}${eventHint}`;

  let brief;
  try {
    brief = execFileSync(process.execPath, [cmemJs, 'brief', `--platform=${platform}`], {
      encoding: 'utf8',
      timeout: 12000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        MEM_PLATFORM: platform,
        CMEM_BRIEF_TIMEOUT_MS: process.env.CMEM_BRIEF_TIMEOUT_MS || '3500',
      },
    });
  } catch (err) {
    const raw = (err && (err.stderr || err.message)) || String(err);
    const msg = String(raw).replace(/\r?\n/g, ' ').trim().slice(0, 300);
    appendLog(logFile, `${tag} FAIL: ${msg}`);
    emitDegraded(cfg.protocol);
    return;
  }

  let text = String(brief || '').trim();
  if (!text) {
    appendLog(logFile, `${tag} EMPTY`);
    emitDegraded(cfg.protocol);
    return;
  }

  let truncated = false;
  if (maxChars > 0 && text.length > maxChars) {
    const tail = `\n\n…（简报超过 ${maxChars} 字符已截断，完整内容请执行 node "${cmemJs}" brief --all）`;
    text = text.slice(0, Math.max(0, maxChars - tail.length)) + tail;
    truncated = true;
  }

  const isOffline = text.includes('离线缓存模式');
  appendLog(
    logFile,
    `${tag} OK len=${text.length}${isOffline ? ' offline=true' : ' synced=true'}${truncated ? ' truncated=true' : ''}`
  );

  if (cfg.protocol === 'antigravity') {
    emit({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: text,
          },
        },
      ],
    });
  } else {
    emit({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: text,
      },
    });
  }
}

if (require.main === module) {
  const arg = process.argv.find((a) => a.startsWith('--platform='));
  const platform = arg ? arg.slice('--platform='.length) : 'claude';
  runSessionStartHook({ platform });
}

module.exports = { runSessionStartHook, PLATFORM_CONFIG };
