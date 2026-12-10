'use strict';

/**
 * 零依赖网络与代理自适应 HTTP 客户端 (lib/net.js)
 * 特性：
 *   1. 自动探测配置代理 / 环境变量 HTTPS_PROXY / HTTP_PROXY
 *   2. Windows 自动读取注册表系统代理（ProxyEnable + ProxyServer，无需写死端口）
 *   3. HTTP CONNECT 隧道穿透 HTTPS，代理不可达时自动尝试直连回退
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { execFileSync } = require('child_process');

let cachedSystemProxy = undefined;

function parseProxyString(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;

  // 处理 Windows 分协议写法：http=127.0.0.1:7890;https=127.0.0.1:7890
  if (s.includes('=')) {
    const parts = s.split(';').map((x) => x.trim());
    const httpsPart = parts.find((p) => p.toLowerCase().startsWith('https=')) || parts[0];
    s = httpsPart.split('=').slice(1).join('=').trim();
  }

  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }

  try {
    const u = new URL(s);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!u.hostname || !Number.isFinite(port)) return null;
    return {
      host: u.hostname,
      port,
      raw: `${u.hostname}:${port}`,
    };
  } catch (_) {
    return null;
  }
}

function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  try {
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const out = execFileSync('reg.exe', ['query', regKey], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
    if (!enabled) return null;

    const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!serverMatch) return null;
    const parsed = parseProxyString(serverMatch[1]);
    return parsed ? { ...parsed, source: 'windows-registry' } : null;
  } catch (_) {
    return null;
  }
}

function resolveProxy(customProxy) {
  if (customProxy) {
    const p = parseProxyString(customProxy);
    if (p) return { ...p, source: 'config' };
  }
  const envRaw =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  if (envRaw) {
    const p = parseProxyString(envRaw);
    if (p) return { ...p, source: 'env' };
  }
  if (cachedSystemProxy === undefined) {
    cachedSystemProxy = detectWindowsSystemProxy();
  }
  return cachedSystemProxy;
}

function requestDirect(urlObj, opts, bodyBuf, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isHttps = urlObj.protocol === 'https:';
    const lib = isHttps ? https : http;
    const req = lib.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: `${urlObj.pathname}${urlObj.search}`,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text,
            via: 'direct',
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Direct request timeout (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
    req.end();
  });
}

function requestViaHttpProxy(urlObj, proxy, opts, bodyBuf, timeoutMs) {
  return new Promise((resolve, reject) => {
    const targetPort = Number(urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80));
    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${urlObj.hostname}:${targetPort}`,
      timeout: timeoutMs,
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`Proxy CONNECT failed with status ${res.statusCode}`));
      }

      const req = https.request(
        {
          hostname: urlObj.hostname,
          port: targetPort,
          path: `${urlObj.pathname}${urlObj.search}`,
          method: opts.method || 'GET',
          headers: opts.headers || {},
          socket,
          agent: false,
          servername: urlObj.hostname,
          timeout: timeoutMs,
        },
        (httpsRes) => {
          const chunks = [];
          httpsRes.on('data', (c) => chunks.push(c));
          httpsRes.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: httpsRes.statusCode || 0,
              headers: httpsRes.headers,
              text,
              via: `proxy(${proxy.raw})`,
            });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Proxied HTTPS timeout (${timeoutMs}ms)`));
      });
      req.on('error', reject);
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    });

    connectReq.on('timeout', () => {
      connectReq.destroy(new Error(`Proxy CONNECT timeout (${timeoutMs}ms)`));
    });
    connectReq.on('error', reject);
    connectReq.end();
  });
}

async function httpRequest(urlStr, opts = {}) {
  const urlObj = new URL(urlStr);
  const timeoutMs = opts.timeoutMs || 15000;
  const bodyBuf =
    opts.body == null
      ? null
      : Buffer.isBuffer(opts.body)
        ? opts.body
        : opts.body instanceof Uint8Array
          ? Buffer.from(opts.body)
          : Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), 'utf8');

  const headers = { ...(opts.headers || {}) };
  if (bodyBuf && !headers['Content-Length']) {
    headers['Content-Length'] = String(bodyBuf.length);
  }

  const proxy = resolveProxy(opts.proxy);
  if (proxy && urlObj.protocol === 'https:') {
    try {
      return await requestViaHttpProxy(urlObj, proxy, { ...opts, headers }, bodyBuf, timeoutMs);
    } catch (proxyErr) {
      try {
        return await requestDirect(urlObj, { ...opts, headers }, bodyBuf, timeoutMs);
      } catch (_) {
        throw proxyErr;
      }
    }
  }

  return requestDirect(urlObj, { ...opts, headers }, bodyBuf, timeoutMs);
}

module.exports = {
  resolveProxy,
  httpRequest,
};
