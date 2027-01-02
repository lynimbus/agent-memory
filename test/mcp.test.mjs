import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test, { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { COMMAND_REGISTRY, formatCommandHelp } from "../src/cli.mjs";
import { collectAll } from "../src/collectors.mjs";
import { loadConfig } from "../src/config.mjs";
import { prepareDreaming, runDreaming } from "../src/dreaming.mjs";
import { readExplicitMemoriesMarkdown } from "../src/explicit.mjs";
import { getMcpResourceDisabledState } from "../src/i18n.mjs";
import {
  MCP_PROTOCOL_VERSION,
  MCP_RESOURCES,
  MCP_TOOLS,
  SERVER_INFO,
  handleMcpMessage,
  startMcpStdioServer,
} from "../src/mcp.mjs";
import { refreshRecentConversations } from "../src/recent.mjs";
import { recommendContext } from "../src/recommender.mjs";
import {
  SQL_LIMITS,
  createStoreApi,
  ingestBatch,
  openArchiveDb,
  withArchiveDb,
} from "../src/store.mjs";
import { getReadWorkerThreadId, shutdownReadWorker, terminateReadWorker } from "../src/store/read-worker.mjs";
import { OBELISK_VISIBLE_MESSAGE_FILTER, queryObeliskSessions, searchObeliskDb } from "../src/store/obelisk.mjs";
import {
  CANONICAL_AGENT_SOURCES,
  CANONICAL_SEARCH_SOURCES,
  CANONICAL_SESSION_SOURCES,
} from "../src/store/source-filter.mjs";
import { queryLocalSessions, saveExplicitMemory } from "../src/store/sqlite.mjs";
import { injectTargets, installTargetIntegrations, uninstallTargetIntegrations } from "../src/targets.mjs";
import { makeTempDir, stripPrivateTags } from "../src/utils.mjs";
import { createMinimalObeliskDb, createObeliskDb, execFileAsync, makeFixture } from "./helpers.mjs";

test("Recommender uses side-model when available, falls back to heuristic on failure, and serves MCP", async () => {
  const { root, cfg, piDir, agyDir, almaDir } = makeFixture();
  try {
    collectAll(cfg);

    // Low-info prompt skipped immediately
    const skip = await recommendContext(cfg, { prompt: "好的" });
    assert.equal(skip.mode, "skipped");
    assert.equal(skip.memories.length, 0);

    // Side-model failure falls back cleanly to heuristic
    const fb = await recommendContext(cfg, {
      prompt: "上次 valgrind 复现 sing-box 内存泄漏的命令是什么",
      fetchImpl: async () => {
        throw new Error("timeout");
      },
    });
    assert.equal(fb.mode, "heuristic");
    assert.equal(fb.fallback, true);
    assert.ok(fb.memories.length >= 1);
    assert.match(fb.rendered, /valgrind/);

    // MCP tools/call memory_search returns Alma-compatible structuredContent.memories
    const mcpRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "Magpie 3425", mode: "heuristic" } },
      },
      { cfg },
    );
    assert.ok(mcpRes.result.structuredContent.memories.length >= 1);

    // Target integration installation
    const installed = await installTargetIntegrations(cfg, {
      mcpCommand: "/nix/store/fake/bin/agent-memory-mcp",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });
    assert.equal(installed.almaMcp.changed, true);
    assert.equal(installed.antigravityMcp.changed, true);
    assert.equal(installed.piExtension.changed, true);
    const installedPiExt = fs.readFileSync(path.join(piDir, "extensions", "agent-memory.ts"), "utf8");
    assert.match(installedPiExt, /\/nix\/store\/fake\/bin\/agent-memory-mcp/);
    assert.doesNotMatch(installedPiExt, /__AGENT_MEMORY_MCP__/);
    assert.ok(JSON.parse(fs.readFileSync(path.join(agyDir, "mcp_config.json"), "utf8")).mcpServers["agent-memory"]);
    assert.ok(JSON.parse(fs.readFileSync(path.join(almaDir, "mcp.json"), "utf8")).mcpServers["agent-memory"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP handleMcpMessage dispatches all 10 tools, 4 resources, notifications, and error contracts", async () => {
  assert.equal(MCP_PROTOCOL_VERSION, "2024-11-05");
  assert.equal(SERVER_INFO.name, "agent-memory");
  assert.equal(MCP_TOOLS.length, 11);
  assert.equal(MCP_RESOURCES.length, 4);
  assert.equal(typeof startMcpStdioServer, "function");

  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Memory\n- NixOS",
        index_md: "- [2026-12-23 | alma | alma:t1] valgrind",
        summary: "seed",
      }),
    });
    refreshRecentConversations(cfg);

    // Invalid request (-32600)
    const invalid = await handleMcpMessage({ jsonrpc: "1.0", id: 9 }, { cfg });
    assert.equal(invalid.error.code, -32600);

    // Unknown method (-32601)
    const unknownMethod = await handleMcpMessage({ jsonrpc: "2.0", id: 10, method: "nope/method" }, { cfg });
    assert.equal(unknownMethod.error.code, -32601);

    // Notification returns null silently
    const notif = await handleMcpMessage({ jsonrpc: "2.0", method: "ping" }, { cfg });
    assert.equal(notif, null);

    // All 3 resources + unknown resource (-32602)
    for (const [uri, pattern] of [
      ["memory://MEMORY.md", /NixOS/],
      ["memory://RECENT.md", /valgrind|Magpie/],
      ["memory://INDEX.md", /valgrind/],
    ]) {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri } },
        { cfg },
      );
      assert.equal(res.result.contents[0].uri, uri);
      assert.equal(res.result.contents[0].mimeType, "text/markdown");
      assert.match(res.result.contents[0].text, pattern);
    }
    const badRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 12, method: "resources/read", params: { uri: "memory://MISSING.md" } },
      { cfg },
    );
    assert.equal(badRes.error.code, -32602);
    assert.match(badRes.error.message, /Unknown resource URI: memory:\/\/MISSING\.md/);

    // tools/list exposes accurate MCP annotations for all read-only and mutating tools
    const listToolsRes = await handleMcpMessage({ jsonrpc: "2.0", id: 19, method: "tools/list", params: {} }, { cfg });
    const listedTools = listToolsRes.result.tools;
    assert.equal(listedTools.length, MCP_TOOLS.length);
    const toolsByName = new Map(listedTools.map((t) => [t.name, t]));
    const expectedReadOnlyAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
    for (const toolName of [
      "memory_search",
      "memory_sessions",
      "memory_turns",
      "memory_sql",
      "memory_read",
      "memory_list",
    ]) {
      assert.deepEqual(
        toolsByName.get(toolName)?.annotations,
        expectedReadOnlyAnnotations,
        `Expected read-only annotations on ${toolName}`,
      );
    }
    assert.deepEqual(toolsByName.get("memory_save")?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(toolsByName.get("memory_edit")?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(toolsByName.get("memory_restore")?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(toolsByName.get("memory_forget")?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });

    // All 5 tools
    const searchRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "memory_search", arguments: { query: "valgrind", mode: "heuristic" } } },
      { cfg },
    );
    assert.ok(Array.isArray(searchRes.result.structuredContent.memories));

    const sessionsRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "memory_sessions", arguments: { limit: 10 } } },
      { cfg },
    );
    assert.equal(sessionsRes.result.structuredContent.count, 2);
    const firstSessionId = sessionsRes.result.structuredContent.sessions[0].id;

    const turnsRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: firstSessionId } } },
      { cfg },
    );
    assert.ok(turnsRes.result.structuredContent.messages.length >= 1);

    const missingTurnsRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: "nonexistent" } } },
      { cfg },
    );
    assert.deepEqual(missingTurnsRes.result.structuredContent, { found: false, session_id: "nonexistent" });

    const sqlRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "memory_sql", arguments: { sql: "SELECT COUNT(*) AS c FROM messages" } } },
      { cfg },
    );
    assert.equal(sqlRes.result.structuredContent.count, 1);
    assert.equal(Number(sqlRes.result.structuredContent.rows[0].c), 4);

    const readRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg },
    );
    assert.match(readRes.result.structuredContent.memoryMd, /NixOS/);
    assert.match(readRes.result.structuredContent.indexMd, /valgrind/);
    assert.match(readRes.result.structuredContent.recentMd, /valgrind|Magpie/);

    // Unknown tool & runtime error return isError: true
    const unknownTool = await handleMcpMessage(
      { jsonrpc: "2.0", id: 26, method: "tools/call", params: { name: "memory_nope", arguments: {} } },
      { cfg },
    );
    assert.equal(unknownTool.result.isError, true);
    assert.match(unknownTool.result.content[0].text, /Unknown tool: memory_nope/);

    const errTool = await handleMcpMessage(
      { jsonrpc: "2.0", id: 27, method: "tools/call", params: { name: "memory_sql", arguments: { sql: "DELETE FROM messages" } } },
      { cfg },
    );
    assert.equal(errTool.result.isError, true);
    assert.match(errTool.result.content[0].text, /Error: .*read-only/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension pre-filters low-info prompts, reuses persistent MCP worker, and respawns after crash", async () => {
  const { root, cfg, piDir } = makeFixture();
  const pidsFile = path.join(root, "worker-pids.log");
  const readPids = () =>
    fs.existsSync(pidsFile)
      ? fs
          .readFileSync(pidsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number)
      : [];

  try {
    collectAll(cfg);

    const configPath = path.join(root, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        recommender: { enabled: true, mode: "heuristic" },
        sources: cfg.sources,
      }),
    );

    const mcpEntryUrl = pathToFileURL(path.resolve("bin/agent-memory-mcp.mjs")).href;
    const wrapperBin = path.join(root, "mock-agent-memory-mcp.mjs");
    fs.writeFileSync(
      wrapperBin,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        `process.env.AGENT_MEMORY_CONFIG = ${JSON.stringify(configPath)};`,
        `fs.appendFileSync(${JSON.stringify(pidsFile)}, \`\${process.pid}\\n\`);`,
        `await import(${JSON.stringify(mcpEntryUrl)});`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const installed = await installTargetIntegrations(cfg, {
      mcpCommand: wrapperBin,
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });
    assert.equal(installed.piExtension.changed, true);

    const extPath = path.join(piDir, "extensions", "agent-memory.ts");
    const { default: agentMemoryExtension } = await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`);

    const handlers = new Map();
    agentMemoryExtension({
      on(eventName, handler) {
        handlers.set(eventName, handler);
      },
    });
    const beforeAgentStart = handlers.get("before_agent_start");
    assert.equal(typeof beforeAgentStart, "function");

    // 1. Low-information prompt skips locally without spawning the worker
    const lowInfoSections = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "hi", systemPromptOptions: { sections: lowInfoSections } },
      { cwd: root },
    );
    assert.equal("recalled_memory" in lowInfoSections, false);
    assert.deepEqual(readPids(), []);

    // 2. First substantive prompt lazily spawns the MCP worker and injects recalled_memory
    const turn1Sections = {};
    await beforeAgentStart(
      {
        messageType: "user",
        prompt: "如何用 valgrind 复现 sing-box 内存泄漏？",
        systemPromptOptions: { sections: turn1Sections },
      },
      { cwd: root },
    );
    assert.match(turn1Sections.recalled_memory ?? "", /valgrind/);
    const pidsAfterTurn1 = readPids();
    assert.equal(pidsAfterTurn1.length, 1);

    // 3. Second substantive prompt reuses the same worker process
    const turn2Sections = {};
    await beforeAgentStart(
      {
        messageType: "user",
        prompt: "Magpie 端口 3425 配置",
        systemPromptOptions: { sections: turn2Sections },
      },
      { cwd: root },
    );
    assert.match(turn2Sections.recalled_memory ?? "", /3425/);
    assert.deepEqual(readPids(), pidsAfterTurn1);

    // 4. Chinese low-information prompt clears recalled_memory without spawning
    const zhLowInfoSections = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "好的", systemPromptOptions: { sections: zhLowInfoSections } },
      { cwd: root },
    );
    assert.equal("recalled_memory" in zhLowInfoSections, false);
    assert.deepEqual(readPids(), pidsAfterTurn1);

    // 5. Unexpected worker termination triggers automatic respawn on the next turn
    process.kill(pidsAfterTurn1[0], "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const turn3Sections = {};
    await beforeAgentStart(
      {
        messageType: "user",
        prompt: "valgrind sing-box 内存泄漏",
        systemPromptOptions: { sections: turn3Sections },
      },
      { cwd: root },
    );
    assert.match(turn3Sections.recalled_memory ?? "", /valgrind/);
    const pidsAfterRespawn = readPids();
    assert.equal(pidsAfterRespawn.length, 2);
    assert.notEqual(pidsAfterRespawn[1], pidsAfterRespawn[0]);
  } finally {
    for (const pid of readPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_sql enforces query restrictions, row/byte caps, and allows valid read-only queries", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    // Valid SELECT, non-recursive WITH (including chained CTEs and column-name overlap), EXPLAIN, PRAGMA table_info, and trailing semicolon
    for (const sql of [
      "SELECT COUNT(*) AS c FROM messages;",
      "WITH s AS (SELECT id FROM sessions) SELECT COUNT(*) AS c FROM s",
      "WITH a AS (SELECT id FROM sessions), b AS (SELECT id FROM a) SELECT COUNT(*) AS c FROM b",
      "WITH source AS (SELECT source FROM messages) SELECT COUNT(*) AS c FROM source",
      "WITH c AS (SELECT id FROM messages AS c) SELECT COUNT(*) AS c FROM c",
      "SELECT 'WITH RECURSIVE printf(1) format(1)' AS literal_text",
      "EXPLAIN SELECT * FROM messages LIMIT 1",
      "PRAGMA table_info(messages)",
    ]) {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_sql", arguments: { sql } } },
        { cfg },
      );
      assert.notEqual(res.result.isError, true, `Expected valid query to succeed: ${sql}`);
      assert.ok(res.result.structuredContent.count >= 1);
    }

    // Reject recursive CTEs (WITH RECURSIVE and keyword-less, unquoted and quoted), multi-statement, oversized SQL, and blob/string generators
    const rejectedQueries = [
      "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 50000) SELECT n FROM c",
      "WITH /* bypass */ RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 10) SELECT n FROM c",
      "WITH c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x < 10) SELECT count(*) AS n FROM c",
      'WITH "c"(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM "c" WHERE x < 10) SELECT count(*) AS n FROM "c"',
      "WITH `c`(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM `c` WHERE x < 10) SELECT count(*) AS n FROM `c`",
      "WITH [c](x) AS (VALUES(1) UNION ALL SELECT x+1 FROM [c] WHERE x < 10) SELECT count(*) AS n FROM [c]",
      'WITH "C"(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x < 10) SELECT count(*) AS n FROM c',
      "WITH c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM (c) WHERE x < 10) SELECT count(*) AS n FROM c",
      "WITH c(x) AS NOT MATERIALIZED (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x < 10) SELECT count(*) AS n FROM c",
      "EXPLAIN WITH c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x < 10) SELECT count(*) AS n FROM c",
      "SELECT 1; SELECT 2",
      `SELECT '${"a".repeat(SQL_LIMITS.maxSqlLength)}'`,
      "SELECT zeroblob(10000000)",
      "SELECT randomblob(10000000)",
      "SELECT length(printf('%.*c', 1000000, 'a')) AS len",
      "SELECT length(format('%.*c', 1000000, 'a')) AS len",
      'SELECT "printf"(\'%s\', \'a\')',
      "SELECT `format`('%s', 'a')",
      "SELECT [zeroblob](10)",
      'SELECT "randomblob"(10)',
    ];
    for (const sql of rejectedQueries) {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_sql", arguments: { sql } } },
        { cfg },
      );
      assert.equal(res.result.isError, true, `Expected query to be rejected: ${sql.slice(0, 80)}`);
    }

    // Seed extra rows to test row cap and byte cap truncation
    const db = new DatabaseSync(cfg.archiveDbPath);
    db.exec("CREATE TABLE bench (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
    const ins = db.prepare("INSERT INTO bench VALUES (?, ?)");
    for (let i = 1; i <= 30; i += 1) {
      ins.run(i, `row-payload-${i}-${"x".repeat(40)}`);
    }
    db.close();

    const rowCapped = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_sql", arguments: { sql: "SELECT id, payload FROM bench ORDER BY id" } } },
      { cfg, sqlOptions: { maxRows: 10 } },
    );
    assert.notEqual(rowCapped.result.isError, true);
    assert.equal(rowCapped.result.structuredContent.count, 10);
    assert.equal(rowCapped.result.structuredContent.truncated, true);
    assert.equal(rowCapped.result.structuredContent.truncated_reason, "row_limit");

    const byteCapped = await handleMcpMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_sql", arguments: { sql: "SELECT id, payload FROM bench ORDER BY id" } } },
      { cfg, sqlOptions: { maxBytes: 220 } },
    );
    assert.notEqual(byteCapped.result.isError, true);
    assert.ok(byteCapped.result.structuredContent.count >= 1 && byteCapped.result.structuredContent.count < 30);
    assert.equal(byteCapped.result.structuredContent.truncated, true);
    assert.equal(byteCapped.result.structuredContent.truncated_reason, "byte_limit");

    // Single row exceeding maxBytes returns a clear error
    const singleOversized = await handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_sql", arguments: { sql: "SELECT id, payload FROM bench LIMIT 1" } } },
      { cfg, sqlOptions: { maxBytes: 64 } },
    );
    assert.equal(singleOversized.result.isError, true);
    assert.match(singleOversized.result.content[0].text, /maximum output size/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_sql runs off the main event loop and enforces worker timeout without blocking ping", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    // Seed a table large enough that a 4-way cross-join takes well over 250ms
    const db = new DatabaseSync(cfg.archiveDbPath);
    db.exec("CREATE TABLE spin (id INTEGER PRIMARY KEY)");
    const ins = db.prepare("INSERT INTO spin VALUES (?)");
    for (let i = 1; i <= 120; i += 1) {
      ins.run(i);
    }
    db.close();

    const heavyPromise = handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_sql",
          arguments: { sql: "SELECT COUNT(*) AS total FROM spin a, spin b, spin c, spin d" },
        },
      },
      { cfg, sqlOptions: { timeoutMs: 250 } },
    );

    const pingStart = Date.now();
    const pingRes = await handleMcpMessage({ jsonrpc: "2.0", id: 5, method: "ping", params: {} }, { cfg });
    const pingElapsedMs = Date.now() - pingStart;

    assert.deepEqual(pingRes.result, {});
    assert.ok(pingElapsedMs < 150, `Expected ping not to be blocked by SQL worker (took ${pingElapsedMs}ms)`);

    const heavyRes = await heavyPromise;
    assert.equal(heavyRes.result.isError, true);
    assert.match(heavyRes.result.content[0].text, /timed out/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_sql exposes inline local/obelisk schemas, coerces boolean params, and returns guided path-free errors", async () => {
  const { root, cfg } = makeFixture();
  try {
    // 1. tools/list returns concise local + obelisk schema metadata and discovery hints
    const listRes = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { cfg });
    const sqlTool = listRes.result.tools.find((t) => t.name === "memory_sql");
    assert.ok(sqlTool, "Expected memory_sql tool in tools/list");
    for (const token of [
      "sessions",
      "messages",
      "messages_fts",
      "ingest_meta",
      "content",
      "created_at",
      "project_path",
      "started_at",
      "ended_at",
      "text",
      "timestamp",
      "uuid",
      "visibility",
      "is_meta",
      "sqlite_master",
      "PRAGMA table_info",
    ]) {
      assert.ok(sqlTool.description.includes(token), `Expected memory_sql description to mention ${token}`);
    }
    assert.ok(sqlTool.description.length < 1200, `Expected concise memory_sql description, got ${sqlTool.description.length} chars`);
    assert.match(sqlTool.inputSchema.properties.sql.description, /SELECT/i);
    assert.match(sqlTool.inputSchema.properties.params.description, /boolean/i);
    assert.match(sqlTool.inputSchema.properties.target.description, /local.*obelisk/i);

    // 2. Missing local SQLite archive file returns a path-free actionable error (before collectAll)
    const missingLocalRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_sql", arguments: { sql: "SELECT 1" } } },
      { cfg },
    );
    assert.equal(missingLocalRes.result.isError, true);
    const missingLocalText = missingLocalRes.result.content[0].text;
    assert.match(missingLocalText, /missing/i);
    assert.match(missingLocalText, /ingest|archive|config/i);
    assert.equal(missingLocalText.includes(cfg.archiveDbPath), false, "Must not expose local archive path");
    assert.equal(missingLocalText.includes(root), false, "Must not expose root filesystem path");

    // 3. Disabled Obelisk target returns a clear error suggesting target 'local' with no 'null' path
    const disabledObeliskCfg = loadConfig({
      dataDir: cfg.dataDir,
      sources: {
        alma: cfg.sources.alma,
        antigravity: cfg.sources.antigravity,
        obelisk: { enable: false, dbPath: path.join(root, "secret-obelisk.db") },
      },
    });
    const disabledObeliskRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT 1", target: "obelisk" } },
      },
      { cfg: disabledObeliskCfg },
    );
    assert.equal(disabledObeliskRes.result.isError, true);
    const disabledText = disabledObeliskRes.result.content[0].text;
    assert.match(disabledText, /obelisk.*disabled/i);
    assert.match(disabledText, /local/i);
    assert.equal(/\bnull\b/i.test(disabledText), false, `Must not include 'null' path string: ${disabledText}`);
    assert.equal(disabledText.includes(root), false, "Must not expose filesystem path");

    // 4. Enabled-but-missing Obelisk DB file returns a path-free actionable error
    const missingObeliskPath = path.join(root, "missing-obelisk.db");
    const missingObeliskCfg = loadConfig({
      dataDir: cfg.dataDir,
      sources: {
        alma: cfg.sources.alma,
        antigravity: cfg.sources.antigravity,
        obelisk: { enable: true, dbPath: missingObeliskPath },
      },
    });
    const missingObeliskRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT 1", target: "obelisk" } },
      },
      { cfg: missingObeliskCfg },
    );
    assert.equal(missingObeliskRes.result.isError, true);
    const missingObeliskText = missingObeliskRes.result.content[0].text;
    assert.match(missingObeliskText, /obelisk.*missing/i);
    assert.equal(missingObeliskText.includes(missingObeliskPath), false, "Must not expose Obelisk DB path");
    assert.equal(missingObeliskText.includes(root), false, "Must not expose root filesystem path");

    // 5. Boolean parameter coercion on local and Obelisk DBs without driver errors
    collectAll(cfg);

    const boolLocalTrue = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT ? AS flag_true, ? AS flag_false", params: [true, false] } },
      },
      { cfg },
    );
    assert.notEqual(boolLocalTrue.result.isError, true, boolLocalTrue.result.content?.[0]?.text);
    assert.deepEqual(boolLocalTrue.result.structuredContent.rows, [{ flag_true: 1, flag_false: 0 }]);

    // Unsupported parameter types are still rejected by validateSqlParams
    const badParamRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT ?", params: [{ nested: true }] } },
      },
      { cfg },
    );
    assert.equal(badParamRes.result.isError, true);
    assert.match(badParamRes.result.content[0].text, /unsupported type/i);

    // Seed an Obelisk DB and filter by boolean is_meta = ?
    const obeliskDbPath = path.join(root, "obelisk-bool.db");
    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER);
    `);
    obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "ob-1", "pi", "Bool test", "/repo", "2026-12-20T00:00:00Z", "2026-12-20T00:05:00Z", 2,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m-vis", "ob-1", "user", "normal message", "2026-12-20T00:01:00Z", "visible", 0,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m-meta", "ob-1", "system", "meta message", "2026-12-20T00:02:00Z", "visible", 1,
    );
    obDb.close();

    const obCfg = loadConfig({
      dataDir: cfg.dataDir,
      sources: {
        alma: cfg.sources.alma,
        antigravity: cfg.sources.antigravity,
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });
    const obFalseRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "memory_sql",
          arguments: { sql: "SELECT uuid, text FROM messages WHERE is_meta = ?", params: [false], target: "obelisk" },
        },
      },
      { cfg: obCfg },
    );
    assert.notEqual(obFalseRes.result.isError, true, obFalseRes.result.content?.[0]?.text);
    assert.deepEqual(obFalseRes.result.structuredContent.rows, [{ uuid: "m-vis", text: "normal message" }]);

    const obTrueRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "memory_sql",
          arguments: { sql: "SELECT uuid, text FROM messages WHERE is_meta = ?", params: [true], target: "obelisk" },
        },
      },
      { cfg: obCfg },
    );
    assert.notEqual(obTrueRes.result.isError, true, obTrueRes.result.content?.[0]?.text);
    assert.deepEqual(obTrueRes.result.structuredContent.rows, [{ uuid: "m-meta", text: "meta message" }]);

    // 6. Single row exceeding SQL_LIMITS.maxBytes (262144 bytes) reports row size, limit, and substr() guidance
    const db = new DatabaseSync(cfg.archiveDbPath);
    db.exec("CREATE TABLE oversized_rows (id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
    const hugeContent = "A".repeat(SQL_LIMITS.maxBytes + 8192);
    db.prepare("INSERT INTO oversized_rows VALUES (1, ?)").run(hugeContent);
    db.close();

    const oversizedRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT id, content FROM oversized_rows LIMIT 1" } },
      },
      { cfg },
    );
    assert.equal(oversizedRes.result.isError, true);
    const oversizedText = oversizedRes.result.content[0].text;
    assert.match(oversizedText, /maximum output size/i);
    assert.match(oversizedText, new RegExp(`${SQL_LIMITS.maxBytes}\\s+bytes`));
    assert.match(oversizedText, /\b\d{6,}\s+bytes\b/);
    assert.match(oversizedText, /substr\(/i);
    assert.match(oversizedText, /fewer columns/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP tools enforce declared inputSchema bounds and reject invalid arguments", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    const invalidCalls = [
      { name: "memory_sessions", arguments: { limit: 101 } },
      { name: "memory_sessions", arguments: { limit: 0 } },
      { name: "memory_sessions", arguments: { limit: "10" } },
      { name: "memory_sessions", arguments: { unknown_field: true } },
      { name: "memory_turns", arguments: {} },
      { name: "memory_turns", arguments: { session_id: "alma:t1", limit: 101 } },
      { name: "memory_turns", arguments: { session_id: "alma:t1", before: 101 } },
      { name: "memory_turns", arguments: { session_id: "alma:t1", after: -1 } },
      { name: "memory_turns", arguments: { session_id: "alma:t1", offset: -1 } },
      { name: "memory_search", arguments: { query: "test", limit: 21 } },
      { name: "memory_search", arguments: { query: "test", mode: "bogus" } },
      { name: "memory_sql", arguments: { sql: "SELECT 1", target: "remote" } },
      { name: "memory_sql", arguments: { sql: "SELECT 1", params: "not-array" } },
      { name: "memory_sql", arguments: { sql: "SELECT 1", params: new Array(SQL_LIMITS.maxParams + 1).fill(1) } },
      { name: "memory_read", arguments: { extra: 1 } },
      { name: "memory_save", arguments: {} },
      { name: "memory_save", arguments: { content: "   " } },
      { name: "memory_save", arguments: { content: "ok", extra: 1 } },
      { name: "memory_forget", arguments: {} },
      { name: "memory_forget", arguments: { id: "   " } },
      { name: "memory_forget", arguments: { id: "mem_1", extra: 1 } },
      { name: "memory_list", arguments: { status: "deleted" } },
      { name: "memory_list", arguments: { limit: 0 } },
      { name: "memory_list", arguments: { limit: 201 } },
      { name: "memory_list", arguments: { offset: -1 } },
      { name: "memory_list", arguments: { extra: 1 } },
    ];

    for (let i = 0; i < invalidCalls.length; i += 1) {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 100 + i, method: "tools/call", params: invalidCalls[i] },
        { cfg },
      );
      assert.equal(res.result.isError, true, `Expected error for ${JSON.stringify(invalidCalls[i])}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_save, memory_list, memory_forget, memory_read, memory://EXPLICIT.md, and read-only memory_sql", async () => {
  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Network/LLM call forbidden on explicit memory write/list/forget path");
  };
  try {
    // 1. Save two explicit memories via MCP (no network/LLM calls)
    const save1 = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_save",
          arguments: {
            content: "Always run node --test before pushing commits",
            category: "convention",
            project: "agent-memory",
          },
        },
      },
      { cfg },
    );
    assert.equal(save1.result.isError, undefined);
    const id1 = save1.result.structuredContent.id;
    assert.match(id1, /^mem_[0-9a-f]{12}$/);
    assert.equal(save1.result.structuredContent.inject.skipped, false);

    const save2 = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_save",
          arguments: {
            content: "默认使用中文回复技术方案，代码注释保持英文",
            category: "preference",
          },
        },
      },
      { cfg },
    );
    const id2 = save2.result.structuredContent.id;

    // 2. Target files refreshed immediately with pinned section & Magpie preserved
    const almaMem = fs.readFileSync(path.join(almaDir, "MEMORY.md"), "utf8");
    const piAgents = fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8");
    const agyGemini = fs.readFileSync(path.join(agyDir, "GEMINI.md"), "utf8");
    for (const text of [almaMem, piAgents, agyGemini]) {
      assert.match(text, /Pinned Explicit Memories/);
      assert.match(text, /Always run node --test before pushing commits/);
      assert.match(text, /默认使用中文回复技术方案/);
    }
    assert.match(piAgents, /magpie:begin/);
    assert.match(agyGemini, /magpie:begin/);

    // 3. memory_list filters by category and project
    const listAll = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_list", arguments: {} } },
      { cfg },
    );
    assert.equal(listAll.result.structuredContent.count, 2);

    const listProj = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_list", arguments: { category: "convention", project: "agent-memory" } },
      },
      { cfg },
    );
    assert.equal(listProj.result.structuredContent.count, 1);
    assert.equal(listProj.result.structuredContent.memories[0].id, id1);

    // 4. memory_read includes explicitMd & explicitMemories; memory://EXPLICIT.md resource works
    const readRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg },
    );
    assert.match(readRes.result.structuredContent.explicitMd, /Always run node --test/);
    assert.equal(readRes.result.structuredContent.explicitMemories.length, 2);

    const explicitResource = await handleMcpMessage(
      { jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "memory://EXPLICIT.md" } },
      { cfg },
    );
    assert.equal(explicitResource.result.contents[0].uri, "memory://EXPLICIT.md");
    assert.match(explicitResource.result.contents[0].text, /Always run node --test/);

    // 5. memory_search returns active explicit memories (EN + CJK)
    const searchEn = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "node --test pushing commits", mode: "heuristic" } },
      },
      { cfg },
    );
    assert.ok(searchEn.result.structuredContent.memories.some((m) => m.source === "explicit" && m.message_id === id1));

    const searchCjk = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "中文回复 技术方案", mode: "heuristic" } },
      },
      { cfg },
    );
    assert.ok(searchCjk.result.structuredContent.memories.some((m) => m.source === "explicit" && m.message_id === id2));

    // 6. memory_sql remains strictly read-only on explicit_memories
    const sqlSelect = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT COUNT(*) AS c FROM explicit_memories WHERE status = 'active'" } },
      },
      { cfg },
    );
    assert.equal(Number(sqlSelect.result.structuredContent.rows[0].c), 2);

    const sqlDelete = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "DELETE FROM explicit_memories" } },
      },
      { cfg },
    );
    assert.equal(sqlDelete.result.isError, true);
    assert.match(sqlDelete.result.content[0].text, /read-only/i);

    // 7. memory_forget by ID removes from target files and hides from memory_search & default memory_list
    const forget1 = await handleMcpMessage(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "memory_forget", arguments: { id: id1 } } },
      { cfg },
    );
    assert.equal(forget1.result.structuredContent.forgotten, true);
    assert.deepEqual(forget1.result.structuredContent.ids, [id1]);

    assert.doesNotMatch(fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8"), /Always run node --test/);
    assert.match(fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8"), /默认使用中文回复技术方案/);

    const searchAfterForget = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "node --test pushing commits", mode: "heuristic" } },
      },
      { cfg },
    );
    assert.ok(!searchAfterForget.result.structuredContent.memories.some((m) => m.message_id === id1));

    // 8. memory_forget by query forgets the last remaining explicit memory and clears targets cleanly
    const forget2 = await handleMcpMessage(
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "memory_forget", arguments: { query: "中文回复" } } },
      { cfg },
    );
    assert.equal(forget2.result.structuredContent.forgotten, true);
    assert.deepEqual(forget2.result.structuredContent.ids, [id2]);

    const piAfterAllForgotten = fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8");
    assert.doesNotMatch(piAfterAllForgotten, /agent-memory:begin/);
    assert.match(piAfterAllForgotten, /magpie:begin/);
    assert.equal(fs.readFileSync(path.join(almaDir, "MEMORY.md"), "utf8"), "");

    const listForgotten = await handleMcpMessage(
      { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "memory_list", arguments: { status: "forgotten" } } },
      { cfg },
    );
    assert.equal(listForgotten.result.structuredContent.count, 2);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP explicit memory_search handles short terms/symbols, exposes skipReason, skips LLM on zero candidates, and honors limit=20", async () => {
  const { root, cfg } = makeFixture();
  try {
    const authedCfg = {
      ...cfg,
      apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
      apiKey: "test-key",
    };

    withArchiveDb(authedCfg.archiveDbPath, (db) => {
      const sessions = [
        { id: "s-pi", source: "alma", title: "Pi extension", created_at: "2026-12-21T00:00:00.000Z" },
        { id: "s-go", source: "alma", title: "Go tooling", created_at: "2026-12-21T00:01:00.000Z" },
        { id: "s-db", source: "alma", title: "DB tuning", created_at: "2026-12-21T00:02:00.000Z" },
        { id: "s-ci", source: "alma", title: "CI pipeline", created_at: "2026-12-21T00:03:00.000Z" },
        { id: "s-pr", source: "alma", title: "PR review", created_at: "2026-12-21T00:04:00.000Z" },
        { id: "s-cs", source: "alma", title: "C# API", created_at: "2026-12-21T00:05:00.000Z" },
        { id: "s-cpp", source: "alma", title: "C++ Build", created_at: "2026-12-21T00:06:00.000Z" },
      ];
      const messages = [
        { id: "m-pi", session_id: "s-pi", source: "alma", role: "user", content: "Configure pi extension worker timeout", created_at: "2026-12-21T00:00:01.000Z" },
        { id: "m-go", session_id: "s-go", source: "alma", role: "user", content: "Upgrade go toolchain to 1.24", created_at: "2026-12-21T00:01:01.000Z" },
        { id: "m-db", session_id: "s-db", source: "alma", role: "user", content: "Optimize db WAL checkpoint interval", created_at: "2026-12-21T00:02:01.000Z" },
        { id: "m-ci", session_id: "s-ci", source: "alma", role: "user", content: "Fix ci flake in nix sandbox", created_at: "2026-12-21T00:03:01.000Z" },
        { id: "m-pr", session_id: "s-pr", source: "alma", role: "user", content: "Check pr diff before merge", created_at: "2026-12-21T00:04:01.000Z" },
        { id: "m-cs", session_id: "s-cs", source: "alma", role: "user", content: "Benchmark C# minimal API throughput", created_at: "2026-12-21T00:05:01.000Z" },
        { id: "m-cpp", session_id: "s-cpp", source: "alma", role: "user", content: "Resolve C++ constexpr compile error", created_at: "2026-12-21T00:06:01.000Z" },
      ];
      // Seed 24 distinct sessions for limit=20 testing
      for (let i = 1; i <= 24; i += 1) {
        const ts = `2026-12-22T00:${String(i).padStart(2, "0")}:00.000Z`;
        sessions.push({ id: `s-scale-${i}`, source: "alma", title: `Scale Topic ${i}`, created_at: ts });
        messages.push({
          id: `m-scale-${i}`,
          session_id: `s-scale-${i}`,
          source: "alma",
          role: "user",
          content: `scaletoken architecture note number ${i}`,
          created_at: ts,
        });
      }
      ingestBatch(db, { sessions, messages });
    });

    // 1. Short technical terms and symbol queries execute retrieval via MCP memory_search
    for (const q of ["pi", "go", "db", "ci", "pr", "C#", "C++"]) {
      const resp = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `q-${q}`,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: q, mode: "heuristic" } },
        },
        { cfg: authedCfg },
      );
      const sc = resp.result.structuredContent;
      assert.equal(sc.mode, "heuristic", `query '${q}' should run heuristic retrieval, not skip`);
      assert.ok(sc.memories.length >= 1, `query '${q}' should return at least 1 match`);
      const item = sc.memories[0];
      for (const field of ["id", "content", "source", "session_id", "message_id", "timestamp", "score", "reason"]) {
        assert.ok(Object.hasOwn(item, field), `memory item missing field '${field}'`);
      }
    }

    // 2. Explicit skipReason checks for automatic recall vs disabled / mode_off / empty_query
    const skipChatter = await recommendContext(authedCfg, { prompt: "好的", mode: "heuristic" });
    assert.equal(skipChatter.mode, "skipped");
    assert.equal(skipChatter.skipReason, "low_information");

    const skipDisabled = await recommendContext(
      { ...authedCfg, recommender: { ...authedCfg.recommender, enabled: false } },
      { prompt: "scaletoken", mode: "heuristic" },
    );
    assert.equal(skipDisabled.mode, "skipped");
    assert.equal(skipDisabled.skipReason, "disabled");

    const skipOff = await recommendContext(authedCfg, { prompt: "scaletoken", mode: "off" });
    assert.equal(skipOff.mode, "skipped");
    assert.equal(skipOff.skipReason, "mode_off");

    const skipEmpty = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "empty",
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "   ", mode: "heuristic" } },
      },
      { cfg: authedCfg },
    );
    assert.equal(skipEmpty.result.isError, true);
    assert.match(skipEmpty.result.content[0].text, /query.*non-empty string/i);

    // 3. Zero-candidate queries skip side-model LLM call completely
    let llmCalls = 0;
    const failIfCalledFetch = async () => {
      llmCalls += 1;
      throw new Error("LLM should not be called on zero candidates");
    };
    for (const q of ["the and for", "F#", "zzznonexistenttokenzzz"]) {
      const res = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `zero-${q}`,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: q, mode: "llm" } },
        },
        { cfg: authedCfg, fetchImpl: failIfCalledFetch },
      );
      const sc = res.result.structuredContent;
      assert.deepEqual(sc.memories, []);
      assert.equal(sc.candidateCount, 0);
      assert.equal(sc.skipReason, "no_candidates");
    }
    assert.equal(llmCalls, 0);

    // 4. limit: 20 in heuristic mode returns 20 items (exceeding default maxCandidates=14)
    const heur20 = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "heur-20",
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "scaletoken", limit: 20, mode: "heuristic" } },
      },
      { cfg: authedCfg },
    );
    assert.equal(heur20.result.structuredContent.memories.length, 20);
    assert.ok(heur20.result.structuredContent.candidateCount >= 20);

    // 5. limit: 20 in LLM mode sends >14 candidates and dynamic 0~20 system & user prompts
    let capturedBody = null;
    const llm20 = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "llm-20",
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "scaletoken", limit: 20, mode: "llm" } },
      },
      {
        cfg: authedCfg,
        fetchImpl: async (_url, init) => {
          capturedBody = JSON.parse(init.body);
          const selected = Array.from({ length: 20 }, (_, idx) => ({
            idx,
            reason: `relevant-${idx}`,
            summary: `summary-${idx}`,
          }));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ selected }) } }] }),
          };
        },
      },
    );
    assert.ok(capturedBody, "LLM should have been invoked for limit=20");
    assert.match(capturedBody.messages[0].content, /0~20 条最相关候选/);
    assert.doesNotMatch(capturedBody.messages[0].content, /0~3 条记录/);
    assert.match(capturedBody.messages[1].content, /最多返回 20 条/);
    assert.equal(llm20.result.structuredContent.mode, "llm");
    assert.equal(llm20.result.structuredContent.memories.length, 20);
    assert.ok(llm20.result.structuredContent.candidateCount >= 20);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function waitForCondition(predicate, timeoutMs = 2000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

test("installTargetIntegrations isolates malformed Alma mcp.json with file path and preserves alma-memory by default", async () => {
  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();
  try {
    const almaMcpPath = path.join(almaDir, "mcp.json");
    const brokenJson = '{ "mcpServers": { // invalid json comment\n';
    fs.writeFileSync(almaMcpPath, brokenJson);

    const installedBroken = await installTargetIntegrations(cfg, {
      mcpCommand: "/bin/agent-memory-mcp",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });

    assert.equal(installedBroken.almaMcp.path, almaMcpPath);
    assert.equal(installedBroken.almaMcp.changed, false);
    assert.match(installedBroken.almaMcp.error, /Failed to parse MCP JSON/);
    assert.ok(installedBroken.almaMcp.error.includes(almaMcpPath));
    // Broken file was not overwritten
    assert.equal(fs.readFileSync(almaMcpPath, "utf8"), brokenJson);

    // Antigravity MCP and Pi extension still completed
    assert.equal(installedBroken.antigravityMcp.changed, true);
    assert.equal(installedBroken.piExtension.changed, true);
    assert.ok(JSON.parse(fs.readFileSync(path.join(agyDir, "mcp_config.json"), "utf8")).mcpServers["agent-memory"]);
    assert.equal(fs.existsSync(path.join(piDir, "extensions", "agent-memory.ts")), true);

    // Valid Alma mcp.json with existing "alma-memory" and third-party server is preserved by default
    fs.writeFileSync(
      almaMcpPath,
      JSON.stringify(
        {
          mcpServers: {
            "alma-memory": { command: "legacy-alma-memory", args: [] },
            "custom-tool": { command: "custom-mcp", args: ["--flag"] },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const installedDefault = await installTargetIntegrations(cfg, {
      mcpCommand: "/bin/agent-memory-mcp",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });
    assert.equal(installedDefault.almaMcp.changed, true);
    const docDefault = JSON.parse(fs.readFileSync(almaMcpPath, "utf8"));
    assert.deepEqual(docDefault.mcpServers["alma-memory"], { command: "legacy-alma-memory", args: [] });
    assert.deepEqual(docDefault.mcpServers["custom-tool"], { command: "custom-mcp", args: ["--flag"] });
    assert.deepEqual(docDefault.mcpServers["agent-memory"], { command: "/bin/agent-memory-mcp", args: [] });

    // Explicit opt-in removes legacy "alma-memory" while keeping third-party "custom-tool"
    const installedOptIn = await installTargetIntegrations(cfg, {
      mcpCommand: "/bin/agent-memory-mcp",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
      removeLegacyAlmaMemory: true,
    });
    assert.equal(installedOptIn.almaMcp.changed, true);
    assert.deepEqual(installedOptIn.almaMcp.removedKeys, ["alma-memory"]);
    const docOptIn = JSON.parse(fs.readFileSync(almaMcpPath, "utf8"));
    assert.equal("alma-memory" in docOptIn.mcpServers, false);
    assert.deepEqual(docOptIn.mcpServers["custom-tool"], { command: "custom-mcp", args: ["--flag"] });
    assert.deepEqual(docOptIn.mcpServers["agent-memory"], { command: "/bin/agent-memory-mcp", args: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_turns and store.turns enforce identical anchor-miss, pagination, turn_index, and MCP schema contracts across local and Obelisk stores", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-turns-contract-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });

    // Seed local archive with:
    // - "shared-sid": 6 messages (l0..l5) AND also present in Obelisk (to verify no fallthrough on local anchor miss)
    // - "local-empty": 0 messages (to verify total_messages=0, has_more=false)
    const localDb = openArchiveDb(cfg.archiveDbPath);
    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    localDb
      .prepare(
        "INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("shared-sid", "alma", "Shared Session", "/repo/a", new Date(baseMs).toISOString(), baseMs, new Date(baseMs + 5000).toISOString(), baseMs + 5000, 6, baseMs + 4000);
    localDb
      .prepare(
        "INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("local-empty", "alma", "Empty Session", "/repo/a", new Date(baseMs).toISOString(), baseMs, new Date(baseMs).toISOString(), baseMs, 0, null);
    const insLocalMsg = localDb.prepare(
      "INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (let i = 0; i < 6; i += 1) {
      const ms = baseMs + i * 1000;
      insLocalMsg.run(`l${i}`, "shared-sid", i, "alma", i % 2 === 0 ? "user" : "assistant", `local turn ${i}`, `local turn ${i}`, null, new Date(ms).toISOString(), ms);
    }
    localDb.close();

    // Seed Obelisk DB with:
    // - "shared-sid": different messages (only reachable if local wrongly fell through)
    // - "ob-only": 6 visible messages (o0..o5) + hidden, meta, empty, and private-only rows
    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT,
        title TEXT,
        project_path TEXT,
        started_at TEXT,
        ended_at TEXT,
        message_count INTEGER
      );
      CREATE TABLE messages (
        uuid TEXT PRIMARY KEY,
        session_id TEXT,
        role TEXT,
        text TEXT,
        timestamp TEXT,
        visibility TEXT,
        is_meta INTEGER
      );
    `);
    obDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("shared-sid", "pi", "Obelisk Shadow", "/repo/a", new Date(baseMs).toISOString(), new Date(baseMs + 1000).toISOString(), 1);
    obDb
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("ob-shadow-msg", "shared-sid", "user", "shadow message", new Date(baseMs).toISOString(), "visible", 0);

    obDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("ob-only", "codex", "Obelisk Only", "/repo/b", new Date(baseMs).toISOString(), new Date(baseMs + 10000).toISOString(), 10);
    const insOb = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
    insOb.run("o0", "ob-only", "user", "ob turn 0", new Date(baseMs + 0).toISOString(), "visible", 0);
    insOb.run("o-hidden", "ob-only", "assistant", "hidden", new Date(baseMs + 500).toISOString(), "hidden", 0);
    insOb.run("o1", "ob-only", "assistant", "ob turn 1", new Date(baseMs + 1000).toISOString(), "visible", 0);
    insOb.run("o-meta", "ob-only", "user", "meta", new Date(baseMs + 1500).toISOString(), "visible", 1);
    insOb.run("o2", "ob-only", "user", "ob turn 2", new Date(baseMs + 2000).toISOString(), "visible", 0);
    insOb.run("o-empty", "ob-only", "assistant", "", new Date(baseMs + 2500).toISOString(), "visible", 0);
    insOb.run("o3", "ob-only", "assistant", "ob turn 3", new Date(baseMs + 3000).toISOString(), "visible", 0);
    insOb.run("o-priv", "ob-only", "user", "<private>secret only</private>", new Date(baseMs + 3500).toISOString(), "visible", 0);
    insOb.run("o4", "ob-only", "user", "ob turn 4", new Date(baseMs + 4000).toISOString(), "visible", 0);
    insOb.run("o5", "ob-only", "assistant", "ob turn 5", new Date(baseMs + 5000).toISOString(), "visible", 0);
    obDb.close();

    const store = createStoreApi(cfg);

    // 1. Identical key shapes between local and Obelisk for paginated, anchor-hit, and anchor-miss reads
    const localPage = store.turns("shared-sid", { limit: 2, offset: 2 });
    const obPage = store.turns("ob-only", { limit: 2, offset: 2 });
    assert.deepEqual(Object.keys(localPage).sort(), Object.keys(obPage).sort());
    assert.deepEqual(localPage.messages.map((m) => m.turn_index), [2, 3]);
    assert.deepEqual(obPage.messages.map((m) => m.turn_index), [2, 3]);
    assert.equal(localPage.total_messages, 6);
    assert.equal(localPage.has_more, true);
    assert.equal(obPage.total_messages, 7); // 6 normal + o-priv (passes SQL OBELISK_VISIBLE_MESSAGE_FILTER)
    assert.equal(obPage.has_more, true);

    const localHit = store.turns("shared-sid", { messageId: "l3", before: 1, after: 1 });
    const obHit = store.turns("ob-only", { messageId: "o3", before: 1, after: 1 });
    assert.deepEqual(Object.keys(localHit).sort(), Object.keys(obHit).sort());
    assert.equal(localHit.anchor_found, true);
    assert.equal(obHit.anchor_found, true);
    assert.deepEqual(localHit.messages.map((m) => m.turn_index), [2, 3, 4]);
    assert.deepEqual(obHit.messages.map((m) => m.turn_index), [2, 3]); // o-priv at index 4 stripped empty

    // Anchor miss on shared-sid MUST stay in local (no fallthrough to Obelisk's ob-shadow-msg)
    const localMiss = store.turns("shared-sid", { messageId: "ob-shadow-msg", before: 1, after: 1 });
    const obMiss = store.turns("ob-only", { messageId: "no-such-id", before: 1, after: 1 });
    assert.deepEqual(Object.keys(localMiss).sort(), Object.keys(obMiss).sort());
    assert.equal(localMiss.session.source, "alma");
    assert.equal(localMiss.anchor_found, false);
    assert.equal(localMiss.anchor_id, "ob-shadow-msg");
    assert.deepEqual(localMiss.messages, []);
    assert.equal(localMiss.total_messages, 6);
    assert.equal(localMiss.has_more, true);

    // Empty session anchor miss has total_messages=0 and has_more=false
    const emptyMiss = store.turns("local-empty", { messageId: "missing" });
    assert.equal(emptyMiss.session.id, "local-empty");
    assert.deepEqual(emptyMiss.messages, []);
    assert.equal(emptyMiss.anchor_found, false);
    assert.equal(emptyMiss.anchor_id, "missing");
    assert.equal(emptyMiss.total_messages, 0);
    assert.equal(emptyMiss.has_more, false);

    // Obelisk private-only anchor returns anchor_found: false, anchor_reason: "filtered"
    const privMiss = store.turns("ob-only", { messageId: "o-priv", before: 1, after: 1 });
    assert.deepEqual(privMiss.messages, []);
    assert.equal(privMiss.anchor_found, false);
    assert.equal(privMiss.anchor_id, "o-priv");
    assert.equal(privMiss.anchor_reason, "filtered");
    assert.equal(privMiss.total_messages, 7);
    assert.equal(privMiss.has_more, true);

    // 2. MCP tools/list documents anchor precedence and anchor-miss/pagination fields
    const listRes = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { cfg });
    const turnsTool = listRes.result.tools.find((t) => t.name === "memory_turns");
    assert.ok(turnsTool);
    assert.match(turnsTool.description, /message_id.*precedence|precedence.*limit/i);
    assert.match(turnsTool.description, /anchor_found/);
    assert.match(turnsTool.description, /anchor_reason/);
    assert.match(turnsTool.description, /total_messages/);
    assert.match(turnsTool.description, /has_more/);
    assert.match(turnsTool.inputSchema.properties.message_id.description, /precedence/i);
    assert.match(turnsTool.inputSchema.properties.limit.description, /ignored when message_id/i);
    assert.match(turnsTool.inputSchema.properties.offset.description, /ignored when message_id/i);

    // 3. MCP tools/call memory_turns: local miss, obelisk filtered miss, obelisk deep anchor, and genuinely missing session
    const mcpLocalMiss = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_turns", arguments: { session_id: "shared-sid", message_id: "stale-id", limit: 30, offset: 0 } },
      },
      { cfg },
    );
    assert.equal(mcpLocalMiss.result.structuredContent.session.id, "shared-sid");
    assert.equal(mcpLocalMiss.result.structuredContent.anchor_found, false);
    assert.equal(mcpLocalMiss.result.structuredContent.anchor_id, "stale-id");
    assert.deepEqual(mcpLocalMiss.result.structuredContent.messages, []);
    assert.equal(mcpLocalMiss.result.structuredContent.total_messages, 6);
    assert.equal(mcpLocalMiss.result.structuredContent.has_more, true);
    assert.equal("found" in mcpLocalMiss.result.structuredContent, false);

    const mcpObFiltered = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_turns", arguments: { session_id: "ob-only", message_id: "o-hidden", before: 2, after: 2 } },
      },
      { cfg },
    );
    assert.equal(mcpObFiltered.result.structuredContent.session.id, "ob-only");
    assert.equal(mcpObFiltered.result.structuredContent.anchor_found, false);
    assert.equal(mcpObFiltered.result.structuredContent.anchor_id, "o-hidden");
    assert.equal(mcpObFiltered.result.structuredContent.anchor_reason, "filtered");
    assert.deepEqual(mcpObFiltered.result.structuredContent.messages, []);
    assert.equal(mcpObFiltered.result.structuredContent.total_messages, 7);
    assert.equal(mcpObFiltered.result.structuredContent.has_more, true);

    const mcpObDeep = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_turns", arguments: { session_id: "ob-only", message_id: "o5", before: 1, after: 1, limit: 30, offset: 0 } },
      },
      { cfg },
    );
    assert.equal(mcpObDeep.result.structuredContent.anchor_found, true);
    assert.equal(mcpObDeep.result.structuredContent.anchor_id, "o5");
    assert.deepEqual(mcpObDeep.result.structuredContent.messages.map((m) => m.id), ["o4", "o5"]);
    assert.deepEqual(mcpObDeep.result.structuredContent.messages.map((m) => m.turn_index), [5, 6]);
    assert.equal(mcpObDeep.result.structuredContent.total_messages, 7);
    assert.equal(mcpObDeep.result.structuredContent.has_more, false);

    const mcpMissingSession = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_turns", arguments: { session_id: "does-not-exist", message_id: "x" } },
      },
      { cfg },
    );
    assert.deepEqual(mcpMissingSession.result.structuredContent, { found: false, session_id: "does-not-exist" });

    // 4. CLI turns subcommand returns valid JSON with structured anchor-miss and pagination metadata
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const cliStdout = execFileSync(
      process.execPath,
      [path.resolve("bin/agent-memory.mjs"), "turns", "shared-sid", "--message", "stale-id", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const cliJson = JSON.parse(cliStdout);
    assert.equal(cliJson.session.id, "shared-sid");
    assert.equal(cliJson.anchor_found, false);
    assert.equal(cliJson.anchor_id, "stale-id");
    assert.deepEqual(cliJson.messages, []);
    assert.equal(cliJson.total_messages, 6);
    assert.equal(cliJson.has_more, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_search/memory_sessions and CLI search/sessions/recommend accept and validate project filter", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-cli-proj-"));
  try {
    const dataDir = path.join(root, "state");
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        sources: {
          alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
          obelisk: { enable: false, dbPath: path.join(root, "no-obelisk.sqlite") },
          antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
        },
      }),
    );
    const cfg = loadConfig({ configPath: cfgPath });
    const now = "2026-12-23T10:00:00.000Z";
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s-one", source: "alma", title: "Project One", project: "/repos/proj-one", created_at: now, updated_at: now },
          { id: "s-two", source: "alma", title: "Project Two", project: "/repos/proj-two", created_at: now, updated_at: now },
        ],
        messages: [
          { id: "m-one", session_id: "s-one", source: "alma", role: "user", content: "Configure redis sentinel failover in proj-one", created_at: now },
          { id: "m-two", session_id: "s-two", source: "alma", role: "user", content: "Configure redis sentinel failover in proj-two", created_at: now },
        ],
      });
    });

    // 1. MCP schema exposes project on memory_search and memory_sessions
    const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
    const sessionsTool = MCP_TOOLS.find((t) => t.name === "memory_sessions");
    assert.equal(searchTool.inputSchema.properties.project.type, "string");
    assert.equal(sessionsTool.inputSchema.properties.project.type, "string");

    // 2. MCP memory_search with project filter & validation
    const mcpSearch = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "redis sentinel failover", project: "proj-one", mode: "heuristic" },
        },
      },
      { cfg },
    );
    assert.equal(mcpSearch.result.isError, undefined);
    assert.deepEqual(mcpSearch.result.structuredContent.memories.map((m) => m.session_id), ["s-one"]);

    const mcpSearchBad = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "redis", project: 123 } },
      },
      { cfg },
    );
    assert.equal(mcpSearchBad.result.isError, true);
    assert.match(mcpSearchBad.result.content[0].text, /Invalid parameter 'project'/);

    // 3. MCP memory_sessions with project filter & validation
    const mcpSessions = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_sessions", arguments: { project: "/repos/proj-two/" } },
      },
      { cfg },
    );
    assert.equal(mcpSessions.result.isError, undefined);
    assert.deepEqual(mcpSessions.result.structuredContent.sessions.map((s) => s.id), ["s-two"]);

    const mcpSessionsBad = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_sessions", arguments: { project: ["proj-two"] } },
      },
      { cfg },
    );
    assert.equal(mcpSessionsBad.result.isError, true);
    assert.match(mcpSessionsBad.result.content[0].text, /Invalid parameter 'project'/);

    // 4. CLI search, sessions, recommend with --project and validation of empty --project
    const cliPath = path.resolve("bin/agent-memory.mjs");
    const cliSearch = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, "search", "redis sentinel", "--project", "proj-one", "--config", cfgPath],
        { encoding: "utf8" },
      ),
    );
    assert.deepEqual(cliSearch.map((h) => h.session_id), ["s-one"]);

    const cliSessions = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, "sessions", "--project", "/repos/proj-two/", "--config", cfgPath],
        { encoding: "utf8" },
      ),
    );
    assert.deepEqual(cliSessions.map((s) => s.id), ["s-two"]);

    const cliRecommend = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, "recommend", "redis sentinel", "--project", "proj-two", "--mode", "heuristic", "--config", cfgPath],
        { encoding: "utf8" },
      ),
    );
    assert.deepEqual(cliRecommend.memories.map((m) => m.session_id), ["s-two"]);

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [cliPath, "search", "redis", "--project", "--config", cfgPath],
          { encoding: "utf8", stdio: "pipe" },
        ),
      /--project requires a non-empty project path or name/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio server keeps ping responsive during concurrent memory_search, memory_sessions, and memory_turns bursts and exits cleanly on stdin close", async () => {
  const { root, cfg } = makeFixture();
  const cfgPath = path.join(root, "mcp-cfg.json");
  try {
    const db = openArchiveDb(cfg.archiveDbPath);
    try {
      const baseMs = Date.UTC(2026, 3, 1, 10, 0, 0);
      const sessions = [];
      const messages = [];
      for (let s = 0; s < 25; s += 1) {
        const sid = `burst-session-${s}`;
        sessions.push({
          id: sid,
          source: "alma",
          title: `Worker latency test session ${s}`,
          project: "/tmp/proj-burst",
          created_at_ms: baseMs + s * 60_000,
          updated_at_ms: baseMs + s * 60_000 + 30_000,
        });
        for (let m = 0; m < 20; m += 1) {
          messages.push({
            id: `${sid}-m-${m}`,
            session_id: sid,
            source: "alma",
            role: m % 2 === 0 ? "user" : "assistant",
            content: `Concurrent worker benchmark payload hyperion-signal-${s}-${m} with searchable diagnostics text and context padding ${"x".repeat(200)}`,
            created_at_ms: baseMs + s * 60_000 + m * 1000,
          });
        }
      }
      ingestBatch(db, { sessions, messages });
    } finally {
      db.close();
    }

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ...cfg,
        recommender: { ...cfg.recommender, mode: "heuristic" },
      }),
    );

    const mcpBin = path.resolve("bin/agent-memory-mcp.mjs");
    const child = spawn(process.execPath, [mcpBin], {
      env: { ...process.env, AGENT_MEMORY_CONFIG: cfgPath },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pending = new Map();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve({ msg, elapsedMs: performance.now() - entry.startedAt });
      }
    });

    const sendRpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, startedAt: performance.now() });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      const initRes = await sendRpc(1, "initialize", {});
      assert.equal(initRes.msg.result.serverInfo.name, SERVER_INFO.name);

      // Warm up the lazy read worker once
      const warmRes = await sendRpc(2, "tools/call", {
        name: "memory_sessions",
        arguments: { limit: 5 },
      });
      assert.equal(warmRes.msg.result.isError, undefined);
      assert.equal(warmRes.msg.result.structuredContent.count, 5);

      // Fire concurrent read calls alongside interleaved ping requests
      const search1 = sendRpc(10, "tools/call", {
        name: "memory_search",
        arguments: { query: "hyperion-signal diagnostics", mode: "heuristic", limit: 5 },
      });
      const search2 = sendRpc(11, "tools/call", {
        name: "memory_search",
        arguments: { query: "benchmark payload searchable", mode: "heuristic", limit: 5 },
      });
      const sessionsCall = sendRpc(12, "tools/call", {
        name: "memory_sessions",
        arguments: { project: "/tmp/proj-burst", limit: 10 },
      });
      const turnsCall = sendRpc(13, "tools/call", {
        name: "memory_turns",
        arguments: { session_id: "burst-session-0", message_id: "burst-session-0-m-5", before: 2, after: 2 },
      });
      const ping1 = sendRpc(14, "ping");
      const ping2 = sendRpc(15, "ping");
      const ping3 = sendRpc(16, "ping");

      const [rS1, rS2, rSess, rTurns, rP1, rP2, rP3] = await Promise.all([
        search1,
        search2,
        sessionsCall,
        turnsCall,
        ping1,
        ping2,
        ping3,
      ]);

      for (const p of [rP1, rP2, rP3]) {
        assert.deepEqual(p.msg.result, {});
        assert.ok(p.elapsedMs < 200, `Expected ping to stay responsive under concurrent reads (took ${p.elapsedMs.toFixed(1)}ms)`);
      }

      assert.equal(rS1.msg.result.isError, undefined);
      assert.ok(rS1.msg.result.structuredContent.memories.length >= 1);
      assert.equal(rS2.msg.result.isError, undefined);
      assert.ok(rS2.msg.result.structuredContent.memories.length >= 1);
      assert.equal(rSess.msg.result.isError, undefined);
      assert.equal(rSess.msg.result.structuredContent.count, 10);
      assert.equal(rTurns.msg.result.isError, undefined);
      assert.equal(rTurns.msg.result.structuredContent.anchor_found, true);
      assert.equal(rTurns.msg.result.structuredContent.messages.length, 5);

      // Closing stdin must drain cleanly and exit the MCP process without hanging
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("MCP stdio process did not exit cleanly after stdin close"));
        }, 4000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.stdin.end();
      });
      assert.equal(exitCode, 0);
    } finally {
      rl.close();
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_sessions validates since and normalizes timezone offsets to canonical UTC across local SQLite and Obelisk", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-since-utc-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const cfg = loadConfig({
      dataDir: path.join(root, "data"),
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    // Seed local SQLite sessions: one before 04:00Z and one at 05:00Z
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "local-early",
            source: "alma",
            title: "Early local session",
            created_at: "2026-06-01T02:00:00.000Z",
            updated_at: "2026-06-01T03:00:00.000Z",
          },
          {
            id: "local-match",
            source: "alma",
            title: "Matching local session",
            created_at: "2026-06-01T04:30:00.000Z",
            updated_at: "2026-06-01T05:00:00.000Z",
          },
        ],
        messages: [
          {
            id: "lm-1",
            session_id: "local-early",
            source: "alma",
            role: "user",
            content: "early timezonecheck token",
            created_at: "2026-06-01T03:00:00.000Z",
          },
          {
            id: "lm-2",
            session_id: "local-match",
            source: "alma",
            role: "user",
            content: "matching timezonecheck token",
            created_at: "2026-06-01T05:00:00.000Z",
          },
        ],
      });
    });

    // Seed Obelisk sessions: one before 04:00Z and one at 05:00Z
    createMinimalObeliskDb(obeliskDbPath, {
      sessions: [
        {
          id: "ob-early",
          source: "pi",
          title: "Early Obelisk session",
          started_at: "2026-06-01T02:30:00.000Z",
          ended_at: "2026-06-01T03:00:00.000Z",
        },
        {
          id: "ob-match",
          source: "pi",
          title: "Matching Obelisk session",
          started_at: "2026-06-01T04:30:00.000Z",
          ended_at: "2026-06-01T05:00:00.000Z",
        },
      ],
      messages: [
        {
          uuid: "om-1",
          session_id: "ob-early",
          role: "user",
          text: "early timezonecheck token",
          timestamp: "2026-06-01T03:00:00.000Z",
        },
        {
          uuid: "om-2",
          session_id: "ob-match",
          role: "user",
          text: "matching timezonecheck token",
          timestamp: "2026-06-01T05:00:00.000Z",
        },
      ],
    });

    // 1. Invalid `since` strings are rejected with isError: true
    for (const badSince of ["yesterday", "", "   ", "not-a-date"]) {
      const errRes = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `bad-${badSince}`,
          method: "tools/call",
          params: { name: "memory_sessions", arguments: { since: badSince } },
        },
        { cfg },
      );
      assert.equal(errRes.result.isError, true, `Expected error for since=${JSON.stringify(badSince)}`);
      assert.match(errRes.result.content[0].text, /YYYY-MM-DD/i);
      assert.match(errRes.result.content[0].text, /ISO-8601/i);
    }

    // 2. Timezone offset 2026-06-01T12:00:00+08:00 == 2026-06-01T04:00:00.000Z matches both local and Obelisk 05:00Z sessions
    const okRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "tz-ok",
        method: "tools/call",
        params: { name: "memory_sessions", arguments: { since: "2026-06-01T12:00:00+08:00" } },
      },
      { cfg },
    );
    assert.equal(okRes.result.isError, undefined);
    const ids = okRes.result.structuredContent.sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ["local-match", "ob-match"]);

    // 3. Direct searchObeliskDb also normalizes timezone-offset since/until to UTC ISO-8601
    const obSearchHits = searchObeliskDb(obeliskDbPath, {
      query: "timezonecheck",
      since: "2026-06-01T12:00:00+08:00",
      until: "2026-06-01T14:00:00+08:00",
    });
    assert.deepEqual(obSearchHits.map((h) => h.id), ["om-2"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Corrupt Obelisk DB returns local results plus non-empty warnings across memory_sessions, memory_search, and memory_turns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-warn-"));
  try {
    const obeliskDbPath = path.join(root, "corrupt-obelisk.sqlite");
    fs.writeFileSync(obeliskDbPath, "not a valid sqlite database header", "utf8");

    const cfg = loadConfig({
      dataDir: path.join(root, "data"),
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "local-s1",
            source: "alma",
            title: "Local resilient session",
            created_at: "2026-06-02T10:00:00.000Z",
            updated_at: "2026-06-02T10:05:00.000Z",
          },
        ],
        messages: [
          {
            id: "local-m1",
            session_id: "local-s1",
            source: "alma",
            role: "user",
            content: "How do we debug obeliskwarningtoken failures?",
            created_at: "2026-06-02T10:00:00.000Z",
          },
        ],
      });
    });

    // 1. memory_sessions returns local session + Obelisk warning
    const sessionsRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
      { cfg },
    );
    const sessionsData = sessionsRes.result.structuredContent;
    assert.equal(sessionsData.count, 1);
    assert.equal(sessionsData.sessions[0].id, "local-s1");
    assert.ok(Array.isArray(sessionsData.warnings) && sessionsData.warnings.length > 0);
    assert.match(sessionsData.warnings[0], /Obelisk/i);

    // 2. memory_search returns local memories (Alma-compatible) + Obelisk warning
    const searchRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "obeliskwarningtoken", mode: "heuristic" } },
      },
      { cfg },
    );
    const searchData = searchRes.result.structuredContent;
    assert.equal(searchData.memories.length, 1);
    assert.equal(typeof searchData.memories[0].id, "string");
    assert.equal(typeof searchData.memories[0].content, "string");
    assert.ok(Array.isArray(searchData.warnings) && searchData.warnings.length > 0);
    assert.match(searchData.warnings[0], /Obelisk/i);

    // 3. memory_turns falls back to Obelisk for unknown/Obelisk session_id and attaches warnings
    const turnsMissRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_turns", arguments: { session_id: "obelisk-only-session" } },
      },
      { cfg },
    );
    const turnsMissData = turnsMissRes.result.structuredContent;
    assert.equal(turnsMissData.found, false);
    assert.equal(turnsMissData.session_id, "obelisk-only-session");
    assert.ok(Array.isArray(turnsMissData.warnings) && turnsMissData.warnings.length > 0);
    assert.match(turnsMissData.warnings[0], /Obelisk/i);

    // Local session turns still succeed cleanly
    const turnsHitRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_turns", arguments: { session_id: "local-s1" } },
      },
      { cfg },
    );
    assert.equal(turnsHitRes.result.structuredContent.messages.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory_read reports initialized/missingFiles and resources/read returns clear empty-state notices", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-init-meta-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "fresh-data"),
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });

    // Uninitialized data directory
    const uninitRead = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg },
    );
    const uninitData = uninitRead.result.structuredContent;
    assert.equal(uninitData.initialized, false);
    assert.deepEqual(uninitData.missingFiles, ["MEMORY.md", "INDEX.md", "RECENT.md"]);
    assert.equal(uninitData.memoryMd, "");
    assert.equal(uninitData.indexMd, "");
    assert.equal(uninitData.recentMd, "");

    for (const [uri, expected] of [
      ["memory://MEMORY.md", /MEMORY\.md 尚未初始化.*`agent-memory sync`.*`agent-memory dream`/],
      ["memory://INDEX.md", /INDEX\.md 尚未初始化.*`agent-memory sync`.*`agent-memory dream`/],
      ["memory://RECENT.md", /RECENT\.md 尚未初始化.*`agent-memory sync`.*`agent-memory recent`/],
      ["memory://EXPLICIT.md", /尚未保存任何置顶显式记忆.*`memory_save`.*`agent-memory remember`/],
    ]) {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: uri, method: "resources/read", params: { uri } },
        { cfg },
      );
      assert.match(res.result.contents[0].text, expected);
    }

    // Create all 3 files and verify initialized: true, missingFiles: []
    fs.mkdirSync(cfg.repoDir, { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "# Memory\nReady\n", "utf8");
    fs.writeFileSync(cfg.indexMdPath, "# Index\nReady\n", "utf8");
    fs.writeFileSync(cfg.recentMdPath, "# Recent\nReady\n", "utf8");

    const initRead = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg },
    );
    const initData = initRead.result.structuredContent;
    assert.equal(initData.initialized, true);
    assert.deepEqual(initData.missingFiles, []);
    assert.deepEqual(initData.disabledFiles, []);
    assert.match(initData.memoryMd, /Ready/);
    assert.match(initData.indexMd, /Ready/);
    assert.match(initData.recentMd, /Ready/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bin/agent-memory-mcp.mjs supports --help, --version, TTY stderr hint, and startMcpStdioServer handles -32603 and EPIPE cleanly", async () => {
  const mcpBin = path.resolve("bin/agent-memory-mcp.mjs");

  // 1. --help prints usage to stdout and exits 0
  const helpRes = await execFileAsync(process.execPath, [mcpBin, "--help"]);
  assert.match(helpRes.stdout, /Usage: agent-memory-mcp/);
  assert.match(helpRes.stdout, /--help/);
  assert.match(helpRes.stdout, /--version/);
  assert.equal(helpRes.stderr, "");

  // 2. --version prints version to stdout and exits 0
  const verRes = await execFileAsync(process.execPath, [mcpBin, "--version"]);
  assert.equal(verRes.stdout.trim(), `${SERVER_INFO.name} ${SERVER_INFO.version}`);
  assert.equal(verRes.stderr, "");

  // 3. TTY launch writes a single hint line strictly to stderr and nothing to stdout
  const ttyScript = [
    'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });',
    `await import(${JSON.stringify(pathToFileURL(mcpBin).href)});`,
    "process.stdin.destroy();",
    "process.exit(0);",
  ].join("\n");
  const ttyRes = await execFileAsync(process.execPath, ["--input-type=module", "-e", ttyScript]);
  assert.equal(ttyRes.stdout, "");
  assert.match(ttyRes.stderr, /agent-memory-mcp:.*--help/);
  assert.equal(ttyRes.stderr.trim().split("\n").length, 1);

  // 4. startMcpStdioServer catches unexpected handler errors and returns JSON-RPC -32603
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const rl = startMcpStdioServer(
      {},
      {
        input,
        output,
        onEpipe: () => {},
        handleMessage: async () => {
          throw new Error("unexpected boom");
        },
      },
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    rl.close();
    input.end();

    const parsed = JSON.parse(chunks.join("").trim());
    assert.deepEqual(parsed, {
      jsonrpc: "2.0",
      id: 99,
      error: { code: -32603, message: "unexpected boom" },
    });
  }

  // 5. startMcpStdioServer handles EPIPE on output cleanly without throwing
  {
    const input = new PassThrough();
    const output = new PassThrough();
    let epipeHandled = 0;
    const rl = startMcpStdioServer(
      {},
      {
        input,
        output,
        onEpipe: () => {
          epipeHandled += 1;
        },
      },
    );
    const epipeErr = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    output.emit("error", epipeErr);
    assert.equal(epipeHandled, 1);
    rl.close();
    input.end();
  }

  // 6. Real child process exits cleanly when stdout pipe is closed before response is consumed
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpBin], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      try {
        assert.equal(signal, null, `Unexpected signal ${signal}; stderr=${stderr}`);
        assert.equal(code, 0, `Expected clean exit 0 on EPIPE, got ${code}; stderr=${stderr}`);
        assert.doesNotMatch(stderr, /EPIPE|Unhandled/i);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    // Close our read end of child's stdout, then send multiple requests to trigger EPIPE on write
    child.stdout.destroy();
    for (let i = 0; i < 5; i += 1) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list" })}\n`);
    }
    child.stdin.end();
  });
});

