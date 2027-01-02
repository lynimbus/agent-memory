import { parseArgs } from "node:util";

import { SERVER_INFO } from "./meta.mjs";

export const CLI_NAME = SERVER_INFO.name;
export const CLI_VERSION = SERVER_INFO.version;

/**
 * Canonical order of operational subcommands (also used in unknown-command errors).
 */
export const COMMAND_ORDER = Object.freeze([
  "sync",
  "archive",
  "recent",
  "dream",
  "recommend",
  "search",
  "sessions",
  "turns",
  "sql",
  "inject",
  "install-targets",
  "uninstall-targets",
  "status",
  "history",
  "rollback",
  "remember",
  "edit",
  "forget",
  "unforget",
  "list",
  "config",
  "doctor",
  "backup",
  "restore",
  "lifelog",
]);

/**
 * Global flags accepted before or after any subcommand.
 */
export const GLOBAL_FLAGS = Object.freeze({
  config: Object.freeze({
    type: "string",
    valueLabel: "<path>",
    description: "Path to config.json (overrides default XDG/AGENT_MEMORY_CONFIG)",
  }),
  language: Object.freeze({
    type: "string",
    valueLabel: "<lang>",
    description: "Output language override for prompts and injected memory headers (e.g. zh, en, ja)",
  }),
  json: Object.freeze({
    type: "boolean",
    description: "Force JSON output on stdout (even in a TTY)",
  }),
  help: Object.freeze({
    type: "boolean",
    short: "h",
    description: "Show help message and exit",
  }),
  version: Object.freeze({
    type: "boolean",
    short: "V",
    description: "Show version and exit",
  }),
});

/**
 * Declarative registry for all operational CLI subcommands.
 * Flag types: "boolean" | "string" | "number"
 */
