# agent-memory

Unified cross-agent memory for **Alma**, **Pi**, and **Antigravity** (plus read-only **Obelisk** federation):

- **L2 (Lossless SQLite + FTS5)**: Zero-LLM incremental archiving of raw conversations and tool calls (`archive.sqlite` + read-only Obelisk).
- **L0.5 (Recent Conversations)**: Zero-LLM reverse-chronological window of the ~40 most recent cross-agent sessions (user messages only, assistant replies discarded, long messages truncated to ~100 tokens, `||||`-separated), refreshed on every `archive` run.
- **L0/L1 (Offline Dreaming v3)**: Periodic holistic synthesis into Git-versioned `MEMORY.md` (evolving profile/decisions/72h state) and `INDEX.md` (topic/session directory).
- **L1 Recommender**: Fast side-model context injector (with automatic heuristic fallback) wired into Pi (`before_agent_start`), Alma (MCP `autoRetrieve`), and Antigravity (`GEMINI.md` + MCP).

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
