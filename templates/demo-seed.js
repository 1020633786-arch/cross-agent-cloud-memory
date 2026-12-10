#!/usr/bin/env node
'use strict';

/**
 * 演示数据一键生成器 (templates/demo-seed.js)
 * 用途：
 *   1. 新手零门槛体验完整跨Agent记忆流（默认 local 模式，不连接任何云服务）
 *   2. 录屏 / 演示时使用干净的虚构开发数据，完全隔离个人真实隐私
 *
 * 用法：
 *   node templates/demo-seed.js                  # 写入当前配置的 local 存储目录与缓存
 *   CMEM_CONFIG=/tmp/demo.json node templates/demo-seed.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createStorageAdapter } = require('../lib/storage');
const { loadConfig } = require('../cmem');
const gov = require('../lib/governance');

const ROOT_DIR = path.join(__dirname, '..');

async function seed() {
  const cfg = loadConfig();
  const storage = createStorageAdapter(cfg, ROOT_DIR);
  const cacheDir = process.env.CMEM_CACHE_DIR
    ? path.resolve(process.env.CMEM_CACHE_DIR)
    : path.join(ROOT_DIR, 'cache');

  if (storage.isRemote && !process.argv.includes('--allow-remote')) {
    console.error('[demo-seed] 检测到当前配置为远程后端，为避免污染你的真实云端库，已中止。');
    console.error('            若仅需本地体验或录屏，请保持 storage.type 为 "local"，或显式加 --allow-remote。');
    process.exit(2);
  }

  const now = Date.now();
  const isoAgo = (hours) => new Date(now - hours * 3600 * 1000).toISOString();
  const today = gov.bjtDate(now);

  const demoAnchors = [
    {
      id: gov.makeAnchorId('user', '沟通偏好'),
      category: 'user',
      title: '沟通偏好',
      content: [
        '- 结论先行，简洁直接，不堆砌客套词',
        '- 讲架构或数据流优先用 ASCII 图示，再补关键说明',
        '- 需求不明确时先提问对齐，不猜着改代码',
      ].join('\n'),
      triggers: '',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 1,
      updated_at: isoAgo(48),
    },
    {
      id: gov.makeAnchorId('user', '工作方式偏好'),
      category: 'user',
      title: '工作方式偏好',
      content: [
        '- 修 Bug 从根因入手，不做掩盖症状的表面补丁',
        '- 声称完成前必须实际运行验证命令，不凭印象猜测结果',
        '- 改动配置文件前先备份，确保随时可回滚',
      ].join('\n'),
      triggers: '',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 1,
      updated_at: isoAgo(48),
    },
    {
      id: gov.makeAnchorId('env', '开发环境约定'),
      category: 'env',
      title: '开发环境约定',
      content: [
        '- 后端服务运行在 Node.js 20 LTS，包管理器统一用 pnpm',
        '- 本地测试端口约定：API 8080、前端 Vite 5173、数据库 5432',
        '- 提交代码前必须通过 `pnpm test` 与 lint 校验',
      ].join('\n'),
      triggers: 'pnpm, 端口, 环境',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 1,
      updated_at: isoAgo(36),
    },
    {
      id: gov.makeAnchorId('open', `订单支付模块接入异步回调重试队列（${today}）`),
      category: 'open',
      title: `订单支付模块接入异步回调重试队列（${today}）`,
      content: [
        '- 状态：进行中',
        `- 最后活跃：${gov.bjtStamp(now - 2 * 3600 * 1000)}`,
        '- 进展：已完成幂等键表设计与 Webhook 验签中间件（Claude Code 会话完成）',
        '- 下一步：在 Antigravity 中补齐指数退避重试 Worker 与死信告警单元测试',
        '- 风险：高并发下需验证数据库行锁等待超时阈值',
      ].join('\n'),
      triggers: '支付, 回调, 重试, webhook',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 2,
      updated_at: isoAgo(2),
    },
    {
      id: gov.makeAnchorId('open', '旧版定时任务迁移到独立 Worker（2026-10-15）'),
      category: 'open',
      title: '旧版定时任务迁移到独立 Worker（2026-10-15）',
      content: [
        '- 状态：已完成',
        '- 最后活跃：2026-10-18 19:20',
        '- 下一步：无',
        '- 风险：灰度集群仍保留一份旧 crontab 注释项，下个发版窗口需顺手清理',
      ].join('\n'),
      triggers: '定时任务, worker, cron',
      scope: 'global',
      status: 'done',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 3,
      updated_at: isoAgo(240),
    },
    {
      id: gov.makeAnchorId('pitfall', `Docker 构建 Alpine 镜像缺失原生依赖导致 sharp 崩溃（${today}）`),
      category: 'pitfall',
      title: `Docker 构建 Alpine 镜像缺失原生依赖导致 sharp 崩溃（${today}）`,
      content: [
        '- 触发词：Docker、Alpine、构建、镜像、升级、sharp',
        '- 事实：把基础镜像从 node:20-slim 换到 node:20-alpine 后，图片压缩接口启动报 musl ABI 不匹配',
        '- 后果：预发环境容器反复 OOM/重启 20 分钟',
        '- 教训：含原生 C++ 插件的服务统一使用 debian slim 基础镜像，升级基础镜像前先本地 docker build 跑通单测',
      ].join('\n'),
      triggers: 'Docker、Alpine、构建、镜像、升级、sharp',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 1,
      updated_at: isoAgo(18),
    },
    {
      id: gov.makeAnchorId('pitfall', `Windows 批处理写中文导致 GBK 编码乱码（${today}）`),
      category: 'pitfall',
      title: `Windows 批处理写中文导致 GBK 编码乱码（${today}）`,
      content: [
        '- 触发词：批处理、cmd、bat、脚本、编码',
        '- 事实：UTF-8 保存的 .cmd 文件在 cmd.exe 默认代码页 936 下直接 echo 中文出现乱码和语法中断',
        '- 教训：.cmd/.bat 启动器只保留纯 ASCII，所有中文提示和业务逻辑交由 Node.js 脚本输出',
      ].join('\n'),
      triggers: '批处理、cmd、bat、脚本、编码',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 1,
      updated_at: isoAgo(30),
    },
    {
      id: gov.makeAnchorId('decision', `记忆系统存储层改为可插拔适配器架构（${today}）`),
      category: 'decision',
      title: `记忆系统存储层改为可插拔适配器架构（${today}）`,
      content: [
        '- 决策：抽象 lib/storage 统一接口，内置 local 与 supabase，并开放 custom 自定义适配器',
        '- 理由：核心价值在于记忆治理协议、三层分层与宿主 Hook 自动注入，不应绑死单一云数据库厂商',
        '- 触发词：数据库、存储、supabase、postgres、sqlite',
      ].join('\n'),
      triggers: '数据库、存储、supabase、postgres、sqlite',
      scope: 'global',
      status: 'active',
      dead_reason: '',
      source_device: 'DEMO-PC:dev',
      source_ref: 'demo-seed',
      version: 1,
      updated_at: isoAgo(5),
    },
  ];

  const demoEvents = [
    {
      id: 'ev-claude-dev-demo0001-l12',
      device_id: 'DEMO-PC',
      account: 'dev',
      platform: 'claude',
      session_id: 'demo0001',
      title: '支付回调幂等键与签名校验实现',
      ts: isoAgo(1.5),
      role: 'turn',
      summary:
        '问: 给支付回调接口加上幂等键校验和 HMAC 签名验证 | 答: 已在 payment-webhook.js 中新增 idempotency_key 唯一索引校验与时间窗口防重放逻辑，单元测试 12/12 通过。',
      files_touched: 'payment-webhook.js, webhook.test.js',
      source_ref: 'claude(dev):demo-shop/demo0001.jsonl#L12',
    },
    {
      id: 'ev-workbuddy-dev-demo0002-l08',
      device_id: 'DEMO-PC',
      account: 'dev',
      platform: 'workbuddy',
      session_id: 'demo0002',
      title: '排查 Redis 连接池偶发超时',
      ts: isoAgo(6),
      role: 'turn',
      summary:
        '问: 压测时为什么 Redis 偶发 ETIMEDOUT？ | 答: 定位到连接池未开启 keepAlive 且 maxRetriesPerRequest 默认偏大，调整为 3 并复用单例客户端后 P99 延迟从 1.2s 降到 14ms。',
      files_touched: 'redis-client.js',
      source_ref: 'workbuddy(dev):demo-shop/demo0002.jsonl#L8',
    },
    {
      id: 'ev-antigravity-dev-demo0003-s4',
      device_id: 'DEMO-PC',
      account: 'dev',
      platform: 'antigravity',
      session_id: 'demo0003',
      title: '搭建跨Agent记忆系统本地控制台',
      ts: isoAgo(14),
      role: 'turn',
      summary:
        '问: 帮我给记忆系统做一个零依赖本地 Web 控制台 | 答: 已实现 ui/server.js 和 ui/index.html，支持切换 local/supabase/custom 存储后端、一键挂载多客户端 Hook 与实时简报预览。',
      files_touched: 'server.js, index.html',
      source_ref: 'AGY(dev):demo0003#step4',
    },
  ];

  await storage.upsertAnchors(demoAnchors);
  await storage.upsertEvents(demoEvents);

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'anchors.json'), JSON.stringify(demoAnchors, null, 2), 'utf8');
  fs.writeFileSync(path.join(cacheDir, 'events.json'), JSON.stringify(demoEvents, null, 2), 'utf8');

  execFileSync(process.execPath, [path.join(ROOT_DIR, 'cmem.js'), 'index'], {
    stdio: 'inherit',
    env: { ...process.env, CMEM_CACHE_DIR: cacheDir },
  });

  console.log('');
  console.log(`✅ 演示数据已就绪！共写入 ${demoAnchors.length} 条 L2 锚点 + ${demoEvents.length} 条跨Agent L0 线索。`);
  console.log('   试试这些命令体验：');
  console.log('   1) node cmem.js brief --platform=claude');
  console.log('   2) node cmem.js fast "升级 Docker 镜像"');
  console.log('   3) node cmem.js recall 支付 回调');
  console.log('   4) node ui/server.js  （打开本地可视化控制台）');
}

seed().catch((err) => {
  console.error('[demo-seed 失败]', err.message);
  process.exit(1);
});
