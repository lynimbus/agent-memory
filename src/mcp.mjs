/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server.
 * Combines:
 *   - Side-model Recommender search (`memory_search`, Alma `structuredContent.memories` compatible)
 *   - Bitter Lesson L2 raw tools (`memory_sessions`, `memory_turns`, `memory_sql`)
 *   - L0/L1 Dreaming view (`memory_read` + MCP resources)
 */

import fs from "node:fs";
import readline from "node:readline";

import { isEnabled, isProjectExcluded, normalizeProjectPath } from "./config.mjs";
import {
  editExplicitMemoryAndRefresh,
  forgetExplicitMemoryAndRefresh,
  formatExplicitMemoriesMarkdown,
  readExplicitMemoriesMarkdownAsync,
  restoreExplicitMemoryAndRefresh,
  saveExplicitMemoryAndRefresh,
} from "./explicit.mjs";
import { getMcpResourceEmptyState, getTargetMemoryTemplates } from "./i18n.mjs";
import { SERVER_INFO } from "./meta.mjs";
import { buildRecentConversations } from "./recent.mjs";
import { recommendContext } from "./recommender.mjs";
import { createStoreApi, SQL_LIMITS } from "./store.mjs";
import { shutdownReadWorker } from "./store/read-worker.mjs";
import { parseTimeBoundMs } from "./utils.mjs";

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
      "Read explicit pinned memories, Dreaming-synthesized L0 MEMORY.md, L0.5 RECENT.md (recent user-only conversations), and L1 INDEX.md. Optionally filter explicit memories and recent conversations by project or cwd.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Optional project path or basename filter.",
        },
        cwd: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Optional working directory path (matches project and ancestor paths).",
        },
        include_global: {
          type: "boolean",
          description:
            "Include unscoped global explicit memories (project IS NULL) when filtering by project or cwd (default: true).",
        },
        sections: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: ["explicit", "recent", "memory", "index"] },
          description: "Optional subset of sections to read: explicit, recent, memory, index (default: all).",
        },
      },
      additionalProperties: false,
    },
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
    uriTemplate: "memory://projects/{project}/{section}",
    name: "Project-Scoped Memory Section",
    description:
      "Read project-filtered markdown for a URL-encoded project name or path. Supported sections: EXPLICIT.md, RECENT.md, OVERVIEW.md.",
    mimeType: "text/markdown",
  },
];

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

const PROJECT_RESOURCE_PREFIX = "memory://projects/";
const PROJECT_RESOURCE_SECTIONS = new Set(["EXPLICIT.md", "RECENT.md", "OVERVIEW.md"]);
const MEMORY_READ_SECTIONS = new Set(["explicit", "recent", "memory", "index"]);

function hasPathTraversalSegment(value) {
  if (typeof value !== "string") return false;
  if (value.includes("\0")) return true;
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);
}

function parseProjectResourceUri(uri) {
  if (typeof uri !== "string" || !uri.startsWith(PROJECT_RESOURCE_PREFIX)) {
    return null;
  }
  const rest = uri.slice(PROJECT_RESOURCE_PREFIX.length);
  if (!rest || rest.includes("?") || rest.includes("#")) {
    return { error: `Invalid project resource URI: ${uri}` };
  }
  const parts = rest.split("/");
  if (parts.length !== 2) {
    return { error: `Invalid project resource URI: ${uri}` };
  }
  const [rawProject, section] = parts;
  if (!rawProject || hasPathTraversalSegment(rawProject)) {
    return { error: `Invalid project in resource URI: ${uri}` };
  }
  if (!PROJECT_RESOURCE_SECTIONS.has(section)) {
    return {
      error: `Invalid section '${section}' in resource URI: expected EXPLICIT.md, RECENT.md, or OVERVIEW.md`,
    };
  }
  let decodedProject;
  try {
    decodedProject = decodeURIComponent(rawProject);
  } catch {
    return { error: `Invalid percent-encoding in resource URI: ${uri}` };
  }
  if (!decodedProject.trim() || hasPathTraversalSegment(decodedProject)) {
    return { error: `Invalid project in resource URI: ${uri}` };
  }
  const normalizedProject = normalizeProjectPath(decodedProject);
  if (!normalizedProject) {
    return { error: `Invalid project in resource URI: ${uri}` };
  }
  return { project: normalizedProject, section };
}

async function readProjectResource(cfg, { project, section }) {
  const excluded = isProjectExcluded(project, cfg.privacy?.excludedProjects);
  if (section === "EXPLICIT.md") {
    if (!isEnabled(cfg.explicitMemories, true)) {
      return "EXPLICIT.md is disabled in config.json (`explicitMemories.enabled: false`). Enable `explicitMemories` in config.json to render explicit pinned memories.";
    }
    if (excluded) return "";
    const text = await readExplicitMemoriesMarkdownAsync(cfg, { project, includeGlobal: true });
    return text || getMcpResourceEmptyState("memory://EXPLICIT.md", cfg?.language);
  }
  if (section === "RECENT.md") {
    if (!isEnabled(cfg.recentConversations)) {
      return "RECENT.md is disabled in config.json (`recentConversations.enabled: false`). Enable `recentConversations` in config.json to generate recent conversation summaries.";
    }
    if (excluded) return "";
    const built = buildRecentConversations(cfg, { project });
    return built.markdown || getMcpResourceEmptyState("memory://RECENT.md", cfg?.language);
  }
  // OVERVIEW.md
  if (excluded) return "";
  const explicitMd = isEnabled(cfg.explicitMemories, true)
    ? await readExplicitMemoriesMarkdownAsync(cfg, { project, includeGlobal: true })
    : "";
  const recentMd = isEnabled(cfg.recentConversations)
    ? buildRecentConversations(cfg, { project }).markdown
    : "";
  if (!explicitMd && !recentMd) return "";
  const t = getTargetMemoryTemplates(cfg?.language);
  const parts = [`# Project Memory: ${project}`];
  if (explicitMd) parts.push(`${t.explicitHeading}\n\n${explicitMd}`);
  if (recentMd) parts.push(`${t.recentHeading}\n\n${recentMd}`);
  return parts.join("\n\n");
}

