# agent-memory

Shared long-term memory and searchable conversation history for **Alma**, **Pi**, **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor** (with optional read-only **Obelisk** federation).

`agent-memory` keeps your AI coding agents in sync by:

- **Archiving conversations locally** into a searchable SQLite + FTS5 database (`archive.sqlite`) with zero LLM calls via built-in incremental collectors for **Alma**, **Antigravity**, **Claude Code** (`~/.claude/projects`), **Codex CLI** (`~/.codex/sessions`), and **Cursor** (`state.vscdb` storage) — no external Obelisk database required (read-only **Obelisk** federation remains optional).
- **Keeping a rolling recent-context window** (`RECENT.md`) of your latest user prompts across agents, refreshed on every `archive` run.
- **Synthesizing evolving long-term memory** into Git-versioned `MEMORY.md` and `INDEX.md` files (with full commit history and `rollback`).
- **Injecting relevant context automatically** via MCP (`agent-memory-mcp`), agent instruction files, and a fast side-model recommender with heuristic fallback.

## Prerequisites

- **Node.js 24+** (uses built-in `node:sqlite`, zero external npm dependencies)
- **Git** (used to version `MEMORY.md` and `INDEX.md` history)

## Installation

### Option 1: Nix / Home Manager (Linux & macOS)

Add this flake to your Home Manager configuration. On Linux (`x86_64-linux`, `aarch64-linux`), the module sets up `systemd.user` timers; on macOS (`aarch64-darwin`), it sets up native `launchd.agents`.

```nix
programs.agent-memory = {
  enable = true;
  language = "en"; # default is "zh"; supports "zh", "en", or any BCP-47 tag (e.g. "ja", "fr")
  apiUrl = "https://api.openai.com/v1/chat/completions"; # or OpenRouter, Ollama, LiteLLM, etc.
  apiKeyFile = "/run/secrets/openai-api-key"; # recommended cross-platform secret file
  dreaming.model = "gpt-4o-mini";
  recommender.model = "gpt-4o-mini";

  # Optional: opt into Claude Code, Codex CLI, and Cursor integrations
  targets.claude.enable = true;
  targets.codex.enable = true;
  targets.cursor.enable = true;

  # Optional: configure local snapshot directory/retention and/or periodic Git hot backup
  backup = {
    enable = true;
    dir = "~/.local/state/agent-memory/backups"; # optional local `agent-memory backup` dir
    keep = 7; # optional max local snapshots to retain
    repo = "git@github.com:your-user/backup.git";
    subdir = "agent-memory"; # only this subdir is synced via sparse-checkout
    branch = "main";
    calendar = "daily";
  };
};
```

> **macOS note:** Never put plaintext API keys in your Nix config (which would copy them into `/nix/store`). Use `apiKeyFile` on both Linux and macOS — `environmentFile` is Linux `systemd`-only.

### Option 2: Standalone Quickstart (Non-Nix, Node.js 24, Zero Dependencies)

Clone the repository and run the CLI directly with Node 24+ (no `npm install` needed):

```bash
git clone https://github.com/lynimbus/agent-memory.git
cd agent-memory

# Optional: run without SQLite ExperimentalWarning noise
alias agent-memory='node --disable-warning=ExperimentalWarning /path/to/agent-memory/bin/agent-memory.mjs'

# Check status and paths
agent-memory status
```

> **Standalone MCP path resolution:** When you run `agent-memory install-targets` without `--mcp-cmd`, it checks whether `agent-memory-mcp` is executable on `PATH`; if not (as in a standalone alias-only setup), it automatically writes the resolved absolute path to the sibling `bin/agent-memory-mcp.mjs` into your target MCP configs.

## API Key Setup

Local archiving (`archive`), recent-window refreshes (`recent`), and keyword search (`search`) require **no API key**.

To enable LLM-powered memory synthesis (`dream` / `sync`) and LLM context recommendations, configure an OpenAI-compatible endpoint (`apiUrl`) and provide a key using one of these methods (recommended first):

