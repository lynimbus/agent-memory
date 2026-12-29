#!/usr/bin/env node
import { SERVER_INFO } from "../src/meta.mjs";

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    [
      `Usage: ${SERVER_INFO.name}-mcp [options]`,
      "",
      "Starts the agent-memory MCP JSON-RPC 2.0 server over stdio (stdin/stdout).",
      "",
      "Options:",
      "  -h, --help     Show this help message and exit",
      "  -v, --version  Show server version and exit",
      "",
      "Environment:",
      "  AGENT_MEMORY_CONFIG    Path to config.json",
      "  AGENT_MEMORY_DATA_DIR  Path to agent-memory data directory",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

if (args.includes("--version") || args.includes("-v") || args.includes("-V")) {
  process.stdout.write(`${SERVER_INFO.name} ${SERVER_INFO.version}\n`);
  process.exit(0);
}

if (process.stdin.isTTY) {
  process.stderr.write(
    `${SERVER_INFO.name}-mcp: MCP stdio server listening on stdin/stdout (JSON-RPC 2.0). Run with --help for usage.\n`,
  );
}

const [{ loadConfig }, { appendLogEntry }] = await Promise.all([
  import("../src/config.mjs"),
  import("../src/logger.mjs"),
]);

let cfg;
try {
  cfg = loadConfig();
} catch (err) {
  const message = err?.message || String(err);
  if (process.env.AGENT_MEMORY_DATA_DIR) {
    appendLogEntry(
      { dataDir: process.env.AGENT_MEMORY_DATA_DIR },
      {
        level: "error",
        component: "mcp",
        event: "mcp.startup_error",
        message,
      },
    );
  }
  process.stderr.write(`agent-memory-mcp: ${message}\n`);
  process.exit(1);
}
appendLogEntry(cfg, {
  level: "info",
  component: "mcp",
  event: "mcp.startup",
  message: "MCP stdio server starting",
  meta: { version: SERVER_INFO.version },
});
for (const w of cfg.configWarnings || []) {
  appendLogEntry(cfg, {
    level: "warn",
    component: "mcp",
    event: "mcp.config_warning",
    message: w.message,
  });
  process.stderr.write(`agent-memory-mcp: warning: ${w.message}\n`);
}
const { startMcpStdioServer } = await import("../src/mcp.mjs");
startMcpStdioServer(cfg);
