# agent-memory

Unified cross-agent memory for **Alma**, **Pi**, **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor** (plus read-only **Obelisk** federation):

- **L2 (Lossless SQLite + FTS5)**: Zero-LLM incremental archiving of raw conversations and tool calls (`archive.sqlite` + read-only Obelisk).
- **L0.5 (Recent Conversations)**: Zero-LLM reverse-chronological window of the ~40 most recent cross-agent sessions (user messages only, assistant replies discarded, long messages truncated to ~100 tokens, `||||`-separated), refreshed on every `archive` run.
- **L0/L1 (Offline Dreaming v3)**: Periodic holistic synthesis into Git-versioned `MEMORY.md` (evolving profile/decisions/72h state) and `INDEX.md` (topic/session directory).
- **L1 Recommender**: Fast side-model context injector (with automatic heuristic fallback) wired into Pi (`before_agent_start`), Alma (MCP `autoRetrieve`), Antigravity (`GEMINI.md` + MCP), and MCP clients (Claude Code, Codex CLI, Cursor).

## Quick Commands

```bash
agent-memory status
agent-memory archive         # Zero-LLM L2 ingest + Recent Conversations refresh + inject
agent-memory recent          # Refresh Recent Conversations (user-only window) + inject
agent-memory sync            # L2 archive + Recent Conversations + Dreaming v3 + target injection
agent-memory recommend --prompt "..."
agent-memory search "keyword"
agent-memory history
agent-memory rollback <commit>
```

## Standalone Quickstart (Node.js 24, Zero Dependencies)

`agent-memory` runs directly on **Node.js 24+** with no external npm packages:

```bash
git clone https://github.com/lynimbus/agent-memory.git
cd agent-memory

# Check status and paths
node bin/agent-memory.mjs status

# Optional: configure an OpenAI-compatible API key for Dreaming v3 / LLM Recommender
export AGENT_MEMORY_API_KEY="sk-..." # or OPENAI_API_KEY
```

### Connecting Clients with `install-targets`

Register the `agent-memory` MCP server in **Claude Code**, **Codex CLI**, or **Cursor** in one command (preserving all existing client settings and file permissions):

```bash
# Preview changes without modifying any files
node bin/agent-memory.mjs install-targets --target claude --dry-run

# Configure a single client (pass --mcp-cmd if agent-memory-mcp is not on PATH)
node bin/agent-memory.mjs install-targets --target claude --mcp-cmd /path/to/agent-memory-mcp
node bin/agent-memory.mjs install-targets --target codex --mcp-cmd /path/to/agent-memory-mcp
node bin/agent-memory.mjs install-targets --target cursor --mcp-cmd /path/to/agent-memory-mcp

# Configure multiple clients (repeatable or comma-separated)
node bin/agent-memory.mjs install-targets --target claude,codex,cursor
node bin/agent-memory.mjs install-targets --target claude --target cursor

# Auto-detect and configure only clients whose config directory already exists
node bin/agent-memory.mjs install-targets --detect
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

Then run `node bin/agent-memory.mjs inject`.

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

## Home Manager Example

Any OpenAI-compatible endpoint works (OpenAI, OpenRouter, Ollama, LiteLLM, Magpie, etc.):

```nix
programs.agent-memory = {
  enable = true;
  apiUrl = "https://api.openai.com/v1/chat/completions"; # or local gateway
  dreaming.model = "gpt-4o-mini";
  recommender.model = "gpt-4o-mini";

  # Optional: opt into Claude Code, Codex CLI, and Cursor integrations
  targets.claude.enable = true;
  targets.codex.enable = true;
  targets.cursor.enable = true;
};
```
