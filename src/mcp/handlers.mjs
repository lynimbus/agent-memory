/**
 * MCP argument validators, resource readers, and tool call handlers.
 */

import fs from "node:fs";

import { isEnabled } from "../config.mjs";
import {
  editExplicitMemoryAndRefresh,
  forgetExplicitMemoryAndRefresh,
  formatExplicitMemoriesMarkdown,
  readExplicitMemoriesMarkdownAsync,
  restoreExplicitMemoryAndRefresh,
  saveExplicitMemoryAndRefresh,
} from "../explicit.mjs";
import { getMcpResourceEmptyState } from "../i18n.mjs";
import { recommendContext } from "../recommender.mjs";
import { createStoreApi, SQL_LIMITS } from "../store.mjs";
import { parseTimeBoundMs } from "../utils.mjs";
import { MCP_ENUMS, MCP_LIMITS, MCP_TOOL_ALLOWED_KEYS } from "./schemas.mjs";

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

function parseNullableOptionalStringArg(value, name, options = {}) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return parseStringArg(value, name, options);
}

function parseExplicitMemorySelector(args) {
  const id = parseStringArg(args.id, "id", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitIdMaxLength,
  });
  const query = parseStringArg(args.query, "query", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitQueryMaxLength,
  });
  if ((!id || !id.trim()) && (!query || !query.trim())) {
    throw new Error("Either 'id' or 'query' is required");
  }
  const category = parseStringArg(args.category, "category", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitCategoryMaxLength,
  });
  const project = parseStringArg(args.project, "project", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitProjectMaxLength,
  });
  return { id, query, category, project };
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

