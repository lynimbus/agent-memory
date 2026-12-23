/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server.
 * Combines:
 *   - Side-model Recommender search (`memory_search`, Alma `structuredContent.memories` compatible)
 *   - Bitter Lesson L2 raw tools (`memory_sessions`, `memory_turns`, `memory_sql`)
 *   - L0/L1 Dreaming view (`memory_read` + MCP resources)
 */

import readline from "node:readline";

import { readCurrentMemory } from "./dreaming.mjs";
import { readRecentConversations } from "./recent.mjs";
import { recommendContext } from "./recommender.mjs";
import { createStoreApi, SQL_LIMITS } from "./store.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "agent-memory", version: "0.1.0" };

export const MCP_TOOLS = [
  {
    name: "memory_search",
    description:
      "Search unified cross-agent memory (Alma, Pi, Claude, Codex, Antigravity) using FTS5 + fast side-model recommender. Returns Alma-native `memories` (`[{id, content}]`).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or natural-language question." },
        cwd: { type: "string", description: "Optional current working directory." },
        limit: { type: "integer", minimum: 1, maximum: 20 },
        mode: { type: "string", enum: ["auto", "llm", "heuristic", "off"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_sessions",
    description: "List recent cross-agent conversation sessions from L2 archive and Obelisk.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Optional source filter (alma, antigravity, obelisk:pi, etc.)." },
        since: { type: "string", description: "Optional start date/ISO timestamp." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_turns",
    description: "Read verbatim conversation turns from a specific session_id (optionally centered around message_id).",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string" },
        message_id: { type: "string" },
        before: { type: "integer", minimum: 0, maximum: 100 },
        after: { type: "integer", minimum: 0, maximum: 100 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_sql",
    description:
      "Run a bounded read-only SQL query (SELECT / WITH / EXPLAIN / PRAGMA table_info; no recursive CTEs or multi-statement SQL) against the L2 archive or Obelisk SQLite DB.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: { type: "string", maxLength: SQL_LIMITS.maxSqlLength },
        params: { type: "array", maxItems: SQL_LIMITS.maxParams },
        target: { type: "string", enum: ["local", "obelisk"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_read",
    description:
      "Read the current Dreaming-synthesized L0 MEMORY.md, L0.5 RECENT.md (recent user-only conversations), and L1 INDEX.md.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export const MCP_RESOURCES = [
  { uri: "memory://MEMORY.md", name: "Unified L0 Memory", mimeType: "text/markdown" },
  { uri: "memory://RECENT.md", name: "Recent Conversations (User Messages)", mimeType: "text/markdown" },
  { uri: "memory://INDEX.md", name: "Unified L1 Topic Index", mimeType: "text/markdown" },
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
      case "resources/read": {
        const uri = msg.params?.uri;
        const { memoryMd, indexMd } = readCurrentMemory(cfg);
        if (uri === "memory://MEMORY.md") {
          return ok({ contents: [{ uri, mimeType: "text/markdown", text: memoryMd }] });
        }
        if (uri === "memory://RECENT.md") {
          return ok({ contents: [{ uri, mimeType: "text/markdown", text: readRecentConversations(cfg) }] });
        }
        if (uri === "memory://INDEX.md") {
          return ok({ contents: [{ uri, mimeType: "text/markdown", text: indexMd }] });
        }
        return fail(-32602, `Unknown resource URI: ${uri}`);
      }
      case "tools/call": {
        const name = msg.params?.name;
        const store = createStoreApi(cfg);
        try {
          const args = ensureArgsObject(msg.params?.arguments);
          if (name === "memory_search") {
            rejectUnknownKeys(args, new Set(["query", "cwd", "limit", "mode"]));
            const res = await recommendContext(cfg, {
              prompt: parseStringArg(args.query, "query", { defaultValue: "" }),
              cwd: parseStringArg(args.cwd, "cwd", { defaultValue: null }),
              limit: parseIntArg(args.limit, "limit", {
                defaultValue: cfg.recommender.maxSelected,
                min: 1,
                max: 20,
              }),
              mode: parseStringArg(args.mode, "mode", {
                defaultValue: cfg.recommender.mode,
                enumValues: ["auto", "llm", "heuristic", "off"],
              }),
              fetchImpl,
            });
            return ok(toolResult(res));
          }
          if (name === "memory_sessions") {
            rejectUnknownKeys(args, new Set(["source", "since", "limit"]));
            const sessions = store.sessions({
              source: parseStringArg(args.source, "source", { defaultValue: null }),
              since: parseStringArg(args.since, "since", { defaultValue: null }),
              limit: parseIntArg(args.limit, "limit", { defaultValue: 25, min: 1, max: 100 }),
            });
            return ok(toolResult({ count: sessions.length, sessions }));
          }
          if (name === "memory_turns") {
            rejectUnknownKeys(args, new Set(["session_id", "message_id", "before", "after", "limit", "offset"]));
            const sessionId = parseStringArg(args.session_id, "session_id", { required: true });
            const data = store.turns(sessionId, {
              messageId: parseStringArg(args.message_id, "message_id", { defaultValue: null }),
              before: parseIntArg(args.before, "before", { defaultValue: 3, min: 0, max: 100 }),
              after: parseIntArg(args.after, "after", { defaultValue: 3, min: 0, max: 100 }),
              limit: parseIntArg(args.limit, "limit", { defaultValue: 30, min: 1, max: 100 }),
              offset: parseIntArg(args.offset, "offset", { defaultValue: 0, min: 0 }),
            });
            return ok(toolResult(data ?? { found: false, session_id: sessionId }));
          }
          if (name === "memory_sql") {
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
            const payload = truncated
              ? { count: rows.length, truncated: true, truncated_reason: truncatedReason, rows }
              : { count: rows.length, truncated: false, rows };
            return ok(toolResult(payload));
          }
          if (name === "memory_read") {
            rejectUnknownKeys(args, new Set());
            return ok(toolResult({ ...readCurrentMemory(cfg), recentMd: readRecentConversations(cfg) }));
          }
          return ok({ content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true });
        } catch (err) {
          return ok({ content: [{ type: "text", text: `Error: ${err?.message || err}` }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    return fail(-32603, err?.message || String(err));
  }
}

export function startMcpStdioServer(cfg) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const resp = await handleMcpMessage(parsed, { cfg });
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
