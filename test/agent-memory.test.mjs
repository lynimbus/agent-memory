import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { collectAll } from "../src/collectors.mjs";
import { loadConfig } from "../src/config.mjs";
import { getHistory, rollbackMemory, runDreaming } from "../src/dreaming.mjs";
import { handleMcpMessage } from "../src/mcp.mjs";
import { buildRecentConversations, refreshRecentConversations } from "../src/recent.mjs";
import { canonicalSessionKey, recommendContext } from "../src/recommender.mjs";
import { createStoreApi, openArchiveDb } from "../src/store.mjs";
import { injectTargets, installTargetIntegrations } from "../src/targets.mjs";
import { stripSystemWrappers, upsertMarkerBlock } from "../src/utils.mjs";

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-test-"));
  const almaDir = path.join(root, "alma");
  const piDir = path.join(root, "pi");
  const agyDir = path.join(root, "agy");
  const brainDir = path.join(agyDir, "brain");
  fs.mkdirSync(almaDir, { recursive: true });
  fs.mkdirSync(piDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, "conv-1", ".system_generated", "logs"), { recursive: true });

  // Seed Alma SQLite DB
  const almaDbPath = path.join(almaDir, "chat_threads.db");
  const almaDb = new DatabaseSync(almaDbPath);
  almaDb.exec(`
    CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
  `);
  const now = new Date().toISOString();
  almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run("t1", "NixOS 内存排查", now, now);
  almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
    "m1",
    "t1",
    JSON.stringify({ role: "user", parts: [{ type: "text", text: "如何用 valgrind 复现 sing-box 内存泄漏？" }] }),
    now,
  );
  almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
    "m2",
    "t1",
    JSON.stringify({ role: "assistant", parts: [{ type: "text", text: "复现命令：valgrind --leak-check=full sing-box run -c test.json" }] }),
    now,
  );
  almaDb.close();

  // Seed Antigravity transcript.jsonl
  fs.writeFileSync(
    path.join(brainDir, "conv-1", ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        content: "<USER_REQUEST>\n帮我把 modules/ai/memory.nix 接入 Magpie\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: now,
        model: "gemini-4-neon",
        content: "已配置 Magpie 端口 127.0.0.1:3425，Dreaming 使用 group/all。",
      }),
    ].join("\n") + "\n",
  );

  // Seed existing Magpie rules in Pi AGENTS.md and Antigravity GEMINI.md
  const magpieRule = "<!-- magpie:begin -->\n- This host runs NixOS.\n<!-- magpie:end -->\n";
  fs.writeFileSync(path.join(piDir, "AGENTS.md"), magpieRule);
  fs.writeFileSync(path.join(agyDir, "GEMINI.md"), magpieRule);

  const cfg = loadConfig({
    dataDir: path.join(root, "state"),
    sources: {
      alma: { enable: true, dbPath: almaDbPath },
      obelisk: { enable: false, dbPath: path.join(root, "missing.sqlite") },
      antigravity: { enable: true, brainDir },
    },
    targets: {
      alma: { enable: true, dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md"), apiUrl: "http://127.0.0.1:1" },
      pi: { enable: true, dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
      antigravity: { enable: true, geminiFile: path.join(agyDir, "GEMINI.md"), mcpConfigPath: path.join(agyDir, "mcp_config.json") },
    },
  });

  return { root, cfg, almaDir, piDir, agyDir };
}

test("L2 collectors ingest Alma + Antigravity and support CJK/EN FTS5 + read-only SQL", () => {
  const { root, cfg } = makeFixture();
  try {
    const res = collectAll(cfg);
    assert.equal(res.alma.messagesInserted, 2);
    assert.equal(res.antigravity.messagesInserted, 2);

    // Idempotent second run
    const res2 = collectAll(cfg);
    assert.equal(res2.alma.messagesInserted, 0);
    assert.equal(res2.antigravity.messagesInserted, 0);

    const store = createStoreApi(cfg);
    const hits = store.search({ query: "valgrind 内存泄漏" });
    assert.ok(hits.length >= 2);
    assert.ok(hits.some((h) => /valgrind --leak-check=full/.test(h.content)));

    const agyHits = store.search({ query: "Magpie 3425" });
    assert.ok(agyHits.length >= 1);

    const rows = store.sql("SELECT COUNT(*) AS c FROM messages");
    assert.equal(Number(rows[0].c), 4);
    assert.throws(() => store.sql("DELETE FROM messages"), /read-only/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Dreaming v3 synthesizes Git-versioned MEMORY.md + INDEX.md, injects safely, and rolls back", async () => {
  const { root, cfg, piDir, agyDir, almaDir } = makeFixture();
  try {
    collectAll(cfg);

    const r1 = await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## 画像与技术栈\n- NixOS 用户，使用 Magpie 与 Pi",
        index_md: "- [2026-12-23 | alma | alma:t1] sing-box 内存泄漏排查命令",
        summary: "initial synthesis",
      }),
    });
    assert.equal(r1.git.committed, true);

    const inj = injectTargets(cfg);
    assert.equal(inj.skipped, false);

    // Verify Magpie section is preserved alongside agent-memory marker block
    const piAgents = fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8");
    assert.match(piAgents, /magpie:begin/);
    assert.match(piAgents, /agent-memory:begin/);
    assert.match(piAgents, /NixOS 用户/);

    const geminiMd = fs.readFileSync(path.join(agyDir, "GEMINI.md"), "utf8");
    assert.match(geminiMd, /magpie:begin/);
    assert.match(geminiMd, /agent-memory:begin/);

    const almaMem = fs.readFileSync(path.join(almaDir, "MEMORY.md"), "utf8");
    assert.match(almaMem, /NixOS 用户/);

    // Second dreaming commit + rollback to first commit
    const r2 = await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## 画像与技术栈\n- 更新后的画像 v2",
        index_md: "- [2026-12-23 | antigravity | agy:conv-1] Magpie 端口 3425",
        summary: "v2 update",
      }),
    });
    assert.equal(r2.git.committed, true);
    const hist = getHistory(cfg.repoDir);
    assert.equal(hist.length, 2);

    rollbackMemory(cfg.repoDir, r1.git.head);
    assert.match(fs.readFileSync(cfg.memoryMdPath, "utf8"), /NixOS 用户/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
      cliCommand: "/nix/store/fake/bin/agent-memory",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });
    assert.equal(installed.almaMcp.changed, true);
    assert.equal(installed.antigravityMcp.changed, true);
    assert.equal(installed.piExtension.changed, true);
    assert.match(
      fs.readFileSync(path.join(piDir, "extensions", "agent-memory.ts"), "utf8"),
      /\/nix\/store\/fake\/bin\/agent-memory/,
    );
    assert.ok(JSON.parse(fs.readFileSync(path.join(agyDir, "mcp_config.json"), "utf8")).mcpServers["agent-memory"]);
    assert.ok(JSON.parse(fs.readFileSync(path.join(almaDir, "mcp.json"), "utf8")).mcpServers["agent-memory"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("upsertMarkerBlock is idempotent", () => {
  const base = "<!-- magpie:begin -->\nhello\n<!-- magpie:end -->\n";
  const once = upsertMarkerBlock(base, "v1");
  const twice = upsertMarkerBlock(once, "v2");
  assert.match(twice, /magpie:begin/);
  assert.match(twice, /v2/);
  assert.doesNotMatch(twice, /v1/);
});

test("canonicalSessionKey deduplicates agy and obelisk antigravity-cli IDs", () => {
  assert.equal(
    canonicalSessionKey("agy:ef0676a9-9dbf-4e96-a367-7992c507f7d3"),
    canonicalSessionKey("antigravity-cli:ef0676a9-9dbf-4e96-a367-7992c507f7d3"),
  );
});

test("recentMessages returns the newest limit messages in ascending chronological order for both archive and obelisk", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-recent-"));
  try {
    const almaDir = path.join(root, "alma");
    fs.mkdirSync(almaDir, { recursive: true });
    const almaDbPath = path.join(almaDir, "chat_threads.db");
    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);

    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    const ts = (hours) => new Date(baseMs + hours * 3_600_000).toISOString();

    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run("t1", "Rolling Window", ts(0), ts(60));
    const insertAlma = almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)");
    for (let i = 1; i <= 6; i += 1) {
      insertAlma.run(
        `a${i}`,
        "t1",
        JSON.stringify({ role: i % 2 === 1 ? "user" : "assistant", parts: [{ type: "text", text: `alma-msg-${i}` }] }),
        ts(i * 10),
      );
    }
    almaDb.close();

    // Seed Obelisk SQLite DB with 6 messages interleaved slightly after Alma messages
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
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
      .run("ob-s1", "pi", "Obelisk Window", "/repo", ts(5), ts(65), 6);
    const insertOb = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)");
    for (let i = 1; i <= 6; i += 1) {
      insertOb.run(`o${i}`, "ob-s1", i % 2 === 1 ? "user" : "assistant", `obelisk-msg-${i}`, ts(i * 10 + 5));
    }
    obDb.close();

    const cfgArchiveOnly = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        obelisk: { enable: false, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });
    collectAll(cfgArchiveOnly);

    const archiveStore = createStoreApi(cfgArchiveOnly);
    const archiveRecent = archiveStore.recentMessages({ sinceIso: ts(0), limit: 3 });
    assert.deepEqual(
      archiveRecent.map((m) => m.content),
      ["alma-msg-4", "alma-msg-5", "alma-msg-6"],
    );
    assert.ok(archiveRecent[0].created_at_ms < archiveRecent[1].created_at_ms);
    assert.ok(archiveRecent[1].created_at_ms < archiveRecent[2].created_at_ms);

    const cfgWithObelisk = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });
    const combinedStore = createStoreApi(cfgWithObelisk);
    const combinedRecent = combinedStore.recentMessages({ sinceIso: ts(0), limit: 4 });
    assert.deepEqual(
      combinedRecent.map((m) => m.content),
      ["alma-msg-5", "obelisk-msg-5", "alma-msg-6", "obelisk-msg-6"],
    );
    for (let i = 1; i < combinedRecent.length; i += 1) {
      assert.ok(combinedRecent[i - 1].created_at_ms < combinedRecent[i].created_at_ms);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Recent Conversations keeps user-only messages in reverse chronological order with |||| delimiter, truncation, deduplication, and noise filtering", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-recent-conv-"));
  try {
    const almaDir = path.join(root, "alma");
    const piDir = path.join(root, "pi");
    const agyDir = path.join(root, "agy");
    const brainDir = path.join(agyDir, "brain");
    fs.mkdirSync(almaDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, "shared-conv", ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brainDir, "noise-title-conv", ".system_generated", "logs"), { recursive: true });

    const almaDbPath = path.join(almaDir, "chat_threads.db");
    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);
    const insertThread = almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)");
    const insertMsg = almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)");

    // Older substantive thread with multiple user turns, low-info turn, assistant reply, and long turn
    insertThread.run("t-car", "Skoda Slavia 保养咨询", "2026-12-20T08:00:00.000Z", "2026-12-20T08:15:00.000Z");
    insertMsg.run(
      "m1",
      "t-car",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "我的车是 Skoda Slavia 1.5 TSI，平时在城市通勤" }] }),
      "2026-12-20T08:00:00.000Z",
    );
    insertMsg.run(
      "m2",
      "t-car",
      JSON.stringify({ role: "assistant", parts: [{ type: "text", text: "SECRET_ASSISTANT_REPLY_SHOULD_NOT_APPEAR" }] }),
      "2026-12-20T08:01:00.000Z",
    );
    insertMsg.run(
      "m3",
      "t-car",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "好的" }] }),
      "2026-12-20T08:02:00.000Z",
    );
    insertMsg.run(
      "m4",
      "t-car",
      JSON.stringify({
        role: "user",
        parts: [{ type: "text", text: `能加 E20 汽油吗？${"很长的追问细节".repeat(40)}` }],
      }),
      "2026-12-20T08:10:00.000Z",
    );

    // Cron noise thread (must be excluded)
    insertThread.run("t-cron", "⏰ Cron: Check in", "2026-12-22T09:00:00.000Z", "2026-12-22T09:01:00.000Z");
    insertMsg.run(
      "m-cron",
      "t-cron",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "Check in on the user the way a close friend" }] }),
      "2026-12-22T09:00:00.000Z",
    );
    almaDb.close();

    // Newer Antigravity conversation (also duplicated in Obelisk)
    fs.writeFileSync(
      path.join(brainDir, "shared-conv", ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-23T05:00:00.000Z",
          content: "<USER_REQUEST>\n帮我查 Udaipur 游船时间表\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-23T05:01:00.000Z",
          content: "ASSISTANT_BOAT_SCHEDULE_IGNORED",
        }),
        JSON.stringify({
          step_index: 2,
          type: "USER_INPUT",
          created_at: "2026-12-23T05:02:00.000Z",
          content: "Agent 1a14e66c-ed36-4b64-a2b3-1243114345db (subtask) finished. Server: srv_123 <agent-response>done</agent-response>",
        }),
        JSON.stringify({
          step_index: 3,
          type: "USER_INPUT",
          created_at: "2026-12-23T05:05:00.000Z",
          content: "City Palace 那个码头排队久吗 <paseo-message kind=\"agent-message\" />",
        }),
      ].join("\n") + "\n",
    );

    // Auto title-generator noise session (must be excluded)
    fs.writeFileSync(
      path.join(brainDir, "noise-title-conv", ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-23T06:00:00.000Z",
        content: "Generate a title and a git branch name for a coding agent from the user prompt",
      }) + "\n",
    );

    // Obelisk DB containing a duplicate of shared-conv plus a distinct Pi session
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER);
    `);
    obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "antigravity-cli:shared-conv",
      "antigravity-cli",
      "Duplicate obelisk copy",
      null,
      "2026-12-23T05:00:00.000Z",
      "2026-12-23T05:05:00.000Z",
      1,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-dup-1",
      "antigravity-cli:shared-conv",
      "user",
      "OBELISK_DUPLICATE_SHOULD_BE_DEDUPED",
      "2026-12-23T05:00:00.000Z",
    );
    obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "pi-session-1",
      "pi",
      "umbriel 圆角 shader",
      "/repo/umbriel",
      "2026-12-21T10:00:00.000Z",
      "2026-12-21T10:10:00.000Z",
      2,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-pi-1",
      "pi-session-1",
      "user",
      "检查 corner_alpha.frag 的 squircle patch 冲突",
      "2026-12-21T10:00:00.000Z",
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-pi-2",
      "pi-session-1",
      "assistant",
      "PI_ASSISTANT_IGNORED",
      "2026-12-21T10:05:00.000Z",
    );
    obDb.close();

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      recentConversations: {
        enabled: true,
        maxSessions: 40,
        maxMsgChars: 80,
        maxMsgsPerSession: 8,
        maxTotalChars: 5000,
        filterNoise: true,
      },
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: true, brainDir },
      },
      targets: {
        alma: { enable: true, dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md"), apiUrl: "http://127.0.0.1:1" },
        pi: { enable: true, dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
        antigravity: { enable: true, geminiFile: path.join(agyDir, "GEMINI.md"), mcpConfigPath: path.join(agyDir, "mcp_config.json") },
      },
    });

    collectAll(cfg);
    const built = buildRecentConversations(cfg);
    assert.equal(built.sessionCount, 3);

    const lines = built.markdown.split("\n");
    assert.equal(lines.length, 3);
    // Reverse chronological order: 2026-12-23 (antigravity) -> 2026-12-21 (obelisk:pi) -> 2026-12-20 (alma)
    assert.match(lines[0], /^-\s+\[2026-12-23 05:05 \| antigravity\]/);
    assert.match(lines[0], /Udaipur 游船时间表 \|\|\|\| City Palace 那个码头排队久吗$/);
    assert.doesNotMatch(lines[0], /paseo-message|finished\. Server:|ASSISTANT_BOAT|OBELISK_DUPLICATE/);

    assert.match(lines[1], /^-\s+\[2026-12-21 10:00 \| obelisk:pi \| umbriel 圆角 shader\]/);
    assert.doesNotMatch(lines[1], /PI_ASSISTANT_IGNORED/);

    assert.match(lines[2], /^-\s+\[2026-12-20 08:10 \| alma \| Skoda Slavia 保养咨询\]/);
    assert.match(lines[2], /Skoda Slavia 1\.5 TSI.* \|\|\|\| 能加 E20 汽油吗？.*…$/);
    assert.doesNotMatch(lines[2], /SECRET_ASSISTANT_REPLY|好的/);
    assert.doesNotMatch(built.markdown, /Check in on the user|Generate a title/);

    // Persist RECENT.md, inject into targets even before first Dreaming, and verify MCP exposure
    const refreshed = refreshRecentConversations(cfg);
    assert.equal(refreshed.changed, true);
    assert.equal(fs.existsSync(cfg.recentMdPath), true);

    const inj = injectTargets(cfg);
    assert.equal(inj.skipped, false);
    const geminiMd = fs.readFileSync(path.join(agyDir, "GEMINI.md"), "utf8");
    assert.match(geminiMd, /Recent Conversations/);
    assert.match(geminiMd, /Skoda Slavia/);

    const mcpRead = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_read", arguments: {} } },
      { cfg },
    );
    assert.match(mcpRead.result.structuredContent.recentMd, /Udaipur/);

    const mcpRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "memory://RECENT.md" } },
      { cfg },
    );
    assert.match(mcpRes.result.contents[0].text, /Skoda Slavia/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stripSystemWrappers cleans paseo-message and system-reminder wrappers", () => {
  assert.equal(stripSystemWrappers("hello <paseo-message kind=\"x\" /> world"), "hello  world");
  assert.equal(stripSystemWrappers("<system-reminder>noise</system-reminder>"), "");
  // Fast path without '<' trims whitespace and preserves text unchanged
  assert.equal(stripSystemWrappers("  plain user prompt without tags  "), "plain user prompt without tags");
  assert.equal(stripSystemWrappers(""), "");
  assert.equal(stripSystemWrappers(null), "");
  // Non-wrapper '<' characters are preserved
  assert.equal(stripSystemWrappers("  if (a < b && c > d) return true;  "), "if (a < b && c > d) return true;");
  // <USER_REQUEST> extraction and agent-memory comment block stripping
  assert.equal(
    stripSystemWrappers("prefix <USER_REQUEST>\n  real prompt\n</USER_REQUEST> suffix"),
    "real prompt",
  );
  assert.equal(
    stripSystemWrappers("keep <!-- agent-memory:begin -->injected<!-- agent-memory:end --> this"),
    "keep  this",
  );
});

test("buildRecentConversations matches full-scan behavior across batching, deduplication, early stop limits, noisy-session fallback, and legacy archive wrappers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-lazy-recent-"));
  try {
    const archiveDbPath = path.join(root, "state", "archive.sqlite");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");

    const db = openArchiveDb(archiveDbPath);
    const insertSession = db.prepare(`
      INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMsg = db.prepare(`
      INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `);

    const baseMs = Date.parse("2026-12-10T00:00:00.000Z");
    const addArchiveSession = (sid, source, title, startMs, userTexts) => {
      const endMs = startMs + userTexts.length * 1000;
      insertSession.run(
        sid,
        source,
        title,
        "/repo/test",
        new Date(startMs).toISOString(),
        startMs,
        new Date(endMs).toISOString(),
        endMs,
        userTexts.length,
      );
      for (let i = 0; i < userTexts.length; i += 1) {
        const ms = startMs + i * 1000;
        insertMsg.run(`${sid}-m${i}`, sid, i, source, "user", userTexts[i], userTexts[i], new Date(ms).toISOString(), ms);
      }
    };

    // 1. Noisy-head truncated session (20 user turns, maxMsgsPerSession=4 -> edgeTurnLimit=8):
    //    First 9 turns are low-info/synthetic so head window has 0 valid turns -> must trigger full-session fallback.
    addArchiveSession("alma:noisy-head", "alma", "Noisy Head Session", baseMs + 30 * 3_600_000, [
      ...Array.from({ length: 8 }, () => "ok"),
      "[background update posted in this thread while idle]",
      "TRUE_HEAD_ANCHOR_IN_MIDDLE",
      "middle valid turn 1",
      "middle valid turn 2",
      ...Array.from({ length: 8 }, (_, i) => `tail valid turn ${i + 1}`),
    ]);

    // 2. Noisy-tail truncated session (20 user turns, maxMsgsPerSession=4 -> edgeTurnLimit=8):
    //    Last 9 turns are low-info/duplicates so tail window has < 4 valid turns -> must trigger full-session fallback.
    addArchiveSession("alma:noisy-tail", "alma", "Noisy Tail Session", baseMs + 29 * 3_600_000, [
      "OPENING_ANCHOR_TURN",
      ...Array.from({ length: 10 }, (_, i) => `valid turn ${i + 1}`),
      ...Array.from({ length: 9 }, () => "好的"),
    ]);

    // 3. All-noise truncated session (20 user turns, all low-info) -> must fall back and be excluded cleanly.
    addArchiveSession(
      "alma:all-noise",
      "alma",
      "All Noise Session",
      baseMs + 28 * 3_600_000,
      Array.from({ length: 20 }, () => "ok"),
    );

    // 4. Legacy archive session with raw '<' wrapper still in DB -> must still be stripped on read.
    addArchiveSession("agy:shared-uuid-1", "antigravity", "Legacy Wrapper Session", baseMs + 27 * 3_600_000, [
      "<USER_REQUEST>\nlegacy archive prompt <paseo-message kind=\"a\" />\n</USER_REQUEST>",
      "<system-reminder>should disappear completely</system-reminder>",
      "follow up with |||| delimiter check",
    ]);

    // 5. Additional 20 archive sessions to span multiple 16-session batches.
    for (let i = 0; i < 20; i += 1) {
      addArchiveSession(
        `alma:batch-${i}`,
        "alma",
        `Batch Session ${i}`,
        baseMs + (20 - i) * 3_600_000,
        [`opening topic for batch ${i}`, `second prompt for batch ${i}`, `third prompt for batch ${i}`],
      );
    }
    db.close();

    // Seed Obelisk DB with a duplicate of agy:shared-uuid-1 and distinct Obelisk sessions
    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER);
    `);
    const insertObSess = obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertObMsg = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)");

    // Duplicate of agy:shared-uuid-1 (must be deduped in favor of archive)
    const dupTs = new Date(baseMs + 27 * 3_600_000 + 5000).toISOString();
    insertObSess.run("antigravity-cli:shared-uuid-1", "antigravity-cli", "Obelisk Dup", null, dupTs, dupTs, 1);
    insertObMsg.run("ob-dup-msg", "antigravity-cli:shared-uuid-1", "user", "OBELISK_SHOULD_NOT_WIN", dupTs);

    // Distinct Obelisk session interleaved between batch sessions
    const obTs1 = new Date(baseMs + 26 * 3_600_000).toISOString();
    insertObSess.run("pi:ob-1", "pi", "Obelisk Pi Session", "/repo/pi", obTs1, obTs1, 1);
    insertObMsg.run("ob-1-m0", "pi:ob-1", "user", "obelisk distinct prompt <paseo-message kind=\"x\" />", obTs1);
    obDb.close();

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    // Verify noisy-head fallback, noisy-tail fallback, all-noise exclusion, legacy wrapper stripping, and deduplication
    const fullBuilt = buildRecentConversations(cfg, {
      maxSessions: 40,
      maxMsgChars: 220,
      maxMsgsPerSession: 4,
      maxTotalChars: 20_000,
      filterNoise: true,
    });
    const lines = fullBuilt.markdown.split("\n");
    assert.equal(fullBuilt.sessionCount, 24); // noisy-head, noisy-tail, shared-uuid-1, ob-1, plus 20 batch sessions (all-noise excluded)

    // Line 0: noisy-head must anchor on TRUE_HEAD_ANCHOR_IN_MIDDLE + last 3 tail turns
    assert.match(lines[0], /Noisy Head Session/);
    assert.match(lines[0], /TRUE_HEAD_ANCHOR_IN_MIDDLE \|\|\|\| tail valid turn 6 \|\|\|\| tail valid turn 7 \|\|\|\| tail valid turn 8$/);

    // Line 1: noisy-tail must anchor on OPENING_ANCHOR_TURN + last 3 valid middle turns
    assert.match(lines[1], /Noisy Tail Session/);
    assert.match(lines[1], /OPENING_ANCHOR_TURN \|\|\|\| valid turn 8 \|\|\|\| valid turn 9 \|\|\|\| valid turn 10$/);

    // Line 2: legacy archive session stripped & archive took precedence over Obelisk duplicate
    assert.match(lines[2], /Legacy Wrapper Session/);
    assert.match(lines[2], /legacy archive prompt \|\|\|\| follow up with \| delimiter check$/);
    assert.doesNotMatch(fullBuilt.markdown, /OBELISK_SHOULD_NOT_WIN|should disappear completely|paseo-message/);

    // Line 3: distinct Obelisk session included in proper chronological order
    assert.match(lines[3], /obelisk:pi \| Obelisk Pi Session\] obelisk distinct prompt$/);

    // Verify early stop on maxSessions (spans >16 sessions when maxSessions=18, stops at 5 when maxSessions=5)
    const limitedSessions = buildRecentConversations(cfg, {
      maxSessions: 5,
      maxMsgChars: 220,
      maxMsgsPerSession: 4,
      maxTotalChars: 20_000,
      filterNoise: true,
    });
    assert.equal(limitedSessions.sessionCount, 5);
    assert.equal(limitedSessions.markdown, lines.slice(0, 5).join("\n"));

    const multiBatch = buildRecentConversations(cfg, {
      maxSessions: 18,
      maxMsgChars: 220,
      maxMsgsPerSession: 4,
      maxTotalChars: 20_000,
      filterNoise: true,
    });
    assert.equal(multiBatch.sessionCount, 18);
    assert.equal(multiBatch.markdown, lines.slice(0, 18).join("\n"));

    // Verify early stop on maxTotalChars
    const charBudget = lines.slice(0, 3).join("\n").length + 5;
    const limitedChars = buildRecentConversations(cfg, {
      maxSessions: 40,
      maxMsgChars: 220,
      maxMsgsPerSession: 4,
      maxTotalChars: charBudget,
      filterNoise: true,
    });
    assert.equal(limitedChars.sessionCount, 3);
    assert.equal(limitedChars.markdown, lines.slice(0, 3).join("\n"));

    // Verify backward compatibility of store.recentUserConversations() shape and ordering
    const store = createStoreApi(cfg);
    const convs = store.recentUserConversations({ limit: 50 });
    assert.equal(convs.length, 25); // includes all-noise since store doesn't filter low-info
    assert.equal(convs[0].session_id, "alma:noisy-head");
    assert.equal("origin" in convs[0], false);
    assert.deepEqual(Object.keys(convs[0]).sort(), [
      "last_user_at",
      "last_user_ms",
      "messages",
      "project",
      "session_id",
      "source",
      "title",
    ]);
    assert.equal(convs[0].messages.length, 20);
    for (let i = 1; i < convs.length; i += 1) {
      assert.ok(convs[i - 1].last_user_ms >= convs[i].last_user_ms);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