export const COMMAND_REGISTRY = Object.freeze({
  status: Object.freeze({
    summary: "Show configuration, readiness diagnostics, memory stats, and archive overview (default)",
    usage: "",
    flags: Object.freeze({}),
    examples: Object.freeze(["agent-memory", "agent-memory status --json"]),
  }),
  sync: Object.freeze({
    summary: "Run L2 archive, recent conversations, Dreaming v3 synthesis, and target injection",
    usage: "",
    flags: Object.freeze({
      full: Object.freeze({
        type: "boolean",
        description: "Re-ingest all source sessions from scratch",
      }),
      "archive-only": Object.freeze({
        type: "boolean",
        description: "Run archive, recent conversations, and target injection without dreaming",
      }),
      hours: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config dreaming.lookbackHours",
        description: "Dreaming lookback window in hours",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview dreaming synthesis without writing files or committing",
      }),
    }),
    examples: Object.freeze(["agent-memory sync", "agent-memory --dry-run sync --hours=48"]),
  }),
  archive: Object.freeze({
    summary: "Zero-LLM L2 ingest, Recent Conversations refresh, and target injection",
    usage: "",
    flags: Object.freeze({
      full: Object.freeze({
        type: "boolean",
        description: "Re-ingest all source sessions from scratch",
      }),
      "no-recent": Object.freeze({
        type: "boolean",
        description: "Skip refreshing Recent Conversations (RECENT.md)",
      }),
      "no-inject": Object.freeze({
        type: "boolean",
        description: "Skip injecting memory into configured agent targets",
      }),
    }),
    examples: Object.freeze(["agent-memory archive", "agent-memory archive --full --no-inject"]),
  }),
  recent: Object.freeze({
    summary: "Refresh the Recent Conversations (RECENT.md) window and inject targets",
    usage: "",
    flags: Object.freeze({
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview RECENT.md refresh without writing files or injecting",
      }),
      "no-inject": Object.freeze({
        type: "boolean",
        description: "Skip injecting memory into configured agent targets",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recentConversations.maxSessions",
        description: "Maximum number of recent sessions to include",
      }),
      "max-chars": Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recentConversations.maxMsgChars",
        description: "Maximum characters per user message",
      }),
      "max-total-chars": Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recentConversations.maxTotalChars",
        description: "Maximum total characters in RECENT.md",
      }),
      "no-filter": Object.freeze({
        type: "boolean",
        description: "Disable noise filtering on user messages",
      }),
    }),
    examples: Object.freeze(["agent-memory recent", "agent-memory recent --dry-run --limit=20"]),
  }),
  dream: Object.freeze({
    summary: "Run offline Dreaming v3 synthesis into MEMORY.md and INDEX.md",
    usage: "",
    flags: Object.freeze({
      hours: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config dreaming.lookbackHours",
        description: "Lookback window in hours",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview dreaming synthesis without writing files or committing",
      }),
    }),
    examples: Object.freeze(["agent-memory dream", "agent-memory dream --hours 24 --dry-run"]),
  }),
  recommend: Object.freeze({
    summary: "Recommend relevant memories for a prompt",
    usage: "[prompt...]",
    flags: Object.freeze({
      prompt: Object.freeze({
        type: "string",
        valueLabel: "<text>",
        description: "Prompt text to match (overrides positional prompt)",
      }),
      cwd: Object.freeze({
        type: "string",
        valueLabel: "<path>",
        description: "Working directory hint for context recommendation",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter recommendations to a project path or name",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recommender.maxSelected",
        description: "Maximum number of memories to select",
      }),
      mode: Object.freeze({
        type: "string",
        valueLabel: "<mode>",
        defaultLabel: "config recommender.mode",
        description: "Recommender mode (auto, llm, heuristic)",
      }),
      neighbors: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recommender.neighborTurns",
        description: "Adjacent turns (±N) to include around each matched conversation turn (0 disables)",
      }),
      "neighbor-max-chars": Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recommender.neighborMaxChars",
        description: "Per-hit character budget for expanded neighbor context",
      }),
    }),
    examples: Object.freeze([
      'agent-memory recommend --prompt "redis sentinel setup"',
      'agent-memory recommend "nix flake" --mode=heuristic --limit=5',
    ]),
  }),
  search: Object.freeze({
    summary: "Search archived conversations and explicit memories",
    usage: "[query...]",
    flags: Object.freeze({
      query: Object.freeze({
        type: "string",
        valueLabel: "<text>",
        description: "Search query text (overrides positional query)",
      }),
      source: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by source (alma, pi, antigravity, claude, codex, cursor, obelisk, explicit)",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by project path or name",
      }),
      since: Object.freeze({
        type: "string",
        valueLabel: "<time>",
        description: "Filter messages on or after ISO timestamp or relative bound",
      }),
      until: Object.freeze({
        type: "string",
        valueLabel: "<time>",
        description: "Filter messages on or before ISO timestamp or relative bound",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "15",
        description: "Maximum number of search results",
      }),
      neighbors: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "0",
        description: "Adjacent turns (±N) to include around each matched conversation turn (0 disables)",
      }),
      "neighbor-max-chars": Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config recommender.neighborMaxChars",
        description: "Per-hit character budget for expanded neighbor context",
      }),
    }),
    examples: Object.freeze([
      'agent-memory search "keyword"',
      "agent-memory search --limit=5 --source=pi deployment",
    ]),
  }),
  sessions: Object.freeze({
    summary: "List archived conversation sessions",
    usage: "",
    flags: Object.freeze({
      source: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by source (alma, pi, antigravity, claude, codex, cursor, obelisk)",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by project path or name",
      }),
      since: Object.freeze({
        type: "string",
        valueLabel: "<time>",
        description: "Filter sessions on or after ISO timestamp or relative bound",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "25",
        description: "Maximum number of sessions to list",
      }),
    }),
    examples: Object.freeze(["agent-memory sessions", "agent-memory sessions --source=alma --limit=10"]),
  }),
  turns: Object.freeze({
    summary: "Read conversation turns for a session",
    usage: "<session_id>",
    flags: Object.freeze({
      session: Object.freeze({
        type: "string",
        valueLabel: "<id>",
        description: "Session ID to inspect (alternative to positional <session_id>)",
      }),
      message: Object.freeze({
        type: "string",
        valueLabel: "<id>",
        description: "Center turn window around a specific message ID",
      }),
      before: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "3",
        description: "Number of turns before --message",
      }),
      after: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "3",
        description: "Number of turns after --message",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "30",
        description: "Maximum number of turns to return",
      }),
      offset: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "0",
        description: "Pagination offset",
      }),
    }),
    examples: Object.freeze([
      "agent-memory turns <session_id>",
      "agent-memory turns <session_id> --message <msg_id> --before=5 --after=5",
    ]),
  }),
  sql: Object.freeze({
    summary: "Run a read-only SQL query against the archive database",
    usage: "[statement...]",
    flags: Object.freeze({
      sql: Object.freeze({
        type: "string",
        valueLabel: "<query>",
        description: "Read-only SQL statement (overrides positional statement)",
      }),
      target: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        defaultLabel: "local",
        description: "Target database (local, obelisk, or lifelog)",
      }),
    }),
    examples: Object.freeze([
      'agent-memory sql "SELECT count(*) FROM sessions"',
      'agent-memory sql --target=obelisk "SELECT count(*) FROM sessions"',
      'agent-memory sql --target=lifelog "SELECT date, asleep_minutes FROM sleep_sessions ORDER BY date DESC LIMIT 7"',
    ]),
  }),
  inject: Object.freeze({
    summary: "Inject MEMORY.md, RECENT.md, and explicit memories into configured or selected targets",
    usage: "",
    flags: Object.freeze({
      target: Object.freeze({
        type: "string",
        multiple: true,
        valueLabel: "<name>",
        description: "Target client(s) to inject (repeatable or comma-separated: alma, pi, antigravity, claude, codex, cursor)",
      }),
      detect: Object.freeze({
        type: "boolean",
        description: "Auto-detect and inject only targets whose config directory already exists",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview target file updates without writing",
      }),
      force: Object.freeze({
        type: "boolean",
        description: "Create and inject auto-mode targets even if their base directory does not exist yet",
      }),
    }),
    examples: Object.freeze([
      "agent-memory inject",
      "agent-memory inject --target claude,codex",
      "agent-memory inject --detect",
      "agent-memory inject --dry-run",
      "agent-memory inject --force",
    ]),
  }),
  "install-targets": Object.freeze({
    summary: "Register MCP servers and install the Pi extension (run 'agent-memory inject' for memory markers)",
    usage: "",
    flags: Object.freeze({
      "mcp-cmd": Object.freeze({
        type: "string",
        valueLabel: "<cmd>",
        defaultLabel: "agent-memory-mcp",
        description: "Command path for the MCP server binary",
      }),
      "pi-ext": Object.freeze({
        type: "string",
        valueLabel: "<path>",
        description: "Path to the Pi extension source file",
      }),
      target: Object.freeze({
        type: "string",
        multiple: true,
        valueLabel: "<name>",
        description: "Target client(s) to install (repeatable or comma-separated: alma, pi, antigravity, claude, codex, cursor)",
      }),
      detect: Object.freeze({
        type: "boolean",
        description: "Auto-detect and configure only targets whose config directory already exists",
      }),
      force: Object.freeze({
        type: "boolean",
        description: "Create auto-mode target configs even if their base directory does not exist yet",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview target installation without writing files",
      }),
      "remove-legacy-alma-memory": Object.freeze({
        type: "boolean",
        description: "Remove legacy Alma memory configuration",
      }),
    }),
    examples: Object.freeze([
      "agent-memory install-targets --dry-run",
      "agent-memory install-targets --target claude,codex,cursor --mcp-cmd /path/to/agent-memory-mcp",
      "agent-memory install-targets --detect",
    ]),
  }),
  "uninstall-targets": Object.freeze({
    summary: "Remove agent-memory markers and integrations from configured or selected agent targets",
    usage: "",
    flags: Object.freeze({
      target: Object.freeze({
        type: "string",
        multiple: true,
        valueLabel: "<name>",
        description: "Target client(s) to uninstall (repeatable or comma-separated: alma, pi, antigravity, claude, codex, cursor)",
      }),
      detect: Object.freeze({
        type: "boolean",
        description: "Auto-detect and uninstall only targets whose config directory already exists",
      }),
      all: Object.freeze({
        type: "boolean",
        description: "Uninstall managed markers and integrations across all known targets regardless of enable state",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview target removal without modifying files",
      }),
    }),
    examples: Object.freeze([
      "agent-memory uninstall-targets --dry-run",
      "agent-memory uninstall-targets --target claude,codex",
      "agent-memory uninstall-targets --detect",
      "agent-memory uninstall-targets --all",
    ]),
  }),
  history: Object.freeze({
    summary: "Show Git commit history for MEMORY.md and INDEX.md",
    usage: "",
    flags: Object.freeze({
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "15",
        description: "Maximum number of commits to show",
      }),
    }),
    examples: Object.freeze(["agent-memory history", "agent-memory history --limit=30"]),
  }),
  rollback: Object.freeze({
    summary: "Roll back MEMORY.md and INDEX.md to a previous commit and re-inject targets",
    usage: "<commit>",
    flags: Object.freeze({
      commit: Object.freeze({
        type: "string",
        valueLabel: "<ref>",
        description: "Git commit ref to restore (alternative to positional <commit>)",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview memory diff and affected targets without modifying disk",
      }),
    }),
    examples: Object.freeze(["agent-memory rollback HEAD~1 --dry-run", "agent-memory rollback <commit>"]),
  }),
  remember: Object.freeze({
    summary: "Save an explicit memory and refresh targets",
    usage: "<content...>",
    flags: Object.freeze({
      content: Object.freeze({
        type: "string",
        valueLabel: "<text>",
        description: "Explicit memory content (overrides positional text)",
      }),
      category: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Optional category label",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Optional project scope",
      }),
    }),
    examples: Object.freeze([
      'agent-memory remember "Use Nix flakes for reproducible dev shells" --category=tooling',
    ]),
  }),
  edit: Object.freeze({
    summary: "Edit an active explicit memory in place by ID and refresh targets",
    usage: "<id>",
    flags: Object.freeze({
      id: Object.freeze({
        type: "string",
        valueLabel: "<id>",
        description: "Explicit memory ID (e.g. mem_...) to edit (alternative to positional <id>)",
      }),
      content: Object.freeze({
        type: "string",
        valueLabel: "<text>",
        description: "Updated explicit memory content",
      }),
      category: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Updated category label (pass empty string to clear)",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Updated project scope (pass empty string to clear)",
      }),
      "clear-category": Object.freeze({
        type: "boolean",
        description: "Clear the memory's category metadata",
      }),
      "clear-project": Object.freeze({
        type: "boolean",
        description: "Clear the memory's project metadata",
      }),
      "expected-updated-at": Object.freeze({
        type: "string",
        valueLabel: "<iso>",
        description: "Optimistic concurrency check matching the current updated_at timestamp",
      }),
    }),
    examples: Object.freeze([
      'agent-memory edit mem_abc123def456 --content "Updated rule" --category convention',
      "agent-memory edit mem_abc123def456 --clear-project --expected-updated-at 2026-12-24T00:00:00.000Z",
    ]),
  }),
  forget: Object.freeze({
    summary: "Forget explicit memories by ID, query, category, or project and refresh targets",
    usage: "[id-or-query...]",
    flags: Object.freeze({
      id: Object.freeze({
        type: "string",
        valueLabel: "<id>",
        description: "Explicit memory ID (e.g. mem_...) to forget",
      }),
      query: Object.freeze({
        type: "string",
        valueLabel: "<text>",
        description: "Text query matching explicit memories to forget",
      }),
      category: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by category",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by project (exact path, basename, or child path)",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Preview matching active memories without modifying the database or target files",
      }),
    }),
    examples: Object.freeze([
      "agent-memory forget mem_abc123def456",
      'agent-memory forget "stale note" --dry-run',
      "agent-memory forget --category temp --dry-run",
      "agent-memory forget --project my-app --dry-run",
    ]),
  }),
  unforget: Object.freeze({
    summary: "Restore forgotten explicit memories by ID, query, category, or project and refresh targets",
    usage: "[id-or-query...]",
    flags: Object.freeze({
      id: Object.freeze({
        type: "string",
        valueLabel: "<id>",
        description: "Explicit memory ID (e.g. mem_...) to restore",
      }),
      query: Object.freeze({
        type: "string",
        valueLabel: "<text>",
        description: "Text query matching forgotten explicit memories to restore",
      }),
      category: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by category",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by project (exact path, basename, or child path)",
      }),
    }),
    examples: Object.freeze([
      "agent-memory unforget mem_abc123def456",
      'agent-memory unforget "stale note"',
      "agent-memory unforget --project my-app",
    ]),
  }),
  list: Object.freeze({
    summary: "List saved explicit memories",
    usage: "",
    flags: Object.freeze({
      category: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by category",
      }),
      project: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Filter by project (exact path, basename, or child path)",
      }),
      status: Object.freeze({
        type: "string",
        valueLabel: "<status>",
        defaultLabel: "active",
        description: "Filter by status (active, forgotten, all)",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "100",
        description: "Maximum number of explicit memories to list",
      }),
      offset: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "0",
        description: "Pagination offset",
      }),
    }),
    examples: Object.freeze(["agent-memory list", "agent-memory list --category=tooling --status=all"]),
  }),
  config: Object.freeze({
    summary: "Inspect effective resolved configuration (with API keys strictly redacted)",
    usage: "",
    flags: Object.freeze({}),
    examples: Object.freeze(["agent-memory config", "agent-memory config --json"]),
  }),
  doctor: Object.freeze({
    summary: "Run read-only environment, storage, source, and target health diagnostics (with opt-in --fix)",
    usage: "",
    flags: Object.freeze({
      "check-api": Object.freeze({
        type: "boolean",
        description: "Opt-in live HTTP reachability probe against apiUrl",
      }),
      fix: Object.freeze({
        type: "boolean",
        description: "Opt-in safe automatic repairs (create dataDir, clear stale locks, rebuild drifted FTS5, install missing enabled targets)",
      }),
    }),
    examples: Object.freeze([
      "agent-memory doctor",
      "agent-memory doctor --json",
      "agent-memory doctor --check-api",
      "agent-memory doctor --fix",
    ]),
  }),
  backup: Object.freeze({
    summary: "Create, list, or inspect verified local snapshots (SQLite, Markdown, and Git history)",
    usage: "[run|list|status]",
    flags: Object.freeze({
      out: Object.freeze({
        type: "string",
        valueLabel: "<dir>",
        defaultLabel: "<dataDir>/backups",
        description: "Directory where local backup snapshots are stored",
      }),
      keep: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "config backup.keep",
        description: "Maximum number of local snapshots to retain when running backup",
      }),
    }),
    examples: Object.freeze([
      "agent-memory backup run",
      "agent-memory backup run --out /path/to/backups --keep 5",
      "agent-memory backup list --json",
      "agent-memory backup status",
    ]),
  }),
  restore: Object.freeze({
    summary: "Validate and atomically restore a verified backup snapshot with pre-restore safety copy",
    usage: "<snapshot>",
    flags: Object.freeze({
      out: Object.freeze({
        type: "string",
        valueLabel: "<dir>",
        defaultLabel: "<dataDir>/backups",
        description: "Directory where local backup snapshots are resolved and pre-restore copies are stored",
      }),
      "dry-run": Object.freeze({
        type: "boolean",
        description: "Validate snapshot and preview planned changes without modifying disk state",
      }),
      force: Object.freeze({
        type: "boolean",
        description: "Allow restoring a manifest-less backup directory only",
      }),
      "no-inject": Object.freeze({
        type: "boolean",
        description: "Skip refreshing configured agent targets after restore",
      }),
    }),
    examples: Object.freeze([
      "agent-memory restore latest --dry-run",
      "agent-memory restore latest --out /path/to/backups",
      "agent-memory restore /path/to/backups/2026-12-24T12-00-00-000Z",
      "agent-memory restore 2026-12-24T12-00-00-000Z --no-inject",
    ]),
  }),
  lifelog: Object.freeze({
    summary: "Manage and query the isolated personal lifelog database (Xiaomi, Apple Health, desktop, browser)",
    usage: "[status|sync|day|events|xiaomi-login|import-apple-health|desktop-watch|apple-health-server]",
    flags: Object.freeze({
      date: Object.freeze({
        type: "string",
        valueLabel: "<YYYY-MM-DD>",
        description: "Calendar date for `lifelog day` (defaults to local today)",
      }),
      top: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "10",
        description: "Top N apps/domains for `lifelog day`",
      }),
      source: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Source filter for `lifelog sync` or `lifelog events` (xiaomi, apple_health, sleep, health, workouts, desktop, browser)",
      }),
      metric: Object.freeze({
        type: "string",
        valueLabel: "<name>",
        description: "Health metric filter for `lifelog events` (heart_rate, spo2, stress, hrv, steps, etc.)",
      }),
      from: Object.freeze({
        type: "string",
        valueLabel: "<time>",
        description: "Start date (YYYY-MM-DD) or ISO timestamp for `lifelog sync` or `lifelog events`",
      }),
      to: Object.freeze({
        type: "string",
        valueLabel: "<time>",
        description: "End date (YYYY-MM-DD) or ISO timestamp for `lifelog sync` or `lifelog events`",
      }),
      limit: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "100",
        description: "Maximum events returned by `lifelog events`",
      }),
      offset: Object.freeze({
        type: "number",
        valueLabel: "<n>",
        defaultLabel: "0",
        description: "Pagination offset for `lifelog events`",
      }),
      full: Object.freeze({
        type: "boolean",
        description: "Ignore watermarks and re-sync from configured startDate/full history",
      }),
      region: Object.freeze({
        type: "string",
        valueLabel: "<region>",
        defaultLabel: "cn",
        description: "Xiaomi cloud region for `lifelog xiaomi-login`",
      }),
      timeout: Object.freeze({
        type: "number",
        valueLabel: "<sec>",
        defaultLabel: "180",
        description: "QR login timeout in seconds for `lifelog xiaomi-login`",
      }),
      host: Object.freeze({
        type: "string",
        valueLabel: "<host>",
        defaultLabel: "127.0.0.1",
        description: "Listen host for `lifelog apple-health-server`",
      }),
      port: Object.freeze({
        type: "number",
        valueLabel: "<port>",
        defaultLabel: "18790",
        description: "Listen port for `lifelog apple-health-server`",
      }),
    }),
    examples: Object.freeze([
      "agent-memory lifelog status",
      "agent-memory lifelog sync xiaomi",
      "agent-memory lifelog day --date 2027-01-02",
      "agent-memory lifelog events --source desktop --from 2027-01-01",
      "agent-memory lifelog xiaomi-login",
      "agent-memory lifelog import-apple-health ~/Downloads/export.zip",
    ]),
  }),
});