export const MCP_RESOURCE_READERS = Object.freeze({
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

export async function handleResourceRead(uri, cfg, { ok, fail }) {
  const reader = Object.hasOwn(MCP_RESOURCE_READERS, uri) ? MCP_RESOURCE_READERS[uri] : null;
  if (!reader) {
    return fail(-32602, `Unknown resource URI: ${uri}`);
  }
  return ok({ contents: [{ uri, mimeType: "text/markdown", text: await reader(cfg) }] });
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
  const mode = parseStringArg(args.mode, "mode", {
    defaultValue: cfg.recommender.mode,
    enumValues: MCP_ENUMS.searchModes,
  });
  const { since, until } = parseDateRangeArgs(args);
  const prompt =
    mode === "raw"
      ? parseStringArg(args.query, "query", { defaultValue: "" })
      : parseStringArg(args.query, "query", { required: true });
  return recommendContext(cfg, {
    prompt,
    cwd: parseStringArg(args.cwd, "cwd", { defaultValue: null }),
    project: parseStringArg(args.project, "project", {
      defaultValue: null,
      maxLength: MCP_LIMITS.projectFilterMaxLength,
    }),
    source: parseStringArg(args.source, "source", { defaultValue: null }),
    since,
    until,
    limit: parseIntArg(args.limit, "limit", {
      defaultValue: cfg.recommender.maxSelected,
      min: MCP_LIMITS.searchLimitMin,
      max: mode === "raw" ? MCP_LIMITS.searchRawLimitMax : MCP_LIMITS.searchLimitMax,
    }),
    mode,
    fetchImpl,
    explicit: true,
    store,
    useReadWorker: true,
  });
}

async function handleMemorySessions({ store, args, warnings }) {
  const { since, until } = parseDateRangeArgs(args);
  const sessions = await store.sessionsAsync({
    source: parseStringArg(args.source, "source", { defaultValue: null }),
    since,
    until,
    project: parseStringArg(args.project, "project", {
      defaultValue: null,
      maxLength: MCP_LIMITS.projectFilterMaxLength,
    }),
    limit: parseIntArg(args.limit, "limit", {
      defaultValue: MCP_LIMITS.sessionsLimitDefault,
      min: MCP_LIMITS.sessionsLimitMin,
      max: MCP_LIMITS.sessionsLimitMax,
    }),
  });
  return {
    count: sessions.length,
    sessions,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function handleMemoryTurns({ store, args, warnings }) {
  const sessionId = parseStringArg(args.session_id, "session_id", { required: true });
  const data = await store.turnsAsync(sessionId, {
    messageId: parseStringArg(args.message_id, "message_id", { defaultValue: null }),
    before: parseIntArg(args.before, "before", {
      defaultValue: MCP_LIMITS.turnsWindowDefault,
      min: MCP_LIMITS.turnsWindowMin,
      max: MCP_LIMITS.turnsWindowMax,
    }),
    after: parseIntArg(args.after, "after", {
      defaultValue: MCP_LIMITS.turnsWindowDefault,
      min: MCP_LIMITS.turnsWindowMin,
      max: MCP_LIMITS.turnsWindowMax,
    }),
    limit: parseIntArg(args.limit, "limit", {
      defaultValue: MCP_LIMITS.turnsLimitDefault,
      min: MCP_LIMITS.turnsLimitMin,
      max: MCP_LIMITS.turnsLimitMax,
    }),
    offset: parseIntArg(args.offset, "offset", {
      defaultValue: MCP_LIMITS.offsetDefault,
      min: MCP_LIMITS.offsetMin,
    }),
  });
  const base = data ?? { found: false, session_id: sessionId };
  return warnings.length > 0 ? { ...base, warnings } : base;
}

async function handleMemorySql({ store, args, sqlOptions }) {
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
    enumValues: MCP_ENUMS.sqlTargets,
  });
  const { rows, truncated, truncatedReason } = await store.sqlAsync(sql, params, {
    ...sqlOptions,
    target,
  });
  return truncated
    ? { count: rows.length, truncated: true, truncated_reason: truncatedReason, rows }
    : { count: rows.length, truncated: false, rows };
}

async function handleMemoryRead({ cfg, store }) {
  const recentEnabled = isEnabled(cfg.recentConversations);
  const explicitEnabled = isEnabled(cfg.explicitMemories, true);
  const [memoryFile, indexFile, recentFile, explicitMemories] = await Promise.all([
    readOptionalMarkdownFile(cfg.memoryMdPath),
    readOptionalMarkdownFile(cfg.indexMdPath),
    recentEnabled ? readOptionalMarkdownFile(cfg.recentMdPath) : Promise.resolve({ exists: false, text: "" }),
    store.listExplicitAsync({ status: "active", limit: MCP_LIMITS.listLimitMax }),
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
  const content = parseStringArg(args.content, "content", {
    required: true,
    maxLength: MCP_LIMITS.explicitContentMaxLength,
  });
  const category = parseStringArg(args.category, "category", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitCategoryMaxLength,
  });
  const project = parseStringArg(args.project, "project", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitProjectMaxLength,
  });
  const { memory, inject } = await saveExplicitMemoryAndRefresh(cfg, {
    content,
    category,
    project,
    source: "mcp",
  });
  return { id: memory.id, memory, inject };
}

async function handleMemoryEdit({ cfg, args }) {
  const id = parseStringArg(args.id, "id", {
    required: true,
    maxLength: MCP_LIMITS.explicitIdMaxLength,
  });
  const content = args.content !== undefined
    ? parseStringArg(args.content, "content", {
        required: true,
        maxLength: MCP_LIMITS.explicitContentMaxLength,
      })
    : undefined;
  const category = parseNullableOptionalStringArg(args.category, "category", {
    maxLength: MCP_LIMITS.explicitCategoryMaxLength,
  });
  const project = parseNullableOptionalStringArg(args.project, "project", {
    maxLength: MCP_LIMITS.explicitProjectMaxLength,
  });
  const expectedUpdatedAt = args.expected_updated_at !== undefined
    ? parseStringArg(args.expected_updated_at, "expected_updated_at", {
        required: true,
        maxLength: MCP_LIMITS.expectedUpdatedAtMaxLength,
      })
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
  const { id, query, category, project } = parseExplicitMemorySelector(args);
  const dryRun = parseBoolArg(args.dry_run, "dry_run", { defaultValue: false });
  return await forgetExplicitMemoryAndRefresh(cfg, { id, query, category, project, dryRun });
}

async function handleMemoryRestore({ cfg, args }) {
  const { id, query, category, project } = parseExplicitMemorySelector(args);
  return await restoreExplicitMemoryAndRefresh(cfg, { id, query, category, project });
}

async function handleMemoryList({ store, args }) {
  const category = parseStringArg(args.category, "category", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitCategoryMaxLength,
  });
  const project = parseStringArg(args.project, "project", {
    defaultValue: null,
    maxLength: MCP_LIMITS.explicitProjectMaxLength,
  });
  const status = parseStringArg(args.status, "status", {
    defaultValue: "active",
    enumValues: MCP_ENUMS.explicitStatuses,
  });
  const limit = parseIntArg(args.limit, "limit", {
    defaultValue: MCP_LIMITS.listLimitDefault,
    min: MCP_LIMITS.listLimitMin,
    max: MCP_LIMITS.listLimitMax,
  });
  const offset = parseIntArg(args.offset, "offset", {
    defaultValue: MCP_LIMITS.offsetDefault,
    min: MCP_LIMITS.offsetMin,
  });
  const memories = await store.listExplicitAsync({ category, project, status, limit, offset });
  return { count: memories.length, memories };
}

export const MCP_TOOL_HANDLERS = Object.freeze({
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

export async function handleToolCall(params, { cfg, fetchImpl, sqlOptions }) {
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
    if (Object.hasOwn(MCP_TOOL_ALLOWED_KEYS, name)) {
      rejectUnknownKeys(args, MCP_TOOL_ALLOWED_KEYS[name]);
    }
    const data = await handler({ cfg, store, args, fetchImpl, sqlOptions, warnings });
    return toolResult(data);
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err?.message || err}` }], isError: true };
  }
}
