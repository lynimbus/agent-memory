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
import { createStoreApi } from "./store.mjs";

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
        before: { type: "integer", minimum: 0 },
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_sql",
    description: "Run a read-only SQL query (SELECT / WITH / EXPLAIN / PRAGMA table_info) against the L2 archive or Obelisk SQLite DB.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: { type: "string" },
        params: { type: "array" },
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

const MCP_RESOURCE_READERS = Object.freeze({
  "memory://MEMORY.md": (cfg) => readCurrentMemory(cfg).memoryMd,
  "memory://RECENT.md": (cfg) => readRecentConversations(cfg),
  "memory://INDEX.md": (cfg) => readCurrentMemory(cfg).indexMd,
});

function handleResourceRead(uri, cfg, { ok, fail }) {
  const reader = Object.hasOwn(MCP_RESOURCE_READERS, uri) ? MCP_RESOURCE_READERS[uri] : null;
  if (!reader) {
    return fail(-32602, `Unknown resource URI: ${uri}`);
  }
  return ok({ contents: [{ uri, mimeType: "text/markdown", text: reader(cfg) }] });
}

function handleMemorySearch({ cfg, args, fetchImpl }) {
  return recommendContext(cfg, {
    prompt: args.query ?? "",
    cwd: args.cwd ?? null,
    limit: args.limit ?? cfg.recommender.maxSelected,
    mode: args.mode ?? cfg.recommender.mode,
    fetchImpl,
  });
}

function handleMemorySessions({ store, args }) {
  const sessions = store.sessions({
    source: args.source ?? null,
    since: args.since ?? null,
    limit: args.limit ?? 25,
  });
  return { count: sessions.length, sessions };
}

function handleMemoryTurns({ store, args }) {
  const data = store.turns(args.session_id, {
    messageId: args.message_id ?? null,
    before: args.before ?? 3,
    after: args.after ?? 3,
    limit: args.limit ?? 30,
    offset: args.offset ?? 0,
  });
  return data ?? { found: false, session_id: args.session_id };
}

function handleMemorySql({ store, args }) {
  const rows = store.sql(args.sql, args.params ?? [], { target: args.target ?? "local" });
  return { count: rows.length, rows };
}

function handleMemoryRead({ cfg }) {
  return { ...readCurrentMemory(cfg), recentMd: readRecentConversations(cfg) };
}

const MCP_TOOL_HANDLERS = Object.freeze({
  memory_search: handleMemorySearch,
  memory_sessions: handleMemorySessions,
  memory_turns: handleMemoryTurns,
  memory_sql: handleMemorySql,
  memory_read: handleMemoryRead,
});

async function handleToolCall(params, { cfg, fetchImpl }) {
  const name = params?.name;
  const handler = Object.hasOwn(MCP_TOOL_HANDLERS, name) ? MCP_TOOL_HANDLERS[name] : null;
  if (!handler) {
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
  try {
    const store = createStoreApi(cfg);
    const data = await handler({ cfg, store, args: params?.arguments ?? {}, fetchImpl });
    return toolResult(data);
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err?.message || err}` }], isError: true };
  }
}

export async function handleMcpMessage(msg, { cfg, fetchImpl = fetch } = {}) {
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
      case "resources/read":
        return handleResourceRead(msg.params?.uri, cfg, { ok, fail });
      case "tools/call":
        return ok(await handleToolCall(msg.params, { cfg, fetchImpl }));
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