async function handleResourceRead(uri, cfg, { ok, fail }) {
  const reader = Object.hasOwn(MCP_RESOURCE_READERS, uri) ? MCP_RESOURCE_READERS[uri] : null;
  if (reader) {
    return ok({ contents: [{ uri, mimeType: "text/markdown", text: await reader(cfg) }] });
  }
  const parsedProjectUri = parseProjectResourceUri(uri);
  if (parsedProjectUri) {
    if (parsedProjectUri.error) {
      return fail(-32602, parsedProjectUri.error);
    }
    const text = await readProjectResource(cfg, parsedProjectUri);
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
  rejectUnknownKeys(args, new Set(["query", "cwd", "project", "source", "since", "until", "limit", "mode"]));
  const mode = parseStringArg(args.mode, "mode", {
    defaultValue: cfg.recommender.mode,
    enumValues: ["auto", "llm", "heuristic", "off", "raw"],
  });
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
    fetchImpl,
    explicit: true,
    store,
    useReadWorker: true,
  });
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

function parseMemoryReadSections(rawSections) {
  if (rawSections === undefined) {
    return MEMORY_READ_SECTIONS;
  }
  if (!Array.isArray(rawSections) || rawSections.length === 0) {
    throw new Error("Invalid parameter 'sections': expected a non-empty array of explicit, recent, memory, index");
  }
  const out = new Set();
  for (const item of rawSections) {
    if (typeof item !== "string" || !MEMORY_READ_SECTIONS.has(item)) {
      throw new Error(
        `Invalid parameter 'sections': '${String(item)}' must be one of explicit, recent, memory, index`,
      );
    }
    out.add(item);
  }
  return out;
}

async function handleMemoryRead({ cfg, store, args }) {
  rejectUnknownKeys(args, new Set(["project", "cwd", "include_global", "sections"]));
  const project =
    args.project !== undefined
      ? parseStringArg(args.project, "project", { required: true, maxLength: 500 })
      : null;
  const cwd =
    args.cwd !== undefined
      ? parseStringArg(args.cwd, "cwd", { required: true, maxLength: 500 })
      : null;
  const includeGlobal = parseBoolArg(args.include_global, "include_global", { defaultValue: true });
  const requestedSections = parseMemoryReadSections(args.sections);

  const normProject = project ? normalizeProjectPath(project) : "";
  const normCwd = cwd ? normalizeProjectPath(cwd) : "";
  const resolvedProject = normProject || normCwd || null;
  const allowAncestor = !normProject && Boolean(normCwd);
  const excluded = Boolean(resolvedProject && isProjectExcluded(resolvedProject, cfg.privacy?.excludedProjects));

  const recentEnabled = isEnabled(cfg.recentConversations);
  const explicitEnabled = isEnabled(cfg.explicitMemories, true);
  const wantMemory = requestedSections.has("memory");
  const wantIndex = requestedSections.has("index");
  const wantRecent = requestedSections.has("recent");
  const wantExplicit = requestedSections.has("explicit");

  const [memoryFile, indexFile, recentFile, explicitMemories] = await Promise.all([
    wantMemory ? readOptionalMarkdownFile(cfg.memoryMdPath) : Promise.resolve({ exists: true, text: "" }),
    wantIndex ? readOptionalMarkdownFile(cfg.indexMdPath) : Promise.resolve({ exists: true, text: "" }),
    !wantRecent || !recentEnabled
      ? Promise.resolve({ exists: true, text: "" })
      : resolvedProject
        ? Promise.resolve({
            exists: true,
            text: excluded
              ? ""
              : buildRecentConversations(cfg, {
                  project: resolvedProject,
                  allowAncestor,
                  store,
                }).markdown,
          })
        : readOptionalMarkdownFile(cfg.recentMdPath),
    !wantExplicit || excluded
      ? Promise.resolve([])
      : store.listExplicitAsync({
          status: "active",
          limit: 200,
          ...(resolvedProject
            ? {
                project: resolvedProject,
                allowAncestor,
                includeGlobal,
                matchProjectPath: true,
              }
            : {}),
        }),
  ]);
  const missingFiles = [];
  const disabledFiles = [];
  if (wantMemory && !memoryFile.exists) missingFiles.push("MEMORY.md");
  if (wantIndex && !indexFile.exists) missingFiles.push("INDEX.md");
  if (wantRecent) {
    if (!recentEnabled) {
      disabledFiles.push("RECENT.md");
    } else if (!resolvedProject && !recentFile.exists) {
      missingFiles.push("RECENT.md");
    }
  }
  if (wantExplicit && !explicitEnabled) {
    disabledFiles.push("EXPLICIT.md");
  }
  return {
    memoryMd: memoryFile.text,
    indexMd: indexFile.text,
    recentMd: recentFile.text,
    explicitMd: wantExplicit ? formatExplicitMemoriesMarkdown(cfg, explicitMemories) : "",
    explicitMemories,
    initialized: missingFiles.length === 0,
    missingFiles,
    disabledFiles,
    ...(resolvedProject ? { project: resolvedProject } : {}),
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
          capabilities: { tools: {}, resources: {} },
          serverInfo: SERVER_INFO,
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: MCP_TOOLS });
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
