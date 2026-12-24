# agent-memory

Shared long-term memory and searchable conversation history for **Alma**, **Pi**, and **Antigravity** (with optional read-only **Obelisk** federation).

`agent-memory` keeps your AI coding agents in sync by:

- **Archiving conversations locally** into a searchable SQLite + FTS5 database (`archive.sqlite`) with zero LLM calls.
- **Keeping a rolling recent-context window** (`RECENT.md`) of your latest user prompts across agents, refreshed on every `archive` run.
- **Synthesizing evolving long-term memory** into Git-versioned `MEMORY.md` and `INDEX.md` files (with full commit history and `rollback`).
- **Injecting relevant context automatically** via MCP (`agent-memory-mcp`), agent instruction files, and a fast side-model recommender with heuristic fallback.

## Prerequisites

- **Node.js 24+** (uses built-in `node:sqlite`)
- **Git** (used to version `MEMORY.md` and `INDEX.md` history)

## Installation

### Option 1: Nix / Home Manager (Linux & macOS)

Add this flake to your Home Manager configuration. On Linux (`x86_64-linux`, `aarch64-linux`), the module sets up `systemd.user` timers; on macOS (`aarch64-darwin`), it sets up native `launchd.agents`.

```nix
programs.agent-memory = {
  enable = true;
  apiUrl = "https://api.openai.com/v1/chat/completions"; # or OpenRouter, Ollama, LiteLLM, etc.
  apiKeyFile = "/run/secrets/openai-api-key"; # recommended cross-platform secret file
  dreaming.model = "gpt-4o-mini";
  recommender.model = "gpt-4o-mini";
};
```

> **macOS note:** Never put plaintext API keys in your Nix config (which would copy them into `/nix/store`). Use `apiKeyFile` on both Linux and macOS — `environmentFile` is Linux `systemd`-only.

### Option 2: Non-Nix (local checkout)

Clone the repository and run the CLI directly with Node 24+:

