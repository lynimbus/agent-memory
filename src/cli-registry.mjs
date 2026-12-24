/**
 * Declarative CLI command registry and help formatter for agent-memory.
 * Zero external dependencies. Single source of truth for CLI subcommands,
 * positional arguments, flags, types, defaults, and boolean flag parsing.
 */

export const GLOBAL_FLAGS = Object.freeze([
  {
    name: "config",
    type: "string",
    valueName: "path",
    description: "Path to config.json (overrides AGENT_MEMORY_CONFIG and XDG default)",
  },
  {
    name: "json",
    type: "boolean",
    default: false,
    description: "Force JSON output even when stdout is an interactive TTY",
  },
  {
    name: "help",
    short: "h",
    type: "boolean",
    default: false,
    description: "Show help message and exit",
  },
]);

export const COMMAND_CATEGORIES = Object.freeze([
  { id: "core", title: "Core Workflow" },
  { id: "query", title: "Query & Recall" },
  { id: "explicit", title: "Explicit Memory" },
  { id: "targets", title: "Target Integration" },
  { id: "history", title: "History & Rollback" },
  { id: "diagnostics", title: "Diagnostics & Help" },
]);

export const COMMAND_REGISTRY = Object.freeze([
  {
    name: "status",
    category: "core",
    summary: "Show storage, model, archive, source, and target status (default command)",
    usage: "agent-memory [status] [options]",
    positionals: [],
    flags: [],
  },
  {
    name: "sync",
    category: "core",
    summary: "Run full pipeline: L2 archive + Recent Conversations + Dreaming v3 + target injection",
    usage: "agent-memory sync [options]",
    positionals: [],
    flags: [
      {
        name: "full",
        type: "boolean",
        default: false,
        description: "Re-scan all source conversations instead of incremental ingest",
      },
      {
        name: "archive-only",
        type: "boolean",
        default: false,
        description: "Skip Dreaming synthesis and run archive + recent + inject only",
      },
      {
        name: "hours",
        type: "number",
        valueName: "n",
        default: "config (72)",
        description: "Lookback window in hours for Dreaming synthesis",
      },
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Preview Dreaming output without committing memory or injecting targets",
      },
    ],
  },
  {
    name: "archive",
    category: "core",
    summary: "Zero-LLM L2 archive ingest + Recent Conversations refresh + target injection",
    usage: "agent-memory archive [options]",
    positionals: [],
    flags: [
      {
        name: "full",
        type: "boolean",
        default: false,
        description: "Re-scan all source conversations instead of incremental ingest",
      },
      {
        name: "no-recent",
        type: "boolean",
        default: false,
        description: "Skip refreshing RECENT.md after archive ingest",
      },
      {
        name: "no-inject",
        type: "boolean",
        default: false,
        description: "Skip injecting updated memory blocks into enabled target files",
      },
    ],
  },
  {
    name: "recent",
    category: "core",
    summary: "Refresh Recent Conversations (user-only window) and inject targets",
    usage: "agent-memory recent [options]",
    positionals: [],
    flags: [
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: "config (40)",
        description: "Maximum number of recent sessions to include",
      },
      {
        name: "max-chars",
        type: "number",
        valueName: "n",
        default: "config (220)",
        description: "Maximum characters per user message before truncation",
      },
      {
        name: "max-total-chars",
        type: "number",
        valueName: "n",
        default: "config (10000)",
        description: "Maximum total character budget for RECENT.md",
      },
      {
        name: "no-filter",
        type: "boolean",
        default: false,
        description: "Disable noise-session filtering",
      },
      {
        name: "no-inject",
        type: "boolean",
        default: false,
        description: "Skip injecting updated RECENT.md into target files",
      },
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Preview generated RECENT.md without writing files",
      },
    ],
  },
  {
    name: "dream",
    category: "core",
    summary: "Run offline Dreaming v3 synthesis into Git-versioned MEMORY.md and INDEX.md",
    usage: "agent-memory dream [options]",
    positionals: [],
    flags: [
      {
        name: "hours",
        type: "number",
        valueName: "n",
        default: "config (72)",
        description: "Lookback window in hours for recent conversations",
      },
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Synthesize and preview without writing files or committing to Git",
      },
    ],
  },
  {
    name: "recommend",
    category: "query",
    summary: "Recommend relevant historical context snippets for a user prompt",
    usage: "agent-memory recommend [prompt...] [options]",
    positionals: [
      {
        name: "prompt",
        required: false,
        variadic: true,
        description: "Prompt text to retrieve relevant context for (alternative to --prompt)",
      },
    ],
    flags: [
      {
        name: "prompt",
        type: "string",
        valueName: "text",
        description: "Prompt text to retrieve relevant context for",
      },
      {
        name: "cwd",
        type: "string",
        valueName: "dir",
        description: "Active working directory used for project-aware relevance boosting",
      },
      {
        name: "project",
        type: "string",
        valueName: "path|name",
        description: "Filter recommendations to a specific project path or basename",
      },
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: "config (3)",
        description: "Maximum number of context items to select",
      },
      {
        name: "mode",
        type: "string",
        valueName: "auto|llm|heuristic|off",
        default: "config (auto)",
        description: "Recommendation ranking mode",
      },
    ],
  },
  {
    name: "search",
    category: "query",
    summary: "Full-text search across L2 archive, Obelisk federation, and explicit memories",
    usage: "agent-memory search [query...] [options]",
    positionals: [
      {
        name: "query",
        required: false,
        variadic: true,
        description: "Search keywords (alternative to --query)",
      },
    ],
    flags: [
      {
        name: "query",
        type: "string",
        valueName: "text",
        description: "Search query text",
      },
      {
        name: "source",
        type: "string",
        valueName: "name",
        description: "Filter by source (e.g. alma, antigravity, pi, claude, codex, explicit)",
      },
      {
        name: "project",
        type: "string",
        valueName: "path|name",
        description: "Filter results to a specific project path or basename",
      },
      {
        name: "since",
        type: "string",
        valueName: "date",
        description: "Include messages on or after ISO date/timestamp (e.g. 2026-01-01)",
      },
      {
        name: "until",
        type: "string",
        valueName: "date",
        description: "Include messages on or before ISO date/timestamp (e.g. 2026-12-31)",
      },
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: 15,
        description: "Maximum number of search hits to return",
      },
    ],
  },
  {
    name: "sessions",
    category: "query",
    summary: "List archived sessions across local SQLite and federated Obelisk",
    usage: "agent-memory sessions [options]",
    positionals: [],
    flags: [
      {
        name: "source",
        type: "string",
        valueName: "name",
        description: "Filter sessions by source name",
      },
      {
        name: "project",
        type: "string",
        valueName: "path|name",
        description: "Filter sessions by project path or basename",
      },
      {
        name: "since",
        type: "string",
        valueName: "date",
        description: "Include sessions updated on or after ISO date/timestamp",
      },
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: 25,
        description: "Maximum number of sessions to return",
      },
    ],
  },
  {
    name: "turns",
    category: "query",
    summary: "Read verbatim conversation turns for a specific session",
    usage: "agent-memory turns <session_id> [options]",
    positionals: [
      {
        name: "session_id",
        required: true,
        variadic: false,
        description: "Session ID to inspect (alternative to --session)",
      },
    ],
    flags: [
      {
        name: "session",
        type: "string",
        valueName: "id",
        description: "Session ID to inspect",
      },
      {
        name: "message",
        type: "string",
        valueName: "id",
        description: "Center returned window around a specific message ID",
      },
      {
        name: "before",
        type: "number",
        valueName: "n",
        default: 3,
        description: "Number of turns to include before --message",
      },
      {
        name: "after",
        type: "number",
        valueName: "n",
        default: 3,
        description: "Number of turns to include after --message",
      },
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: 30,
        description: "Maximum number of turns to return",
      },
      {
        name: "offset",
        type: "number",
        valueName: "n",
        default: 0,
        description: "Number of turns to skip from the start of the session",
      },
    ],
  },
  {
    name: "sql",
    category: "query",
    summary: "Execute a read-only SQL query against local archive or Obelisk SQLite",
    usage: "agent-memory sql <sql...> [options]",
    positionals: [
      {
        name: "sql",
        required: true,
        variadic: true,
        description: "Read-only SELECT/WITH/EXPLAIN SQL statement (alternative to --sql)",
      },
    ],
    flags: [
      {
        name: "sql",
        type: "string",
        valueName: "query",
        description: "Read-only SQL statement to execute",
      },
      {
        name: "target",
        type: "string",
        valueName: "local|obelisk",
        default: "local",
        description: "Database target to query",
      },
    ],
  },
  {
    name: "remember",
    category: "explicit",
    summary: "Save a pinned explicit memory and refresh injected target files",
    usage: "agent-memory remember <content...> [options]",
    positionals: [
      {
        name: "content",
        required: true,
        variadic: true,
        description: "Explicit memory text to pin (alternative to --content)",
      },
    ],
    flags: [
      {
        name: "content",
        type: "string",
        valueName: "text",
        description: "Explicit memory text to pin",
      },
      {
        name: "category",
        type: "string",
        valueName: "name",
        description: "Optional category label (e.g. preference, constraint, decision)",
      },
      {
        name: "project",
        type: "string",
        valueName: "path|name",
        description: "Optional project scope for this memory",
      },
    ],
  },
  {
    name: "forget",
    category: "explicit",
    summary: "Forget explicit memories by ID, query, category, or project and refresh targets",
    usage: "agent-memory forget [id_or_query...] [options]",
    positionals: [
      {
        name: "id_or_query",
        required: false,
        variadic: true,
        description: "Memory ID (mem_...) or search text to forget",
      },
    ],
    flags: [
      {
        name: "id",
        type: "string",
        valueName: "mem_id",
        description: "Exact explicit memory ID to forget",
      },
      {
        name: "query",
        type: "string",
        valueName: "text",
        description: "Substring/search text matching explicit memories to forget",
      },
      {
        name: "category",
        type: "string",
        valueName: "name",
        description: "Restrict forget matching to a category",
      },
      {
        name: "project",
        type: "string",
        valueName: "path|name",
        description: "Restrict forget matching to a project",
      },
    ],
  },
  {
    name: "list",
    category: "explicit",
    summary: "List explicit memories with optional status, category, and project filters",
    usage: "agent-memory list [options]",
    positionals: [],
    flags: [
      {
        name: "category",
        type: "string",
        valueName: "name",
        description: "Filter by category label",
      },
      {
        name: "project",
        type: "string",
        valueName: "path|name",
        description: "Filter by project scope",
      },
      {
        name: "status",
        type: "string",
        valueName: "active|forgotten|all",
        default: "active",
        description: "Memory lifecycle status to list",
      },
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: 100,
        description: "Maximum number of memories to return",
      },
      {
        name: "offset",
        type: "number",
        valueName: "n",
        default: 0,
        description: "Pagination offset",
      },
    ],
  },
  {
    name: "inject",
    category: "targets",
    summary: "Inject shared L0/L0.5/L1 memory marker blocks into enabled target files",
    usage: "agent-memory inject [options]",
    positionals: [],
    flags: [
      {
        name: "force",
        type: "boolean",
        default: false,
        description: "Create target files even for auto-mode agents whose base directory does not exist yet",
      },
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Preview target marker updates without writing files",
      },
    ],
  },
  {
    name: "install-targets",
    category: "targets",
    summary: "Install MCP server entries and Pi recommender extension for enabled targets",
    usage: "agent-memory install-targets [options]",
    positionals: [],
    flags: [
      {
        name: "mcp-cmd",
        type: "string",
        valueName: "cmd",
        default: "agent-memory-mcp",
        description: "Command/path to register for MCP server entries",
      },
      {
        name: "cli-cmd",
        type: "string",
        valueName: "cmd",
        default: "agent-memory",
        description: "Command/path embedded in the installed Pi extension",
      },
      {
        name: "pi-ext",
        type: "string",
        valueName: "path",
        default: "bundled extensions/pi-agent-memory.ts",
        description: "Source path for the Pi extension template",
      },
      {
        name: "remove-legacy-alma-memory",
        type: "boolean",
        default: false,
        description: "Remove legacy alma-memory MCP entry from Alma mcp.json",
      },
      {
        name: "force",
        type: "boolean",
        default: false,
        description: "Pre-create target configs even for auto-mode agents whose base directory does not exist yet",
      },
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Preview target installation actions without writing files",
      },
    ],
  },
  {
    name: "uninstall-targets",
    category: "targets",
    summary: "Remove injected marker blocks, MCP entries, and Pi extension from enabled targets",
    usage: "agent-memory uninstall-targets [options]",
    positionals: [],
    flags: [
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Preview target removal actions without modifying files",
      },
    ],
  },
  {
    name: "history",
    category: "history",
    summary: "Show Git commit history of synthesized MEMORY.md and INDEX.md",
    usage: "agent-memory history [options]",
    positionals: [],
    flags: [
      {
        name: "limit",
        type: "number",
        valueName: "n",
        default: 15,
        description: "Maximum number of commits to display",
      },
    ],
  },
  {
    name: "rollback",
    category: "history",
    summary: "Restore MEMORY.md and INDEX.md from a historical Git commit and re-inject targets",
    usage: "agent-memory rollback <commit> [options]",
    positionals: [
      {
        name: "commit",
        required: true,
        variadic: false,
        description: "Git commit SHA or ref from `agent-memory history` (alternative to --commit)",
      },
    ],
    flags: [
      {
        name: "commit",
        type: "string",
        valueName: "ref",
        description: "Git commit SHA or ref to restore",
      },
      {
        name: "dry-run",
        type: "boolean",
        default: false,
        description: "Preview memory diff and affected targets without modifying disk",
      },
    ],
  },
  {
    name: "config",
    category: "diagnostics",
    summary: "Print effective resolved configuration with API keys redacted (read-only)",
    usage: "agent-memory config [options]",
    positionals: [],
    flags: [],
  },
  {
    name: "doctor",
    category: "diagnostics",
    summary: "Run read-only environment, storage, source, and target health checks",
    usage: "agent-memory doctor [options]",
    positionals: [],
    flags: [
      {
        name: "check-api",
        type: "boolean",
        default: false,
        description: "Opt-in live HTTP reachability probe against configured apiUrl",
      },
    ],
  },
  {
    name: "help",
    category: "diagnostics",
    summary: "Display global usage or detailed help for a specific subcommand",
    usage: "agent-memory help [command]",
    positionals: [
      {
        name: "command",
        required: false,
        variadic: false,
        description: "Subcommand name to show detailed usage for",
      },
    ],
    flags: [],
  },
]);

