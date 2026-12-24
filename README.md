# agent-memory

Unified cross-agent memory for **Alma**, **Pi**, and **Antigravity** (plus read-only **Obelisk** federation):

- **L2 (Lossless SQLite + FTS5)**: Zero-LLM incremental archiving of raw conversations and tool calls (`archive.sqlite` + read-only Obelisk).
- **L0.5 (Recent Conversations)**: Zero-LLM reverse-chronological window of the ~40 most recent cross-agent sessions (user messages only, assistant replies discarded, long messages truncated to ~100 tokens, `||||`-separated), refreshed on every `archive` run.
- **L0/L1 (Offline Dreaming v3)**: Periodic holistic synthesis into Git-versioned `MEMORY.md` (evolving profile/decisions/72h state) and `INDEX.md` (topic/session directory).
- **L1 Recommender**: Fast side-model context injector (with automatic heuristic fallback) wired into Pi (`before_agent_start`), Alma (MCP `autoRetrieve`), and Antigravity (`GEMINI.md` + MCP).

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
agent-memory inject [--dry-run]             # Inject marker blocks into enabled target markdown files
agent-memory install-targets [--mcp-cmd CMD] [--cli-cmd CMD] [--pi-ext PATH] [--remove-legacy-alma-memory] [--dry-run]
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

## Home Manager Example

Any OpenAI-compatible endpoint works (OpenAI, OpenRouter, Ollama, LiteLLM, Magpie, etc.):

```nix
programs.agent-memory = {
  enable = true;
  apiUrl = "https://api.openai.com/v1/chat/completions"; # or local gateway
  dreaming.model = "gpt-4o-mini";
  recommender.model = "gpt-4o-mini";
};
```
