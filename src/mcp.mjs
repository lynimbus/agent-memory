/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server.
 * Combines:
 *   - Side-model Recommender search (`memory_search`, Alma `structuredContent.memories` compatible)
 *   - Bitter Lesson L2 raw tools (`memory_sessions`, `memory_turns`, `memory_sql`)
 *   - L0/L1 Dreaming view (`memory_read` + MCP resources)
 */

import fs from "node:fs";
import readline from "node:readline";

import {
  isEnabled,
  isProjectExcluded,
  matchesProjectFilter,
  normalizeExcludedProjects,
} from "./config.mjs";
import {
  editExplicitMemoryAndRefresh,
  forgetExplicitMemoryAndRefresh,
  formatExplicitMemoriesMarkdown,
  readExplicitMemoriesMarkdownAsync,
  restoreExplicitMemoryAndRefresh,
  saveExplicitMemoryAndRefresh,
} from "./explicit.mjs";
import { getMcpResourceEmptyState } from "./i18n.mjs";
import { SERVER_INFO } from "./meta.mjs";
import { recommendContext } from "./recommender.mjs";
import { createStoreApi, SQL_LIMITS } from "./store.mjs";
import { shutdownReadWorker } from "./store/read-worker.mjs";
import { parseTimeBoundMs, sanitizeSingleLine, stripPrivateTags } from "./utils.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export { SERVER_INFO };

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
          maxLength: 500,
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
          minimum: 1,
          maximum: 100,
          description: "Maximum number of results (1-20 for recommender modes; 1-100 for mode 'raw').",
        },
        mode: { type: "string", enum: ["auto", "llm", "heuristic", "off", "raw"] },
        compact: {
          type: "boolean",
          description:
            "When true, return lightweight index rows (id, message_id, session_id, source, timestamp, title, and <100-char preview) for progressive three-step recall.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_timeline",
    description:
      "Read chronological cross-session context around an anchor message_id, ISO timestamp, or top search query match across local archive and Obelisk.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          maxLength: 256,
          description: "Anchor message ID (takes precedence over timestamp and query).",
        },
        timestamp: {
          type: "string",
          maxLength: 100,
          description: "Anchor date (YYYY-MM-DD) or ISO-8601 timestamp.",
        },
        query: {
          type: "string",
          maxLength: 500,
          description: "Anchor around the top matching message for this search query.",
        },
        before: {
          type: "integer",
          minimum: 0,
          maximum: 50,
          description: "Number of chronological messages to include before the anchor (0-50, default: 5).",
        },
        after: {
          type: "integer",
          minimum: 0,
          maximum: 50,
          description: "Number of chronological messages to include after the anchor (0-50, default: 5).",
        },
        project: {
          type: "string",
          maxLength: 500,
          description: "Optional project path or basename filter.",
        },
        source: {
          type: "string",
          maxLength: 100,
          description: "Optional source filter (alma, pi, claude, codex, antigravity, cursor, obelisk).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_get_messages",
    description:
      "Batch-fetch up to 100 full verbatim conversation messages or active explicit pinned memories by ID in one call, returning found records in request order plus missing_ids.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["ids"],
      properties: {
        ids: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: { type: "string", minLength: 1, maxLength: 512 },
          description: "List of message IDs, explicit memory IDs, or composite search hit IDs (1-100 items).",
        },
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
        project: { type: "string", maxLength: 500, description: "Optional project path or basename filter." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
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
          minimum: 0,
          maximum: 100,
          description: "Number of turns to include before message_id in anchor mode (default: 3).",
        },
        after: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "Number of turns to include after message_id in anchor mode (default: 3).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of turns to return in paginated mode (default: 30). Ignored when message_id is provided.",
        },
        offset: {
          type: "integer",
          minimum: 0,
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
          enum: ["local", "obelisk"],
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
        content: { type: "string", maxLength: 4000, description: "The fact, preference, decision, or rule to remember." },
        category: { type: "string", maxLength: 100, description: "Optional category tag (e.g. preference, decision, convention)." },
        project: { type: "string", maxLength: 200, description: "Optional project name or scope." },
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
        id: { type: "string", maxLength: 128, description: "Exact active explicit memory ID to edit." },
        content: { type: "string", maxLength: 4000, description: "Updated memory content." },
        category: {
          type: ["string", "null"],
          maxLength: 100,
          description: "Updated category tag (pass empty string or null to clear).",
        },
        project: {
          type: ["string", "null"],
          maxLength: 200,
          description: "Updated project name or scope (pass empty string or null to clear).",
        },
        expected_updated_at: {
          type: "string",
          maxLength: 64,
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
        id: { type: "string", maxLength: 128, description: "Exact explicit memory ID to forget." },
        query: { type: "string", maxLength: 500, description: "Text query to match active explicit memories to forget." },
        category: { type: "string", maxLength: 100, description: "Optional category filter when forgetting by query." },
        project: { type: "string", maxLength: 200, description: "Optional project filter when forgetting by query." },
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
        id: { type: "string", maxLength: 128, description: "Exact forgotten explicit memory ID to restore." },
        query: { type: "string", maxLength: 500, description: "Text query to match forgotten explicit memories to restore." },
        category: { type: "string", maxLength: 100, description: "Optional category filter when restoring by query." },
        project: { type: "string", maxLength: 200, description: "Optional project filter when restoring by query." },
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
        category: { type: "string", maxLength: 100, description: "Optional category filter." },
        project: { type: "string", maxLength: 200, description: "Optional project filter." },
        status: { type: "string", enum: ["active", "forgotten", "all"], description: "Filter by status (default: active)." },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
];

export const MCP_RESOURCES = [
  { uri: "memory://EXPLICIT.md", name: "Explicit Pinned Memories", mimeType: "text/markdown" },
  { uri: "memory://MEMORY.md", name: "Unified L0 Memory", mimeType: "text/markdown" },
  { uri: "memory://RECENT.md", name: "Recent Conversations (User Messages)", mimeType: "text/markdown" },
  { uri: "memory://INDEX.md", name: "Unified L1 Topic Index", mimeType: "text/markdown" },
];

export const MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: "memory://sessions/{session_id}",
    name: "Session Transcript",
    description: "Read verbatim conversation turns for a specific session ID across local archive and Obelisk.",
    mimeType: "text/markdown",
  },
  {
    uriTemplate: "memory://projects/{project}",
    name: "Project Memory Summary",
    description: "Read explicit pinned memories and recent sessions for a specific project.",
    mimeType: "text/markdown",
  },
];

