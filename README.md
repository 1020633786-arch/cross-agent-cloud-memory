# 跨Agent云端记忆系统 (Cross-Agent Cloud Memory)

> **面向 Agent（Harness）平台（如 DeepSeek Harness、Claude Code、Codex、Antigravity、Cursor、WorkBuddy 等）的自动化记忆流系统。**
> 核心是一条**自动采集脱敏 → 分层整理与门禁把关 → 干活前自动回流**的记忆闭环；同时因为与客户端解耦，顺理成章支持跨任意 Harness 平台共享记忆与可插拔存储后端。
> **仅开源给个人或非商业用途使用，禁止私自商业化（CC BY-NC-SA 4.0）。**
> 依赖 **Node.js 18+** 运行环境（零第三方 npm 依赖，项目内置一键环境检测与安装向导 `setup-env.cmd` / `docs/INSTALL-NODE.md`）；默认云端接入 **Supabase 免费库**，也支持不挂云端存本地或自定义其他第三方云端库。

---

## 为什么做这个项目？

用过多个 AI 编程工具的人几乎都遇到过这三个痛点：
1. **换客户端 / 开新窗口就失忆**：上午在 Claude Code 里定好的架构和踩过的坑，下午切到 Antigravity 或 WorkBuddy 又得从头讲一遍。
2. **纯靠 `MEMORY.md` 会越写越烂**：让 AI 自己随手追加 Markdown，几周后变成几千行垃圾堆——过时结论没淘汰、同类规则互相打架、Token 白白爆掉。
3. **不想把记忆绑死在某一家封闭云服务里**：核心应该是**记忆治理协议 + 宿主自动注入引擎**，底层用本地目录、网盘、Supabase 还是自建数据库，应该由你自己选。

---

## 系统架构与数据流

```text
+--------------------------------------------------------------------------+
|                        多 AI 客户端（宿主层）                              |
|    Claude Code       Antigravity       WorkBuddy / CodeBuddy      DSH    |
+---------+-----------------+---------------------+------------------+-----+
          |                 |                     |                  |
          | 开场注入 (SessionStart)               | 每轮召回 (PreInvocation / UserPromptSubmit)
          v                                       v
+------------------------------+      +------------------------------------+
| hooks/session-start-hook.js  |      |   hooks/prompt-recall-hook.js      |
| 拉取最新记忆生成紧凑开场简报   |      | 纯读本地 cache，中英分词 + 平滑 IDF |
| 断网自动降级缓存并标缓存时间   |      | 毫秒级精准召回 L0/L1/L2，防重防刷屏  |
+--------------+---------------+      +-----------------+------------------+
               |                                        |
               v                                        |
+-------------------------------------------------------+------------------+
|                       核心治理引擎（cmem.js · 零依赖）                     |
|  · L2 权威锚点（governance.js）：稳定 SHA1 ID · 严格写入门禁 · 冲突体检   |
|  · L1 磁盘索引（project-indexer.js）：扫描项目注释，防 AI 重造轮子        |
|  · L0 跨端流水（collector.js + sanitize.js）：水位线增量采集 + 密钥脱敏   |
+------------------------------------+-------------------------------------+
                                     |
                                     v
+--------------------------------------------------------------------------+
|                    可插拔存储适配层（lib/storage/）                        |
|  [local] 零配置本地 JSON  |  [supabase] 默认 Postgres+RLS  |  [custom] 自定义 |
+--------------------------------------------------------------------------+
```

---

## 核心特性

- **零第三方依赖**：纯 Node.js 原生模块实现 HTTP 代理穿透（自动读取环境变量与 Windows 注册表系统代理）、中文分词 + IDF 检索、本地 Web 控制台，下载解压直接跑，无需 `npm install`。
- **三层记忆分层（L0 / L1 / L2）**：
  - **L2 权威锚点**：偏好、环境、踩坑（`pitfall`）、架构决策（`decision`）、待办（`open`）。带稳定哈希 ID、版本号、修改前本地快照（`history`）。
  - **L1 磁盘项目索引**：零 API 成本扫描工作区文件头注释与标题，告诉 AI 哪些模块已经写好了。
  - **L0 跨端会话流水**：按水位线增量解析多客户端对话日志，上传前自动抹除 JWT、`sk-`、Bearer Token、私钥等敏感信息。
