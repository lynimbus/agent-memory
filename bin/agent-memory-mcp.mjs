#!/usr/bin/env node
import { loadConfig } from "../src/config.mjs";
import { startMcpStdioServer } from "../src/mcp.mjs";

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