const MCP_PROMPT_SPECS = Object.freeze({
  continue_conversation: {
    name: "continue_conversation",
    description: "Resume recent work or a specific topic using progressive memory recall.",
    arguments: [
      { name: "topic", description: "Optional topic or keyword to resume.", required: false, maxLength: 500 },
      { name: "timeframe", description: "Optional timeframe (e.g. '24h', '7d', or 'YYYY-MM-DD').", required: false, maxLength: 100 },
      { name: "project", description: "Optional project path or basename filter.", required: false, maxLength: 200 },
    ],
    render: ({ topic, timeframe, project }) => {
      const filters = [
        topic ? `topic="${topic}"` : null,
        timeframe ? `timeframe="${timeframe}"` : null,
        project ? `project="${project}"` : null,
      ].filter(Boolean);
      const scopeLine = filters.length > 0 ? `Focus on: ${filters.join(", ")}.` : "Focus on the most recent active thread.";
      const searchHint = topic
        ? `2. Call \`memory_search\` with \`query: ${JSON.stringify(topic)}\`, \`compact: true\`${project ? `, \`project: ${JSON.stringify(project)}\`` : ""} to scan candidate hits without bloating context.`
        : `2. Call \`memory_sessions\`${project ? ` with \`project: ${JSON.stringify(project)}\`` : ""} to locate the most recent relevant sessions.`;
      const resourceHint = project
        ? `1. Read \`memory://RECENT.md\` and \`memory://projects/${encodeURIComponent(project)}\` for immediate context.`
        : "1. Read `memory://RECENT.md` and `memory://MEMORY.md` for immediate context.";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Help me continue my previous conversation and pick up where I left off.",
              scopeLine,
              "",
              "Recommended workflow:",
              resourceHint,
              searchHint,
              "3. Use `memory_timeline` around the most relevant `message_id` or timestamp to inspect surrounding cross-session context.",
              "4. Call `memory_get_messages` with the selected message IDs to load full verbatim details in one request.",
              "5. Summarize the current state, key decisions made so far, and concrete next steps.",
            ].join("\n"),
          },
        },
      ];
    },
  },
  recent_activity: {
    name: "recent_activity",
    description: "Summarize recent cross-agent sessions and activity for a timeframe, project, or source.",
    arguments: [
      { name: "timeframe", description: "Optional timeframe or start date (e.g. '24h', '7d', 'YYYY-MM-DD').", required: false, maxLength: 100 },
      { name: "project", description: "Optional project path or basename filter.", required: false, maxLength: 200 },
      { name: "source", description: "Optional source filter (alma, pi, claude, codex, antigravity, cursor, obelisk).", required: false, maxLength: 100 },
    ],
    render: ({ timeframe, project, source }) => {
      const filters = [
        timeframe ? `timeframe="${timeframe}"` : null,
        project ? `project="${project}"` : null,
        source ? `source="${source}"` : null,
      ].filter(Boolean);
      const scopeLine = filters.length > 0 ? `Filters: ${filters.join(", ")}.` : "Cover recent activity across all projects and agents.";
      const resourceLine = project
        ? `1. Read \`memory://projects/${encodeURIComponent(project)}\` and \`memory://RECENT.md\`.`
        : "1. Read `memory://RECENT.md` and `memory://INDEX.md`.";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Review my recent cross-agent activity and provide a structured summary.",
              scopeLine,
              "",
              "Recommended workflow:",
              resourceLine,
              "2. Call `memory_sessions` with the applicable `project`, `source`, and `since` filters.",
              "3. If a session needs deeper context, call `memory_timeline` or read `memory://sessions/{session_id}`.",
              "4. Group findings by project/topic with completed work, active threads, and pending follow-ups.",
            ].join("\n"),
          },
        },
      ];
    },
  },
  project_brief: {
    name: "project_brief",
    description: "Assemble a concise project briefing from pinned memories, recent sessions, and key decisions.",
    arguments: [
      { name: "project", description: "Project name or path to brief on.", required: true, maxLength: 200 },
    ],
    render: ({ project }) => {
      const encoded = encodeURIComponent(project);
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Prepare a concise engineering briefing for project "${project}".`,
              "",
              "Recommended workflow:",
              `1. Read resource \`memory://projects/${encoded}\` to load pinned explicit memories and recent sessions.`,
              `2. Call \`memory_list\` with \`project: ${JSON.stringify(project)}\` and \`memory_sessions\` with \`project: ${JSON.stringify(project)}\` if additional detail is needed.`,
              `3. For key architectural questions, call \`memory_search\` with \`compact: true\` and \`project: ${JSON.stringify(project)}\`, then fetch selected IDs via \`memory_get_messages\`.`,
              "4. Present: (a) pinned rules/conventions, (b) recent progress, (c) open issues or next steps.",
            ].join("\n"),
          },
        },
      ];
    },
  },
  remember_decision: {
    name: "remember_decision",
    description: "Record an important decision, convention, or preference as an explicit pinned memory.",
    arguments: [
      { name: "decision", description: "The decision, convention, preference, or constraint to persist.", required: true, maxLength: 4000 },
      { name: "project", description: "Optional project name or scope.", required: false, maxLength: 200 },
      { name: "category", description: "Optional category tag (default: 'decision').", required: false, maxLength: 100 },
    ],
    render: ({ decision, project, category }) => {
      const resolvedCategory = category || "decision";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Persist the following decision as an explicit pinned memory:",
              "",
              `Decision: ${decision}`,
              `Category: ${resolvedCategory}`,
              ...(project ? [`Project: ${project}`] : []),
              "",
              "Recommended workflow:",
              `1. Call \`memory_list\`${project ? ` with \`project: ${JSON.stringify(project)}\`` : ""} (or \`memory_search\` with \`source: "explicit"\`) to check whether an existing memory should be updated instead of duplicated.`,
              `2. Call \`memory_save\` with \`content\`, \`category: ${JSON.stringify(resolvedCategory)}\`${project ? `, and \`project: ${JSON.stringify(project)}\`` : ""} (or \`memory_edit\` if updating an existing entry).`,
              "3. Confirm the saved memory ID and summary.",
            ].join("\n"),
          },
        },
      ];
    },
  },
});

