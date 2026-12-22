#!/usr/bin/env node
import { loadConfig } from "../src/config.mjs";
import { startMcpStdioServer } from "../src/mcp.mjs";

const cfg = loadConfig();
startMcpStdioServer(cfg);
