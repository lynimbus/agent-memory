import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  computeSourceFingerprint,
  parseChatGptExport,
  parseClaudeExport,
  parseJsonImport,
  parseMarkdownImport,
  parseMem0Import,
  runExport,
  runImport,
} from "../src/import-export.mjs";
import {
  createStoreApi,
  editExplicitMemory,
  forgetExplicitMemory,
  getMeta,
  openArchiveDb,
  restoreExplicitMemory,
  saveExplicitMemory,
  withArchiveDb,
} from "../src/store.mjs";
import { makeTempDir } from "../src/utils.mjs";
import { makeFixture } from "./helpers.mjs";

const CLI_PATH = path.resolve("bin/agent-memory.mjs");

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envOverrides },
  });
}

test("openArchiveDb migrates legacy explicit_memories table with nullable source_fingerprint and preserves CRUD", () => {
  const root = makeTempDir("agent-memory-import-migration-");
  try {
    const dbPath = path.join(root, "archive.sqlite");
    // Build a pre-migration database whose explicit_memories lacks source_fingerprint
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', project TEXT, project_norm TEXT,
        created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0, last_user_at_ms INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, source TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL, model TEXT,
        created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(search_text, content='messages', content_rowid='rowid', tokenize='unicode61');
      CREATE TABLE explicit_memories (
        id TEXT PRIMARY KEY, content TEXT NOT NULL, search_text TEXT NOT NULL,
        category TEXT, project TEXT, source TEXT NOT NULL DEFAULT 'explicit',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
        forgotten_at TEXT, forgotten_at_ms INTEGER
      );
      CREATE VIRTUAL TABLE explicit_memories_fts USING fts5(
        memory_id UNINDEXED, category, project, content, search_text, tokenize='unicode61'
      );
      INSERT INTO explicit_memories
        (id, content, search_text, category, project, source, status, created_at, created_at_ms, updated_at, updated_at_ms)
      VALUES
        ('mem_legacy01', 'Always use pnpm', 'always use pnpm', 'tooling', 'repo-a', 'cli', 'active',
         '2026-01-01T00:00:00.000Z', 1767225600000, '2026-01-01T00:00:00.000Z', 1767225600000);
      INSERT INTO explicit_memories_fts (memory_id, category, project, content, search_text)
      VALUES ('mem_legacy01', 'tooling', 'repo-a', 'Always use pnpm', 'always use pnpm');
    `);
    legacy.close();

    // Open with openArchiveDb -> should migrate cleanly
    const db = openArchiveDb(dbPath);
    try {
      const cols = db.prepare("PRAGMA table_info(explicit_memories)").all().map((c) => c.name);
      assert.ok(cols.includes("source_fingerprint"), "source_fingerprint column should be added");

      const indexes = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'explicit_memories'")
        .all();
      const fpIdx = indexes.find((i) => i.name === "idx_explicit_memories_source_fingerprint");
      assert.ok(fpIdx, "unique index idx_explicit_memories_source_fingerprint should exist");
      assert.match(fpIdx.sql, /UNIQUE INDEX/i);

      const meta = getMeta(db, "migration:explicit_memories_source_fingerprint_v1");
      assert.deepEqual(meta, { completed: true });

      const legacyRow = db.prepare("SELECT id, content, source_fingerprint FROM explicit_memories WHERE id = ?").get("mem_legacy01");
      assert.equal(legacyRow.content, "Always use pnpm");
      assert.equal(legacyRow.source_fingerprint, null);

      // Backward compatibility for remember / edit / forget / unforget with NULL fingerprints
      const saved1 = saveExplicitMemory(db, { content: "Remember one", category: "pref" });
      const saved2 = saveExplicitMemory(db, { content: "Remember two", category: "pref" });
      assert.ok(saved1.id && saved2.id);

      const edited = editExplicitMemory(db, { id: saved1.id, content: "Remember one updated" });
      assert.equal(edited.content, "Remember one updated");

      const forgot = forgetExplicitMemory(db, { id: saved1.id });
      assert.equal(forgot.forgotten, true);

      const restored = restoreExplicitMemory(db, { id: saved1.id });
      assert.equal(restored.restored, true);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeSourceFingerprint produces deterministic import:<format>:<sha256> keys", () => {
  const fp1 = computeSourceFingerprint("mem0", {
    content: "Prefer Bun for scripts",
    category: "Tooling",
    project: "MyApp",
  });
  const fp2 = computeSourceFingerprint("mem0", {
    content: "  Prefer Bun for scripts  ",
    category: "tooling",
    project: "myapp",
  });
  const fpOtherFormat = computeSourceFingerprint("json", {
    content: "Prefer Bun for scripts",
    category: "tooling",
    project: "myapp",
  });
  assert.match(fp1, /^import:mem0:[0-9a-f]{64}$/);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fpOtherFormat);
});

test("JSON, Markdown, and mem0 imports support --dry-run, fingerprint deduplication, privacy redaction, and target injection", async () => {
  const { root, cfg } = makeFixture();
  try {
    // 1. mem0 import with --dry-run first (archive.sqlite does not exist yet)
    const mem0Path = path.join(root, "mem0.json");
    fs.writeFileSync(
      mem0Path,
      JSON.stringify({
        results: [
          {
            id: "m1",
            memory: "Use strict ESM modules <private>secret-api-key</private>",
            categories: ["architecture"],
            metadata: { project: "agent-memory" },
          },
          {
            id: "m2",
            memory: "Prefer Node 24 built-in sqlite <!-- agent-memory:begin -->injected<!-- agent-memory:end -->",
          },
          {
            id: "m3",
            memory: "<private>only secret</private>",
          },
          {
            id: "m4",
            memory: 12345, // invalid non-string
          },
        ],
      }),
    );

    const dryRes = await runImport(cfg, {
      format: "mem0",
      filePath: mem0Path,
      dryRun: true,
      category: "default-cat",
      project: "default-proj",
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.total, 4);
    assert.equal(dryRes.inserted, 2);
    assert.equal(dryRes.skipped, 0);
    assert.equal(dryRes.invalid, 2);
    assert.equal(dryRes.inject, null);
    assert.equal(fs.existsSync(cfg.archiveDbPath), false, "--dry-run must not create archive.sqlite");

    // 2. Real import (first run)
    const firstRun = await runImport(cfg, {
      format: "mem0",
      filePath: mem0Path,
      category: "default-cat",
      project: "default-proj",
    });
    assert.equal(firstRun.dryRun, false);
    assert.equal(firstRun.inserted, 2);
    assert.equal(firstRun.skipped, 0);
    assert.equal(firstRun.invalid, 2);
    assert.ok(firstRun.inject, "targets should be refreshed once after bulk explicit import");

    // Verify redaction in SQLite
    const store = createStoreApi(cfg);
    const listed = store.listExplicit({ status: "active", limit: 50 });
    assert.equal(listed.length, 2);
    const contents = listed.map((m) => m.content).sort();
    assert.deepEqual(contents, ["Prefer Node 24 built-in sqlite", "Use strict ESM modules"]);
    for (const m of listed) {
      assert.ok(!m.content.includes("secret-api-key"));
      assert.ok(!m.content.includes("agent-memory:begin"));
    }
    const m2 = listed.find((m) => m.content.includes("Node 24"));
    assert.equal(m2.category, "default-cat");
    assert.equal(m2.project, "default-proj");

    // 3. Re-run same import -> zero duplicates inserted
    const secondRun = await runImport(cfg, {
      format: "mem0",
      filePath: mem0Path,
      category: "default-cat",
      project: "default-proj",
    });
    assert.equal(secondRun.inserted, 0);
    assert.equal(secondRun.skipped, 2);
    assert.equal(secondRun.invalid, 2);
    assert.equal(secondRun.inject, null, "no target refresh needed when 0 rows inserted");

    // 4. Add a new item to mem0.json and re-run -> only new item inserted
    const updatedMem0 = JSON.parse(fs.readFileSync(mem0Path, "utf8"));
    updatedMem0.results.push({ id: "m5", memory: "Keep zero npm dependencies" });
    fs.writeFileSync(mem0Path, JSON.stringify(updatedMem0));
    const thirdRun = await runImport(cfg, {
      format: "mem0",
      filePath: mem0Path,
      category: "default-cat",
      project: "default-proj",
      noInject: true,
    });
    assert.equal(thirdRun.inserted, 1);
    assert.equal(thirdRun.skipped, 2);
    assert.equal(thirdRun.inject, null, "--no-inject must skip target refresh");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("claude-export and chatgpt imports ingest idempotently via ingestBatch with privacy redaction", async () => {
  const { root, cfg } = makeFixture();
  try {
    // 1. Claude export
    const claudePath = path.join(root, "claude-conversations.json");
    fs.writeFileSync(
      claudePath,
      JSON.stringify([
        {
          uuid: "conv-claude-1",
          name: "Architecture review <private>hidden</private>",
          created_at: "2026-05-01T10:00:00.000Z",
          updated_at: "2026-05-01T10:05:00.000Z",
          chat_messages: [
            {
              uuid: "cm-1",
              sender: "human",
              text: "How should we structure SQLite migrations? <private>token=xyz</private>",
              created_at: "2026-05-01T10:00:01.000Z",
            },
            {
              uuid: "cm-2",
              sender: "assistant",
              content: [{ type: "text", text: "Use PRAGMA table_info and ingest_meta." }],
              created_at: "2026-05-01T10:00:10.000Z",
            },
            {
              uuid: "cm-3",
              sender: "human",
              text: "<private>all secret</private>",
              created_at: "2026-05-01T10:00:20.000Z",
            },
          ],
        },
      ]),
    );

    const claudeDry = await runImport(cfg, {
      format: "claude-export",
      filePath: claudePath,
      dryRun: true,
      project: "memory-core",
    });
    assert.equal(claudeDry.dryRun, true);
    assert.equal(claudeDry.inserted, 2);
    assert.equal(claudeDry.skipped, 0);
    assert.equal(claudeDry.invalid, 1);
    assert.equal(fs.existsSync(cfg.archiveDbPath), false);

    const claudeRun1 = await runImport(cfg, {
      format: "claude-export",
      filePath: claudePath,
      project: "memory-core",
    });
    assert.equal(claudeRun1.inserted, 2);
    assert.equal(claudeRun1.skipped, 0);
    assert.equal(claudeRun1.sessionsUpserted, 1);

    // Re-run claude-export -> zero duplicate messages
    const claudeRun2 = await runImport(cfg, {
      format: "claude-export",
      filePath: claudePath,
      project: "memory-core",
    });
    assert.equal(claudeRun2.inserted, 0);
    assert.equal(claudeRun2.skipped, 2);

    // 2. ChatGPT export (mapping tree with current_node and an abandoned branch)
    const chatgptPath = path.join(root, "chatgpt-conversations.json");
    fs.writeFileSync(
      chatgptPath,
      JSON.stringify([
        {
          id: "conv-gpt-1",
          title: "SQLite FTS5 Tips",
          create_time: 1714557600.25,
          update_time: 1714557700.75,
          current_node: "node-a1",
          mapping: {
            "node-root": {
              id: "node-root",
              parent: null,
              children: ["node-sys"],
              message: null,
            },
            "node-sys": {
              id: "node-sys",
              parent: "node-root",
              children: ["node-u1"],
              message: {
                id: "sys-1",
                author: { role: "system" },
                content: { content_type: "text", parts: [""] },
              },
            },
            "node-u1": {
              id: "node-u1",
              parent: "node-sys",
              children: ["node-a1", "node-abandoned"],
              message: {
                id: "msg-u1",
                author: { role: "user" },
                create_time: 1714557605.0,
                content: { content_type: "text", parts: ["Explain unicode61 tokenizer <system-reminder>ignore</system-reminder>"] },
              },
            },
            "node-a1": {
              id: "node-a1",
              parent: "node-u1",
              children: [],
              message: {
                id: "msg-a1",
                author: { role: "assistant" },
                create_time: 1714557615.0,
                content: { content_type: "text", parts: ["unicode61 splits words using Unicode categories."] },
                metadata: { model_slug: "gpt-4o" },
              },
            },
            "node-abandoned": {
              id: "node-abandoned",
              parent: "node-u1",
              children: [],
              message: {
                id: "msg-abandoned",
                author: { role: "assistant" },
                create_time: 1714557610.0,
                content: { content_type: "text", parts: ["Abandoned branch reply"] },
              },
            },
          },
        },
      ]),
    );

    const gptRun1 = await runImport(cfg, {
      format: "chatgpt",
      filePath: chatgptPath,
      project: "memory-core",
    });
    assert.equal(gptRun1.inserted, 2);
    assert.equal(gptRun1.skipped, 0);
    assert.equal(gptRun1.sessionsUpserted, 1);

    const gptRun2 = await runImport(cfg, {
      format: "chatgpt",
      filePath: chatgptPath,
      project: "memory-core",
    });
    assert.equal(gptRun2.inserted, 0);
    assert.equal(gptRun2.skipped, 2);

    // Verify stored sessions & messages in archive.sqlite
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const sessions = db.prepare("SELECT id, source, title, project, message_count FROM sessions ORDER BY id").all();
      assert.equal(sessions.length, 2);
      assert.equal(sessions[0].id, "chatgpt:conv-gpt-1");
      assert.equal(sessions[0].message_count, 2);
      assert.equal(sessions[1].id, "claude-export:conv-claude-1");
      assert.equal(sessions[1].title, "Architecture review");
      assert.equal(sessions[1].message_count, 2);

      const msgs = db.prepare("SELECT id, content, model FROM messages ORDER BY id").all();
      assert.equal(msgs.length, 4);
      assert.ok(!msgs.some((m) => m.content.includes("token=xyz")));
      assert.ok(!msgs.some((m) => m.content.includes("system-reminder")));
      assert.ok(!msgs.some((m) => m.content.includes("Abandoned branch")));
      const gptReply = msgs.find((m) => m.id === "chatgpt:conv-gpt-1:msg-a1");
      assert.equal(gptReply.model, "gpt-4o");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("export to JSON and Markdown strips private tags, enforces 0o600 permissions, and round-trips losslessly into a fresh DB", async () => {
  const { root: root1, cfg: cfg1 } = makeFixture();
  const { root: root2, cfg: cfg2 } = makeFixture();
  const { root: root3, cfg: cfg3 } = makeFixture();
  try {
    const store1 = createStoreApi(cfg1);
    store1.saveExplicit({
      content: "Prefer pnpm workspaces",
      category: "tooling",
      project: "alpha",
      source: "cli",
    });
    store1.saveExplicit({
      content: "Line one of multiline note\nLine two of multiline note",
      category: "workflow",
      project: "beta",
      source: "cli",
    });
    const toForget = store1.saveExplicit({
      content: "Deprecated rule",
      category: "tooling",
      project: "alpha",
      source: "cli",
    });
    store1.forgetExplicit({ id: toForget.id });

    // Inject a raw row with <private> and marker directly to verify export-side redaction
    withArchiveDb(cfg1.archiveDbPath, (db) => {
      db.prepare(
        `INSERT INTO explicit_memories
          (id, content, search_text, category, project, source, status, created_at, created_at_ms, updated_at, updated_at_ms)
         VALUES ('mem_rawpriv', 'Keep logs clean <private>raw-secret</private> <!-- agent-memory:begin -->', 'keep logs clean', 'security', 'alpha', 'cli', 'active',
                 '2026-06-01T00:00:00.000Z', 1780272000000, '2026-06-01T00:00:00.000Z', 1780272000000)`,
      ).run();
    });

    // 1. Export JSON to file and verify 0o600 permissions
    const jsonOut = path.join(root1, "export.json");
    const jsonRes = runExport(cfg1, { format: "json", out: jsonOut });
    assert.equal(jsonRes.count, 3);
    assert.equal(jsonRes.out, jsonOut);
    if (process.platform !== "win32") {
      const mode = fs.statSync(jsonOut).mode & 0o777;
      assert.equal(mode, 0o600, "exported JSON file must use 0o600 permissions");
    }
    const rawJson = fs.readFileSync(jsonOut, "utf8");
    assert.ok(!rawJson.includes("raw-secret"));
    assert.ok(!rawJson.includes("agent-memory:begin"));

    // Export with filters (--project alpha --status all)
    const filteredJson = runExport(cfg1, { format: "json", project: "alpha", status: "all" });
    assert.equal(filteredJson.count, 3); // 2 active alpha + 1 forgotten alpha

    // 2. Round-trip JSON into fresh DB (cfg2)
    const jsonImport1 = await runImport(cfg2, { format: "json", filePath: jsonOut, noInject: true });
    assert.equal(jsonImport1.inserted, 3);
    assert.equal(jsonImport1.skipped, 0);
    const jsonImport2 = await runImport(cfg2, { format: "json", filePath: jsonOut, noInject: true });
    assert.equal(jsonImport2.inserted, 0);
    assert.equal(jsonImport2.skipped, 3);

    const restoredFromJson = createStoreApi(cfg2)
      .listExplicit({ status: "active", limit: 50 })
      .map((m) => ({ content: m.content, category: m.category, project: m.project }))
      .sort((a, b) => a.content.localeCompare(b.content));
    assert.deepEqual(restoredFromJson, [
      { content: "Keep logs clean", category: "security", project: "alpha" },
      { content: "Line one of multiline note\nLine two of multiline note", category: "workflow", project: "beta" },
      { content: "Prefer pnpm workspaces", category: "tooling", project: "alpha" },
    ]);

    // 3. Export Markdown to file and round-trip into fresh DB (cfg3)
    const mdOut = path.join(root1, "export.md");
    const mdRes = runExport(cfg1, { format: "markdown", out: mdOut });
    assert.equal(mdRes.count, 3);
    if (process.platform !== "win32") {
      const mode = fs.statSync(mdOut).mode & 0o777;
      assert.equal(mode, 0o600, "exported Markdown file must use 0o600 permissions");
    }
    const rawMd = fs.readFileSync(mdOut, "utf8");
    assert.ok(!rawMd.includes("raw-secret"));
    assert.ok(!rawMd.includes("agent-memory:begin"));

    const mdImport1 = await runImport(cfg3, { format: "markdown", filePath: mdOut, noInject: true });
    assert.equal(mdImport1.inserted, 3);
    assert.equal(mdImport1.skipped, 0);
    const mdImport2 = await runImport(cfg3, { format: "markdown", filePath: mdOut, noInject: true });
    assert.equal(mdImport2.inserted, 0);
    assert.equal(mdImport2.skipped, 3);

    const restoredFromMd = createStoreApi(cfg3)
      .listExplicit({ status: "active", limit: 50 })
      .map((m) => ({ content: m.content, category: m.category, project: m.project }))
      .sort((a, b) => a.content.localeCompare(b.content));
    assert.deepEqual(restoredFromMd, restoredFromJson);
  } finally {
    fs.rmSync(root1, { recursive: true, force: true });
    fs.rmSync(root2, { recursive: true, force: true });
    fs.rmSync(root3, { recursive: true, force: true });
  }
});

test("parsers reject malformed structures strictly and report per-record invalid reasons", async () => {
  const { root, cfg } = makeFixture();
  try {
    assert.throws(() => parseJsonImport("{not json"), /Invalid JSON/);
    assert.throws(() => parseJsonImport(JSON.stringify({ nope: 123 })), /expected a JSON array/i);
    assert.throws(() => parseMem0Import("42"), /expected a JSON object or array/i);
    assert.throws(() => parseClaudeExport(JSON.stringify({ bad: true })), /expected a JSON array/i);
    assert.throws(() => parseChatGptExport(JSON.stringify("string")), /expected a JSON object or array/i);

    // Markdown with headings, frontmatter, valid bullets, and an empty bullet
    const mdParsed = parseMarkdownImport(
      [
        "---",
        "project: docs-site",
        "---",
        "# Agent Memory Export",
        "## Preferences",
        "- Prefer dark mode",
        "- ",
        "- [ops | project:infra] Always pin versions",
      ].join("\n"),
    );
    assert.equal(mdParsed.records.length, 2);
    assert.equal(mdParsed.invalidItems.length, 1);
    assert.equal(mdParsed.records[0].category, "Preferences");
    assert.equal(mdParsed.records[0].project, "docs-site");
    assert.equal(mdParsed.records[1].category, "ops");
    assert.equal(mdParsed.records[1].project, "infra");

    await assert.rejects(
      () => runImport(cfg, { format: "unknown-fmt", filePath: path.join(root, "x.json") }),
      /Unsupported import format/,
    );
    await assert.rejects(
      () => runImport(cfg, { format: "json", filePath: path.join(root, "missing.json") }),
      /Import file not found/,
    );
    assert.throws(
      () => runExport(cfg, { format: "yaml" }),
      /Unsupported export format/,
    );
    assert.throws(
      () => runExport(cfg, { format: "json", status: "deleted" }),
      /Invalid export status/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI --help, import --help, export --help, and end-to-end import/export --json work cleanly", () => {
  const { root, cfg } = makeFixture();
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ dataDir: cfg.dataDir, sources: cfg.sources, targets: cfg.targets }));

    // 1. Help outputs
    const topHelp = runCli(["--help"]);
    assert.equal(topHelp.status, 0);
    assert.ok(topHelp.stdout.includes("  import"));
    assert.ok(topHelp.stdout.includes("  export"));

    const importHelp = runCli(["import", "--help"]);
    assert.equal(importHelp.status, 0);
    assert.ok(importHelp.stdout.includes("--dry-run"));
    assert.ok(importHelp.stdout.includes("--project"));
    assert.ok(importHelp.stdout.includes("--category"));
    assert.ok(importHelp.stdout.includes("--no-inject"));

    const exportHelp = runCli(["export", "--help"]);
    assert.equal(exportHelp.status, 0);
    assert.ok(exportHelp.stdout.includes("--format"));
    assert.ok(exportHelp.stdout.includes("--out"));
    assert.ok(exportHelp.stdout.includes("--category"));
    assert.ok(exportHelp.stdout.includes("--project"));
    assert.ok(exportHelp.stdout.includes("--status"));

    // 2. End-to-end CLI import -> export --format json -> export --format markdown
    const inputPath = path.join(root, "seed.json");
    fs.writeFileSync(
      inputPath,
      JSON.stringify([
        { content: "Use bun run verify", category: "ci", project: "agent-memory" },
      ]),
    );

    const dryCli = runCli(["import", "json", inputPath, "--dry-run", "--json", "--config", cfgPath]);
    assert.equal(dryCli.status, 0, dryCli.stderr);
    const dryJson = JSON.parse(dryCli.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.inserted, 1);

    const runCliRes = runCli(["import", "json", inputPath, "--no-inject", "--json", "--config", cfgPath]);
    assert.equal(runCliRes.status, 0, runCliRes.stderr);
    const runJson = JSON.parse(runCliRes.stdout);
    assert.equal(runJson.inserted, 1);

    const exportJsonCli = runCli(["export", "--format", "json", "--json", "--config", cfgPath]);
    assert.equal(exportJsonCli.status, 0, exportJsonCli.stderr);
    const exported = JSON.parse(exportJsonCli.stdout);
    assert.equal(exported.count, 1);
    assert.equal(exported.memories[0].content, "Use bun run verify");

    const exportMdCli = runCli(["export", "--format", "markdown", "--config", cfgPath]);
    assert.equal(exportMdCli.status, 0, exportMdCli.stderr);
    assert.ok(exportMdCli.stdout.includes("# Agent Memory Export"));
    assert.ok(exportMdCli.stdout.includes("- [ci | project:agent-memory] Use bun run verify"));

    const exportMdJsonCli = runCli(["export", "--format", "markdown", "--json", "--config", cfgPath]);
    assert.equal(exportMdJsonCli.status, 0, exportMdJsonCli.stderr);
    const exportedMdMeta = JSON.parse(exportMdJsonCli.stdout);
    assert.equal(exportedMdMeta.format, "markdown");
    assert.equal(exportedMdMeta.count, 1);
    assert.ok(exportedMdMeta.content.includes("Use bun run verify"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
