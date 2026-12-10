# 多平台通用接入指南 (PLATFORMS.md)

**本质上，本系统跨任何 AI 平台都可以使用**——因为记忆治理内核（`cmem.js`）与存储后端（`lib/storage/`）和具体 AI 软件完全解耦，只是不同平台的触发/配置方式存在微小差异。

按接入自动化程度分为 3 类：

---

## 一、原生双 Hook 全自动接入（开场注入 + 每轮毫秒召回）

控制台（`node ui/server.js`）支持一键勾选挂载、自动备份与无损回滚：

| 平台 | 配置文件位置 | 触发机制 | 备注 |
| --- | --- | --- | --- |
| **Claude Code** | `~/.claude/settings.json` | `SessionStart` (`startup`/`compact`) + `UserPromptSubmit` | 控制台一键挂载，内置 9,800 字符截断保护 |
| **Antigravity** | `~/.gemini/config/plugins/cross-agent-cloud-memory/hooks.json` | `SessionStart` + `PreInvocation` | 控制台一键挂载，严格遵循 protojson `injectSteps` 格式 |
| **WorkBuddy / CodeBuddy** | `~/.codebuddy/settings.json` | `SessionStart` + `UserPromptSubmit` | 控制台一键挂载 |

---

## 二、规则文件 + CLI 接入（Codex / Cursor / OpenCode / Windsurf / Cline / DSH 等）

任何支持项目或全局系统指令文件（如 `AGENTS.md`、`CLAUDE.md`、`.cursor/rules/*.mdc`、`.windsurfrules`）且允许模型运行本地终端命令的 Agent，只需 2 步即可无缝共享同一份记忆库：

1. 将 [templates/AGENTS.memory.example.md](../templates/AGENTS.memory.example.md) 的内容复制到该平台的全局指令文件，并将 `{{CMEM_CMD}}` / `{{CMEM_JS}}` 替换为本机实际路径。
2. 如平台支持会话启动脚本或文件预载（如 **DSH**），执行一次：
   ```bash
   node /path/to/cmem.js brief --platform=dsh --out=/path/to/workspace/MEMORY-BRIEF.md
   ```
   后续每次 `cmem sync` / `add` / `update` / `retire` 都会自动保持最新；若平台支持启动 Hook，直接调用 `node /path/to/cmem.js brief --platform=<你的平台名>` 即可。

### 常见平台规则文件位置速查

| 平台 | 规则 / 指令文件 | 可选增强 |
| --- | --- | --- |
| **OpenAI Codex CLI** | `~/.codex/AGENTS.md` 或项目根 `AGENTS.md` | 提示模型开场执行 `cmem brief --platform=codex` |
| **Cursor** | `.cursor/rules/memory.mdc`（`alwaysApply: true`） | 结合终端工具调用 `cmem fast` / `recall` / `add` |
| **OpenCode** | 项目或全局 `AGENTS.md` | 如启用插件 Hook，可挂载 `cmem brief` |
| **Windsurf / Cline / Roo Code** | `.windsurfrules` / `.clinerules` | 通过终端工具读写 `cmem` |
| **DSH (DeepSeek Harness)** | `~/.dsh/AGENTS.md` + 工作区 `MEMORY-BRIEF.md` | 控制台一键生成与刷新 |

---

## 三、任意网页端 / 移动端 / 其他工具通用用法

对于无法直接运行本机命令的纯网页版对话（或手机端 App）：
- **开场带入上下文**：终端运行 `node cmem.js brief`（Windows 可直接管道进剪贴板：`node cmem.js brief | clip`，macOS：`node cmem.js brief | pbcopy`），粘贴给任意网页 AI 即可。
- **沉淀新经验回库**：聊完有价值的坑或决策，直接用 `cmem add` 写入唯一事实源，所有本地与云端 Agent 立刻同步。