export const MCP_PROMPTS = Object.values(MCP_PROMPT_SPECS).map(({ name, description, arguments: promptArgs }) => ({
  name,
  description,
  arguments: promptArgs.map(({ name: argName, description: argDesc, required }) => ({
    name: argName,
    description: argDesc,
    required,
  })),
}));

function toolResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function ensureArgsObject(rawArgs) {
  if (rawArgs === undefined) return {};
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new Error("Tool arguments must be an object");
  }
  return rawArgs;
}

function rejectUnknownKeys(args, allowedKeys) {
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown parameter '${key}'`);
    }
  }
}

function parseIntArg(value, name, { defaultValue, min, max } = {}) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`Invalid parameter '${name}': expected integer`);
  }
  if (min !== undefined && value < min) {
    throw new Error(`Invalid parameter '${name}': must be >= ${min}`);
  }
  if (max !== undefined && value > max) {
    throw new Error(`Invalid parameter '${name}': must be <= ${max}`);
  }
  return value;
}

function parseBoolArg(value, name, { defaultValue = false } = {}) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid parameter '${name}': expected boolean`);
  }
  return value;
}

function parseStringArg(value, name, { required = false, defaultValue = null, enumValues = null, maxLength = null } = {}) {
  if (value === undefined) {
    if (required) throw new Error(`Missing required parameter '${name}'`);
    return defaultValue;
  }
  if (typeof value !== "string") {
    throw new Error(`Invalid parameter '${name}': expected string`);
  }
  if (required && !value.trim()) {
    throw new Error(`Invalid parameter '${name}': must be a non-empty string`);
  }
  if (enumValues && !enumValues.includes(value)) {
    throw new Error(`Invalid parameter '${name}': must be one of ${enumValues.join(", ")}`);
  }
  if (maxLength !== null && value.length > maxLength) {
    throw new Error(`Invalid parameter '${name}': exceeds maximum length of ${maxLength}`);
  }
  return value;
}

async function readOptionalMarkdownFile(filePath) {
  if (!filePath) return { exists: false, text: "" };
  try {
    const raw = await fs.promises.readFile(filePath, "utf8");
    return { exists: true, text: raw.trim() };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, text: "" };
    }
    throw err;
  }
}

