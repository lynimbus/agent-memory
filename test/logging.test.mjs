import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  COMMAND_HANDLERS,
  formatOutput,
  runArchiveCommand,
  runDreamCommand,
  runSyncCommand,
} from "../bin/agent-memory.mjs";
import { loadConfig } from "../src/config.mjs";
import {
  appendLogEntry,
  createLogger,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_MAX_FILES,
  followLogEntries,
  readLastRuns,
  readLogEntries,
  recordLastRun,
} from "../src/logger.mjs";
import { handleMcpMessage, startMcpStdioServer } from "../src/mcp.mjs";
import { makeTempDir } from "../src/utils.mjs";
import { makeFixture } from "./helpers.mjs";

test("loadConfig resolves logsDir, logPath, and logging defaults/overrides", () => {
  const root = makeTempDir("agent-memory-log-cfg-");
  try {
    const dataDir = path.join(root, "state");
    const cfgDefault = loadConfig({ dataDir, configPath: path.join(root, "missing.json") });
    assert.equal(cfgDefault.logsDir, path.join(dataDir, "logs"));
    assert.equal(cfgDefault.logPath, path.join(dataDir, "logs", "agent-memory.jsonl"));
    assert.equal(cfgDefault.logging.maxBytes, DEFAULT_LOG_MAX_BYTES);
    assert.equal(cfgDefault.logging.maxFiles, DEFAULT_LOG_MAX_FILES);

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        logging: { maxBytes: 4096, maxFiles: 5 },
      }),
    );
    const cfgCustom = loadConfig({ configPath: cfgPath });
    assert.equal(cfgCustom.logging.maxBytes, 4096);
    assert.equal(cfgCustom.logging.maxFiles, 5);
    assert.equal(cfgCustom.configWarnings.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("JSONL logger writes private-permission records, redacts secrets/payloads, and degrades safely on unwritable paths", () => {
  const root = makeTempDir("agent-memory-logger-");
  try {
    const dataDir = path.join(root, "state");
    const secret = "sk-test-secret-key-9876543210abcdef";
    const cfg = loadConfig({
      dataDir,
      apiKey: secret,
      configPath: path.join(root, "missing.json"),
    });

    const logger = createLogger(cfg, "sync");
    const ok = logger.error(
      "dream.degraded",
      `Request failed with Bearer ${secret} and api_key=supersecretvalue123`,
      {
        apiKey: secret,
        authorization: `Bearer ${secret}`,
        messages: [{ role: "user", content: "private conversation payload" }],
        prompt: "raw user prompt text",
        durationMs: 42,
      },
    );
    assert.equal(ok, true);
    assert.ok(fs.existsSync(cfg.logPath));

    if (process.platform !== "win32") {
      const dirMode = fs.statSync(cfg.logsDir).mode & 0o777;
      const fileMode = fs.statSync(cfg.logPath).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(fileMode, 0o600);
    }

    const raw = fs.readFileSync(cfg.logPath, "utf8").trim();
    assert.ok(!raw.includes(secret), "API key must be redacted from JSONL log");
    assert.ok(!raw.includes("supersecretvalue123"), "Inline api_key must be redacted");
    assert.ok(!raw.includes("private conversation payload"), "Raw conversation messages must be omitted");
    assert.ok(!raw.includes("raw user prompt text"), "Raw prompt payload must be omitted");

    const parsed = JSON.parse(raw);
    assert.equal(typeof parsed.ts, "string");
    assert.equal(parsed.level, "error");
    assert.equal(parsed.component, "sync");
    assert.equal(parsed.event, "dream.degraded");
    assert.equal(parsed.apiKey, "[REDACTED]");
    assert.equal(parsed.authorization, "[REDACTED]");
    assert.equal(parsed.messages, "[OMITTED]");
    assert.equal(parsed.prompt, "[OMITTED]");
    assert.equal(parsed.durationMs, 42);

    // Unwritable path (file where directory is expected) must degrade safely without throwing
    const blockerFile = path.join(root, "not-a-dir");
    fs.writeFileSync(blockerFile, "x");
    const badCfg = {
      ...cfg,
      logsDir: path.join(blockerFile, "logs"),
      logPath: path.join(blockerFile, "logs", "agent-memory.jsonl"),
      statePath: path.join(blockerFile, "state.json"),
    };
    assert.equal(appendLogEntry(badCfg, { level: "error", component: "cli", event: "test", message: "boom" }), false);
    assert.equal(recordLastRun(badCfg, "sync", { status: "error", durationMs: 1, error: "boom" }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("JSONL logger rotates files past maxBytes and deletes rotated archives beyond maxFiles", () => {
  const root = makeTempDir("agent-memory-rotate-");
  try {
    const dataDir = path.join(root, "state");
    const cfg = loadConfig({
      dataDir,
      logging: { maxBytes: 220, maxFiles: 2 },
      configPath: path.join(root, "missing.json"),
    });

    for (let i = 1; i <= 8; i += 1) {
      assert.equal(
        appendLogEntry(cfg, {
          level: "info",
          component: "archive",
          event: "archive.completed",
          message: `entry-${i}-${"x".repeat(60)}`,
          meta: { seq: i },
        }),
        true,
      );
    }

    assert.ok(fs.existsSync(cfg.logPath), "active log file should exist");
    assert.ok(fs.existsSync(`${cfg.logPath}.1`), "first rotated archive should exist");
    assert.ok(fs.existsSync(`${cfg.logPath}.2`), "second rotated archive should exist");
    assert.ok(!fs.existsSync(`${cfg.logPath}.3`), "archives older than maxFiles must be deleted");

    const all = readLogEntries(cfg, { tail: 50 });
    assert.ok(all.entries.length >= 3, "should read entries across rotated and active files");
    assert.equal(all.entries[all.entries.length - 1].seq, 8, "newest entry should be last");
    // Ensure chronological order
    for (let i = 1; i < all.entries.length; i += 1) {
      assert.ok(all.entries[i].seq > all.entries[i - 1].seq);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recordLastRun preserves existing state.json keys and writes atomically with 0o600 permissions", () => {
  const root = makeTempDir("agent-memory-state-");
  try {
    const dataDir = path.join(root, "state");
    const cfg = loadConfig({ dataDir, configPath: path.join(root, "missing.json") });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(cfg.statePath, JSON.stringify({ legacyField: "keep-me" }), { mode: 0o600 });

    recordLastRun(cfg, "archive", { status: "ok", durationMs: 123, error: null });
    recordLastRun(cfg, "sync", {
      status: "degraded",
      durationMs: 456,
      error: "401 Unauthorized (Bearer sk-secret-token-1234567890)",
    });

    const raw = JSON.parse(fs.readFileSync(cfg.statePath, "utf8"));
    assert.equal(raw.legacyField, "keep-me");
    assert.equal(raw.lastRuns.archive.status, "ok");
    assert.equal(raw.lastRuns.archive.durationMs, 123);
    assert.equal(raw.lastRuns.archive.error, null);
    assert.equal(raw.lastRuns.sync.status, "degraded");
    assert.equal(raw.lastRuns.sync.durationMs, 456);
    assert.ok(raw.lastRuns.sync.error.includes("[REDACTED]"));
    assert.ok(!raw.lastRuns.sync.error.includes("sk-secret-token"));

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(cfg.statePath).mode & 0o777, 0o600);
    }
    assert.deepEqual(readLastRuns(cfg), raw.lastRuns);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sync with degraded dreaming logs error JSONL entry, records degraded state.json, and surfaces in status JSON & TTY", async () => {
  const { root, cfg } = makeFixture();
  try {
    const res = await runSyncCommand(cfg, {
      callApi: async () => {
        throw new Error("HTTP 401 Invalid API key");
      },
    });
    assert.equal(res.dream.degraded, true);

    const lastRuns = readLastRuns(cfg);
    assert.equal(lastRuns.sync.status, "degraded");
    assert.match(lastRuns.sync.error, /HTTP 401 Invalid API key/);
    assert.equal(typeof lastRuns.sync.ts, "string");
    assert.equal(typeof lastRuns.sync.durationMs, "number");

    const errLogs = readLogEntries(cfg, { level: "error", component: "sync", tail: 20 });
    assert.ok(errLogs.count >= 1);
    const degradedLog = errLogs.entries.find((e) => e.event === "dream.degraded");
    assert.ok(degradedLog, "sync degraded dreaming should emit dream.degraded error entry");
    assert.match(degradedLog.message, /HTTP 401 Invalid API key/);

    // Also run archive and backup so status displays multiple lastRuns
    await runArchiveCommand(cfg, { noInject: true });
    await COMMAND_HANDLERS.backup({ cfg, positional: ["run"], flags: {} });

    const status = await COMMAND_HANDLERS.status({ cfg });
    assert.equal(status.logPath, cfg.logPath);
    assert.equal(status.lastRuns.sync.status, "degraded");
    assert.equal(status.lastRuns.archive.status, "ok");
    assert.equal(status.lastRuns.backup.status, "ok");

    const tty = formatOutput("status", status, { isTTY: true, json: false });
    assert.match(tty, /Log file:/);
    assert.match(tty, /Last runs:/);
    assert.match(tty, /sync:\s+degraded/);
    assert.match(tty, /HTTP 401 Invalid API key/);
    assert.match(tty, /archive:\s+ok/);
    assert.match(tty, /backup:\s+ok/);

    // Failed dream command logs error and records error in state.json
    await assert.rejects(
      () =>
        runDreamCommand(cfg, {
          callApi: async () => {
            throw new Error("Dream endpoint unreachable");
          },
        }),
      /Dream endpoint unreachable/,
    );
    const afterDreamFail = readLastRuns(cfg);
    assert.equal(afterDreamFail.dream.status, "error");
    assert.match(afterDreamFail.dream.error, /Dream endpoint unreachable/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI logs subcommand filters by --tail, --level, --component, supports --json and --follow, and logs uncaught CLI errors", async () => {
  const cliPath = path.resolve(process.cwd(), "bin/agent-memory.mjs");
  const root = makeTempDir("agent-memory-logs-cli-");
  try {
    const dataDir = path.join(root, "state");
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ dataDir }));
    const cfg = loadConfig({ configPath: cfgPath });

    for (let i = 1; i <= 25; i += 1) {
      appendLogEntry(cfg, {
        level: i % 2 === 0 ? "error" : "info",
        component: i % 3 === 0 ? "mcp" : "sync",
        event: `evt.${i}`,
        message: `message ${i}`,
        meta: { idx: i },
      });
    }

    // --tail 5 --level error --json
    const stdout = execFileSync(
      process.execPath,
      [cliPath, "logs", "--config", cfgPath, "--tail", "5", "--level", "error", "--json"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.logPath, cfg.logPath);
    assert.equal(parsed.count, 5);
    assert.equal(parsed.entries.length, 5);
    assert.ok(parsed.entries.every((e) => e.level === "error"));
    assert.equal(parsed.entries[4].idx, 24);

    // --component mcp --level error
    const mcpRes = await COMMAND_HANDLERS.logs({
      cfg,
      flags: { component: "mcp", level: "error", tail: "20" },
    });
    assert.ok(mcpRes.count > 0);
    assert.ok(mcpRes.entries.every((e) => e.component === "mcp" && e.level === "error"));

    // Uncaught CLI error writes cli.error entry
    let failed = false;
    try {
      execFileSync(process.execPath, [cliPath, "turns", "--config", cfgPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      failed = true;
      assert.equal(err.status, 1);
    }
    assert.equal(failed, true);
    const cliErrors = readLogEntries(cfg, { component: "cli", level: "error", tail: 10 });
    assert.ok(cliErrors.entries.some((e) => e.event === "cli.error" && /session_id is required/.test(e.message)));

    // Unit-level followLogEntries streams live appended entries
    const ac = new AbortController();
    const streamed = [];
    const followPromise = followLogEntries(cfg, {
      tail: 1,
      level: "warn",
      component: "mcp",
      signal: ac.signal,
      pollIntervalMs: 30,
      onEntry: (entry) => {
        streamed.push(entry);
        if (entry.event === "mcp.live_test") {
          ac.abort();
        }
      },
    });
    setTimeout(() => {
      appendLogEntry(cfg, {
        level: "info",
        component: "mcp",
        event: "mcp.ignored_info",
        message: "should be filtered out",
      });
      appendLogEntry(cfg, {
        level: "warn",
        component: "mcp",
        event: "mcp.live_test",
        message: "live streamed warning",
      });
    }, 50);
    await followPromise;
    assert.ok(streamed.some((e) => e.event === "mcp.live_test"));
    assert.ok(!streamed.some((e) => e.event === "mcp.ignored_info"));

    // Subprocess `agent-memory logs --follow --json` streams appended entry and exits cleanly on SIGTERM
    const child = spawn(
      process.execPath,
      [cliPath, "logs", "--config", cfgPath, "--follow", "--tail", "1", "--component", "backup", "--json"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let childOut = "";
    const gotLiveLine = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for --follow output. Captured: ${childOut}`));
      }, 5000);
      child.stdout.on("data", (chunk) => {
        childOut += chunk.toString("utf8");
        if (childOut.includes("backup.follow_probe")) {
          clearTimeout(timeout);
          child.kill("SIGTERM");
          resolve();
        }
      });
    });
    setTimeout(() => {
      appendLogEntry(cfg, {
        level: "error",
        component: "backup",
        event: "backup.follow_probe",
        message: "streamed over cli follow",
      });
    }, 150);
    await gotLiveLine;
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0);
    const liveLines = childOut
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(liveLines.some((e) => e.event === "backup.follow_probe"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio server logs parse errors, tool errors, and startup warnings to JSONL without polluting stdout", async () => {
  const root = makeTempDir("agent-memory-mcp-logs-");
  try {
    const dataDir = path.join(root, "state");
    const cfg = loadConfig({ dataDir, configPath: path.join(root, "missing.json") });

    // 1. Direct stdio server: invalid JSON-RPC payload + failing tool call
    const input = new PassThrough();
    const output = new PassThrough();
    let stdoutBuf = "";
    output.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
    });

    const rl = startMcpStdioServer(cfg, { input, output });
    input.write("not-valid-json\n");
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_turns", arguments: {} },
      })}\n`,
    );
    input.end();

    await new Promise((resolve) => rl.once("close", resolve));
    // Wait briefly for async line handler to flush
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Every single line on stdout must be valid JSON-RPC 2.0 (no diagnostic pollution)
    const stdoutLines = stdoutBuf.trim().split("\n").filter(Boolean);
    assert.equal(stdoutLines.length, 2);
    for (const line of stdoutLines) {
      const frame = JSON.parse(line);
      assert.equal(frame.jsonrpc, "2.0");
    }
    assert.equal(JSON.parse(stdoutLines[0]).error.code, -32700);
    assert.equal(JSON.parse(stdoutLines[1]).result.isError, true);

    // Also test unknown tool via handleMcpMessage
    const unknownResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nonexistent_tool", arguments: {} } },
      { cfg },
    );
    assert.equal(unknownResp.result.isError, true);

    const mcpLogs = readLogEntries(cfg, { component: "mcp", tail: 50 });
    assert.ok(mcpLogs.entries.some((e) => e.event === "mcp.parse_error" && e.level === "error"));
    assert.ok(mcpLogs.entries.some((e) => e.event === "mcp.tool_error" && e.tool === "memory_turns"));
    assert.ok(mcpLogs.entries.some((e) => e.event === "mcp.tool_unknown" && e.tool === "nonexistent_tool"));

    // 2. Subprocess bin/agent-memory-mcp.mjs logs startup + config warning without polluting stdout
    const mcpBin = path.resolve(process.cwd(), "bin/agent-memory-mcp.mjs");
    const cfgPath = path.join(root, "mcp-config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: path.join(root, "mcp-state"),
        unknownDiagnosticKey: true,
      }),
    );
    const proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", mcpBin], {
      env: { ...process.env, AGENT_MEMORY_CONFIG: cfgPath },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let procOut = "";
    let procErr = "";
    proc.stdout.on("data", (c) => {
      procOut += c.toString("utf8");
    });
    proc.stderr.on("data", (c) => {
      procErr += c.toString("utf8");
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    proc.stdin.end();
    const code = await new Promise((resolve) => proc.on("close", resolve));
    assert.equal(code, 0);
    // stdout must contain ONLY the JSON-RPC ping response
    const procLines = procOut.trim().split("\n").filter(Boolean);
    assert.equal(procLines.length, 1);
    assert.deepEqual(JSON.parse(procLines[0]), { jsonrpc: "2.0", id: 1, result: {} });
    assert.match(procErr, /unknownDiagnosticKey/);

    const mcpSubCfg = loadConfig({ configPath: cfgPath });
    const subLogs = readLogEntries(mcpSubCfg, { component: "mcp", tail: 20 });
    assert.ok(subLogs.entries.some((e) => e.event === "mcp.startup" && e.level === "info"));
    assert.ok(subLogs.entries.some((e) => e.event === "mcp.config_warning" && e.level === "warn"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