```bash
git clone https://github.com/lynimbus/agent-memory.git
cd agent-memory

# Optional: run without SQLite ExperimentalWarning noise
alias agent-memory='node --disable-warning=ExperimentalWarning /path/to/agent-memory/bin/agent-memory.mjs'
```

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
     "apiUrl": "https://api.openai.com/v1/chat/completions",
     "apiKeyFile": "~/.config/agent-memory/api-key",
     "dreaming": { "model": "gpt-4o-mini" },
     "recommender": { "model": "gpt-4o-mini" }
   }
   ```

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

Each target under `targets.{alma,pi,antigravity}.enable` (in `config.json` or Home Manager) accepts:

- `"auto"` *(default)* — install and inject only when the agent's base directory exists.
- `true` — always create and manage target files even if the agent directory does not exist yet.
- `false` — disable this target completely (also respected by `--force`).

## CLI Commands

Run `agent-memory --help` (or `-h` / `help`) for the full command list, and `agent-memory <command> --help` (or `agent-memory help <command>`) for command-specific flags.

### Core Workflow

```bash
agent-memory status                         # Show storage, models, archive, sources, and targets (default)
agent-memory archive [--full] [--no-recent] [--no-inject]
agent-memory recent [--limit N] [--max-chars N] [--max-total-chars N] [--no-filter] [--no-inject] [--dry-run]
agent-memory dream [--hours N] [--dry-run]  # Offline Dreaming v3 synthesis into Git-versioned MEMORY.md / INDEX.md
agent-memory sync [--full] [--archive-only] [--hours N] [--dry-run]
```

### Query & Recall

```bash
agent-memory recommend "prompt" [--cwd DIR] [--project PATH|NAME] [--limit N] [--mode auto|llm|heuristic|off]
agent-memory search "keyword" [--source NAME] [--project PATH|NAME] [--since DATE] [--until DATE] [--limit N]
agent-memory sessions [--source NAME] [--project PATH|NAME] [--since DATE] [--limit N]
agent-memory turns <session_id> [--message ID] [--before N] [--after N] [--limit N] [--offset N]
agent-memory sql "SELECT ..." [--target local|obelisk]
```

### Explicit Memory

```bash
agent-memory remember "Always run node --test" [--category NAME] [--project PATH|NAME]
agent-memory list [--status active|forgotten|all] [--category NAME] [--project PATH|NAME] [--limit N] [--offset N]
agent-memory forget <id_or_query> [--id ID] [--query TEXT] [--category NAME] [--project PATH|NAME]
```

### Target Integration

```bash
agent-memory inject [--force] [--dry-run]   # Inject marker blocks into detected/enabled target markdown files
agent-memory install-targets [--mcp-cmd CMD] [--cli-cmd CMD] [--pi-ext PATH] [--remove-legacy-alma-memory] [--force] [--dry-run]
agent-memory uninstall-targets [--dry-run]  # Remove marker blocks, MCP entries, and Pi extension
```

### History & Rollback

```bash
agent-memory history [--limit N]            # Show Git commit history of MEMORY.md and INDEX.md
agent-memory rollback <commit> [--dry-run]  # Restore a historical memory commit and re-inject targets
```

### Diagnostics, Configuration & Help

```bash
agent-memory config [--json]                # Inspect effective resolved config (API keys strictly redacted)
agent-memory doctor [--json] [--check-api]  # Read-only health check for runtime, storage, sources, and targets
agent-memory help [command]                 # Show global or per-command usage
```

### Global Flags

- `--config <path>`: Load configuration from an explicit `config.json` path (overrides `AGENT_MEMORY_CONFIG` and XDG defaults).
- `--json`: Force structured JSON output even in an interactive TTY (piped stdout is always JSON).
- `-h, --help`: Print usage text and exit `0` without loading config or running handlers.

## Troubleshooting (`config` & `doctor`)

Both `agent-memory config` and `agent-memory doctor` are strictly read-only (safe with Nix Home Manager read-only symlinks) and never print raw API keys or bearer tokens.

- Inspect active config paths, models, enabled sources/targets, warnings, and API key source:
  ```bash
  agent-memory config
  agent-memory config --json
  ```
- Diagnose missing API keys, unreadable source databases, broken MCP JSON, unmatched marker blocks, unwritable `dataDir`, or stale locks:
  ```bash
  agent-memory doctor
  agent-memory doctor --json
  agent-memory doctor --check-api           # Opt-in live HTTP reachability probe against apiUrl
  ```
  `doctor` exits with code `0` when all critical checks pass and `1` when any critical check fails, with copy-pasteable remediation commands for warnings and failures.

## Environment Variables

Precedence: CLI `--config` / explicit overrides > `AGENT_MEMORY_*` env vars > `config.json` > defaults (`OPENAI_*` used as fallback when API URL/key are unset).

| Variable | Description |
| --- | --- |
| `AGENT_MEMORY_CONFIG` | Path to `config.json` (defaults to `$XDG_CONFIG_HOME/agent-memory/config.json` or `~/.config/agent-memory/config.json`) |
| `AGENT_MEMORY_DATA_DIR` | State directory for `archive.sqlite` and `memory/` (defaults to `$XDG_STATE_HOME/agent-memory` or `~/.local/state/agent-memory`) |
| `AGENT_MEMORY_API_URL` | OpenAI-compatible chat completions endpoint (fallback: `$OPENAI_BASE_URL/chat/completions`) |
| `AGENT_MEMORY_API_KEY` | API bearer token (fallback: `OPENAI_API_KEY`) |
| `AGENT_MEMORY_API_KEY_FILE` | Runtime file containing the API bearer token |
| `AGENT_MEMORY_DREAM_MODEL` | Override `dreaming.model` |
| `AGENT_MEMORY_REC_MODEL` | Override `recommender.model` |
| `AGENT_MEMORY_EXCLUDED_PROJECTS` | Comma-separated project paths or glob patterns to exclude |
| `XDG_CONFIG_HOME` / `XDG_STATE_HOME` | XDG base directories used when explicit config/data paths are unset |