const MCP_RESOURCE_READERS = Object.freeze({
  "memory://EXPLICIT.md": async (cfg) => {
    if (!isEnabled(cfg.explicitMemories, true)) {
      return "EXPLICIT.md is disabled in config.json (`explicitMemories.enabled: false`). Enable `explicitMemories` in config.json to render explicit pinned memories.";
    }
    const text = await readExplicitMemoriesMarkdownAsync(cfg);
    return text || getMcpResourceEmptyState("memory://EXPLICIT.md", cfg?.language);
  },
  "memory://MEMORY.md": async (cfg) => {
    const { exists, text } = await readOptionalMarkdownFile(cfg.memoryMdPath);
    if (!exists) {
      return getMcpResourceEmptyState("memory://MEMORY.md", cfg?.language);
    }
    return text;
  },
  "memory://RECENT.md": async (cfg) => {
    if (!isEnabled(cfg.recentConversations)) {
      return "RECENT.md is disabled in config.json (`recentConversations.enabled: false`). Enable `recentConversations` in config.json to generate recent conversation summaries.";
    }
    const { exists, text } = await readOptionalMarkdownFile(cfg.recentMdPath);
    if (!exists) {
      return getMcpResourceEmptyState("memory://RECENT.md", cfg?.language);
    }
    return text;
  },
  "memory://INDEX.md": async (cfg) => {
    const { exists, text } = await readOptionalMarkdownFile(cfg.indexMdPath);
    if (!exists) {
      return getMcpResourceEmptyState("memory://INDEX.md", cfg?.language);
    }
    return text;
  },
});

function handlePromptsGet(params, { ok, fail }) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return fail(-32602, "Invalid params: expected object");
  }
  const name = typeof params.name === "string" ? params.name.trim() : "";
  if (!name || !Object.hasOwn(MCP_PROMPT_SPECS, name)) {
    return fail(-32602, `Unknown prompt: ${params.name ?? ""}`);
  }
  const rawArgs = params.arguments === undefined ? {} : params.arguments;
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return fail(-32602, "Invalid prompt arguments: expected object");
  }

  const spec = MCP_PROMPT_SPECS[name];
  const allowedKeys = new Set(spec.arguments.map((a) => a.name));
  for (const key of Object.keys(rawArgs)) {
    if (!allowedKeys.has(key)) {
      return fail(-32602, `Unknown prompt argument '${key}' for prompt '${name}'`);
    }
  }

  const validated = {};
  for (const argSpec of spec.arguments) {
    const val = rawArgs[argSpec.name];
    if (val === undefined) {
      if (argSpec.required) {
        return fail(-32602, `Missing required prompt argument '${argSpec.name}'`);
      }
      validated[argSpec.name] = null;
      continue;
    }
    if (typeof val !== "string") {
      return fail(-32602, `Invalid prompt argument '${argSpec.name}': expected string`);
    }
    const trimmed = val.trim();
    if (argSpec.required && !trimmed) {
      return fail(-32602, `Invalid prompt argument '${argSpec.name}': must be a non-empty string`);
    }
    if (argSpec.maxLength !== undefined && val.length > argSpec.maxLength) {
      return fail(-32602, `Invalid prompt argument '${argSpec.name}': exceeds maximum length of ${argSpec.maxLength}`);
    }
    validated[argSpec.name] = trimmed || null;
  }

  return ok({
    description: spec.description,
    messages: spec.render(validated),
  });
}

function sanitizeResourceText(text, shouldStripPrivate) {
  return (shouldStripPrivate ? stripPrivateTags(text ?? "") : String(text ?? "")).trim();
}

function formatSessionResourceMarkdown(data, { shouldStripPrivate = true } = {}) {
  const session = data.session || {};
  const title = sanitizeSingleLine(sanitizeResourceText(session.title || "(untitled)", shouldStripPrivate)) || "(untitled)";
  const lines = [
    `# Session: ${title}`,
    "",
    `- **Session ID**: \`${session.id}\``,
    `- **Source**: \`${session.source || "unknown"}\``,
    ...(session.project ? [`- **Project**: \`${session.project}\``] : []),
    `- **Total Messages**: ${Number(data.total_messages ?? data.messages?.length ?? 0)}`,
    "",
    "## Transcript",
    "",
  ];
  for (const msg of data.messages || []) {
    const content = sanitizeResourceText(msg.content, shouldStripPrivate);
    if (!content) continue;
    const ts = msg.created_at ? ` (${msg.created_at})` : "";
    lines.push(`### ${msg.role || "message"}${ts} [${msg.id}]`);
    lines.push("");
    lines.push(content);
    lines.push("");
  }
  if (data.has_more) {
    lines.push(`> Truncated to first ${data.messages.length} turns. Use \`memory_turns\` with \`offset\` to read more.`);
  }
  return lines.join("\n").trim();
}

