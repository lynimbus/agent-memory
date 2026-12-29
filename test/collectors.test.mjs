import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  collectAll,
  collectAlma,
  collectAntigravity,
  collectClaude,
  collectCodex,
  formatToolResultForL2,
  TOOL_RESULT_MAX_BYTES,
} from "../src/collectors.mjs";
import { formatTranscriptForDreaming } from "../src/dreaming.mjs";
import { loadConfig } from "../src/config.mjs";
import * as messageClean from "../src/message-clean.mjs";
import { buildRecentConversations } from "../src/recent.mjs";
import {
  createStoreApi,
  getCollectorDirStates,
  getCollectorFileStates,
  getMeta,
  ingestBatch,
  openArchiveDb,
  saveCollectorState,
  setMeta,
  withArchiveDb,
  withReadonlyDb,
} from "../src/store.mjs";
import * as utils from "../src/utils.mjs";
import {
  makeTempDir,
  stripMemoryMarkers,
  stripPrivateTags,
  stripSystemWrappers,
} from "../src/utils.mjs";
import { makeFixture, makeAgyFixture } from "./helpers.mjs";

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

test("stripMemoryMarkers and stripSystemWrappers neutralize standalone, variant, and nested markers while preserving other markers", () => {
  assert.equal(
    stripMemoryMarkers("before <!-- agent-memory:end --> after"),
    "before  after",
  );
  assert.equal(
    stripMemoryMarkers("before <!-- agent-memory:begin --> after"),
    "before  after",
  );
  assert.equal(
    stripMemoryMarkers("a <!--   AGENT-MEMORY : END   --> b <!--agent-memory:begin--> c"),
    "a  b  c",
  );
  assert.equal(
    stripMemoryMarkers("<!-<!-- agent-memory:end -->- agent-memory:end -->safe"),
    "safe",
  );
  const magpie = "<!-- magpie:begin -->\n- keep me\n<!-- magpie:end -->";
  assert.equal(stripMemoryMarkers(magpie), magpie);

  assert.equal(
    stripSystemWrappers(
      "<!-- agent-memory:begin -->wrapped<!-- agent-memory:end --> keep <!-- AGENT-MEMORY:END --> and <!--  agent-memory:begin  -->",
    ),
    "keep  and",
  );
  assert.equal(
    stripSystemWrappers("<USER_REQUEST>\nCheck <!-- agent-memory:end --> CANARY\n</USER_REQUEST>"),
    "Check  CANARY",
  );
});