1. **`apiKeyFile` (recommended, cross-platform):** Store your key in a `chmod 600` file (or via `sops-nix` / `agenix`) and point `~/.config/agent-memory/config.json` (or `programs.agent-memory.apiKeyFile`) to it:

   ```bash
   mkdir -p ~/.config/agent-memory
   printf '%s\n' "sk-..." > ~/.config/agent-memory/api-key
   chmod 600 ~/.config/agent-memory/api-key
   ```

   ```json
   {
     "language": "en",
     "apiUrl": "https://api.openai.com/v1/chat/completions",
     "apiKeyFile": "~/.config/agent-memory/api-key",
     "dreaming": { "model": "gpt-4o-mini" },
     "recommender": { "model": "gpt-4o-mini" }
   }
   ```

   > **Language default:** `"language"` defaults to `"zh"` (matching Home Manager). Set `"language": "en"` (or any BCP-47 tag such as `"ja"` or `"fr"`) once at the top level — `recommender.language` inherits `"language"` automatically unless explicitly overridden.

2. **Environment variables:** Export `AGENT_MEMORY_API_KEY` (or `AGENT_MEMORY_API_KEY_FILE`, or fallback `OPENAI_API_KEY`). On Linux Home Manager, you can also pass a `systemd` `environmentFile`.

## First-Run Workflow

1. **Connect installed agents:**

   ```bash
   agent-memory install-targets
   ```

   By default, each target uses `"auto"` mode: `agent-memory` only configures agents whose base directory already exists (`~/.config/alma`, `~/.pi/agent`, `~/.gemini`) and skips uninstalled agents cleanly without creating unused directories.

   To pre-create target configs before installing an agent, pass `--force`:

   ```bash
   agent-memory install-targets --force
   ```

2. **Archive existing conversations (zero LLM calls):**

   ```bash
   agent-memory archive
   ```

3. **Synthesize long-term memory and inject into detected agents:**

   ```bash
   agent-memory sync
   ```

4. **Check readiness and detected targets:**

   ```bash
   agent-memory status
   ```

## Target Auto-Detection Modes

Each target under `targets.{alma,pi,antigravity,claude,codex,cursor}.enable` (in `config.json` or Home Manager) accepts:

- `"auto"` *(default for `alma`, `pi`, `antigravity`)* — install and inject only when the agent's base directory exists.
- `true` — always create and manage target files even if the agent directory does not exist yet.
- `false` *(default for opt-in `claude`, `codex`, `cursor`)* — disable this target unless explicitly selected via `--target` or `--detect` (also respected by `--force`).

### Connecting Claude Code, Codex CLI, and Cursor

Register the `agent-memory` MCP server in **Claude Code**, **Codex CLI**, or **Cursor** in one command (preserving all existing client settings and file permissions):

```bash
# Preview changes without modifying any files
agent-memory install-targets --target claude --dry-run

# Configure a single client (auto-resolves bin/agent-memory-mcp.mjs if agent-memory-mcp is not on PATH; pass --mcp-cmd to override)
agent-memory install-targets --target claude
agent-memory install-targets --target codex
agent-memory install-targets --target cursor
agent-memory install-targets --target claude --mcp-cmd /path/to/agent-memory-mcp

# Configure multiple clients (repeatable or comma-separated)
agent-memory install-targets --target claude,codex,cursor
agent-memory install-targets --target claude --target cursor

# Auto-detect and configure only clients whose config directory already exists
agent-memory install-targets --detect
```

To also inject L0/L1 memory summaries (`MEMORY.md`, `RECENT.md`, `INDEX.md`) into `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or `~/.cursor/rules/agent-memory.mdc` inside `<!-- agent-memory:begin --> ... <!-- agent-memory:end -->` markers (preserving `.mdc` frontmatter and user-authored text), opt in via `~/.config/agent-memory/config.json`:

```json
{
  "targets": {
    "claude": { "enable": true, "injectPrompt": true },
    "codex": { "enable": true, "injectPrompt": true },
    "cursor": { "enable": true, "injectPrompt": true }
  }
}
```

Then run `agent-memory inject`. Or inject on demand without editing `config.json`:

```bash
agent-memory inject --target claude,codex
agent-memory inject --detect
```

To cleanly remove MCP entries and memory markers later (without editing `config.json`), use symmetric flags on `uninstall-targets`:

```bash
agent-memory uninstall-targets --target claude,codex
agent-memory uninstall-targets --detect
agent-memory uninstall-targets --all
```

### Native Local Archive Sources (No Obelisk Required)

`agent-memory archive` natively collects conversations from installed agents without requiring Obelisk:

- **Alma**: `~/.config/alma/chat_threads.db` (`sources.alma.dbPath`)
- **Antigravity**: `~/.gemini/antigravity-cli/brain` (`sources.antigravity.brainDir`)
- **Claude Code**: `~/.claude/projects` (`sources.claude.projectsDir`, incremental JSONL)
- **Codex CLI**: `~/.codex/sessions` (`sources.codex.sessionsDir`, incremental JSONL)
- **Cursor**: OS-default `Cursor/User` storage (`sources.cursor.storageDir`, read-only SQLite with WAL fingerprinting)
- **Obelisk** *(optional)*: `~/.obelisk/obelisk.sqlite` (`sources.obelisk.dbPath`, read-only federation; when local `claude:` or `codex:` sessions exist for the same conversation ID, local archive rows take precedence automatically)

## Manual MCP Configuration

If you prefer configuring MCP clients manually (replace `agent-memory-mcp` with an absolute wrapper path if it is not on your `PATH`):

### Claude Code (`~/.claude.json`)

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "agent-memory-mcp",
      "args": []
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.agent-memory]
command = "agent-memory-mcp"
args = []
```

