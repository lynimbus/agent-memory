/**
 * MCP protocol tool/resource schemas, shared validation limits, enums, and derived allowed-key sets.
 */

import { SQL_LIMITS } from "../store.mjs";

export const MCP_LIMITS = Object.freeze({
  projectFilterMaxLength: 500,
  explicitContentMaxLength: 4000,
  explicitCategoryMaxLength: 100,
  explicitProjectMaxLength: 200,
  explicitIdMaxLength: 128,
  explicitQueryMaxLength: 500,
  expectedUpdatedAtMaxLength: 64,
  searchLimitMin: 1,
  searchLimitMax: 20,
  searchRawLimitMax: 100,
  sessionsLimitMin: 1,
  sessionsLimitMax: 100,
  sessionsLimitDefault: 25,
  turnsWindowMin: 0,
  turnsWindowMax: 100,
  turnsWindowDefault: 3,
  turnsLimitMin: 1,
  turnsLimitMax: 100,
  turnsLimitDefault: 30,
  offsetMin: 0,
  offsetDefault: 0,
  listLimitMin: 1,
  listLimitMax: 200,
  listLimitDefault: 100,
});

export const MCP_ENUMS = Object.freeze({
  searchModes: Object.freeze(["auto", "llm", "heuristic", "off", "raw"]),
  sqlTargets: Object.freeze(["local", "obelisk"]),
  explicitStatuses: Object.freeze(["active", "forgotten", "all"]),
});

export const READ_ONLY_TOOL_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const WRITE_TOOL_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const DESTRUCTIVE_TOOL_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