- **不靠模型自觉的双引擎注入**：
  - **开场简报（SessionStart）**：超 30 天未活跃的待办自动折叠、已完成但留有未解风险的自动保留风险提示。
  - **每轮自动召回（PreInvocation / UserPromptSubmit）**：毫秒级本地检索，短闲聊跳过、同会话防重复注入、严格 1050 字上限护栏。
- **拒绝垃圾记忆的写入门禁与体检**：
  - 缺必填字段、填「待补/TODO」空壳、标题超 60 字或塞正文，`cmem add` 当场拒绝写入。
  - `cmem audit` 自动揪出相似坑/疑似冲突；支持 `retire`（失效退出热区但保留历史）、`revive`（随时撤回）以及 `non_conflict`（标记互补分工）。
- **可插拔存储后端（默认云端为 Supabase 免费库，也可不挂云端存本地或自定义第三方库）**：
  - **`supabase`（默认云端推荐）**：作者日常自用与项目默认配置均为 Supabase 免费库；内置 PostgREST 适配器 + `sql/init.sql`（强制开启 RLS 行级安全锁，匿名请求 0 权限）。
  - **`local`（不挂云端 · 本地存储）**：免注册 10 秒体验；将 `storage.localDir` 指到 OneDrive / iCloud / Dropbox / Syncthing 文件夹即可免费多机同步。
  - **`custom`（自定义其他第三方云端库）**：参考 [lib/storage/custom-adapter.example.js](lib/storage/custom-adapter.example.js) 实现 8 个读写方法，即可无缝接入自建 PostgreSQL、MySQL、SQLite、Cloudflare D1 或任意 REST API。

---

## 3 分钟快速上手

### 0. 前置依赖：安装 Node.js 18+ 运行环境（已装可跳过）

本工具依赖 **Node.js 18 及以上**运行环境（无需 Python、Docker 或 `npm install`）。
- **Windows**：直接双击项目根目录自带的 **`setup-env.cmd`**，会自动检测环境，缺失时支持 `winget` 一键安装或直达国内高速镜像站。
- **macOS / Linux**：运行 `bash setup-env.sh` 或参考 [Node.js 运行环境安装指南 (docs/INSTALL-NODE.md)](docs/INSTALL-NODE.md)。

### 1. 零配置本地体验（10 秒跑通）

无需注册任何数据库，直接体验完整功能：

```bash
# 1. 初始化本地配置（默认 local 模式）
node cmem.js init

# 2. （可选）灌入一组干净的虚构开发演示数据
node templates/demo-seed.js

# 3. 体验开场简报、触发词查坑、跨Agent召回、体检
node cmem.js brief --platform=claude
node cmem.js fast "升级 Docker 镜像"
node cmem.js recall 支付 回调
node cmem.js audit
```

### 2. 启动本地 Web 控制台（一键挂载各 AI 客户端）

Windows 直接双击 `start-console.cmd`，或任意系统执行：

```bash
node ui/server.js
```

浏览器打开 `http://127.0.0.1:18910` 即可：
- 勾选已安装的 **Claude Code / Antigravity / WorkBuddy / DSH** 一键挂载双 Hook（修改前自动备份，支持一键无损回滚 + 子进程实跑验收）
- **其他任意平台（Codex / Cursor / OpenCode / Windsurf / Cline / 网页端等）**：本质上跨任何平台都可用，只是配置方式略有差异，详见 [多平台通用接入指南 (docs/PLATFORMS.md)](docs/PLATFORMS.md)
- 切换 `local` / `supabase` / `custom` 存储后端并测试连通性
- 开启后台每 5 分钟静默同步，实时预览开场简报与跨端记忆库

### 3. 切换到云端数据库（可选）