### Cursor (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "agent-memory-mcp",
      "args": []
    }
  }
}
```

## Alma Live Lifelog Context Plugin (Optional)

`extensions/alma-lifelog-context/` provides an optional, zero-dependency Alma plugin (`lifelog-context`) that appends a concise 1-line `<lifelog-live>` summary (recent foreground activity, Top 3 clean browser domains when browser activity occurred in the last 30 minutes, deduplicated sleep, steps, and latest heart rate) via `chat.message.willSend` without modifying `systemPrompt` (preserving Prompt Cache).

It is **disabled by default** and can be enabled declaratively via Home Manager when `lifelog.enable = true`:

```nix
programs.agent-memory = {
  enable = true;
  lifelog = {
    enable = true;
    almaPlugin = {
      enable = true;                 # default: false
      includeBrowserDomains = true;  # default: true (clean domains only, no URLs/paths)
      throttleMinutes = 10;          # default: 10 (skip unchanged summary in same thread)
    };
  };
};
```

When enabled, Home Manager deploys `manifest.json`, `main.ts`, and `core.ts` into `<targets.alma.dir>/plugins/lifelog-context` (default `~/.config/alma/plugins/lifelog-context`) with `lifelogContext.dbPath` automatically set to `<dataDir>/lifelog.sqlite`. Inside Alma, use the composer status bar button (`Lifelog: ON/OFF`) or the `toggle` / `preview` commands to control it at runtime.

## Pi Extension (`/memory-recall`)

When installed via `agent-memory install-targets`, the Pi extension automatically injects up to 3 relevant memories into each substantive user turn without blocking on errors.

### Slash Commands

Use `/memory-recall` inside Pi to inspect recalled context, pause/resume recall for the current session, or recover from errors:

| Command | Description |
| --- | --- |
| `/memory-recall` or `/memory-recall status` | Show current recall state, recovery guidance (if any), and compact one-line summaries of the latest recalled memories |
| `/memory-recall last` | Display the full recalled context block injected on the previous turn (or confirm that none was injected) |
| `/memory-recall on` (alias: `enable`) | Resume automatic memory recall for this session |
| `/memory-recall off` (aliases: `disable`, `pause`) | Pause automatic memory recall for this session |
| `/memory-recall toggle` | Toggle automatic memory recall between paused and active |
| `/memory-recall reset` (alias: `retry`) | Clear error/cooldown state and retry memory recall on the next user turn |

### Status Bar Labels

The Pi status bar displays an `agent-memory` indicator reflecting the current recall state:

| Status Bar Label | Meaning |
| --- | --- |
| `memory: idle` | Extension is loaded and waiting for the next substantive user turn |
| `memory: ok` / `memory: ok (N)` | Recall succeeded (`N` memories injected on the last turn) |
| `memory: fallback` / `memory: fallback (N)` | Recall succeeded using local heuristic fallback instead of the LLM recommender |
| `memory: paused` | Recall was manually paused for this session via `/memory-recall off` or `/memory-recall toggle` |
| `memory: cooldown` | Recall is temporarily paused after consecutive failures and will retry automatically once cooldown ends |
| `memory: error` | Recall stopped due to a configuration or startup error (for example, a missing helper binary) |
| `memory: unsupported` | The current Pi host does not expose `systemPromptOptions.sections`, so memories cannot be injected |

### Quick Troubleshooting

- **Verify what was injected:** Run `/memory-recall status` for one-line summaries, or `/memory-recall last` to inspect the full recalled block from the previous turn.
- **Recover from `memory: error`:** Run `agent-memory install-targets` to refresh the Pi extension path, then run `/memory-recall reset` in Pi.
- **Recover from `memory: cooldown`:** Run `/memory-recall status` to see the error details, run `agent-memory doctor` to check local health, and run `/memory-recall reset` to retry immediately.
- **Investigate `memory: fallback`:** Run `/memory-recall status` to view the fallback reason, and verify API connectivity with `agent-memory doctor --check-api`.
- **Resolve `memory: unsupported`:** Update Pi to a version that exposes `systemPromptOptions.sections` to extensions.

## CLI Commands

Run `agent-memory --help` (or `-h` / `help`) for the full command list, `agent-memory <command> --help` (or `agent-memory help <command>`) for command-specific flags, and `agent-memory --version` / `-V` for the installed version.

```bash
agent-memory status                                              # Config, API key readiness, and detected sources/targets
agent-memory config [--json]                                     # Inspect effective resolved config (API keys strictly redacted)
agent-memory doctor [--json] [--check-api] [--fix]               # Health diagnostics (read-only by default; --fix for safe repairs)
agent-memory install-targets [--force] [--target ...] [--detect] # Register MCP servers and install Pi extension for detected or selected agents
agent-memory inject [--target ...] [--detect] [--dry-run]        # Inject memory markers into configured or selected agents
agent-memory uninstall-targets [--target ...] [--detect] [--all] # Remove managed markers, MCP entries, and Pi extension
agent-memory archive                       # Zero-LLM SQLite archive + Recent Conversations + inject
agent-memory recent                        # Refresh Recent Conversations (user-only window) + inject
agent-memory sync                          # Archive + Recent Conversations + Dreaming synthesis + inject
agent-memory dream                         # Run Dreaming synthesis + inject
agent-memory recommend --prompt "..."      # Preview context recommendations
agent-memory search "keyword"              # Search archived conversations
agent-memory remember "prefer pnpm"        # Save a pinned explicit memory
agent-memory edit <id> --content "..."     # Edit an active explicit memory in place
agent-memory list                          # List pinned explicit memories
agent-memory forget <id-or-query>          # Forget a pinned explicit memory
agent-memory unforget <id-or-query>        # Restore a forgotten explicit memory
agent-memory history                       # View Git history of MEMORY.md / INDEX.md
agent-memory rollback <commit>             # Roll back synthesized memory to a previous commit
agent-memory backup [run|list|status]      # Create, list, or inspect verified local snapshots
agent-memory restore <snapshot> [--dry-run] # Validate and atomically restore a local or Git backup snapshot
agent-memory lifelog [status|sync|day|events] # Manage and query the isolated personal lifelog database
```

## CLI Reference

Running `agent-memory` with no command defaults to `status`. Run `agent-memory --help` or `agent-memory help <command>` (or `<command> --help`) for built-in usage, and `agent-memory --version` / `-V` for the installed version.

### Global Options

All commands accept these flags before or after the subcommand:

- `--config <path>` — Path to `config.json` (overrides `AGENT_MEMORY_CONFIG` and default XDG path)
- `--language <lang>` — Output language override for prompts and injected memory headers (e.g. `zh`, `en`, `ja`; overrides `AGENT_MEMORY_LANGUAGE` and `config.json`)
- `--json` — Force JSON output on stdout even when running in an interactive TTY
- `-h, --help` — Show top-level or per-command help and exit
- `-V, --version` — Print the `agent-memory` version and exit

### Subcommands

| Command | Usage & Flags | Description |
| --- | --- | --- |
| `status` | `agent-memory [status]` | Show config/readiness diagnostics, memory stats, and archive overview (default) |
| `sync` | `agent-memory sync [--full] [--archive-only] [--hours <n>] [--dry-run]` | Run L2 archive, Recent Conversations, Dreaming v3 synthesis, and target injection |
| `archive` | `agent-memory archive [--full] [--no-recent] [--no-inject]` | Zero-LLM L2 ingest, Recent Conversations refresh, and target injection |
| `recent` | `agent-memory recent [--dry-run] [--no-inject] [--limit <n>] [--max-chars <n>] [--max-total-chars <n>] [--no-filter]` | Refresh the Recent Conversations (`RECENT.md`) window and inject targets |
| `dream` | `agent-memory dream [--hours <n>] [--dry-run]` | Run offline Dreaming v3 synthesis into `MEMORY.md` and `INDEX.md` |
| `recommend` | `agent-memory recommend [prompt...] [--prompt <text>] [--cwd <path>] [--project <name>] [--limit <n>] [--mode <mode>]` | Recommend relevant memories for a prompt (`mode`: `auto`, `llm`, `heuristic`) |
| `search` | `agent-memory search [query...] [--query <text>] [--source <name>] [--project <name>] [--since <time>] [--until <time>] [--limit <n>]` | Search archived conversations and explicit memories (default `--limit 15`) |
| `sessions` | `agent-memory sessions [--source <name>] [--project <name>] [--since <time>] [--limit <n>]` | List archived conversation sessions (default `--limit 25`) |
| `turns` | `agent-memory turns <session_id> [--session <id>] [--message <id>] [--before <n>] [--after <n>] [--limit <n>] [--offset <n>]` | Read conversation turns for a session (defaults: `--before 3`, `--after 3`, `--limit 30`, `--offset 0`) |
| `sql` | `agent-memory sql [statement...] [--sql <query>] [--target <local\|obelisk\|lifelog>]` | Run a read-only SQL query against the archive, Obelisk, or lifelog database (default `--target local`) |
| `inject` | `agent-memory inject [--target <name>] [--detect] [--dry-run] [--force]` | Inject `MEMORY.md`, `RECENT.md`, and explicit memories into configured or selected targets |
| `install-targets` | `agent-memory install-targets [--mcp-cmd <cmd>] [--pi-ext <path>] [--target <name>] [--detect] [--force] [--dry-run] [--remove-legacy-alma-memory]` | Register MCP servers and install the Pi extension for configured or selected targets (run `agent-memory inject` for memory markers) |
| `uninstall-targets` | `agent-memory uninstall-targets [--target <name>] [--detect] [--all] [--dry-run]` | Remove `agent-memory` markers and integrations from configured, selected, detected, or all agent targets |
| `history` | `agent-memory history [--limit <n>]` | Show Git commit history for `MEMORY.md` and `INDEX.md` (default `--limit 15`) |
| `rollback` | `agent-memory rollback <commit> [--commit <ref>] [--dry-run]` | Roll back `MEMORY.md` and `INDEX.md` to a previous commit and re-inject targets |
| `remember` | `agent-memory remember <content...> [--content <text>] [--category <name>] [--project <name>]` | Save an explicit memory and refresh targets |
| `edit` | `agent-memory edit <id> [--id <id>] [--content <text>] [--category <name>] [--project <name>] [--clear-category] [--clear-project] [--expected-updated-at <iso>]` | Edit an active explicit memory in place by ID and refresh targets |
| `forget` | `agent-memory forget [id-or-query...] [--id <id>] [--query <text>] [--category <name>] [--project <name>] [--dry-run]` | Forget explicit memories by ID, query, category, or project (exact path, basename, or child path), preview with `--dry-run`, and refresh targets |
| `unforget` | `agent-memory unforget [id-or-query...] [--id <id>] [--query <text>] [--category <name>] [--project <name>]` | Restore forgotten explicit memories by ID, query, category, or project (exact path, basename, or child path) and refresh targets |
| `list` | `agent-memory list [--category <name>] [--project <name>] [--status <active\|forgotten\|all>] [--limit <n>] [--offset <n>]` | List saved explicit memories with unified project matching (defaults: `--status active`, `--limit 100`, `--offset 0`) |
| `config` | `agent-memory config [--json]` | Inspect effective resolved configuration (with API keys strictly redacted) |
| `doctor` | `agent-memory doctor [--json] [--check-api] [--fix]` | Run environment, SQLite/FTS5, source, and target health diagnostics (read-only by default; `--fix` for safe repairs) |
| `backup` | `agent-memory backup [run\|list\|status] [--out <dir>] [--keep <n>]` | Create, list, or inspect verified local snapshots (SQLite, Markdown, and Git history) |
| `restore` | `agent-memory restore <snapshot> [--dry-run] [--force] [--no-inject]` | Validate and atomically restore a local snapshot or Home Manager Git backup directory (supports `archive.sqlite` and `archive.sqlite.zst`) |
| `lifelog` | `agent-memory lifelog [status\|sync\|day\|events\|xiaomi-login\|import-apple-health\|desktop-watch\|apple-health-server]` | Manage and query the isolated personal lifelog database (`<dataDir>/lifelog.sqlite`) |
| `help` | `agent-memory help [command]` | Show top-level usage or detailed help for a specific command |

## Troubleshooting (`config` & `doctor`)

Both `agent-memory config` and `agent-memory doctor` are strictly read-only by default (safe with Nix Home Manager read-only symlinks) and never print raw API keys or bearer tokens.

- Inspect active config paths, language, models, enabled sources/targets, warnings, and API key source:
  ```bash
  agent-memory config
  agent-memory config --json
  ```
- Diagnose SQLite `PRAGMA quick_check` / FTS5 drift, missing API keys, unreadable source databases, broken MCP JSON/TOML, unmanaged disabled targets, unmatched marker blocks, unwritable `dataDir`, or stale locks:
  ```bash
  agent-memory doctor
  agent-memory doctor --json
  agent-memory doctor --check-api           # Opt-in live HTTP reachability probe against apiUrl
  agent-memory doctor --fix                 # Opt-in safe repairs (create dataDir, clear stale locks, rebuild drifted FTS5, install missing enabled targets)
  ```
  `doctor` warns (instead of failing) when no API key is configured in offline local mode, and exits with code `0` when all critical checks pass and `1` when any critical check fails, with copy-pasteable remediation commands for warnings and failures.
- Clean up targets previously installed via `install-targets --target` or `--detect` even when disabled (`enable: false`) in `config.json`:
  ```bash
  agent-memory uninstall-targets --target claude,codex
  agent-memory uninstall-targets --all
  ```

## Environment Variables

Precedence: CLI `--config` / `--language` / explicit overrides > `AGENT_MEMORY_*` env vars > `config.json` > defaults (`OPENAI_*` used as fallback when API URL/key are unset).

| Variable | Description |
| --- | --- |
| `AGENT_MEMORY_CONFIG` | Path to `config.json` (defaults to `$XDG_CONFIG_HOME/agent-memory/config.json` or `~/.config/agent-memory/config.json`) |
| `AGENT_MEMORY_DATA_DIR` | State directory for `archive.sqlite` and `memory/` (defaults to `$XDG_STATE_HOME/agent-memory` or `~/.local/state/agent-memory`) |
| `AGENT_MEMORY_LANGUAGE` | Output language for prompts and injected memory headers (e.g. `zh`, `en`, `ja`) |
| `AGENT_MEMORY_API_URL` | OpenAI-compatible chat completions endpoint (fallback: `$OPENAI_BASE_URL/chat/completions`) |
| `AGENT_MEMORY_API_KEY` | API bearer token (fallback: `OPENAI_API_KEY`) |
| `AGENT_MEMORY_API_KEY_FILE` | Runtime file containing the API bearer token |
| `AGENT_MEMORY_DREAM_MODEL` | Override `dreaming.model` |
| `AGENT_MEMORY_REC_MODEL` | Override `recommender.model` |
| `AGENT_MEMORY_EXCLUDED_PROJECTS` | Comma-separated project paths or glob patterns to exclude |
| `XDG_CONFIG_HOME` / `XDG_STATE_HOME` | XDG base directories used when explicit config/data paths are unset |

## Backup & Restore

`agent-memory` supports both **local timestamped snapshots** (`agent-memory backup`) and **periodic Git hot backups** (`programs.agent-memory.backup` / `agent-memory-backup`). Both formats write a version 1 `manifest.json` with SHA-256 checksums and restore cleanly through the same `agent-memory restore` command.

### Local Snapshots (`agent-memory backup`)

Create, inspect, and prune crash-safe local snapshots on demand:

```bash
agent-memory backup run                          # Snapshot into <dataDir>/backups (or backup.dir)
agent-memory backup run --out ~/backups --keep 7 # Override directory and retention count
agent-memory backup list                         # List verified local snapshots
agent-memory backup status                       # Show backup directory, count, size, and retention
```

Configure defaults in `~/.config/agent-memory/config.json` (or declaratively in Home Manager via `programs.agent-memory.backup.dir` and `programs.agent-memory.backup.keep`):

```json
{
  "backup": {
    "dir": "~/.local/state/agent-memory/backups",
    "keep": 7
  }
}
```

### Home Manager Git Hot Backup (`programs.agent-memory.backup`)

Enable `programs.agent-memory.backup` in Home Manager (or run `agent-memory-backup` directly) to periodically back up, verify, and restore your memory store via a Git repository subdirectory:

- Uses single-pass `sqlite3` `VACUUM INTO` + `PRAGMA quick_check` + `zstd` compression to safely hot-backup `archive.sqlite` as `archive.sqlite.zst` (including active WAL entries) without copying live WAL/SHM files.
- Computes a scoped source fingerprint (metadata for `archive.sqlite`, `archive.sqlite-wal`, `RECENT.md`, `state.json`, synced files under `memory/`, and `memory/.git` refs, keyed to repo/branch/subdir/commit) before exporting, so unchanged runs exit immediately without running SQLite export, `zstd`, or `git bundle create`, and partial updates skip untouched artifacts.
- Syncs `memory/` (`MEMORY.md`, `INDEX.md`, excluding nested `.git` and lock/temp files), exports `memory.bundle` for Git history, copies `RECENT.md` and `state.json` (if present), and writes a version 1 `manifest.json` with byte sizes and SHA-256 checksums.
- Uses `git sparse-checkout` and `git add -A -- <subdir>` inside a reusable local cache (`~/.cache/agent-memory-backup`) guarded by `flock`, so sibling directories in a shared backup repo (e.g. `alma/`) are never touched.
- Bootstraps empty remote branches automatically, redacts embedded credentials from any logged URLs, and retries non-fast-forward pushes with automatic fetch + rebase.
- Home Manager hardening rejects embedded credentials in `programs.agent-memory.backup.repo`, sets `NoNewPrivileges = true` on Linux systemd units, and supports optional `programs.agent-memory.backup.launchd.standardOutPath` / `standardErrorPath` log paths on macOS.

```bash
agent-memory-backup --help                         # Show usage and environment/config options
agent-memory-backup --status                       # Print resolved config (with redacted repo URL) and directory status
agent-memory-backup --dry-run                      # Preview planned Git backup changes without committing or pushing
agent-memory-backup [backup]                       # Run an incremental Git backup (default when invoked with no arguments)
agent-memory-backup verify [--ref <commit>]        # Verify manifest checksums, symlinks, memory.bundle, and archive.sqlite.zst
agent-memory-backup restore --dry-run [--ref <c>]  # Preview a Git restore without modifying DATA_DIR
agent-memory-backup restore [--ref <commit>]       # Verify, save a pre-restore safety copy, restore atomically, and roll back on error
agent-memory-backup --config ~/.config/agent-memory-backup/config.env --status
```

### Restoring from Local or Git Backups (`agent-memory restore`)

`agent-memory restore` works identically for both local snapshots (`archive.sqlite`) and cloned Home Manager Git backup subdirectories (`archive.sqlite.zst`):

```bash
# Preview changes without modifying disk state
agent-memory restore latest --dry-run
agent-memory restore /path/to/backup-repo/agent-memory --dry-run

