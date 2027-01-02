# AGENTS.md

面向 AI Coding Agent 与维护者的仓库导航与开发约定。

## 1. 仓库地图

| 路径 | 职责 |
| --- | --- |
| `bin/agent-memory.mjs` | CLI 主入口（24 个子命令，`--config` / `--language` / `--json` / `--help` / `--version`） |
| `bin/agent-memory-mcp.mjs` | MCP JSON-RPC 2.0 stdio 服务入口（暴露 10 个 `memory_*` 工具与资源） |
| `src/config.mjs` | 配置加载、优先级合并、路径展开、项目匹配/排除、`isEnabled()` 与 `getTargetMode()` |
| `src/cli.mjs` | 声明式命令注册表 `COMMAND_REGISTRY` 与参数解析 |
| `src/collectors.mjs` | 原生增量采集器（Alma、Antigravity、Claude Code、Codex CLI、Cursor） |
| `src/store/` | L2 存储抽象（`sqlite.mjs` SQLite+FTS5、`obelisk.mjs` 可选只读联邦、`sql.mjs` 只读 SQL 校验、`source-filter.mjs`、`read-worker.mjs`、`index.mjs`） |
| `src/lifelog/` | 独立个人生活日志子模块（`store.mjs` `<dataDir>/lifelog.sqlite`、`xiaomi.mjs`、`apple-health.mjs`、`desktop.mjs`、`browser.mjs`、`index.mjs`、`format.mjs`） |
| `src/explicit.mjs` | 显式置顶记忆的渲染、字符预算检查与 CRUD 刷新 |
| `src/recent.mjs` | `RECENT.md` 滚动近期用户对话窗口（过滤合成消息与派发模板消息） |
| `src/dreaming.mjs` | Dreaming v3 离线合成、`MEMORY.md`/`INDEX.md` Git 版本化、`history` 与 `rollback` |
| `src/recommender.mjs` | 侧边模型推荐器与本地启发式回退 |
| `src/targets.mjs` | 目标注入（`profile`/`maxBytes` 分档预算、marker 块更新）、MCP 注册与 Pi 扩展安装 |
| `src/target-readiness.mjs` | 目标目录探测与就绪度检查 |
| `src/message-clean.mjs` | `<private>` 标签剥离、系统包裹/marker 清洗、噪声会话与派发模板过滤 |
| `src/mcp.mjs` | MCP 工具定义与请求分发 |
| `src/doctor.mjs` / `src/doctor-format.mjs` | 只读健康检查（SQLite/FTS5、预算、配置、目标、锁）与可选 `--fix` |
| `src/backup.mjs` / `src/backup-format.mjs` | 本地崩溃安全快照备份/恢复（`VACUUM INTO` + `manifest.json` SHA-256） |
| `src/i18n.mjs` | 多语言模板与提示词（默认 `"zh"`，支持任意 BCP-47 标签） |
| `extensions/pi-agent-memory.ts` | Pi 扩展（`/memory-recall`），通过 `systemPromptOptions.sections` 注入回忆片段 |
| `modules/home-manager.nix` | Home Manager 模块（Linux `systemd.user` / macOS `launchd.agents`） |
| `pkgs/agent-memory-backup/` | 独立热备份脚本（Bash + `sqlite3` + `zstd` + `git sparse-checkout`） |
| `default.nix` / `flake.nix` | Nix 打包、checks、devShell 与 Home Manager module 输出 |
| `test/*.test.mjs` | 按领域拆分的 `node:test` 单元测试（含 `test/helpers.mjs`） |
| `scripts/verify.sh` | 一键自验入口（语法/TS 校验、shellcheck、nixfmt/deadnix、单测、`nix flake check`） |

关联文档：[PRODUCT.md](PRODUCT.md)（定位与边界）、[DESIGN.md](DESIGN.md)（分层架构、预算与扩展）、[SECURITY.md](SECURITY.md)（隐私脱敏、密钥与备份边界）、[README.md](README.md)（安装与 CLI 使用说明）。

## 2. 开发约定

- **零外部依赖**：运行时仅使用 Node.js 24+ 内置模块（含 `node:sqlite` 与 `node:test`）和 `git`，保持 ESM（`.mjs`），不要引入外部 npm 依赖或 Python 脚本。
- **配置开关读取**：`recentConversations`/`recommender` 使用 `enabled`，`sources.*`/`targets.*` 使用 `enable`；读取开关统一走 `isEnabled()` / `getTargetMode()`，不要直接判断裸字段或随意破坏既有 `config.json` / Home Manager schema。
- **文件写入与权限**：写入用户状态、目标文件或备份前统一使用 `atomicWriteText()` / `safeChmodSync()`，目录 `0o700`、文件 `0o600`；更新目标规则文件时必须保留 `<!-- agent-memory:begin --> ... <!-- agent-memory:end -->` 之外的用户内容与 `.mdc` frontmatter。
- **配置与文档同步**：新增或修改配置默认值、目标选项或 CLI 行为时，同步检查 `src/config.mjs`、`modules/home-manager.nix`、`src/i18n.mjs`、`flake.nix`（`home-manager-eval` 断言）及对应测试。
- **隐私与脱敏**：遵循 [SECURITY.md](SECURITY.md)；测试样本、文档与代码中严禁出现真实 API Key/Token 或具体地理位置（仅保留时区如 `UTC+8`）。
- **测试隔离**：所有测试必须使用临时目录与隔离环境变量，严禁读写宿主机真实的 `~/.local/state/agent-memory`、`~/.config/agent-memory` 或已安装 Agent 的配置。`scripts/verify.sh` 会为 `node:test` 创建临时 `HOME` / `XDG_*` 并清空 `AGENT_MEMORY_*` / `OPENAI_*` 变量，避免宿主机真实目录（如 `~/.config/alma`、`~/.obelisk`）造成误报。

## 3. 验证与测试

执行包脚本优先使用 `bun`（或直接运行 Bash 脚本）：

```bash
# 完整自验（JS/TS 语法 + shellcheck + nixfmt/deadnix + 全量单测 + nix flake check）
bun run verify
# 或
./scripts/verify.sh

# 快速本地自验（跳过 nix flake check，适合高频迭代）
bun run verify:quick
# 或
./scripts/verify.sh --quick

# 按领域运行单测（见 package.json 的 test:*）
bun run test:targets
```

注：`scripts/verify.sh` 内部调用仓库实际运行时 `node`（24+，用于 `node:sqlite` 与 `node:test`）及 Nix 工具链（`nixfmt`、`deadnix`、`shellcheck`、`nix flake check`），不使用 `npm`/`yarn` 或 Python。

## 4. Git 与提交规范

- 仅在本地 `main` 保持线性历史，使用 Conventional Commits（如 `feat(targets): ...`、`fix(sync): ...`、`docs: ...`）。
- 未经明确要求，不要擅自 `git push`，也不要并发修改同一仓库。
- `nix flake check` 只读取已跟踪的 Git 文件；新增或修改 Nix/源码文件后，提交前需确认全量 `verify` 通过。