function toParseArgsOptions(flagSpecs) {
  const options = {};
  for (const [name, spec] of Object.entries(flagSpecs)) {
    const entry = { type: spec.type === "boolean" ? "boolean" : "string" };
    if (spec.short) entry.short = spec.short;
    if (spec.multiple) entry.multiple = true;
    options[name] = entry;
  }
  return options;
}

const ALL_KNOWN_FLAG_SPECS = (() => {
  const merged = { ...GLOBAL_FLAGS };
  for (const cmdSpec of Object.values(COMMAND_REGISTRY)) {
    for (const [name, spec] of Object.entries(cmdSpec.flags)) {
      if (!Object.hasOwn(merged, name)) {
        merged[name] = spec;
      }
    }
  }
  return merged;
})();

const ALL_KNOWN_PARSE_OPTIONS = toParseArgsOptions(ALL_KNOWN_FLAG_SPECS);

function buildKnownFlagTokenSet(flagSpecs) {
  const tokens = new Set();
  for (const [name, spec] of Object.entries(flagSpecs)) {
    tokens.add(`--${name}`);
    if (spec.short) tokens.add(`-${spec.short}`);
  }
  return tokens;
}

function unknownCommandError(cmd) {
  return new Error(`Unknown command: ${cmd}. Use: ${COMMAND_ORDER.join(" | ")}`);
}