#### 方案 A：使用免费 Supabase（开箱即用）
1. 在 Supabase 新建项目，将 [sql/init.sql](sql/init.sql) 粘贴到 **SQL Editor** 执行（建表并自动加 RLS 锁）。
2. 在 Web 控制台「存储后端配置」或 `config.local.json` 中切换 `storage.type` 为 `"supabase"`，填入 `supabaseUrl` 和 `service_role` key。
3. 运行 `node cmem.js status` 验证连通后执行 `node cmem.js sync`。

#### 方案 B：使用你自己的数据库 / API
复制 [lib/storage/custom-adapter.example.js](lib/storage/custom-adapter.example.js) 为 `my-adapter.js`，实现 8 个标准方法后，在 `config.local.json` 中设置：

```json
{
  "storage": {
    "type": "custom",
    "adapterPath": "./my-adapter.js",
    "options": {
      "endpoint": "https://your-api.example.com/memory",
      "token": "your-token"
    }
  }
}
```

---

## 常用 CLI 命令速查

| 命令 | 作用 |
| --- | --- |
| `cmem status` | 检查存储后端、系统代理探测与本地缓存状态 |
| `cmem brief [--platform=claude] [--all]` | 生成开场统一记忆简报（`--all` 展开已收起项） |
| `cmem fast "<任务描述>"` | 触发词极速查坑（仅吐「教训」行，省 Token） |
| `cmem recall <关键词...> [--full]` | 同时检索 L1 项目模块 + L2 锚点 + L0 跨端历史 |
| `cmem add pitfall title="…" trigger="…" fact="…" lesson="…"` | 写入新坑（带严格写入门禁与查重提示） |
| `cmem add open title="…" next="…" [risk=…]` | 写入待办事项（缺下一步直接拦截） |
| `cmem add decision title="…" reason="…"` | 写入架构决策（强制记录理由） |
| `cmem update <id\|标题片段> status=已完成 risk=…` | 更新锚点并自动留修改前快照 |
| `cmem retire <id> reason="…"` / `cmem revive <id>` | 判定失效退出热区 / 撤回失效 |
| `cmem audit` | 体检冲突、重复、超期、待补空壳 |
| `cmem history [id]` | 查看锚点修改前历史快照 |
| `cmem sync` | 增量采集 L0 + 刷新 L1 索引 + 推送离线队列 + 拉取最新 |

---

## 目录结构

```text
cross-agent-cloud-memory/
├── cmem.js                    # CLI 主入口
├── cmem.cmd                   # Windows 快捷命令包装
├── start-console.cmd          # Windows Web 控制台启动器
├── config.example.json        # 配置文件模板
├── sql/init.sql               # PostgreSQL / Supabase 建表与 RLS 安全锁
├── lib/
│   ├── storage/               # 可插拔存储层 (local / supabase / custom 模板)
│   ├── governance.js          # 记忆治理内核 (ID / 门禁 / 折叠 / 体检 / 简报)
│   ├── collector.js           # L0 多客户端水位线增量采集器
│   ├── project-indexer.js     # L1 磁盘项目资产索引器
│   ├── sanitize.js            # 上传前密钥硬脱敏与隐私折叠管线
│   ├── net.js                 # 零依赖代理自适应 HTTP 客户端
│   └── deployer.js            # 多客户端一键挂载、验收与回滚引擎
├── hooks/                     # SessionStart & PreInvocation/UserPromptSubmit Hooks
├── ui/                        # 零依赖本地 Web 控制台
├── templates/                 # AGENTS.md 规则模板 & demo-seed.js 演示种子
├── scripts/pack-release.js    # GitHub Release 干净打包 + 隐私安全审计
├── docs/PLATFORMS.md          # 多平台通用接入配置速查表 (Codex/Cursor/OpenCode等)
└── docs/architecture-demo.html # 可交互架构与数据流动画演示页
```

## License（开源许可声明）

本项目遵循 **个人及非商业用途开源许可（CC BY-NC-SA 4.0）**：**仅开源给个人或非商业用途使用，禁止任何形式的私自商业化**（包括但不限于打包售卖、付费搬运、商业课程捆绑及闭源商业化集成）。详见根目录 [LICENSE](LICENSE)。
