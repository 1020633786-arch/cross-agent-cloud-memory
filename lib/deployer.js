'use strict';

/**
 * 跨Agent记忆 Hook 一键部署、真实验收与无损回滚引擎 (lib/deployer.js)
 * 原则：
 *   1. 只挂载用户显式勾选的客户端
 *   2. 修改任何配置文件前必须备份至 backups/backup-<timestamp>/ 并记录 manifest.json
 *   3. 目标目录不存在时立即拦截报错，不盲目创建假配置目录
 *   4. 部署完成后立即起真实子进程试跑 Hook 自检，验证输出协议与简报内容
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.join(__dirname, '..');
const BACKUPS_ROOT = path.join(ROOT_DIR, 'backups');
const TASK_NAME = 'CrossAgentCloudMemory_AutoSync';
const RULES_TEMPLATE = path.join(ROOT_DIR, 'templates', 'AGENTS.memory.example.md');

function getDefaultPaths() {
  const home = os.homedir();
  const docs = path.join(home, 'Documents');
  return {
    homeDir: home,
    docsDir: docs,
    kitDir: ROOT_DIR,
    claude: {
      enabled: fs.existsSync(path.join(home, '.claude')),
      configDir: path.join(home, '.claude'),
      mountMemory: true,
    },
    antigravity: {
      enabled: fs.existsSync(path.join(home, '.gemini')),
      configDir: path.join(home, '.gemini', 'config'),
      mountMemory: true,
      installRules: true,
    },
    workbuddy: {
      enabled: fs.existsSync(path.join(home, '.codebuddy')) || fs.existsSync(path.join(home, '.workbuddy')),
      configDir: path.join(home, '.codebuddy'),
      mountMemory: true,
    },
    dsh: {
      enabled: fs.existsSync(path.join(home, '.dsh')),
      configDir: path.join(home, '.dsh'),
      workspaceDir: docs,
      mountMemory: true,
    },
  };
}

function createBackupSession() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(
    d.getMinutes()
  )}${p(d.getSeconds())}`;
  const dir = path.join(BACKUPS_ROOT, `backup-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { stamp, createdAt: d.toISOString(), files: [] };

  function backupFile(targetPath) {
    const abs = path.resolve(targetPath);
    if (manifest.files.some((f) => f.targetPath === abs)) return;
    const existed = fs.existsSync(abs);
    let backupName = '';
    if (existed && fs.statSync(abs).isFile()) {
      backupName = `f_${manifest.files.length}_${path.basename(abs)}`;
      fs.copyFileSync(abs, path.join(dir, backupName));
    }
    manifest.files.push({ targetPath: abs, existed, backupName });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }

  return { dir, stamp, manifest, backupFile };
}

function rollbackLast() {
  if (!fs.existsSync(BACKUPS_ROOT)) {
    throw new Error('没有任何备份记录可供回滚');
  }
  const dirs = fs
    .readdirSync(BACKUPS_ROOT)
    .filter((d) => d.startsWith('backup-'))
    .sort()
    .reverse();

  if (!dirs.length) throw new Error('没有任何备份记录可供回滚');

  const latestDir = path.join(BACKUPS_ROOT, dirs[0]);
  const manifestPath = path.join(latestDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`备份清单损坏: ${manifestPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let restoredCount = 0;
  let removedCount = 0;

  for (const item of manifest.files) {
    if (item.existed && item.backupName) {
      const src = path.join(latestDir, item.backupName);
      if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
        fs.copyFileSync(src, item.targetPath);
        restoredCount++;
      }
    } else if (!item.existed && fs.existsSync(item.targetPath)) {
      try {
        fs.unlinkSync(item.targetPath);
        removedCount++;
      } catch (_) {}
    }
  }

  return {
    ok: true,
    stamp: manifest.stamp,
    restoredCount,
    removedCount,
    backupDir: latestDir,
  };
}

function ensureCacheWarm(kitDir) {
  const cmemJs = path.join(kitDir, 'cmem.js');
  if (!fs.existsSync(cmemJs)) throw new Error(`未找到核心脚本 ${cmemJs}`);
  try {
    execFileSync(process.execPath, [cmemJs, 'pull'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (_) {}
}

function renderRulesWithPath(kitDir) {
  const tpl = fs.existsSync(RULES_TEMPLATE) ? fs.readFileSync(RULES_TEMPLATE, 'utf8') : '';
  return tpl
    .replace(/\{\{CMEM_CMD\}\}/g, path.join(kitDir, 'cmem.cmd'))
    .replace(/\{\{CMEM_JS\}\}/g, path.join(kitDir, 'cmem.js'));
}

function deployAntigravity(spec, common, backupFile) {
  const details = [];
  const cfgDir = path.resolve(spec.configDir || '');
  if (!fs.existsSync(cfgDir)) {
    return { ok: false, platform: 'antigravity', error: `配置目录不存在: ${cfgDir}`, details };
  }

  try {
    ensureCacheWarm(common.kitDir);
    const pluginDir = path.join(cfgDir, 'plugins', 'cross-agent-cloud-memory');
    fs.mkdirSync(pluginDir, { recursive: true });

    const pluginJsonPath = path.join(pluginDir, 'plugin.json');
    backupFile(pluginJsonPath);
    fs.writeFileSync(
      pluginJsonPath,
      JSON.stringify(
        {
          name: 'cross-agent-cloud-memory',
          description: '跨Agent云端记忆系统：SessionStart 开场注入 + PreInvocation 每轮自动召回',
          version: '1.0.0',
        },
        null,
        2
      ),
      'utf8'
    );

    const wrapperPath = path.join(common.kitDir, 'hooks', 'antigravity-wrapper.js');
    const recallHookPath = path.join(common.kitDir, 'hooks', 'prompt-recall-hook.js');
    const hooksJsonPath = path.join(pluginDir, 'hooks.json');
    backupFile(hooksJsonPath);
    fs.writeFileSync(
      hooksJsonPath,
      JSON.stringify(
        {
          'cross-agent-cloud-memory': {
            enabled: true,
            SessionStart: [{ type: 'command', command: `node "${wrapperPath}"`, timeout: 30 }],
            PreInvocation: [
              { type: 'command', command: `node "${recallHookPath}" --platform=antigravity`, timeout: 10 },
            ],
          },
        },
        null,
        2
      ),
      'utf8'
    );
    details.push(`已写入双 Hook 配置 ${hooksJsonPath}`);

    if (spec.installRules && fs.existsSync(RULES_TEMPLATE)) {
      const rulesDir = path.join(pluginDir, 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      const rulesPath = path.join(rulesDir, 'AGENTS.md');
      backupFile(rulesPath);
      fs.writeFileSync(rulesPath, renderRulesWithPath(common.kitDir), 'utf8');
      details.push(`已写入记忆协议规则 ${rulesPath}`);
    }

    const out = execFileSync(process.execPath, [wrapperPath], {
      input: '{"hookEventName":"SessionStart"}',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, MEM_HOOK_LOG: path.join(os.tmpdir(), 'cmem-oss-verify-agy.log') },
    });
    const parsed = JSON.parse(out);
    const msg =
      parsed &&
      parsed.injectSteps &&
      parsed.injectSteps[0] &&
      parsed.injectSteps[0].systemMessage &&
      parsed.injectSteps[0].systemMessage.systemMessage;
    if (!msg || !msg.includes('跨Agent云端记忆简报')) {
      return { ok: false, platform: 'antigravity', error: '验收失败：Hook 未返回有效 injectSteps', details };
    }
    details.push(`验收通过：Hook 试跑 exit 0，注入简报 ${msg.length} 字符`);
    return { ok: true, platform: 'antigravity', details };
  } catch (err) {
    return { ok: false, platform: 'antigravity', error: `部署异常: ${err.message}`, details };
  }
}

function deployClaudeCompatible(platformKey, label, spec, common, backupFile) {
  const details = [];
  const cfgDir = path.resolve(spec.configDir || '');
  if (!fs.existsSync(cfgDir)) {
    return { ok: false, platform: platformKey, error: `${label} 配置目录不存在: ${cfgDir}`, details };
  }

  try {
    ensureCacheWarm(common.kitDir);
    const hooksDir = path.join(cfgDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const targetHookJs = path.join(hooksDir, 'session-start-memory.js');
    backupFile(targetHookJs);

    const coreHookPath = path.join(common.kitDir, 'hooks', 'session-start-hook.js').replace(/\\/g, '\\\\');
    fs.writeFileSync(
      targetHookJs,
      [
        '#!/usr/bin/env node',
        "'use strict';",
        `const { runSessionStartHook } = require('${coreHookPath}');`,
        `runSessionStartHook({ platform: '${platformKey}' });`,
        '',
      ].join('\n'),
      'utf8'
    );
    details.push(`已生成开场 Hook 入口 ${targetHookJs}`);

    const setPath = path.join(cfgDir, 'settings.json');
    backupFile(setPath);
    let settings = {};
    if (fs.existsSync(setPath)) {
      settings = JSON.parse(fs.readFileSync(setPath, 'utf8'));
    }
    settings.hooks = settings.hooks || {};

    const cmdStr = `node "${targetHookJs}"`;
    const cleanSession = (Array.isArray(settings.hooks.SessionStart) ? settings.hooks.SessionStart : []).filter(
      (g) => !(g && Array.isArray(g.hooks) && g.hooks.some((h) => String(h.command || '').includes('session-start-memory.js')))
    );
    cleanSession.push({ matcher: 'startup', hooks: [{ type: 'command', command: cmdStr, timeout: 20 }] });
    if (platformKey === 'claude') {
      cleanSession.push({ matcher: 'compact', hooks: [{ type: 'command', command: cmdStr, timeout: 20 }] });
    }
    settings.hooks.SessionStart = cleanSession;

    const recallHookPath = path.join(common.kitDir, 'hooks', 'prompt-recall-hook.js');
    const recallCmdStr = `node "${recallHookPath}" --platform=${platformKey}`;
    const cleanUps = (Array.isArray(settings.hooks.UserPromptSubmit) ? settings.hooks.UserPromptSubmit : []).filter(
      (g) => !(g && Array.isArray(g.hooks) && g.hooks.some((h) => String(h.command || '').includes('prompt-recall-hook.js')))
    );
    cleanUps.push({
      hooks: [
        {
          type: 'command',
          command: recallCmdStr,
          description: '每轮用户提问自动召回 L0/L1/L2 相关记忆',
          timeout: 10,
        },
      ],
    });
    settings.hooks.UserPromptSubmit = cleanUps;

    fs.writeFileSync(setPath, JSON.stringify(settings, null, 2), 'utf8');
    details.push(`已安全合并双 Hook 配置到 ${setPath}`);

    const out = execFileSync(process.execPath, [targetHookJs], {
      input: '{"source":"startup"}',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, MEM_HOOK_LOG: path.join(os.tmpdir(), `cmem-oss-verify-${platformKey}.log`) },
    });
    const parsed = JSON.parse(out);
    const ctx = parsed && parsed.hookSpecificOutput && parsed.hookSpecificOutput.additionalContext;
    if (!ctx || !ctx.includes('跨Agent云端记忆简报')) {
      return { ok: false, platform: platformKey, error: '验收失败：Hook 未返回有效 additionalContext', details };
    }
    details.push(`验收通过：Hook 试跑 exit 0，输出简报 ${ctx.length} 字符`);
    return { ok: true, platform: platformKey, details };
  } catch (err) {
    return { ok: false, platform: platformKey, error: `${label} 部署异常: ${err.message}`, details };
  }
}

function deployDsh(spec, common, backupFile) {
  const details = [];
  const wsDir = path.resolve(spec.workspaceDir || common.docsDir);
  if (!fs.existsSync(wsDir)) {
    return { ok: false, platform: 'dsh', error: `工作区目录不存在: ${wsDir}`, details };
  }
  try {
    ensureCacheWarm(common.kitDir);
    const briefPath = path.join(wsDir, 'MEMORY-BRIEF.md');
    backupFile(briefPath);
    const cmemJs = path.join(common.kitDir, 'cmem.js');
    execFileSync(process.execPath, [cmemJs, 'brief', '--platform=dsh', `--out=${briefPath}`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    const text = fs.readFileSync(briefPath, 'utf8');
    if (!text.includes('跨Agent云端记忆简报')) {
      return { ok: false, platform: 'dsh', error: '验收失败：简报内容不完整', details };
    }
    details.push(`已生成并验收 ${briefPath}（${text.length} 字符）`);
    return { ok: true, platform: 'dsh', details };
  } catch (err) {
    return { ok: false, platform: 'dsh', error: `DSH 部署异常: ${err.message}`, details };
  }
}

function deploySelectedPlatforms(payload) {
  const defaults = getDefaultPaths();
  const common = {
    homeDir: payload.homeDir || defaults.homeDir,
    docsDir: payload.docsDir || defaults.docsDir,
    kitDir: payload.kitDir || defaults.kitDir,
  };

  const platforms = payload.platforms || {};
  const selectedKeys = Object.keys(platforms).filter((k) => platforms[k] && platforms[k].enabled);
  if (!selectedKeys.length) {
    return { ok: false, error: '请至少勾选一个客户端平台后再点击部署', results: [] };
  }

  const backupSession = createBackupSession();
  const results = [];

  for (const key of selectedKeys) {
    const spec = platforms[key];
    if (key === 'antigravity') {
      results.push(deployAntigravity(spec, common, backupSession.backupFile));
    } else if (key === 'claude') {
      results.push(deployClaudeCompatible('claude', 'Claude Code', spec, common, backupSession.backupFile));
    } else if (key === 'workbuddy') {
      results.push(deployClaudeCompatible('workbuddy', 'WorkBuddy', spec, common, backupSession.backupFile));
    } else if (key === 'dsh') {
      results.push(deployDsh(spec, common, backupSession.backupFile));
    }
  }

  return {
    ok: results.every((r) => r.ok),
    backupStamp: backupSession.stamp,
    backupDir: backupSession.dir,
    results,
  };
}

function getAutoSyncStatus() {
  if (process.platform !== 'win32') {
    return {
      enabled: false,
      supported: false,
      hint: `macOS/Linux 请使用 crontab: */5 * * * * node "${path.join(ROOT_DIR, 'cmem.js')}" sync`,
    };
  }
  try {
    const out = execFileSync('schtasks.exe', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const isDisabled = /(?:Status|状态)\s*:\s*(?:Disabled|已禁用)/i.test(out);
    return { enabled: !isDisabled, supported: true, taskName: TASK_NAME };
  } catch (_) {
    return { enabled: false, supported: true, taskName: TASK_NAME };
  }
}

function setAutoSyncTask(enable) {
  if (process.platform !== 'win32') {
    throw new Error('自动计划任务开关仅支持 Windows；macOS/Linux 请配置 crontab');
  }
  if (!enable) {
    try {
      execFileSync('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (_) {}
    return getAutoSyncStatus();
  }

  const cmemJs = path.join(ROOT_DIR, 'cmem.js');
  const vbsPath = path.join(ROOT_DIR, 'cache', 'silent-sync.vbs');
  fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
  const vbsContent = [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run """${process.execPath}"" ""${cmemJs}"" sync", 0, False`,
    '',
  ].join('\r\n');
  fs.writeFileSync(vbsPath, vbsContent, 'utf8');

  execFileSync(
    'schtasks.exe',
    ['/Create', '/TN', TASK_NAME, '/TR', `wscript.exe "${vbsPath}"`, '/SC', 'MINUTE', '/MO', '5', '/F'],
    { windowsHide: true, timeout: 8000 }
  );
  return getAutoSyncStatus();
}

module.exports = {
  getDefaultPaths,
  deploySelectedPlatforms,
  rollbackLast,
  getAutoSyncStatus,
  setAutoSyncTask,
};