function formatFlagLine(name, spec) {
  const shortPart = spec.short ? `-${spec.short}, ` : "    ";
  const valuePart = spec.type === "boolean" ? "" : ` ${spec.valueLabel || "<value>"}`;
  const left = `  ${shortPart}--${name}${valuePart}`;
  const defaultSuffix = spec.defaultLabel ? ` (default: ${spec.defaultLabel})` : "";
  const pad = Math.max(2, 32 - left.length);
  return `${left}${" ".repeat(pad)}${spec.description}${defaultSuffix}`;
}

export function formatTopLevelHelp() {
  const lines = [
    `Usage: ${CLI_NAME} [options] [command] [args]`,
    "",
    "Unified cross-agent memory CLI. Running with no command defaults to 'status'.",
    "",
    "Commands:",
  ];

  for (const name of COMMAND_ORDER) {
    const spec = COMMAND_REGISTRY[name];
    const pad = Math.max(2, 20 - name.length);
    lines.push(`  ${name}${" ".repeat(pad)}${spec.summary}`);
  }
  lines.push(`  help${" ".repeat(16)}Show top-level usage or help for a specific command`);

  lines.push("", "Global Options:");
  for (const [name, spec] of Object.entries(GLOBAL_FLAGS)) {
    lines.push(formatFlagLine(name, spec));
  }

  lines.push(
    "",
    `Run '${CLI_NAME} help <command>' or '${CLI_NAME} <command> --help' for command-specific options.`,
    "",
  );
  return lines.join("\n");
}