test("MCP read tools do not execute DDL writes or fail when archive.sqlite is read-only, missing, or uninitialized", async () => {
  const { root, cfg } = makeFixture();
  const roDir = path.join(root, "ro-archive-dir");
  fs.mkdirSync(roDir, { recursive: true });
  const missingPath = path.join(root, "does-not-exist", "archive.sqlite");
  const emptyPath = path.join(root, "empty.sqlite");
  const roDbPath = path.join(roDir, "archive.sqlite");

  try {
    await shutdownReadWorker();

    // 1. Missing archive.sqlite degrades cleanly without creating the file
    const missingCfg = {
      ...cfg,
      archiveDbPath: missingPath,
      sources: { ...cfg.sources, obelisk: { enabled: false } },
      recommender: { ...cfg.recommender, mode: "heuristic" },
    };
    const missSessions = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
      { cfg: missingCfg },
    );
    assert.equal(missSessions.result.isError, undefined);
    assert.equal(missSessions.result.structuredContent.count, 0);
    assert.equal(fs.existsSync(missingPath), false, "Missing archive.sqlite must not be created on read");

    // 2. Empty 0-byte read-only archive.sqlite degrades cleanly without DDL writes
    fs.writeFileSync(emptyPath, "");
    fs.chmodSync(emptyPath, 0o444);
    const emptyCfg = {
      ...cfg,
      archiveDbPath: emptyPath,
      sources: { ...cfg.sources, obelisk: { enabled: false } },
      recommender: { ...cfg.recommender, mode: "heuristic" },
    };
    const emptySearch = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_search", arguments: { query: "anything", mode: "heuristic" } } },
      { cfg: emptyCfg },
    );
    const emptySessions = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
      { cfg: emptyCfg },
    );
    const emptyTurns = await handleMcpMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: "s1" } } },
      { cfg: emptyCfg },
    );
    assert.equal(emptySearch.result.isError, undefined);
    assert.deepEqual(emptySearch.result.structuredContent.memories, []);
    assert.equal(emptySessions.result.isError, undefined);
    assert.equal(emptySessions.result.structuredContent.count, 0);
    assert.equal(emptyTurns.result.isError, undefined);
    assert.equal(emptyTurns.result.structuredContent.found, false);
    assert.equal(fs.statSync(emptyPath).size, 0, "Uninitialized archive.sqlite must remain 0 bytes (no DDL)");
    assert.equal(fs.statSync(emptyPath).mode & 0o777, 0o444, "Read path must not mutate file mode via chmodSync");

    // 3. Populated read-only archive.sqlite (0o444 file in 0o555 dir) succeeds without DDL or chmod
    const seedDb = openArchiveDb(roDbPath);
    try {
      const ts = Date.UTC(2026, 3, 2, 12, 0, 0);
      ingestBatch(seedDb, {
        sessions: [{ id: "ro-s1", source: "alma", title: "Readonly Session", project: "/tmp/ro-proj", created_at_ms: ts, updated_at_ms: ts }],
        messages: [{ id: "ro-m1", session_id: "ro-s1", source: "alma", role: "user", content: "Immutable readonlyarchive-token payload", created_at_ms: ts }],
      });
      seedDb.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
    } finally {
      seedDb.close();
    }
    fs.chmodSync(roDbPath, 0o444);
    fs.chmodSync(roDir, 0o555);

    const roCfg = {
      ...cfg,
      archiveDbPath: roDbPath,
      sources: { ...cfg.sources, obelisk: { enabled: false } },
      recommender: { ...cfg.recommender, mode: "heuristic" },
    };

    const roSessions = await handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
      { cfg: roCfg },
    );
    const roSearch = await handleMcpMessage(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_search", arguments: { query: "readonlyarchive-token", mode: "heuristic" } } },
      { cfg: roCfg },
    );
    const roTurns = await handleMcpMessage(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: "ro-s1" } } },
      { cfg: roCfg },
    );

    assert.equal(roSessions.result.isError, undefined);
    assert.equal(roSessions.result.structuredContent.count, 1);
    assert.equal(roSessions.result.structuredContent.sessions[0].id, "ro-s1");
    assert.equal(roSearch.result.isError, undefined);
    assert.equal(roSearch.result.structuredContent.memories.length, 1);
    assert.equal(roTurns.result.isError, undefined);
    assert.equal(roTurns.result.structuredContent.messages.length, 1);
    assert.equal(fs.statSync(roDbPath).mode & 0o777, 0o444, "Read-only archive.sqlite permissions must not be changed");
  } finally {
    try { fs.chmodSync(roDir, 0o755); } catch {}
    try { fs.chmodSync(roDbPath, 0o600); } catch {}
    try { fs.chmodSync(emptyPath, 0o600); } catch {}
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP read worker sees newly ingested WAL data after startup and reopens handles on archive file replacement", async () => {
  const { root, cfg } = makeFixture();
  const mcpCfg = {
    ...cfg,
    sources: { ...cfg.sources, obelisk: { enabled: false } },
    recommender: { ...cfg.recommender, mode: "heuristic" },
  };
  try {
    await shutdownReadWorker();
    assert.equal(getReadWorkerThreadId(), null, "Read worker must start lazily");

    const t1 = Date.UTC(2026, 3, 3, 9, 0, 0);
    const db1 = openArchiveDb(cfg.archiveDbPath);
    try {
      ingestBatch(db1, {
        sessions: [{ id: "wal-s1", source: "alma", title: "Initial WAL Session", project: "/tmp/wal", created_at_ms: t1, updated_at_ms: t1 }],
        messages: [{ id: "wal-m1", session_id: "wal-s1", source: "alma", role: "user", content: "Alpha walvisibility-initial record", created_at_ms: t1 }],
      });
    } finally {
      db1.close();
    }

    // First MCP read lazily starts the worker and caches the read-only handle
    const sBefore = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
      { cfg: mcpCfg },
    );
    assert.equal(sBefore.result.structuredContent.count, 1);
    const tid1 = getReadWorkerThreadId();
    assert.ok(Number.isInteger(tid1) && tid1 > 0, "Expected active read worker threadId after first MCP read");

    // Ingest new session/message into archive.sqlite in WAL mode while worker stays running
    const t2 = Date.UTC(2026, 3, 3, 10, 0, 0);
    const db2 = openArchiveDb(cfg.archiveDbPath);
    try {
      ingestBatch(db2, {
        sessions: [{ id: "wal-s2", source: "alma", title: "Fresh WAL Session", project: "/tmp/wal", created_at_ms: t2, updated_at_ms: t2 }],
        messages: [{ id: "wal-m2", session_id: "wal-s2", source: "alma", role: "user", content: "Beta walvisibility-fresh record", created_at_ms: t2 }],
      });
    } finally {
      db2.close();
    }

    const [afterSessions, afterSearch, afterTurns] = await Promise.all([
      handleMcpMessage(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
        { cfg: mcpCfg },
      ),
      handleMcpMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_search", arguments: { query: "walvisibility-fresh", mode: "heuristic" } } },
        { cfg: mcpCfg },
      ),
      handleMcpMessage(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: "wal-s2" } } },
        { cfg: mcpCfg },
      ),
    ]);

    assert.equal(getReadWorkerThreadId(), tid1, "Subsequent reads must reuse the same persistent worker thread");
    assert.equal(afterSessions.result.structuredContent.count, 2);
    assert.equal(afterSessions.result.structuredContent.sessions[0].id, "wal-s2");
    assert.equal(afterSearch.result.structuredContent.memories.length, 1);
    assert.equal(afterSearch.result.structuredContent.memories[0].session_id, "wal-s2");
    assert.equal(afterTurns.result.structuredContent.messages.length, 1);
    assert.equal(afterTurns.result.structuredContent.messages[0].id, "wal-m2");

    // Atomically replace archive.sqlite with a brand new file (different inode)
    const replacementPath = path.join(root, "replacement-archive.sqlite");
    const t3 = Date.UTC(2026, 3, 3, 11, 0, 0);
    const repDb = openArchiveDb(replacementPath);
    try {
      ingestBatch(repDb, {
        sessions: [{ id: "replaced-s1", source: "alma", title: "Replaced Archive Session", project: "/tmp/rep", created_at_ms: t3, updated_at_ms: t3 }],
        messages: [{ id: "replaced-m1", session_id: "replaced-s1", source: "alma", role: "user", content: "Gamma inode-replacement-token record", created_at_ms: t3 }],
      });
      repDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      repDb.close();
    }
    fs.rmSync(`${cfg.archiveDbPath}-wal`, { force: true });
    fs.rmSync(`${cfg.archiveDbPath}-shm`, { force: true });
    fs.renameSync(replacementPath, cfg.archiveDbPath);

    const [repSessions, repSearch, repTurns] = await Promise.all([
      handleMcpMessage(
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_sessions", arguments: {} } },
        { cfg: mcpCfg },
      ),
      handleMcpMessage(
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_search", arguments: { query: "inode-replacement-token", mode: "heuristic" } } },
        { cfg: mcpCfg },
      ),
      handleMcpMessage(
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: "replaced-s1" } } },
        { cfg: mcpCfg },
      ),
    ]);

    assert.equal(repSessions.result.structuredContent.count, 1);
    assert.equal(repSessions.result.structuredContent.sessions[0].id, "replaced-s1");
    assert.equal(repSearch.result.structuredContent.memories.length, 1);
    assert.equal(repSearch.result.structuredContent.memories[0].session_id, "replaced-s1");
    assert.equal(repTurns.result.structuredContent.messages.length, 1);
    assert.equal(repTurns.result.structuredContent.messages[0].id, "replaced-m1");
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP read worker runs Obelisk snapshot lock fallback inside worker and cleans up temporary snapshot directories", async () => {
  const { root, cfg } = makeFixture();
  const obDir = path.join(root, "ro-obelisk-dir");
  fs.mkdirSync(obDir, { recursive: true });
  const obDbPath = path.join(obDir, "obelisk.sqlite");

  try {
    await shutdownReadWorker();

    // Seed an Obelisk DB with an uncheckpointed WAL inside a 0o555 dir (no -shm),
    // forcing openSnapshotDb fallback on read.
    const odb = new DatabaseSync(obDbPath);
    try {
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT,
          title TEXT,
          project_path TEXT,
          started_at TEXT,
          ended_at TEXT,
          message_count INTEGER
        );
        CREATE TABLE messages (
          uuid TEXT PRIMARY KEY,
          session_id TEXT,
          role TEXT,
          text TEXT,
          timestamp TEXT,
          visibility TEXT,
          is_meta INTEGER
        );
        CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
      `);
      odb.prepare(
        "INSERT INTO sessions (id, source, title, project_path, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("ob-snap-1", "pi", "Snapshot Obelisk Session", "/tmp/ob-snap", "2026-04-04T10:00:00.000Z", "2026-04-04T10:05:00.000Z", 1);
      odb.exec("PRAGMA wal_autocheckpoint = 0;");
      odb.prepare(
        "INSERT INTO messages (uuid, session_id, role, text, timestamp, visibility, is_meta) VALUES (?, ?, ?, ?, ?, 'visible', 0)",
      ).run("ob-snap-m1", "ob-snap-1", "user", "Obelisk snapshotfallback-token message", "2026-04-04T10:01:00.000Z");
      odb.exec("INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages;");
      const savedWal = fs.existsSync(`${obDbPath}-wal`) ? fs.readFileSync(`${obDbPath}-wal`) : null;
      odb.close();
      if (savedWal && savedWal.length > 0) {
        fs.writeFileSync(`${obDbPath}-wal`, savedWal);
      }
    } catch (err) {
      try { odb.close(); } catch {}
      throw err;
    }
    fs.rmSync(`${obDbPath}-shm`, { force: true });
    fs.chmodSync(obDir, 0o555);

    const obCfg = {
      ...cfg,
      archiveDbPath: path.join(root, "no-local-archive.sqlite"),
      sources: { ...cfg.sources, obelisk: { enabled: true, dbPath: obDbPath } },
      recommender: { ...cfg.recommender, mode: "heuristic" },
    };

    const beforeDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("agent-memory-ro-")),
    );

    const [sessRes, searchRes, turnsRes] = await Promise.all([
      handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_sessions", arguments: { source: "obelisk:pi" } } },
        { cfg: obCfg },
      ),
      handleMcpMessage(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_search", arguments: { query: "snapshotfallback-token", mode: "heuristic" } } },
        { cfg: obCfg },
      ),
      handleMcpMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_turns", arguments: { session_id: "ob-snap-1" } } },
        { cfg: obCfg },
      ),
    ]);

    assert.equal(sessRes.result.isError, undefined);
    assert.equal(sessRes.result.structuredContent.count, 1);
    assert.equal(sessRes.result.structuredContent.sessions[0].id, "ob-snap-1");
    assert.equal(searchRes.result.isError, undefined);
    assert.equal(searchRes.result.structuredContent.memories.length, 1);
    assert.equal(turnsRes.result.isError, undefined);
    assert.equal(turnsRes.result.structuredContent.messages.length, 1);
    assert.equal(turnsRes.result.structuredContent.messages[0].id, "ob-snap-m1");

    const leakedDirs = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("agent-memory-ro-") && !beforeDirs.has(name));
    assert.deepEqual(leakedDirs, [], "All agent-memory-ro-* temp snapshot directories must be cleaned up");
  } finally {
    try { fs.chmodSync(obDir, 0o755); } catch {}
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP read worker auto-restarts on unexpected exit while rejecting only in-flight requests with clear errors", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    await shutdownReadWorker();

    const store = createStoreApi(cfg);
    const first = await store.sessionsAsync({ limit: 5 });
    assert.ok(first.length >= 1);
    const tid1 = getReadWorkerThreadId();
    assert.ok(Number.isInteger(tid1) && tid1 > 0);

    // Queue a burst of in-flight requests and immediately terminate the worker unexpectedly.
    // Using a burst avoids a race where a single tiny query completes before worker.terminate()
    // interrupts the already-warm worker thread, and Promise.allSettled prevents unhandled rejections.
    const inFlight = Array.from({ length: 64 }, () => store.sessionsAsync({ limit: 5 }));
    const settledPromise = Promise.allSettled(inFlight);
    await terminateReadWorker();
    const settled = await settledPromise;
    const rejected = settled.filter((r) => r.status === "rejected");
    assert.ok(rejected.length >= 1, "Expected at least one in-flight request to reject on unexpected worker exit");
    for (const r of rejected) {
      assert.match(r.reason?.message || "", /Read worker exited unexpectedly/i);
    }
    assert.equal(getReadWorkerThreadId(), null);

    // Next read call must auto-restart the worker on a new threadId and succeed
    const recovered = await store.sessionsAsync({ limit: 5 });
    assert.ok(recovered.length >= 1);
    const tid2 = getReadWorkerThreadId();
    assert.ok(Number.isInteger(tid2) && tid2 > 0);
    assert.notEqual(tid2, tid1, "Auto-restarted read worker must have a new threadId");
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI status reports readiness diagnostics without leaking secrets, other commands warn on stderr with valid JSON stdout, and MCP stdout stays clean", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-status-diag-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const mcpPath = path.resolve("bin/agent-memory-mcp.mjs");

  try {
    const dataDir = path.join(root, "state");
    const secretValue = "sk-super-secret-do-not-print-987654";
    const keyFile = path.join(root, "api-key");
    fs.writeFileSync(keyFile, `${secretValue}\n`);

    const almaDbPath = path.join(root, "alma.db");
    fs.writeFileSync(almaDbPath, "");
    const missingObeliskDb = path.join(root, "missing-obelisk.sqlite");
    const brainDir = path.join(root, "brain");
    fs.mkdirSync(brainDir, { recursive: true });

    const almaTargetDir = path.join(root, "alma-target");
    fs.mkdirSync(almaTargetDir, { recursive: true });
    const almaMemoryFile = path.join(almaTargetDir, "MEMORY.md");
    fs.writeFileSync(almaMemoryFile, "# memory\n");
    const piDir = path.join(root, "missing-pi");
    const piAgentsFile = path.join(piDir, "AGENTS.md");
    const geminiFile = path.join(root, "GEMINI.md");
    const mcpConfigPath = path.join(root, "mcp_config.json");
    fs.writeFileSync(mcpConfigPath, "{}");

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        apiKeyFile: keyFile,
        dream: { typo: true },
        sources: {
          alma: { enable: true, dbPath: almaDbPath },
          obelisk: { enable: true, dbPath: missingObeliskDb },
          antigravity: { enable: false, brainDir },
        },
        targets: {
          alma: { enable: true, dir: almaTargetDir, memoryFile: almaMemoryFile },
          pi: { enable: true, dir: piDir, agentsFile: piAgentsFile },
          antigravity: { enable: false, geminiFile, mcpConfigPath },
        },
      }),
    );

    const cleanEnv = { ...process.env };
    delete cleanEnv.AGENT_MEMORY_API_KEY;
    delete cleanEnv.AGENT_MEMORY_API_KEY_FILE;
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.AGENT_MEMORY_CONFIG;

    // 1. status reports config metadata, API key readiness/source, warnings, and source/target existence
    const statusRes = spawnSync(process.execPath, [cliPath, "status", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(statusRes.status, 0);
    assert.ok(!statusRes.stdout.includes(secretValue), "status stdout must never expose raw API key");
    assert.ok(!statusRes.stderr.includes(secretValue), "status stderr must never expose raw API key");
    assert.ok(statusRes.stderr.includes('Unknown config key "dream"'));

    const status = JSON.parse(statusRes.stdout);
    // Existing fields preserved
    assert.equal(status.dataDir, dataDir);
    assert.equal(typeof status.apiUrl, "string");
    assert.equal(typeof status.dreamingModel, "string");
    assert.equal(typeof status.recommenderModel, "string");
    assert.equal(typeof status.l0MemoryChars, "number");
    assert.equal(typeof status.l2, "object");
    // New readiness fields
    assert.equal(status.configPath, cfgPath);
    assert.equal(status.configLoaded, true);
    assert.equal(status.apiKeyConfigured, true);
    assert.equal(status.apiKeySource, "config:apiKeyFile");
    assert.equal(status.warnings.length, 1);
    assert.equal(status.warnings[0].code, "unknown_config_key");
    assert.equal(status.warnings[0].path, "dream");
    assert.deepEqual(status.sources.alma, { enabled: true, path: almaDbPath, exists: true });
    assert.deepEqual(status.sources.obelisk, { enabled: true, path: missingObeliskDb, exists: false });
    assert.deepEqual(status.sources.antigravity, { enabled: false, path: brainDir, exists: true });
    assert.equal(status.sources.claude.enabled, true);
    assert.equal(typeof status.sources.claude.path, "string");
    assert.equal(typeof status.sources.claude.exists, "boolean");
    assert.equal(status.sources.codex.enabled, true);
    assert.equal(typeof status.sources.codex.path, "string");
    assert.equal(typeof status.sources.codex.exists, "boolean");
    assert.equal(status.sources.cursor.enabled, true);
    assert.equal(typeof status.sources.cursor.path, "string");
    assert.equal(typeof status.sources.cursor.exists, "boolean");
    assert.deepEqual(status.targets.alma, {
      mode: true,
      enabled: true,
      detected: true,
      readiness: "enabled",
      dir: almaTargetDir,
      dirExists: true,
      memoryFile: almaMemoryFile,
      memoryFileExists: true,
    });
    assert.deepEqual(status.targets.pi, {
      mode: true,
      enabled: true,
      detected: false,
      readiness: "enabled",
      dir: piDir,
      dirExists: false,
      agentsFile: piAgentsFile,
      agentsFileExists: false,
    });
    assert.deepEqual(status.targets.antigravity, {
      mode: false,
      enabled: false,
      detected: true,
      readiness: "disabled",
      geminiFile,
      geminiFileExists: false,
      mcpConfigPath,
      mcpConfigExists: true,
    });
    assert.equal(status.targets.claude.enabled, false);
    assert.equal(status.targets.codex.enabled, false);
    assert.equal(status.targets.cursor.enabled, false);
    assert.equal(typeof status.targets.cursor.rulesFile, "string");

    // 2. Other CLI commands emit concise warnings on stderr while keeping stdout valid JSON
    const listRes = spawnSync(process.execPath, [cliPath, "list", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(listRes.status, 0);
    assert.ok(listRes.stderr.includes('agent-memory: warning: Unknown config key "dream"'));
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.count, 0);
    assert.deepEqual(listJson.memories, []);

    // 3. bin/agent-memory-mcp.mjs emits config warnings only on stderr and keeps stdout strictly valid MCP JSON-RPC
    const initFrame = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`;
    const mcpRes = spawnSync(process.execPath, [mcpPath], {
      input: initFrame,
      encoding: "utf8",
      env: { ...cleanEnv, AGENT_MEMORY_CONFIG: cfgPath },
    });
    assert.equal(mcpRes.status, 0);
    assert.ok(mcpRes.stderr.includes('agent-memory-mcp: warning: Unknown config key "dream"'));
    assert.ok(!mcpRes.stderr.includes(secretValue));
    const mcpLines = mcpRes.stdout.trim().split("\n").filter(Boolean);
    assert.equal(mcpLines.length, 1);
    const mcpReply = JSON.parse(mcpLines[0]);
    assert.equal(mcpReply.jsonrpc, "2.0");
    assert.equal(mcpReply.id, 1);
    assert.equal(mcpReply.result.serverInfo.name, "agent-memory");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Explicit memory privacy enforces excludedProjects across CLI list, inject, MCP list/read/EXPLICIT.md, and prepareDreaming", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-explicit-privacy-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cleanEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
  };
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, ".claude");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claudeFile, "# Claude Instructions\n", "utf8");

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          dataDir,
          privacy: {
            excludedProjects: ["/tmp/excluded-proj"],
            stripPrivateTags: true,
          },
          sources: {
            alma: { enable: false },
            obelisk: { enable: false },
            antigravity: { enable: false },
          },
          targets: {
            alma: { enable: false },
            pi: { enable: false },
            antigravity: { enable: false },
            claude: { enable: true, dir: claudeDir, claudeFile, mcpConfigPath: path.join(root, ".claude.json") },
            codex: { enable: false },
            cursor: { enable: false },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const runCli = (...args) => {
      const res = spawnSync(process.execPath, [cliPath, ...args, "--config", cfgPath], {
        encoding: "utf8",
        env: cleanEnv,
      });
      assert.equal(res.status, 0, `CLI ${args.join(" ")} failed: ${res.stderr}\n${res.stdout}`);
      return res.stdout;
    };

    // Save excluded active (with private tag in category), excluded forgotten, allowed active, allowed forgotten, and global active
    runCli(
      "remember",
      "--project",
      "/tmp/excluded-proj",
      "--category",
      "ops<private>EXPLICIT_PRIVATE_CAT_CANARY</private>",
      "EXPLICIT_EXCLUDED_ACTIVE_CANARY",
    );
    runCli("remember", "--project", "/tmp/excluded-proj", "EXPLICIT_EXCLUDED_FORGOTTEN_CANARY");
    runCli("forget", "EXPLICIT_EXCLUDED_FORGOTTEN_CANARY");

    runCli("remember", "--project", "/tmp/allowed-proj", "--category", "ops", "EXPLICIT_ALLOWED_ACTIVE_CANARY");
    runCli("remember", "--project", "/tmp/allowed-proj", "EXPLICIT_ALLOWED_FORGOTTEN_CANARY");
    runCli("forget", "EXPLICIT_ALLOWED_FORGOTTEN_CANARY");

    runCli("remember", "EXPLICIT_GLOBAL_ACTIVE_CANARY");

    const leakedCanaries = [
      "EXPLICIT_EXCLUDED_ACTIVE_CANARY",
      "EXPLICIT_EXCLUDED_FORGOTTEN_CANARY",
      "EXPLICIT_PRIVATE_CAT_CANARY",
    ];
    const assertNoLeaks = (text, label) => {
      for (const canary of leakedCanaries) {
        assert.ok(!text.includes(canary), `${label} must not leak ${canary}`);
      }
    };

    // 1. CLI list (active, forgotten, all)
    const listActiveOut = runCli("list", "--json");
    assertNoLeaks(listActiveOut, "CLI list active");
    assert.ok(listActiveOut.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY"));
    assert.ok(listActiveOut.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY"));

    const listForgottenOut = runCli("list", "--status", "forgotten", "--json");
    assertNoLeaks(listForgottenOut, "CLI list forgotten");
    assert.ok(listForgottenOut.includes("EXPLICIT_ALLOWED_FORGOTTEN_CANARY"));

    const listAllOut = runCli("list", "--status", "all", "--json");
    assertNoLeaks(listAllOut, "CLI list all");
    assert.ok(listAllOut.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY"));
    assert.ok(listAllOut.includes("EXPLICIT_ALLOWED_FORGOTTEN_CANARY"));
    assert.ok(listAllOut.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY"));

    // 2. CLI inject + target file
    const injectOut = runCli("inject", "--force", "--json");
    assertNoLeaks(injectOut, "CLI inject output");
    const claudeText = fs.readFileSync(claudeFile, "utf8");
    assertNoLeaks(claudeText, "Injected CLAUDE.md");
    assert.ok(claudeText.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY"));
    assert.ok(claudeText.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY"));

    // 3. MCP memory_list, memory_read, and resources/read memory://EXPLICIT.md
    const cfg = loadConfig({ configPath: cfgPath });
    const mcpListActive = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_list", arguments: { status: "active" } },
      },
      { cfg },
    );
    const mcpListActiveText = mcpListActive.result.content[0].text;
    assertNoLeaks(mcpListActiveText, "MCP memory_list active");
    assert.ok(mcpListActiveText.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY"));
    assert.ok(mcpListActiveText.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY"));

    const mcpListAll = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_list", arguments: { status: "all" } },
      },
      { cfg },
    );
    assertNoLeaks(mcpListAll.result.content[0].text, "MCP memory_list all");

    const mcpRead = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_read", arguments: {} },
      },
      { cfg },
    );
    const mcpReadText = mcpRead.result.content[0].text;
    assertNoLeaks(mcpReadText, "MCP memory_read");
    assert.ok(mcpReadText.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY"));
    assert.ok(mcpReadText.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY"));

    const mcpExplicitRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "memory://EXPLICIT.md" },
      },
      { cfg },
    );
    const explicitResText = mcpExplicitRes.result.contents[0].text;
    assertNoLeaks(explicitResText, "MCP resources/read memory://EXPLICIT.md");
    assert.ok(explicitResText.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY"));
    assert.ok(explicitResText.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY"));

    // 4. prepareDreaming (both active explicitMemories and recent forgottenMemories)
    const now = new Date();
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "sess-allowed-1",
            source: "pi",
            title: "Allowed Session",
            project: "/tmp/allowed-proj",
            created_at: now.toISOString(),
            created_at_ms: now.getTime() - 10_000,
            updated_at: now.toISOString(),
            updated_at_ms: now.getTime(),
          },
        ],
        messages: [
          {
            id: "msg-allowed-1",
            session_id: "sess-allowed-1",
            turn_index: 0,
            source: "pi",
            role: "user",
            content: "Let us review the deployment checklist for allowed-proj.",
            created_at: now.toISOString(),
            created_at_ms: now.getTime() - 5_000,
          },
        ],
      });
    });

    const prepared = prepareDreaming(cfg, { now });
    assert.equal(prepared.skipped, false);
    const preparedJson = JSON.stringify({
      explicitMemories: prepared.explicitMemories,
      forgottenMemories: prepared.forgottenMemories,
    });
    assertNoLeaks(preparedJson, "prepareDreaming payload");
    assert.ok(prepared.explicitMemories.some((m) => m.content.includes("EXPLICIT_ALLOWED_ACTIVE_CANARY")));
    assert.ok(prepared.explicitMemories.some((m) => m.content.includes("EXPLICIT_GLOBAL_ACTIVE_CANARY")));
    assert.ok(prepared.forgottenMemories.some((m) => m.content.includes("EXPLICIT_ALLOWED_FORGOTTEN_CANARY")));

    // 5. Verify <private> block in category never entered SQLite table or FTS
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const rawRows = db.prepare("SELECT category, project, content, search_text FROM explicit_memories").all();
      const ftsRows = db.prepare("SELECT category, project, content, search_text FROM explicit_memories_fts").all();
      assert.ok(
        !JSON.stringify(rawRows).includes("EXPLICIT_PRIVATE_CAT_CANARY"),
        "explicit_memories table must not contain stripped <private> category token",
      );
      assert.ok(
        !JSON.stringify(ftsRows).includes("EXPLICIT_PRIVATE_CAT_CANARY"),
        "explicit_memories_fts table must not contain stripped <private> category token",
      );
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI recommend and MCP memory_search redact echoed API key from upstream HTTP 401 errors", async () => {
  const canary = "sk-test-INERT-CANARY-987654";
  const { root, cfg } = makeFixture();

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    const token = auth.replace(/^Bearer\s+/i, "");
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${token}` } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    collectAll(cfg);
    const { port } = server.address();
    const cfgPath = path.join(root, "redaction-config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          dataDir: cfg.dataDir,
          apiUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
          recommender: {
            enable: true,
            mode: "auto",
            model: "test-model",
          },
          sources: {
            alma: { enable: false },
            obelisk: { enable: false },
            antigravity: { enable: false },
          },
          targets: {
            alma: { enable: false },
            pi: { enable: false },
            antigravity: { enable: false },
            claude: { enable: false },
            codex: { enable: false },
            cursor: { enable: false },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const env = {
      ...process.env,
      AGENT_MEMORY_CONFIG: cfgPath,
      AGENT_MEMORY_API_KEY: canary,
      OPENAI_API_KEY: "",
    };

    const runChild = (args, { input } = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
        if (input !== undefined) {
          child.stdin.end(input);
        } else {
          child.stdin.end();
        }
      });

    // 1. CLI `recommend --mode llm` writes redacted error to stderr
    const cliBin = path.resolve("bin/agent-memory.mjs");
    const cliRes = await runChild([cliBin, "recommend", "--config", cfgPath, "--mode", "llm", "Magpie 3425"]);
    assert.notEqual(cliRes.status, 0);
    assert.equal(cliRes.stderr.includes(canary), false, "CLI stderr must not leak API key");
    assert.equal(cliRes.stdout.includes(canary), false, "CLI stdout must not leak API key");
    assert.match(cliRes.stderr, /HTTP 401:/);
    assert.match(cliRes.stderr, /\[REDACTED\]/);

    // 2. MCP `memory_search` in auto mode redacts API key in fallbackReason
    const mcpBin = path.resolve("bin/agent-memory-mcp.mjs");
    const mcpReq = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_search",
        arguments: { query: "Magpie 3425", mode: "auto" },
      },
    })}\n`;
    const mcpRes = await runChild([mcpBin, "--config", cfgPath], { input: mcpReq });
    assert.equal(mcpRes.status, 0, `MCP exited with ${mcpRes.status}: ${mcpRes.stderr}`);
    assert.equal(mcpRes.stdout.includes(canary), false, "MCP stdout must not leak API key");
    assert.equal(mcpRes.stderr.includes(canary), false, "MCP stderr must not leak API key");

    const lines = mcpRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    assert.ok(lines.length >= 1, "MCP server should return a JSON-RPC response line");
    const rpcResp = JSON.parse(lines[0]);
    const fallbackReason = rpcResp?.result?.structuredContent?.fallbackReason || "";
    assert.match(fallbackReason, /HTTP 401:/);
    assert.match(fallbackReason, /\[REDACTED\]/);
    assert.equal(fallbackReason.includes(canary), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("handleMemoryRead queries explicit memories once without sync file I/O and propagates non-ENOENT errors", async () => {
  const { root, cfg } = makeFixture();
  try {
    await shutdownReadWorker();

    fs.mkdirSync(cfg.repoDir, { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "# Memory\nCore facts\n", "utf8");
    fs.writeFileSync(cfg.indexMdPath, "# Index\nTopic list\n", "utf8");
    fs.writeFileSync(cfg.recentMdPath, "# Recent\nLatest session\n", "utf8");

    const store = createStoreApi(cfg);
    store.saveExplicit({ content: "Use read worker for explicit queries", category: "perf", project: "agent-memory" });
    store.saveExplicit({ content: "Keep event loop responsive", category: "perf", project: "agent-memory" });

    // Warm up the read worker so Worker construction doesn't count as file I/O
    await store.listExplicitAsync({ status: "active", limit: 10 });

    const postMessageSpy = mock.method(Worker.prototype, "postMessage");
    const readFileSyncSpy = mock.method(fs, "readFileSync");
    const existsSyncSpy = mock.method(fs, "existsSync");

    let res;
    try {
      res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_read", arguments: {} } },
        { cfg },
      );
    } finally {
      postMessageSpy.mock.restore();
      readFileSyncSpy.mock.restore();
      existsSyncSpy.mock.restore();
    }

    const listExplicitWorkerCalls = postMessageSpy.mock.calls.filter(
      (call) => call.arguments[0]?.type === "request" && call.arguments[0]?.op === "listExplicit",
    );

    assert.equal(res.result.isError, undefined);
    assert.equal(listExplicitWorkerCalls.length, 1, "handleMemoryRead must issue exactly one listExplicit worker query");
    assert.equal(readFileSyncSpy.mock.callCount(), 0, "handleMemoryRead must not call fs.readFileSync");
    assert.equal(existsSyncSpy.mock.callCount(), 0, "handleMemoryRead must not call fs.existsSync");

    const data = res.result.structuredContent;
    assert.equal(data.initialized, true);
    assert.deepEqual(data.missingFiles, []);
    assert.equal(data.memoryMd, "# Memory\nCore facts");
    assert.equal(data.indexMd, "# Index\nTopic list");
    assert.equal(data.recentMd, "# Recent\nLatest session");
    assert.equal(data.explicitMd, readExplicitMemoriesMarkdown(cfg));
    assert.deepEqual(data.explicitMemories, store.listExplicit({ status: "active", limit: 200 }));

    // Disabled explicitMemories: explicitMd is empty, explicitMemories still returned, EXPLICIT.md resource gives disabled notice
    const disabledCfg = { ...cfg, explicitMemories: { enable: false } };
    const disabledRead = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg: disabledCfg },
    );
    assert.equal(disabledRead.result.structuredContent.explicitMd, "");
    assert.equal(disabledRead.result.structuredContent.explicitMemories.length, 2);
    assert.deepEqual(disabledRead.result.structuredContent.disabledFiles, ["EXPLICIT.md"]);

    const disabledResource = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "memory://EXPLICIT.md" } },
      { cfg: disabledCfg },
    );
    assert.equal(disabledResource.result.contents[0].text, getMcpResourceDisabledState("memory://EXPLICIT.md", disabledCfg.language));
    assert.match(disabledResource.result.contents[0].text, /config\.json.*禁用/);
    assert.doesNotMatch(disabledResource.result.contents[0].text, /agent-memory remember/);

    // Non-ENOENT filesystem error (EISDIR) propagates as tool error and JSON-RPC error
    const dirAsMemoryFile = path.join(root, "memory-dir-error");
    fs.mkdirSync(dirAsMemoryFile, { recursive: true });
    const badPathCfg = { ...cfg, memoryMdPath: dirAsMemoryFile };

    const badRead = await handleMcpMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg: badPathCfg },
    );
    assert.equal(badRead.result.isError, true);
    assert.match(badRead.result.content[0].text, /EISDIR|illegal operation on a directory/i);

    const badResource = await handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "memory://MEMORY.md" } },
      { cfg: badPathCfg },
    );
    assert.equal(badResource.error.code, -32603);
    assert.match(badResource.error.message, /EISDIR|illegal operation on a directory/i);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP ping stays non-blocking while memory_read, memory_list, and resources/read contend with an exclusive SQLite write lock", async () => {
  const { root, cfg } = makeFixture();
  const lockDb = null;
  let heldLockDb = lockDb;
  let rl = null;
  try {
    await shutdownReadWorker();

    fs.mkdirSync(cfg.repoDir, { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "# Memory\nLocked test\n", "utf8");
    fs.writeFileSync(cfg.indexMdPath, "# Index\nLocked test\n", "utf8");
    fs.writeFileSync(cfg.recentMdPath, "# Recent\nLocked test\n", "utf8");

    const store = createStoreApi(cfg);
    store.saveExplicit({ content: "Concurrent ping must not stall", category: "perf", project: "agent-memory" });

    const input = new PassThrough();
    const output = new PassThrough();
    const pending = new Map();
    const outRl = readline.createInterface({ input: output, crlfDelay: Infinity });
    outRl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve({ msg, receivedAt: performance.now() });
      }
    });

    const sendReq = (id, method, params = {}) =>
      new Promise((resolve) => {
        pending.set(id, { resolve });
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    rl = startMcpStdioServer(cfg, { input, output });

    // Acquire an exclusive SQLite lock before the read worker opens archive.sqlite so reads contend on the lock
    heldLockDb = new DatabaseSync(cfg.archiveDbPath);
    heldLockDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
    heldLockDb.exec("BEGIN EXCLUSIVE;");
    heldLockDb.exec("UPDATE explicit_memories SET updated_at_ms = updated_at_ms;");

    const lockDurationMs = 350;
    const lockStartedAt = performance.now();
    const lockReleaseTimer = setTimeout(() => {
      try {
        heldLockDb.exec("COMMIT;");
        heldLockDb.exec("PRAGMA locking_mode = NORMAL;");
        heldLockDb.prepare("SELECT 1").get();
      } finally {
        heldLockDb.close();
        heldLockDb = null;
      }
    }, lockDurationMs);

    try {
      const readPromise = sendReq("read-1", "tools/call", { name: "memory_read", arguments: {} });
      const listPromise = sendReq("list-1", "tools/call", { name: "memory_list", arguments: {} });
      const resPromise = sendReq("res-1", "resources/read", { uri: "memory://EXPLICIT.md" });

      // Give the worker requests a tick to enter SQLite lock contention, then measure ping latency
      await new Promise((r) => setTimeout(r, 30));
      const pingStart = performance.now();
      const pingRes = await sendReq("ping-1", "ping");
      const pingLatencyMs = pingRes.receivedAt - pingStart;

      assert.deepEqual(pingRes.msg.result, {});
      assert.ok(
        pingLatencyMs < 100,
        `MCP ping stalled during exclusive SQLite lock (${pingLatencyMs.toFixed(2)} ms; expected < 100 ms)`,
      );

      const [readRes, listRes, explicitRes] = await Promise.all([readPromise, listPromise, resPromise]);
      assert.ok(
        readRes.receivedAt - lockStartedAt >= 250,
        "memory_read should have contended on the exclusive lock inside the worker thread",
      );
      assert.equal(readRes.msg.result.isError, undefined);
      assert.equal(readRes.msg.result.structuredContent.explicitMemories.length, 1);
      assert.equal(listRes.msg.result.isError, undefined);
      assert.equal(listRes.msg.result.structuredContent.count, 1);
      assert.match(explicitRes.msg.result.contents[0].text, /Concurrent ping must not stall/);
    } finally {
      clearTimeout(lockReleaseTimer);
      outRl.close();
      input.end();
    }
  } finally {
    if (heldLockDb) {
      try { heldLockDb.exec("ROLLBACK;"); } catch {}
      try { heldLockDb.close(); } catch {}
    }
    if (rl) {
      try { rl.close(); } catch {}
    }
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_search supports since, until, source, and raw mode (multi-hit, limit>20, empty-query scan, disabled recommender) and validates dates", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-filters-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const cfg = loadConfig({
      dataDir: path.join(root, "data"),
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    // 1. Verify MCP schemas expose new properties and bounds
    const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
    const sessionsTool = MCP_TOOLS.find((t) => t.name === "memory_sessions");
    assert.ok(searchTool.inputSchema.properties.since);
    assert.ok(searchTool.inputSchema.properties.until);
    assert.ok(searchTool.inputSchema.properties.source);
    assert.equal(searchTool.inputSchema.properties.limit.maximum, 100);
    assert.ok(searchTool.inputSchema.properties.mode.enum.includes("raw"));
    assert.ok(sessionsTool.inputSchema.properties.until);

    // 2. Seed local archive (including 25 hits in one session + date-separated sessions + explicit memory) and Obelisk
    const burstMessages = [];
    for (let i = 0; i < 25; i += 1) {
      const minute = String(i).padStart(2, "0");
      burstMessages.push({
        id: `burst-${i}`,
        session_id: "sess-burst",
        source: "alma",
        role: i % 2 === 0 ? "user" : "assistant",
        content: `rawbursttoken turn ${i} discussing pipeline cache`,
        created_at: `2026-07-10T10:${minute}:00.000Z`,
      });
    }

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "sess-early",
            source: "alma",
            title: "Early July session",
            project: "/repos/alpha",
            created_at: "2026-07-01T08:00:00.000Z",
            updated_at: "2026-07-01T09:00:00.000Z",
          },
          {
            id: "sess-mid",
            source: "antigravity",
            title: "Mid July session",
            project: "/repos/beta",
            created_at: "2026-07-05T08:00:00.000Z",
            updated_at: "2026-07-05T09:00:00.000Z",
          },
          {
            id: "sess-burst",
            source: "alma",
            title: "Burst session",
            project: "/repos/alpha",
            created_at: "2026-07-10T10:00:00.000Z",
            updated_at: "2026-07-10T10:25:00.000Z",
          },
        ],
        messages: [
          {
            id: "m-early",
            session_id: "sess-early",
            source: "alma",
            role: "user",
            content: "filterprobe early alma note",
            created_at: "2026-07-01T09:00:00.000Z",
          },
          {
            id: "m-mid",
            session_id: "sess-mid",
            source: "antigravity",
            role: "user",
            content: "filterprobe mid antigravity note",
            created_at: "2026-07-05T09:00:00.000Z",
          },
          ...burstMessages,
        ],
      });
      saveExplicitMemory(db, {
        id: "exp-filterprobe",
        content: "filterprobe pinned preference for alpha",
        category: "preference",
        project: "/repos/alpha",
        now: new Date("2026-07-06T12:00:00.000Z"),
      });
    });

    createMinimalObeliskDb(obeliskDbPath, {
      sessions: [
        {
          id: "ob-mid",
          source: "pi",
          title: "Obelisk mid session",
          project_path: "/repos/beta",
          started_at: "2026-07-05T11:00:00.000Z",
          ended_at: "2026-07-05T12:00:00.000Z",
        },
        {
          id: "ob-late",
          source: "pi",
          title: "Obelisk late session",
          project_path: "/repos/beta",
          started_at: "2026-07-15T11:00:00.000Z",
          ended_at: "2026-07-15T12:00:00.000Z",
        },
      ],
      messages: [
        {
          uuid: "om-mid",
          session_id: "ob-mid",
          role: "user",
          text: "filterprobe mid obelisk note",
          timestamp: "2026-07-05T12:00:00.000Z",
        },
        {
          uuid: "om-late",
          session_id: "ob-late",
          role: "user",
          text: "filterprobe late obelisk note",
          timestamp: "2026-07-15T12:00:00.000Z",
        },
      ],
    });

    // 3. Heuristic mode threads since/until/source filters cleanly
    const dateBoundedHeur = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "filterprobe",
            since: "2026-07-04",
            until: "2026-07-07",
            limit: 10,
            mode: "heuristic",
          },
        },
      },
      { cfg },
    );
    assert.equal(dateBoundedHeur.result.isError, undefined);
    const heurMsgIds = dateBoundedHeur.result.structuredContent.memories.map((m) => m.message_id).sort();
    assert.deepEqual(heurMsgIds, ["exp-filterprobe", "m-mid", "om-mid"]);

    // Source filtering across explicit, local, and obelisk
    const sourceExplicit = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "filterprobe", source: "explicit", mode: "heuristic" },
        },
      },
      { cfg },
    );
    assert.deepEqual(
      sourceExplicit.result.structuredContent.memories.map((m) => m.message_id),
      ["exp-filterprobe"],
    );

    const sourceObelisk = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "filterprobe", source: "obelisk:pi", until: "2026-07-10", mode: "heuristic" },
        },
      },
      { cfg },
    );
    assert.deepEqual(
      sourceObelisk.result.structuredContent.memories.map((m) => m.message_id),
      ["om-mid"],
    );

    // 4. Raw mode bypasses session deduplication and allows limit > 20 (up to 100)
    const heurBurst = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "rawbursttoken", limit: 20, mode: "heuristic" },
        },
      },
      { cfg },
    );
    assert.equal(heurBurst.result.structuredContent.memories.length, 1);

    const rawBurst = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "rawbursttoken", limit: 25, mode: "raw" },
        },
      },
      { cfg },
    );
    assert.equal(rawBurst.result.isError, undefined);
    assert.equal(rawBurst.result.structuredContent.mode, "raw");
    assert.equal(rawBurst.result.structuredContent.memories.length, 25);
    assert.ok(rawBurst.result.structuredContent.memories.every((m) => m.session_id === "sess-burst"));
    assert.ok(rawBurst.result.structuredContent.memories.every((m) => typeof m.id === "string" && typeof m.content === "string"));

    // 5. Raw mode allows empty query when at least one filter is provided, and skips when none are provided
    const rawEmptyFiltered = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "",
            since: "2026-07-05",
            until: "2026-07-05",
            source: "antigravity",
            limit: 10,
            mode: "raw",
          },
        },
      },
      { cfg },
    );
    assert.equal(rawEmptyFiltered.result.isError, undefined);
    assert.equal(rawEmptyFiltered.result.structuredContent.mode, "raw");
    assert.deepEqual(
      rawEmptyFiltered.result.structuredContent.memories.map((m) => m.message_id),
      ["m-mid"],
    );

    const rawEmptyUnfiltered = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "", mode: "raw" },
        },
      },
      { cfg },
    );
    assert.equal(rawEmptyUnfiltered.result.isError, true);
    assert.match(rawEmptyUnfiltered.result.content[0].text, /query.*raw.*project.*source.*since.*until/i);

    // 6. Raw mode skips cfg.recommender.enable guard while heuristic mode still skips as disabled
    const disabledCfg = loadConfig({
      dataDir: cfg.dataDir,
      recommender: { enable: false },
      sources: cfg.sources,
    });
    const disabledHeur = await recommendContext(disabledCfg, { prompt: "filterprobe", mode: "heuristic" });
    assert.equal(disabledHeur.mode, "skipped");
    assert.equal(disabledHeur.skipReason, "disabled");

    const disabledRaw = await recommendContext(disabledCfg, {
      prompt: "filterprobe",
      source: "antigravity",
      mode: "raw",
      limit: 10,
    });
    assert.equal(disabledRaw.mode, "raw");
    assert.deepEqual(disabledRaw.memories.map((m) => m.message_id), ["m-mid"]);

    // 7. Limit bounds: >20 rejected for recommender modes, >100 rejected for raw mode
    const overLimitHeur = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "filterprobe", limit: 21, mode: "heuristic" } },
      },
      { cfg },
    );
    assert.equal(overLimitHeur.result.isError, true);

    const overLimitRaw = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "filterprobe", limit: 101, mode: "raw" } },
      },
      { cfg },
    );
    assert.equal(overLimitRaw.result.isError, true);

    // 8. Invalid date strings and inverted date ranges (since > until) rejected consistently
    for (const toolName of ["memory_search", "memory_sessions"]) {
      const badSince = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `bad-since-${toolName}`,
          method: "tools/call",
          params: { name: toolName, arguments: { since: "not-a-date" } },
        },
        { cfg },
      );
      assert.equal(badSince.result.isError, true);
      assert.match(badSince.result.content[0].text, /since/i);

      const badUntil = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `bad-until-${toolName}`,
          method: "tools/call",
          params: { name: toolName, arguments: { until: "not-a-date" } },
        },
        { cfg },
      );
      assert.equal(badUntil.result.isError, true);
      assert.match(badUntil.result.content[0].text, /until/i);

      const invertedRange = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `inverted-${toolName}`,
          method: "tools/call",
          params: { name: toolName, arguments: { since: "2026-07-10", until: "2026-07-05" } },
        },
        { cfg },
      );
      assert.equal(invertedRange.result.isError, true);
      assert.match(invertedRange.result.content[0].text, /since.*until/i);
    }

    // 9. memory_sessions supports until across local SQLite and Obelisk (YYYY-MM-DD and timezone offset)
    const sessionsBounded = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "memory_sessions",
          arguments: { since: "2026-07-04", until: "2026-07-06" },
        },
      },
      { cfg },
    );
    assert.equal(sessionsBounded.result.isError, undefined);
    assert.deepEqual(
      sessionsBounded.result.structuredContent.sessions.map((s) => s.id).sort(),
      ["ob-mid", "sess-mid"],
    );

    // Timezone offset until: 2026-07-05T18:00:00+08:00 == 2026-07-05T10:00:00.000Z includes sess-early & sess-mid (09:00Z) but excludes ob-mid (12:00Z)
    const sessionsTzUntil = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "memory_sessions",
          arguments: { until: "2026-07-05T18:00:00+08:00" },
        },
      },
      { cfg },
    );
    assert.equal(sessionsTzUntil.result.isError, undefined);
    assert.deepEqual(
      sessionsTzUntil.result.structuredContent.sessions.map((s) => s.id).sort(),
      ["sess-early", "sess-mid"],
    );

    // Direct store session query unit checks for until
    const directLocal = queryLocalSessions(cfg.archiveDbPath, { until: "2026-07-02" });
    assert.deepEqual(directLocal.map((s) => s.id), ["sess-early"]);

    const directObelisk = queryObeliskSessions(obeliskDbPath, { until: "2026-07-10" });
    assert.deepEqual(directObelisk.map((s) => s.id), ["ob-mid"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_edit, memory_forget dry_run, and memory_restore enforce validation, concurrency, FTS5, and target refresh", async () => {
  const { root, cfg } = makeFixture();
  try {
    const piAgentsPath = cfg.targets.pi.agentsFile;
    fs.mkdirSync(path.dirname(piAgentsPath), { recursive: true });
    fs.writeFileSync(piAgentsPath, "# Pi Agent\n", "utf8");

    const callTool = (id, name, args) =>
      handleMcpMessage(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
        { cfg },
      );

    // 1. Save an explicit memory via MCP
    const saveRes = await callTool(1, "memory_save", {
      content: "Use zx-omega-old workflow for releases",
      category: "release",
      project: "agent-memory",
    });
    assert.equal(saveRes.result.isError, undefined);
    const saved = saveRes.result.structuredContent.memory;
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /zx-omega-old/);

    // 2. Edit in place via memory_edit with expected_updated_at
    const editRes = await callTool(2, "memory_edit", {
      id: saved.id,
      content: "Use zx-omega-new workflow for releases",
      category: "",
      project: null,
      expected_updated_at: saved.updated_at,
    });
    assert.equal(editRes.result.isError, undefined);
    const edited = editRes.result.structuredContent.memory;
    assert.equal(edited.id, saved.id);
    assert.equal(edited.created_at, saved.created_at);
    assert.equal(edited.content, "Use zx-omega-new workflow for releases");
    assert.equal(edited.category, null);
    assert.equal(edited.project, null);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /zx-omega-new/);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /zx-omega-old/);

    // Verify memory_search reflects updated FTS5 index
    const searchNew = await callTool(3, "memory_search", { query: "zx-omega-new", mode: "heuristic" });
    assert.ok(searchNew.result.structuredContent.memories.some((m) => m.content.includes("zx-omega-new")));
    const searchOld = await callTool(4, "memory_search", { query: "zx-omega-old", mode: "heuristic" });
    assert.equal(searchOld.result.structuredContent.memories.length, 0);

    // 3. Stale expected_updated_at fails cleanly
    const conflictRes = await callTool(5, "memory_edit", {
      id: saved.id,
      content: "Stale write",
      expected_updated_at: "1999-01-01T00:00:00.000Z",
    });
    assert.equal(conflictRes.result.isError, true);
    assert.match(conflictRes.result.content[0].text, /Conflict editing explicit memory/);

    // 4. memory_forget with dry_run: true previews without mutating DB or target file
    const targetBeforeDry = fs.readFileSync(piAgentsPath, "utf8");
    const dryRes = await callTool(6, "memory_forget", { query: "zx-omega-new", dry_run: true });
    assert.equal(dryRes.result.isError, undefined);
    assert.equal(dryRes.result.structuredContent.dryRun, true);
    assert.equal(dryRes.result.structuredContent.forgotten, false);
    assert.equal(dryRes.result.structuredContent.count, 1);
    assert.deepEqual(dryRes.result.structuredContent.ids, [saved.id]);
    assert.equal(dryRes.result.structuredContent.inject, null);
    assert.equal(fs.readFileSync(piAgentsPath, "utf8"), targetBeforeDry);

    // 5. Real memory_forget soft-deletes; memory_edit rejects forgotten memory; memory_restore brings it back
    const forgetRes = await callTool(7, "memory_forget", { id: saved.id });
    assert.equal(forgetRes.result.structuredContent.forgotten, true);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /zx-omega-new/);

    const editForgotten = await callTool(8, "memory_edit", { id: saved.id, content: "Should fail" });
    assert.equal(editForgotten.result.isError, true);
    assert.match(editForgotten.result.content[0].text, /Restore it first/i);

    const restoreRes = await callTool(9, "memory_restore", { query: "zx-omega-new" });
    assert.equal(restoreRes.result.isError, undefined);
    assert.equal(restoreRes.result.structuredContent.restored, true);
    assert.equal(restoreRes.result.structuredContent.count, 1);
    assert.deepEqual(restoreRes.result.structuredContent.ids, [saved.id]);
    assert.equal(restoreRes.result.structuredContent.memories[0].status, "active");
    assert.equal(restoreRes.result.structuredContent.memories[0].forgotten_at, null);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /zx-omega-new/);

    // 6. Strict argument validation for memory_edit, memory_forget dry_run, and memory_restore
    const invalidCalls = [
      { name: "memory_edit", args: {} },
      { name: "memory_edit", args: { id: saved.id } },
      { name: "memory_edit", args: { id: saved.id, content: "   " } },
      { name: "memory_edit", args: { id: saved.id, content: "ok", unknownKey: true } },
      { name: "memory_edit", args: { id: saved.id, content: "x".repeat(4001) } },
      { name: "memory_edit", args: { id: saved.id, content: "ok", expected_updated_at: "   " } },
      { name: "memory_forget", args: { id: saved.id, dry_run: "true" } },
      { name: "memory_restore", args: {} },
      { name: "memory_restore", args: { id: "   " } },
      { name: "memory_restore", args: { id: saved.id, extra: 1 } },
    ];
    for (let i = 0; i < invalidCalls.length; i += 1) {
      const { name, args } = invalidCalls[i];
      const res = await callTool(100 + i, name, args);
      assert.equal(res.result.isError, true, `Expected error for ${name}(${JSON.stringify(args)})`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Cursor .mdc rules injection preserves frontmatter & user content, and uninstall-targets cleans markers and mcp.json", async () => {
  const root = makeTempDir("agent-memory-cursor-rules-");
  try {
    const dataDir = path.join(root, "state");
    const cursorDir = path.join(root, ".cursor");
    const rulesFile = path.join(cursorDir, "rules", "agent-memory.mdc");
    const mcpPath = path.join(cursorDir, "mcp.json");

    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: {
          enable: true,
          dir: cursorDir,
          rulesFile,
          mcpConfigPath: mcpPath,
          injectPrompt: true,
        },
      },
    });
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Preferences\n- Always write unit tests\n");

    // 1. Fresh .mdc file gets default YAML frontmatter outside markers
    await installTargetIntegrations(cfg, { mcpCommand: "/bin/mock-mcp" });
    const inj1 = injectTargets(cfg);
    assert.equal(inj1.results.cursor.changed, true);
    const content1 = fs.readFileSync(rulesFile, "utf8");
    assert.match(content1, /^---\ndescription: .+\nalwaysApply: true\n---\n\n<!-- agent-memory:begin -->/);
    assert.ok(content1.includes("Always write unit tests"));
    assert.ok(content1.includes("<!-- agent-memory:end -->"));

    // 2. Existing custom .mdc frontmatter + user text outside markers are preserved on re-inject
    const customMdc = [
      "---",
      "description: Custom project rules",
      "globs: **/*.ts",
      "alwaysApply: false",
      "---",
      "",
      "# User Cursor Rules",
      "- Keep functions small.",
      "",
    ].join("\n");
    fs.writeFileSync(rulesFile, customMdc);
    const inj2 = injectTargets(cfg);
    assert.equal(inj2.results.cursor.changed, true);
    const content2 = fs.readFileSync(rulesFile, "utf8");
    assert.ok(content2.startsWith("---\ndescription: Custom project rules\nglobs: **/*.ts\nalwaysApply: false\n---"));
    assert.ok(content2.includes("# User Cursor Rules\n- Keep functions small."));
    assert.ok(content2.includes("<!-- agent-memory:begin -->"));
    assert.ok(content2.includes("Always write unit tests"));

    // 3. uninstall-targets clears markers (keeping frontmatter & user text) and removes MCP entry
    const uninst = await uninstallTargetIntegrations(cfg);
    assert.equal(uninst.markers.cursor.changed, true);
    assert.equal(uninst.cursorMcp.changed, true);
    const afterRules = fs.readFileSync(rulesFile, "utf8");
    assert.ok(!afterRules.includes("agent-memory:begin"));
    assert.ok(!afterRules.includes("Always write unit tests"));
    assert.ok(afterRules.startsWith("---\ndescription: Custom project rules\nglobs: **/*.ts\nalwaysApply: false\n---"));
    assert.ok(afterRules.includes("# User Cursor Rules\n- Keep functions small."));
    const afterMcp = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
    assert.equal(afterMcp.mcpServers?.["agent-memory"], undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI and MCP entrypoints keep static import graphs minimal and do not eagerly load heavy modules on flag/config commands", () => {
  const repoRoot = path.resolve(".");
  const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;

  function collectStaticGraph(entryRelPath) {
    const entryAbs = path.resolve(repoRoot, entryRelPath);
    const localFiles = new Set();
    const builtins = new Set();
    const visited = new Set([entryAbs]);
    const queue = [entryAbs];

    while (queue.length > 0) {
      const current = queue.shift();
      const source = fs.readFileSync(current, "utf8");
      for (const match of source.matchAll(STATIC_IMPORT_RE)) {
        const spec = match[1];
        if (spec.startsWith("node:")) {
          builtins.add(spec);
          continue;
        }
        if (spec.startsWith(".")) {
          const target = path.resolve(path.dirname(current), spec);
          const rel = path.relative(repoRoot, target).split(path.sep).join("/");
          localFiles.add(rel);
          if (!visited.has(target)) {
            visited.add(target);
            queue.push(target);
          }
        }
      }
    }

    return {
      localFiles: [...localFiles].sort(),
      builtins: [...builtins].sort(),
    };
  }

  // 1. Zero-dependency leaf modules
  assert.deepEqual(collectStaticGraph("src/meta.mjs"), { localFiles: [], builtins: [] });
  assert.deepEqual(collectStaticGraph("src/doctor-format.mjs"), { localFiles: [], builtins: [] });
  assert.deepEqual(collectStaticGraph("src/query-format.mjs"), { localFiles: [], builtins: [] });

  // 2. src/cli.mjs statically imports only src/meta.mjs (not src/mcp.mjs, src/store.mjs, or src/doctor.mjs)
  const cliGraph = collectStaticGraph("src/cli.mjs");
  assert.deepEqual(cliGraph.localFiles, ["src/meta.mjs"]);
  assert.ok(!cliGraph.localFiles.includes("src/mcp.mjs"));
  assert.ok(!cliGraph.localFiles.includes("src/store.mjs"));
  assert.ok(!cliGraph.localFiles.includes("src/doctor.mjs"));

  // 3. bin/agent-memory-mcp.mjs statically imports only src/meta.mjs
  const mcpBinGraph = collectStaticGraph("bin/agent-memory-mcp.mjs");
  assert.deepEqual(mcpBinGraph.localFiles, ["src/meta.mjs"]);
  assert.deepEqual(mcpBinGraph.builtins, []);

  // 4. bin/agent-memory.mjs statically imports only lightweight CLI/meta/formatter modules and core built-ins
  const cliBinGraph = collectStaticGraph("bin/agent-memory.mjs");
  assert.deepEqual(cliBinGraph.localFiles, [
    "src/backup-format.mjs",
    "src/cli.mjs",
    "src/doctor-format.mjs",
    "src/lifelog/format.mjs",
    "src/meta.mjs",
    "src/query-format.mjs",
  ]);
  assert.ok(!cliBinGraph.localFiles.includes("src/mcp.mjs"));
  assert.ok(!cliBinGraph.localFiles.includes("src/store.mjs"));
  assert.ok(!cliBinGraph.localFiles.includes("src/doctor.mjs"));
  assert.ok(!cliBinGraph.builtins.includes("node:sqlite"));
  assert.ok(!cliBinGraph.builtins.includes("node:worker_threads"));

  // 5. Runtime module-load check: --help, --version, agent-memory-mcp --version, and config do not load heavy modules
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-lazy-load-"));
  try {
    const hookPath = path.join(root, "record-loads.mjs");
    fs.writeFileSync(
      hookPath,
      [
        'import fs from "node:fs";',
        'import { registerHooks } from "node:module";',
        "const logFile = process.env.LOAD_LOG_FILE;",
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        "    const resolved = nextResolve(specifier, context);",
        '    if (logFile && resolved?.url) fs.appendFileSync(logFile, `${resolved.url}\\n`);',
        "    return resolved;",
        "  },",
        "});",
        "",
      ].join("\n"),
    );

    const forbidden = [
      "/src/mcp.mjs",
      "/src/store.mjs",
      "/src/doctor.mjs",
      "node:sqlite",
      "node:worker_threads",
    ];

    const scenarios = [
      { label: "cli --help", args: [path.resolve("bin/agent-memory.mjs"), "--help"] },
      { label: "cli --version", args: [path.resolve("bin/agent-memory.mjs"), "--version"] },
      { label: "mcp --version", args: [path.resolve("bin/agent-memory-mcp.mjs"), "--version"] },
      { label: "mcp --help", args: [path.resolve("bin/agent-memory-mcp.mjs"), "--help"] },
      { label: "cli config", args: [path.resolve("bin/agent-memory.mjs"), "config"] },
    ];

    for (const scenario of scenarios) {
      const logFile = path.join(root, `${scenario.label.replace(/[^a-z0-9]+/gi, "_")}.log`);
      const res = spawnSync(process.execPath, ["--import", pathToFileURL(hookPath).href, ...scenario.args], {
        encoding: "utf8",
        env: {
          ...process.env,
          LOAD_LOG_FILE: logFile,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "xdg-config"),
          XDG_STATE_HOME: path.join(root, "xdg-state"),
          AGENT_MEMORY_CONFIG: "",
          AGENT_MEMORY_DATA_DIR: "",
        },
      });
      assert.equal(res.status, 0, `${scenario.label} should exit 0 (stderr: ${res.stderr})`);
      const loaded = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [];
      for (const bad of forbidden) {
        assert.ok(
          !loaded.some((url) => url.endsWith(bad) || url === bad),
          `${scenario.label} must not load ${bad}; loaded: ${loaded.join(", ")}`,
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP search validation and config-aware read states handle disabled features cleanly", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-config-states-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "data"),
      apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
      apiKey: "test-key",
      recommender: { enabled: false, mode: "auto" },
      recentConversations: { enabled: false },
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "s-disabled-rec",
            source: "alma",
            title: "Offline heuristic recall",
            created_at: "2026-12-22T10:00:00.000Z",
          },
        ],
        messages: [
          {
            id: "m-disabled-rec",
            session_id: "s-disabled-rec",
            source: "alma",
            role: "user",
            content: "Configure offlinetoken heuristic retrieval for MCP search",
            created_at: "2026-12-22T10:00:05.000Z",
          },
        ],
      });
    });

    // 1. tools/list advertises required: ["query"] and minLength: 1 on memory_search
    const toolsResp = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { cfg });
    const searchTool = toolsResp.result.tools.find((t) => t.name === "memory_search");
    assert.equal(searchTool.inputSchema.required, undefined);
    assert.equal(searchTool.inputSchema.properties.query.minLength, undefined);
    assert.deepEqual(searchTool.inputSchema.properties.mode.enum, ["auto", "llm", "heuristic", "raw"]);

    // 2. Missing {} and whitespace-only { query: "   " } calls return isError: true
    const missingQuery = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_search", arguments: {} } },
      { cfg },
    );
    assert.equal(missingQuery.result.isError, true);
    assert.match(missingQuery.result.content[0].text, /Missing required parameter 'query'/i);

    const blankQuery = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_search", arguments: { query: "   " } } },
      { cfg },
    );
    assert.equal(blankQuery.result.isError, true);
    assert.match(blankQuery.result.content[0].text, /Invalid parameter 'query'.*non-empty string/i);

    // 3. Explicit memory_search runs local heuristic retrieval without calling fetchImpl when recommender.enabled is false
    let fetchCalls = 0;
    const failFetch = async () => {
      fetchCalls += 1;
      throw new Error("fetchImpl must not be called when recommender.enabled is false");
    };
    const explicitSearch = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "offlinetoken" } },
      },
      { cfg, fetchImpl: failFetch },
    );
    assert.equal(explicitSearch.result.isError, undefined);
    const sc = explicitSearch.result.structuredContent;
    assert.equal(sc.mode, "heuristic");
    assert.equal(sc.fallback, false);
    assert.ok(sc.memories.length >= 1);
    assert.equal(sc.memories[0].message_id, "m-disabled-rec");

    // Even if caller asks for mode: "llm" while recommender.enabled is false, never invoke fetchImpl
    const explicitLlmSearch = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "offlinetoken", mode: "llm" } },
      },
      { cfg, fetchImpl: failFetch },
    );
    assert.equal(explicitLlmSearch.result.isError, undefined);
    assert.equal(explicitLlmSearch.result.structuredContent.mode, "heuristic");
    assert.equal(fetchCalls, 0);

    // Explicit mode: "off" still skips with mode_off
    const explicitOff = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "offlinetoken", mode: "off" } },
      },
      { cfg, fetchImpl: failFetch },
    );
    assert.equal(explicitOff.result.structuredContent.mode, "skipped");
    assert.equal(explicitOff.result.structuredContent.skipReason, "mode_off");

    // 4. Automatic recommendContext (explicit: false) still skips with skipReason: "disabled"
    const autoDisabled = await recommendContext(cfg, { prompt: "offlinetoken", explicit: false, fetchImpl: failFetch });
    assert.equal(autoDisabled.mode, "skipped");
    assert.equal(autoDisabled.skipReason, "disabled");
    assert.equal(fetchCalls, 0);

    // 5. memory_read with recentConversations.enabled: false stays initialized: true when MEMORY.md and INDEX.md exist
    fs.mkdirSync(cfg.repoDir, { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "# Memory\nReady\n", "utf8");
    fs.writeFileSync(cfg.indexMdPath, "# Index\nReady\n", "utf8");

    const readResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg },
    );
    const readData = readResp.result.structuredContent;
    assert.equal(readData.initialized, true);
    assert.deepEqual(readData.missingFiles, []);
    assert.deepEqual(readData.disabledFiles, ["RECENT.md"]);
    assert.equal(readData.recentMd, "");

    // 6. resources/read for memory://RECENT.md and memory://EXPLICIT.md return localized config.json disabled notices
    const recentResZh = await handleMcpMessage(
      { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "memory://RECENT.md" } },
      { cfg },
    );
    assert.equal(recentResZh.result.contents[0].text, getMcpResourceDisabledState("memory://RECENT.md", "zh"));
    assert.match(recentResZh.result.contents[0].text, /config\.json.*禁用/);
    assert.doesNotMatch(recentResZh.result.contents[0].text, /agent-memory recent/);

    const explicitDisabledCfg = { ...cfg, explicitMemories: { enabled: false } };
    const explicitResZh = await handleMcpMessage(
      { jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri: "memory://EXPLICIT.md" } },
      { cfg: explicitDisabledCfg },
    );
    assert.equal(explicitResZh.result.contents[0].text, getMcpResourceDisabledState("memory://EXPLICIT.md", "zh"));
    assert.match(explicitResZh.result.contents[0].text, /config\.json.*禁用/);
    assert.doesNotMatch(explicitResZh.result.contents[0].text, /agent-memory remember/);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP schemas and CLI help document plain agent source names without obelisk:pi", () => {
  const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
  const sessionsTool = MCP_TOOLS.find((t) => t.name === "memory_sessions");
  assert.ok(searchTool);
  assert.ok(sessionsTool);

  const searchSourceDesc = searchTool.inputSchema.properties.source.description;
  const sessionsSourceDesc = sessionsTool.inputSchema.properties.source.description;
  assert.ok(!searchSourceDesc.includes("obelisk:pi"), `memory_search source should not leak obelisk:pi: ${searchSourceDesc}`);
  assert.ok(!sessionsSourceDesc.includes("obelisk:pi"), `memory_sessions source should not leak obelisk:pi: ${sessionsSourceDesc}`);
  for (const agent of ["alma", "pi", "claude", "codex", "antigravity"]) {
    assert.ok(searchSourceDesc.includes(agent), `memory_search source should mention ${agent}`);
    assert.ok(sessionsSourceDesc.includes(agent), `memory_sessions source should mention ${agent}`);
  }

  const cliSearchSourceDesc = COMMAND_REGISTRY.search.flags.source.description;
  const cliSessionsSourceDesc = COMMAND_REGISTRY.sessions.flags.source.description;
  assert.ok(!cliSearchSourceDesc.includes("obelisk:pi"));
  assert.ok(!cliSessionsSourceDesc.includes("obelisk:pi"));
  for (const agent of ["alma", "pi", "claude", "codex", "antigravity"]) {
    assert.ok(cliSearchSourceDesc.includes(agent), `CLI search --source should mention ${agent}`);
    assert.ok(cliSessionsSourceDesc.includes(agent), `CLI sessions --source should mention ${agent}`);
  }

  assert.ok(!formatCommandHelp("search").includes("obelisk:pi"));
  assert.ok(!formatCommandHelp("sessions").includes("obelisk:pi"));
});

