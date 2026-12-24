# agent-memory

Unified cross-agent memory for **Alma**, **Pi**, and **Antigravity** (plus read-only **Obelisk** federation):

- **L2 (Lossless SQLite + FTS5)**: Zero-LLM incremental archiving of raw conversations and tool calls (`archive.sqlite` + read-only Obelisk).
- **L0.5 (Recent Conversations)**: Zero-LLM reverse-chronological window of the ~40 most recent cross-agent sessions (user messages only, assistant replies discarded, long messages truncated to ~100 tokens, `||||`-separated), refreshed on every `archive` run.
- **L0/L1 (Offline Dreaming v3)**: Periodic holistic synthesis into Git-versioned `MEMORY.md` (evolving profile/decisions/72h state) and `INDEX.md` (topic/session directory).
- **L1 Recommender**: Fast side-model context injector (with automatic heuristic fallback) wired into Pi (`before_agent_start`), Alma (MCP `autoRetrieve`), and Antigravity (`GEMINI.md` + MCP).

## CLI Commands

Running `agent-memory` with no command defaults to `status`. Run `agent-memory --help` or `agent-memory help <command>` (or `<command> --help`) for built-in usage, and `agent-memory --version` / `-V` for the installed version.

### Global Options

All commands accept these flags before or after the subcommand:

- `--config <path>` — Path to `config.json` (overrides `AGENT_MEMORY_CONFIG` and default XDG path)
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
| `sql` | `agent-memory sql [statement...] [--sql <query>] [--target <local\|obelisk>]` | Run a read-only SQL query against the archive database (default `--target local`) |
| `inject` | `agent-memory inject [--dry-run]` | Inject `MEMORY.md`, `RECENT.md`, and explicit memories into configured targets |
| `install-targets` | `agent-memory install-targets [--mcp-cmd <cmd>] [--cli-cmd <cmd>] [--pi-ext <path>] [--dry-run] [--remove-legacy-alma-memory]` | Install MCP, Pi extension, and memory markers into configured agent targets |
| `uninstall-targets` | `agent-memory uninstall-targets [--dry-run]` | Remove `agent-memory` markers and integrations from configured agent targets |
| `history` | `agent-memory history [--limit <n>]` | Show Git commit history for `MEMORY.md` and `INDEX.md` (default `--limit 15`) |
| `rollback` | `agent-memory rollback <commit> [--commit <ref>] [--dry-run]` | Roll back `MEMORY.md` and `INDEX.md` to a previous commit and re-inject targets |
| `remember` | `agent-memory remember <content...> [--content <text>] [--category <name>] [--project <name>]` | Save an explicit memory and refresh targets |
| `forget` | `agent-memory forget [id-or-query...] [--id <id>] [--query <text>] [--category <name>] [--project <name>]` | Forget explicit memories by ID, query, category, or project and refresh targets |
| `list` | `agent-memory list [--category <name>] [--project <name>] [--status <active\|forgotten\|all>] [--limit <n>] [--offset <n>]` | List saved explicit memories (defaults: `--status active`, `--limit 100`, `--offset 0`) |
| `help` | `agent-memory help [command]` | Show top-level usage or detailed help for a specific command |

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
