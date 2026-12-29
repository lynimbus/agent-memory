/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server.
 * Facade and stdio transport entry composing schema definitions (`./mcp/schemas.mjs`)
 * and resource/tool handlers (`./mcp/handlers.mjs`).
 */

import readline from "node:readline";

import { handleResourceRead, handleToolCall } from "./mcp/handlers.mjs";
import { MCP_RESOURCES, MCP_TOOLS, READ_ONLY_TOOL_ANNOTATIONS } from "./mcp/schemas.mjs";
import { SERVER_INFO } from "./meta.mjs";
import { shutdownReadWorker } from "./store/read-worker.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export { MCP_RESOURCES, MCP_TOOLS, READ_ONLY_TOOL_ANNOTATIONS, SERVER_INFO };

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