test("MCP memory_save, memory_list, and memory_search enforce excludedProjects for dot-segment paths", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-dot-segments-"));
  const cfgPath = path.join(root, "config.json");
  const dataDir = path.join(root, "state");
  const mcpBinPath = path.resolve("bin/agent-memory-mcp.mjs");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          dataDir,
          privacy: {
            excludedProjects: ["/tmp/secret-project"],
          },
          sources: {
            alma: { enable: false },
            obelisk: { enable: false },
            antigravity: { enable: false },
            claude: { enable: false },
            codex: { enable: false },
            cursor: { enable: false },
          },
          targets: {
            alma: { enable: false },
            pi: { enable: false },
            antigravity: { enable: false },
            claude: { enable: false },
            codex: { enable: false },
            cursor: { enable: false },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_save",
          arguments: { content: "canary-dotdot-bypass", project: "/tmp/public/../secret-project" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_save",
          arguments: { content: "canary-dot-bypass", project: "/tmp/./secret-project" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_save",
          arguments: { content: "canary-allowed-visible", project: "/tmp/public/./allowed-project" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "memory_list",
          arguments: { status: "active", limit: 50 },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "canary", cwd: "/tmp/public/../secret-project", mode: "heuristic" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "canary", cwd: "/tmp/./secret-project", mode: "heuristic" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "canary", project: "/tmp/secret-project/.", mode: "heuristic" },
        },
      },
    ];

    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", mcpBinPath],
      {
        env: {
          ...process.env,
          AGENT_MEMORY_CONFIG: cfgPath,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "xdg-config"),
          XDG_STATE_HOME: path.join(root, "xdg-state"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const pending = new Map();
    const stderrChunks = [];
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    });

    const rpc = (req) =>
      new Promise((resolve, reject) => {
        pending.set(req.id, { resolve, reject });
        child.stdin.write(`${JSON.stringify(req)}\n`);
      });

    const responses = new Map();
    try {
      for (const req of requests) {
        const resp = await rpc(req);
        responses.set(req.id, resp);
      }
    } finally {
      child.stdin.end();
      rl.close();
      await new Promise((resolve) => child.once("close", resolve));
    }

    assert.equal(child.exitCode, 0, `MCP server exited with ${child.exitCode}: ${stderrChunks.join("")}`);

    const saveDotDot = responses.get(2).result.structuredContent;
    const saveDot = responses.get(3).result.structuredContent;
    const saveAllowed = responses.get(4).result.structuredContent;
    assert.equal(saveDotDot.memory.project, "/tmp/secret-project");
    assert.equal(saveDot.memory.project, "/tmp/secret-project");
    assert.equal(saveAllowed.memory.project, "/tmp/public/allowed-project");

    const listData = responses.get(5).result.structuredContent;
    const listedContents = listData.memories.map((m) => m.content);
    assert.ok(!listedContents.includes("canary-dotdot-bypass"), "memory_list must exclude '..' bypass canary");
    assert.ok(!listedContents.includes("canary-dot-bypass"), "memory_list must exclude '.' bypass canary");
    assert.ok(listedContents.includes("canary-allowed-visible"), "memory_list must retain allowed project memory");

    for (const id of [6, 7, 8]) {
      const searchData = responses.get(id).result.structuredContent;
      assert.equal(searchData.mode, "skipped");
      assert.equal(searchData.skipReason, "excluded_project");
      assert.equal(searchData.memories.length, 0);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_edit, memory_forget, and memory_restore enforce excludedProjects and stripPrivateTags", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-mutation-privacy-"));
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, ".claude");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claudeFile, "# Claude Instructions\n", "utf8");

    const baseTargets = {
      alma: { enable: false },
      pi: { enable: false },
      antigravity: { enable: false },
      claude: { enable: true, dir: claudeDir, claudeFile, mcpConfigPath: path.join(root, ".claude.json") },
      codex: { enable: false },
      cursor: { enable: false },
    };
    const baseSources = {
      alma: { enable: false },
      obelisk: { enable: false },
      antigravity: { enable: false },
    };

    // Seed active + forgotten excluded-project memories and a normal allowed memory before enabling exclusion
    const seedCfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      privacy: { excludedProjects: [], stripPrivateTags: true },
      sources: baseSources,
      targets: baseTargets,
    });
    const seedStore = createStoreApi(seedCfg);
    const activeExcluded = seedStore.saveExplicit({
      content: "CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA",
      category: "ops",
      project: "/tmp/excluded-proj",
    });
    const forgottenExcluded = seedStore.saveExplicit({
      content: "CANARY_EXCLUDED_FORGOTTEN_EXPLICIT_DATA",
      category: "ops",
      project: "/tmp/excluded-proj",
    });
    seedStore.forgetExplicit({ id: forgottenExcluded.id });
    const normal = seedStore.saveExplicit({
      content: "Normal allowed explicit memory",
      category: "general",
      project: "/tmp/allowed-proj",
    });

    // Enable privacy.excludedProjects
    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      privacy: { excludedProjects: ["/tmp/excluded-proj"], stripPrivateTags: true },
      sources: baseSources,
      targets: baseTargets,
    });

    const callTool = async (id, name, args) =>
      await handleMcpMessage(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
        { cfg },
      );

    // 1. memory_forget (dry_run + real, query + id) returns 0 matches for excluded-project rows
    const forgetDry = await callTool(1, "memory_forget", {
      query: "CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA",
      dry_run: true,
    });
    assert.equal(forgetDry.result.isError, undefined);
    assert.equal(forgetDry.result.structuredContent.count, 0);
    assert.deepEqual(forgetDry.result.structuredContent.memories, []);
    assert.ok(!forgetDry.result.content[0].text.includes("CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA"));

    const forgetById = await callTool(2, "memory_forget", { id: activeExcluded.id });
    assert.equal(forgetById.result.isError, undefined);
    assert.equal(forgetById.result.structuredContent.count, 0);
    assert.equal(forgetById.result.structuredContent.forgotten, false);

    // 2. memory_edit rejects un-excluding an excluded-project row without leaking content
    const editExcluded = await callTool(3, "memory_edit", { id: activeExcluded.id, project: null });
    assert.equal(editExcluded.result.isError, true);
    assert.match(editExcluded.result.content[0].text, new RegExp(`Explicit memory not found: ${activeExcluded.id}`));
    assert.ok(!editExcluded.result.content[0].text.includes("CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA"));

    // memory_edit rejects moving an allowed memory into an excluded project
    const editToExcluded = await callTool(4, "memory_edit", {
      id: normal.id,
      project: "/tmp/excluded-proj",
    });
    assert.equal(editToExcluded.result.isError, true);
    assert.match(editToExcluded.result.content[0].text, /Cannot assign explicit memory to an excluded project/);

    // 3. memory_restore (query + id) returns count: 0 and does not restore excluded-project rows
    const restoreQuery = await callTool(5, "memory_restore", {
      query: "CANARY_EXCLUDED_FORGOTTEN_EXPLICIT_DATA",
    });
    assert.equal(restoreQuery.result.isError, undefined);
    assert.equal(restoreQuery.result.structuredContent.count, 0);
    assert.equal(restoreQuery.result.structuredContent.restored, false);

    const restoreById = await callTool(6, "memory_restore", { id: forgottenExcluded.id });
    assert.equal(restoreById.result.isError, undefined);
    assert.equal(restoreById.result.structuredContent.count, 0);
    assert.equal(restoreById.result.structuredContent.restored, false);

    // 4. memory_edit strips <private> blocks from category, project, and content
    const editPrivate = await callTool(7, "memory_edit", {
      id: normal.id,
      content: "Updated <private>PRIVATE_BODY_CANARY</private> allowed memory",
      category: "<private>PRIVATE_CAT_CANARY</private>ops",
      project: "<private>PRIVATE_PROJ_CANARY</private>/tmp/allowed-proj",
    });
    assert.equal(editPrivate.result.isError, undefined);
    assert.equal(editPrivate.result.structuredContent.memory.category, "ops");
    assert.equal(editPrivate.result.structuredContent.memory.project, "/tmp/allowed-proj");
    assert.ok(!editPrivate.result.structuredContent.memory.content.includes("PRIVATE_BODY_CANARY"));
    assert.ok(!editPrivate.result.content[0].text.includes("PRIVATE_CAT_CANARY"));
    assert.ok(!editPrivate.result.content[0].text.includes("PRIVATE_PROJ_CANARY"));

    // Verify memory_list and injected target file contain neither excluded nor private canaries
    const listed = await callTool(8, "memory_list", { status: "all" });
    const listText = listed.result.content[0].text;
    const claudeText = fs.readFileSync(claudeFile, "utf8");
    for (const canary of [
      "CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA",
      "CANARY_EXCLUDED_FORGOTTEN_EXPLICIT_DATA",
      "PRIVATE_BODY_CANARY",
      "PRIVATE_CAT_CANARY",
      "PRIVATE_PROJ_CANARY",
    ]) {
      assert.ok(!listText.includes(canary), `memory_list must not leak ${canary}`);
      assert.ok(!claudeText.includes(canary), `CLAUDE.md must not leak ${canary}`);
    }
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_list, memory_forget, and memory_restore unify project filtering, allow scoped bulk filters, guard IDs, and reject empty filters", async () => {
  const { root, cfg } = makeFixture();
  try {
    const piAgentsPath = cfg.targets.pi.agentsFile;
    fs.mkdirSync(path.dirname(piAgentsPath), { recursive: true });
    fs.writeFileSync(piAgentsPath, "# Pi Agent\n", "utf8");

    const callTool = (id, name, args) =>
      handleMcpMessage(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
        { cfg },
      );

    // 1. Tool schemas document unified project matching and scoped bulk filters
    const forgetTool = MCP_TOOLS.find((t) => t.name === "memory_forget");
    const restoreTool = MCP_TOOLS.find((t) => t.name === "memory_restore");
    const listTool = MCP_TOOLS.find((t) => t.name === "memory_list");
    assert.match(forgetTool.description, /category.*project/i);
    assert.match(forgetTool.description, /dry_run/i);
    assert.match(restoreTool.description, /category.*project/i);
    assert.match(listTool.description, /basenames/i);

    const homeDir = os.homedir();
    const appRoot = path.join(homeDir, "repos", "demo-app");
    const appChild = path.join(homeDir, "repos", "demo-app", "api");
    const otherApp = path.join(homeDir, "repos", "demo-app-other");

    const s1 = await callTool(1, "memory_save", {
      content: "MCP full-path memory for demo-app",
      category: "temp",
      project: appRoot,
    });
    const s2 = await callTool(2, "memory_save", {
      content: "MCP child-path memory for demo-app api",
      category: "convention",
      project: appChild,
    });
    const s3 = await callTool(3, "memory_save", {
      content: "MCP bare-name memory for demo-app",
      category: "temp",
      project: "demo-app",
    });
    const s4 = await callTool(4, "memory_save", {
      content: "MCP sibling memory for demo-app-other",
      category: "convention",
      project: otherApp,
    });
    const id1 = s1.result.structuredContent.id;
    const id2 = s2.result.structuredContent.id;
    const id3 = s3.result.structuredContent.id;
    const id4 = s4.result.structuredContent.id;

    // 2. memory_list matches basename, tilde-prefixed, and trailing-slash project filters
    const listBase = await callTool(5, "memory_list", { project: "demo-app" });
    assert.equal(listBase.result.isError, undefined);
    assert.deepEqual(
      listBase.result.structuredContent.memories.map((m) => m.id).sort(),
      [id1, id3].sort(),
    );

    const listTilde = await callTool(6, "memory_list", { project: "~/repos/demo-app/" });
    assert.equal(listTilde.result.isError, undefined);
    assert.deepEqual(
      listTilde.result.structuredContent.memories.map((m) => m.id).sort(),
      [id1, id2, id3].sort(),
    );

    // 3. Guarded ID lookups: mismatched category or project returns count: 0 and does not mutate target files
    const guardedForgetBadCat = await callTool(7, "memory_forget", { id: id1, category: "convention" });
    assert.equal(guardedForgetBadCat.result.isError, undefined);
    assert.equal(guardedForgetBadCat.result.structuredContent.count, 0);
    assert.equal(guardedForgetBadCat.result.structuredContent.forgotten, false);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /MCP full-path memory/);

    const guardedForgetBadProj = await callTool(8, "memory_forget", { id: id1, project: "demo-app-other" });
    assert.equal(guardedForgetBadProj.result.isError, undefined);
    assert.equal(guardedForgetBadProj.result.structuredContent.count, 0);
    assert.equal(guardedForgetBadProj.result.structuredContent.forgotten, false);

    // 4. Category-only memory_forget (dry_run + real) refreshes targets
    const dryCat = await callTool(9, "memory_forget", { category: "temp", dry_run: true });
    assert.equal(dryCat.result.isError, undefined);
    assert.equal(dryCat.result.structuredContent.dryRun, true);
    assert.deepEqual([...dryCat.result.structuredContent.ids].sort(), [id1, id3].sort());
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /MCP full-path memory/);

    const forgetCat = await callTool(10, "memory_forget", { category: "temp" });
    assert.equal(forgetCat.result.isError, undefined);
    assert.equal(forgetCat.result.structuredContent.forgotten, true);
    assert.deepEqual([...forgetCat.result.structuredContent.ids].sort(), [id1, id3].sort());
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /MCP full-path memory/);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /MCP bare-name memory/);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /MCP child-path memory/);

    // 5. Guarded memory_restore with mismatched filter returns count: 0; project-only restore brings rows back and refreshes targets
    const guardedRestoreBadProj = await callTool(11, "memory_restore", { id: id1, project: "demo-app-other" });
    assert.equal(guardedRestoreBadProj.result.isError, undefined);
    assert.equal(guardedRestoreBadProj.result.structuredContent.count, 0);
    assert.equal(guardedRestoreBadProj.result.structuredContent.restored, false);

    const restoreProj = await callTool(12, "memory_restore", { project: "demo-app" });
    assert.equal(restoreProj.result.isError, undefined);
    assert.equal(restoreProj.result.structuredContent.restored, true);
    assert.deepEqual([...restoreProj.result.structuredContent.ids].sort(), [id1, id3].sort());
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /MCP full-path memory/);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /MCP bare-name memory/);

    // 6. Project-only memory_forget with tilde-prefixed path forgets full, child, and bare entries while keeping sibling active
    const forgetProj = await callTool(13, "memory_forget", { project: "~/repos/demo-app" });
    assert.equal(forgetProj.result.isError, undefined);
    assert.equal(forgetProj.result.structuredContent.forgotten, true);
    assert.deepEqual([...forgetProj.result.structuredContent.ids].sort(), [id1, id2, id3].sort());
    const remaining = await callTool(14, "memory_list", {});
    assert.deepEqual(remaining.result.structuredContent.memories.map((m) => m.id), [id4]);

    // 7. Empty or whitespace-only filters are rejected with error naming all four filters
    for (const toolName of ["memory_forget", "memory_restore"]) {
      for (const badArgs of [{}, { id: "   ", query: "", category: " ", project: "   " }]) {
        const res = await callTool(20, toolName, badArgs);
        assert.equal(res.result.isError, true, `Expected error for ${toolName}(${JSON.stringify(badArgs)})`);
        assert.match(res.result.content[0].text, /'id'.*'query'.*'category'.*'project'/);
      }
    }
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_search (raw and heuristic) and CLI agent-memory search do not leak Obelisk <private> tokens", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-ob-priv-"));
  const cleanEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
  };
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    createObeliskDb(obeliskDbPath, {
      sessions: [
        {
          id: "ob-sess-1",
          source: "pi",
          title: "Obelisk Status",
          project_path: "/repo/app",
          started_at: "2026-12-23T10:00:00.000Z",
          ended_at: "2026-12-23T10:05:00.000Z",
          message_count: 1,
        },
      ],
      messages: [
        {
          uuid: "ob-msg-1",
          session_id: "ob-sess-1",
          role: "user",
          text: "status update <private>canary_secret_token private_second_token</private>",
          timestamp: "2026-12-23T10:01:00.000Z",
        },
      ],
    });

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          dataDir,
          privacy: { stripPrivateTags: true, excludedProjects: [] },
          sources: {
            alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
            obelisk: { enable: true, dbPath: obeliskDbPath },
            antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const cfg = loadConfig({ configPath: cfgPath });

    // 1. MCP memory_search control: public term returns 1 redacted row without private tokens
    const rawControlResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "status", mode: "raw", limit: 10 } },
      },
      { cfg },
    );
    const rawControl = rawControlResp.result.structuredContent;
    assert.equal(rawControl.memories.length, 1);
    assert.equal(rawControl.memories[0].session_id, "ob-sess-1");
    assert.ok(!JSON.stringify(rawControl).includes("canary_secret_token"));
    assert.ok(!JSON.stringify(rawControl).includes("private_second_token"));

    // 2. MCP memory_search private probes in raw and heuristic modes return 0 memories and candidateCount === 0
    for (const [id, query, mode] of [
      [2, "canary_secret_token", "raw"],
      [3, "canary_secret_token private_second_token", "raw"],
      [4, "canary_secret_token", "heuristic"],
      [5, "canary_secret_token private_second_token", "heuristic"],
    ]) {
      const resp = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query, mode, limit: 10 } },
        },
        { cfg },
      );
      const data = resp.result.structuredContent;
      assert.equal(data.memories.length, 0, `memory_search(${mode}, "${query}") must return 0 memories`);
      assert.equal(data.candidateCount, 0, `memory_search(${mode}, "${query}") must report candidateCount === 0`);
    }

    // 3. CLI `agent-memory search` private probes return no matching ob-sess-1 row while public query succeeds
    const cliBin = path.resolve("bin/agent-memory.mjs");
    const cliPrivate = spawnSync(process.execPath, [cliBin, "search", "canary_secret_token", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(cliPrivate.status, 0, `CLI private search failed: ${cliPrivate.stderr}`);
    assert.deepEqual(JSON.parse(cliPrivate.stdout), []);

    const cliPrivateMulti = spawnSync(
      process.execPath,
      [cliBin, "search", "canary_secret_token private_second_token", "--config", cfgPath],
      { encoding: "utf8", env: cleanEnv },
    );
    assert.equal(cliPrivateMulti.status, 0, `CLI multi-term private search failed: ${cliPrivateMulti.stderr}`);
    assert.deepEqual(JSON.parse(cliPrivateMulti.stdout), []);

    const cliPublic = spawnSync(process.execPath, [cliBin, "search", "status", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(cliPublic.status, 0, `CLI public search failed: ${cliPublic.stderr}`);
    const cliPublicRows = JSON.parse(cliPublic.stdout);
    assert.equal(cliPublicRows.length, 1);
    assert.equal(cliPublicRows[0].session_id, "ob-sess-1");
    assert.equal(cliPublicRows[0].content, "status update");
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function validateAgainstJsonSchema(schema, value) {
  const errors = [];
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return ["Expected object"];
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey)) {
          errors.push(`Missing required property '${reqKey}'`);
        }
      }
    }
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) {
          errors.push(`Unexpected property '${key}'`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (!Object.hasOwn(value, key)) continue;
      const v = value[key];
      const allowedTypes = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
      const typeOk = allowedTypes.some((t) => {
        if (t === "string") return typeof v === "string";
        if (t === "integer") return typeof v === "number" && Number.isInteger(v);
        if (t === "number") return typeof v === "number" && Number.isFinite(v);
        if (t === "boolean") return typeof v === "boolean";
        if (t === "null") return v === null;
        if (t === "array") return Array.isArray(v);
        return false;
      });
      if (!typeOk) {
        errors.push(`Property '${key}' has invalid type`);
        continue;
      }
      if (typeof v === "string") {
        if (propSchema.minLength !== undefined && v.length < propSchema.minLength) {
          errors.push(`Property '${key}' shorter than minLength ${propSchema.minLength}`);
        }
        if (propSchema.maxLength !== undefined && v.length > propSchema.maxLength) {
          errors.push(`Property '${key}' longer than maxLength ${propSchema.maxLength}`);
        }
      }
      if (typeof v === "number") {
        if (propSchema.minimum !== undefined && v < propSchema.minimum) {
          errors.push(`Property '${key}' below minimum ${propSchema.minimum}`);
        }
        if (propSchema.maximum !== undefined && v > propSchema.maximum) {
          errors.push(`Property '${key}' above maximum ${propSchema.maximum}`);
        }
      }
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(v)) {
        errors.push(`Property '${key}' value '${v}' not in enum [${propSchema.enum.join(", ")}]`);
      }
    }
  }
  return errors;
}

