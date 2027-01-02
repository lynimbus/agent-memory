# SECURITY.md

## 1. 隐私脱敏与数据边界

- **`<private>` 标签剥离**：默认开启 `privacy.stripPrivateTags: true`（`src/message-clean.mjs`）。使用严格 $O(n)$ 线性扫描剥离大小写不敏感的 `<private>...</private>` 块（支持嵌套、多行、多个块及未闭合块至文末），避免正则回溯风险，并同步剥离历史 `<!-- agent-memory:begin/end -->` marker。
- **项目排除名单**：支持通过 `privacy.excludedProjects` 或环境变量 `AGENT_MEMORY_EXCLUDED_PROJECTS`（逗号分隔路径/glob）将敏感项目排除在归档、检索与合成之外。
- **地理位置隐私边界**：长期记忆（`MEMORY.md` / `INDEX.md` / 显式记忆）、画像、配置样例、文档与测试数据中**禁止记录具体地理位置**（如省份、城市、区县、街道、精确坐标或家庭住址），仅允许保留时区信息（例如 `UTC+8`）。
- **只读来源与只读 SQL**：来源数据库仅以只读或临时快照方式读取；MCP/CLI 的 `memory_sql` 通过 `src/store/sql.mjs` 限制为只读查询。

## 2. API Key 与凭据管理

- **禁止明文入库或入 `/nix/store`**：
  - 严禁将真实 API Key、Bearer Token 或私钥提交至 Git 仓库、测试样例或文档。
  - `modules/home-manager.nix` 已通过 `lib.mkRemovedOptionModule` 显式移除 `programs.agent-memory.apiKey`，防止明文密钥被序列化到全局可读的 `/nix/store`。
- **推荐凭据注入方式**（优先级从高到低）：
  1. `apiKeyFile`（推荐跨平台方案，文件权限 `chmod 600`，或由 `sops-nix` / `agenix` 运行时提供）
  2. `AGENT_MEMORY_API_KEY` / `AGENT_MEMORY_API_KEY_FILE`（Linux Home Manager 可配合 `systemd` `environmentFile`）
  3. `OPENAI_API_KEY`（兜底环境变量）
- **日志与诊断脱敏**：`agent-memory config` 与 `agent-memory doctor` 仅报告密钥来源标识（如 `config:apiKeyFile`、`env:AGENT_MEMORY_API_KEY`），严禁打印原始密钥或授权头。
- **最小文件权限**：状态目录（`<dataDir>`、`memory/`、锁与临时快照目录）强制 `0o700`，敏感文件（SQLite、`state.json`、`manifest.json` 等）强制 `0o600`；Linux `systemd.user` 服务与备份脚本统一设置 `umask 0077`，macOS `launchd` 备份代理设置 `Umask = 63`（`0o077`）。

## 3. 备份仓库边界

- **仅同步指定私有子目录**：`agent-memory-backup` 使用 `git sparse-checkout` 与 `git add -A -- <subdir>` 隔离同步范围；严格校验 `AGENT_MEMORY_BACKUP_SUBDIR`（拒绝空值、`.`、`..`、包含 `..` 或绝对路径 `/`），防止路径穿越或误触共享备份仓库中的兄弟目录。
- **备份内容白名单**：
  - `archive.sqlite.zst`（经 `sqlite3 .backup` + `VACUUM` + `PRAGMA quick_check` 校验后压缩）
  - `lifelog.sqlite.zst`（可选，独立个人生活日志库；默认随 `AGENT_MEMORY_BACKUP_LIFELOG=1` 备份，凭证文件永远不进入备份）
  - `memory/`（同步 `MEMORY.md`、`INDEX.md` 等，显式排除 `.git`、`*.lock`、`*.tmp`）
  - `memory.bundle`（便携式 Git 历史 bundle）
  - `RECENT.md`、`state.json`
  - **不包含** `config.json`、`apiKeyFile`、密钥文件（如 `lifelog-xiaomi-auth.json`、`tokenFile`）或 `*.sqlite-wal/-shm` 临时文件。
- **传输与并发安全**：备份脚本使用非交互式 SSH（`BatchMode=yes -o ConnectTimeout=15`）与 `flock` 文件锁防止并发冲突，并对非 fast-forward 冲突与鉴权/网络错误做明确分类（鉴权或网络错误直接失败，不盲目 rebase）。
- **仓库可见性**：远端备份仓库必须为**私有仓库**，严禁将本地对话归档或长期记忆推送到公开仓库。

## 4. 风险上报与本地检查

- 提交改动前运行 `bun run verify`（或 `./scripts/verify.sh`），确保语法、静态检查、单测与 Nix 构建校验通过。
- 若发现疑似密钥泄露或隐私内容误入 `MEMORY.md` / 备份仓库：立即轮换对应密钥，用 `agent-memory forget` / `rollback` 清理状态并核查 Git 历史。