function formatProjectResourceMarkdown(project, { sessions, explicitMemories, shouldStripPrivate = true }) {
  const lines = [`# Project: ${project}`, ""];
  lines.push("## Explicit Pinned Memories", "");
  if (explicitMemories.length === 0) {
    lines.push("_No active explicit memories recorded for this project._", "");
  } else {
    for (const m of explicitMemories) {
      const content = sanitizeSingleLine(sanitizeResourceText(m.content, shouldStripPrivate));
      if (!content) continue;
      const cat = m.category ? `[${m.category}] ` : "";
      lines.push(`- ${cat}${content} (\`${m.id}\`)`);
    }
    lines.push("");
  }
  lines.push("## Recent Sessions", "");
  if (sessions.length === 0) {
    lines.push("_No recent sessions recorded for this project._", "");
  } else {
    for (const s of sessions) {
      const title = sanitizeSingleLine(sanitizeResourceText(s.title || "(untitled)", shouldStripPrivate)) || "(untitled)";
      const date = String(s.updated_at || s.created_at || "").slice(0, 10) || "unknown";
      lines.push(`- [${date} | ${s.source} | \`${s.id}\`] ${title} (${Number(s.message_count ?? 0)} msgs)`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

async function handleResourceRead(uri, cfg, { ok, fail }) {
  if (typeof uri !== "string" || !uri.trim()) {
    return fail(-32602, `Unknown resource URI: ${uri}`);
  }
  const reader = Object.hasOwn(MCP_RESOURCE_READERS, uri) ? MCP_RESOURCE_READERS[uri] : null;
  if (reader) {
    return ok({ contents: [{ uri, mimeType: "text/markdown", text: await reader(cfg) }] });
  }

  const shouldStripPrivate = cfg?.privacy?.stripPrivateTags !== false;
  if (uri.startsWith("memory://sessions/")) {
    let sessionId;
    try {
      sessionId = decodeURIComponent(uri.slice("memory://sessions/".length)).trim();
    } catch {
      return fail(-32602, `Invalid session resource URI: ${uri}`);
    }
    if (!sessionId) {
      return fail(-32602, `Invalid session resource URI: ${uri}`);
    }
    const store = createStoreApi(cfg);
    const data = await store.turnsAsync(sessionId, { limit: 100, offset: 0 });
    if (!data) {
      return fail(-32602, `Session resource not found or excluded: ${uri}`);
    }
    const text = formatSessionResourceMarkdown(data, { shouldStripPrivate });
    return ok({ contents: [{ uri, mimeType: "text/markdown", text }] });
  }

  if (uri.startsWith("memory://projects/")) {
    let project;
    try {
      project = decodeURIComponent(uri.slice("memory://projects/".length)).trim();
    } catch {
      return fail(-32602, `Invalid project resource URI: ${uri}`);
    }
    if (!project) {
      return fail(-32602, `Invalid project resource URI: ${uri}`);
    }
    const excludedProjects = normalizeExcludedProjects(cfg?.privacy?.excludedProjects);
    if (isProjectExcluded(project, excludedProjects)) {
      return fail(-32602, `Project resource is excluded: ${uri}`);
    }
    const store = createStoreApi(cfg);
    const [sessions, allExplicit] = await Promise.all([
      store.sessionsAsync({ project, limit: 25 }),
      store.listExplicitAsync({ status: "active", limit: 200 }),
    ]);
    const explicitMemories = allExplicit.filter((m) => m.project && matchesProjectFilter(m.project, project));
    if (sessions.length === 0 && explicitMemories.length === 0) {
      return fail(-32602, `Project resource not found: ${uri}`);
    }
    const text = formatProjectResourceMarkdown(project, { sessions, explicitMemories, shouldStripPrivate });
    return ok({ contents: [{ uri, mimeType: "text/markdown", text }] });
  }

  return fail(-32602, `Unknown resource URI: ${uri}`);
}

function parseDateRangeArgs(args) {
  const rawSince = parseStringArg(args.since, "since", { defaultValue: null });
  const rawUntil = parseStringArg(args.until, "until", { defaultValue: null });
  let sinceMs = null;
  let untilMs = null;
  let since = null;
  let until = null;
  if (rawSince !== null) {
    sinceMs = parseTimeBoundMs(rawSince, { isEnd: false });
    if (sinceMs === null) {
      throw new Error("Invalid parameter 'since': expected YYYY-MM-DD or an ISO-8601 timestamp");
    }
    since = new Date(sinceMs).toISOString();
  }
  if (rawUntil !== null) {
    untilMs = parseTimeBoundMs(rawUntil, { isEnd: true });
    if (untilMs === null) {
      throw new Error("Invalid parameter 'until': expected YYYY-MM-DD or an ISO-8601 timestamp");
    }
    until = new Date(untilMs).toISOString();
  }
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    throw new Error("Invalid date range: 'since' must be <= 'until'");
  }
  return { since, until };
}

function handleMemorySearch({ cfg, store, args, fetchImpl }) {
  rejectUnknownKeys(args, new Set(["query", "cwd", "project", "source", "since", "until", "limit", "mode", "compact"]));
  const mode = parseStringArg(args.mode, "mode", {
    defaultValue: cfg.recommender.mode,
    enumValues: ["auto", "llm", "heuristic", "off", "raw"],
  });
  const compact = parseBoolArg(args.compact, "compact", { defaultValue: false });
  const { since, until } = parseDateRangeArgs(args);
  const prompt =
    mode === "raw"
      ? parseStringArg(args.query, "query", { defaultValue: "" })
      : parseStringArg(args.query, "query", { required: true });
  return recommendContext(cfg, {
    prompt,
    cwd: parseStringArg(args.cwd, "cwd", { defaultValue: null }),
    project: parseStringArg(args.project, "project", { defaultValue: null, maxLength: 500 }),
    source: parseStringArg(args.source, "source", { defaultValue: null }),
    since,
    until,
    limit: parseIntArg(args.limit, "limit", {
      defaultValue: cfg.recommender.maxSelected,
      min: 1,
      max: mode === "raw" ? 100 : 20,
    }),
    mode,
    compact,
    fetchImpl,
    explicit: true,
    store,
    useReadWorker: true,
  });
}

async function handleMemoryTimeline({ store, args, warnings }) {
  rejectUnknownKeys(args, new Set(["message_id", "timestamp", "query", "before", "after", "project", "source"]));
  const messageId = parseStringArg(args.message_id, "message_id", { defaultValue: null, maxLength: 256 });
  const rawTimestamp = parseStringArg(args.timestamp, "timestamp", { defaultValue: null, maxLength: 100 });
  const query = parseStringArg(args.query, "query", { defaultValue: null, maxLength: 500 });
  const cleanMessageId = messageId ? messageId.trim() : "";
  const cleanTimestamp = rawTimestamp ? rawTimestamp.trim() : "";
  const cleanQuery = query ? query.trim() : "";
  if (!cleanMessageId && !cleanTimestamp && !cleanQuery) {
    throw new Error("At least one of 'message_id', 'timestamp', or 'query' is required");
  }
  let normalizedTimestamp = null;
  if (cleanTimestamp) {
    const ms = parseTimeBoundMs(cleanTimestamp, { isEnd: false });
    if (ms === null) {
      throw new Error("Invalid parameter 'timestamp': expected YYYY-MM-DD or an ISO-8601 timestamp");
    }
    normalizedTimestamp = new Date(ms).toISOString();
  }
  const before = parseIntArg(args.before, "before", { defaultValue: 5, min: 0, max: 50 });
  const after = parseIntArg(args.after, "after", { defaultValue: 5, min: 0, max: 50 });
  const project = parseStringArg(args.project, "project", { defaultValue: null, maxLength: 500 });
  const source = parseStringArg(args.source, "source", { defaultValue: null, maxLength: 100 });
  const data = await store.timelineAsync({
    messageId: cleanMessageId || null,
    timestamp: normalizedTimestamp,
    query: cleanQuery || null,
    before,
    after,
    project,
    source,
  });
  return warnings.length > 0 ? { ...data, warnings } : data;
}

async function handleMemoryGetMessages({ store, args, warnings }) {
  rejectUnknownKeys(args, new Set(["ids"]));
  if (!Array.isArray(args.ids)) {
    throw new Error("Invalid parameter 'ids': expected array of message or explicit memory IDs");
  }
  if (args.ids.length === 0) {
    throw new Error("Invalid parameter 'ids': must contain at least 1 ID");
  }
  if (args.ids.length > 100) {
    throw new Error("Invalid parameter 'ids': exceeds maximum of 100 IDs");
  }
  const normalizedIds = args.ids.map((item, idx) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`Invalid parameter 'ids[${idx}]': expected non-empty string`);
    }
    if (item.length > 512) {
      throw new Error(`Invalid parameter 'ids[${idx}]': exceeds maximum length of 512`);
    }
    return item.trim();
  });
  const data = await store.getMessagesAsync(normalizedIds);
  return warnings.length > 0 ? { ...data, warnings } : data;
}

