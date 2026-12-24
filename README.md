# agent-memory

Shared long-term memory and searchable conversation history for **Alma**, **Pi**, **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor** (with optional read-only **Obelisk** federation).

`agent-memory` keeps your AI coding agents in sync by:

- **Archiving conversations locally** into a searchable SQLite + FTS5 database (`archive.sqlite`) with zero LLM calls.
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
  apiUrl = "https://api.openai.com/v1/chat/completions"; # or OpenRouter, Ollama, LiteLLM, etc.
  apiKeyFile = "/run/secrets/openai-api-key"; # recommended cross-platform secret file
  dreaming.model = "gpt-4o-mini";
  recommender.model = "gpt-4o-mini";

  # Optional: opt into Claude Code, Codex CLI, and Cursor integrations
  targets.claude.enable = true;
  targets.codex.enable = true;
  targets.cursor.enable = true;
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

Each target under `targets.{alma,pi,antigravity,claude,codex,cursor}.enable` (in `config.json` or Home Manager) accepts:

- `"auto"` *(default for `alma`, `pi`, `antigravity`)* — install and inject only when the agent's base directory exists.
- `true` — always create and manage target files even if the agent directory does not exist yet.
- `false` *(default for opt-in `claude`, `codex`, `cursor`)* — disable this target unless explicitly selected via `--target` or `--detect` (also respected by `--force`).

### Connecting Claude Code, Codex CLI, and Cursor

Register the `agent-memory` MCP server in **Claude Code**, **Codex CLI**, or **Cursor** in one command (preserving all existing client settings and file permissions):

```bash
# Preview changes without modifying any files
agent-memory install-targets --target claude --dry-run

# Configure a single client (pass --mcp-cmd if agent-memory-mcp is not on PATH)
agent-memory install-targets --target claude --mcp-cmd /path/to/agent-memory-mcp
agent-memory install-targets --target codex --mcp-cmd /path/to/agent-memory-mcp
agent-memory install-targets --target cursor --mcp-cmd /path/to/agent-memory-mcp

# Configure multiple clients (repeatable or comma-separated)
agent-memory install-targets --target claude,codex,cursor
agent-memory install-targets --target claude --target cursor

# Auto-detect and configure only clients whose config directory already exists
agent-memory install-targets --detect
```

To also inject L0/L1 memory summaries (`MEMORY.md`, `RECENT.md`, `INDEX.md`) into `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md` inside `<!-- agent-memory:begin --> ... <!-- agent-memory:end -->` markers, opt in via `~/.config/agent-memory/config.json`:

```json
{
  "targets": {
    "claude": { "enable": true, "injectPrompt": true },
    "codex": { "enable": true, "injectPrompt": true },
    "cursor": { "enable": true }
  }
}
```

Then run `agent-memory inject`.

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

## Quick Commands

```bash
agent-memory status                                              # Config, API key readiness, and detected sources/targets
agent-memory install-targets [--force] [--target ...] [--detect] # Connect detected or explicitly selected agents
agent-memory uninstall-targets                                   # Remove managed markers, MCP entries, and Pi extension
agent-memory archive                       # Zero-LLM SQLite archive + Recent Conversations + inject
agent-memory recent                        # Refresh Recent Conversations (user-only window) + inject
agent-memory sync                          # Archive + Recent Conversations + Dreaming synthesis + inject
agent-memory dream                         # Run Dreaming synthesis + inject
agent-memory recommend --prompt "..."      # Preview context recommendations
agent-memory search "keyword"              # Search archived conversations
agent-memory remember "prefer pnpm"        # Save a pinned explicit memory
agent-memory list                          # List pinned explicit memories
agent-memory forget <id-or-query>          # Forget a pinned explicit memory
agent-memory history                       # View Git history of MEMORY.md / INDEX.md
agent-memory rollback <commit>             # Roll back synthesized memory to a previous commit
```