test("collectAntigravity incremental append tails from byte offset and preserves canonical title/created_at", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-inc"]);
  try {
    const fp = transcriptPaths["conv-inc"];
    const t0 = "2026-12-20T10:00:00.000Z";
    const t1 = "2026-12-20T10:01:00.000Z";
    const initialLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: t0,
        content: "<USER_REQUEST>\nCanonical NixOS ZFS Scrub Title\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: t1,
        content: "Initial assistant reply.",
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(fp, initialLines);

    const r1 = collectAntigravity(cfg);
    assert.deepEqual(r1, {
      ok: true,
      skipped: false,
      error: null,
      filesScanned: 1,
      sessionsUpserted: 1,
      messagesInserted: 2,
      ioErrors: 0,
      parseErrors: 0,
      errorSamples: [],
    });

    const stat1 = fs.statSync(fp);
    const cursor1 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cursor1["conv-inc"].offset, stat1.size);
    assert.equal(cursor1["conv-inc"].size, stat1.size);
    assert.equal(cursor1["conv-inc"].ino, stat1.ino);
    assert.equal(cursor1["conv-inc"].firstTitle, "Canonical NixOS ZFS Scrub Title");
    assert.equal(cursor1["conv-inc"].firstTs.iso, t0);

    // Unchanged run skips completely
    const rSkip = collectAntigravity(cfg);
    assert.deepEqual(rSkip, {
      ok: true,
      skipped: false,
      error: null,
      filesScanned: 0,
      sessionsUpserted: 0,
      messagesInserted: 0,
      ioErrors: 0,
      parseErrors: 0,
      errorSamples: [],
    });

    // Append 5 new events (with later timestamps)
    const appended = [];
    for (let i = 0; i < 5; i += 1) {
      const step = 2 + i;
      const ts = `2026-12-20T10:0${2 + i}:00.000Z`;
      appended.push(
        JSON.stringify(
          i % 2 === 0
            ? { step_index: step, type: "USER_INPUT", created_at: ts, content: `Follow-up question ${step}` }
            : { step_index: step, type: "PLANNER_RESPONSE", created_at: ts, content: `Follow-up answer ${step}` },
        ),
      );
    }
    fs.appendFileSync(fp, appended.join("\n") + "\n");

    const r2 = collectAntigravity(cfg);
    assert.deepEqual(r2, {
      ok: true,
      skipped: false,
      error: null,
      filesScanned: 1,
      sessionsUpserted: 1,
      messagesInserted: 5,
      ioErrors: 0,
      parseErrors: 0,
      errorSamples: [],
    });

    const stat2 = fs.statSync(fp);
    const { session, cursor2, ftsHits } = withArchiveDb(cfg.archiveDbPath, (db) => {
      const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get("agy:conv-inc");
      const c = Object.fromEntries(getCollectorFileStates(db, "antigravity"));
      const hits = db
        .prepare(
          `SELECT m.id AS message_id, s.title
           FROM messages_fts
           JOIN messages m ON m.rowid = messages_fts.rowid
           JOIN sessions s ON s.id = m.session_id
           WHERE messages_fts MATCH ?`,
        )
        .all("Scrub");
      return { session: s, cursor2: c, ftsHits: hits };
    });

    assert.equal(session.title, "Canonical NixOS ZFS Scrub Title");
    assert.equal(session.created_at, t0);
    assert.equal(session.updated_at, "2026-12-20T10:06:00.000Z");
    assert.equal(Number(session.message_count), 7);
    assert.equal(cursor2["conv-inc"].offset, stat2.size);
    // All 7 messages (including the 5 incrementally appended ones) are indexed with the canonical session title
    assert.equal(ftsHits.length, 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAntigravity falls back to byte 0 on truncation, inode replacement, legacy cursor, and full mode", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-fb"]);
  try {
    const fp = transcriptPaths["conv-fb"];
    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-20T11:00:00.000Z",
      content: "Original prompt for fallback testing with extra padding so truncation shrinks file size",
    });
    const line1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T11:01:00.000Z",
      content: "Original assistant response with extra padding so truncation shrinks file size",
    });
    fs.writeFileSync(fp, `${line0}\n${line1}\n`);
    assert.equal(collectAntigravity(cfg).messagesInserted, 2);

    // 1. Legacy cursor { size, mtimeMs } without offset/ino
    const statInitial = fs.statSync(fp);
    withArchiveDb(cfg.archiveDbPath, (db) => {
      saveCollectorState(db, {
        source: "antigravity",
        dirtyFileStates: new Map([
          ["conv-fb", { size: statInitial.size, mtimeMs: statInitial.mtimeMs }],
        ]),
      });
    });
    const rLegacy = collectAntigravity(cfg);
    assert.equal(rLegacy.filesScanned, 1);
    assert.equal(rLegacy.messagesInserted, 0);
    const cLegacy = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cLegacy["conv-fb"].offset, statInitial.size);
    assert.equal(cLegacy["conv-fb"].ino, statInitial.ino);

    // 2. Truncation (smaller file with a new event at step 2)
    const line2 = JSON.stringify({
      step_index: 2,
      type: "USER_INPUT",
      created_at: "2026-12-20T11:02:00.000Z",
      content: "After truncation",
    });
    fs.writeFileSync(fp, `${line2}\n`);
    const statTrunc = fs.statSync(fp);
    assert.ok(statTrunc.size < statInitial.size);
    const rTrunc = collectAntigravity(cfg);
    assert.equal(rTrunc.filesScanned, 1);
    assert.equal(rTrunc.messagesInserted, 1);
    const cTrunc = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cTrunc["conv-fb"].offset, statTrunc.size);

    // 3. Inode replacement via temp file + rename (larger file, new inode)
    const line3 = JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T11:03:00.000Z",
      content: "After inode replacement",
    });
    const tmpPath = `${fp}.tmp`;
    fs.writeFileSync(tmpPath, `${line0}\n${line1}\n${line2}\n${line3}\n`);
    fs.renameSync(tmpPath, fp);
    const statIno = fs.statSync(fp);
    assert.notEqual(statIno.ino, statTrunc.ino);
    const rIno = collectAntigravity(cfg);
    assert.equal(rIno.filesScanned, 1);
    assert.equal(rIno.messagesInserted, 1);
    const cIno = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cIno["conv-fb"].ino, statIno.ino);
    assert.equal(cIno["conv-fb"].offset, statIno.size);

    // 4. Full mode re-scans without duplicating existing message IDs
    const rFull = collectAntigravity(cfg, { full: true });
    assert.equal(rFull.filesScanned, 1);
    assert.equal(rFull.messagesInserted, 0);

    const store = createStoreApi(cfg);
    const count = Number(store.sql("SELECT COUNT(*) AS c FROM messages")[0].c);
    assert.equal(count, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAntigravity handles missing trailing newline and half-written multi-byte UTF-8 lines safely", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-partial"]);
  try {
    const fp = transcriptPaths["conv-partial"];

    // 1. Single valid JSON line WITHOUT trailing newline
    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-20T12:00:00.000Z",
      content: "无换行符首行",
    });
    fs.writeFileSync(fp, line0);
    const r0 = collectAntigravity(cfg);
    assert.equal(r0.messagesInserted, 1);
    const c0 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(c0["conv-partial"].offset, Buffer.byteLength(line0, "utf8"));

    // 2. Append newline + half-written JSON line split in the middle of a 3-byte UTF-8 CJK character
    const line1Full = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T12:01:00.000Z",
      content: "中文多字节字符测试：增量读取不能损坏UTF8",
    });
    const line1Buf = Buffer.from(`${line1Full}\n`, "utf8");
    const cjkStart = line1Buf.indexOf(Buffer.from("中", "utf8"));
    assert.ok(cjkStart > 0);
    // Split right in the middle of the 3-byte UTF-8 sequence for "中" (after byte 1 of 3)
    const partA = line1Buf.subarray(0, cjkStart + 1);
    const partB = line1Buf.subarray(cjkStart + 1, cjkStart + 8);
    const partC = line1Buf.subarray(cjkStart + 8);

    fs.appendFileSync(fp, Buffer.concat([Buffer.from("\n"), partA]));
    const rPartial1 = collectAntigravity(cfg);
    assert.equal(rPartial1.filesScanned, 1);
    assert.equal(rPartial1.messagesInserted, 0);
    const cPartial1 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    // Offset advanced only through the "\n" byte, leaving partA unconsumed
    assert.equal(cPartial1["conv-partial"].offset, Buffer.byteLength(line0, "utf8") + 1);

    // Append more partial bytes (still incomplete JSON, no newline)
    fs.appendFileSync(fp, partB);
    const rPartial2 = collectAntigravity(cfg);
    assert.equal(rPartial2.filesScanned, 1);
    assert.equal(rPartial2.messagesInserted, 0);
    const cPartial2 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cPartial2["conv-partial"].offset, Buffer.byteLength(line0, "utf8") + 1);

    // Append remaining bytes including trailing newline
    fs.appendFileSync(fp, partC);
    const rComplete = collectAntigravity(cfg);
    assert.equal(rComplete.filesScanned, 1);
    assert.equal(rComplete.messagesInserted, 1);
    const cComplete = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cComplete["conv-partial"].offset, fs.statSync(fp).size);

    const store = createStoreApi(cfg);
    const rows = store.sql("SELECT content FROM messages WHERE id = ?", ["agy:conv-partial:1"]);
    assert.equal(rows[0].content, "中文多字节字符测试：增量读取不能损坏UTF8");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAntigravity commits multiple transcripts in one transaction and preserves cursor on failure", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-a", "conv-b", "conv-c"]);
  try {
    const mkLine = (step, text, ts) =>
      JSON.stringify({ step_index: step, type: "USER_INPUT", created_at: ts, content: text }) + "\n";

    // Initial archive for all 3 transcripts
    fs.writeFileSync(transcriptPaths["conv-a"], mkLine(0, "init A", "2026-12-20T13:00:00.000Z"));
    fs.writeFileSync(transcriptPaths["conv-b"], mkLine(0, "init B", "2026-12-20T13:00:00.000Z"));
    fs.writeFileSync(transcriptPaths["conv-c"], mkLine(0, "init C", "2026-12-20T13:00:00.000Z"));

    const rInit = collectAntigravity(cfg);
    assert.deepEqual(rInit, {
      ok: true,
      skipped: false,
      error: null,
      filesScanned: 3,
      sessionsUpserted: 3,
      messagesInserted: 3,
      ioErrors: 0,
      parseErrors: 0,
      errorSamples: [],
    });

    const cursorBefore = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));

    // Append a new message to all 3 transcripts
    fs.appendFileSync(transcriptPaths["conv-a"], mkLine(1, "new A", "2026-12-20T13:05:00.000Z"));
    fs.appendFileSync(transcriptPaths["conv-b"], mkLine(1, "new B", "2026-12-20T13:05:00.000Z"));
    fs.appendFileSync(transcriptPaths["conv-c"], mkLine(1, "new C", "2026-12-20T13:05:00.000Z"));

    // Inject a trigger that aborts on conv-c:1 so we verify single-transaction rollback across all 3 transcripts
    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.exec(`
        CREATE TRIGGER fail_on_conv_c
        BEFORE INSERT ON messages
        WHEN NEW.id = 'agy:conv-c:1'
        BEGIN
          SELECT RAISE(ABORT, 'simulated batch failure');
        END;
      `);
    });

    assert.throws(() => collectAntigravity(cfg), /simulated batch failure/);

    // None of conv-a:1, conv-b:1, conv-c:1 should be committed, and cursor must be unchanged
    const { msgCount, cursorAfterFail } = withArchiveDb(cfg.archiveDbPath, (db) => ({
      msgCount: Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get().c),
      cursorAfterFail: Object.fromEntries(getCollectorFileStates(db, "antigravity")),
    }));
    assert.equal(msgCount, 3);
    assert.deepEqual(cursorAfterFail, cursorBefore);

    // Drop trigger and retry: all 3 new messages commit cleanly
    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.exec("DROP TRIGGER fail_on_conv_c;");
    });
    const rRetry = collectAntigravity(cfg);
    assert.deepEqual(rRetry, {
      ok: true,
      skipped: false,
      error: null,
      filesScanned: 3,
      sessionsUpserted: 3,
      messagesInserted: 3,
      ioErrors: 0,
      parseErrors: 0,
      errorSamples: [],
    });
    const finalCount = withArchiveDb(cfg.archiveDbPath, (db) =>
      Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get().c),
    );
    assert.equal(finalCount, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sessions.last_user_at_ms index, query plan, and ingestBatch monotonicity/idempotency", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-last-user-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
      },
    });

    // Fresh DB creates column, index, and migration marker without extra migration work
    const db = openArchiveDb(cfg.archiveDbPath);
    try {
      const cols = db.prepare("PRAGMA table_info(sessions)").all();
      assert.ok(cols.some((c) => c.name === "last_user_at_ms"));

      const indexes = db.prepare("PRAGMA index_list(sessions)").all();
      assert.ok(indexes.some((idx) => idx.name === "idx_sessions_last_user_ms"));

      assert.deepEqual(getMeta(db, "migration:sessions_last_user_at_ms_v1"), { completed: true });

      const t1 = Date.parse("2026-12-20T08:00:00.000Z");
      const t2 = Date.parse("2026-12-20T09:00:00.000Z");
      const t3 = Date.parse("2026-12-20T10:00:00.000Z");
      const t4 = Date.parse("2026-12-20T11:00:00.000Z");

      // Session with only assistant/system messages keeps last_user_at_ms = NULL
      ingestBatch(db, {
        sessions: [
          { id: "s-assistant-only", source: "alma", title: "Assistant only", created_at_ms: t1, updated_at_ms: t2 },
          { id: "s-user", source: "alma", title: "User session", created_at_ms: t1, updated_at_ms: t2 },
        ],
        messages: [
          { id: "a1", session_id: "s-assistant-only", source: "alma", role: "assistant", content: "Hello", created_at_ms: t1 },
          { id: "sys1", session_id: "s-assistant-only", source: "alma", role: "system", content: "System note", created_at_ms: t2 },
          // Wrapper-only user message strips to empty and must not set last_user_at_ms
          { id: "empty-u", session_id: "s-assistant-only", source: "alma", role: "user", content: "<system-reminder>ignore</system-reminder>", created_at_ms: t3 },
          // Normal user + newer assistant message
          { id: "u1", session_id: "s-user", source: "alma", role: "user", content: "First user question about SQLite", created_at_ms: t2 },
          { id: "a2", session_id: "s-user", source: "alma", role: "assistant", content: "Assistant answer", created_at_ms: t3 },
        ],
      });

      const assistantRow = db.prepare("SELECT last_user_at_ms FROM sessions WHERE id = ?").get("s-assistant-only");
      assert.equal(assistantRow.last_user_at_ms, null);

      const userRow1 = db.prepare("SELECT last_user_at_ms FROM sessions WHERE id = ?").get("s-user");
      assert.equal(userRow1.last_user_at_ms, t2);

      // Out-of-order older user message must not regress last_user_at_ms; duplicate id is idempotent
      ingestBatch(db, {
        sessions: [],
        messages: [
          { id: "u0-older", session_id: "s-user", source: "alma", role: "user", content: "Older backfilled user prompt", created_at_ms: t1 },
          { id: "u1", session_id: "s-user", source: "alma", role: "user", content: "Duplicate message id", created_at_ms: t4 },
        ],
      });
      const userRow2 = db.prepare("SELECT last_user_at_ms FROM sessions WHERE id = ?").get("s-user");
      assert.equal(userRow2.last_user_at_ms, t2);

      // Newer user message advances last_user_at_ms
      ingestBatch(db, {
        sessions: [],
        messages: [
          { id: "u2-newer", session_id: "s-user", source: "alma", role: "user", content: "Follow-up user question", created_at_ms: t4 },
        ],
      });
      const userRow3 = db.prepare("SELECT last_user_at_ms FROM sessions WHERE id = ?").get("s-user");
      assert.equal(userRow3.last_user_at_ms, t4);

      // Verify EXPLAIN QUERY PLAN uses idx_sessions_last_user_ms with no messages scan and no temp B-tree
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, source, title, project,
                  last_user_at_ms AS last_user_ms
           FROM sessions
           WHERE last_user_at_ms IS NOT NULL
           ORDER BY last_user_at_ms DESC
           LIMIT ?`,
        )
        .all(120);
      const details = plan.map((row) => String(row.detail || "")).join(" | ");
      assert.match(details, /idx_sessions_last_user_ms/);
      assert.doesNotMatch(details, /\bmessages\b/i);
      assert.doesNotMatch(details, /USE TEMP B-TREE FOR ORDER BY/i);
    } finally {
      db.close();
    }

    // Verify assistant-only session is excluded from recentUserConversations
    const store = createStoreApi(cfg);
    const recent = store.recentUserConversations({ limit: 20 });
    assert.deepEqual(recent.map((c) => c.session_id), ["s-user"]);
    assert.equal(recent[0].last_user_ms, Date.parse("2026-12-20T11:00:00.000Z"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAlma separates parseErrors from skippedRows and caps errorSamples at 10 entries", () => {
  const { root, cfg } = makeFixture();
  try {
    const almaDb = new DatabaseSync(cfg.sources.alma.dbPath);
    const insMsg = almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)");
    const baseMs = Date.parse("2026-12-23T06:00:00.000Z");

    // 15 malformed JSON rows (should increment parseErrors by 15, cap errorSamples at 10)
    for (let i = 0; i < 15; i += 1) {
      insMsg.run(`bad-json-${i}`, "t1", `{"role":"user", broken ${i}`, baseMs + i * 1000);
    }
    // 3 expected non-message rows (system role, non-object JSON, empty content)
    insMsg.run("skip-system", "t1", JSON.stringify({ role: "system", content: "system prompt" }), baseMs + 20_000);
    insMsg.run("skip-primitive", "t1", JSON.stringify("just a string"), baseMs + 21_000);
    insMsg.run(
      "skip-empty",
      "t1",
      JSON.stringify({ role: "user", content: "<system-reminder>only noise</system-reminder>" }),
      baseMs + 22_000,
    );
    // 1 additional valid row after the corrupt rows
    insMsg.run(
      "valid-after-bad",
      "t1",
      JSON.stringify({ role: "user", content: "Valid message after corrupt rows" }),
      baseMs + 23_000,
    );
    almaDb.close();

    const res = collectAlma(cfg);
    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    assert.equal(res.error, null);
    assert.equal(res.messagesInserted, 3); // 2 fixture messages + 1 new valid message
    assert.equal(res.parseErrors, 15);
    assert.equal(res.skippedRows, 3);
    assert.equal(res.errorSamples.length, 10);
    assert.equal(res.errorSamples[0].type, "parse_error");
    assert.equal(res.errorSamples[0].id, "bad-json-0");
    assert.equal(res.errorSamples[0].threadId, "t1");
    assert.ok(res.errorSamples[0].error.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAntigravity reports parseErrors and ioErrors with bounded samples and preserves offset on IO failures", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-corrupt", "conv-read-err", "conv-stat-err"]);
  const readErrPath = transcriptPaths["conv-read-err"];
  const statErrLogsDir = path.dirname(transcriptPaths["conv-stat-err"]);
  try {
    // 1. Seed conv-corrupt with 15 malformed JSONL lines + 1 valid line
    const corruptLines = [];
    for (let i = 0; i < 15; i += 1) {
      corruptLines.push(`{malformed-json-line-${i}`);
    }
    corruptLines.push(
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-23T07:00:00.000Z",
        content: "Valid line alongside malformed JSONL",
      }),
    );
    fs.writeFileSync(transcriptPaths["conv-corrupt"], `${corruptLines.join("\n")}\n`);

    // 2. Seed conv-read-err and conv-stat-err with valid initial lines so both get saved offsets
    const initLine = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-23T07:01:00.000Z",
      content: "Initial readable turn",
    }) + "\n";
    fs.writeFileSync(readErrPath, initLine);
    fs.writeFileSync(transcriptPaths["conv-stat-err"], initLine);

    const r1 = collectAntigravity(cfg);
    assert.equal(r1.ok, true);
    assert.equal(r1.parseErrors, 15);
    assert.equal(r1.ioErrors, 0);
    assert.equal(r1.errorSamples.length, 10);
    assert.equal(r1.errorSamples[0].type, "parse_error");
    assert.equal(r1.errorSamples[0].convId, "conv-corrupt");
    assert.equal(r1.messagesInserted, 3);

    const cursorBeforeIoErr = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    const expectedReadErrOffset = cursorBeforeIoErr["conv-read-err"].offset;
    const expectedStatErrOffset = cursorBeforeIoErr["conv-stat-err"].offset;

    // 3. Append new data to conv-read-err then make it unreadable (readRangeSync EACCES),
    //    and remove execute permission on conv-stat-err/logs (statSync EACCES)
    const followUpLine = JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      created_at: "2026-12-23T07:02:00.000Z",
      content: "Follow-up after temporary IO error",
    }) + "\n";
    fs.appendFileSync(readErrPath, followUpLine);
    fs.chmodSync(readErrPath, 0o000);
    fs.chmodSync(statErrLogsDir, 0o000);

    const r2 = collectAntigravity(cfg);
    assert.equal(r2.ok, true);
    assert.equal(r2.ioErrors, 2);
    assert.equal(r2.parseErrors, 0);
    assert.equal(r2.errorSamples.length, 2);
    assert.deepEqual(
      r2.errorSamples.map((s) => s.op).sort(),
      ["read", "stat"],
    );

    // Offsets must remain unadvanced after IO errors
    const cursorAfterIoErr = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cursorAfterIoErr["conv-read-err"].offset, expectedReadErrOffset);
    assert.equal(cursorAfterIoErr["conv-stat-err"].offset, expectedStatErrOffset);

    // Restore permissions and verify conv-read-err resumes from preserved offset without losing the follow-up turn
    fs.chmodSync(readErrPath, 0o600);
    fs.chmodSync(statErrLogsDir, 0o700);

    const r3 = collectAntigravity(cfg);
    assert.equal(r3.ok, true);
    assert.equal(r3.ioErrors, 0);
    assert.equal(r3.messagesInserted, 1);
    const store = createStoreApi(cfg);
    const hits = store.search({ query: "Follow-up after temporary IO error" });
    assert.equal(hits.length, 1);
  } finally {
    try { fs.chmodSync(readErrPath, 0o600); } catch {}
    try { fs.chmodSync(statErrLogsDir, 0o700); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stripSystemWrappers scopes <USER_REQUEST> extraction to Antigravity user inputs across collectors and stores", () => {
  const sample = "Before context <USER_REQUEST>\ninner prompt\n</USER_REQUEST> after context";

  // Single-arg call stays backward-compatible
  assert.equal(stripSystemWrappers(sample), "inner prompt");
  // Explicit extractUserRequest override
  assert.equal(stripSystemWrappers(sample, { extractUserRequest: true }), "inner prompt");
  assert.equal(stripSystemWrappers(sample, { extractUserRequest: false }), sample);
  // Scoped by { source, role }
  assert.equal(stripSystemWrappers(sample, { source: "antigravity", role: "user" }), "inner prompt");
  assert.equal(stripSystemWrappers(sample, { source: "antigravity", role: "assistant" }), sample);
  assert.equal(stripSystemWrappers(sample, { source: "alma", role: "user" }), sample);
  assert.equal(stripSystemWrappers(sample, { source: "alma", role: "assistant" }), sample);
  assert.equal(stripSystemWrappers(sample, { source: "obelisk:pi", role: "user" }), sample);
  assert.equal(stripSystemWrappers(sample, { source: "obelisk:claude", role: "assistant" }), sample);

  // Other wrappers are still stripped even when <USER_REQUEST> extraction is disabled
  assert.equal(
    stripSystemWrappers("Explain <USER_REQUEST>tag</USER_REQUEST> <system-reminder>drop</system-reminder> clearly", {
      source: "alma",
      role: "assistant",
    }),
    "Explain <USER_REQUEST>tag</USER_REQUEST>  clearly",
  );

  // End-to-end across Alma, Antigravity USER_INPUT vs PLANNER_RESPONSE, Obelisk, and explicit memories
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-scoped-clean-"));
  try {
    const almaDbPath = path.join(root, "alma.db");
    const obeliskDbPath = path.join(root, "obelisk.db");
    const brainDir = path.join(root, "brain");
    const convLogs = path.join(brainDir, "conv-scoped", ".system_generated", "logs");
    fs.mkdirSync(convLogs, { recursive: true });

    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at INTEGER);
    `);
    const tMs = Date.parse("2026-12-23T08:00:00.000Z");
    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run("t-tags", "Prompt Tag Discussion", tMs, tMs + 2000);
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m-u",
      "t-tags",
      JSON.stringify({ role: "user", content: "Alma user discussing <USER_REQUEST>demo</USER_REQUEST> syntax" }),
      tMs,
    );
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m-a",
      "t-tags",
      JSON.stringify({ role: "assistant", content: "Alma reply explaining <USER_REQUEST>demo</USER_REQUEST> behavior" }),
      tMs + 1000,
    );
    almaDb.close();

    fs.writeFileSync(
      path.join(convLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-23T08:01:00.000Z",
          content: "system preamble <USER_REQUEST>\nActual Antigravity user prompt\n</USER_REQUEST> trailing metadata",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-23T08:01:10.000Z",
          content: "Planner explaining <USER_REQUEST>wrapper</USER_REQUEST> without losing context",
        }),
      ].join("\n") + "\n",
    );

    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
    `);
    obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "pi:s-tags",
      "pi",
      "Obelisk Tag Session",
      "/repo",
      "2026-12-23T08:02:00.000Z",
      "2026-12-23T08:02:10.000Z",
      2,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-u",
      "pi:s-tags",
      "user",
      "Obelisk user quoting <USER_REQUEST>example</USER_REQUEST> end",
      "2026-12-23T08:02:00.000Z",
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-a",
      "pi:s-tags",
      "assistant",
      "Obelisk assistant quoting <USER_REQUEST>example</USER_REQUEST> end",
      "2026-12-23T08:02:10.000Z",
    );
    obDb.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');");
    obDb.close();

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        antigravity: { enable: true, brainDir },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    const collected = collectAll(cfg);
    assert.equal(collected.alma.ok, true);
    assert.equal(collected.antigravity.ok, true);

    const store = createStoreApi(cfg);
    const almaTurns = store.turns("alma:t-tags").messages;
    assert.equal(almaTurns[0].content, "Alma user discussing <USER_REQUEST>demo</USER_REQUEST> syntax");
    assert.equal(almaTurns[1].content, "Alma reply explaining <USER_REQUEST>demo</USER_REQUEST> behavior");

    const agyTurns = store.turns("agy:conv-scoped").messages;
    assert.equal(agyTurns[0].content, "Actual Antigravity user prompt");
    assert.equal(agyTurns[1].content, "Planner explaining <USER_REQUEST>wrapper</USER_REQUEST> without losing context");

    const obTurns = store.turns("pi:s-tags").messages;
    assert.equal(obTurns[0].content, "Obelisk user quoting <USER_REQUEST>example</USER_REQUEST> end");
    assert.equal(obTurns[1].content, "Obelisk assistant quoting <USER_REQUEST>example</USER_REQUEST> end");

    // Recent user conversations also preserve full text for Alma/Obelisk and extracted text for Antigravity
    const recent = buildRecentConversations(cfg);
    assert.match(recent.markdown, /Alma user discussing <USER_REQUEST>demo<\/USER_REQUEST> syntax/);
    assert.match(recent.markdown, /Obelisk user quoting <USER_REQUEST>example<\/USER_REQUEST> end/);
    assert.match(recent.markdown, /Actual Antigravity user prompt/);
    assert.doesNotMatch(recent.markdown, /system preamble|trailing metadata/);

    // Explicit memories also preserve text around <USER_REQUEST>
    const saved = store.saveExplicit({
      content: "Note: keep <USER_REQUEST>examples</USER_REQUEST> intact",
      category: "convention",
    });
    assert.equal(saved.content, "Note: keep <USER_REQUEST>examples</USER_REQUEST> intact");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stripPrivateTags and stripSystemWrappers remove single-line, multiline, case-variant, nested, unclosed, and multiple blocks safely", () => {
  assert.equal(utils.stripPrivateTags, messageClean.stripPrivateTags);

  // Single-line and surrounding text preserved
  assert.equal(
    stripSystemWrappers("Before <private>sk-secret-123</private> after"),
    "Before  after",
  );

  // Multiline & case-variant
  assert.equal(
    stripSystemWrappers("Keep top\n<PrIvAtE>\nline 1\nAPI_KEY=abc\n</PRIVATE>\nKeep bottom"),
    "Keep top\n\nKeep bottom",
  );

  // Multiple blocks
  assert.equal(
    stripSystemWrappers("A <private>one</private> B <PRIVATE>two</PRIVATE> C"),
    "A  B  C",
  );

  // Nested <private> blocks (outer text after inner close must NOT leak)
  assert.equal(
    stripSystemWrappers("start <private>outer <private>inner</private> still-secret</private> end"),
    "start  end",
  );

  // Unclosed <private> redacts to EOF safely
  assert.equal(
    stripSystemWrappers("visible prefix <private>unclosed secret token"),
    "visible prefix",
  );

  // Self-closing <private/> does not swallow following text
  assert.equal(
    stripSystemWrappers("hello <private/> world"),
    "hello  world",
  );

  // Stray </private> stripped without swallowing text
  assert.equal(
    stripSystemWrappers("hello </private> world"),
    "hello  world",
  );

  // Non-private tags with 'private' prefix are untouched
  assert.equal(
    stripSystemWrappers("keep <private_key>val</private_key> intact"),
    "keep <private_key>val</private_key> intact",
  );

  // Private-only message becomes empty
  assert.equal(stripSystemWrappers("  <private>only secret</private>  "), "");

  // Opt-out via { stripPrivateTags: false }
  assert.equal(
    stripSystemWrappers("Keep <private>raw</private> text", { stripPrivateTags: false }),
    "Keep <private>raw</private> text",
  );

  // Adversarial unclosed '<private ' input runs in O(n) linear time without backtracking
  const adversarial = `${"<private ".repeat(20_000)}tail`;
  const t0 = Date.now();
  const out = stripPrivateTags(adversarial);
  const elapsedMs = Date.now() - t0;
  assert.equal(out, adversarial);
  assert.ok(elapsedMs < 200, `Expected linear-time stripping, took ${elapsedMs}ms`);
});

test("Collectors drop private-only messages from archive.sqlite/FTS5 and skip excluded project sessions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-privacy-collect-"));
  try {
    const almaDir = path.join(root, "alma");
    const brainDir = path.join(root, "agy", "brain");
    const dataDir = path.join(root, "state");
    const secretProject = path.join(root, "secret-client");
    const publicProject = path.join(root, "public-app");
    fs.mkdirSync(almaDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, "conv-private-only", ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brainDir, "conv-mixed", ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brainDir, "conv-excluded", ".system_generated", "logs"), { recursive: true });

    const now = "2026-12-23T10:00:00.000Z";
    const almaDbPath = path.join(almaDir, "chat_threads.db");
    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, project_path TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);
    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?)").run(
      "t-private-only", "Private Thread", publicProject, now, now,
    );
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m-priv",
      "t-private-only",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "<private>top-secret-password-999</private>" }] }),
      now,
    );
    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?)").run(
      "t-mixed", "Mixed <private>hidden-title</private> Thread", publicProject, now, now,
    );
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m-mixed",
      "t-mixed",
      JSON.stringify({
        role: "user",
        parts: [{ type: "text", text: "Public question <private>alma-secret-token</private> about NixOS" }],
      }),
      now,
    );
    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?)").run(
      "t-excluded", "Confidential Alma Thread", secretProject, now, now,
    );
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m-excl",
      "t-excluded",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "Confidential roadmap discussion" }] }),
      now,
    );
    almaDb.close();

    // Antigravity: private-only conversation
    fs.writeFileSync(
      path.join(brainDir, "conv-private-only", ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        content: "<USER_REQUEST>\n<private>agy-only-secret-777</private>\n</USER_REQUEST>",
      })}\n`,
    );

    // Antigravity: mixed conversation
    fs.writeFileSync(
      path.join(brainDir, "conv-mixed", ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        project_path: publicProject,
        content: "<USER_REQUEST>\nDeploy public service <private>agy-inline-secret</private> cleanly\n</USER_REQUEST>",
      })}\n`,
    );

    // Antigravity: excluded project conversation
    const excludedTranscript = path.join(brainDir, "conv-excluded", ".system_generated", "logs", "transcript.jsonl");
    fs.writeFileSync(
      excludedTranscript,
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        cwd: path.join(secretProject, "subpkg"),
        content: "<USER_REQUEST>\nExcluded project secret prompt\n</USER_REQUEST>",
      })}\n`,
    );

    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      privacy: {
        stripPrivateTags: true,
        excludedProjects: [secretProject],
      },
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        obelisk: { enable: false, dbPath: path.join(root, "no-obelisk.sqlite") },
        antigravity: { enable: true, brainDir },
      },
    });

    collectAll(cfg);

    // Verify incremental append on excluded Antigravity conversation is also skipped
    fs.appendFileSync(
      excludedTranscript,
      `${JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-23T10:05:00.000Z",
        content: "<USER_REQUEST>\nFollow-up in excluded project\n</USER_REQUEST>",
      })}\n`,
    );
    collectAntigravity(cfg);

    withArchiveDb(cfg.archiveDbPath, (db) => {
      const sessionIds = db.prepare("SELECT id, title FROM sessions ORDER BY id").all();
      assert.deepEqual(
        sessionIds.map((s) => s.id),
        ["agy:conv-mixed", "alma:t-mixed"],
      );
      const almaSess = sessionIds.find((s) => s.id === "alma:t-mixed");
      assert.ok(!almaSess.title.includes("hidden-title"));

      const msgs = db.prepare("SELECT id, content FROM messages ORDER BY id").all();
      assert.equal(msgs.length, 2);
      for (const m of msgs) {
        assert.ok(!m.content.includes("secret"));
        assert.ok(!m.content.includes("Confidential"));
      }

      // FTS5 must not contain any redacted or excluded terms
      const ftsHits = db
        .prepare(
          `SELECT m.id AS message_id
           FROM messages_fts
           JOIN messages m ON m.rowid = messages_fts.rowid
           WHERE messages_fts MATCH 'secret OR Confidential OR password'`,
        )
        .all();
      assert.equal(ftsHits.length, 0);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAlma fingerprints DB and -wal stats to skip unchanged runs, detect WAL/checkpoint/symlink changes, upgrade legacy cursors, and honor full rescans", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-alma-fp-"));

  const installMetaWriteTracker = (archiveDbPath) =>
    withArchiveDb(archiveDbPath, (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS test_meta_writes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          meta_key TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS trg_test_meta_insert
        AFTER INSERT ON ingest_meta
        BEGIN
          INSERT INTO test_meta_writes (meta_key) VALUES (NEW.key);
        END;
      `);
    });

  const countCursorWrites = (archiveDbPath) =>
    withArchiveDb(archiveDbPath, (db) =>
      Number(db.prepare("SELECT COUNT(*) AS c FROM test_meta_writes WHERE meta_key = 'cursor:alma'").get().c),
    );

  const makeAlmaCfg = (name, dbPath) =>
    loadConfig({
      dataDir: path.join(root, `state-${name}`),
      sources: {
        alma: { enable: true, dbPath },
        obelisk: { enable: false, dbPath: path.join(root, "missing.sqlite") },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });

  const initAlmaSchema = (db) => {
    db.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);
  };

  let walWriter = null;
  let symWriter = null;
  let lockedDbPath = null;

  try {
    // 1. Unchanged DB skip + zero setMeta writes + legacy cursor upgrade + full: true rescan
    const basicDbPath = path.join(root, "basic.db");
    const basicDb = new DatabaseSync(basicDbPath);
    initAlmaSchema(basicDb);
    basicDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run(
      "t1",
      "Fingerprint Thread",
      "2026-12-23T01:00:00.000Z",
      "2026-12-23T01:02:00.000Z",
    );
    basicDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m1",
      "t1",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "first fingerprint message" }] }),
      "2026-12-23T01:00:00.000Z",
    );
    basicDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "m2",
      "t1",
      JSON.stringify({ role: "assistant", parts: [{ type: "text", text: "second fingerprint message" }] }),
      "2026-12-23T01:01:00.000Z",
    );
    basicDb.close();

    const basicCfg = makeAlmaCfg("basic", basicDbPath);
    const first = collectAlma(basicCfg);
    assert.equal(first.ok, true);
    assert.equal(first.skipped, false);
    assert.equal(first.messagesInserted, 2);

    const storedAfterFirst = withArchiveDb(basicCfg.archiveDbPath, (db) => getMeta(db, "cursor:alma"));
    assert.equal(storedAfterFirst.id, "m2");
    assert.equal(storedAfterFirst.created_at, "2026-12-23T01:01:00.000Z");
    assert.equal(typeof storedAfterFirst.dbStat?.ino, "number");
    assert.equal(typeof storedAfterFirst.dbStat?.size, "number");
    assert.equal(typeof storedAfterFirst.dbStat?.mtimeMs, "number");
    assert.equal(storedAfterFirst.walStat, null);

    installMetaWriteTracker(basicCfg.archiveDbPath);

    // Make DB unreadable (chmod does not alter mtimeMs/size/ino) when non-root to prove withReadonlyDb is skipped
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      fs.chmodSync(basicDbPath, 0o000);
      lockedDbPath = basicDbPath;
    }
    const unchanged = collectAlma(basicCfg);
    if (lockedDbPath) {
      fs.chmodSync(lockedDbPath, 0o600);
      lockedDbPath = null;
    }
    assert.deepEqual(unchanged, {
      ok: true,
      skipped: false,
      error: null,
      sessionsUpserted: 0,
      messagesInserted: 0,
      parseErrors: 0,
      skippedRows: 0,
      errorSamples: [],
    });
    assert.equal(countCursorWrites(basicCfg.archiveDbPath), 0);

    // 2. Legacy { created_at, id } cursor upgrade: falls through once, upgrades in place, then skips
    withArchiveDb(basicCfg.archiveDbPath, (db) => {
      setMeta(db, "cursor:alma", { created_at: "2026-12-23T01:01:00.000Z", id: "m2" });
    });
    const writesAfterLegacySeed = countCursorWrites(basicCfg.archiveDbPath);

    const legacyUpgradeRes = collectAlma(basicCfg);
    assert.equal(legacyUpgradeRes.ok, true);
    assert.equal(legacyUpgradeRes.skipped, false);
    assert.equal(legacyUpgradeRes.messagesInserted, 0);
    assert.equal(countCursorWrites(basicCfg.archiveDbPath), writesAfterLegacySeed + 1);

    const upgradedCursor = withArchiveDb(basicCfg.archiveDbPath, (db) => getMeta(db, "cursor:alma"));
    assert.equal(upgradedCursor.id, "m2");
    assert.equal(upgradedCursor.created_at, "2026-12-23T01:01:00.000Z");
    assert.ok(upgradedCursor.dbStat && typeof upgradedCursor.dbStat.ino === "number");
    assert.equal(upgradedCursor.walStat, null);

    const postUpgradeSkip = collectAlma(basicCfg);
    assert.equal(postUpgradeSkip.messagesInserted, 0);
    assert.equal(countCursorWrites(basicCfg.archiveDbPath), writesAfterLegacySeed + 1);

    // 3. full: true rescan bypasses fingerprint short-circuit and re-ingests missing archive rows
    withArchiveDb(basicCfg.archiveDbPath, (db) => {
      db.prepare("DELETE FROM messages WHERE id = 'alma:m2'").run();
    });
    const writesBeforeFull = countCursorWrites(basicCfg.archiveDbPath);
    const fullRes = collectAlma(basicCfg, { full: true });
    assert.equal(fullRes.ok, true);
    assert.equal(fullRes.skipped, false);
    assert.equal(fullRes.messagesInserted, 1);
    assert.equal(countCursorWrites(basicCfg.archiveDbPath), writesBeforeFull + 1);

    const postFullSkip = collectAlma(basicCfg);
    assert.equal(postFullSkip.messagesInserted, 0);
    assert.equal(countCursorWrites(basicCfg.archiveDbPath), writesBeforeFull + 1);

    // 4. WAL mode: detect -wal mutation without main DB change, then detect WAL removal after checkpoint
    const walDbPath = path.join(root, "wal.db");
    walWriter = new DatabaseSync(walDbPath);
    walWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    initAlmaSchema(walWriter);
    walWriter.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run(
      "tw1",
      "WAL Thread",
      "2026-12-23T02:00:00.000Z",
      "2026-12-23T02:00:00.000Z",
    );
    walWriter.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "mw1",
      "tw1",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "wal initial message" }] }),
      "2026-12-23T02:00:00.000Z",
    );

    const walCfg = makeAlmaCfg("wal", walDbPath);
    const walFirst = collectAlma(walCfg);
    assert.equal(walFirst.messagesInserted, 1);
    installMetaWriteTracker(walCfg.archiveDbPath);

    const walCursor1 = withArchiveDb(walCfg.archiveDbPath, (db) => getMeta(db, "cursor:alma"));
    assert.ok(walCursor1.walStat && typeof walCursor1.walStat.size === "number");

    // Unchanged WAL run skips with zero writes
    const walUnchanged = collectAlma(walCfg);
    assert.equal(walUnchanged.messagesInserted, 0);
    assert.equal(countCursorWrites(walCfg.archiveDbPath), 0);

    // Mutate only -wal (no checkpoint)
    const mainStatBeforeWalWrite = fs.statSync(walDbPath);
    walWriter.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "mw2",
      "tw1",
      JSON.stringify({ role: "assistant", parts: [{ type: "text", text: "wal appended message" }] }),
      "2026-12-23T02:05:00.000Z",
    );
    const mainStatAfterWalWrite = fs.statSync(walDbPath);
    assert.equal(mainStatAfterWalWrite.size, mainStatBeforeWalWrite.size);
    assert.equal(mainStatAfterWalWrite.mtimeMs, mainStatBeforeWalWrite.mtimeMs);

    const walSecond = collectAlma(walCfg);
    assert.equal(walSecond.messagesInserted, 1);
    assert.equal(countCursorWrites(walCfg.archiveDbPath), 1);

    // Unchanged after WAL ingest skips with zero writes
    const walSecondSkip = collectAlma(walCfg);
    assert.equal(walSecondSkip.messagesInserted, 0);
    assert.equal(countCursorWrites(walCfg.archiveDbPath), 1);

    // Checkpoint and remove -wal by switching back to DELETE mode and closing writer
    walWriter.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
    walWriter.close();
    walWriter = null;
    assert.equal(fs.existsSync(`${walDbPath}-wal`), false);

    const walAfterCheckpoint = collectAlma(walCfg);
    assert.equal(walAfterCheckpoint.messagesInserted, 0);
    assert.equal(countCursorWrites(walCfg.archiveDbPath), 2);
    const walCursorAfterCheckpoint = withArchiveDb(walCfg.archiveDbPath, (db) => getMeta(db, "cursor:alma"));
    assert.equal(walCursorAfterCheckpoint.id, "mw2");
    assert.equal(walCursorAfterCheckpoint.created_at, "2026-12-23T02:05:00.000Z");
    assert.equal(walCursorAfterCheckpoint.walStat, null);

    // Subsequent run skips with zero writes
    const walPostCheckpointSkip = collectAlma(walCfg);
    assert.equal(walPostCheckpointSkip.messagesInserted, 0);
    assert.equal(countCursorWrites(walCfg.archiveDbPath), 2);

    // 5. Empty database skip (optional created_at/id, zero setMeta writes on second run)
    const emptyDbPath = path.join(root, "empty.db");
    const emptyDb = new DatabaseSync(emptyDbPath);
    initAlmaSchema(emptyDb);
    emptyDb.close();

    const emptyCfg = makeAlmaCfg("empty", emptyDbPath);
    const emptyFirst = collectAlma(emptyCfg);
    assert.equal(emptyFirst.ok, true);
    assert.equal(emptyFirst.skipped, false);
    assert.equal(emptyFirst.messagesInserted, 0);

    const emptyCursor = withArchiveDb(emptyCfg.archiveDbPath, (db) => getMeta(db, "cursor:alma"));
    assert.equal(emptyCursor.created_at, undefined);
    assert.equal(emptyCursor.id, undefined);
    assert.ok(emptyCursor.dbStat && typeof emptyCursor.dbStat.ino === "number");
    assert.equal(emptyCursor.walStat, null);

    installMetaWriteTracker(emptyCfg.archiveDbPath);
    const emptySecond = collectAlma(emptyCfg);
    assert.equal(emptySecond.messagesInserted, 0);
    assert.equal(countCursorWrites(emptyCfg.archiveDbPath), 0);

    // 6. Symlinked database path resolves realpath for both DB and -wal and detects repointing
    const realDir = path.join(root, "real-alma");
    const linkDir = path.join(root, "link-alma");
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(linkDir, { recursive: true });

    const realDbPath1 = path.join(realDir, "chat_threads_1.db");
    symWriter = new DatabaseSync(realDbPath1);
    symWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    initAlmaSchema(symWriter);
    symWriter.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run(
      "ts1",
      "Symlink Thread",
      "2026-12-23T03:00:00.000Z",
      "2026-12-23T03:00:00.000Z",
    );
    symWriter.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "ms1",
      "ts1",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "symlink initial message" }] }),
      "2026-12-23T03:00:00.000Z",
    );

    const symlinkDbPath = path.join(linkDir, "chat_threads.db");
    fs.symlinkSync(realDbPath1, symlinkDbPath);

    const symCfg = makeAlmaCfg("symlink", symlinkDbPath);
    const symFirst = collectAlma(symCfg);
    assert.equal(symFirst.messagesInserted, 1);
    installMetaWriteTracker(symCfg.archiveDbPath);

    // Unchanged symlinked DB skips
    const symSkip = collectAlma(symCfg);
    assert.equal(symSkip.messagesInserted, 0);
    assert.equal(countCursorWrites(symCfg.archiveDbPath), 0);

    // WAL mutation on real target is detected through symlink
    symWriter.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "ms2",
      "ts1",
      JSON.stringify({ role: "assistant", parts: [{ type: "text", text: "symlink wal message" }] }),
      "2026-12-23T03:05:00.000Z",
    );
    const symWalRes = collectAlma(symCfg);
    assert.equal(symWalRes.messagesInserted, 1);
    assert.equal(countCursorWrites(symCfg.archiveDbPath), 1);

    symWriter.close();
    symWriter = null;

    // Repoint symlink to a different DB file with a newer message
    const realDbPath2 = path.join(realDir, "chat_threads_2.db");
    const realDb2 = new DatabaseSync(realDbPath2);
    initAlmaSchema(realDb2);
    realDb2.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run(
      "ts2",
      "Symlink Repointed",
      "2026-12-23T04:00:00.000Z",
      "2026-12-23T04:00:00.000Z",
    );
    realDb2.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "ms3",
      "ts2",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "repointed symlink message" }] }),
      "2026-12-23T04:00:00.000Z",
    );
    realDb2.close();

    fs.unlinkSync(symlinkDbPath);
    fs.symlinkSync(realDbPath2, symlinkDbPath);

    const symRepointRes = collectAlma(symCfg);
    assert.equal(symRepointRes.messagesInserted, 1);
    assert.equal(countCursorWrites(symCfg.archiveDbPath), 2);
  } finally {
    if (lockedDbPath && fs.existsSync(lockedDbPath)) {
      fs.chmodSync(lockedDbPath, 0o600);
    }
    if (walWriter) try { walWriter.close(); } catch {}
    if (symWriter) try { symWriter.close(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fast-path message cleaning preserves exact equivalence across wrapper, private-tag, memory-marker, and coding edge cases", () => {
  const referenceStripMemoryMarkers = (raw) => {
    let text = String(raw ?? "");
    if (!text) return "";
    let prev;
    do {
      prev = text;
      text = text.replace(/<!--\s*agent-memory\s*:\s*(?:begin|end)\s*-->/gi, "");
    } while (text !== prev);
    return text;
  };

  const referenceStripSystemWrappers = (raw, options) => {
    const shouldStripPrivate = options?.stripPrivateTags !== false;
    let text = String(raw ?? "");
    if (!text) return "";
    const shouldExtract =
      !options || typeof options !== "object"
        ? true
        : typeof options.extractUserRequest === "boolean"
          ? options.extractUserRequest
          : "source" in options || "role" in options
            ? options.source === "antigravity" && options.role === "user"
            : true;
    if (shouldExtract) {
      const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
      if (userReq) text = userReq[1];
    }
    if (shouldStripPrivate) {
      text = stripPrivateTags(text);
    }
    text = text
      .replace(/<!--\s*agent-memory\s*:\s*begin\s*-->[\s\S]*?<!--\s*agent-memory\s*:\s*end\s*-->/gi, "")
      .replace(/<recalled_memory>[\s\S]*?<\/recalled_memory>/gi, "")
      .replace(/<memory_blocks>[\s\S]*?<\/memory_blocks>/gi, "")
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
      .replace(/<paseo-message\b[^>]*>[\s\S]*?<\/paseo-message>/gi, "")
      .replace(/<paseo-message\b[^>]*\/?>/gi, "")
      .replace(/<context_from_earlier_conversation>[\s\S]*?<\/context_from_earlier_conversation>/gi, "")
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "");
    return referenceStripMemoryMarkers(text).trim();
  };

  const cases = [
    ["", undefined],
    [null, undefined],
    ["  plain user prompt without tags  ", undefined],
    ["  if (a < b && c > d) return Map<string, Array<number>>;  ", undefined],
    ["  const el = <div className='x'><span>hi</span></div>; <!-- normal comment -->  ", undefined],
    ["<!-- magpie:begin -->\n- keep me\n<!-- magpie:end -->", undefined],
    ["hello <paseo-message kind=\"x\" /> world", undefined],
    ["hello <PASEO-MESSAGE id=\"1\">body</PASEO-MESSAGE> world", undefined],
    ["<system-reminder>noise</system-reminder>", undefined],
    ["prefix <USER_REQUEST>\n  real prompt\n</USER_REQUEST> suffix", undefined],
    ["prefix <user_request>\n  real prompt\n</user_request> suffix", { source: "antigravity", role: "user" }],
    ["prefix <USER_REQUEST>\n  real prompt\n</USER_REQUEST> suffix", { source: "alma", role: "user" }],
    ["keep <!-- agent-memory:begin -->injected<!-- agent-memory:end --> this", undefined],
    ["<!-<!-- agent-memory:end -->- agent-memory:end -->safe", undefined],
    ["a <recalled_memory>old</recalled_memory> b <MEMORY_BLOCKS>blk</MEMORY_BLOCKS> c", undefined],
    ["a <context_from_earlier_conversation>ctx</context_from_earlier_conversation> b", undefined],
    ["a <ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA> <USER_SETTINGS_CHANGE>cfg</USER_SETTINGS_CHANGE> <SYSTEM_MESSAGE>sys</SYSTEM_MESSAGE> b", undefined],
    ["Before <private>sk-secret-123</private> after", undefined],
    ["Keep top\n<PrIvAtE>\nline 1\nAPI_KEY=abc\n</PRIVATE>\nKeep bottom", undefined],
    ["A <private>one</private> B <PRIVATE>two</PRIVATE> C", undefined],
    ["start <private>outer <private>inner</private> still-secret</private> end", undefined],
    ["visible prefix <private>unclosed secret token", undefined],
    ["hello <private/> world", undefined],
    ["hello </private> world", undefined],
    ["hello </PRIVATE> world", undefined],
    ["keep <private_key>val</private_key> intact", undefined],
    ["Keep <private>raw</private> text", { stripPrivateTags: false }],
  ];

  for (const [input, opts] of cases) {
    assert.equal(
      stripSystemWrappers(input, opts),
      referenceStripSystemWrappers(input, opts),
      `stripSystemWrappers mismatch for input: ${JSON.stringify(input)}`,
    );
    assert.equal(
      stripMemoryMarkers(input),
      referenceStripMemoryMarkers(input),
      `stripMemoryMarkers mismatch for input: ${JSON.stringify(input)}`,
    );
  }

  // Direct stripPrivateTags fast-path preserves non-private angle brackets and strips stray/case-variant tags
  assert.equal(stripPrivateTags("if (a < b && c > d) return <div/>;"), "if (a < b && c > d) return <div/>;");
  assert.equal(stripPrivateTags("before </PRIVATE> after"), "before  after");
  assert.equal(stripPrivateTags("before <private>secret</private> after"), "before  after");
});

test("ingestBatch strips wrappers by default and skips re-cleaning only when alreadyCleaned is true", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-already-cleaned-"));
  try {
    const dbPath = path.join(root, "archive.sqlite");
    const db = openArchiveDb(dbPath);
    const ts = Date.parse("2026-12-20T00:00:00.000Z");
    const session = {
      id: "alma:test-ac",
      source: "alma",
      title: "Already Cleaned Test",
      created_at_ms: ts,
      updated_at_ms: ts,
    };

    // Default (alreadyCleaned omitted): strips wrappers and private tags
    ingestBatch(db, {
      sessions: [session],
      messages: [
        {
          id: "m-default",
          session_id: session.id,
          source: "alma",
          role: "user",
          content: "  keep <system-reminder>drop</system-reminder> <private>secret</private>  ",
          created_at_ms: ts,
        },
      ],
    });

    // Explicit alreadyCleaned: false: still strips wrappers
    ingestBatch(
      db,
      {
        sessions: [session],
        messages: [
          {
            id: "m-false",
            session_id: session.id,
            source: "alma",
            role: "user",
            content: "  keep <paseo-message kind=\"x\" /> end  ",
            created_at_ms: ts + 1000,
          },
        ],
      },
      { alreadyCleaned: false },
    );

    // Explicit alreadyCleaned: true: skips stripSystemWrappers, trims, and drops whitespace-only content
    const resTrue = ingestBatch(
      db,
      {
        sessions: [session],
        messages: [
          {
            id: "m-true",
            session_id: session.id,
            source: "alma",
            role: "user",
            content: "  literal <system-reminder>untouched</system-reminder>  ",
            created_at_ms: ts + 2000,
          },
          {
            id: "m-empty",
            session_id: session.id,
            source: "alma",
            role: "user",
            content: "   \n\t  ",
            created_at_ms: ts + 3000,
          },
        ],
      },
      { alreadyCleaned: true },
    );
    assert.equal(resTrue.messagesInserted, 1);

    const rows = db
      .prepare("SELECT id, content FROM messages ORDER BY turn_index ASC")
      .all()
      .map((r) => ({ id: r.id, content: r.content }));
    assert.deepEqual(rows, [
      { id: "m-default", content: "keep" },
      { id: "m-false", content: "keep  end" },
      { id: "m-true", content: "literal <system-reminder>untouched</system-reminder>" },
    ]);
    db.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAlma and collectAntigravity pass alreadyCleaned: true to ingestBatch and store cleaned content", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-collector-already-cleaned-"));
  try {
    const archiveDbPath = path.join(root, "state", "archive.sqlite");
    const almaDbPath = path.join(root, "alma.sqlite");
    const brainDir = path.join(root, "brain");
    const convDir = path.join(brainDir, "conv-1", ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });

    // Seed Alma SQLite DB
    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER, project_path TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at INTEGER);
    `);
    const ts = Date.parse("2026-12-21T00:00:00.000Z");
    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?)").run("t1", "Alma Clean", ts, ts, "/repo/alma");
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "am1",
      "t1",
      JSON.stringify({
        role: "user",
        content: "Alma prompt <system-reminder>drop</system-reminder> <private>secret</private> if (a < b)",
      }),
      ts,
    );
    almaDb.close();

    // Seed Antigravity transcript
    fs.writeFileSync(
      path.join(convDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: new Date(ts + 1000).toISOString(),
        content: "<USER_REQUEST>\nAgy prompt <private>top-secret</private> <paseo-message kind=\"a\" /> x < y\n</USER_REQUEST>",
      })}\n`,
      "utf8",
    );

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        antigravity: { enable: true, brainDir },
        obelisk: { enable: false },
      },
    });

    const almaOpts = [];
    const almaRes = collectAlma(cfg, {
      ingestBatchFn: (db, batch, opts) => {
        almaOpts.push(opts);
        return ingestBatch(db, batch, opts);
      },
    });
    assert.equal(almaRes.ok, true);
    assert.equal(almaRes.messagesInserted, 1);
    assert.equal(almaOpts.length, 1);
    assert.equal(almaOpts[0].alreadyCleaned, true);

    const agyOpts = [];
    const agyRes = collectAntigravity(cfg, {
      ingestBatchFn: (db, batch, opts) => {
        agyOpts.push(opts);
        return ingestBatch(db, batch, opts);
      },
    });
    assert.equal(agyRes.ok, true);
    assert.equal(agyRes.messagesInserted, 1);
    assert.equal(agyOpts.length, 1);
    assert.equal(agyOpts[0].alreadyCleaned, true);

    const archive = openArchiveDb(archiveDbPath);
    const stored = archive
      .prepare("SELECT id, content FROM messages ORDER BY created_at_ms ASC")
      .all()
      .map((r) => ({ id: r.id, content: r.content }));
    assert.deepEqual(stored, [
      { id: "alma:am1", content: "Alma prompt   if (a < b)" },
      { id: "agy:conv-1:0", content: "Agy prompt   x < y" },
    ]);
    archive.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Native Claude Code, Codex CLI, and Cursor collectors ingest fixtures, skip unchanged on re-run, and ingest deltas incrementally", () => {
  const root = makeTempDir("agent-memory-native-collectors-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, "claude-projects");
    const codexDir = path.join(root, "codex-sessions");
    const cursorDir = path.join(root, "cursor-user");

    // 1. Claude Code fixture (~/.claude/projects/<project>/<session>.jsonl)
    const claudeProjDir = path.join(claudeDir, "-home-dev-webapp");
    fs.mkdirSync(claudeProjDir, { recursive: true });
    const claudeFile = path.join(claudeProjDir, "claude-sess-1.jsonl");
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          uuid: "cu1",
          sessionId: "claude-sess-1",
          cwd: "/home/dev/webapp",
          timestamp: "2026-12-23T10:00:00.000Z",
          message: { role: "user", content: "Investigate Redis cluster failover timeout" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "ca1",
          sessionId: "claude-sess-1",
          cwd: "/home/dev/webapp",
          timestamp: "2026-12-23T10:01:00.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            content: [
              { type: "thinking", thinking: "hidden thought" },
              { type: "text", text: "Check cluster-node-timeout and replica failover settings." },
              { type: "tool_use", name: "Bash", input: { command: "redis-cli cluster info" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "cu-meta",
          isMeta: true,
          sessionId: "claude-sess-1",
          timestamp: "2026-12-23T10:01:30.000Z",
          message: { role: "user", content: "internal meta message" },
        }),
        "{ malformed json line",
      ].join("\n") + "\n",
    );

    // 2. Codex CLI fixture (~/.codex/sessions/2026/12/23/rollout-*.jsonl)
    const codexDayDir = path.join(codexDir, "2026", "12", "23");
    fs.mkdirSync(codexDayDir, { recursive: true });
    const codexFile = path.join(codexDayDir, "rollout-2026-12-23-codex-sess-1.jsonl");
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-23T11:00:00.000Z",
          payload: { id: "codex-sess-1", cwd: "/home/dev/cli-tool" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-12-23T11:00:05.000Z",
          payload: { cwd: "/home/dev/cli-tool", model: "gpt-5-codex" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-23T11:01:00.000Z",
          payload: {
            id: "x1",
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Add Prometheus metrics endpoint to Go service" }],
          },
        }),
        // Adjacent duplicate event_msg should be deduplicated cleanly
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-23T11:01:00.000Z",
          payload: { type: "user_message", message: "Add Prometheus metrics endpoint to Go service" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-23T11:02:00.000Z",
          payload: {
            id: "x2",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Expose /metrics with promhttp.Handler()." }],
          },
        }),
      ].join("\n") + "\n",
    );

    // 3. Cursor fixtures: globalStorage (cursorDiskKV with headers + bubbleId) and workspaceStorage (ItemTable + workspace.json)
    const globalStorageDir = path.join(cursorDir, "globalStorage");
    fs.mkdirSync(globalStorageDir, { recursive: true });
    const globalDbPath = path.join(globalStorageDir, "state.vscdb");
    const globalDb = new DatabaseSync(globalDbPath);
    globalDb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
    globalDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "composerData:comp-1",
        JSON.stringify({
          composerId: "comp-1",
          name: "SQLite WAL debugging",
          workspaceUri: "file:///home/dev/cursor-app",
          createdAt: "2026-12-23T12:00:00.000Z",
          lastUpdatedAt: "2026-12-23T12:02:00.000Z",
          fullConversationHeadersOnly: [
            { bubbleId: "b1", type: 1 },
            { bubbleId: "b2", type: 2 },
          ],
        }),
      );
    globalDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "bubbleId:comp-1:b1",
        JSON.stringify({
          type: 1,
          text: "Why is SQLite throwing SQLITE_BUSY during WAL checkpoint?",
          createdAt: "2026-12-23T12:00:00.000Z",
        }),
      );
    globalDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "bubbleId:comp-1:b2",
        JSON.stringify({
          type: 2,
          text: "Use busy_timeout or read-only snapshot fallback for concurrent readers.",
          modelInfo: { modelName: "claude-3.7-sonnet" },
          createdAt: "2026-12-23T12:02:00.000Z",
        }),
      );
    globalDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run("composerData:corrupt-row", "{not valid json");
    globalDb.close();

    const wsDir = path.join(cursorDir, "workspaceStorage", "ws-hash-1");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, "workspace.json"),
      JSON.stringify({ folder: "file:///home/dev/legacy-workspace" }),
    );
    const wsDbPath = path.join(wsDir, "state.vscdb");
    const wsDb = new DatabaseSync(wsDbPath);
    wsDb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);");
    wsDb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run(
        "workbench.panel.aichat.view.aichat.chatdata",
        JSON.stringify({
          tabs: [
            {
              tabId: "tab-1",
              chatTitle: "Nix flake devShell",
              lastSendTime: 1766494800000,
              bubbles: [
                { id: "tb1", type: "user", text: "Pin Node 24 in flake.nix devShell" },
                { id: "tb2", type: "ai", text: "Add pkgs.nodejs_24 to mkShell packages." },
              ],
            },
          ],
        }),
      );
    wsDb.close();

    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
        claude: { enable: true, projectsDir: claudeDir },
        codex: { enable: true, sessionsDir: codexDir },
        cursor: { enable: true, storageDir: cursorDir },
      },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: { enable: false },
      },
    });

    // Initial archive run
    const first = collectAll(cfg);
    assert.equal(first.claude.ok, true);
    assert.equal(first.claude.filesScanned, 1);
    assert.equal(first.claude.sessionsUpserted, 1);
    assert.equal(first.claude.messagesInserted, 2);
    assert.equal(first.claude.parseErrors, 1);
    assert.equal(first.claude.errorSamples.length, 1);

    assert.equal(first.codex.ok, true);
    assert.equal(first.codex.filesScanned, 1);
    assert.equal(first.codex.sessionsUpserted, 1);
    assert.equal(first.codex.messagesInserted, 2);

    assert.equal(first.cursor.ok, true);
    assert.equal(first.cursor.filesScanned, 2);
    assert.equal(first.cursor.sessionsUpserted, 2);
    assert.equal(first.cursor.messagesInserted, 4);
    assert.equal(first.cursor.parseErrors, 1);
    assert.equal(first.cursor.errorSamples.length, 1);

    // Verify normalized sessions, messages, project paths, and FTS5 search
    const store = createStoreApi(cfg);
    const sessions = store.sessions({ limit: 20 });
    assert.equal(sessions.length, 4);
    assert.equal(sessions.find((s) => s.id === "claude:claude-sess-1")?.project, "/home/dev/webapp");
    assert.equal(sessions.find((s) => s.id === "codex:codex-sess-1")?.project, "/home/dev/cli-tool");
    assert.equal(sessions.find((s) => s.id === "cursor:comp-1")?.project, "/home/dev/cursor-app");
    assert.equal(sessions.find((s) => s.id === "cursor:tab-1")?.project, "/home/dev/legacy-workspace");

    assert.ok(store.search({ query: "cluster-node-timeout", source: "claude" }).length >= 1);
    assert.ok(store.search({ query: "promhttp", source: "codex" }).length >= 1);
    assert.ok(store.search({ query: "SQLITE_BUSY", source: "cursor" }).length >= 1);

    // Idempotent second run: zero files scanned, zero messages inserted
    const second = collectAll(cfg);
    assert.equal(second.claude.filesScanned, 0);
    assert.equal(second.claude.messagesInserted, 0);
    assert.equal(second.codex.filesScanned, 0);
    assert.equal(second.codex.messagesInserted, 0);
    assert.equal(second.cursor.filesScanned, 0);
    assert.equal(second.cursor.messagesInserted, 0);

    // Incremental delta run: append 1 turn to Claude, 1 turn to Codex, and add 1 bubble to Cursor globalStorage
    fs.appendFileSync(
      claudeFile,
      JSON.stringify({
        type: "user",
        uuid: "cu2",
        sessionId: "claude-sess-1",
        cwd: "/home/dev/webapp",
        timestamp: "2026-12-23T10:05:00.000Z",
        message: { role: "user", content: "Follow-up: increase timeout to 15000ms" },
      }) + "\n",
    );
    fs.appendFileSync(
      codexFile,
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-23T11:05:00.000Z",
        payload: {
          id: "x3",
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Also add histogram buckets for latency" }],
        },
      }) + "\n",
    );
    const globalDb2 = new DatabaseSync(globalDbPath);
    globalDb2
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "bubbleId:comp-1:b3",
        JSON.stringify({
          type: 1,
          text: "Thanks, switching to snapshot fallback resolved SQLITE_BUSY.",
          createdAt: "2026-12-23T12:05:00.000Z",
        }),
      );
    globalDb2
      .prepare("UPDATE cursorDiskKV SET value = ? WHERE key = ?")
      .run(
        JSON.stringify({
          composerId: "comp-1",
          name: "SQLite WAL debugging",
          workspaceUri: "file:///home/dev/cursor-app",
          createdAt: "2026-12-23T12:00:00.000Z",
          lastUpdatedAt: "2026-12-23T12:05:00.000Z",
          fullConversationHeadersOnly: [
            { bubbleId: "b1", type: 1 },
            { bubbleId: "b2", type: 2 },
            { bubbleId: "b3", type: 1 },
          ],
        }),
        "composerData:comp-1",
      );
    globalDb2.close();

    const third = collectAll(cfg);
    assert.equal(third.claude.filesScanned, 1);
    assert.equal(third.claude.messagesInserted, 1);
    assert.equal(third.codex.filesScanned, 1);
    assert.equal(third.codex.messagesInserted, 1);
    // Only globalStorage/state.vscdb changed; workspaceStorage DB stayed unchanged!
    assert.equal(third.cursor.filesScanned, 1);
    assert.equal(third.cursor.messagesInserted, 1);

    // Verify no duplicate messages exist
    const overview = store.overview();
    assert.equal(overview.local.sessionCount, 4);
    assert.equal(overview.local.messageCount, 11);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Claude Code, Codex CLI, and Cursor collectors enforce stripPrivateTags and privacy.excludedProjects", () => {
  const root = makeTempDir("agent-memory-native-privacy-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, "claude");
    const codexDir = path.join(root, "codex");
    const cursorDir = path.join(root, "cursor");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(path.join(cursorDir, "globalStorage"), { recursive: true });

    // Allowed + private tag fixtures and excluded-project fixtures for all three sources
    fs.writeFileSync(
      path.join(claudeDir, "s-keep.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "s-keep",
        cwd: "/work/public-app",
        timestamp: "2026-12-23T10:00:00.000Z",
        message: { role: "user", content: "Public note <private>CLAUDE_SECRET_123</private> end" },
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(claudeDir, "s-drop.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "u2",
        sessionId: "s-drop",
        cwd: "/work/secret-corp/repo",
        timestamp: "2026-12-23T10:01:00.000Z",
        message: { role: "user", content: "Should be excluded by project" },
      }) + "\n",
    );

    fs.writeFileSync(
      path.join(codexDir, "c-keep.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "c-keep", cwd: "/work/public-app" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-23T11:00:00.000Z",
          payload: {
            id: "m1",
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Codex public <private>CODEX_SECRET_456</private> ok" }],
          },
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(codexDir, "c-drop.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "c-drop", cwd: "/work/secret-corp/cli" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-23T11:01:00.000Z",
          payload: { id: "m2", type: "message", role: "user", content: "Excluded codex project" },
        }),
      ].join("\n") + "\n",
    );

    const curDb = new DatabaseSync(path.join(cursorDir, "globalStorage", "state.vscdb"));
    curDb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
    curDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "composerData:cur-keep",
        JSON.stringify({
          composerId: "cur-keep",
          name: "Title <private>TITLE_SECRET</private>",
          workspaceUri: "file:///work/public-app",
          conversation: [
            {
              bubbleId: "b1",
              type: 1,
              text: "Cursor public <private>CURSOR_SECRET_789</private> done",
              createdAt: "2026-12-23T12:00:00.000Z",
            },
          ],
        }),
      );
    curDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "composerData:cur-drop",
        JSON.stringify({
          composerId: "cur-drop",
          name: "Secret workspace",
          workspaceUri: "file:///work/secret-corp/ui",
          conversation: [
            { bubbleId: "b2", type: 1, text: "Excluded cursor project", createdAt: "2026-12-23T12:01:00.000Z" },
          ],
        }),
      );
    curDb.close();

    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      privacy: {
        stripPrivateTags: true,
        excludedProjects: ["/work/secret-corp/**"],
      },
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
        claude: { enable: true, projectsDir: claudeDir },
        codex: { enable: true, sessionsDir: codexDir },
        cursor: { enable: true, storageDir: cursorDir },
      },
    });

    collectAll(cfg);

    withArchiveDb(cfg.archiveDbPath, (db) => {
      const sessions = db.prepare("SELECT id, title, project FROM sessions ORDER BY id").all();
      assert.deepEqual(
        sessions.map((s) => s.id),
        ["claude:s-keep", "codex:c-keep", "cursor:cur-keep"],
      );
      const messages = db.prepare("SELECT id, content FROM messages ORDER BY id").all();
      assert.equal(messages.length, 3);
      for (const m of messages) {
        assert.ok(!m.content.includes("SECRET"), `Private block leaked in ${m.id}: ${m.content}`);
      }
      const curSession = sessions.find((s) => s.id === "cursor:cur-keep");
      assert.ok(!curSession.title.includes("TITLE_SECRET"));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAntigravity parses multi-line trailing JSONL records without trailing newline and handles follow-up appends", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-multiline-tail"]);
  try {
    const fp = transcriptPaths["conv-multiline-tail"];
    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-20T12:10:00.000Z",
      content: "First question",
    });
    const line1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T12:11:00.000Z",
      content: "Trailing answer without newline",
    });

    // 1. Multi-line transcript lacking a trailing newline
    fs.writeFileSync(fp, `${line0}\n${line1}`);
    const stat1 = fs.statSync(fp);
    const r1 = collectAntigravity(cfg);
    assert.equal(r1.filesScanned, 1);
    assert.equal(r1.messagesInserted, 2);
    assert.equal(r1.parseErrors, 0);

    const c1 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(c1["conv-multiline-tail"].offset, stat1.size);

    // Unchanged file with offset === size is skipped on fast path
    const rIdle = collectAntigravity(cfg);
    assert.equal(rIdle.filesScanned, 0);
    assert.equal(rIdle.messagesInserted, 0);

    // 2. Follow-up append after a consumed trailing object (newline + new record without trailing newline)
    const line2 = JSON.stringify({
      step_index: 2,
      type: "USER_INPUT",
      created_at: "2026-12-20T12:12:00.000Z",
      content: "Follow-up after consumed tail",
    });
    fs.appendFileSync(fp, `\n${line2}`);
    const stat2 = fs.statSync(fp);
    const r2 = collectAntigravity(cfg);
    assert.equal(r2.filesScanned, 1);
    assert.equal(r2.messagesInserted, 1);
    assert.equal(r2.parseErrors, 0);

    const c2 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(c2["conv-multiline-tail"].offset, stat2.size);

    // 3. Another follow-up append with trailing newline
    const line3 = JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T12:13:00.000Z",
      content: "Final newline-terminated reply",
    });
    fs.appendFileSync(fp, `\n${line3}\n`);
    const stat3 = fs.statSync(fp);
    const r3 = collectAntigravity(cfg);
    assert.equal(r3.filesScanned, 1);
    assert.equal(r3.messagesInserted, 1);
    assert.equal(r3.parseErrors, 0);

    const c3 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(c3["conv-multiline-tail"].offset, stat3.size);

    const store = createStoreApi(cfg);
    const rows = store.sql(
      "SELECT id, content FROM messages WHERE session_id = ? ORDER BY created_at_ms ASC",
      ["agy:conv-multiline-tail"],
    );
    assert.deepEqual(
      rows.map((r) => [r.id, r.content]),
      [
        ["agy:conv-multiline-tail:0", "First question"],
        ["agy:conv-multiline-tail:1", "Trailing answer without newline"],
        ["agy:conv-multiline-tail:2", "Follow-up after consumed tail"],
        ["agy:conv-multiline-tail:3", "Final newline-terminated reply"],
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectAntigravity keeps offset at lastNewlineIdx + 1 for half-written multi-line tails and recovers stranded cursors", () => {
  const { root, cfg, transcriptPaths } = makeAgyFixture(["conv-half-tail", "conv-stranded"]);
  try {
    // 1. Multi-line write whose tail is half-written mid-UTF-8 character
    const fpHalf = transcriptPaths["conv-half-tail"];
    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-20T12:20:00.000Z",
      content: "Complete first line",
    });
    const line1Full = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T12:21:00.000Z",
      content: "多行尾部截断测试：确保UTF8完整恢复",
    });
    const line1Buf = Buffer.from(line1Full, "utf8");
    const cjkIdx = line1Buf.indexOf(Buffer.from("测", "utf8"));
    assert.ok(cjkIdx > 0);
    const headBuf = Buffer.from(`${line0}\n`, "utf8");
    const partialTail = line1Buf.subarray(0, cjkIdx + 1);
    const remainingTail = line1Buf.subarray(cjkIdx + 1);

    fs.writeFileSync(fpHalf, Buffer.concat([headBuf, partialTail]));
    const rHalf1 = collectAntigravity(cfg);
    assert.equal(rHalf1.filesScanned, 1);
    assert.equal(rHalf1.messagesInserted, 1);
    assert.equal(rHalf1.parseErrors, 0);

    const cHalf1 = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cHalf1["conv-half-tail"].offset, headBuf.length);

    // Re-running while tail is still incomplete leaves offset at lastNewlineIdx + 1 with 0 parseErrors
    const rHalfRepeat = collectAntigravity(cfg);
    assert.equal(rHalfRepeat.filesScanned, 1);
    assert.equal(rHalfRepeat.messagesInserted, 0);
    assert.equal(rHalfRepeat.parseErrors, 0);
    const cHalfRepeat = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cHalfRepeat["conv-half-tail"].offset, headBuf.length);

    // Completing the trailing line (even without a trailing newline) ingests it and advances offset to EOF
    fs.appendFileSync(fpHalf, remainingTail);
    const statHalfDone = fs.statSync(fpHalf);
    const rHalfDone = collectAntigravity(cfg);
    assert.equal(rHalfDone.filesScanned, 1);
    assert.equal(rHalfDone.messagesInserted, 1);
    assert.equal(rHalfDone.parseErrors, 0);
    const cHalfDone = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cHalfDone["conv-half-tail"].offset, statHalfDone.size);

    // 2. Stranded cursor recovery: cursor has matching ino/size/mtimeMs but offset < size
    const fpStranded = transcriptPaths["conv-stranded"];
    const sLine0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-20T12:30:00.000Z",
      content: "Already ingested line",
    });
    const sLine1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T12:31:00.000Z",
      content: "Previously stranded trailing record",
    });
    fs.writeFileSync(fpStranded, `${sLine0}\n${sLine1}`);
    const statStranded = fs.statSync(fpStranded);
    const strandedOffset = Buffer.byteLength(`${sLine0}\n`, "utf8");
    assert.ok(strandedOffset < statStranded.size);

    // Seed archive with line0 ingested and a stranded cursor where offset < size,
    // while ino, size, and mtimeMs match statStranded (simulating the pre-fix bug).
    withArchiveDb(cfg.archiveDbPath, (db) => {
      saveCollectorState(db, {
        source: "antigravity",
        dirtyFileStates: new Map([
          [
            "conv-stranded",
            {
              offset: strandedOffset,
              size: statStranded.size,
              mtimeMs: statStranded.mtimeMs,
              ino: statStranded.ino,
              firstTitle: "Already ingested line",
              firstTs: { iso: "2026-12-20T12:30:00.000Z", ms: Date.parse("2026-12-20T12:30:00.000Z") },
            },
          ],
        ]),
      });
    });

    const rRecover = collectAntigravity(cfg);
    assert.equal(rRecover.filesScanned, 1);
    assert.equal(rRecover.messagesInserted, 1);
    assert.equal(rRecover.parseErrors, 0);

    const cRecover = withArchiveDb(cfg.archiveDbPath, (db) => Object.fromEntries(getCollectorFileStates(db, "antigravity")));
    assert.equal(cRecover["conv-stranded"].offset, statStranded.size);

    // Subsequent incremental run now hits the fast-path skip since offset === size
    const rAfterRecover = collectAntigravity(cfg);
    assert.equal(rAfterRecover.filesScanned, 0);
    assert.equal(rAfterRecover.messagesInserted, 0);

    const store = createStoreApi(cfg);
    const halfRow = store.sql("SELECT content FROM messages WHERE id = ?", ["agy:conv-half-tail:1"]);
    assert.equal(halfRow[0].content, "多行尾部截断测试：确保UTF8完整恢复");
    const strandedRow = store.sql("SELECT content FROM messages WHERE id = ?", ["agy:conv-stranded:1"]);
    assert.equal(strandedRow[0].content, "Previously stranded trailing record");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatToolResultForL2 filters benign verbose output, captures errors/key outputs, strips private tags, and caps UTF-8 bytes", () => {
  // 1. Verbose routine successful output is skipped
  const verboseOk = "file.txt\n".repeat(120);
  assert.equal(formatToolResultForL2(verboseOk, { toolName: "bash", exitCode: 0 }), null);

  // 2. Explicit non-zero exit code / error signal is captured
  const errOut = formatToolResultForL2("ENOENT: missing config.toml", {
    toolName: "read_file",
    exitCode: 1,
    isError: true,
    source: "claude",
  });
  assert.ok(errOut);
  assert.match(errOut, /\[tool_result:error:read_file exit=1\]/);
  assert.match(errOut, /ENOENT: missing config\.toml/);

  // 3. Compact key command output is captured
  const compactKey = formatToolResultForL2("42 tests passed in 1.2s", { toolName: "bash", exitCode: 0 });
  assert.ok(compactKey);
  assert.match(compactKey, /\[tool_result:bash\]/);
  assert.match(compactKey, /42 tests passed/);

  // 4. <private> tags are stripped before storing
  const redacted = formatToolResultForL2("fatal: auth <private>sk-secret-123</private> denied", {
    toolName: "curl",
    isError: true,
  });
  assert.ok(redacted);
  assert.ok(!redacted.includes("sk-secret-123"));

  // 5. Oversized CJK/ASCII error output is capped strictly at <= TOOL_RESULT_MAX_BYTES and preserves tail traceback
  const giantErr = `HEADER_INFO\n${"日志行填充内容ABCDE".repeat(300)}\nTraceback: FINAL_ROOT_CAUSE_BOOM`;
  const capped = formatToolResultForL2(giantErr, { toolName: "python", isError: true });
  assert.ok(capped);
  assert.ok(Buffer.byteLength(capped, "utf8") <= TOOL_RESULT_MAX_BYTES, `exceeded cap: ${Buffer.byteLength(capped, "utf8")}`);
  assert.match(capped, /truncated/);
  assert.match(capped, /FINAL_ROOT_CAUSE_BOOM/);
});

test("L2 collectors store high-signal tool_result as role='tool' searchable in L2 but excluded from RECENT.md and dreaming", () => {
  const root = makeTempDir("agent-memory-tool-result-");
  try {
    const now = new Date().toISOString();
    const almaDir = path.join(root, "alma");
    const brainDir = path.join(root, "agy", "brain");
    const claudeDir = path.join(root, "claude", "projects", "p1");
    const codexDir = path.join(root, "codex", "sessions", "2026", "12", "29");
    fs.mkdirSync(almaDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, "c1", ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    // Alma: assistant with tool-invocation error result + benign verbose result
    const almaDbPath = path.join(almaDir, "chat_threads.db");
    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);
    almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run("t1", "Alma Build", now, now);
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "u1",
      "t1",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "帮我跑构建" }] }),
      now,
    );
    almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "a1",
      "t1",
      JSON.stringify({
        role: "assistant",
        parts: [
          { type: "text", text: "正在运行构建" },
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "tc-err",
              toolName: "run_cmd",
              state: "result",
              args: { cmd: "nix build" },
              result: { exitCode: 1, stderr: "error: ALMA_BUILD_FAILED_XYZ" },
            },
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "tc-ok",
              toolName: "run_cmd",
              state: "result",
              args: { cmd: "ls" },
              result: "entry.txt\n".repeat(120),
            },
          },
        ],
      }),
      now,
    );
    almaDb.close();

    // Antigravity: TOOL_RESULT event
    fs.writeFileSync(
      path.join(brainDir, "c1", ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: now, content: "<USER_REQUEST>\n跑测试\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 1,
          type: "TOOL_RESULT",
          created_at: now,
          tool_name: "run_command",
          exit_code: 2,
          output: "fatal: AGY_TEST_BOOM_999",
        }),
      ].join("\n") + "\n",
    );

    // Claude Code: user message containing only tool_result error block
    fs.writeFileSync(
      path.join(claudeDir, "s1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          uuid: "u-start",
          timestamp: now,
          message: { role: "user", content: [{ type: "text", text: "检查 claude 测试" }] },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-tr",
          timestamp: now,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: true, content: "TypeError: CLAUDE_ERR_ABC" }],
          },
        }),
      ].join("\n") + "\n",
    );

    // Codex CLI: function_call_output error
    fs.writeFileSync(
      path.join(codexDir, "rollout-1.jsonl"),
      [
        JSON.stringify({
          type: "response_item",
          timestamp: now,
          payload: { type: "message", id: "cx-u", role: "user", content: [{ type: "input_text", text: "检查 codex 构建" }] },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: now,
          payload: { type: "function_call_output", call_id: "call-1", output: "Command exited with code 1\nCODEX_PANIC_42" },
        }),
      ].join("\n") + "\n",
    );

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: true, dbPath: almaDbPath },
        obelisk: { enable: false, dbPath: path.join(root, "missing.sqlite") },
        antigravity: { enable: true, brainDir },
        claude: { enable: true, projectsDir: path.join(root, "claude", "projects") },
        codex: { enable: true, sessionsDir: path.join(root, "codex", "sessions") },
        cursor: { enable: false, storageDir: path.join(root, "missing-cursor") },
      },
    });

    const res = collectAll(cfg);
    assert.equal(res.alma.ok, true);
    assert.equal(res.antigravity.ok, true);
    assert.equal(res.claude.ok, true);
    assert.equal(res.codex.ok, true);

    const store = createStoreApi(cfg);
    // All 4 tool error results are searchable in L2 SQLite
    for (const token of ["ALMA_BUILD_FAILED_XYZ", "AGY_TEST_BOOM_999", "CLAUDE_ERR_ABC", "CODEX_PANIC_42"]) {
      const hits = store.search({ query: token });
      assert.equal(hits.length, 1, `expected L2 search hit for ${token}`);
      assert.equal(hits[0].role, "tool");
    }
    // Verbose benign Alma tool result was skipped
    assert.equal(store.search({ query: "entry.txt" }).length, 0);

    // Visible in memory_turns and memory_sql
    const turns = store.turns("claude:s1");
    assert.ok(turns.messages.some((m) => m.role === "tool" && m.content.includes("CLAUDE_ERR_ABC")));
    const toolRows = store.sql("SELECT role, content FROM messages WHERE role = 'tool'");
    assert.equal(toolRows.length, 4);

    // Strictly excluded from RECENT.md
    const recent = buildRecentConversations(cfg);
    for (const token of ["ALMA_BUILD_FAILED_XYZ", "AGY_TEST_BOOM_999", "CLAUDE_ERR_ABC", "CODEX_PANIC_42"]) {
      assert.ok(!recent.markdown.includes(token), `tool_result ${token} leaked into RECENT.md`);
    }

    // Strictly excluded from dreaming recentMessages() and formatTranscriptForDreaming()
    const dreamMsgs = store.recentMessages({ sinceIso: new Date(Date.now() - 86_400_000).toISOString(), limit: 100 });
    assert.ok(dreamMsgs.every((m) => m.role !== "tool"), "recentMessages must exclude role='tool'");
    const formatted = formatTranscriptForDreaming([
      ...dreamMsgs,
      {
        session_id: "alma:t1",
        source: "alma",
        role: "tool",
        content: "DIRECT_TOOL_LEAK_TOKEN",
        created_at: now,
        created_at_ms: Date.now(),
        session_title: "Alma Build",
      },
    ]);
    assert.ok(!formatted.transcript.includes("DIRECT_TOOL_LEAK_TOKEN"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("openArchiveDb migrates legacy cursor:claude, cursor:codex, and cursor:antigravity blobs into collector_file_state idempotently with zero duplicate messages", () => {
  const root = makeTempDir("agent-memory-cursor-migration-");
  try {
    const dataDir = path.join(root, "state");
    const brainDir = path.join(root, "brain");
    const claudeDir = path.join(root, "claude");
    const codexDir = path.join(root, "codex");
    const agyLogsDir = path.join(brainDir, "conv-mig", ".system_generated", "logs");
    const claudeProjDir = path.join(claudeDir, "proj-a");
    const codexDayDir = path.join(codexDir, "2026", "12", "28");
    fs.mkdirSync(agyLogsDir, { recursive: true });
    fs.mkdirSync(claudeProjDir, { recursive: true });
    fs.mkdirSync(codexDayDir, { recursive: true });

    const agyPath = path.join(agyLogsDir, "transcript.jsonl");
    const claudePath = path.join(claudeProjDir, "s1.jsonl");
    const codexPath = path.join(codexDayDir, "rollout-1.jsonl");

    const t0 = "2026-12-28T10:00:00.000Z";
    const t0Ms = Date.parse(t0);
    fs.writeFileSync(
      agyPath,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: t0, content: "Legacy agy turn" }) + "\n",
    );
    fs.writeFileSync(
      claudePath,
      JSON.stringify({
        type: "user",
        uuid: "cm-1",
        sessionId: "cs-1",
        cwd: "/repo/claude-mig",
        timestamp: t0,
        message: { role: "user", content: "Legacy claude turn" },
      }) + "\n",
    );
    fs.writeFileSync(
      codexPath,
      JSON.stringify({
        type: "response_item",
        timestamp: t0,
        payload: {
          type: "message",
          id: "xm-1",
          role: "user",
          model: "gpt-5",
          content: [{ type: "input_text", text: "Legacy codex turn" }],
        },
        cwd: "/repo/codex-mig",
      }) + "\n",
    );

    const agyStat = fs.statSync(agyPath);
    const claudeStat = fs.statSync(claudePath);
    const codexStat = fs.statSync(codexPath);

    const cfg = loadConfig({
      dataDir,
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        cursor: { enable: false },
        antigravity: { enable: true, brainDir },
        claude: { enable: true, projectsDir: claudeDir },
        codex: { enable: true, sessionsDir: codexDir },
      },
    });

    // Build a pre-migration database without collector_file_state / collector_dir_state
    fs.mkdirSync(path.dirname(cfg.archiveDbPath), { recursive: true });
    const legacyDb = new DatabaseSync(cfg.archiveDbPath);
    legacyDb.exec(`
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
    `);
    const putLegacyMeta = legacyDb.prepare("INSERT OR REPLACE INTO ingest_meta (key, value) VALUES (?, ?)");
    putLegacyMeta.run("migration:sessions_last_user_at_ms_v1", JSON.stringify({ completed: true }));
    putLegacyMeta.run("migration:messages_fts_external_content_v1", JSON.stringify({ completed: true }));
    putLegacyMeta.run("migration:sessions_project_norm_v1", JSON.stringify({ completed: true }));
    putLegacyMeta.run(
      "cursor:antigravity",
      JSON.stringify({
        "conv-mig": {
          offset: agyStat.size,
          size: agyStat.size,
          mtimeMs: agyStat.mtimeMs,
          ino: agyStat.ino,
          firstTitle: "Legacy agy turn",
          firstTs: { iso: t0, ms: t0Ms },
          project: "/repo/agy-mig",
        },
      }),
    );
    putLegacyMeta.run(
      "cursor:claude",
      JSON.stringify({
        "proj-a/s1.jsonl": {
          offset: claudeStat.size,
          size: claudeStat.size,
          mtimeMs: claudeStat.mtimeMs,
          ino: claudeStat.ino,
          lineSeq: 1,
          sessionId: "cs-1",
          firstTitle: "Legacy claude turn",
          firstTs: { iso: t0, ms: t0Ms },
          project: "/repo/claude-mig",
        },
      }),
    );
    putLegacyMeta.run(
      "cursor:codex",
      JSON.stringify({
        "2026/12/28/rollout-1.jsonl": {
          offset: codexStat.size,
          size: codexStat.size,
          mtimeMs: codexStat.mtimeMs,
          ino: codexStat.ino,
          lineSeq: 1,
          sessionId: "rollout-1",
          firstTitle: "Legacy codex turn",
          firstTs: { iso: t0, ms: t0Ms },
          project: "/repo/codex-mig",
          model: "gpt-5",
        },
      }),
    );
    legacyDb.close();

    // First open triggers one-time migration
    withArchiveDb(cfg.archiveDbPath, (db) => {
      assert.deepEqual(getMeta(db, "migration:collector_file_state_v1"), { completed: true });
      const agyMap = getCollectorFileStates(db, "antigravity");
      const claudeMap = getCollectorFileStates(db, "claude");
      const codexMap = getCollectorFileStates(db, "codex");
      assert.equal(agyMap.get("conv-mig").offset, agyStat.size);
      assert.equal(agyMap.get("conv-mig").project, "/repo/agy-mig");
      assert.equal(claudeMap.get("proj-a/s1.jsonl").sessionId, "cs-1");
      assert.equal(claudeMap.get("proj-a/s1.jsonl").lineSeq, 1);
      assert.equal(codexMap.get("2026/12/28/rollout-1.jsonl").model, "gpt-5");
      assert.equal(codexMap.get("2026/12/28/rollout-1.jsonl").firstTs.iso, t0);
    });

    // Running collectors after migration skips already-ingested bytes (0 filesScanned, 0 messagesInserted)
    const rAgy = collectAntigravity(cfg);
    const rClaude = collectClaude(cfg);
    const rCodex = collectCodex(cfg);
    assert.equal(rAgy.filesScanned, 0);
    assert.equal(rClaude.filesScanned, 0);
    assert.equal(rCodex.filesScanned, 0);

    // Appending a new line resumes cleanly from migrated offset with preserved metadata
    fs.appendFileSync(
      claudePath,
      JSON.stringify({
        type: "assistant",
        uuid: "cm-2",
        sessionId: "cs-1",
        timestamp: "2026-12-28T10:05:00.000Z",
        message: { role: "assistant", content: "Appended after migration" },
      }) + "\n",
    );
    const rClaude2 = collectClaude(cfg);
    assert.equal(rClaude2.filesScanned, 1);
    assert.equal(rClaude2.messagesInserted, 1);
    const store = createStoreApi(cfg);
    const sessions = store.sessions({ source: "claude" });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, "Legacy claude turn");
    assert.equal(sessions[0].project, "/repo/claude-mig");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("JSONL collectors write only dirty cursor rows, prune unchanged directories, detect active appends and symlinks, and catch old resumed sessions on reconcile", () => {
  const root = makeTempDir("agent-memory-cursor-prune-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, "claude");
    const codexDir = path.join(root, "codex");
    const brainDir = path.join(root, "brain");
    const externalLinkedDir = path.join(root, "external-claude-proj");
    fs.mkdirSync(path.join(claudeDir, "proj-old"), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, "proj-active"), { recursive: true });
    fs.mkdirSync(externalLinkedDir, { recursive: true });
    fs.mkdirSync(path.join(codexDir, "2025", "01", "10"), { recursive: true });
    fs.mkdirSync(path.join(codexDir, "2026", "12", "29"), { recursive: true });
    fs.mkdirSync(path.join(brainDir, "conv-old", ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brainDir, "conv-active", ".system_generated", "logs"), { recursive: true });

    // Symlinked directory + symlink loop inside claudeDir
    fs.symlinkSync(externalLinkedDir, path.join(claudeDir, "proj-linked"), "dir");
    fs.symlinkSync(claudeDir, path.join(externalLinkedDir, "loop-back"), "dir");

    const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
    const oldMs = nowMs - 60 * 86_400_000; // 60 days old (outside 7d lookback & 14d Codex cutoff)
    const oldSec = oldMs / 1000;

    const claudeOld = path.join(claudeDir, "proj-old", "old.jsonl");
    const claudeActive = path.join(claudeDir, "proj-active", "active.jsonl");
    const claudeLinked = path.join(externalLinkedDir, "linked.jsonl");
    const codexOld = path.join(codexDir, "2025", "01", "10", "rollout-old.jsonl");
    const codexActive = path.join(codexDir, "2026", "12", "29", "rollout-active.jsonl");
    const agyOld = path.join(brainDir, "conv-old", ".system_generated", "logs", "transcript.jsonl");
    const agyActive = path.join(brainDir, "conv-active", ".system_generated", "logs", "transcript.jsonl");

    const mkClaude = (uuid, sid, text, ts) =>
      JSON.stringify({ type: "user", uuid, sessionId: sid, timestamp: ts, message: { role: "user", content: text } }) + "\n";
    const mkCodex = (id, text, ts) =>
      JSON.stringify({
        type: "response_item",
        timestamp: ts,
        payload: { type: "message", id, role: "user", content: [{ type: "input_text", text }] },
      }) + "\n";
    const mkAgy = (step, text, ts) =>
      JSON.stringify({ step_index: step, type: "USER_INPUT", created_at: ts, content: text }) + "\n";

    fs.writeFileSync(claudeOld, mkClaude("co-1", "s-old", "Old claude", "2026-10-30T00:00:00.000Z"));
    fs.writeFileSync(claudeActive, mkClaude("ca-1", "s-active", "Active claude", "2026-12-29T11:00:00.000Z"));
    fs.writeFileSync(claudeLinked, mkClaude("cl-1", "s-linked", "Linked claude", "2026-12-29T11:00:00.000Z"));
    fs.writeFileSync(codexOld, mkCodex("xo-1", "Old codex", "2025-01-10T00:00:00.000Z"));
    fs.writeFileSync(codexActive, mkCodex("xa-1", "Active codex", "2026-12-29T11:00:00.000Z"));
    fs.writeFileSync(agyOld, mkAgy(0, "Old agy", "2026-10-30T00:00:00.000Z"));
    fs.writeFileSync(agyActive, mkAgy(0, "Active agy", "2026-12-29T11:00:00.000Z"));

    // Backdate old files so they fall outside the 7-day active lookback window
    fs.utimesSync(claudeOld, oldSec, oldSec);
    fs.utimesSync(codexOld, oldSec, oldSec);
    fs.utimesSync(agyOld, oldSec, oldSec);

    const cfg = loadConfig({
      dataDir,
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        cursor: { enable: false },
        antigravity: { enable: true, brainDir },
        claude: { enable: true, projectsDir: claudeDir },
        codex: { enable: true, sessionsDir: codexDir },
      },
    });

    // 1. Initial full walk (including symlinked dir + symlink loop without hanging)
    assert.equal(collectClaude(cfg, { nowMs }).messagesInserted, 3);
    assert.equal(collectCodex(cfg, { nowMs }).messagesInserted, 2);
    assert.equal(collectAntigravity(cfg, { nowMs }).messagesInserted, 2);

    // Install write-tracking triggers on collector_file_state and ingest_meta
    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.exec(`
        CREATE TABLE test_file_writes (source TEXT, file_key TEXT);
        CREATE TABLE test_meta_writes (meta_key TEXT);
        CREATE TRIGGER trg_file_ins AFTER INSERT ON collector_file_state BEGIN
          INSERT INTO test_file_writes VALUES (NEW.source, NEW.file_key);
        END;
        CREATE TRIGGER trg_file_upd AFTER UPDATE ON collector_file_state BEGIN
          INSERT INTO test_file_writes VALUES (NEW.source, NEW.file_key);
        END;
        CREATE TRIGGER trg_meta_ins AFTER INSERT ON ingest_meta BEGIN
          INSERT INTO test_meta_writes VALUES (NEW.key);
        END;
        CREATE TRIGGER trg_meta_upd AFTER UPDATE ON ingest_meta BEGIN
          INSERT INTO test_meta_writes VALUES (NEW.key);
        END;
      `);
    });

    // 2. Append to active files (and symlinked file) WITHOUT changing parent directory mtime
    const claudeProjMtimeBefore = fs.statSync(path.join(claudeDir, "proj-active")).mtimeMs;
    const codexDayMtimeBefore = fs.statSync(path.join(codexDir, "2026", "12", "29")).mtimeMs;
    fs.appendFileSync(claudeActive, mkClaude("ca-2", "s-active", "Active claude delta", "2026-12-29T12:05:00.000Z"));
    fs.appendFileSync(claudeLinked, mkClaude("cl-2", "s-linked", "Linked claude delta", "2026-12-29T12:05:00.000Z"));
    fs.appendFileSync(codexActive, mkCodex("xa-2", "Active codex delta", "2026-12-29T12:05:00.000Z"));
    fs.appendFileSync(agyActive, mkAgy(1, "Active agy delta", "2026-12-29T12:05:00.000Z"));

    assert.equal(fs.statSync(path.join(claudeDir, "proj-active")).mtimeMs, claudeProjMtimeBefore);
    assert.equal(fs.statSync(path.join(codexDir, "2026", "12", "29")).mtimeMs, codexDayMtimeBefore);

    const rClaudeInc = collectClaude(cfg, { nowMs: nowMs + 60_000 });
    const rCodexInc = collectCodex(cfg, { nowMs: nowMs + 60_000 });
    const rAgyInc = collectAntigravity(cfg, { nowMs: nowMs + 60_000 });
    assert.equal(rClaudeInc.filesScanned, 2);
    assert.equal(rClaudeInc.messagesInserted, 2);
    assert.equal(rCodexInc.filesScanned, 1);
    assert.equal(rCodexInc.messagesInserted, 1);
    assert.equal(rAgyInc.filesScanned, 1);
    assert.equal(rAgyInc.messagesInserted, 1);

    // Verify dirty-only cursor writes and zero legacy cursor:* writes to ingest_meta
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const fileWrites = db.prepare("SELECT source, file_key FROM test_file_writes ORDER BY source, file_key").all();
      assert.deepEqual(
        fileWrites.map((r) => `${r.source}:${r.file_key}`),
        [
          "antigravity:conv-active",
          "claude:proj-active/active.jsonl",
          "claude:proj-linked/linked.jsonl",
          "codex:2026/12/29/rollout-active.jsonl",
        ],
      );
      const metaWrites = db.prepare("SELECT meta_key FROM test_meta_writes").all();
      assert.equal(metaWrites.length, 0, "incremental tick must not rewrite ingest_meta blobs");
    });

    // 3. Append to old historical files (outside lookback window & Codex YYYY/MM/DD cutoff)
    fs.appendFileSync(claudeOld, mkClaude("co-2", "s-old", "Resumed old claude", "2026-12-29T12:10:00.000Z"));
    fs.appendFileSync(codexOld, mkCodex("xo-2", "Resumed old codex", "2026-12-29T12:10:00.000Z"));
    fs.appendFileSync(agyOld, mkAgy(1, "Resumed old agy", "2026-12-29T12:10:00.000Z"));

    // Immediate incremental tick prunes old files/dirs
    assert.equal(collectClaude(cfg, { nowMs: nowMs + 120_000 }).messagesInserted, 0);
    assert.equal(collectCodex(cfg, { nowMs: nowMs + 120_000 }).messagesInserted, 0);
    assert.equal(collectAntigravity(cfg, { nowMs: nowMs + 120_000 }).messagesInserted, 0);

    // Periodic reconciliation sweep (24h later) discovers and ingests all old resumed sessions without duplicates
    const afterReconcileMs = nowMs + 25 * 3_600_000;
    const rClaudeRec = collectClaude(cfg, { nowMs: afterReconcileMs });
    const rCodexRec = collectCodex(cfg, { nowMs: afterReconcileMs });
    const rAgyRec = collectAntigravity(cfg, { nowMs: afterReconcileMs });
    assert.equal(rClaudeRec.filesScanned, 1);
    assert.equal(rClaudeRec.messagesInserted, 1);
    assert.equal(rCodexRec.filesScanned, 1);
    assert.equal(rCodexRec.messagesInserted, 1);
    assert.equal(rAgyRec.filesScanned, 1);
    assert.equal(rAgyRec.messagesInserted, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectClaude and collectCodex roll back collector_file_state and collector_dir_state atomically when ingestBatch throws", () => {
  const root = makeTempDir("agent-memory-cursor-rollback-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, "claude");
    const codexDir = path.join(root, "codex");
    fs.mkdirSync(path.join(claudeDir, "proj-1"), { recursive: true });
    fs.mkdirSync(path.join(codexDir, "2026", "12", "29"), { recursive: true });

    const claudeFile = path.join(claudeDir, "proj-1", "s1.jsonl");
    const codexFile = path.join(codexDir, "2026", "12", "29", "rollout-1.jsonl");
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({
        type: "user",
        uuid: "c1",
        sessionId: "cs1",
        timestamp: "2026-12-29T10:00:00.000Z",
        message: { role: "user", content: "Claude init" },
      }) + "\n",
    );
    fs.writeFileSync(
      codexFile,
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-29T10:00:00.000Z",
        payload: { type: "message", id: "x1", role: "user", content: [{ type: "input_text", text: "Codex init" }] },
      }) + "\n",
    );

    const cfg = loadConfig({
      dataDir,
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
        cursor: { enable: false },
        claude: { enable: true, projectsDir: claudeDir },
        codex: { enable: true, sessionsDir: codexDir },
      },
    });

    assert.equal(collectClaude(cfg).messagesInserted, 1);
    assert.equal(collectCodex(cfg).messagesInserted, 1);

    const before = withArchiveDb(cfg.archiveDbPath, (db) => ({
      claudeFiles: Object.fromEntries(getCollectorFileStates(db, "claude")),
      claudeDirs: Object.fromEntries(getCollectorDirStates(db, "claude")),
      codexFiles: Object.fromEntries(getCollectorFileStates(db, "codex")),
      codexDirs: Object.fromEntries(getCollectorDirStates(db, "codex")),
    }));

    // Create a brand-new dir + file AND append to existing file, then abort inside ingestBatch transaction
    fs.mkdirSync(path.join(claudeDir, "proj-new"), { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "proj-new", "s2.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "c-fail",
        sessionId: "cs2",
        timestamp: "2026-12-29T10:05:00.000Z",
        message: { role: "user", content: "Claude boom" },
      }) + "\n",
    );
    fs.mkdirSync(path.join(codexDir, "2026", "12", "30"), { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "2026", "12", "30", "rollout-2.jsonl"),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-29T10:05:00.000Z",
        payload: { type: "message", id: "x-fail", role: "user", content: [{ type: "input_text", text: "Codex boom" }] },
      }) + "\n",
    );

    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.exec(`
        CREATE TRIGGER trg_abort_collector_tx
        BEFORE INSERT ON messages
        WHEN NEW.id IN ('claude:cs2:c-fail', 'codex:rollout-2:x-fail')
        BEGIN
          SELECT RAISE(ABORT, 'simulated collector ingest failure');
        END;
      `);
    });

    assert.throws(() => collectClaude(cfg), /simulated collector ingest failure/);
    assert.throws(() => collectCodex(cfg), /simulated collector ingest failure/);

    const afterFail = withArchiveDb(cfg.archiveDbPath, (db) => ({
      claudeFiles: Object.fromEntries(getCollectorFileStates(db, "claude")),
      claudeDirs: Object.fromEntries(getCollectorDirStates(db, "claude")),
      codexFiles: Object.fromEntries(getCollectorFileStates(db, "codex")),
      codexDirs: Object.fromEntries(getCollectorDirStates(db, "codex")),
    }));
    assert.deepEqual(afterFail, before);

    // Drop trigger and retry: both new files and dirs commit cleanly
    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.exec("DROP TRIGGER trg_abort_collector_tx;");
    });
    assert.equal(collectClaude(cfg).messagesInserted, 1);
    assert.equal(collectCodex(cfg).messagesInserted, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