async function handleMemorySessions({ store, args, warnings }) {
  rejectUnknownKeys(args, new Set(["source", "since", "until", "project", "limit"]));
  const { since, until } = parseDateRangeArgs(args);
  const sessions = await store.sessionsAsync({
    source: parseStringArg(args.source, "source", { defaultValue: null }),
    since,
    until,
    project: parseStringArg(args.project, "project", { defaultValue: null, maxLength: 500 }),
    limit: parseIntArg(args.limit, "limit", { defaultValue: 25, min: 1, max: 100 }),
  });
  return {
    count: sessions.length,
    sessions,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function handleMemoryTurns({ store, args, warnings }) {
  rejectUnknownKeys(args, new Set(["session_id", "message_id", "before", "after", "limit", "offset"]));
  const sessionId = parseStringArg(args.session_id, "session_id", { required: true });
  const data = await store.turnsAsync(sessionId, {
    messageId: parseStringArg(args.message_id, "message_id", { defaultValue: null }),
    before: parseIntArg(args.before, "before", { defaultValue: 3, min: 0, max: 100 }),
    after: parseIntArg(args.after, "after", { defaultValue: 3, min: 0, max: 100 }),
    limit: parseIntArg(args.limit, "limit", { defaultValue: 30, min: 1, max: 100 }),
    offset: parseIntArg(args.offset, "offset", { defaultValue: 0, min: 0 }),
  });
  const base = data ?? { found: false, session_id: sessionId };
  return warnings.length > 0 ? { ...base, warnings } : base;
}

async function handleMemorySql({ store, args, sqlOptions }) {
  rejectUnknownKeys(args, new Set(["sql", "params", "target"]));
  const sql = parseStringArg(args.sql, "sql", {
    required: true,
    maxLength: sqlOptions.maxSqlLength ?? SQL_LIMITS.maxSqlLength,
  });
  const params = args.params ?? [];
  if (!Array.isArray(params)) {
    throw new Error("Invalid parameter 'params': expected array");
  }
  const maxParams = sqlOptions.maxParams ?? SQL_LIMITS.maxParams;
  if (params.length > maxParams) {
    throw new Error(`Invalid parameter 'params': exceeds maximum length of ${maxParams}`);
  }
  const target = parseStringArg(args.target, "target", {
    defaultValue: "local",
    enumValues: ["local", "obelisk"],
  });
  const { rows, truncated, truncatedReason } = await store.sqlAsync(sql, params, {
    ...sqlOptions,
    target,
  });
  return truncated
    ? { count: rows.length, truncated: true, truncated_reason: truncatedReason, rows }
    : { count: rows.length, truncated: false, rows };
}

async function handleMemoryRead({ cfg, store, args }) {
  rejectUnknownKeys(args, new Set());
  const recentEnabled = isEnabled(cfg.recentConversations);
  const explicitEnabled = isEnabled(cfg.explicitMemories, true);
  const [memoryFile, indexFile, recentFile, explicitMemories] = await Promise.all([
    readOptionalMarkdownFile(cfg.memoryMdPath),
    readOptionalMarkdownFile(cfg.indexMdPath),
    recentEnabled ? readOptionalMarkdownFile(cfg.recentMdPath) : Promise.resolve({ exists: false, text: "" }),
    store.listExplicitAsync({ status: "active", limit: 200 }),
  ]);
  const missingFiles = [];
  const disabledFiles = [];
  if (!memoryFile.exists) missingFiles.push("MEMORY.md");
  if (!indexFile.exists) missingFiles.push("INDEX.md");
  if (!recentEnabled) {
    disabledFiles.push("RECENT.md");
  } else if (!recentFile.exists) {
    missingFiles.push("RECENT.md");
  }
  if (!explicitEnabled) {
    disabledFiles.push("EXPLICIT.md");
  }
  return {
    memoryMd: memoryFile.text,
    indexMd: indexFile.text,
    recentMd: recentFile.text,
    explicitMd: formatExplicitMemoriesMarkdown(cfg, explicitMemories),
    explicitMemories,
    initialized: missingFiles.length === 0,
    missingFiles,
    disabledFiles,
  };
}

async function handleMemorySave({ cfg, args }) {
  rejectUnknownKeys(args, new Set(["content", "category", "project"]));
  const content = parseStringArg(args.content, "content", { required: true, maxLength: 4000 });
  const category = parseStringArg(args.category, "category", { defaultValue: null, maxLength: 100 });
  const project = parseStringArg(args.project, "project", { defaultValue: null, maxLength: 200 });
  const { memory, inject } = await saveExplicitMemoryAndRefresh(cfg, {
    content,
    category,
    project,
    source: "mcp",
  });
  return { id: memory.id, memory, inject };
}

async function handleMemoryEdit({ cfg, args }) {
  rejectUnknownKeys(args, new Set(["id", "content", "category", "project", "expected_updated_at"]));
  const id = parseStringArg(args.id, "id", { required: true, maxLength: 128 });
  const content = args.content !== undefined
    ? parseStringArg(args.content, "content", { required: true, maxLength: 4000 })
    : undefined;
  const category = args.category === undefined
    ? undefined
    : args.category === null
      ? null
      : parseStringArg(args.category, "category", { maxLength: 100 });
  const project = args.project === undefined
    ? undefined
    : args.project === null
      ? null
      : parseStringArg(args.project, "project", { maxLength: 200 });
  const expectedUpdatedAt = args.expected_updated_at !== undefined
    ? parseStringArg(args.expected_updated_at, "expected_updated_at", { required: true, maxLength: 64 })
    : null;
  if (content === undefined && category === undefined && project === undefined) {
    throw new Error("At least one of 'content', 'category', or 'project' is required");
  }
  const { memory, inject } = await editExplicitMemoryAndRefresh(cfg, {
    id,
    content,
    category,
    project,
    expectedUpdatedAt,
  });
  return { id: memory.id, memory, inject };
}

async function handleMemoryForget({ cfg, args }) {
  rejectUnknownKeys(args, new Set(["id", "query", "category", "project", "dry_run"]));
  const id = parseStringArg(args.id, "id", { defaultValue: null, maxLength: 128 });
  const query = parseStringArg(args.query, "query", { defaultValue: null, maxLength: 500 });
  if ((!id || !id.trim()) && (!query || !query.trim())) {
    throw new Error("Either 'id' or 'query' is required");
  }
  const category = parseStringArg(args.category, "category", { defaultValue: null, maxLength: 100 });
  const project = parseStringArg(args.project, "project", { defaultValue: null, maxLength: 200 });
  const dryRun = parseBoolArg(args.dry_run, "dry_run", { defaultValue: false });
  return await forgetExplicitMemoryAndRefresh(cfg, { id, query, category, project, dryRun });
}

async function handleMemoryRestore({ cfg, args }) {
  rejectUnknownKeys(args, new Set(["id", "query", "category", "project"]));
  const id = parseStringArg(args.id, "id", { defaultValue: null, maxLength: 128 });
  const query = parseStringArg(args.query, "query", { defaultValue: null, maxLength: 500 });
  if ((!id || !id.trim()) && (!query || !query.trim())) {
    throw new Error("Either 'id' or 'query' is required");
  }
  const category = parseStringArg(args.category, "category", { defaultValue: null, maxLength: 100 });
  const project = parseStringArg(args.project, "project", { defaultValue: null, maxLength: 200 });
  return await restoreExplicitMemoryAndRefresh(cfg, { id, query, category, project });
}

async function handleMemoryList({ store, args }) {
  rejectUnknownKeys(args, new Set(["category", "project", "status", "limit", "offset"]));
  const category = parseStringArg(args.category, "category", { defaultValue: null, maxLength: 100 });
  const project = parseStringArg(args.project, "project", { defaultValue: null, maxLength: 200 });
  const status = parseStringArg(args.status, "status", {
    defaultValue: "active",
    enumValues: ["active", "forgotten", "all"],
  });
  const limit = parseIntArg(args.limit, "limit", { defaultValue: 100, min: 1, max: 200 });
  const offset = parseIntArg(args.offset, "offset", { defaultValue: 0, min: 0 });
  const memories = await store.listExplicitAsync({ category, project, status, limit, offset });
  return { count: memories.length, memories };
}

const MCP_TOOL_HANDLERS = Object.freeze({
  memory_search: handleMemorySearch,
  memory_timeline: handleMemoryTimeline,
  memory_get_messages: handleMemoryGetMessages,
  memory_sessions: handleMemorySessions,
  memory_turns: handleMemoryTurns,
  memory_sql: handleMemorySql,
  memory_read: handleMemoryRead,
  memory_save: handleMemorySave,
  memory_edit: handleMemoryEdit,
  memory_forget: handleMemoryForget,
  memory_restore: handleMemoryRestore,
  memory_list: handleMemoryList,
});

async function handleToolCall(params, { cfg, fetchImpl, sqlOptions }) {
  const name = params?.name;
  const handler = Object.hasOwn(MCP_TOOL_HANDLERS, name) ? MCP_TOOL_HANDLERS[name] : null;
  if (!handler) {
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
  try {
    const warnings = [];
    const onWarning = (msg) => {
      if (msg && !warnings.includes(msg)) warnings.push(msg);
    };
    const store = createStoreApi(cfg, { onWarning });
    const args = ensureArgsObject(params?.arguments);
    const data = await handler({ cfg, store, args, fetchImpl, sqlOptions, warnings });
    return toolResult(data);
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err?.message || err}` }], isError: true };
  }
}

export async function handleMcpMessage(msg, { cfg, fetchImpl = fetch, sqlOptions = {} } = {}) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }

  const isNotification = msg.id === undefined;
  const ok = (result) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, error: { code, message } });

  try {
    switch (msg.method) {
      case "initialize":
        return ok({
          protocolVersion: msg.params?.protocolVersion || MCP_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: SERVER_INFO,
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: MCP_TOOLS });
      case "prompts/list":
        return ok({ prompts: MCP_PROMPTS });
      case "prompts/get":
        return handlePromptsGet(msg.params, { ok, fail });
      case "resources/list":
        return ok({ resources: MCP_RESOURCES });
      case "resources/templates/list":
        return ok({ resourceTemplates: MCP_RESOURCE_TEMPLATES });
      case "resources/read":
        return await handleResourceRead(msg.params?.uri, cfg, { ok, fail });
      case "tools/call":
        return ok(await handleToolCall(msg.params, { cfg, fetchImpl, sqlOptions }));
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    return fail(-32603, err?.message || String(err));
  }
}

export function startMcpStdioServer(
  cfg,
  {
    input = process.stdin,
    output = process.stdout,
    onEpipe = () => process.exit(0),
    handleMessage = handleMcpMessage,
  } = {},
) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let closed = false;
  let inFlightMessages = 0;
  let stdinClosed = false;

  const maybeShutdownWorker = () => {
    if ((stdinClosed || closed) && inFlightMessages === 0) {
      void shutdownReadWorker();
    }
  };

  const closeOnEpipe = () => {
    if (closed) return;
    closed = true;
    rl.close();
    maybeShutdownWorker();
    onEpipe();
  };

  const writeJson = (payload) => {
    if (closed || output.destroyed || output.writableEnded) return;
    try {
      output.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      if (err?.code === "EPIPE") {
        closeOnEpipe();
        return;
      }
      throw err;
    }
  };

  output.on("error", (err) => {
    if (err?.code === "EPIPE") {
      closeOnEpipe();
      return;
    }
    throw err;
  });

  rl.on("close", () => {
    stdinClosed = true;
    maybeShutdownWorker();
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    inFlightMessages += 1;
    try {
      const resp = await handleMessage(parsed, { cfg });
      if (resp) {
        writeJson(resp);
      }
    } catch (err) {
      const id = parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.id !== undefined
        ? parsed.id
        : null;
      writeJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err?.message || String(err) },
      });
    } finally {
      inFlightMessages -= 1;
      maybeShutdownWorker();
    }
  });

  return rl;
}
