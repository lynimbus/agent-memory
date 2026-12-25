#!/usr/bin/env node
import "../src/suppress-warnings.mjs";

const { loadConfig } = await import("../src/config.mjs");
const { SERVER_INFO, startMcpStdioServer } = await import("../src/mcp.mjs");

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

let cfg;
try {
  cfg = loadConfig();
} catch (err) {
  process.stderr.write(`agent-memory-mcp: ${err?.message || err}\n`);
  process.exit(1);
}
for (const w of cfg.configWarnings || []) {
  process.stderr.write(`agent-memory-mcp: warning: ${w.message}\n`);
}
startMcpStdioServer(cfg);
