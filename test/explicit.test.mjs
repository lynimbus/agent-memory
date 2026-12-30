import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { mock } from "node:test";
import {
  formatOutput,
  runDreamCommand,
  runForgetCommand,
  runListCommand,
  runRememberCommand,
} from "../bin/agent-memory.mjs";
import { COMMAND_ORDER, formatCommandHelp } from "../src/cli.mjs";
import { collectAll } from "../src/collectors.mjs";
import { loadConfig, matchesProjectFilter } from "../src/config.mjs";
import {
  callDreamingLlm,
  getHeadCommit,
  getHistory,
  prepareDreaming,
  runDreaming,
} from "../src/dreaming.mjs";
import {
  forgetExplicitMemoryAndRefresh,
  formatExplicitMemoriesMarkdown,
  readExplicitMemoriesMarkdown,
  readExplicitMemoriesMarkdownAsync,
  renderExplicitMemoriesMarkdown,
  saveExplicitMemoryAndRefresh,
} from "../src/explicit.mjs";
import {
  getDreamingSystemPrompt,
  getRecommenderSystemPrompt,
  normalizeLanguage,
  resolveLocale,
} from "../src/i18n.mjs";
import {
  createStoreApi,
  ingestBatch,
  listExplicitMemories,
  openArchiveDb,
  withArchiveDb,
} from "../src/store.mjs";
import { getReadWorkerThreadId, shutdownReadWorker } from "../src/store/read-worker.mjs";
import { queryObeliskSessions, searchObeliskDb } from "../src/store/obelisk.mjs";
import {
  queryLocalSessions,
  saveExplicitMemory,
  searchExplicitMemoriesDb,
  searchLocalDb,
} from "../src/store/sqlite.mjs";
import { injectTargets, installTargetIntegrations } from "../src/targets.mjs";
import { makeTempDir, stripPrivateTags, withLock } from "../src/utils.mjs";
import { makeFixture, createObeliskFixtureDb } from "./helpers.mjs";

