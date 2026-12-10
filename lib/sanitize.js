'use strict';

/**
 * 上传前硬脱敏与隐私过滤管线 (lib/sanitize.js)
 * 职责：
 *   1. 自动抹除常见 API Key、JWT (eyJ...)、Bearer Token、GitHub/云服务 Token、密码赋值、私钥块
 *   2. 剥离各宿主注入的 system 标签与记忆简报，防止套娃回传
 *   3. 支持按配置 excludePathKeywords 与自定义 redactRegexes 做隐私路径与文本折叠
 */

const SECRET_PATTERNS = [
  // PEM 私钥块
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // JWT tokens (含各类 service_role / anon key)
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // OpenAI / DeepSeek / Anthropic / 各类 sk- 密钥
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  // GitHub / Supabase / AWS 常见前缀 Token
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sb_secret|sb_publishable|AKIA)[A-Za-z0-9_-]{12,}\b/g,
  // Bearer 认证头
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  // 键值对形式的 key / token / password / secret
  /((?:api[_-]?key|secret[_-]?key|service[_-]?role|access[_-]?token|auth[_-]?token|password|passwd|pwd|private[_-]?key)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}(["']?)/gi,
];

function redactSecrets(raw, privacyCfg = {}) {
  let s = String(raw || '');
  if (!s) return '';

  s = s.replace(SECRET_PATTERNS[0], '[REDACTED_PRIVATE_KEY]');
  s = s.replace(SECRET_PATTERNS[1], '[REDACTED_JWT]');
  s = s.replace(SECRET_PATTERNS[2], '[REDACTED_SK]');
  s = s.replace(SECRET_PATTERNS[3], '[REDACTED_TOKEN]');
  s = s.replace(SECRET_PATTERNS[4], '$1[REDACTED_TOKEN]');
  s = s.replace(SECRET_PATTERNS[5], '$1[REDACTED]$2');

  const customRegexes = (privacyCfg && Array.isArray(privacyCfg.redactRegexes) && privacyCfg.redactRegexes) || [];
  for (const pat of customRegexes) {
    if (!pat) continue;
    try {
      const re = new RegExp(pat, 'gi');
      s = s.replace(re, '[REDACTED_CUSTOM]');
    } catch (_) {
      /* 忽略非法正则 */
    }
  }
  return s;
}

function stripSystemNoise(raw) {
  let s = String(raw || '');
  if (!s) return '';

  // 去掉宿主自动注入的标签块与记忆简报，防止套娃
  s = s
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .replace(/===\s*(?:跨Agent)?(?:云端统一)?记忆简报[\s\S]*?(?=\n\n|\r\n\r\n|$)/g, '')
    .replace(/===\s*本轮自动记忆召回[\s\S]*?(?=\n\n|\r\n\r\n|$)/g, '');

  return s.replace(/\s+/g, ' ').trim();
}

function isExcludedPath(textOrPath, privacyCfg = {}) {
  const s = String(textOrPath || '').toLowerCase();
  const patterns = (privacyCfg && Array.isArray(privacyCfg.excludePathKeywords) && privacyCfg.excludePathKeywords) || [];
  return patterns.some((p) => p && s.includes(String(p).toLowerCase()));
}

/**
 * 去掉 Markdown 链接中的裸文件路径 URL，避免截断时出现半截 (file:///...
 */
function flattenMarkdownLinks(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:file:\/\/\/|https?:\/\/)[^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\((?:file:\/\/\/|https?:\/\/)[^\s)]*/g, '$1')
    .replace(/\((?:file:\/\/\/|https?:\/\/)[^\s)]*/g, '');
}

/**
 * 在自然断点（句号/分号/逗号/空格）截断，不切断链接或词语中间
 */
function cleanClip(text, maxChars) {
  const s = flattenMarkdownLinks(String(text || '')).replace(/\s+/g, ' ').trim();
  if (!maxChars || s.length <= maxChars) return s;
  const head = s.slice(0, maxChars);
  const minPos = Math.floor(maxChars * 0.65);
  let cut = -1;
  for (let i = head.length - 1; i >= minPos; i--) {
    const ch = head[i];
    if ('。！？；，、.!?;\n '.includes(ch)) {
      cut = i + (ch === ' ' ? 0 : 1);
      break;
    }
  }
  const out = (cut > 0 ? head.slice(0, cut) : head).replace(/[（(\[【\s]+$/, '').trim();
  return `${out}…`;
}

/**
 * 清洗并截断单条对话/线索文本
 */
function sanitizeSnippet(raw, privacyCfg = {}) {
  const maxChars = (privacyCfg && privacyCfg.maxSnippetChars) || 320;
  let clean = stripSystemNoise(raw);
  if (!clean) return '';

  clean = redactSecrets(clean, privacyCfg);

  if (isExcludedPath(clean, privacyCfg)) {
    clean = `[命中隐私路径策略已折叠] ${cleanClip(clean, 48)}`;
  }

  return cleanClip(clean, maxChars);
}

module.exports = {
  redactSecrets,
  stripSystemNoise,
  isExcludedPath,
  flattenMarkdownLinks,
  cleanClip,
  sanitizeSnippet,
};
