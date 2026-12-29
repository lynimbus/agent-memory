# PRODUCT.md

## 1. 定位

`agent-memory` 是一个**本地优先、零外部依赖**的跨 Agent 统一长期记忆与可检索对话历史工具。它把分散在多个 AI 编程工具中的对话归档到单一本地 SQLite + FTS5 数据库，通过离线合成维护 Git 版本化的高层记忆，再按预算和相关性注入或暴露给各个 Agent。

## 2. 解决的核心问题

- **跨工具失忆**：切换 Alma、Pi、Antigravity、Claude Code、Codex CLI、Cursor 时，重复解释项目约定、环境约束与近期决策。
- **上下文膨胀**：把全量历史或长对话直接塞进 system prompt 会挤占上下文、触发宿主文件硬截断，甚至浪费大量 token。
- **可追溯性缺失**：纯摘要容易遗失细节或产生过期结论；需要保留可回滚的演化记录和可检索的原文证据。

## 3. 核心能力与支持范围

### 原生采集来源（`sources.*`，零 LLM 调用）

- **Alma**：`~/.config/alma/chat_threads.db`
- **Antigravity**：`~/.gemini/antigravity-cli/brain`
- **Claude Code**：`~/.claude/projects`（增量 JSONL）
- **Codex CLI**：`~/.codex/sessions`（增量 JSONL）
- **Cursor**：OS 默认 `Cursor/User` 存储（只读快照 SQLite）
- **Obelisk**（可选只读联邦）：`~/.obelisk/obelisk.sqlite`（同会话 ID 时本地采集优先）

### 集成目标（`targets.*`）

- 默认 `"auto"`（仅在宿主目录存在时启用）：**Alma**、**Pi**、**Antigravity**
- 默认 `false`（显式 opt-in 或 `--target`/`--detect` 按需启用）：**Claude Code**、**Codex CLI**、**Cursor**

### 主要工作流

1. **零 LLM 本地归档与搜索**（`archive`、`recent`、`search`、`sessions`、`turns`、`sql`）：无需 API Key 即可使用。
2. **显式置顶记忆**（`remember`、`edit`、`forget`、`unforget`、`list`）：高优先级人工结论，注入时最后才会被裁剪。
3. **离线 Dreaming v3 合成**（`dream`、`sync`、`history`、`rollback`）：定期整合近 72h 对话为 `MEMORY.md`（L0）与 `INDEX.md`（L1），并提交到本地 Git 仓库。
4. **按需 MCP 检索与 Pi 推荐**：提供 10 个 `memory_*` MCP 工具（含只读 SQL 与显式记忆 CRUD）及 Pi `/memory-recall` 侧边模型推荐（支持启发式回退）。
5. **只读自检与备份恢复**（`config`、`doctor`、`backup`、`restore`、`agent-memory-backup`）：默认只读诊断（`doctor --fix` 显式修复），支持本地快照与私有 Git 子目录热备份。

## 4. 产品边界（Non-Goals）

- **不强依赖云端 LLM 或外部记忆库**：没有 API Key 或 Obelisk 时，本地归档、近期窗口与检索功能必须完整可用。
- **不入侵上游 Agent 存储**：所有来源数据库均为只读或快照读取；注入目标文件时仅管理 `<!-- agent-memory:begin/end -->` 标记块，不覆盖用户手写内容或 `.mdc` frontmatter。
- **不做多设备实时同步或多人协作**：记忆数据归个人所有，备份仅通过私有 Git 仓库指定子目录完成（见 [SECURITY.md](SECURITY.md)）。
- **不做无上限提示词拼接**：所有常驻注入层都有显式字符或 UTF-8 字节上限，避免撑爆宿主上下文或静默截断高价值指针。
- **不托管密钥或具体地理位置**：不保存明文 API Key 至 `/nix/store` 或仓库；画像与记忆中不记录具体地理位置，仅保留时区（如 `UTC+8`）。