const REGISTRY_BY_NAME = new Map(COMMAND_REGISTRY.map((entry) => [entry.name, entry]));

export function getCommandSpec(name) {
  if (!name || typeof name !== "string") return null;
  return REGISTRY_BY_NAME.get(name) ?? null;
}

export function getRegisteredCommandNames() {
  return COMMAND_REGISTRY.map((entry) => entry.name);
}

export function getBooleanFlagNames() {
  const set = new Set();
  for (const flag of GLOBAL_FLAGS) {
    if (flag.type === "boolean") set.add(flag.name);
  }
  for (const cmd of COMMAND_REGISTRY) {
    for (const flag of cmd.flags) {
      if (flag.type === "boolean") set.add(flag.name);
    }
  }
  return set;
}

function formatFlagLabel(flag) {
  const shortPrefix = flag.short ? `-${flag.short}, ` : "    ";
  const valuePart = flag.type === "boolean" ? "" : ` <${flag.valueName || flag.type}>`;
  return `${shortPrefix}--${flag.name}${valuePart}`;
}

function formatFlagLines(flags) {
  if (!flags || flags.length === 0) return [];
  const labels = flags.map(formatFlagLabel);
  const width = Math.max(...labels.map((l) => l.length), 20);
  return flags.map((flag, idx) => {
    const pad = " ".repeat(Math.max(2, width - labels[idx].length + 2));
    const defaultNote =
      flag.default !== undefined && flag.default !== false
        ? ` (default: ${flag.default})`
        : "";
    return `  ${labels[idx]}${pad}${flag.description}${defaultNote}`;
  });
}