test("openArchiveDb upgrades legacy archive.sqlite cleanly with explicit_memories and FTS5 without data loss", () => {
  const { root, cfg } = makeFixture();
  try {
    fs.mkdirSync(path.dirname(cfg.archiveDbPath), { recursive: true });
    // Create a legacy DB without explicit_memories or explicit_memories_fts
    const legacy = new DatabaseSync(cfg.archiveDbPath);
    legacy.exec(`
      CREATE TABLE ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', project TEXT,
        created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0, last_user_at_ms INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, source TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL, model TEXT,
        created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        message_id UNINDEXED, session_id UNINDEXED, source UNINDEXED, role UNINDEXED,
        title, content, search_text, tokenize = 'unicode61'
      );
    `);
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    legacy.prepare(
      "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("alma:legacy-1", "alma", "Legacy Session", "proj", nowIso, nowMs, nowIso, nowMs, 1, nowMs);
    legacy.prepare(
      "INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("m-legacy-1", "alma:legacy-1", 0, "alma", "user", "legacy message body", "legacy message body", null, nowIso, nowMs);
    legacy.prepare(
      "INSERT INTO messages_fts VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("m-legacy-1", "alma:legacy-1", "alma", "user", "Legacy Session", "legacy message body", "legacy message body");
    legacy.close();

    // Open via openArchiveDb to trigger migration
    const upgraded = openArchiveDb(cfg.archiveDbPath);
    try {
      const tables = upgraded.prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('explicit_memories', 'explicit_memories_fts') ORDER BY name",
      ).all().map((r) => r.name);
      assert.deepEqual(tables, ["explicit_memories", "explicit_memories_fts"]);

      const msgCount = upgraded.prepare("SELECT COUNT(*) AS c FROM messages").get();
      assert.equal(Number(msgCount.c), 1);
    } finally {
      upgraded.close();
    }

    // Store API works seamlessly on upgraded DB
    const store = createStoreApi(cfg);
    const saved = store.saveExplicit({
      content: "Always use pnpm instead of npm in this monorepo",
      category: "convention",
      project: "agent-memory",
    });
    assert.match(saved.id, /^mem_[0-9a-f]{12}$/);
    assert.equal(saved.status, "active");

    const hits = store.search({ query: "pnpm monorepo" });
    assert.ok(hits.some((h) => h.id === saved.id && h.source === "explicit"));
    const legacyHits = store.search({ query: "legacy message" });
    assert.ok(legacyHits.some((h) => h.id === "m-legacy-1"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI remember, list, search, and forget subcommands support category, project, and --json", () => {
  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );
    const cliPath = path.resolve("bin/agent-memory.mjs");

    // remember with --json before positional arg, plus --category and --project
    const remOut = execFileSync(
      process.execPath,
      [cliPath, "remember", "--json", "Use Nix flakes for reproducible dev shells", "--category", "tooling", "--project", "infra", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const rem = JSON.parse(remOut);
    assert.match(rem.id, /^mem_[0-9a-f]{12}$/);
    assert.equal(rem.memory.category, "tooling");
    assert.equal(rem.memory.project, "infra");
    assert.match(fs.readFileSync(path.join(almaDir, "MEMORY.md"), "utf8"), /Use Nix flakes/);
    assert.match(fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8"), /Use Nix flakes/);
    assert.match(fs.readFileSync(path.join(agyDir, "GEMINI.md"), "utf8"), /Use Nix flakes/);

    // list with category & project filter
    const listOut = execFileSync(
      process.execPath,
      [cliPath, "list", "--category", "tooling", "--project", "infra", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const listed = JSON.parse(listOut);
    assert.equal(listed.count, 1);
    assert.equal(listed.memories[0].id, rem.id);

    // CLI search returns the active explicit memory
    const searchOut = execFileSync(
      process.execPath,
      [cliPath, "search", "reproducible dev shells", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const hits = JSON.parse(searchOut);
    assert.ok(hits.some((h) => h.id === rem.id && h.source === "explicit"));

    // forget by ID
    const forgetOut = execFileSync(
      process.execPath,
      [cliPath, "forget", rem.id, "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const forgotten = JSON.parse(forgetOut);
    assert.equal(forgotten.forgotten, true);
    assert.deepEqual(forgotten.ids, [rem.id]);

    // CLI search no longer returns forgotten memory
    const searchAfterOut = execFileSync(
      process.execPath,
      [cliPath, "search", "reproducible dev shells", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const hitsAfter = JSON.parse(searchAfterOut);
    assert.ok(!hitsAfter.some((h) => h.id === rem.id));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Target injection enforces explicitMemories.maxTotalChars budget cap and neutralizes embedded markers", async () => {
  const { root, cfg, piDir } = makeFixture();
  try {
    const cappedCfg = {
      ...cfg,
      explicitMemories: {
        ...cfg.explicitMemories,
        maxTotalChars: 240,
        maxEntryChars: 120,
      },
    };
    for (let i = 1; i <= 8; i += 1) {
      await runRememberCommand(cappedCfg, {
        content: `Rule #${i}: Keep changes minimal <!-- agent-memory:end --> and test thoroughly (${"x".repeat(40)})`,
        category: "rule",
      });
    }

    const rendered = readExplicitMemoriesMarkdown(cappedCfg);
    assert.ok(rendered.length <= 240, `Expected rendered length <= 240, got ${rendered.length}`);
    assert.match(rendered, /因字符预算限制，另有 \d+ 条置顶记忆未显示/);
    assert.doesNotMatch(rendered, /<!--\s*agent-memory:end\s*-->/i);

    const piAgents = fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8");
    assert.equal((piAgents.match(/<!-- agent-memory:end -->/g) || []).length, 1);
    assert.match(piAgents, /magpie:begin/);

    // Verify renderExplicitMemoriesMarkdown direct cap with small budget
    const direct = renderExplicitMemoriesMarkdown(
      [
        { id: "mem_1", content: "First long entry ".repeat(20) },
        { id: "mem_2", content: "Second long entry ".repeat(20) },
      ],
      { maxTotalChars: 120, maxEntryChars: 80 },
    );
    assert.ok(direct.length <= 120);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Dreaming receives active explicit memories and recent forget tombstones without Git HEAD conflicts on concurrent writes", async () => {
  const { root, cfg, piDir } = makeFixture();
  try {
    collectAll(cfg);

    // Seed an active explicit memory and a forgotten tombstone before Dreaming
    const active = await saveExplicitMemoryAndRefresh(cfg, {
      content: "Never disable strict TypeScript checks in this workspace",
      category: "constraint",
      project: "core",
    });
    const stale = await saveExplicitMemoryAndRefresh(cfg, {
      content: "Use legacy webpack 4 bundler",
      category: "decision",
    });
    await forgetExplicitMemoryAndRefresh(cfg, { id: stale.memory.id });

    // Confirm no git repo / commit was created by explicit writes
    assert.equal(getHeadCommit(cfg.repoDir), null);

    // Verify prepareDreaming + callDreamingLlm include both active and forgotten sections
    const prepared = prepareDreaming(cfg);
    assert.equal(prepared.skipped, false);
    assert.equal(prepared.explicitMemories.length, 1);
    assert.equal(prepared.explicitMemories[0].id, active.memory.id);
    assert.equal(prepared.forgottenMemories.length, 1);
    assert.equal(prepared.forgottenMemories[0].id, stale.memory.id);

    let capturedUserPrompt = "";
    let capturedSystemPrompt = "";
    await callDreamingLlm(
      {
        memoryMd: prepared.memoryMd,
        indexMd: prepared.indexMd,
        explicitMemories: prepared.explicitMemories,
        forgottenMemories: prepared.forgottenMemories,
        transcript: prepared.transcript,
        nowIso: prepared.nowIso,
        maxMemoryChars: cfg.dreaming.maxMemoryChars,
        maxIndexChars: cfg.dreaming.maxIndexChars,
      },
      {
        apiUrl: "http://mock.local/v1/chat/completions",
        apiKey: "test-key",
        model: "gpt-4o-mini",
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          capturedSystemPrompt = body.messages[0].content;
          capturedUserPrompt = body.messages[1].content;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      memory_md: "## 稳定偏好\n- 严格保持 TypeScript strict 检查",
                      index_md: "- [2026-12-23 | alma | alma:t1] valgrind 排查",
                      summary: "respect explicit constraints",
                    }),
                  },
                },
              ],
            }),
          };
        },
      },
    );
    assert.match(capturedSystemPrompt, /置顶显式记忆/);
    assert.match(capturedSystemPrompt, /近期已遗忘条目/);
    assert.match(capturedUserPrompt, /=== 置顶显式记忆（最高优先级约束）===/);
    assert.match(capturedUserPrompt, /Never disable strict TypeScript checks/);
    assert.match(capturedUserPrompt, /=== 近期已遗忘条目（禁止重新引入）===/);
    assert.match(capturedUserPrompt, /Use legacy webpack 4 bundler/);

    // Concurrency test: save explicit memory WHILE a Dreaming LLM call is paused
    let releaseLlm;
    const llmStarted = new Promise((resolve) => {
      releaseLlm = resolve;
    });
    let resolveLlmResult;
    const llmGate = new Promise((resolve) => {
      resolveLlmResult = resolve;
    });

    const dreamPromise = runDreamCommand(cfg, {
      callApi: async () => {
        releaseLlm();
        await llmGate;
        return {
          memory_md: "## 画像与技术栈\n- NixOS 用户，保持 strict TypeScript",
          index_md: "- [2026-12-23 | alma | alma:t1] valgrind",
          summary: "concurrent dreaming synthesis",
        };
      },
    });

    await llmStarted;

    // Perform an explicit save while Dreaming is awaiting LLM
    const concurrentSave = await runRememberCommand(cfg, {
      content: "Concurrent explicit rule saved mid-dream",
      category: "decision",
    });
    assert.match(concurrentSave.id, /^mem_[0-9a-f]{12}$/);
    // Still no Git commit created by explicit write
    assert.equal(getHeadCommit(cfg.repoDir), null);

    // Release Dreaming LLM and verify it commits cleanly without HEAD conflict
    resolveLlmResult();
    const dreamRes = await dreamPromise;
    assert.equal(dreamRes.dreamed.skipped, false);
    assert.equal(dreamRes.dreamed.conflict, undefined);
    assert.equal(dreamRes.dreamed.git.committed, true);

    // Target files contain BOTH the newly synthesized MEMORY.md and the concurrent explicit memory
    const piAgents = fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8");
    assert.match(piAgents, /Concurrent explicit rule saved mid-dream/);
    assert.match(piAgents, /NixOS 用户，保持 strict TypeScript/);
    assert.doesNotMatch(piAgents, /Use legacy webpack 4 bundler/);

    // Lock contention guardrail: explicit write fails fast when cfg.lockPath is held
    await withLock(cfg.lockPath, async () => {
      await assert.rejects(
        () => runRememberCommand(cfg, { content: "should fail while locked" }),
        /agent-memory lock is held/,
      );
      await assert.rejects(
        () => runForgetCommand(cfg, { id: active.memory.id }),
        /agent-memory lock is held/,
      );
    });

    // Listing active explicit memories returns both active entries
    const listed = runListCommand(cfg);
    assert.equal(listed.count, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dreaming rejects empty memory_md or index_md when existing memory is non-empty and skips explicit no-op", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    const initialMemory = "## 画像与技术栈\n- NixOS 用户，主力工具 Pi 与 Alma";
    const initialIndex = "- [2026-12-23 | alma | alma:t1] sing-box 内存泄漏排查命令";
    const r1 = await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: initialMemory,
        index_md: initialIndex,
        summary: "initial baseline",
      }),
    });
    assert.equal(r1.git.committed, true);
    const baselineHead = r1.git.head;

    // 1. Empty memory_md via runDreaming / commitDreaming is rejected without touching files or HEAD
    await assert.rejects(
      () =>
        runDreaming(cfg, {
          callApi: async () => ({
            memory_md: "   \n  ",
            index_md: initialIndex,
            summary: "accidental wipe",
          }),
        }),
      /Refusing to overwrite non-empty MEMORY\.md/i,
    );
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8").trim(), initialMemory);
    assert.equal(fs.readFileSync(cfg.indexMdPath, "utf8").trim(), initialIndex);
    assert.equal(getHistory(cfg.repoDir)[0].hash, baselineHead);

    // 2. Empty index_md via runDreaming / commitDreaming is rejected without touching files or HEAD
    await assert.rejects(
      () =>
        runDreaming(cfg, {
          callApi: async () => ({
            memory_md: initialMemory,
            index_md: "",
            summary: "accidental index wipe",
          }),
        }),
      /Refusing to overwrite non-empty INDEX\.md/i,
    );
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8").trim(), initialMemory);
    assert.equal(fs.readFileSync(cfg.indexMdPath, "utf8").trim(), initialIndex);
    assert.equal(getHistory(cfg.repoDir)[0].hash, baselineHead);

    // 3. Empty memory_md via callDreamingLlm is also rejected directly
    await assert.rejects(
      () =>
        callDreamingLlm(
          {
            memoryMd: initialMemory,
            indexMd: initialIndex,
            transcript: "user: hello",
            nowIso: "2026-12-23T00:00:00.000Z",
            maxMemoryChars: 1000,
            maxIndexChars: 1000,
          },
          {
            apiUrl: "http://127.0.0.1:9999/v1/chat/completions",
            model: "test-model",
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  choices: [{ message: { content: JSON.stringify({ memory_md: "", index_md: initialIndex, summary: "wipe" }) } }],
                }),
            }),
          },
        ),
      /Refusing to overwrite non-empty MEMORY\.md/i,
    );

    // 4. Explicit no-op summary with unchanged content skips cleanly without rewriting files or committing
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    fs.utimesSync(cfg.memoryMdPath, oldTime, oldTime);
    fs.utimesSync(cfg.indexMdPath, oldTime, oldTime);
    const memMtimeBefore = fs.statSync(cfg.memoryMdPath).mtimeMs;
    const idxMtimeBefore = fs.statSync(cfg.indexMdPath).mtimeMs;

    const noOpRes = await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: initialMemory,
        index_md: initialIndex,
        summary: "no-op",
      }),
    });
    assert.equal(noOpRes.skipped, true);
    assert.match(noOpRes.reason, /no-op/i);
    assert.equal(noOpRes.git.committed, false);
    assert.equal(noOpRes.git.head, baselineHead);
    assert.equal(getHistory(cfg.repoDir).length, 1);
    assert.equal(fs.statSync(cfg.memoryMdPath).mtimeMs, memMtimeBefore);
    assert.equal(fs.statSync(cfg.indexMdPath).mtimeMs, idxMtimeBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("searchLocalDb, searchObeliskDb, and searchExplicitMemoriesDb use bounded literal fallback for symbols and return [] for stopwords", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-literal-fallback-"));
  try {
    const archiveDbPath = path.join(root, "archive.sqlite");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");

    withArchiveDb(archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s-c", source: "alma", title: "Plain C notes", created_at: "2026-12-20T00:00:00.000Z" },
          { id: "s-cpp", source: "alma", title: "C++ Build", created_at: "2026-12-20T01:00:00.000Z" },
          { id: "s-cs", source: "alma", title: "Dotnet C# Service", created_at: "2026-12-20T02:00:00.000Z" },
          { id: "s-scope", source: "alma", title: "NPM Registry", created_at: "2026-12-20T03:00:00.000Z" },
          { id: "s-path", source: "alma", title: "Shell Env", created_at: "2026-12-20T04:00:00.000Z" },
        ],
        messages: [
          { id: "m-c", session_id: "s-c", source: "alma", role: "user", content: "Compiling plain C code with gcc -c flag", created_at: "2026-12-20T00:00:01.000Z" },
          { id: "m-cpp", session_id: "s-cpp", source: "alma", role: "user", content: "Fix C++ template linker error in clang", created_at: "2026-12-20T01:00:01.000Z" },
          { id: "m-cs", session_id: "s-cs", source: "alma", role: "user", content: "Migrate C# async handler to .NET 9", created_at: "2026-12-20T02:00:01.000Z" },
          { id: "m-scope", session_id: "s-scope", source: "alma", role: "user", content: "Publish @scope/pkg to internal registry", created_at: "2026-12-20T03:00:01.000Z" },
          { id: "m-path", session_id: "s-path", source: "alma", role: "user", content: "Prepend nix bin directory to $PATH", created_at: "2026-12-20T04:00:01.000Z" },
        ],
      });

      saveExplicitMemory(db, { id: "mem_cpp", content: "Use C++20 for native modules", category: "convention" });
      saveExplicitMemory(db, { id: "mem_plain_c", content: "Legacy C driver stays on C99", category: "convention" });

      // C++ matches ONLY C++ row, not plain C or C#
      assert.deepEqual(searchLocalDb(db, { query: "C++" }).map((r) => r.id), ["m-cpp"]);
      assert.deepEqual(searchLocalDb(db, { query: "c++" }).map((r) => r.id), ["m-cpp"]);
      assert.deepEqual(searchLocalDb(db, { query: "C#" }).map((r) => r.id), ["m-cs"]);
      assert.deepEqual(searchLocalDb(db, { query: "@scope" }).map((r) => r.id), ["m-scope"]);
      assert.deepEqual(searchLocalDb(db, { query: "$PATH" }).map((r) => r.id), ["m-path"]);
      // Absent symbol query returns [] instead of recent messages
      assert.deepEqual(searchLocalDb(db, { query: "F#" }), []);
      // Stopword-only queries return [] instead of recent messages
      assert.deepEqual(searchLocalDb(db, { query: "the and for" }), []);
      assert.deepEqual(searchLocalDb(db, { query: "请问 什么" }), []);
      // Blank query still returns recent messages
      assert.equal(searchLocalDb(db, { query: "", limit: 2 }).length, 2);

      // Explicit memories mirror the same rules
      assert.deepEqual(searchExplicitMemoriesDb(db, { query: "C++" }).map((r) => r.id), ["mem_cpp"]);
      assert.deepEqual(searchExplicitMemoriesDb(db, { query: "F#" }), []);
      assert.deepEqual(searchExplicitMemoriesDb(db, { query: "the and for" }), []);
      assert.equal(searchExplicitMemoriesDb(db, { query: "" }).length, 2);
    });

    // Obelisk DB mirrors the exact same behavior
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    try {
      const t0 = "2026-12-20T00:00:00.000Z";
      obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run("ob-s1", "pi", "Obelisk Languages", "/repo", t0, t0, 4);
      const ins = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insFts = obDb.prepare("INSERT INTO messages_fts(rowid, text) VALUES (?, ?)");
      const add = (uuid, text, ts, visibility = "visible") => {
        const res = ins.run(uuid, "ob-s1", "user", text, ts, visibility, 0);
        insFts.run(res.lastInsertRowid, text);
      };
      add("ob-c", "Plain C header file macro", "2026-12-20T00:00:01.000Z");
      add("ob-cpp", "Investigate C++ move semantics bug", "2026-12-20T00:00:02.000Z");
      add("ob-cpp-hidden", "Hidden C++ internal note", "2026-12-20T00:00:03.000Z", "hidden");
      add("ob-cs", "Debug C# nullable reference warning", "2026-12-20T00:00:04.000Z");
    } finally {
      obDb.close();
    }

    assert.deepEqual(searchObeliskDb(obeliskDbPath, { query: "C++" }).map((r) => r.id), ["ob-cpp"]);
    assert.deepEqual(searchObeliskDb(obeliskDbPath, { query: "C#" }).map((r) => r.id), ["ob-cs"]);
    assert.deepEqual(searchObeliskDb(obeliskDbPath, { query: "F#" }), []);
    assert.deepEqual(searchObeliskDb(obeliskDbPath, { query: "the and for" }), []);
    assert.deepEqual(searchObeliskDb(obeliskDbPath, { query: "请问 什么" }), []);
    assert.equal(searchObeliskDb(obeliskDbPath, { query: "", limit: 2 }).length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Local, Obelisk, explicit, and federated stores filter by exact path, child path, trailing slashes, unambiguous basename, and preserve FTS5 candidate-cap fallback", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-proj-filter-"));
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");

    // Seed Obelisk DB (read-only external DB with trailing slash and multiple projects)
    const ob = new DatabaseSync(obeliskDbPath);
    ob.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT,
        started_at TEXT, ended_at TEXT, message_count INTEGER
      );
      CREATE TABLE messages (
        uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT,
        timestamp TEXT, visibility TEXT, is_meta INTEGER
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
    `);
    const insSess = ob.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insMsg = ob.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)");
    const insFts = ob.prepare("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages WHERE uuid = ?");

    insSess.run("ob-root", "pi", "Alpha Root Obelisk", "/repos/alpha/", "2026-12-23T08:00:00.000Z", "2026-12-23T08:10:00.000Z", 1);
    insMsg.run("ob-m1", "ob-root", "user", "quantum cache invalidation in alpha root", "2026-12-23T08:10:00.000Z");
    insFts.run("ob-m1");

    insSess.run("ob-child", "claude", "Alpha Child Obelisk", "/repos/alpha/packages/api", "2026-12-23T08:15:00.000Z", "2026-12-23T08:20:00.000Z", 1);
    insMsg.run("ob-m2", "ob-child", "user", "quantum cache invalidation in alpha child api", "2026-12-23T08:20:00.000Z");
    insFts.run("ob-m2");

    insSess.run("ob-sibling", "pi", "Alpha V2 Sibling", "/repos/alpha-v2", "2026-12-23T08:25:00.000Z", "2026-12-23T08:30:00.000Z", 1);
    insMsg.run("ob-m3", "ob-sibling", "user", "quantum cache invalidation in alpha-v2 sibling", "2026-12-23T08:30:00.000Z");
    insFts.run("ob-m3");

    insSess.run("ob-spam", "codex", "Other Repo Spam", "/repos/other", "2026-12-23T09:00:00.000Z", "2026-12-23T09:30:00.000Z", 25);
    for (let i = 0; i < 25; i += 1) {
      const id = `ob-spam-${i}`;
      insMsg.run(id, "ob-spam", "user", `quantum quantum quantum quantum spam ${i}`, `2026-12-23T09:${String(i).padStart(2, "0")}:00.000Z`);
      insFts.run(id);
    }
    ob.close();
    const obMtimeBefore = fs.statSync(obeliskDbPath).mtimeMs;

    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      sources: {
        alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
      },
    });

    // Seed local archive with exact, child, sibling, null-project, and candidate-cap spam sessions + explicit memory
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const localSessions = [
        { id: "loc-root", source: "alma", title: "Local Alpha Root", project: "/repos/alpha", created_at: "2026-12-23T07:00:00.000Z", updated_at: "2026-12-23T07:05:00.000Z" },
        { id: "loc-child", source: "antigravity", title: "Local Alpha Child", project: "/repos/alpha/web", created_at: "2026-12-23T07:10:00.000Z", updated_at: "2026-12-23T07:15:00.000Z" },
        { id: "loc-sibling", source: "alma", title: "Local My Alpha", project: "/repos/my-alpha", created_at: "2026-12-23T07:20:00.000Z", updated_at: "2026-12-23T07:25:00.000Z" },
        { id: "loc-null", source: "alma", title: "Local Null Project", project: null, created_at: "2026-12-23T07:30:00.000Z", updated_at: "2026-12-23T07:35:00.000Z" },
        { id: "loc-spam", source: "alma", title: "Local Other Spam", project: "/repos/other", created_at: "2026-12-23T07:40:00.000Z", updated_at: "2026-12-23T07:55:00.000Z" },
      ];
      const localMessages = [
        { id: "loc-m1", session_id: "loc-root", source: "alma", role: "user", content: "quantum cache invalidation in local alpha root", created_at: "2026-12-23T07:05:00.000Z" },
        { id: "loc-m2", session_id: "loc-child", source: "antigravity", role: "user", content: "quantum cache invalidation in local alpha child web", created_at: "2026-12-23T07:15:00.000Z" },
        { id: "loc-m3", session_id: "loc-sibling", source: "alma", role: "user", content: "quantum cache invalidation in local my-alpha", created_at: "2026-12-23T07:25:00.000Z" },
        { id: "loc-m4", session_id: "loc-null", source: "alma", role: "user", content: "quantum cache invalidation in null project", created_at: "2026-12-23T07:35:00.000Z" },
      ];
      for (let i = 0; i < 25; i += 1) {
        localMessages.push({
          id: `loc-spam-${i}`,
          session_id: "loc-spam",
          source: "alma",
          role: "user",
          content: `quantum quantum quantum quantum local spam ${i}`,
          created_at: `2026-12-23T07:40:${String(i).padStart(2, "0")}.000Z`,
        });
      }
      ingestBatch(db, { sessions: localSessions, messages: localMessages });
      saveExplicitMemory(db, { content: "quantum rule for alpha repo", category: "rule", project: "alpha" });
      saveExplicitMemory(db, { content: "quantum rule for other repo", category: "rule", project: "other" });
    });

    const store = createStoreApi(cfg);

    // 1. Exact path with trailing slash matches root + child paths + bare-name explicit memory, excludes siblings & null
    const pathSessions = store.sessions({ project: "/repos/alpha/", limit: 20 });
    assert.deepEqual(
      pathSessions.map((s) => s.id).sort(),
      ["loc-child", "loc-root", "ob-child", "ob-root"],
    );

    const pathHits = store.search({ query: "quantum", project: "/repos/alpha/", limit: 20 });
    assert.deepEqual(
      pathHits.filter((h) => h.source !== "explicit").map((h) => h.session_id).sort(),
      ["loc-child", "loc-root", "ob-child", "ob-root"],
    );
    const explicitHits = pathHits.filter((h) => h.source === "explicit");
    assert.equal(explicitHits.length, 1);
    assert.equal(explicitHits[0].project, "alpha");

    // 2. Unambiguous basename filter: "alpha" matches /repos/alpha and /repos/alpha/ and bare "alpha",
    //    but NOT /repos/my-alpha, /repos/alpha-v2, or /repos/alpha/web
    const baseSessions = store.sessions({ project: "alpha", limit: 20 });
    assert.deepEqual(
      baseSessions.map((s) => s.id).sort(),
      ["loc-root", "ob-root"],
    );

    const baseLocalSessions = queryLocalSessions(cfg.archiveDbPath, { project: "alpha", limit: 10 });
    assert.deepEqual(baseLocalSessions.map((s) => s.id), ["loc-root"]);
    const baseObSessions = queryObeliskSessions(obeliskDbPath, { project: "alpha", limit: 10 });
    assert.deepEqual(baseObSessions.map((s) => s.id), ["ob-root"]);

    // 3. FTS5 candidate-cap fallback: with limit=2 (candidateLimit=20) and 25 higher-BM25 spam rows in /repos/other,
    //    both searchLocalDb and searchObeliskDb must fall back past the cap and return both /repos/alpha rows!
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const localCapped = searchLocalDb(db, { query: "quantum", project: "/repos/alpha", limit: 2 });
      assert.deepEqual(localCapped.map((r) => r.session_id).sort(), ["loc-child", "loc-root"]);
      const expCapped = searchExplicitMemoriesDb(db, { query: "quantum", project: "alpha", limit: 2 });
      assert.equal(expCapped.length, 1);
      assert.equal(expCapped[0].project, "alpha");
    });

    const obCapped = searchObeliskDb(obeliskDbPath, { query: "quantum", project: "/repos/alpha", limit: 2 });
    assert.deepEqual(obCapped.map((r) => r.session_id).sort(), ["ob-child", "ob-root"]);

    // 4. Obelisk DB was never mutated
    assert.equal(fs.statSync(obeliskDbPath).mtimeMs, obMtimeBefore);

    // 5. matchesProjectFilter unit checks (exact, child, ancestor guard against / and $HOME, basename)
    assert.equal(matchesProjectFilter("/repos/alpha/", "/repos/alpha"), true);
    assert.equal(matchesProjectFilter("/repos/alpha/sub", "/repos/alpha"), true);
    assert.equal(matchesProjectFilter("/repos/alpha-v2", "/repos/alpha"), false);
    assert.equal(matchesProjectFilter("/repos/alpha", "/repos/alpha/sub", { allowAncestor: true }), true);
    assert.equal(matchesProjectFilter("/repos/alpha", "/repos/alpha/sub", { allowAncestor: false }), false);
    assert.equal(matchesProjectFilter(os.homedir(), path.join(os.homedir(), "repos", "alpha"), { allowAncestor: true }), false);
    assert.equal(matchesProjectFilter("/", "/repos/alpha", { allowAncestor: true }), false);
    assert.equal(matchesProjectFilter(null, "alpha"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("explicit missing --config, AGENT_MEMORY_CONFIG, and malformed config.json fail with file path while programmatic loadConfig stays isolated", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-strict-cfg-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const missingFlagPath = path.join(root, "missing-flag.json");
  const missingEnvPath = path.join(root, "missing-env.json");
  const malformedPath = path.join(root, "malformed.json");
  const arrayJsonPath = path.join(root, "array.json");

  try {
    // 1. Direct programmatic loadConfig({ configPath }) stays non-throwing for test isolation
    const isolated = loadConfig({ configPath: missingFlagPath });
    assert.equal(isolated.configPath, missingFlagPath);
    assert.equal(isolated.configLoaded, false);

    // 2. Opt-in strictConfig throws with file path
    assert.throws(
      () => loadConfig({ configPath: missingFlagPath, strictConfig: true }),
      (err) => err instanceof Error && err.message.includes(missingFlagPath),
    );

    // 3. CLI --config pointing to missing file exits 1 and prints missing path to stderr
    const flagRes = spawnSync(process.execPath, [cliPath, "status", "--config", missingFlagPath], {
      encoding: "utf8",
    });
    assert.equal(flagRes.status, 1);
    assert.equal(flagRes.stdout, "");
    assert.ok(flagRes.stderr.includes(missingFlagPath), `expected stderr to include path, got: ${flagRes.stderr}`);

    // 4. AGENT_MEMORY_CONFIG pointing to missing file exits 1 and prints missing path to stderr
    const envRes = spawnSync(process.execPath, [cliPath, "status"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_MEMORY_CONFIG: missingEnvPath },
    });
    assert.equal(envRes.status, 1);
    assert.equal(envRes.stdout, "");
    assert.ok(envRes.stderr.includes(missingEnvPath), `expected stderr to include path, got: ${envRes.stderr}`);

    // 5. Malformed JSON exits 1 and prints both file path and JSON parse error to stderr
    fs.writeFileSync(malformedPath, "{ invalid json");
    const badJsonRes = spawnSync(process.execPath, [cliPath, "status", "--config", malformedPath], {
      encoding: "utf8",
    });
    assert.equal(badJsonRes.status, 1);
    assert.equal(badJsonRes.stdout, "");
    assert.ok(badJsonRes.stderr.includes(malformedPath), `expected stderr to include path, got: ${badJsonRes.stderr}`);
    assert.match(badJsonRes.stderr, /Invalid JSON/i);

    // 6. Non-object JSON fails with file path
    fs.writeFileSync(arrayJsonPath, '["not", "an", "object"]');
    assert.throws(
      () => loadConfig({ configPath: arrayJsonPath }),
      (err) => err instanceof Error && err.message.includes(arrayJsonPath) && /expected a JSON object/i.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("i18n normalizes locale tags and adds explicit output-language directive for custom languages", () => {
  // zh and en variants (case-insensitive, hyphen or underscore)
  for (const tag of ["zh", "ZH", "zh-CN", "zh_TW", "Zh-Hans"]) {
    assert.equal(normalizeLanguage(tag), "zh");
    const loc = resolveLocale(tag);
    assert.equal(loc.templateKey, "zh");
    assert.equal(loc.outputLanguageDirective, null);
  }
  for (const tag of ["en", "EN", "en-US", "en_GB", "En-Au"]) {
    assert.equal(normalizeLanguage(tag), "en");
    const loc = resolveLocale(tag);
    assert.equal(loc.templateKey, "en");
    assert.equal(loc.outputLanguageDirective, null);
  }

  // Empty / whitespace / non-string fall back to "zh"
  for (const invalid of [undefined, null, "", "   ", 42, []]) {
    assert.equal(normalizeLanguage(invalid), "zh");
    assert.equal(resolveLocale(invalid).templateKey, "zh");
  }

  // Custom languages map to English template with explicit output-language directive
  for (const [raw, expected] of [
    ["ja", "ja"],
    ["FR", "fr"],
    ["de", "de"],
    ["es", "es"],
    ["pt_BR", "pt-BR"],
  ]) {
    const loc = resolveLocale(raw);
    assert.equal(loc.language, expected);
    assert.equal(loc.templateKey, "en");
    assert.ok(loc.outputLanguageDirective);
    assert.ok(loc.outputLanguageDirective.includes(expected));
  }

  // Prompt builders include directive for custom languages
  const jaDreamSys = getDreamingSystemPrompt("ja");
  assert.match(jaDreamSys, /offline "Dreaming" synthesizer/i);
  assert.match(jaDreamSys, /\bja\b/);

  const frRecSys = getRecommenderSystemPrompt(3, "fr");
  assert.match(frRecSys, /real-time memory recommender/i);
  assert.match(frRecSys, /\bfr\b/);
});

test("claude, codex, and cursor targets support auto presence-gating, force override, and explicit --target selection", async () => {
  const root = makeTempDir("agent-memory-auto-new-targets-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, ".claude");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const claudeMcp = path.join(root, ".claude.json");
    const codexDir = path.join(root, ".codex");
    const codexFile = path.join(codexDir, "AGENTS.md");
    const codexToml = path.join(codexDir, "config.toml");
    const cursorDir = path.join(root, ".cursor");
    const cursorMcp = path.join(cursorDir, "mcp.json");

    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: "auto", dir: claudeDir, claudeFile, mcpConfigPath: claudeMcp },
        codex: { enable: "auto", dir: codexDir, agentsFile: codexFile, configPath: codexToml },
        cursor: { enable: "auto", dir: cursorDir, mcpConfigPath: cursorMcp },
      },
    });
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Uses auto mode\n");

    // 1. With dirs absent in auto mode: installTargetIntegrations and injectTargets skip cleanly
    const autoMissing = await installTargetIntegrations(cfg, { mcpCommand: "/bin/mock-mcp" });
    assert.equal(autoMissing.claudeMcp.skipped, true);
    assert.equal(autoMissing.codexMcp.skipped, true);
    assert.equal(autoMissing.cursorMcp.skipped, true);
    assert.equal(fs.existsSync(claudeMcp), false);
    assert.equal(fs.existsSync(codexToml), false);
    assert.equal(fs.existsSync(cursorMcp), false);

    const injMissing = injectTargets(cfg);
    assert.equal(injMissing.results.claude.skipped, true);
    assert.equal(injMissing.results.codex.skipped, true);
    assert.equal(fs.existsSync(claudeFile), false);
    assert.equal(fs.existsSync(codexFile), false);

    // 2. Explicit targets selection installs even when base dir is absent
    const explicit = await installTargetIntegrations(cfg, {
      mcpCommand: "/bin/mock-mcp",
      targets: ["cursor"],
    });
    assert.equal(explicit.cursorMcp.changed, true);
    assert.equal(fs.existsSync(cursorMcp), true);
    assert.equal(explicit.claudeMcp, undefined);

    // 3. force: true installs and injects auto-mode claude and codex even when dirs are absent
    const forced = await installTargetIntegrations(cfg, { mcpCommand: "/bin/mock-mcp", force: true });
    assert.equal(forced.claudeMcp.changed, true);
    assert.equal(forced.codexMcp.changed, true);
    assert.equal(fs.existsSync(claudeMcp), true);
    assert.equal(fs.existsSync(codexToml), true);

    const injForced = injectTargets(cfg, { force: true });
    assert.equal(injForced.results.claude.changed, true);
    assert.equal(injForced.results.codex.changed, true);
    assert.equal(fs.existsSync(claudeFile), true);
    assert.equal(fs.existsSync(codexFile), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Explicit memory pagination applies excludedProjects before offset/limit and strips <private> tags in category, project, and content", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-explicit-page-strip-"));
  try {
    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir: path.join(root, "state"),
      privacy: {
        excludedProjects: ["/tmp/excluded-proj"],
        stripPrivateTags: true,
      },
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
    });
    const store = createStoreApi(cfg);

    // 1. Pre-pagination filtering: excluded rows must not shrink result pages or distort offset
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    store.saveExplicit({ id: "m1", content: "kept-1", project: "/tmp/allowed-a", now: new Date(baseMs + 1_000) });
    store.saveExplicit({ id: "m2", content: "excl-1", project: "/tmp/excluded-proj", now: new Date(baseMs + 2_000) });
    store.saveExplicit({ id: "m3", content: "kept-2", project: null, now: new Date(baseMs + 3_000) });
    store.saveExplicit({ id: "m4", content: "excl-2", project: "/tmp/excluded-proj/sub", now: new Date(baseMs + 4_000) });
    store.saveExplicit({ id: "m5", content: "kept-3", project: "/tmp/allowed-b", now: new Date(baseMs + 5_000) });

    const page0 = store.listExplicit({ limit: 2, offset: 0 });
    assert.deepEqual(
      page0.map((m) => m.id),
      ["m5", "m3"],
      "offset=0 limit=2 must skip excluded rows before pagination and return a full page",
    );

    const page1 = store.listExplicit({ limit: 2, offset: 1 });
    assert.deepEqual(
      page1.map((m) => m.id),
      ["m3", "m1"],
      "offset=1 limit=2 must count only non-excluded rows",
    );

    const page2 = store.listExplicit({ limit: 2, offset: 2 });
    assert.deepEqual(
      page2.map((m) => m.id),
      ["m1"],
    );

    // 2. recentForgotten also skips excluded projects before applying limit
    store.forgetExplicit({ id: "m1", now: new Date(baseMs + 10_000) });
    store.forgetExplicit({ id: "m2", now: new Date(baseMs + 11_000) });
    store.forgetExplicit({ id: "m3", now: new Date(baseMs + 12_000) });
    store.forgetExplicit({ id: "m4", now: new Date(baseMs + 13_000) });
    const recentForgotten = store.recentForgotten({ limit: 2 });
    assert.deepEqual(
      recentForgotten.map((m) => m.id),
      ["m3", "m1"],
    );

    // 3. <private> tag stripping in category, project, and content (including empty-after-strip -> null)
    const partial = store.saveExplicit({
      id: "strip-partial",
      content: "keep <private>SECRET_CONTENT_TOKEN</private> visible",
      category: "ops<private>SECRET_CAT_TOKEN</private>",
      project: "/tmp/proj<private>SECRET_PROJ_TOKEN</private>",
      now: new Date(baseMs + 20_000),
    });
    assert.equal(partial.category, "ops");
    assert.equal(partial.project, "/tmp/proj");
    assert.ok(!partial.content.includes("SECRET_CONTENT_TOKEN"));
    assert.ok(partial.content.includes("keep"));
    assert.ok(partial.content.includes("visible"));

    const emptyAfterStrip = store.saveExplicit({
      id: "strip-empty",
      content: "public memory body",
      category: "  <private>ONLY_SECRET_CAT</private>  ",
      project: "<PRIVATE>ONLY_SECRET_PROJ</PRIVATE>",
      now: new Date(baseMs + 21_000),
    });
    assert.equal(emptyAfterStrip.category, null);
    assert.equal(emptyAfterStrip.project, null);

    // Ensure stripped tokens are not searchable via FTS
    assert.equal(store.search({ query: "SECRET_CAT_TOKEN", source: "explicit" }).length, 0);
    assert.equal(store.search({ query: "SECRET_PROJ_TOKEN", source: "explicit" }).length, 0);
    assert.equal(store.search({ query: "SECRET_CONTENT_TOKEN", source: "explicit" }).length, 0);

    // 4. stripPrivateTags: false preserves <private> tags in category, project, and content
    const cfgNoStrip = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir: path.join(root, "state-nostrip"),
      privacy: {
        excludedProjects: [],
        stripPrivateTags: false,
      },
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
    });
    const storeNoStrip = createStoreApi(cfgNoStrip);
    const preserved = storeNoStrip.saveExplicit({
      id: "keep-private",
      content: "body <private>KEEP_CONTENT</private>",
      category: "ops<private>KEEP_CAT</private>",
      project: "/tmp/proj<private>KEEP_PROJ</private>",
    });
    assert.equal(preserved.content, "body <private>KEEP_CONTENT</private>");
    assert.equal(preserved.category, "ops<private>KEEP_CAT</private>");
    assert.equal(preserved.project, "/tmp/proj<private>KEEP_PROJ</private>");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("listExplicitAsync offloads to read worker and handles unmigrated DBs without explicit_memories table", async () => {
  const { root, cfg } = makeFixture();
  try {
    await shutdownReadWorker();

    // 1. Unmigrated archive.sqlite lacking explicit_memories table returns [] on read-only handles
    const legacyDbPath = path.join(root, "legacy-archive.sqlite");
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT);");
    legacyDb.close();

    const roDb = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      assert.deepEqual(listExplicitMemories(roDb), []);
    } finally {
      roDb.close();
    }

    const legacyStore = createStoreApi({ ...cfg, archiveDbPath: legacyDbPath });
    assert.deepEqual(await legacyStore.listExplicitAsync({ status: "active", limit: 50 }), []);
    const tid1 = getReadWorkerThreadId();
    assert.ok(Number.isInteger(tid1) && tid1 > 0, "listExplicitAsync must execute on the read worker thread");

    // 2. Missing archive.sqlite returns [] without creating the DB file
    const missingDbPath = path.join(root, "does-not-exist.sqlite");
    const missingStore = createStoreApi({ ...cfg, archiveDbPath: missingDbPath });
    assert.deepEqual(await missingStore.listExplicitAsync(), []);
    assert.equal(fs.existsSync(missingDbPath), false, "read-only listExplicitAsync must not create missing archive.sqlite");

    // 3. Populated DB matches sync listExplicit across filters, statuses, and pagination
    const store = createStoreApi(cfg);
    const m1 = store.saveExplicit({ content: "Always use Nix flakes", category: "workflow", project: "agent-memory" });
    const m2 = store.saveExplicit({ content: "Prefer concise PR summaries", category: "style", project: "agent-memory" });
    const m3 = store.saveExplicit({ content: "Temporary note to forget", category: "temp", project: "other" });
    store.forgetExplicit({ id: m3.id });

    assert.deepEqual(await store.listExplicitAsync(), store.listExplicit());
    assert.deepEqual(
      await store.listExplicitAsync({ category: "workflow", project: "agent-memory" }),
      store.listExplicit({ category: "workflow", project: "agent-memory" }),
    );
    assert.deepEqual(
      await store.listExplicitAsync({ status: "forgotten" }),
      store.listExplicit({ status: "forgotten" }),
    );
    assert.deepEqual(
      await store.listExplicitAsync({ status: "all", limit: 2, offset: 1 }),
      store.listExplicit({ status: "all", limit: 2, offset: 1 }),
    );
    assert.equal(getReadWorkerThreadId(), tid1, "subsequent listExplicitAsync calls must reuse the read worker");

    // 4. readExplicitMemoriesMarkdownAsync matches sync readExplicitMemoriesMarkdown and formatExplicitMemoriesMarkdown
    const syncMd = readExplicitMemoriesMarkdown(cfg);
    const asyncMd = await readExplicitMemoriesMarkdownAsync(cfg);
    assert.equal(asyncMd, syncMd);
    assert.equal(formatExplicitMemoriesMarkdown(cfg, [m2, m1]), syncMd);
    assert.equal(await readExplicitMemoriesMarkdownAsync({ ...cfg, explicitMemories: { enable: false } }), "");
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Explicit memory store: in-place edit, optimistic concurrency, FTS5 update, forget dryRun, and restore", () => {
  const { root, cfg } = makeFixture();
  try {
    const store = createStoreApi(cfg);

    // Missing DB fast paths
    assert.throws(
      () => store.editExplicit({ id: "mem_missing", content: "updated" }),
      /Explicit memory not found: mem_missing/,
    );
    const missingForgetDry = store.forgetExplicit({ query: "anything", dryRun: true });
    assert.deepEqual(missingForgetDry, { dryRun: true, forgotten: false, count: 0, ids: [], memories: [] });
    const missingRestore = store.restoreExplicit({ query: "anything" });
    assert.deepEqual(missingRestore, { restored: false, count: 0, ids: [], memories: [] });
    assert.equal(fs.existsSync(cfg.archiveDbPath), false, "dryRun/missing paths should not create archive DB");

    // 1. Save two explicit memories with distinct timestamps
    const t0 = new Date("2026-12-20T10:00:00.000Z");
    const t1 = new Date("2026-12-20T10:05:00.000Z");
    const t2 = new Date("2026-12-20T10:10:00.000Z");
    const t3 = new Date("2026-12-20T10:15:00.000Z");
    const t4 = new Date("2026-12-20T10:20:00.000Z");

    const m1 = store.saveExplicit({
      content: "Use legacy-alpha-token for staging deployments",
      category: "convention",
      project: "repo-a",
      source: "cli",
      now: t0,
    });
    const m2 = store.saveExplicit({
      content: "Keep staging deployments fast with caching",
      category: "tooling",
      project: "repo-b",
      source: "mcp",
      now: t0,
    });

    // 2. Edit in place: preserves id, created_at, created_at_ms, source; updates content, updated_at, FTS5
    const edited1 = store.editExplicit({
      id: m1.id,
      content: "Use modern-beta-token for staging deployments",
      expectedUpdatedAt: m1.updated_at,
      now: t1,
    });
    assert.equal(edited1.id, m1.id);
    assert.equal(edited1.created_at, m1.created_at);
    assert.equal(edited1.created_at_ms, m1.created_at_ms);
    assert.equal(edited1.source, "cli");
    assert.equal(edited1.category, "convention");
    assert.equal(edited1.project, "repo-a");
    assert.equal(edited1.content, "Use modern-beta-token for staging deployments");
    assert.equal(edited1.updated_at, t1.toISOString());
    assert.equal(edited1.updated_at_ms, t1.getTime());

    // Old FTS token should no longer match; new FTS token should match
    const oldSearch = store.search({ query: "legacy-alpha-token", source: "explicit" });
    assert.equal(oldSearch.length, 0);
    const newSearch = store.search({ query: "modern-beta-token", source: "explicit" });
    assert.equal(newSearch.length, 1);
    assert.equal(newSearch[0].session_id, `explicit:${m1.id}`);

    // 3. Optimistic concurrency conflict leaves DB untouched
    assert.throws(
      () =>
        store.editExplicit({
          id: m1.id,
          content: "Should not overwrite",
          expectedUpdatedAt: m1.updated_at, // stale timestamp (t0 instead of t1)
          now: t2,
        }),
      /Conflict editing explicit memory/,
    );
    const afterConflict = store.listExplicit({ status: "active" }).find((m) => m.id === m1.id);
    assert.equal(afterConflict.content, "Use modern-beta-token for staging deployments");
    assert.equal(afterConflict.updated_at, t1.toISOString());

    // 4. Clear optional category & project metadata without passing unchanged content
    const clearedCat = store.editExplicit({
      id: m1.id,
      category: "",
      now: t2,
    });
    assert.equal(clearedCat.content, "Use modern-beta-token for staging deployments");
    assert.equal(clearedCat.category, null);
    assert.equal(clearedCat.project, "repo-a");

    const clearedProj = store.editExplicit({
      id: m1.id,
      clearProject: true,
      now: t2,
    });
    assert.equal(clearedProj.category, null);
    assert.equal(clearedProj.project, null);

    // 5. Forget dry-run previews all matching active rows without mutating DB
    const dryRes = store.forgetExplicit({ query: "staging deployments", dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.forgotten, false);
    assert.equal(dryRes.count, 2);
    assert.deepEqual([...dryRes.ids].sort(), [m1.id, m2.id].sort());
    assert.ok(dryRes.memories.every((m) => m.status === "active" && m.forgotten_at === null));
    assert.equal(store.listExplicit({ status: "active" }).length, 2);

    // 6. Real forget soft-deletes both; editing forgotten memory is rejected with clear restore guidance
    const realForget = store.forgetExplicit({ query: "staging deployments", now: t3 });
    assert.equal(realForget.forgotten, true);
    assert.equal(realForget.count, 2);
    assert.equal(store.listExplicit({ status: "active" }).length, 0);
    assert.equal(store.listExplicit({ status: "forgotten" }).length, 2);

    assert.throws(
      () => store.editExplicit({ id: m1.id, content: "Edit while forgotten" }),
      /Cannot edit forgotten explicit memory.*Restore it first/i,
    );

    // 7. Restore by ID reactivates memory, clears forgotten_at, and re-inserts FTS5 row
    const restoredById = store.restoreExplicit({ id: m1.id, now: t4 });
    assert.equal(restoredById.restored, true);
    assert.equal(restoredById.count, 1);
    assert.deepEqual(restoredById.ids, [m1.id]);
    assert.equal(restoredById.memories[0].status, "active");
    assert.equal(restoredById.memories[0].forgotten_at, null);
    assert.equal(restoredById.memories[0].forgotten_at_ms, null);
    assert.equal(store.search({ query: "modern-beta-token", source: "explicit" }).length, 1);

    // 8. Restore by query with category + project filter restores only matching forgotten memory
    const wrongFilterRestore = store.restoreExplicit({
      query: "caching",
      category: "wrong-cat",
      project: "repo-b",
      now: t4,
    });
    assert.equal(wrongFilterRestore.restored, false);
    assert.equal(wrongFilterRestore.count, 0);

    const restoredByQuery = store.restoreExplicit({
      query: "staging caching",
      category: "tooling",
      project: "repo-b",
      now: t4,
    });
    assert.equal(restoredByQuery.restored, true);
    assert.equal(restoredByQuery.count, 1);
    assert.deepEqual(restoredByQuery.ids, [m2.id]);
    assert.equal(store.listExplicit({ status: "active" }).length, 2);
    assert.equal(store.search({ query: "caching", source: "explicit" }).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI edit, forget --dry-run, and restore commands work with --json, flags, help, and target refresh", async () => {
  const { root, cfg } = makeFixture();
  try {
    const cfgPath = path.join(root, "config.json");
    const piAgentsPath = cfg.targets.pi.agentsFile;
    fs.mkdirSync(path.dirname(piAgentsPath), { recursive: true });
    fs.writeFileSync(piAgentsPath, "# Pi Agent\n", "utf8");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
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
          antigravity: { enable: false },
          pi: { enable: true, dir: cfg.targets.pi.dir, agentsFile: piAgentsPath },
        },
      }),
      "utf8",
    );

    const cliPath = path.resolve("bin/agent-memory.mjs");
    const runCli = (args) =>
      spawnSync(process.execPath, [cliPath, "--config", cfgPath, ...args], {
        encoding: "utf8",
      });

    // 1. Registry & help checks
    assert.ok(COMMAND_ORDER.includes("edit"));
    assert.ok(COMMAND_ORDER.includes("unforget"));
    assert.match(formatCommandHelp("edit"), /--expected-updated-at/);
    assert.match(formatCommandHelp("edit"), /--clear-category/);
    assert.match(formatCommandHelp("edit"), /--clear-project/);
    assert.match(formatCommandHelp("forget"), /--dry-run/);
    assert.match(formatCommandHelp("unforget"), /--query/);

    // 2. Remember a memory via CLI
    const remRes = runCli(["remember", "Initial pinned CLI rule", "--category", "ops", "--project", "alpha", "--json"]);
    assert.equal(remRes.status, 0, remRes.stderr);
    const remJson = JSON.parse(remRes.stdout);
    const memId = remJson.id;
    assert.ok(memId.startsWith("mem_"));
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /Initial pinned CLI rule/);

    // 3. Edit via CLI preserving id/created_at, updating content & category, and refreshing targets
    const editRes = runCli([
      "edit",
      memId,
      "--content",
      "Updated pinned CLI rule",
      "--category",
      "security",
      "--expected-updated-at",
      remJson.memory.updated_at,
      "--json",
    ]);
    assert.equal(editRes.status, 0, editRes.stderr);
    const editJson = JSON.parse(editRes.stdout);
    assert.equal(editJson.id, memId);
    assert.equal(editJson.memory.created_at, remJson.memory.created_at);
    assert.equal(editJson.memory.content, "Updated pinned CLI rule");
    assert.equal(editJson.memory.category, "security");
    assert.equal(editJson.memory.project, "alpha");
    const afterEditTarget = fs.readFileSync(piAgentsPath, "utf8");
    assert.match(afterEditTarget, /Updated pinned CLI rule/);
    assert.doesNotMatch(afterEditTarget, /Initial pinned CLI rule/);

    // 4. Stale --expected-updated-at fails with conflict error
    const conflictRes = runCli([
      "edit",
      memId,
      "--content",
      "Conflicting update",
      "--expected-updated-at",
      "2000-01-01T00:00:00.000Z",
      "--json",
    ]);
    assert.notEqual(conflictRes.status, 0);
    assert.match(conflictRes.stderr, /Conflict editing explicit memory/);

    // 5. Clear metadata via empty string and --clear-project
    const clearRes = runCli([
      "edit",
      memId,
      "--category",
      "",
      "--clear-project",
      "--json",
    ]);
    assert.equal(clearRes.status, 0, clearRes.stderr);
    const clearJson = JSON.parse(clearRes.stdout);
    assert.equal(clearJson.memory.category, null);
    assert.equal(clearJson.memory.project, null);
    assert.equal(clearJson.memory.content, "Updated pinned CLI rule");

    // 6. Forget --dry-run returns preview without modifying DB or target file
    const beforeDryTarget = fs.readFileSync(piAgentsPath, "utf8");
    const dryForgetRes = runCli(["forget", "Updated pinned CLI", "--dry-run", "--json"]);
    assert.equal(dryForgetRes.status, 0, dryForgetRes.stderr);
    const dryForgetJson = JSON.parse(dryForgetRes.stdout);
    assert.equal(dryForgetJson.dryRun, true);
    assert.equal(dryForgetJson.forgotten, false);
    assert.equal(dryForgetJson.count, 1);
    assert.deepEqual(dryForgetJson.ids, [memId]);
    assert.equal(dryForgetJson.inject, null);
    assert.equal(fs.readFileSync(piAgentsPath, "utf8"), beforeDryTarget);

    // 7. Real forget removes from targets; restore brings it back to active and re-injects targets
    const forgetRes = runCli(["forget", memId, "--json"]);
    assert.equal(forgetRes.status, 0, forgetRes.stderr);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /Updated pinned CLI rule/);

    // Editing while forgotten fails
    const editForgottenRes = runCli(["edit", memId, "--content", "Nope", "--json"]);
    assert.notEqual(editForgottenRes.status, 0);
    assert.match(editForgottenRes.stderr, /Restore it first/i);

    const restoreRes = runCli(["unforget", memId, "--json"]);
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    const restoreJson = JSON.parse(restoreRes.stdout);
    assert.equal(restoreJson.restored, true);
    assert.equal(restoreJson.count, 1);
    assert.deepEqual(restoreJson.ids, [memId]);
    assert.equal(restoreJson.memories[0].status, "active");
    assert.equal(restoreJson.memories[0].forgotten_at, null);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /Updated pinned CLI rule/);

    // 8. TTY formatting for edit, forget dry-run, forget, and restore
    assert.match(formatOutput("edit", editJson, { isTTY: true }), /Updated explicit memory/);
    assert.match(formatOutput("forget", dryForgetJson, { isTTY: true }), /Dry-run: would forget 1 explicit memory/);
    assert.match(formatOutput("forget", JSON.parse(forgetRes.stdout), { isTTY: true }), /Forgot 1 explicit memory/);
    assert.match(formatOutput("unforget", restoreJson, { isTTY: true }), /Restored 1 explicit memory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Explicit memory mutations enforce excludedProjects and stripPrivateTags consistently", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-explicit-mutation-privacy-"));
  try {
    const dataDir = path.join(root, "state");
    const seedCfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      privacy: { excludedProjects: [], stripPrivateTags: true },
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
    });
    const seedStore = createStoreApi(seedCfg);

    const t0 = new Date("2026-12-20T10:00:00.000Z");
    const t1 = new Date("2026-12-20T10:05:00.000Z");
    const t2 = new Date("2026-12-20T10:10:00.000Z");

    const excludedActive = seedStore.saveExplicit({
      id: "mem_excl_active",
      content: "CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA staging caching",
      category: "ops",
      project: "/tmp/excluded-proj",
      now: t0,
    });
    const excludedForgotten = seedStore.saveExplicit({
      id: "mem_excl_forgotten",
      content: "CANARY_EXCLUDED_FORGOTTEN_EXPLICIT_DATA",
      category: "ops",
      project: "/tmp/excluded-proj/sub",
      now: t0,
    });
    seedStore.forgetExplicit({ id: excludedForgotten.id, now: t1 });

    const allowedActive = seedStore.saveExplicit({
      id: "mem_allowed_active",
      content: "Keep staging deployments fast with caching",
      category: "tooling",
      project: "/tmp/allowed-proj",
      now: t0,
    });

    // Now enable excludedProjects
    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      privacy: { excludedProjects: ["/tmp/excluded-proj"], stripPrivateTags: true },
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
    });
    const store = createStoreApi(cfg);

    // 1. forgetExplicit (dryRun and real, by query and by id) ignores excluded-project rows
    const forgetDryQuery = store.forgetExplicit({ query: "CANARY_EXCLUDED_ACTIVE_EXPLICIT_DATA", dryRun: true });
    assert.deepEqual(forgetDryQuery, { dryRun: true, forgotten: false, count: 0, ids: [], memories: [] });

    const forgetDryId = store.forgetExplicit({ id: excludedActive.id, dryRun: true });
    assert.deepEqual(forgetDryId, { dryRun: true, forgotten: false, count: 0, ids: [], memories: [] });

    const forgetRealId = store.forgetExplicit({ id: excludedActive.id, now: t2 });
    assert.deepEqual(forgetRealId, { forgotten: false, count: 0, ids: [], memories: [] });

    // Excluded LIKE match ("staging caching") must not shadow allowed FTS fallback match
    const fallbackDry = store.forgetExplicit({ query: "staging caching", dryRun: true });
    assert.equal(fallbackDry.count, 1);
    assert.deepEqual(fallbackDry.ids, [allowedActive.id]);

    // 2. editExplicit rejects active and forgotten excluded-project rows with non-leaking not-found error
    for (const targetId of [excludedActive.id, excludedForgotten.id]) {
      assert.throws(
        () =>
          store.editExplicit({
            id: targetId,
            project: null,
            expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
            now: t2,
          }),
        { message: new RegExp(`^Explicit memory not found: ${targetId}$`) },
      );
    }

    // Verify excluded active row remained completely unchanged in SQLite
    const rawExcluded = seedStore.listExplicit({ status: "active" }).find((m) => m.id === excludedActive.id);
    assert.equal(rawExcluded.project, "/tmp/excluded-proj");
    assert.equal(rawExcluded.updated_at, t0.toISOString());

    // 3. editExplicit rejects moving an allowed memory into an excluded project (directly or after <private> strip)
    assert.throws(
      () => store.editExplicit({ id: allowedActive.id, project: "/tmp/excluded-proj/nested", now: t2 }),
      /Cannot assign explicit memory to an excluded project/,
    );
    assert.throws(
      () =>
        store.editExplicit({
          id: allowedActive.id,
          project: "<private>HIDDEN</private>/tmp/excluded-proj",
          now: t2,
        }),
      /Cannot assign explicit memory to an excluded project/,
    );

    // 4. restoreExplicit (by query and by id) ignores forgotten excluded-project rows
    const restoreQuery = store.restoreExplicit({ query: "CANARY_EXCLUDED_FORGOTTEN_EXPLICIT_DATA", now: t2 });
    assert.deepEqual(restoreQuery, { restored: false, count: 0, ids: [], memories: [] });

    const restoreId = store.restoreExplicit({ id: excludedForgotten.id, now: t2 });
    assert.deepEqual(restoreId, { restored: false, count: 0, ids: [], memories: [] });

    const rawForgotten = seedStore.listExplicit({ status: "forgotten" }).find((m) => m.id === excludedForgotten.id);
    assert.equal(rawForgotten.status, "forgotten");

    // 5. editExplicit strips <private> tags from content, category, and project when stripPrivateTags is true
    const editedPrivate = store.editExplicit({
      id: allowedActive.id,
      content: "Keep <private>PRIVATE_BODY_CANARY</private> caching fast",
      category: "<private>PRIVATE_CAT_CANARY</private>ops",
      project: "<private>PRIVATE_PROJ_CANARY</private>/tmp/allowed-proj",
      now: t2,
    });
    assert.equal(editedPrivate.content, "Keep  caching fast");
    assert.equal(editedPrivate.category, "ops");
    assert.equal(editedPrivate.project, "/tmp/allowed-proj");
    assert.equal(store.search({ query: "PRIVATE_BODY_CANARY", source: "explicit" }).length, 0);
    assert.equal(store.search({ query: "PRIVATE_CAT_CANARY", source: "explicit" }).length, 0);
    assert.equal(store.search({ query: "PRIVATE_PROJ_CANARY", source: "explicit" }).length, 0);

    // Empty-after-strip metadata normalizes to null; empty-after-strip content is rejected
    const clearedByStrip = store.editExplicit({
      id: allowedActive.id,
      category: "  <private>ONLY_CAT</private>  ",
      project: "<PRIVATE>ONLY_PROJ</PRIVATE>",
      now: t2,
    });
    assert.equal(clearedByStrip.category, null);
    assert.equal(clearedByStrip.project, null);

    assert.throws(
      () => store.editExplicit({ id: allowedActive.id, content: "<private>ONLY_BODY</private>", now: t2 }),
      /Explicit memory content must be a non-empty string/,
    );

    // 6. stripPrivateTags: false opt-out preserves <private> tags on editExplicit
    const cfgNoStrip = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      privacy: { excludedProjects: ["/tmp/excluded-proj"], stripPrivateTags: false },
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
    });
    const storeNoStrip = createStoreApi(cfgNoStrip);
    const preserved = storeNoStrip.editExplicit({
      id: allowedActive.id,
      content: "body <private>KEEP_EDIT_BODY</private>",
      category: "ops<private>KEEP_EDIT_CAT</private>",
      project: "/tmp/allowed-proj<private>KEEP_EDIT_PROJ</private>",
      now: t2,
    });
    assert.equal(preserved.content, "body <private>KEEP_EDIT_BODY</private>");
    assert.equal(preserved.category, "ops<private>KEEP_EDIT_CAT</private>");
    assert.equal(preserved.project, "/tmp/allowed-proj<private>KEEP_EDIT_PROJ</private>");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Explicit memory list, forget, and restore unify project filtering with search, allow scoped bulk filters, guard IDs, and reject empty filters", async () => {
  const { root, cfg } = makeFixture();
  try {
    const store = createStoreApi(cfg);
    const homeDir = os.homedir();
    const appRoot = path.join(homeDir, "work", "my-app");
    const appChild = path.join(homeDir, "work", "my-app", "packages", "web");
    const siblingApp = path.join(homeDir, "work", "my-app-v2");

    // 1. Missing-archive fast paths: accept category-only / project-only without creating DB, reject empty filters
    assert.deepEqual(store.forgetExplicit({ category: "temp", dryRun: true }), {
      dryRun: true,
      forgotten: false,
      count: 0,
      ids: [],
      memories: [],
    });
    assert.deepEqual(store.forgetExplicit({ project: "my-app" }), {
      forgotten: false,
      count: 0,
      ids: [],
      memories: [],
    });
    assert.deepEqual(store.restoreExplicit({ category: "temp" }), {
      restored: false,
      count: 0,
      ids: [],
      memories: [],
    });
    assert.deepEqual(store.restoreExplicit({ project: "~/work/my-app/" }), {
      restored: false,
      count: 0,
      ids: [],
      memories: [],
    });
    for (const emptyOpts of [{}, { id: "   ", query: "  ", category: "", project: " \t " }]) {
      assert.throws(
        () => store.forgetExplicit(emptyOpts),
        /'id'.*'query'.*'category'.*'project'/,
      );
      assert.throws(
        () => store.restoreExplicit(emptyOpts),
        /'id'.*'query'.*'category'.*'project'/,
      );
    }
    assert.equal(fs.existsSync(cfg.archiveDbPath), false, "missing-archive fast paths must not create archive.sqlite");

    // 2. Seed explicit memories spanning full path, child path, bare basename, sibling path, and null project
    const mFull = store.saveExplicit({
      content: "shared-filter-token full path rule",
      category: "temp",
      project: appRoot,
    });
    const mChild = store.saveExplicit({
      content: "shared-filter-token child package rule",
      category: "convention",
      project: appChild,
    });
    const mBare = store.saveExplicit({
      content: "shared-filter-token bare basename rule",
      category: "temp",
      project: "my-app",
    });
    const mSibling = store.saveExplicit({
      content: "shared-filter-token sibling repo rule",
      category: "convention",
      project: siblingApp,
    });
    const mNull = store.saveExplicit({
      content: "shared-filter-token global rule",
      category: "global",
      project: null,
    });

    // 3. listExplicit and listExplicitAsync match basename, tilde-prefixed, and trailing-slash filters identically to searchExplicitMemoriesDb
    for (const projectFilter of ["my-app", "~/work/my-app", `${appRoot}/`]) {
      const searchIds = withArchiveDb(cfg.archiveDbPath, (db) =>
        searchExplicitMemoriesDb(db, { query: "shared-filter-token", project: projectFilter, limit: 20 })
          .map((r) => r.id)
          .sort(),
      );
      const listIds = store.listExplicit({ project: projectFilter }).map((m) => m.id).sort();
      const asyncListIds = (await store.listExplicitAsync({ project: projectFilter })).map((m) => m.id).sort();
      assert.deepEqual(listIds, searchIds, `listExplicit mismatch for project filter ${projectFilter}`);
      assert.deepEqual(asyncListIds, searchIds, `listExplicitAsync mismatch for project filter ${projectFilter}`);
    }
    assert.deepEqual(
      store.listExplicit({ project: "my-app" }).map((m) => m.id).sort(),
      [mBare.id, mFull.id].sort(),
    );
    assert.deepEqual(
      store.listExplicit({ project: "~/work/my-app/" }).map((m) => m.id).sort(),
      [mBare.id, mChild.id, mFull.id].sort(),
    );

    // excludedProjects remains intact on listExplicit
    const excludedStore = createStoreApi({
      ...cfg,
      privacy: { ...cfg.privacy, excludedProjects: ["my-app-v2"] },
    });
    const nonExcludedIds = excludedStore.listExplicit({ status: "active" }).map((m) => m.id);
    assert.ok(!nonExcludedIds.includes(mSibling.id));
    assert.ok(nonExcludedIds.includes(mFull.id));

    // 4. Guarded ID lookups: mismatched category or project returns count: 0 and leaves row unchanged
    const badCatForget = store.forgetExplicit({ id: mFull.id, category: "wrong" });
    assert.deepEqual(badCatForget, { forgotten: false, count: 0, ids: [], memories: [] });
    const badProjForget = store.forgetExplicit({ id: mFull.id, project: "my-app-v2" });
    assert.deepEqual(badProjForget, { forgotten: false, count: 0, ids: [], memories: [] });
    assert.equal(store.listExplicit({ status: "active" }).length, 5);

    // Matching id + category + basename project succeeds
    const guardedForget = store.forgetExplicit({ id: mFull.id, category: "temp", project: "my-app" });
    assert.equal(guardedForget.forgotten, true);
    assert.deepEqual(guardedForget.ids, [mFull.id]);

    // Guarded restore with mismatched category or project returns count: 0 and leaves row forgotten
    assert.deepEqual(store.restoreExplicit({ id: mFull.id, category: "convention" }), {
      restored: false,
      count: 0,
      ids: [],
      memories: [],
    });
    assert.deepEqual(store.restoreExplicit({ id: mFull.id, project: "other-project" }), {
      restored: false,
      count: 0,
      ids: [],
      memories: [],
    });
    assert.equal(store.listExplicit({ status: "forgotten" }).length, 1);

    // Guarded restore with matching id + category + tilde project succeeds
    const guardedRestore = store.restoreExplicit({ id: mFull.id, category: "temp", project: "~/work/my-app/" });
    assert.equal(guardedRestore.restored, true);
    assert.deepEqual(guardedRestore.ids, [mFull.id]);

    // 5. Scoped bulk forget (dry-run + real) and restore by category-only and project-only
    const dryCat = store.forgetExplicit({ category: "temp", dryRun: true });
    assert.equal(dryCat.dryRun, true);
    assert.equal(dryCat.forgotten, false);
    assert.deepEqual([...dryCat.ids].sort(), [mBare.id, mFull.id].sort());
    assert.equal(store.listExplicit({ status: "active" }).length, 5);

    const bulkCatForget = store.forgetExplicit({ category: "temp" });
    assert.equal(bulkCatForget.forgotten, true);
    assert.deepEqual([...bulkCatForget.ids].sort(), [mBare.id, mFull.id].sort());
    assert.equal(store.listExplicit({ status: "active" }).length, 3);

    const bulkCatRestore = store.restoreExplicit({ category: "temp" });
    assert.equal(bulkCatRestore.restored, true);
    assert.deepEqual([...bulkCatRestore.ids].sort(), [mBare.id, mFull.id].sort());
    assert.equal(store.listExplicit({ status: "active" }).length, 5);

    // Project-only bulk forget with tilde + trailing slash matches full, child, and bare rows
    const bulkProjForget = store.forgetExplicit({ project: "~/work/my-app/" });
    assert.equal(bulkProjForget.forgotten, true);
    assert.deepEqual([...bulkProjForget.ids].sort(), [mBare.id, mChild.id, mFull.id].sort());
    assert.deepEqual(
      store.listExplicit({ status: "active" }).map((m) => m.id).sort(),
      [mNull.id, mSibling.id].sort(),
    );

    // Populated DB also rejects empty/whitespace-only filters
    for (const emptyOpts of [{}, { id: " ", query: "", category: "  ", project: "" }]) {
      assert.throws(() => store.forgetExplicit(emptyOpts), /'id'.*'query'.*'category'.*'project'/);
      assert.throws(() => store.restoreExplicit(emptyOpts), /'id'.*'query'.*'category'.*'project'/);
    }

    // 6. CLI end-to-end verification for basename list, scoped forget/unforget, target refresh, and empty-filter rejection
    const cfgPath = path.join(root, "config.json");
    const piAgentsPath = cfg.targets.pi.agentsFile;
    fs.mkdirSync(path.dirname(piAgentsPath), { recursive: true });
    fs.writeFileSync(piAgentsPath, "# Pi Agent\n", "utf8");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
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
          antigravity: { enable: false },
          pi: { enable: true, dir: cfg.targets.pi.dir, agentsFile: piAgentsPath },
        },
      }),
      "utf8",
    );
    const cliPath = path.resolve("bin/agent-memory.mjs");
    const runCli = (args) =>
      spawnSync(process.execPath, [cliPath, "--config", cfgPath, ...args], {
        encoding: "utf8",
      });

    // CLI unforget --project my-app restores mFull and mBare and refreshes target file
    const cliUnforget = runCli(["unforget", "--project", "my-app", "--json"]);
    assert.equal(cliUnforget.status, 0, cliUnforget.stderr);
    const cliUnforgetJson = JSON.parse(cliUnforget.stdout);
    assert.equal(cliUnforgetJson.restored, true);
    assert.deepEqual([...cliUnforgetJson.ids].sort(), [mBare.id, mFull.id].sort());
    const piAfterUnforget = fs.readFileSync(piAgentsPath, "utf8");
    assert.match(piAfterUnforget, /full path rule/);
    assert.match(piAfterUnforget, /bare basename rule/);

    // CLI list --project my-app returns both restored rows
    const cliList = runCli(["list", "--project", "my-app", "--json"]);
    assert.equal(cliList.status, 0, cliList.stderr);
    assert.deepEqual(
      JSON.parse(cliList.stdout).memories.map((m) => m.id).sort(),
      [mBare.id, mFull.id].sort(),
    );

    // CLI forget --category temp --dry-run previews without mutating targets
    const cliDryForget = runCli(["forget", "--category", "temp", "--dry-run", "--json"]);
    assert.equal(cliDryForget.status, 0, cliDryForget.stderr);
    const cliDryJson = JSON.parse(cliDryForget.stdout);
    assert.equal(cliDryJson.dryRun, true);
    assert.deepEqual([...cliDryJson.ids].sort(), [mBare.id, mFull.id].sort());
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /full path rule/);

    // CLI forget --category temp forgets both and refreshes target file
    const cliForget = runCli(["forget", "--category", "temp", "--json"]);
    assert.equal(cliForget.status, 0, cliForget.stderr);
    assert.equal(JSON.parse(cliForget.stdout).count, 2);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /full path rule/);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /bare basename rule/);

    // CLI forget / unforget with no filters fail with clear error naming all four filters
    const cliEmptyForget = runCli(["forget"]);
    assert.notEqual(cliEmptyForget.status, 0);
    assert.match(cliEmptyForget.stderr, /'id'.*'query'.*'category'.*'project'/);
    const cliEmptyUnforget = runCli(["unforget"]);
    assert.notEqual(cliEmptyUnforget.status, 0);
    assert.match(cliEmptyUnforget.stderr, /'id'.*'query'.*'category'.*'project'/);

    // CLI help documents scoped bulk filters and --dry-run examples
    assert.match(formatCommandHelp("forget"), /--category temp --dry-run/);
    assert.match(formatCommandHelp("forget"), /--project my-app --dry-run/);
    assert.match(formatCommandHelp("unforget"), /category, or project/);
    assert.match(formatCommandHelp("unforget"), /--project my-app/);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("searchExplicitMemoriesDb and store search respect includeGlobalExplicit flag across sync and worker paths", async () => {
  const { root, cfg } = makeFixture();
  try {
    const store = createStoreApi(cfg);
    const activeProject = "/work/alpha-app";
    const otherProject = "/work/beta-app";

    const globalMem = store.saveExplicit({
      content: "Global pinned rule: always run zigbuild with release-safe flags",
      category: "convention",
      project: null,
    });
    const projectMem = store.saveExplicit({
      content: "Alpha pinned rule: zigbuild target is x86_64-linux-musl",
      category: "convention",
      project: activeProject,
    });
    const otherMem = store.saveExplicit({
      content: "Beta pinned rule: zigbuild target is aarch64-macos",
      category: "convention",
      project: otherProject,
    });

    // Also insert a legacy/whitespace project row directly to verify TRIM(e.project) = '' handling
    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.prepare("UPDATE explicit_memories SET project = '   ' WHERE id = ?").run(globalMem.id);
    });
    const blankGlobalMem = store.saveExplicit({
      content: "Null-project global rule: zigbuild cache lives in tmpfs",
      category: "convention",
      project: null,
    });

    withArchiveDb(cfg.archiveDbPath, (db) => {
      // 1. Default (includeGlobalExplicit omitted / false) excludes global rows
      const strictHits = searchExplicitMemoriesDb(db, {
        query: "zigbuild",
        project: activeProject,
      });
      assert.deepEqual(
        strictHits.map((h) => h.id),
        [projectMem.id],
      );

      // 2. includeGlobalExplicit: true returns project-scoped + NULL/blank global rows, omitting unrelated projects
      const inclusiveHits = searchExplicitMemoriesDb(db, {
        query: "zigbuild",
        project: activeProject,
        includeGlobalExplicit: true,
      });
      const inclusiveIds = new Set(inclusiveHits.map((h) => h.id));
      assert.ok(inclusiveIds.has(projectMem.id), "should include active project explicit memory");
      assert.ok(inclusiveIds.has(globalMem.id), "should include whitespace-project global explicit memory");
      assert.ok(inclusiveIds.has(blankGlobalMem.id), "should include NULL-project global explicit memory");
      assert.equal(inclusiveIds.has(otherMem.id), false, "should omit unrelated project explicit memory");

      // 3. Also works on empty-query (recent) path
      const recentInclusive = searchExplicitMemoriesDb(db, {
        query: "",
        project: activeProject,
        includeGlobalExplicit: true,
      });
      const recentIds = new Set(recentInclusive.map((h) => h.id));
      assert.ok(recentIds.has(projectMem.id));
      assert.ok(recentIds.has(globalMem.id));
      assert.ok(recentIds.has(blankGlobalMem.id));
      assert.equal(recentIds.has(otherMem.id), false);
    });

    // 4. store.search and store.searchAsync (read-worker) forward includeGlobalExplicit
    const syncStrict = store.search({ query: "zigbuild", project: activeProject });
    assert.deepEqual(
      syncStrict.filter((h) => h.source === "explicit").map((h) => h.id),
      [projectMem.id],
    );

    const syncInclusive = store.search({
      query: "zigbuild",
      project: activeProject,
      includeGlobalExplicit: true,
    });
    const syncInclusiveIds = new Set(syncInclusive.filter((h) => h.source === "explicit").map((h) => h.id));
    assert.ok(syncInclusiveIds.has(projectMem.id));
    assert.ok(syncInclusiveIds.has(globalMem.id));
    assert.ok(syncInclusiveIds.has(blankGlobalMem.id));
    assert.equal(syncInclusiveIds.has(otherMem.id), false);

    const workerStrict = await store.searchAsync({ query: "zigbuild", project: activeProject });
    assert.deepEqual(
      workerStrict.filter((h) => h.source === "explicit").map((h) => h.id),
      [projectMem.id],
    );

    const workerInclusive = await store.searchAsync({
      query: "zigbuild",
      project: activeProject,
      includeGlobalExplicit: true,
    });
    const workerInclusiveIds = new Set(workerInclusive.filter((h) => h.source === "explicit").map((h) => h.id));
    assert.ok(workerInclusiveIds.has(projectMem.id));
    assert.ok(workerInclusiveIds.has(globalMem.id));
    assert.ok(workerInclusiveIds.has(blankGlobalMem.id));
    assert.equal(workerInclusiveIds.has(otherMem.id), false);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("searchExplicitMemoriesDb uses AND-first FTS and federated fusion prevents single-term OR explicit hits from displacing multi-term archive sessions", () => {
  const { root, cfg } = makeFixture();
  try {
    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    withArchiveDb(cfg.archiveDbPath, (db) => {
      // Weak single-term explicit memories (high frequency of "postgres", missing "deadlock")
      saveExplicitMemory(db, {
        id: "exp-or-1",
        content: "Always run postgres postgres postgres migrations in a transaction",
        category: "database",
        now: new Date(baseMs + 10_000),
      });
      saveExplicitMemory(db, {
        id: "exp-or-2",
        content: "Configure postgres postgres connection pool size per worker",
        category: "database",
        now: new Date(baseMs + 20_000),
      });
      // Multi-term archive sessions matching BOTH "postgres" and "deadlock"
      const sessions = [
        { id: "s-pg-1", source: "alma", title: "Postgres Deadlock Fix 1", project: "/repo/db", created_at_ms: baseMs + 1000, updated_at_ms: baseMs + 1000 },
        { id: "s-pg-2", source: "alma", title: "Postgres Deadlock Fix 2", project: "/repo/db", created_at_ms: baseMs + 2000, updated_at_ms: baseMs + 2000 },
        { id: "s-pg-3", source: "alma", title: "Postgres Deadlock Fix 3", project: "/repo/db", created_at_ms: baseMs + 3000, updated_at_ms: baseMs + 3000 },
      ];
      const messages = [
        { id: "m-pg-1", session_id: "s-pg-1", source: "alma", role: "assistant", content: "Resolved postgres deadlock by ordering row locks consistently", created_at_ms: baseMs + 1000 },
        { id: "m-pg-2", session_id: "s-pg-2", source: "alma", role: "assistant", content: "Debugged postgres deadlock on concurrent upsert", created_at_ms: baseMs + 2000 },
        { id: "m-pg-3", session_id: "s-pg-3", source: "alma", role: "assistant", content: "Logged postgres deadlock graph via log_lock_waits", created_at_ms: baseMs + 3000 },
      ];
      ingestBatch(db, { sessions, messages });

      // 1. Before adding an AND explicit memory: OR-only explicit hits are tagged _ftsFallback
      const orOnlyHits = searchExplicitMemoriesDb(db, { query: "postgres deadlock", limit: 5 });
      assert.equal(orOnlyHits.length, 2);
      assert.ok(orOnlyHits.every((h) => h._ftsFallback === true));
    });

    // 2. Federated fusion: weak single-term OR explicit hits must NOT displace 3 multi-term archive sessions
    const store = createStoreApi(cfg);
    const fusedWithoutAndExplicit = store.search({ query: "postgres deadlock", limit: 3 });
    assert.equal(fusedWithoutAndExplicit.length, 3);
    assert.ok(
      fusedWithoutAndExplicit.every((h) => h.source === "alma"),
      `expected 3 multi-term archive hits ahead of OR-fallback explicit hits, got ${JSON.stringify(fusedWithoutAndExplicit.map((h) => [h.id, h.source]))}`,
    );
    assert.ok(fusedWithoutAndExplicit.every((h) => !("_ftsFallback" in h)));

    // With limit=5, OR-fallback explicit hits still backfill after archive hits, without leaking _ftsFallback
    const fusedBackfilled = store.search({ query: "postgres deadlock", limit: 5 });
    assert.equal(fusedBackfilled.length, 5);
    assert.deepEqual(fusedBackfilled.slice(0, 3).map((h) => h.source), ["alma", "alma", "alma"]);
    assert.deepEqual(fusedBackfilled.slice(3).map((h) => h.source), ["explicit", "explicit"]);
    assert.ok(fusedBackfilled.every((h) => !("_ftsFallback" in h)));

    // 3. Add a multi-term AND explicit memory: it ranks ahead of OR explicit hits AND keeps 1.02 boost in fusion
    withArchiveDb(cfg.archiveDbPath, (db) => {
      saveExplicitMemory(db, {
        id: "exp-and-1",
        content: "Prevent postgres deadlock by acquiring advisory locks in sorted key order",
        category: "database",
        now: new Date(baseMs + 5_000),
      });

      const directHits = searchExplicitMemoriesDb(db, { query: "postgres deadlock", limit: 5 });
      assert.equal(directHits.length, 3);
      assert.equal(directHits[0].id, "exp-and-1");
      assert.equal(directHits[0]._ftsFallback, undefined);
      assert.equal(directHits[1]._ftsFallback, true);
      assert.equal(directHits[2]._ftsFallback, true);

      // When limit=1 is satisfied by AND phase, no OR fallback rows are returned
      const andOnly = searchExplicitMemoriesDb(db, { query: "postgres deadlock", limit: 1 });
      assert.deepEqual(andOnly.map((h) => h.id), ["exp-and-1"]);
    });

    const fusedWithAndExplicit = store.search({ query: "postgres deadlock", limit: 4 });
    assert.equal(fusedWithAndExplicit[0].id, "exp-and-1", "primary AND explicit hit should retain RRF_EXPLICIT_WEIGHT boost");
    assert.deepEqual(fusedWithAndExplicit.slice(1, 4).map((h) => h.source), ["alma", "alma", "alma"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI remember, edit, forget, and unforget persist mutations, surface target errors in TTY/stderr, and exit 1 on unwritable target", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-explicit-target-err-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "config.json");
  const dataDir = path.join(root, "state");
  const almaDir = path.join(root, "alma");
  const almaMemoryPath = path.join(almaDir, "MEMORY.md");
  const piDir = path.join(root, "pi");
  const piAgentsPath = path.join(piDir, "AGENTS.md");

  const runCli = (args) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, ...args, "--config", cfgPath], {
      encoding: "utf8",
    });

  try {
    fs.mkdirSync(almaDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    // Point Alma memoryFile at a directory path so reading/writing always fails (even as root)
    fs.mkdirSync(almaMemoryPath, { recursive: true });

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: true, dir: almaDir, memoryFile: almaMemoryPath },
          pi: { enable: true, dir: piDir, agentsFile: piAgentsPath },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    // 1. remember persists memory, updates healthy pi target, logs alma error to stderr, and exits 1
    const remRes = runCli(["remember", "Prefer Bun for workspace scripts", "--json"]);
    assert.equal(remRes.status, 1);
    assert.ok(remRes.stderr.includes(almaMemoryPath), `expected stderr to include ${almaMemoryPath}, got: ${remRes.stderr}`);
    const remJson = JSON.parse(remRes.stdout);
    assert.ok(remJson.id);
    assert.ok(remJson.inject.results.alma.error);
    assert.equal(remJson.inject.results.pi.changed, true);
    const remTty = formatOutput("remember", remJson, { isTTY: true });
    assert.match(remTty, /Saved explicit memory/);
    assert.match(remTty, /Target errors:/);
    assert.ok(remTty.includes(almaMemoryPath));
    assert.ok(remTty.includes(remJson.inject.results.alma.error));

    // Verify memory actually persisted in SQLite
    const listAfterRem = runCli(["list", "--json"]);
    assert.equal(listAfterRem.status, 0, listAfterRem.stderr);
    assert.equal(JSON.parse(listAfterRem.stdout).count, 1);

    // 2. edit persists mutation, logs error to stderr, surfaces error in TTY, and exits 1
    const editRes = runCli(["edit", remJson.id, "--content", "Prefer Bun for all scripts", "--json"]);
    assert.equal(editRes.status, 1);
    assert.ok(editRes.stderr.includes(almaMemoryPath));
    const editJson = JSON.parse(editRes.stdout);
    assert.equal(editJson.memory.content, "Prefer Bun for all scripts");
    assert.ok(editJson.inject.results.alma.error);
    const editTty = formatOutput("edit", editJson, { isTTY: true });
    assert.match(editTty, /Updated explicit memory/);
    assert.match(editTty, /Target errors:/);
    assert.ok(editTty.includes(almaMemoryPath));

    // 3. forget persists soft-delete, logs error to stderr, surfaces error in TTY, and exits 1
    const forgetRes = runCli(["forget", remJson.id, "--json"]);
    assert.equal(forgetRes.status, 1);
    assert.ok(forgetRes.stderr.includes(almaMemoryPath));
    const forgetJson = JSON.parse(forgetRes.stdout);
    assert.equal(forgetJson.forgotten, true);
    assert.ok(forgetJson.inject.results.alma.error);
    const forgetTty = formatOutput("forget", forgetJson, { isTTY: true });
    assert.match(forgetTty, /Forgot 1 explicit memory\./);
    assert.match(forgetTty, /Target errors:/);
    assert.ok(forgetTty.includes(almaMemoryPath));

    // 4. unforget restores memory, logs error to stderr, surfaces error in TTY, and exits 1
    const unforgetRes = runCli(["unforget", remJson.id, "--json"]);
    assert.equal(unforgetRes.status, 1);
    assert.ok(unforgetRes.stderr.includes(almaMemoryPath));
    const unforgetJson = JSON.parse(unforgetRes.stdout);
    assert.equal(unforgetJson.restored, true);
    assert.ok(unforgetJson.inject.results.alma.error);
    const unforgetTty = formatOutput("unforget", unforgetJson, { isTTY: true });
    assert.match(unforgetTty, /Restored 1 explicit memory\./);
    assert.match(unforgetTty, /Target errors:/);
    assert.ok(unforgetTty.includes(almaMemoryPath));

    // 5. Fixing the target file restores exit code 0 and clean TTY output without Target errors section
    fs.rmSync(almaMemoryPath, { recursive: true, force: true });
    const cleanRemRes = runCli(["remember", "Clean target run", "--json"]);
    assert.equal(cleanRemRes.status, 0, cleanRemRes.stderr);
    assert.equal(cleanRemRes.stderr, "");
    const cleanRemJson = JSON.parse(cleanRemRes.stdout);
    const cleanRemTty = formatOutput("remember", cleanRemJson, { isTTY: true });
    assert.equal(cleanRemTty, `Saved explicit memory ${cleanRemJson.id}: Clean target run\n`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