test("MCP schema and runtime contract parity: filter-only raw search, canonical sources, SQLite tables, and localized resources", async () => {
  const root = makeTempDir("agent-memory-mcp-parity-");
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "data"),
      language: "zh",
      recommender: { enabled: true, mode: "heuristic" },
      recentConversations: { enabled: false },
      explicitMemories: { enabled: false },
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });

    // 1. All 10 MCP tools preserve additionalProperties: false
    assert.equal(MCP_TOOLS.length, 11);
    for (const tool of MCP_TOOLS) {
      assert.equal(
        tool.inputSchema.additionalProperties,
        false,
        `Expected additionalProperties: false on ${tool.name}`,
      );
    }

    // 2. memory_search inputSchema accepts filter-only raw queries under strict JSON Schema validation
    const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
    const sessionsTool = MCP_TOOLS.find((t) => t.name === "memory_sessions");
    assert.ok(searchTool && sessionsTool);
    assert.deepEqual(searchTool.inputSchema.properties.mode.enum, ["auto", "llm", "heuristic", "raw"]);
    assert.equal(searchTool.inputSchema.required, undefined);
    assert.equal(searchTool.inputSchema.properties.query.minLength, undefined);
    assert.match(searchTool.inputSchema.properties.query.description, /raw/i);
    assert.match(searchTool.inputSchema.properties.mode.description, /raw/i);

    assert.deepEqual(
      validateAgainstJsonSchema(searchTool.inputSchema, { mode: "raw", project: "agent-memory" }),
      [],
      "Filter-only raw query with project must pass strict schema validation",
    );
    assert.deepEqual(
      validateAgainstJsonSchema(searchTool.inputSchema, { mode: "raw", since: "2026-01-01" }),
      [],
      "Filter-only raw query with since must pass strict schema validation",
    );
    assert.ok(
      validateAgainstJsonSchema(searchTool.inputSchema, { mode: "off", query: "test" }).length > 0,
      "Schema must reject mode: 'off'",
    );
    assert.ok(
      validateAgainstJsonSchema(searchTool.inputSchema, { mode: "raw", extra: true }).length > 0,
      "Schema must reject unknown properties",
    );

    // 3. Canonical source parity between source-filter.mjs and MCP tool metadata
    for (const { label } of CANONICAL_AGENT_SOURCES) {
      assert.ok(
        searchTool.description.includes(label),
        `Expected memory_search.description to include canonical agent label '${label}'`,
      );
    }
    assert.ok(searchTool.description.includes("Cursor"), "Expected memory_search.description to name Cursor");
    assert.match(
      searchTool.description,
      /explicit pinned memories/i,
      "Expected memory_search.description to name explicit pinned memories",
    );
    for (const src of CANONICAL_SEARCH_SOURCES) {
      assert.ok(
        searchTool.inputSchema.properties.source.description.includes(src),
        `Expected memory_search source filter doc to include '${src}'`,
      );
    }
    for (const src of CANONICAL_SESSION_SOURCES) {
      assert.ok(
        sessionsTool.inputSchema.properties.source.description.includes(src),
        `Expected memory_sessions source filter doc to include '${src}'`,
      );
    }

    // 4. Runtime validation: recommender modes reject omitted/blank query; raw mode allows filter-only and rejects filterless empty
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "s-parity-1",
            source: "cursor",
            title: "Agent memory parity check",
            project: "/repos/agent-memory",
            created_at: "2026-02-15T10:00:00.000Z",
            updated_at: "2026-02-15T10:05:00.000Z",
          },
        ],
        messages: [
          {
            id: "m-parity-1",
            session_id: "s-parity-1",
            source: "cursor",
            role: "user",
            content: "Verify filter-only raw memory_search without query field",
            created_at: "2026-02-15T10:01:00.000Z",
          },
        ],
      });
    });

    for (const mode of ["auto", "llm", "heuristic"]) {
      const omittedRes = await handleMcpMessage(
        { jsonrpc: "2.0", id: `omit-${mode}`, method: "tools/call", params: { name: "memory_search", arguments: { mode } } },
        { cfg },
      );
      assert.equal(omittedRes.result.isError, true, `Expected mode '${mode}' to reject omitted query`);
      assert.match(omittedRes.result.content[0].text, /Missing required parameter 'query'/i);

      const blankRes = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: `blank-${mode}`,
          method: "tools/call",
          params: { name: "memory_search", arguments: { mode, query: "   " } },
        },
        { cfg },
      );
      assert.equal(blankRes.result.isError, true, `Expected mode '${mode}' to reject blank query`);
      assert.match(blankRes.result.content[0].text, /Invalid parameter 'query'.*non-empty string/i);
    }

    for (const badRawArgs of [
      { mode: "raw" },
      { mode: "raw", query: "" },
      { mode: "raw", query: "   " },
      { mode: "raw", query: "", project: "   ", source: "   " },
    ]) {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: "bad-raw", method: "tools/call", params: { name: "memory_search", arguments: badRawArgs } },
        { cfg },
      );
      assert.equal(res.result.isError, true, `Expected filterless raw args ${JSON.stringify(badRawArgs)} to error`);
      assert.match(res.result.content[0].text, /query.*raw.*project.*source.*since.*until/i);
    }

    const rawByProject = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "raw-project",
        method: "tools/call",
        params: { name: "memory_search", arguments: { mode: "raw", project: "agent-memory" } },
      },
      { cfg },
    );
    assert.equal(rawByProject.result.isError, undefined);
    assert.equal(rawByProject.result.structuredContent.mode, "raw");
    assert.deepEqual(
      rawByProject.result.structuredContent.memories.map((m) => m.message_id),
      ["m-parity-1"],
    );

    const rawBySince = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "raw-since",
        method: "tools/call",
        params: { name: "memory_search", arguments: { mode: "raw", since: "2026-01-01" } },
      },
      { cfg },
    );
    assert.equal(rawBySince.result.isError, undefined);
    assert.equal(rawBySince.result.structuredContent.mode, "raw");
    assert.deepEqual(
      rawBySince.result.structuredContent.memories.map((m) => m.message_id),
      ["m-parity-1"],
    );

    // 5. memory_sql.description stays < 1200 chars and covers every local table and column in src/store/sqlite.mjs
    const sqlTool = MCP_TOOLS.find((t) => t.name === "memory_sql");
    assert.ok(sqlTool);
    assert.ok(
      sqlTool.description.length < 1200,
      `Expected memory_sql.description < 1200 chars, got ${sqlTool.description.length}`,
    );
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((r) => r.name)
        .filter((name) => !/_(data|idx|docsize|config|content)$/.test(name));
      assert.ok(tables.includes("explicit_memories_fts"), "Expected explicit_memories_fts in local archive DB");
      for (const table of tables) {
        assert.ok(
          sqlTool.description.includes(`${table}(`),
          `Expected memory_sql.description to document local table '${table}'`,
        );
        const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
        for (const col of cols) {
          assert.ok(
            sqlTool.description.includes(col),
            `Expected memory_sql.description to document column '${table}.${col}'`,
          );
        }
      }
    });

    // 6. MCP_RESOURCES parity and localized disabled resource notices (zh and en)
    for (const resource of MCP_RESOURCES) {
      const readRes = await handleMcpMessage(
        { jsonrpc: "2.0", id: `res-${resource.uri}`, method: "resources/read", params: { uri: resource.uri } },
        { cfg },
      );
      assert.equal(readRes.error, undefined, `Expected reader for ${resource.uri}`);
      assert.equal(readRes.result.contents[0].uri, resource.uri);
      assert.ok(readRes.result.contents[0].text.length > 0);
    }

    for (const [uri, keyName] of [
      ["memory://EXPLICIT.md", "explicitMemories"],
      ["memory://RECENT.md", "recentConversations"],
    ]) {
      const zhRes = await handleMcpMessage(
        { jsonrpc: "2.0", id: `zh-${uri}`, method: "resources/read", params: { uri } },
        { cfg: { ...cfg, language: "zh" } },
      );
      assert.equal(zhRes.result.contents[0].text, getMcpResourceDisabledState(uri, "zh"));
      assert.match(zhRes.result.contents[0].text, /禁用/);
      assert.ok(zhRes.result.contents[0].text.includes(keyName));

      const enRes = await handleMcpMessage(
        { jsonrpc: "2.0", id: `en-${uri}`, method: "resources/read", params: { uri } },
        { cfg: { ...cfg, language: "en" } },
      );
      assert.equal(enRes.result.contents[0].text, getMcpResourceDisabledState(uri, "en"));
      assert.match(enRes.result.contents[0].text, /disabled in config\.json/i);
      assert.ok(enRes.result.contents[0].text.includes(keyName));
    }
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_search automatic parameter honors recommender.enabled: false while preserving explicit search", async () => {
  const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
  assert.ok(searchTool);
  assert.equal(searchTool.inputSchema.properties.automatic?.type, "boolean");

  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    const disabledCfg = {
      ...cfg,
      recommender: { ...cfg.recommender, enabled: false, mode: "heuristic" },
    };

    // 1. automatic: true respects recommender.enabled: false
    const autoDisabled = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "valgrind", automatic: true } },
      },
      { cfg: disabledCfg },
    );
    assert.equal(autoDisabled.result.isError, undefined);
    assert.equal(autoDisabled.result.structuredContent.mode, "skipped");
    assert.equal(autoDisabled.result.structuredContent.skipReason, "disabled");
    assert.deepEqual(autoDisabled.result.structuredContent.memories, []);
    assert.equal(autoDisabled.result.structuredContent.rendered, "");

    // 2. Omitting automatic (and automatic: false) still runs explicit search
    const explicitDefault = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "valgrind" } },
      },
      { cfg: disabledCfg },
    );
    assert.equal(explicitDefault.result.isError, undefined);
    assert.equal(explicitDefault.result.structuredContent.mode, "heuristic");
    assert.ok(explicitDefault.result.structuredContent.memories.length >= 1);

    const explicitFalse = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "valgrind", automatic: false } },
      },
      { cfg: disabledCfg },
    );
    assert.equal(explicitFalse.result.isError, undefined);
    assert.equal(explicitFalse.result.structuredContent.mode, "heuristic");
    assert.ok(explicitFalse.result.structuredContent.memories.length >= 1);

    // 3. automatic: true also honors low-information filtering when enabled
    const enabledCfg = {
      ...cfg,
      recommender: { ...cfg.recommender, enabled: true, mode: "heuristic" },
    };
    const autoLowInfo = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "ok", automatic: true } },
      },
      { cfg: enabledCfg },
    );
    assert.equal(autoLowInfo.result.structuredContent.mode, "skipped");
    assert.equal(autoLowInfo.result.structuredContent.skipReason, "low_information");

    // 4. Non-boolean automatic returns validation error
    const invalidAuto = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "valgrind", automatic: "yes" } },
      },
      { cfg: enabledCfg },
    );
    assert.equal(invalidAuto.result.isError, true);
    assert.match(invalidAuto.result.content[0].text, /Invalid parameter 'automatic': expected boolean/);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
