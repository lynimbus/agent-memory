import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import { handleMcpMessage, MCP_TOOLS } from "../src/mcp.mjs";
import { formatSearchTty } from "../src/query-format.mjs";
import { recommendContext } from "../src/recommender.mjs";
import { createStoreApi } from "../src/store.mjs";
import {
  formatExpandedContext,
  normalizeNeighborMaxBytes,
  normalizeNeighborMaxChars,
  normalizeNeighborTurns,
  selectNeighborsWithinBudget,
  truncateTextToBudget,
  utf8ByteLength,
} from "../src/store/neighbors.mjs";
import { shutdownReadWorker } from "../src/store/read-worker.mjs";
import { ingestBatch, queryLocalNeighborsDb, withArchiveDb } from "../src/store/sqlite.mjs";

function makeTempConfig({ excludedProjects = [], stripPrivateTags = true, obeliskPath = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-neighbors-"));
  const dataDir = path.join(root, "state");
  const cfgPath = path.join(root, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        dataDir,
        privacy: { stripPrivateTags, excludedProjects },
        sources: {
          alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
          obelisk: { enable: Boolean(obeliskPath), dbPath: obeliskPath || path.join(root, "no-obelisk.sqlite") },
          antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
          claude: { enable: false, projectsDir: path.join(root, "no-claude") },
          codex: { enable: false, sessionsDir: path.join(root, "no-codex") },
          cursor: { enable: false, storageDir: path.join(root, "no-cursor") },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  return { root, cfg: loadConfig({ configPath: cfgPath }) };
}

function createObeliskFixture(dbPath, { sessions = [], messages = [] } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      title TEXT,
      project_path TEXT,
      started_at TEXT,
      ended_at TEXT,
      message_count INTEGER DEFAULT 0
    );
    CREATE TABLE messages (
      uuid TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT,
      timestamp TEXT,
      visibility TEXT DEFAULT 'visible',
      is_meta INTEGER DEFAULT 0
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='unicode61');
  `);
  const insSess = db.prepare(
    "INSERT INTO sessions (id, source, title, project_path, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insMsg = db.prepare(
    "INSERT INTO messages (uuid, session_id, role, text, timestamp, visibility, is_meta) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insFts = db.prepare("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)");
  for (const s of sessions) {
    insSess.run(s.id, s.source, s.title || "", s.project_path ?? null, s.started_at, s.ended_at || s.started_at, s.message_count ?? 0);
  }
  for (const m of messages) {
    const res = insMsg.run(m.uuid, m.session_id, m.role, m.text, m.timestamp, m.visibility ?? "visible", m.is_meta ?? 0);
    insFts.run(res.lastInsertRowid, m.text || "");
  }
  db.close();
}

test("neighbor normalization, UTF-8/surrogate truncation, ordering, fair-share budget, and dedup", () => {
  assert.equal(normalizeNeighborTurns(undefined), 0);
  assert.equal(normalizeNeighborTurns(false), 0);
  assert.equal(normalizeNeighborTurns(0), 0);
  assert.equal(normalizeNeighborTurns(-2), 0);
  assert.equal(normalizeNeighborTurns(Number.NaN), 0);
  assert.equal(normalizeNeighborTurns(true), 1);
  assert.equal(normalizeNeighborTurns(3), 3);
  assert.equal(normalizeNeighborTurns(99), 5);

  assert.equal(normalizeNeighborMaxChars(50), 100);
  assert.equal(normalizeNeighborMaxChars(9999), 4000);
  assert.equal(normalizeNeighborMaxChars(undefined), 800);
  assert.equal(normalizeNeighborMaxBytes(0), null);
  assert.equal(normalizeNeighborMaxBytes(120), 120);

  // Emoji (UTF-16 surrogate pair) & CJK 3-byte truncation never splits code points
  const mixed = "你好世界🚀测试文本内容超出字节限制";
  const cut = truncateTextToBudget(mixed, 100, 20);
  assert.ok(utf8ByteLength(cut) <= 20);
  assert.ok(cut.endsWith("…"));
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut.slice(0, -1)), "must not end with lone high surrogate");

  // Fair-share prevents huge 'before' turn from starving 'after' turn
  const seenIds = new Set(["m-hit"]);
  const neighbors = selectNeighborsWithinBudget(
    [
      {
        row: { id: "m-before-old", turn_index: 0, source: "pi", role: "user", content: "old-context", created_at: "2026-12-01T00:00:00Z" },
        relation: "before",
        distance: 2,
        order: 0,
      },
      {
        row: { id: "m-before", turn_index: 1, source: "pi", role: "user", content: "B".repeat(500), created_at: "2026-12-01T00:01:00Z" },
        relation: "before",
        distance: 1,
        order: 1,
      },
      {
        row: { id: "m-after", turn_index: 3, source: "pi", role: "assistant", content: "answer-evidence-42", created_at: "2026-12-01T00:03:00Z" },
        relation: "after",
        distance: 1,
        order: 0,
      },
      {
        row: { id: "m-hit", turn_index: 2, source: "pi", role: "user", content: "should be deduped", created_at: "2026-12-01T00:02:00Z" },
        relation: "after",
        distance: 1,
        order: 1,
      },
      {
        row: { id: "m-priv", turn_index: 4, source: "pi", role: "assistant", content: "<private>ONLY_SECRET</private>", created_at: "2026-12-01T00:04:00Z" },
        relation: "after",
        distance: 2,
        order: 2,
      },
    ],
    {
      hitId: "m-hit",
      source: "pi",
      maxChars: 120,
      seenIds,
      stripPrivateTags: true,
    },
  );

  // Strict chronological ordering: before turns oldest->newest, then after turns oldest->newest
  assert.deepEqual(
    neighbors.map((n) => n.id),
    ["m-before-old", "m-before", "m-after"],
  );
  assert.equal(neighbors[0].content, "old-context");
  assert.ok(neighbors[1].content.endsWith("…"), "huge m-before turn should be fair-share truncated");
  assert.equal(neighbors[2].content, "answer-evidence-42");
  const totalNeighborChars = neighbors.reduce((sum, n) => sum + n.content.length, 0);
  assert.ok(totalNeighborChars <= 120, `expected <= 120 chars, got ${totalNeighborChars}`);

  const formatted = formatExpandedContext(
    { role: "user", content: "hit question" },
    neighbors,
    { singleLine: false },
  );
  assert.ok(formatted.indexOf("[user]") < formatted.indexOf("[user | hit]"));
  assert.ok(formatted.indexOf("[user | hit]") < formatted.indexOf("answer-evidence-42"));
});

test("store.search expands local neighbors across non-contiguous turn_index, dedups across hits, respects privacy & byte budgets, and works via searchAsync", async () => {
  const { root, cfg } = makeTempConfig({ excludedProjects: ["/repo/excluded"], stripPrivateTags: true });
  try {
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(
        db,
        {
          sessions: [
            { id: "s-main", source: "pi", title: "Cache setup", project: "/repo/app", created_at: "2026-12-01T10:00:00Z" },
            { id: "s-excl", source: "pi", title: "Excluded session", project: "/repo/excluded", created_at: "2026-12-01T11:00:00Z" },
          ],
          messages: [
            { id: "m-0", session_id: "s-main", source: "pi", role: "user", content: "beforeturnalpha initial context", created_at: "2026-12-01T10:00:00Z" },
            { id: "m-1", session_id: "s-main", source: "pi", role: "assistant", content: "zebramarker question trigger", created_at: "2026-12-01T10:01:00Z" },
            { id: "m-2", session_id: "s-main", source: "pi", role: "user", content: "afterturnbeta answer <private>CANARY_LOCAL_99</private>", created_at: "2026-12-01T10:02:00Z" },
            { id: "m-3", session_id: "s-main", source: "pi", role: "assistant", content: "zebramarker follow up turn", created_at: "2026-12-01T10:03:00Z" },
            { id: "m-4", session_id: "s-main", source: "pi", role: "user", content: "finaltailgamma note", created_at: "2026-12-01T10:04:00Z" },
            { id: "e-0", session_id: "s-excl", source: "pi", role: "user", content: "zebramarker excluded secret", created_at: "2026-12-01T11:00:00Z" },
          ],
        },
        { stripPrivateTags: false },
      );

      // Force non-contiguous turn_index values (0, 3, 7, 11, 15)
      const updateTurn = db.prepare("UPDATE messages SET turn_index = ? WHERE id = ?");
      updateTurn.run(0, "m-0");
      updateTurn.run(3, "m-1");
      updateTurn.run(7, "m-2");
      updateTurn.run(11, "m-3");
      updateTurn.run(15, "m-4");

      // Direct DB neighbor helper enforces excludedProjects
      const excludedMap = queryLocalNeighborsDb(
        db,
        [{ id: "e-0", session_id: "s-excl", turn_index: 0 }],
        { radius: 1, excludedProjects: ["/repo/excluded"] },
      );
      assert.equal(excludedMap.size, 0);
    });

    const store = createStoreApi(cfg);
    store.saveExplicit({ content: "zebramarker explicit rule", category: "convention" });

    // 1. Default neighborTurns=0 preserves original hit shape untouched
    const offHits = store.search({ query: "zebramarker", limit: 5 });
    assert.ok(offHits.length >= 2);
    for (const h of offHits) {
      assert.equal("neighbors" in h, false);
      assert.equal("context_content" in h, false);
    }

    // 2. neighborTurns=1 expands true adjacent turns even with turn_index gaps, skips explicit,
    // deduplicates m-2 globally across m-1 and m-3, and strips <private> from neighbors & context_content
    const onHits = store.search({ query: "zebramarker", limit: 10, neighborTurns: 1, neighborMaxChars: 400 });
    assert.ok(onHits.every((h) => h.session_id !== "s-excl"));
    const explicitHit = onHits.find((h) => h.source === "explicit");
    assert.ok(explicitHit);
    assert.equal("neighbors" in explicitHit, false);

    const emittedNeighborIds = [];
    for (const h of onHits) {
      if (h.neighbors) {
        for (const n of h.neighbors) {
          emittedNeighborIds.push(n.id);
          assert.ok(!n.content.includes("CANARY_LOCAL_99"));
        }
        assert.ok(!String(h.context_content || "").includes("CANARY_LOCAL_99"));
      }
    }
    assert.equal(new Set(emittedNeighborIds).size, emittedNeighborIds.length, "neighbors must be globally deduplicated");
    assert.ok(emittedNeighborIds.includes("m-0"));
    assert.ok(emittedNeighborIds.includes("m-2"));
    assert.ok(emittedNeighborIds.includes("m-4"));

    // 3. UTF-8 byte budget enforcement
    const byteHits = store.search({ query: "zebramarker", limit: 2, neighborTurns: 1, neighborMaxChars: 400, neighborMaxBytes: 30 });
    for (const h of byteHits) {
      if (Array.isArray(h.neighbors) && h.neighbors.length > 0) {
        const bytes = h.neighbors.reduce((sum, n) => sum + utf8ByteLength(n.content), 0);
        assert.ok(bytes <= 30, `expected neighbor bytes <= 30, got ${bytes}`);
      }
    }

    // 4. Async read worker parity
    const asyncHits = await store.searchAsync({ query: "zebramarker", limit: 10, neighborTurns: 1, neighborMaxChars: 400 });
    assert.deepEqual(
      asyncHits.map((h) => ({ id: h.id, neighborIds: (h.neighbors || []).map((n) => n.id) })),
      onHits.map((h) => ({ id: h.id, neighborIds: (h.neighbors || []).map((n) => n.id) })),
    );

    // 5. TTY formatter renders neighbor lines cleanly
    const tty = formatSearchTty(onHits);
    assert.match(tty, /\[(?:before|after) · (?:user|assistant)\]/);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Obelisk neighbor expansion enforces visibility, is_meta, stripPrivateTags, and excludedProjects", async () => {
  const obRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-ob-neighbors-"));
  const obPath = path.join(obRoot, "obelisk.sqlite");
  createObeliskFixture(obPath, {
    sessions: [
      { id: "ob-s1", source: "claude", title: "Obelisk session", project_path: "/repo/app", started_at: "2026-12-02T10:00:00Z", ended_at: "2026-12-02T10:05:00Z", message_count: 5 },
      { id: "ob-excl", source: "claude", title: "Obelisk excluded", project_path: "/repo/secret", started_at: "2026-12-02T11:00:00Z", ended_at: "2026-12-02T11:01:00Z", message_count: 2 },
    ],
    messages: [
      { uuid: "ob-m0", session_id: "ob-s1", role: "user", text: "ob_visible_before context", timestamp: "2026-12-02T10:00:00Z" },
      { uuid: "ob-hidden", session_id: "ob-s1", role: "assistant", text: "SHOULD_NOT_APPEAR_HIDDEN", timestamp: "2026-12-02T10:00:30Z", visibility: "hidden" },
      { uuid: "ob-meta", session_id: "ob-s1", role: "user", text: "SHOULD_NOT_APPEAR_META", timestamp: "2026-12-02T10:00:45Z", is_meta: 1 },
      { uuid: "ob-m1", session_id: "ob-s1", role: "user", text: "obelanchorquery trigger", timestamp: "2026-12-02T10:01:00Z" },
      { uuid: "ob-m2", session_id: "ob-s1", role: "assistant", text: "ob_visible_after <private>OB_PRIVATE_CANARY</private>", timestamp: "2026-12-02T10:01:00Z" },
      { uuid: "ob-ex1", session_id: "ob-excl", role: "user", text: "obelanchorquery excluded", timestamp: "2026-12-02T11:00:00Z" },
    ],
  });

  const { root, cfg } = makeTempConfig({ excludedProjects: ["/repo/secret"], stripPrivateTags: true, obeliskPath: obPath });
  try {
    const store = createStoreApi(cfg);
    const hits = store.search({ query: "obelanchorquery", limit: 5, neighborTurns: 1, neighborMaxChars: 400 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, "ob-m1");
    assert.deepEqual(
      hits[0].neighbors.map((n) => n.id),
      ["ob-m0", "ob-m2"],
    );
    const allText = `${hits[0].context_content}`;
    assert.ok(allText.includes("ob_visible_before"));
    assert.ok(allText.includes("ob_visible_after"));
    assert.ok(!allText.includes("SHOULD_NOT_APPEAR_HIDDEN"));
    assert.ok(!allText.includes("SHOULD_NOT_APPEAR_META"));
    assert.ok(!allText.includes("OB_PRIVATE_CANARY"));
  } finally {
    fs.rmSync(obRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP memory_search and recommendContext support neighbor_turns, validate bounds, and preserve additionalProperties: false", async () => {
  const { root, cfg } = makeTempConfig();
  try {
    const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
    assert.equal(searchTool.inputSchema.additionalProperties, false);
    assert.ok(searchTool.inputSchema.properties.neighbor_turns);
    assert.ok(searchTool.inputSchema.properties.neighbor_max_chars);

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s-qa", source: "claude", title: "Pool sizing", project: "/repo/api", created_at: "2026-12-03T10:00:00Z" },
        ],
        messages: [
          {
            id: "qa-1",
            session_id: "s-qa",
            source: "claude",
            role: "user",
            content: `${"context ".repeat(60)}pgbouncerqueuewait issue`,
            created_at: "2026-12-03T10:00:00Z",
          },
          {
            id: "qa-2",
            session_id: "s-qa",
            source: "claude",
            role: "assistant",
            content: "Set default_pool_size = 25 and max_client_conn = 200.",
            created_at: "2026-12-03T10:01:00Z",
          },
        ],
      });
    });

    // Reject out-of-range MCP arguments
    const badTurns = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "pgbouncerqueuewait", mode: "heuristic", neighbor_turns: 6 } },
      },
      { cfg },
    );
    assert.equal(badTurns.result.isError, true);

    const badChars = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "pgbouncerqueuewait", mode: "heuristic", neighbor_max_chars: 50 } },
      },
      { cfg },
    );
    assert.equal(badChars.result.isError, true);

    // Off: misses the answer in qa-2
    const offRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "pgbouncerqueuewait", mode: "heuristic", neighbor_turns: 0 } },
      },
      { cfg },
    );
    assert.equal(offRes.result.isError, undefined);
    assert.ok(!offRes.result.structuredContent.memories[0].content.includes("default_pool_size = 25"));

    // On: focused hit + full answer in qa-2 survives inside returned content even when qa-1 is long
    const onRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "pgbouncerqueuewait", mode: "heuristic", neighbor_turns: 1, neighbor_max_chars: 400 } },
      },
      { cfg },
    );
    assert.equal(onRes.result.isError, undefined);
    const hitItem = onRes.result.structuredContent.memories[0];
    assert.ok(hitItem.content.includes("default_pool_size = 25"));
    assert.deepEqual(hitItem.neighbors.map((n) => n.id), ["qa-2"]);

    // Recommender raw mode respects neighborTurns
    const rawOn = await recommendContext(cfg, {
      prompt: "pgbouncerqueuewait",
      mode: "raw",
      limit: 5,
      neighborTurns: 1,
      neighborMaxChars: 400,
    });
    assert.ok(rawOn.memories[0].content.includes("default_pool_size = 25"));
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scripts/eval-retrieval.ts runs offline with zero privacy leaks and shows Recall@3 improvement", () => {
  const scriptPath = path.resolve("scripts/eval-retrieval.ts");
  if (!fs.existsSync(scriptPath)) return;
  const run = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", scriptPath, "--mode", "heuristic", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.baseline.privacyLeaks, 0);
  assert.equal(report.expanded.privacyLeaks, 0);
  assert.ok(report.expanded.recallAtK > report.baseline.recallAtK);
  assert.ok(report.expanded.mrr > report.baseline.mrr);
  assert.ok(report.expanded.avgChars >= report.baseline.avgChars);
});