export function formatGlobalHelp() {
  const lines = [
    "agent-memory — Unified cross-agent memory (L2 SQLite FTS5 + Dreaming v3 + Side-model Recommender)",
    "",
    "Usage:",
    "  agent-memory [command] [args] [options]",
    "",
    "Commands:",
  ];

  const maxNameLen = Math.max(...COMMAND_REGISTRY.map((c) => c.name.length), 18);

  for (const cat of COMMAND_CATEGORIES) {
    const cmds = COMMAND_REGISTRY.filter((c) => c.category === cat.id);
    if (cmds.length === 0) continue;
    lines.push(`  ${cat.title}:`);
    for (const cmd of cmds) {
      const pad = " ".repeat(Math.max(2, maxNameLen - cmd.name.length + 2));
      lines.push(`    ${cmd.name}${pad}${cmd.summary}`);
    }
  }

  lines.push("", "Global Options:");
  lines.push(...formatFlagLines(GLOBAL_FLAGS));

  lines.push(
    "",
    "Environment Variables:",
    "  AGENT_MEMORY_CONFIG             Path to config.json",
    "  AGENT_MEMORY_DATA_DIR           Data directory for archive.sqlite and memory/",
    "  AGENT_MEMORY_API_URL            OpenAI-compatible chat completions endpoint",
    "  AGENT_MEMORY_API_KEY            API bearer token (fallback: OPENAI_API_KEY)",
    "  AGENT_MEMORY_API_KEY_FILE       Path to file containing API bearer token",
    "  AGENT_MEMORY_DREAM_MODEL        Model override for Dreaming v3 synthesis",
    "  AGENT_MEMORY_REC_MODEL          Model override for side-model Recommender",
    "  AGENT_MEMORY_EXCLUDED_PROJECTS  Comma-separated project paths/globs to exclude",
    "",
    "Run `agent-memory help <command>` or `agent-memory <command> --help` for command-specific flags.",
  );

  return `${lines.join("\n")}\n`;
}

export function formatCommandHelp(name) {
  const spec = getCommandSpec(name);
  if (!spec) return null;

  const lines = [
    `agent-memory ${spec.name} — ${spec.summary}`,
    "",
    "Usage:",
    `  ${spec.usage}`,
  ];

  if (spec.positionals && spec.positionals.length > 0) {
    lines.push("", "Arguments:");
    const labels = spec.positionals.map((p) => {
      const base = p.variadic ? `${p.name}...` : p.name;
      return p.required ? `<${base}>` : `[${base}]`;
    });
    const width = Math.max(...labels.map((l) => l.length), 16);
    spec.positionals.forEach((p, idx) => {
      const pad = " ".repeat(Math.max(2, width - labels[idx].length + 2));
      lines.push(`  ${labels[idx]}${pad}${p.description}`);
    });
  }

  if (spec.flags && spec.flags.length > 0) {
    lines.push("", "Options:");
    lines.push(...formatFlagLines(spec.flags));
  }

  lines.push("", "Global Options:");
  lines.push(...formatFlagLines(GLOBAL_FLAGS));

  return `${lines.join("\n")}\n`;
}
