## 跨Agent云端记忆协议（AGENTS.md 规则片段）

- **唯一事实源与注入**：统一入口 `{{CMEM_CMD}}`（或 `node "{{CMEM_JS}}"`），支持 `local` / `supabase` / `custom` 可插拔存储后端。开场由宿主 `SessionStart` Hook 自动注入最新简报；每轮提问由 `PreInvocation` / `UserPromptSubmit` Hook 毫秒级召回 L0/L1/L2 相关上下文。开场已有简报时无需重复执行 `cmem brief`。
- **触发词先走 `cmem fast "<任务>"`**：遇到更新、重启、归档、批处理、目录变更、记忆写入、并发同步、机制结论等高风险操作，先跑 `cmem fast` 查看相关踩坑的「教训」行，没命中再动手。
- **严格写入门禁**：记录新坑前先跑 `cmem dup` 查重；执行 `cmem add pitfall|open|decision` 与 `cmem update` 时必须补齐必填项、禁用占位符、标题 ≤ 60 字且不夹带字段名，写完即同步唯一事实源（断网自动暂存本地队列，联网 `sync` 补传）。
- **冲突消解与生命周期**：平台/主题限定条目通过 `scope=<范围>` 隔离出默认热区；过时条目用 `cmem retire <id> reason="…"` 退出热区（`cmem revive` 可撤回）；`cmem audit` 发现疑似重复/冲突时，真冲突 retire 一条，互补分工用 `cmem update <id> non_conflict="对方标题"` 标明。
- **跨Agent历史检索**：在断言「无记录 / 不知道」前，先执行 `cmem recall <关键词>` 检索跨客户端历史线索与 L1 磁盘模块索引（默认截断，加 `--full` 看全文）。
