# DESIGN.md

## 1. 分层记忆模型

`agent-memory` 采用分层结构，平衡常驻上下文成本与可检索深度：

| 层级 | 载体 | 内容与用途 | 生成方式 | 默认上限 |
| --- | --- | --- | --- | --- |
| **Explicit（置顶）** | `archive.sqlite` `explicit_memories` + `explicit_memories_fts` | 用户显式保存的稳定偏好、约束与决策，注入优先级最高 | CLI / MCP 手动 CRUD | `maxTotalChars: 3000`、`maxEntryChars: 500` |
| **L0** | `<dataDir>/memory/MEMORY.md` | 用户画像、稳定偏好、活跃项目决策与近 72h 滚动动态 | Dreaming v3（Git 版本化） | `maxMemoryChars: 2000` |
| **L1** | `<dataDir>/memory/INDEX.md` | 主题/项目目录、日期与 `session_id` 指针，便于下钻 L2 | Dreaming v3（Git 版本化） | `maxIndexChars: 1600` |
| **L0.5（Recent）** | `<dataDir>/RECENT.md` | 跨 Agent 仅用户发言的近期滚动窗口（过滤合成与派发模板消息） | `archive` / `recent` 零 LLM 刷新 | `maxSessions: 40`、`maxMsgsPerSession: 5`、`maxMsgChars: 220`、`maxTotalChars: 4500` |
| **L2** | `<dataDir>/archive.sqlite` | 完整会话与消息归档 + FTS5（`messages_fts` external-content + `unicode61`） | 增量采集器（零 LLM） | 无固定字符上限 |

### 注入顺序与裁剪策略

`src/targets.mjs` 中 `buildSharedMemoryBlockWithMeta()` 的渲染顺序为：

```text
Header（标题与使用说明） -> Explicit -> L0 (MEMORY.md) -> L1 (INDEX.md) -> Recent (RECENT.md, 仅 full profile)
```

`L1` 故意排在 `Recent` 之前，确保即使下游宿主发生尾部截断，高价值索引指针也能优先保留。

当内容超出目标的 `maxBytes`（扣除 `<!-- agent-memory:begin/end -->` 包装开销后）时，`fitSectionsToMaxBytes()` 按 **低优先级先裁剪/丢弃** 的顺序收敛到 UTF-8 字节预算内，并避免残留孤立 Markdown 标题：

```text
recent -> l0 -> l1 -> explicit
```

## 2. `targets.*` 分档注入（`profile`）与预算（`maxBytes`）

不同宿主对常驻指令文件的容量敏感度不同，因此采用分档注入策略：

| 目标 | 默认 `enable` | 默认 `profile` | 默认 `maxBytes` | 是否含 `RECENT.md` |
| --- | --- | --- | --- | --- |
| `alma` | `"auto"` | `"full"` | `12288` (12 KiB) | 是 |
| `pi` | `"auto"` | `"compact"` | `10240` (10 KiB) | 否 |
| `antigravity` | `"auto"` | `"compact"` | `10240` (10 KiB) | 否 |
| `claude` | `false` | `"compact"` | `10240` (10 KiB) | 否 |
| `codex` | `false` | `"compact"` | `10240` (10 KiB) | 否 |
| `cursor` | `false` | `"compact"` | `10240` (10 KiB) | 否 |

- `compact` 档省略 `RECENT.md` 正文并使用精简说明文案，引导 Agent 按需调用 MCP / CLI 查询 L2。
- `TARGET_HOST_SAFETY_BYTES.antigravity = 23500`：作为宿主文件总字节安全阈值，由 `agent-memory doctor` 校验，防止目标文件被宿主硬截断。
- `estimateTokens()` 使用区分 ASCII（~4 字符/token）与非 ASCII/CJK（~1.5 字符/token）的轻量估算，仅用于可观测性报告。

## 3. 技术栈与模块边界

- **运行时**：Node.js 24+，ESM（`.mjs`），零外部 npm 依赖；使用内置 `node:sqlite`（`DatabaseSync`）、`node:test`、`node:util`（`parseArgs`）与 `node:crypto`。
- **MCP 服务**：`src/mcp.mjs` 基于 JSON-RPC 2.0 stdio，零依赖提供 10 个工具：`memory_search`、`memory_sessions`、`memory_turns`、`memory_sql`、`memory_read`、`memory_save`、`memory_edit`、`memory_forget`、`memory_restore`、`memory_list`；只读工具标注 `readOnlyHint: true`。
- **推荐器**：`src/recommender.mjs` 支持 `auto | llm | heuristic | off`，默认继承顶层 `language`，超时（默认 `4500ms`）或无 Key 时自动回退到本地启发式排序。
- **Pi 扩展**：`extensions/pi-agent-memory.ts` 通过 `systemPromptOptions.sections["recalled_memory"]` 注入最多 3 条相关片段，带失败冷却、状态栏提示和 `/memory-recall` 命令。
- **打包与调度**：Nix Flake（`default.nix`、`flake.nix`）提供 `agent-memory`、`agent-memory-backup` 与 `homeManagerModules.default`；Linux 使用 `systemd.user` timers，macOS 使用 `launchd.agents`。
- **热备份**：`pkgs/agent-memory-backup/agent-memory-backup.sh`（Bash）配合 `sqlite3 .backup` + `VACUUM` + `PRAGMA quick_check` + `zstd` + `git bundle` + `git sparse-checkout`。

### 配置与语言优先级

```text
CLI 参数（--config / --language） > AGENT_MEMORY_* 环境变量 > config.json > DEFAULT_CONFIG（API URL/Key 兜底读 OPENAI_*）
```

## 4. 噪声清洗与去重

- `src/message-clean.mjs` 在采集与 `RECENT.md` 构建阶段剥离系统包裹标签、历史 `agent-memory` marker 与 `<private>...</private>` 块。
- `isNoiseSession()` 过滤标题生成、cron 等噪声会话；`isSyntheticUserMessage()` 与 `isDispatchTemplateMessage()` 过滤后台回调和派发模板消息，使 `RECENT.md` 仅保留真实用户发言。
- `canonicalSessionKey()` 对跨源会话 ID（如 `agy:<uuid>` 与 `antigravity-cli:<uuid>`）归一化去重；同会话 ID 时本地采集优先于只读 Obelisk 联邦。

## 5. 扩展方式

- **新增采集来源**：在 `src/config.mjs` 增加 `sources.<name>` 默认项 → 在 `src/collectors.mjs` 实现增量读取并映射为统一 session/message 结构 → 在 `src/store/source-filter.mjs` 与 `modules/home-manager.nix` 注册 → 在 `test/collectors.test.mjs` 补充单测。
- **新增注入目标**：在 `src/config.mjs`（默认 `enable` / `profile` / `maxBytes`）、`src/target-readiness.mjs`（目录探测与 `KNOWN_TARGETS`）、`src/targets.mjs`（`DEFAULT_TARGET_PROFILES` / `DEFAULT_TARGET_MAX_BYTES` / marker 与 MCP 读写逻辑）及 `modules/home-manager.nix` 中对称注册 → 在 `test/targets.test.mjs` 与 `test/packaging.test.mjs` 补充断言。
- **新增 CLI 子命令 / MCP 工具**：分别在 `src/cli.mjs` `COMMAND_REGISTRY` 与 `src/mcp.mjs` `MCP_TOOLS` 注册，必要时补充 `src/query-format.mjs` TTY 格式化、`src/i18n.mjs` 文案与 `test/cli.test.mjs` / `test/mcp.test.mjs`。