export const MCP_TOOLS = [
  {
    name: "memory_search",
    description:
      "Search unified cross-agent memory (Alma, Pi, Claude, Codex, Antigravity) using FTS5 + fast side-model recommender. Returns Alma-native `memories` (`[{id, content}]`).",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, description: "Keywords or natural-language question." },
        cwd: { type: "string", description: "Optional current working directory." },
        project: {
          type: "string",
          maxLength: MCP_LIMITS.projectFilterMaxLength,
          description: "Optional project path or basename filter (restricts search to matching project).",
        },
        source: {
          type: "string",
          description: "Optional source filter (explicit, alma, pi, claude, codex, antigravity, cursor, obelisk).",
        },
        since: {
          type: "string",
          description: "Optional start date (YYYY-MM-DD) or ISO-8601 timestamp.",
        },
        until: {
          type: "string",
          description: "Optional end date (YYYY-MM-DD) or ISO-8601 timestamp.",
        },
        limit: {
          type: "integer",
          minimum: MCP_LIMITS.searchLimitMin,
          maximum: MCP_LIMITS.searchRawLimitMax,
          description: "Maximum number of results (1-20 for recommender modes; 1-100 for mode 'raw').",
        },
        mode: { type: "string", enum: MCP_ENUMS.searchModes },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_sessions",
    description: "List recent cross-agent conversation sessions from L2 archive and Obelisk.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Optional source filter (alma, pi, claude, codex, antigravity, cursor, obelisk).",
        },
        since: { type: "string", description: "Optional start date (YYYY-MM-DD) or ISO-8601 timestamp." },
        until: { type: "string", description: "Optional end date (YYYY-MM-DD) or ISO-8601 timestamp." },
        project: {
          type: "string",
          maxLength: MCP_LIMITS.projectFilterMaxLength,
          description: "Optional project path or basename filter.",
        },
        limit: { type: "integer", minimum: MCP_LIMITS.sessionsLimitMin, maximum: MCP_LIMITS.sessionsLimitMax },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_turns",
    description:
      "Read verbatim conversation turns from a specific session_id, either paginated (limit/offset) or anchored around message_id (before/after). " +
      "When message_id is provided, anchor mode takes precedence and limit/offset are ignored. " +
      "Responses include total_messages and has_more; if the session exists but message_id is missing or filtered out, returns messages: [] with anchor_found: false (and anchor_reason: 'filtered' for filtered Obelisk messages) instead of { found: false }.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string", description: "Target session ID to read turns from." },
        message_id: {
          type: "string",
          description:
            "Optional anchor message ID. Takes precedence over limit and offset; returns anchor_found: false (and anchor_reason: 'filtered' when hidden/filtered) with messages: [] if not found.",
        },
        before: {
          type: "integer",
          minimum: MCP_LIMITS.turnsWindowMin,
          maximum: MCP_LIMITS.turnsWindowMax,
          description: "Number of turns to include before message_id in anchor mode (default: 3).",
        },
        after: {
          type: "integer",
          minimum: MCP_LIMITS.turnsWindowMin,
          maximum: MCP_LIMITS.turnsWindowMax,
          description: "Number of turns to include after message_id in anchor mode (default: 3).",
        },
        limit: {
          type: "integer",
          minimum: MCP_LIMITS.turnsLimitMin,
          maximum: MCP_LIMITS.turnsLimitMax,
          description: "Maximum number of turns to return in paginated mode (default: 30). Ignored when message_id is provided.",
        },
        offset: {
          type: "integer",
          minimum: MCP_LIMITS.offsetMin,
          description: "0-based turn offset in paginated mode (default: 0). Ignored when message_id is provided.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_sql",
    description:
      "Run a bounded read-only SQL query (SELECT / WITH / EXPLAIN / PRAGMA table_info; no recursive CTEs or multi-statement SQL) against the local L2 archive or Obelisk SQLite DB. " +
      "Local tables: sessions(id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms); " +
      "messages(id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms); " +
      "messages_fts(rowid, search_text); " +
      "ingest_meta(key, value); explicit_memories(id, content, category, project, status, created_at, updated_at). " +
      "Obelisk tables: sessions(id, source, title, project_path, started_at, ended_at, message_count); " +
      "messages(uuid, session_id, role, text, timestamp, visibility, is_meta); messages_fts(rowid, ...). " +
      "Discover full schemas via SELECT name FROM sqlite_master WHERE type='table' or PRAGMA table_info(<table>).",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: {
          type: "string",
          maxLength: SQL_LIMITS.maxSqlLength,
          description: "Read-only SQL statement (SELECT, WITH, EXPLAIN, or PRAGMA table_info).",
        },
        params: {
          type: "array",
          maxItems: SQL_LIMITS.maxParams,
          items: { type: ["string", "number", "boolean", "null"] },
          description: "Optional positional '?' parameters (string, number, boolean, or null; booleans bind as 1/0).",
        },
        target: {
          type: "string",
          enum: MCP_ENUMS.sqlTargets,
          description: "Target SQLite database: 'local' (default L2 archive) or 'obelisk' (external Obelisk DB when enabled).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_read",
    description:
      "Read the current explicit pinned memories, Dreaming-synthesized L0 MEMORY.md, L0.5 RECENT.md (recent user-only conversations), and L1 INDEX.md.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "memory_save",
    description:
      "Save an explicit memory (preference, decision, convention, or constraint) immediately to local SQLite and refresh agent target prompt files without calling an LLM.",
    annotations: WRITE_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: {
          type: "string",
          maxLength: MCP_LIMITS.explicitContentMaxLength,
          description: "The fact, preference, decision, or rule to remember.",
        },
        category: {
          type: "string",
          maxLength: MCP_LIMITS.explicitCategoryMaxLength,
          description: "Optional category tag (e.g. preference, decision, convention).",
        },
        project: {
          type: "string",
          maxLength: MCP_LIMITS.explicitProjectMaxLength,
          description: "Optional project name or scope.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_edit",
    description:
      "Edit an active explicit memory in place by ID (updating content, category, and/or project while preserving id and created_at), refreshing full-text search and target prompt files without calling an LLM.",
    annotations: WRITE_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          maxLength: MCP_LIMITS.explicitIdMaxLength,
          description: "Exact active explicit memory ID to edit.",
        },
        content: {
          type: "string",
          maxLength: MCP_LIMITS.explicitContentMaxLength,
          description: "Updated memory content.",
        },
        category: {
          type: ["string", "null"],
          maxLength: MCP_LIMITS.explicitCategoryMaxLength,
          description: "Updated category tag (pass empty string or null to clear).",
        },
        project: {
          type: ["string", "null"],
          maxLength: MCP_LIMITS.explicitProjectMaxLength,
          description: "Updated project name or scope (pass empty string or null to clear).",
        },
        expected_updated_at: {
          type: "string",
          maxLength: MCP_LIMITS.expectedUpdatedAtMaxLength,
          description: "Optional optimistic concurrency guard matching the memory's current updated_at ISO timestamp.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_forget",
    description:
      "Forget (soft-delete) one or more active explicit memories by ID or text match, removing them immediately from target prompt files and search. Pass dry_run: true to preview matching rows without mutating the database or target files.",
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          maxLength: MCP_LIMITS.explicitIdMaxLength,
          description: "Exact explicit memory ID to forget.",
        },
        query: {
          type: "string",
          maxLength: MCP_LIMITS.explicitQueryMaxLength,
          description: "Text query to match active explicit memories to forget.",
        },
        category: {
          type: "string",
          maxLength: MCP_LIMITS.explicitCategoryMaxLength,
          description: "Optional category filter when forgetting by query.",
        },
        project: {
          type: "string",
          maxLength: MCP_LIMITS.explicitProjectMaxLength,
          description: "Optional project filter when forgetting by query.",
        },
        dry_run: {
          type: "boolean",
          description: "When true, preview matching active memories without modifying rows or refreshing target files.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_restore",
    description:
      "Restore one or more forgotten explicit memories by ID or text query (with optional category/project filters), returning them to active status, full-text search, and target prompt files.",
    annotations: WRITE_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          maxLength: MCP_LIMITS.explicitIdMaxLength,
          description: "Exact forgotten explicit memory ID to restore.",
        },
        query: {
          type: "string",
          maxLength: MCP_LIMITS.explicitQueryMaxLength,
          description: "Text query to match forgotten explicit memories to restore.",
        },
        category: {
          type: "string",
          maxLength: MCP_LIMITS.explicitCategoryMaxLength,
          description: "Optional category filter when restoring by query.",
        },
        project: {
          type: "string",
          maxLength: MCP_LIMITS.explicitProjectMaxLength,
          description: "Optional project filter when restoring by query.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_list",
    description:
      "List explicit memories (active by default) with optional filtering by category, project, or status.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          maxLength: MCP_LIMITS.explicitCategoryMaxLength,
          description: "Optional category filter.",
        },
        project: {
          type: "string",
          maxLength: MCP_LIMITS.explicitProjectMaxLength,
          description: "Optional project filter.",
        },
        status: {
          type: "string",
          enum: MCP_ENUMS.explicitStatuses,
          description: "Filter by status (default: active).",
        },
        limit: { type: "integer", minimum: MCP_LIMITS.listLimitMin, maximum: MCP_LIMITS.listLimitMax },
        offset: { type: "integer", minimum: MCP_LIMITS.offsetMin },
      },
      additionalProperties: false,
    },
  },
];

export const MCP_TOOL_ALLOWED_KEYS = Object.freeze(
  Object.fromEntries(
    MCP_TOOLS.map((tool) => [
      tool.name,
      new Set(Object.keys(tool.inputSchema?.properties ?? {})),
    ]),
  ),
);

export const MCP_RESOURCES = [
  { uri: "memory://EXPLICIT.md", name: "Explicit Pinned Memories", mimeType: "text/markdown" },
  { uri: "memory://MEMORY.md", name: "Unified L0 Memory", mimeType: "text/markdown" },
  { uri: "memory://RECENT.md", name: "Recent Conversations (User Messages)", mimeType: "text/markdown" },
  { uri: "memory://INDEX.md", name: "Unified L1 Topic Index", mimeType: "text/markdown" },
];