export function formatCommandHelp(cmd) {
  if (!Object.hasOwn(COMMAND_REGISTRY, cmd)) {
    throw unknownCommandError(cmd);
  }
  const spec = COMMAND_REGISTRY[cmd];
  const usageSuffix = spec.usage ? ` ${spec.usage}` : "";
  const lines = [
    `Usage: ${CLI_NAME} ${cmd} [options]${usageSuffix}`,
    "",
    spec.summary,
  ];

  const flagEntries = Object.entries(spec.flags);
  if (flagEntries.length > 0) {
    lines.push("", "Options:");
    for (const [name, flagSpec] of flagEntries) {
      lines.push(formatFlagLine(name, flagSpec));
    }
  }

  lines.push("", "Global Options:");
  for (const [name, flagSpec] of Object.entries(GLOBAL_FLAGS)) {
    lines.push(formatFlagLine(name, flagSpec));
  }

  if (spec.examples && spec.examples.length > 0) {
    lines.push("", "Examples:");
    for (const ex of spec.examples) {
      lines.push(`  ${ex}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function extractMissingOptionName(err) {
  const msg = String(err?.message || "");
  const match = msg.match(/Option '(--[a-z0-9-]+|-[a-zA-Z])(?:\s|<|')/);
  return match ? match[1] : null;
}

function formatMissingOptionError(optName, cmd) {
  if (optName === "--config") {
    return new Error("--config requires a file path");
  }
  if (optName === "--language") {
    return new Error("--language requires a non-empty language code");
  }
  if (optName === "--project") {
    return new Error("--project requires a non-empty project path or name");
  }
  return new Error(`Option '${optName}' requires a value. Run '${CLI_NAME} help ${cmd}' for usage.`);
}

/**
 * Parse and validate CLI arguments using node:util parseArgs driven by COMMAND_REGISTRY.
 *
 * Returns one of:
 *   - { action: "help", text: string }
 *   - { action: "version", text: string }
 *   - { action: "run", cmd: string, positional: string[], flags: Record<string, any> }
 */
export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];

  // Pass 1: discover subcommand, help, or version without rejecting command-specific flags
  // and without letting boolean flags (like --dry-run) swallow a following subcommand.
  const discovery = parseArgs({
    args,
    options: ALL_KNOWN_PARSE_OPTIONS,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const firstPositional = discovery.positionals[0];

  // Handle `agent-memory help [command]`
  if (firstPositional === "help") {
    const target = discovery.positionals[1];
    if (!target || target === "help") {
      return { action: "help", text: formatTopLevelHelp() };
    }
    return { action: "help", text: formatCommandHelp(target) };
  }

  // Handle `--version` / `-V`
  if (discovery.values.version === true) {
    return { action: "version", text: `${CLI_NAME} ${CLI_VERSION}\n` };
  }

  // Handle `--help` / `-h` (top-level or per-command)
  if (discovery.values.help === true) {
    if (!firstPositional) {
      return { action: "help", text: formatTopLevelHelp() };
    }
    return { action: "help", text: formatCommandHelp(firstPositional) };
  }

  const cmd = firstPositional || "status";
  if (!Object.hasOwn(COMMAND_REGISTRY, cmd)) {
    throw unknownCommandError(cmd);
  }

  const cmdSpec = COMMAND_REGISTRY[cmd];
  const mergedFlagSpecs = { ...GLOBAL_FLAGS, ...cmdSpec.flags };
  const strictOptions = toParseArgsOptions(mergedFlagSpecs);
  const knownFlagTokens = buildKnownFlagTokenSet(mergedFlagSpecs);

  // Pass 2: strict parse against the resolved command's declared options + global options.
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: strictOptions,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (err) {
    if (err?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      const missingOpt = extractMissingOptionName(err);
      if (missingOpt) {
        throw formatMissingOptionError(missingOpt, cmd);
      }
      throw new Error(`${err.message}. Run '${CLI_NAME} help ${cmd}' for usage.`);
    }
    if (err?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw new Error(`${err.message} for command '${cmd}'. Run '${CLI_NAME} help ${cmd}' for usage.`);
    }
    throw new Error(`${err?.message || err}. Run '${CLI_NAME} help ${cmd}' for usage.`);
  }

  // Detect missing option values where a string/number flag consumed a following known flag
  // (e.g., `search redis --project --config cfg.json` or `status --config --json`).
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    const spec = mergedFlagSpecs[token.name];
    if (!spec || spec.type === "boolean") continue;
    if (token.inlineValue === false && typeof token.value === "string" && knownFlagTokens.has(token.value)) {
      if (token.name === "config") {
        throw new Error("--config requires a file path");
      }
      if (token.name === "language") {
        throw new Error("--language requires a non-empty language code");
      }
      if (token.name === "project") {
        throw new Error("--project requires a non-empty project path or name");
      }
      throw new Error(
        `Option '--${token.name}' requires a value (got '${token.value}'). Use '--${token.name}=${token.value}' to pass a literal value starting with '-'.`,
      );
    }
  }

  // Validate --config is non-empty when provided
  if (parsed.values.config !== undefined && !String(parsed.values.config).trim()) {
    throw new Error("--config requires a file path");
  }

  // Validate --language is non-empty when provided
  if (parsed.values.language !== undefined && !String(parsed.values.language).trim()) {
    throw new Error("--language requires a non-empty language code");
  }

  // Build validated flags object with strict numeric parsing
  const flags = {};
  for (const [name, rawValue] of Object.entries(parsed.values)) {
    const spec = mergedFlagSpecs[name];
    if (!spec) continue;
    if (spec.type === "number") {
      const trimmed = String(rawValue).trim();
      const num = Number(trimmed);
      if (!trimmed || !Number.isFinite(num)) {
        throw new Error(`Invalid value for --${name}: '${rawValue}' (expected a finite number)`);
      }
      flags[name] = num;
    } else {
      flags[name] = rawValue;
    }
  }

  const positional = firstPositional ? parsed.positionals.slice(1) : [];
  return { action: "run", cmd, positional, flags };
}