# Atomically restore (verifies manifest.json SHA-256 checksums, decompresses archive.sqlite.zst if present,
# runs PRAGMA quick_check, saves a -pre-restore safety copy, removes stale WAL/SHM sidecars, and refreshes targets)
agent-memory restore latest
agent-memory restore /path/to/backup-repo/agent-memory

# Skip target refresh, or restore a legacy manifest-less Git backup directory
agent-memory restore latest --no-inject
agent-memory restore /path/to/legacy-backup-subdir --force
```

## Personal Lifelog (Optional, Opt-In)

`agent-memory` includes an isolated, cross-platform personal lifelog subsystem stored in `<dataDir>/lifelog.sqlite` (physically separated from `archive.sqlite`, never mixed into chat L0/L1/L2 memory or prompt budgets). Works standalone with Node.js 24+ on **Linux, macOS, and Windows**, as well as via Home Manager (`programs.agent-memory.lifelog.*`). All four collectors default to `enable: false` and can be toggled independently:

- **Xiaomi Mi Fitness (CN/Global)** (`lifelog.xiaomi.enable`): CLI QR login (`agent-memory lifelog xiaomi-login`, renders an ANSI QR code directly in the terminal plus a login URL and temp PNG) + incremental sync of sleep stages, heart rate / resting / abnormal HR, SpO2, stress, HRV, steps/calories/stand, and workouts. Scan the Xiaomi Account (`sid=xiaomiio`) QR code with **Mi Home (米家) app**, **Xiaomi phone Settings → Xiaomi Account → Scan**, or **WeChat / a mobile browser** to open the link and confirm (do **not** use the Mi Fitness / 小米运动健康 app scanner, which only recognizes device-pairing codes). Credentials are stored at `~/.config/agent-memory/lifelog-xiaomi-auth.json` (`chmod 600`, outside `dataDir`, never backed up).
- **Apple Health / Apple Watch** (`lifelog.appleHealth.enable`): CLI offline import (`agent-memory lifelog import-apple-health <export.xml|export.zip|json>`) plus an optional Bearer-authenticated HTTP ingest server (`127.0.0.1:18790` by default, disabled by default) for Health Auto Export / iOS Shortcuts.
- **Cross-Platform Desktop Sessions** (`lifelog.desktop.enable`, `backend: "auto"`): Records foreground application durations and idle/locked intervals with **zero keystroke or mouse capture**:
  - **Linux Wayland (wlroots)** (`wayland-wlr`): Pure-Node Wayland client (`zwlr_foreign_toplevel_manager_v1` + `ext_idle_notifier_v1` + `loginctl`), covering Sway, Hyprland, Niri, River, LabWC, umbriel, etc., with `hyprctl`/`swaymsg`/`niri` CLI fallback.
  - **Linux KDE Plasma Wayland** (`kde-wayland`): Pure-Node Wayland client (`org_kde_plasma_window_management` + `ext_idle_notifier_v1` + `loginctl`).
  - **Linux GNOME Wayland** (`gnome-wayland`): Uses Window Calls D-Bus (`org.gnome.Shell.Extensions.Windows`) + `org.gnome.Mutter.IdleMonitor` + `loginctl`; if the Window Calls extension is not installed, gracefully degrades to active/idle/locked tracking without error spam.
  - **Linux X11** (`x11`): Standard EWMH (`xprop` / `xdotool`) + `xprintidle` / `loginctl`.
  - **macOS** (`macos`): Built-in JXA `osascript` + `ioreg` (`HIDIdleTime` & screen lock; grant Accessibility permission for window titles).
  - **Windows** (`windows`): Single persistent PowerShell Win32 P/Invoke process (`GetForegroundWindow` + `GetLastInputInfo`).
- **Cross-Platform Browser History** (`lifelog.browser.enable`): Read-only snapshot incremental sync across Linux, macOS, and Windows for Chrome, Chromium, Brave, Edge, Vivaldi, Arc, BrowserOS, Firefox, Zen, and macOS Safari (`History.db`, gracefully skipped with a Full Disk Access hint when permission is denied). Copies databases to a private temp dir before reading, strips URL query/fragment strings by default (`stripQuery: true`), and supports `excludeDomains`.

Check detected platform/backends with `agent-memory lifelog status`, query via CLI (`agent-memory lifelog sync | day | events`) or MCP (`memory_lifelog` with `view: "overview" | "day" | "events"`, and `memory_sql` with `target: "lifelog"`). `lifelog.sqlite` is backed up alongside `archive.sqlite` (`lifelog.backup: true` by default) while all credentials remain strictly excluded.

## Acknowledgments

`agent-memory` builds on ideas, protocols, and integration ecosystems from several open-source projects and communities:

- **[shenxianovo/Orisumi](https://github.com/shenxianovo/Orisumi)** — Inspiration for personal observability, self-describing raw-fact SQLite tables, and `day`/`events` Agent query patterns. All `lifelog` code in `agent-memory` is independently written from scratch.
- **[HUAYUE1024/mi-fitness-mcp-cn](https://github.com/HUAYUE1024/mi-fitness-mcp-cn)** — Protocol reference for Xiaomi Mi Fitness CN cloud QR authentication and health metric API schemas.
- **Obelisk** — Read-only federated conversation archive design and cross-agent session history inspiration.
- **Alma**, **Pi**, **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor** — The AI coding agent ecosystems that `agent-memory` collects from and injects memory into via MCP, instruction markers, and extensions.
- **Wayland (`wlr-foreign-toplevel-management`, `ext-idle-notify`, `org_kde_plasma_window_management`), EWMH/X11, macOS JXA/IOKit, and Win32 APIs** — Standard desktop protocols and OS APIs enabling low-overhead, zero-input-logging desktop session tracking across Linux, macOS, and Windows.
- **Offline Memory Synthesis ("Dreaming") & Bitter Lesson Retrieval** — Architectural inspiration for separating raw L2 SQLite/FTS5 evidence (`memory_sessions`, `memory_turns`, `memory_sql`) from Git-versioned L0/L1 summaries and rolling recent-context windows.
