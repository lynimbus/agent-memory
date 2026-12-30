import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { collectAll } from "../src/collectors.mjs";
import { buildNormalizedProjectFilterSql, loadConfig } from "../src/config.mjs";
import { buildRecentConversations } from "../src/recent.mjs";
import {
  buildLocalFtsSearchSql,
  buildObeliskFtsSearchSql,
  createStoreApi,
  getMeta,
  ingestBatch,
  openArchiveDb,
  setMeta,
  withArchiveDb,
  withReadonlyDb,
} from "../src/store.mjs";
import {
  listSessionsWithProviders,
  resolveSourceFilter,
  searchArchiveWithProviders,
} from "../src/store/index.mjs";
import {
  OBELISK_OVERVIEW_MESSAGE_COUNTS_SQL,
  OBELISK_VISIBLE_MESSAGE_FILTER,
  buildObeliskLiteralFtsPrefilterSql,
  buildObeliskUserSessionMetadataBatchSql,
  queryObeliskOverview,
  queryObeliskSessions,
  queryObeliskSessionsDb,
  queryObeliskUserMessagesForSessions,
  queryObeliskUserSessionMetadata,
  searchObeliskDb,
  searchObeliskWithDb,
  buildObeliskRawRecentCteSql,
  buildObeliskSparseFtsPrefilterSql,
} from "../src/store/obelisk.mjs";
import {
  LITERAL_FTS_CANDIDATE_LIMIT,
  buildLiteralMatchClause,
  buildLocalLiteralFtsPrefilterSql,
  queryLocalUserMessagesForSessions,
  saveExplicitMemory,
  searchLocalDb,
  mergeFtsPhaseRows,
} from "../src/store/sqlite.mjs";
import * as textSearch from "../src/text-search.mjs";
import * as utils from "../src/utils.mjs";
import { canonicalSessionKey, makeTempDir, stripPrivateTags } from "../src/utils.mjs";
import { createObeliskDb, deferred, createObeliskFixtureDb } from "./helpers.mjs";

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

test("store.mjs facade exports all 7 primitives and handles meta, readonly, and idempotent ingest", () => {
  for (const fn of [withReadonlyDb, openArchiveDb, withArchiveDb, getMeta, setMeta, ingestBatch, createStoreApi]) {
    assert.equal(typeof fn, "function");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-store-primitives-"));
  try {
    const dbPath = path.join(root, "archive.sqlite");
    const db = openArchiveDb(dbPath);
    db.close();

    withArchiveDb(dbPath, (archive) => {
      assert.equal(getMeta(archive, "missing"), null);
      setMeta(archive, "cursor", { offset: 42 });
      setMeta(archive, "raw", "plain-text");
      assert.deepEqual(getMeta(archive, "cursor"), { offset: 42 });
      assert.equal(getMeta(archive, "raw"), "plain-text");

      const r1 = ingestBatch(archive, {
        messages: [
          {
            id: "m1",
            session_id: "implicit-s1",
            session_title: "Implicit Session",
            source: "alma",
            role: "user",
            content: "hello implicit session",
            created_at: "2026-12-20T01:00:00.000Z",
          },
          {
            id: "m-empty",
            session_id: "implicit-s1",
            source: "alma",
            role: "user",
            content: "<system-reminder>only wrapper</system-reminder>",
            created_at: "2026-12-20T01:01:00.000Z",
          },
        ],
      });
      assert.equal(r1.sessionsUpserted, 1);
      assert.equal(r1.messagesInserted, 1);

      // Idempotent duplicate message
      const r2 = ingestBatch(archive, {
        messages: [
          {
            id: "m1",
            session_id: "implicit-s1",
            source: "alma",
            role: "user",
            content: "hello implicit session",
            created_at: "2026-12-20T01:00:00.000Z",
          },
        ],
      });
      assert.equal(r2.messagesInserted, 0);
    });

    const count = withReadonlyDb(dbPath, (ro) => Number(ro.prepare("SELECT COUNT(*) AS c FROM messages").get().c));
    assert.equal(count, 1);
    assert.throws(() => withReadonlyDb(path.join(root, "nope.sqlite"), () => {}), /not found/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("store overview, sessions, search, recentMessages, recentUserConversations, and turns handle Obelisk federation and degradation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-store-federation-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const corruptObeliskPath = path.join(root, "corrupt-obelisk.sqlite");
    fs.writeFileSync(corruptObeliskPath, "NOT_A_VALID_SQLITE_FILE");

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });

    // Seed local archive with an alma session and an agy session that overlaps Obelisk
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "alma:t1",
            source: "alma",
            title: "Local Squircle Notes",
            project: "/repo/local",
            created_at: "2026-12-20T10:00:00.000Z",
            updated_at: "2026-12-20T10:05:00.000Z",
          },
          {
            id: "agy:shared-uuid-1",
            source: "antigravity",
            title: "Shared Local Session",
            project: "/repo/shared",
            created_at: "2026-12-22T10:00:00.000Z",
            updated_at: "2026-12-22T10:05:00.000Z",
          },
        ],
        messages: [
          { id: "lm0", session_id: "alma:t1", source: "alma", role: "user", content: "local squircle question 0", created_at: "2026-12-20T10:00:00.000Z" },
          { id: "lm1", session_id: "alma:t1", source: "alma", role: "assistant", content: "local reply 1", created_at: "2026-12-20T10:01:00.000Z" },
          { id: "lm2", session_id: "alma:t1", source: "alma", role: "user", content: "local follow-up 2", created_at: "2026-12-20T10:02:00.000Z" },
          { id: "lm3", session_id: "alma:t1", source: "alma", role: "assistant", content: "local reply 3", created_at: "2026-12-20T10:03:00.000Z" },
          { id: "lm4", session_id: "alma:t1", source: "alma", role: "user", content: "local follow-up 4", created_at: "2026-12-20T10:04:00.000Z" },
          { id: "ag1", session_id: "agy:shared-uuid-1", source: "antigravity", role: "user", content: "local shared user msg", created_at: "2026-12-22T10:05:00.000Z" },
        ],
      });
    });

    // Seed Obelisk DB with a duplicate of shared-uuid-1 plus distinct Pi and Codex sessions
    createObeliskDb(obeliskDbPath, {
      sessions: [
        {
          id: "antigravity-cli:shared-uuid-1",
          source: "antigravity-cli",
          title: "Obelisk Mirror Should Lose",
          started_at: "2026-12-22T10:00:00.000Z",
          ended_at: "2026-12-22T10:06:00.000Z",
          message_count: 1,
        },
        {
          id: "ob-pi-1",
          source: "pi",
          title: "Obelisk Pi Squircle",
          project_path: "/repo/umbriel",
          started_at: "2026-12-21T10:00:00.000Z",
          ended_at: "2026-12-21T10:10:00.000Z",
          message_count: 5,
        },
        {
          id: "ob-codex-1",
          source: "codex",
          title: "Obelisk Codex Latest",
          project_path: "/repo/codex",
          started_at: "2026-12-23T08:00:00.000Z",
          ended_at: "2026-12-23T08:05:00.000Z",
          message_count: 1,
        },
      ],
      messages: [
        { uuid: "ob-dup", session_id: "antigravity-cli:shared-uuid-1", role: "user", text: "OBELISK_DUP_MSG", timestamp: "2026-12-22T10:06:00.000Z" },
        { uuid: "o0", session_id: "ob-pi-1", role: "user", text: "obelisk squircle turn 0", timestamp: "2026-12-21T10:00:00.000Z" },
        { uuid: "o-empty", session_id: "ob-pi-1", role: "user", text: "", timestamp: "2026-12-21T10:01:00.000Z" },
        { uuid: "o-null", session_id: "ob-pi-1", role: "user", text: null, timestamp: "2026-12-21T10:02:00.000Z" },
        { uuid: "o-meta", session_id: "ob-pi-1", role: "user", text: "meta noise", timestamp: "2026-12-21T10:03:00.000Z", is_meta: 1 },
        { uuid: "o-hidden", session_id: "ob-pi-1", role: "user", text: "hidden noise", timestamp: "2026-12-21T10:04:00.000Z", visibility: "hidden" },
        { uuid: "o1", session_id: "ob-pi-1", role: "assistant", text: "obelisk turn 1", timestamp: "2026-12-21T10:05:00.000Z" },
        { uuid: "o2", session_id: "ob-pi-1", role: "user", text: "obelisk turn 2", timestamp: "2026-12-21T10:06:00.000Z" },
        { uuid: "o3", session_id: "ob-pi-1", role: "assistant", text: "obelisk turn 3", timestamp: "2026-12-21T10:07:00.000Z" },
        { uuid: "o4", session_id: "ob-pi-1", role: "user", text: "obelisk turn 4", timestamp: "2026-12-21T10:08:00.000Z" },
        { uuid: "oc0", session_id: "ob-codex-1", role: "user", text: "codex latest message", timestamp: "2026-12-23T08:05:00.000Z" },
      ],
    });

    const store = createStoreApi(cfg);

    // 1. overview: local + Obelisk stats
    const ov = store.overview();
    assert.equal(ov.local.sessionCount, 2);
    assert.equal(ov.local.messageCount, 6);
    assert.equal(ov.obelisk.sessionCount, 3);
    assert.ok(ov.obelisk.bySource.some((s) => s.source === "obelisk:pi"));

    // 2. sessions: local-first dedupe + descending sort + no updated_at_ms leak
    const allSessions = store.sessions({ limit: 10 });
    assert.deepEqual(
      allSessions.map((s) => [s.id, s.source]),
      [
        ["ob-codex-1", "obelisk:codex"],
        ["agy:shared-uuid-1", "antigravity"],
        ["ob-pi-1", "obelisk:pi"],
        ["alma:t1", "alma"],
      ],
    );
    assert.equal("updated_at_ms" in allSessions[0], false);
    assert.deepEqual(store.sessions({ source: "obelisk:pi" }).map((s) => s.id), ["ob-pi-1"]);
    assert.deepEqual(store.sessions({ includeObelisk: false }).map((s) => s.id), ["agy:shared-uuid-1", "alma:t1"]);

    // 3. search: dual-source FTS5 merge + source filter + includeObelisk: false
    const mergedHits = store.search({ query: "squircle" });
    assert.ok(mergedHits.some((h) => h.source === "alma" && /local squircle/.test(h.content)));
    assert.ok(mergedHits.some((h) => h.source === "obelisk:pi" && /obelisk squircle/.test(h.content)));
    const localOnlyHits = store.search({ query: "squircle", includeObelisk: false });
    assert.ok(localOnlyHits.every((h) => !h.source.startsWith("obelisk:")));
    const obSourceHits = store.search({ query: "", source: "obelisk:codex" });
    assert.deepEqual(obSourceHits.map((h) => h.id), ["oc0"]);

    // 4. recentMessages: excludes Obelisk duplicate session and truncates to limit
    const recentMsgs = store.recentMessages({ sinceIso: "2026-12-20T00:00:00.000Z", limit: 3 });
    assert.equal(recentMsgs.length, 3);
    assert.ok(recentMsgs.every((m) => m.id !== "ob-dup"));
    assert.equal(recentMsgs[2].id, "oc0");

    // 5. recentUserConversations: dual-source user-only aggregation + local-first dedupe
    const convs = store.recentUserConversations({ limit: 10 });
    assert.deepEqual(
      convs.map((c) => [c.session_id, c.source]),
      [
        ["ob-codex-1", "obelisk:codex"],
        ["agy:shared-uuid-1", "antigravity"],
        ["ob-pi-1", "obelisk:pi"],
        ["alma:t1", "alma"],
      ],
    );
    const piConv = convs.find((c) => c.session_id === "ob-pi-1");
    assert.deepEqual(piConv.messages.map((m) => m.content), ["obelisk squircle turn 0", "obelisk turn 2", "obelisk turn 4"]);

    // 6. turns: local anchor slicing, pagination, and structured anchor-miss envelope
    const localAnchored = store.turns("alma:t1", { messageId: "lm2", before: 1, after: 1 });
    assert.deepEqual(localAnchored.messages.map((m) => m.id), ["lm1", "lm2", "lm3"]);
    assert.equal(localAnchored.anchor_found, true);
    assert.equal(localAnchored.anchor_id, "lm2");
    assert.equal(localAnchored.total_messages, 5);
    assert.equal(localAnchored.has_more, true);
    const localPaged = store.turns("alma:t1", { limit: 2, offset: 1 });
    assert.deepEqual(localPaged.messages.map((m) => m.id), ["lm1", "lm2"]);
    assert.equal(localPaged.total_messages, 5);
    assert.equal(localPaged.has_more, true);
    const localMissingAnchor = store.turns("alma:t1", { messageId: "missing-msg" });
    assert.equal(localMissingAnchor.session.id, "alma:t1");
    assert.deepEqual(localMissingAnchor.messages, []);
    assert.equal(localMissingAnchor.anchor_found, false);
    assert.equal(localMissingAnchor.anchor_id, "missing-msg");
    assert.equal("anchor_reason" in localMissingAnchor, false);
    assert.equal(localMissingAnchor.total_messages, 5);
    assert.equal(localMissingAnchor.has_more, true);

    // 7. turns: Obelisk anchor slicing, pagination, and unified OBELISK_VISIBLE_MESSAGE_FILTER (excludes empty/null/meta/hidden)
    const obAnchored = store.turns("ob-pi-1", { messageId: "o2", before: 1, after: 1 });
    assert.equal(obAnchored.session.source, "obelisk:pi");
    assert.deepEqual(obAnchored.messages.map((m) => m.id), ["o1", "o2", "o3"]);
    assert.deepEqual(obAnchored.messages.map((m) => m.turn_index), [1, 2, 3]);
    assert.equal(obAnchored.anchor_found, true);
    assert.equal(obAnchored.anchor_id, "o2");
    assert.equal(obAnchored.total_messages, 5);
    assert.equal(obAnchored.has_more, true);
    const obAll = store.turns("ob-pi-1", { limit: 20, offset: 0 });
    assert.deepEqual(obAll.messages.map((m) => m.id), ["o0", "o1", "o2", "o3", "o4"]);
    assert.equal(obAll.total_messages, 5);
    assert.equal(obAll.has_more, false);

    // 8. sql targeting obelisk
    const obSql = store.sql("SELECT COUNT(*) AS c FROM sessions", [], { target: "obelisk" });
    assert.equal(Number(obSql[0].c), 3);

    // 9. Error degradation when Obelisk DB is corrupted
    const corruptCfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
        obelisk: { enable: true, dbPath: corruptObeliskPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });
    const corruptStore = createStoreApi(corruptCfg);
    const degradedOv = corruptStore.overview();
    assert.equal(degradedOv.local.sessionCount, 2);
    assert.equal(degradedOv.obelisk.dbPath, corruptObeliskPath);
    assert.ok(typeof degradedOv.obelisk.error === "string" && degradedOv.obelisk.error.length > 0);
    assert.deepEqual(corruptStore.sessions().map((s) => s.id), ["agy:shared-uuid-1", "alma:t1"]);
    assert.ok(corruptStore.search({ query: "squircle" }).every((h) => h.source === "alma"));
    assert.ok(corruptStore.recentMessages({ sinceIso: "2026-12-20T00:00:00.000Z" }).every((m) => !m.source.startsWith("obelisk:")));
    assert.deepEqual(corruptStore.recentUserConversations().map((c) => c.session_id), ["agy:shared-uuid-1", "alma:t1"]);
    assert.equal(corruptStore.turns("ob-pi-1"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("openArchiveDb migrates legacy database without last_user_at_ms, backfills once, and preserves recentUserConversations parity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-legacy-mig-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
      },
    });
    fs.mkdirSync(path.dirname(cfg.archiveDbPath), { recursive: true });

    const t1 = Date.parse("2026-12-18T10:00:00.000Z");
    const t2 = Date.parse("2026-12-19T12:00:00.000Z");
    const t3 = Date.parse("2026-12-20T14:00:00.000Z");
    const t4 = Date.parse("2026-12-21T16:00:00.000Z");

    // Seed a legacy archive.sqlite without sessions.last_user_at_ms or idx_sessions_last_user_ms
    const legacyDb = new DatabaseSync(cfg.archiveDbPath);
    legacyDb.exec(`
      CREATE TABLE ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        project TEXT,
        created_at TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        source TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        search_text TEXT NOT NULL,
        model TEXT,
        created_at TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_messages_session_turn ON messages(session_id, turn_index);
      CREATE INDEX idx_messages_created_ms ON messages(created_at_ms, id);
      CREATE INDEX idx_sessions_updated_ms ON sessions(updated_at_ms);
    `);

    const insertSession = legacyDb.prepare(
      "INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertMsg = legacyDb.prepare(
      "INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );

    insertSession.run("legacy-older", "alma", "Older Topic", null, new Date(t1).toISOString(), t1, new Date(t4).toISOString(), t4, 2);
    insertMsg.run("lm1", "legacy-older", 0, "alma", "user", "Explain SQLite B-tree indexes", "explain sqlite b-tree indexes", null, new Date(t1).toISOString(), t1);
    insertMsg.run("lm2", "legacy-older", 1, "alma", "assistant", "Assistant reply much later", "assistant reply much later", null, new Date(t4).toISOString(), t4);

    insertSession.run("legacy-newer", "alma", "Newer Topic", "/repo/app", new Date(t2).toISOString(), t2, new Date(t3).toISOString(), t3, 2);
    insertMsg.run("lm3", "legacy-newer", 0, "alma", "user", "First prompt in newer session", "first prompt in newer session", null, new Date(t2).toISOString(), t2);
    insertMsg.run("lm4", "legacy-newer", 1, "alma", "user", "Second prompt in newer session", "second prompt in newer session", null, new Date(t3).toISOString(), t3);

    insertSession.run("legacy-no-user", "alma", "System Only", null, new Date(t4).toISOString(), t4, new Date(t4).toISOString(), t4, 1);
    insertMsg.run("lm5", "legacy-no-user", 0, "alma", "assistant", "Background system message", "background system message", null, new Date(t4).toISOString(), t4);

    // Compute baseline expected ordering using the legacy aggregate query before migration
    const legacyExpected = legacyDb
      .prepare(
        `SELECT s.id, MAX(m.created_at_ms) AS last_user_ms
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.role = 'user'
         GROUP BY m.session_id
         ORDER BY last_user_ms DESC`,
      )
      .all();
    legacyDb.close();

    // Opening via openArchiveDb migrates schema and backfills last_user_at_ms
    const migratedDb = openArchiveDb(cfg.archiveDbPath);
    try {
      const cols = migratedDb.prepare("PRAGMA table_info(sessions)").all();
      assert.ok(cols.some((c) => c.name === "last_user_at_ms"));

      const indexes = migratedDb.prepare("PRAGMA index_list(sessions)").all();
      assert.ok(indexes.some((idx) => idx.name === "idx_sessions_last_user_ms"));

      assert.deepEqual(getMeta(migratedDb, "migration:sessions_last_user_at_ms_v1"), { completed: true });

      const rows = migratedDb.prepare("SELECT id, last_user_at_ms FROM sessions ORDER BY id").all();
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.last_user_at_ms]));
      assert.equal(byId["legacy-older"], t1);
      assert.equal(byId["legacy-newer"], t3);
      assert.equal(byId["legacy-no-user"], null);
    } finally {
      migratedDb.close();
    }

    // Verify recentUserConversations and buildRecentConversations match legacy ordering
    const store = createStoreApi(cfg);
    const recent = store.recentUserConversations({ limit: 20 });
    assert.deepEqual(
      recent.map((c) => ({ id: c.session_id, last_user_ms: c.last_user_ms })),
      legacyExpected.map((r) => ({ id: r.id, last_user_ms: Number(r.last_user_ms) })),
    );

    const built = buildRecentConversations(cfg);
    assert.equal(built.sessionCount, 2);
    const lines = built.markdown.split("\n");
    assert.match(lines[0], /Newer Topic.*First prompt in newer session \|\|\|\| Second prompt in newer session/);
    assert.match(lines[1], /Older Topic.*Explain SQLite B-tree indexes/);

    // Verify subsequent opens do not re-run the backfill once migration metadata is recorded
    const rawCheck = new DatabaseSync(cfg.archiveDbPath);
    rawCheck.prepare("UPDATE sessions SET last_user_at_ms = ? WHERE id = ?").run(999, "legacy-older");
    rawCheck.close();

    const reopened = openArchiveDb(cfg.archiveDbPath);
    try {
      const sentinel = reopened.prepare("SELECT last_user_at_ms FROM sessions WHERE id = ?").get("legacy-older");
      assert.equal(sentinel.last_user_at_ms, 999);
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Obelisk store.turns() pushes pagination and anchor windowing into SQLite with tied timestamps and visibility filters", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-turns-"));
  try {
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

    const t1 = "2026-12-20T00:00:01.000Z";
    const t2 = "2026-12-20T00:00:02.000Z";
    const t3 = "2026-12-20T00:00:03.000Z";
    const t4 = "2026-12-20T00:00:04.000Z";

    obDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("ob-s1", "pi", "Obelisk Turns Test", "/repo", t1, t4, 10);

    const ins = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
    // Visible messages (m1..m7) with tied timestamps at t2 (m2, m3, m4) and t3 (m5, m6),
    // interleaved with hidden, meta, and NULL text rows that must be ignored.
    ins.run("m1", "ob-s1", "user", "msg-1", t1, "visible", 0);
    ins.run("hidden-1", "ob-s1", "assistant", "hidden-row", t2, "hidden", 0);
    ins.run("m2", "ob-s1", "assistant", "msg-2 <system-reminder>drop</system-reminder>", t2, "visible", 0);
    ins.run("meta-1", "ob-s1", "user", "meta-row", t2, "visible", 1);
    ins.run("m3", "ob-s1", "user", "msg-3", t2, "visible", 0);
    ins.run("null-1", "ob-s1", "assistant", null, t2, "visible", 0);
    ins.run("m4", "ob-s1", "assistant", "msg-4", t2, "visible", 0);
    ins.run("m5", "ob-s1", "user", "msg-5", t3, "visible", 0);
    ins.run("m6", "ob-s1", "assistant", "msg-6", t3, "visible", 0);
    ins.run("m7", "ob-s1", "user", "msg-7", t4, "visible", 0);
    // Unrelated session row to verify session_id scoping
    ins.run("other-1", "ob-other", "user", "other-session-msg", t2, "visible", 0);
    obDb.close();

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });
    const store = createStoreApi(cfg);

    // 1. Paginated reads with limit and offset across tied timestamps
    const page1 = store.turns("ob-s1", { limit: 3, offset: 0 });
    assert.equal(page1.session.source, "obelisk:pi");
    assert.deepEqual(page1.messages.map((m) => m.id), ["m1", "m2", "m3"]);
    assert.deepEqual(page1.messages.map((m) => m.turn_index), [0, 1, 2]);
    assert.equal(page1.messages[1].content, "msg-2");
    assert.equal(page1.messages[0].source, "obelisk:pi");
    assert.equal(page1.total_messages, 7);
    assert.equal(page1.has_more, true);

    const page2 = store.turns("ob-s1", { limit: 3, offset: 3 });
    assert.deepEqual(page2.messages.map((m) => m.id), ["m4", "m5", "m6"]);
    assert.deepEqual(page2.messages.map((m) => m.turn_index), [3, 4, 5]);
    assert.equal(page2.total_messages, 7);
    assert.equal(page2.has_more, true);

    const page3 = store.turns("ob-s1", { limit: 3, offset: 6 });
    assert.deepEqual(page3.messages.map((m) => m.id), ["m7"]);
    assert.deepEqual(page3.messages.map((m) => m.turn_index), [6]);
    assert.equal(page3.total_messages, 7);
    assert.equal(page3.has_more, false);

    // 2. limit = 0 and negative limit/offset clamping
    const emptyPage = store.turns("ob-s1", { limit: 0, offset: 2 });
    assert.deepEqual(emptyPage.messages, []);
    assert.equal(emptyPage.total_messages, 7);
    assert.equal(emptyPage.has_more, true);

    const negLimitPage = store.turns("ob-s1", { limit: -5, offset: -2 });
    assert.deepEqual(negLimitPage.messages, []);
    assert.equal(negLimitPage.total_messages, 7);
    assert.equal(negLimitPage.has_more, true);

    const negOffsetPage = store.turns("ob-s1", { limit: 2, offset: -3 });
    assert.deepEqual(negOffsetPage.messages.map((m) => m.id), ["m1", "m2"]);
    assert.deepEqual(negOffsetPage.messages.map((m) => m.turn_index), [0, 1]);
    assert.equal(negOffsetPage.total_messages, 7);
    assert.equal(negOffsetPage.has_more, true);

    // 3. Anchor lookup on tied timestamp (m3) with before and after
    const aroundM3 = store.turns("ob-s1", { messageId: "m3", before: 2, after: 2 });
    assert.deepEqual(aroundM3.messages.map((m) => m.id), ["m1", "m2", "m3", "m4", "m5"]);
    assert.deepEqual(aroundM3.messages.map((m) => m.turn_index), [0, 1, 2, 3, 4]);
    assert.equal("rowid" in aroundM3.messages[2], false);
    assert.equal(aroundM3.anchor_found, true);
    assert.equal(aroundM3.anchor_id, "m3");
    assert.equal(aroundM3.total_messages, 7);
    assert.equal(aroundM3.has_more, true);

    // 4. Anchor lookup with before = 0, after = 0, negative bounds, and slices starting past turn 0
    const beforeZero = store.turns("ob-s1", { messageId: "m3", before: 0, after: 2 });
    assert.deepEqual(beforeZero.messages.map((m) => m.id), ["m3", "m4", "m5"]);
    assert.deepEqual(beforeZero.messages.map((m) => m.turn_index), [2, 3, 4]);
    assert.equal(beforeZero.anchor_found, true);
    assert.equal(beforeZero.total_messages, 7);
    assert.equal(beforeZero.has_more, true);

    const afterZero = store.turns("ob-s1", { messageId: "m3", before: 2, after: 0 });
    assert.deepEqual(afterZero.messages.map((m) => m.id), ["m1", "m2", "m3"]);
    assert.deepEqual(afterZero.messages.map((m) => m.turn_index), [0, 1, 2]);
    assert.equal(afterZero.has_more, true);

    const bothZero = store.turns("ob-s1", { messageId: "m3", before: 0, after: 0 });
    assert.deepEqual(bothZero.messages.map((m) => m.id), ["m3"]);
    assert.deepEqual(bothZero.messages.map((m) => m.turn_index), [2]);
    assert.equal(bothZero.has_more, true);

    const negBounds = store.turns("ob-s1", { messageId: "m3", before: -2, after: -1 });
    assert.deepEqual(negBounds.messages.map((m) => m.id), ["m3"]);
    assert.deepEqual(negBounds.messages.map((m) => m.turn_index), [2]);

    const aroundM5 = store.turns("ob-s1", { messageId: "m5", before: 1, after: 1, limit: 1, offset: 99 });
    assert.deepEqual(aroundM5.messages.map((m) => m.id), ["m4", "m5", "m6"]);
    assert.deepEqual(aroundM5.messages.map((m) => m.turn_index), [3, 4, 5]);
    assert.equal(aroundM5.anchor_found, true);
    assert.equal(aroundM5.anchor_id, "m5");
    assert.equal(aroundM5.total_messages, 7);
    assert.equal(aroundM5.has_more, true);

    const aroundM6 = store.turns("ob-s1", { messageId: "m6", before: 1, after: 1 });
    assert.deepEqual(aroundM6.messages.map((m) => m.id), ["m5", "m6", "m7"]);
    assert.deepEqual(aroundM6.messages.map((m) => m.turn_index), [4, 5, 6]);
    assert.equal(aroundM6.anchor_found, true);
    assert.equal(aroundM6.total_messages, 7);
    assert.equal(aroundM6.has_more, false);

    // 5. Missing, hidden, meta, null-text, and cross-session messageId return structured anchor-miss envelopes (no uncapped dump)
    const missingAnchor = store.turns("ob-s1", { messageId: "does-not-exist", before: 1, after: 1 });
    assert.equal(missingAnchor.session.id, "ob-s1");
    assert.deepEqual(missingAnchor.messages, []);
    assert.equal(missingAnchor.anchor_found, false);
    assert.equal(missingAnchor.anchor_id, "does-not-exist");
    assert.equal("anchor_reason" in missingAnchor, false);
    assert.equal(missingAnchor.total_messages, 7);
    assert.equal(missingAnchor.has_more, true);

    const hiddenAnchor = store.turns("ob-s1", { messageId: "hidden-1", before: 1, after: 1 });
    assert.equal(hiddenAnchor.session.id, "ob-s1");
    assert.deepEqual(hiddenAnchor.messages, []);
    assert.equal(hiddenAnchor.anchor_found, false);
    assert.equal(hiddenAnchor.anchor_id, "hidden-1");
    assert.equal(hiddenAnchor.anchor_reason, "filtered");
    assert.equal(hiddenAnchor.total_messages, 7);
    assert.equal(hiddenAnchor.has_more, true);

    const metaAnchor = store.turns("ob-s1", { messageId: "meta-1", before: 1, after: 1 });
    assert.equal(metaAnchor.session.id, "ob-s1");
    assert.deepEqual(metaAnchor.messages, []);
    assert.equal(metaAnchor.anchor_found, false);
    assert.equal(metaAnchor.anchor_id, "meta-1");
    assert.equal(metaAnchor.anchor_reason, "filtered");
    assert.equal(metaAnchor.total_messages, 7);
    assert.equal(metaAnchor.has_more, true);

    const nullAnchor = store.turns("ob-s1", { messageId: "null-1", before: 1, after: 1 });
    assert.equal(nullAnchor.session.id, "ob-s1");
    assert.deepEqual(nullAnchor.messages, []);
    assert.equal(nullAnchor.anchor_found, false);
    assert.equal(nullAnchor.anchor_id, "null-1");
    assert.equal(nullAnchor.anchor_reason, "filtered");
    assert.equal(nullAnchor.total_messages, 7);
    assert.equal(nullAnchor.has_more, true);

    const crossSessionAnchor = store.turns("ob-s1", { messageId: "other-1", before: 1, after: 1 });
    assert.deepEqual(crossSessionAnchor.messages, []);
    assert.equal(crossSessionAnchor.anchor_found, false);
    assert.equal(crossSessionAnchor.anchor_id, "other-1");
    assert.equal("anchor_reason" in crossSessionAnchor, false);
    assert.equal(crossSessionAnchor.total_messages, 7);
    assert.equal(crossSessionAnchor.has_more, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Two-stage FTS5 CTE query plans avoid full-match join before LIMIT for local and Obelisk DBs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-plan-"));
  try {
    const cfg = loadConfig({ dataDir: path.join(root, "state") });
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const localSql = buildLocalFtsSearchSql();
      assert.match(localSql, /WITH\s+hits\s+AS\s*\(/i);

      const plan = db.prepare(`EXPLAIN QUERY PLAN ${localSql}`).all('"valgrind"', 14, 14);
      const topLevel = plan.filter((row) => Number(row.parent) === 0).map((row) => String(row.detail));
      const coroutineIdx = topLevel.findIndex((d) => /CO-ROUTINE\s+hits/i.test(d));
      const scanHitsIdx = topLevel.findIndex((d) => /SCAN\s+hits/i.test(d));
      const searchMsgIdx = topLevel.findIndex((d) => /SEARCH\s+m\b/i.test(d));

      assert.ok(coroutineIdx >= 0, `expected CO-ROUTINE hits in local plan: ${JSON.stringify(plan)}`);
      assert.ok(scanHitsIdx > coroutineIdx, `expected SCAN hits after CO-ROUTINE hits: ${JSON.stringify(plan)}`);
      assert.ok(searchMsgIdx > scanHitsIdx, `expected messages join after SCAN hits: ${JSON.stringify(plan)}`);
      assert.equal(
        topLevel.some((d) => /^USE TEMP B-TREE FOR ORDER BY$/i.test(d)),
        false,
        `expected no full-match temp B-tree sort at outer level: ${JSON.stringify(plan)}`,
      );
    });

    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    try {
      const obSql = buildObeliskFtsSearchSql([
        "m.visibility = 'visible'",
        "m.is_meta = 0",
        "m.text IS NOT NULL",
        "m.text != ''",
      ]);
      assert.match(obSql, /WITH\s+hits\s+AS\s*\(/i);

      const plan = obDb.prepare(`EXPLAIN QUERY PLAN ${obSql}`).all('"valgrind"', 56, 14);
      const topLevel = plan.filter((row) => Number(row.parent) === 0).map((row) => String(row.detail));
      const coroutineIdx = topLevel.findIndex((d) => /CO-ROUTINE\s+hits/i.test(d));
      const scanHitsIdx = topLevel.findIndex((d) => /SCAN\s+hits/i.test(d));
      const searchMsgIdx = topLevel.findIndex((d) => /SEARCH\s+m\b/i.test(d));

      assert.ok(coroutineIdx >= 0, `expected CO-ROUTINE hits in Obelisk plan: ${JSON.stringify(plan)}`);
      assert.ok(scanHitsIdx > coroutineIdx, `expected SCAN hits after CO-ROUTINE hits: ${JSON.stringify(plan)}`);
      assert.ok(searchMsgIdx > scanHitsIdx, `expected messages join after SCAN hits: ${JSON.stringify(plan)}`);
      assert.equal(
        topLevel.some((d) => /^USE TEMP B-TREE FOR ORDER BY$/i.test(d)),
        false,
        `expected no full-match temp B-tree sort at outer level: ${JSON.stringify(plan)}`,
      );
    } finally {
      obDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Local FTS5 search preserves top-K tie-break ordering and falls back accurately for since/until/source filters", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-local-fts-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
      },
    });

    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const sessions = [
      { id: "s-alma", source: "alma", title: "Alma session", created_at_ms: baseMs, updated_at_ms: baseMs },
      { id: "s-agy", source: "antigravity", title: "Antigravity session", created_at_ms: baseMs, updated_at_ms: baseMs },
    ];
    const messages = [];

    // 25 high-ranking Alma messages outside the target time window (exceeds candidateLimit = 2 * 10 = 20)
    for (let i = 0; i < 25; i += 1) {
      messages.push({
        id: `alma-high-${i}`,
        session_id: "s-alma",
        source: "alma",
        role: "user",
        content: "hyperion hyperion hyperion hyperion diagnostics",
        created_at_ms: baseMs + i * 60_000,
      });
    }

    // 2 lower-ranking Antigravity messages inside a later time window with identical content (tie-break test)
    const winStartMs = Date.parse("2026-12-10T10:00:00.000Z");
    messages.push({
      id: "agy-older",
      session_id: "s-agy",
      source: "antigravity",
      role: "user",
      content: "hyperion note with extra filler words to lower bm25 score",
      created_at_ms: winStartMs,
    });
    messages.push({
      id: "agy-newer",
      session_id: "s-agy",
      source: "antigravity",
      role: "user",
      content: "hyperion note with extra filler words to lower bm25 score",
      created_at_ms: winStartMs + 3_600_000,
    });

    // 3 equal-rank unfiltered tie-break messages with a distinct token
    for (let i = 0; i < 3; i += 1) {
      messages.push({
        id: `tie-${i}`,
        session_id: "s-alma",
        source: "alma",
        role: "user",
        content: "zephyrus exact match",
        created_at_ms: baseMs + (i + 1) * 1_000,
      });
    }

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, { sessions, messages });
    });

    const store = createStoreApi(cfg);

    // Unfiltered top-K tie-break: equal BM25 ranks ordered by created_at_ms DESC
    const tieHits = store.search({ query: "zephyrus", limit: 3, includeObelisk: false });
    assert.deepEqual(
      tieHits.map((h) => h.id),
      ["tie-2", "tie-1", "tie-0"],
    );

    // Filtered by source where top 25 global hits are from another source -> fallback must find both
    const sourceHits = store.search({
      query: "hyperion",
      source: "antigravity",
      limit: 2,
      includeObelisk: false,
    });
    assert.deepEqual(
      sourceHits.map((h) => h.id),
      ["agy-newer", "agy-older"],
    );

    // Filtered by since/until window where top 25 global hits fall outside window -> fallback must find both
    const windowHits = store.search({
      query: "hyperion",
      since: "2026-12-10T00:00:00.000Z",
      until: "2026-12-10T23:59:59.999Z",
      limit: 2,
      includeObelisk: false,
    });
    assert.deepEqual(
      windowHits.map((h) => h.id),
      ["agy-newer", "agy-older"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Obelisk FTS5 search handles visibility filtering, tie-break ordering, and filtered fallback accurately", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-fts-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    const insertSess = obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertMsg = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertFts = obDb.prepare("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)");

    obDb.exec("BEGIN IMMEDIATE;");
    insertSess.run("ob-pi", "pi", "Pi session", "/repo/pi", "2026-12-01T00:00:00.000Z", "2026-12-15T00:00:00.000Z", 50);
    insertSess.run("ob-codex", "codex", "Codex session", "/repo/codex", "2026-12-10T00:00:00.000Z", "2026-12-15T00:00:00.000Z", 10);

    let rowid = 1;
    const addObMsg = (uuid, sessionId, text, timestamp, { visibility = "visible", isMeta = 0, ftsText = text } = {}) => {
      insertMsg.run(uuid, sessionId, "user", text, timestamp, visibility, isMeta);
      insertFts.run(rowid, ftsText);
      rowid += 1;
    };

    // 15 hidden/meta/empty high-ranking rows (exceeds unfiltered over-fetch = 2 * 4 = 8 for limit = 2)
    for (let i = 0; i < 15; i += 1) {
      const visibility = i % 3 === 0 ? "hidden" : "visible";
      const isMeta = i % 3 === 1 ? 1 : 0;
      const text = i % 3 === 2 ? "" : "solaris solaris solaris solaris hidden";
      addObMsg(
        `ob-invisible-${i}`,
        "ob-pi",
        text,
        `2026-12-01T00:${String(i).padStart(2, "0")}:00.000Z`,
        { visibility, isMeta, ftsText: "solaris solaris solaris solaris hidden" },
      );
    }

    // 2 visible rows with lower BM25 rank and equal score (tests visibility fallback + timestamp DESC tie-break)
    addObMsg("ob-vis-older", "ob-pi", "solaris visible note with extra words", "2026-12-02T10:00:00.000Z");
    addObMsg("ob-vis-newer", "ob-pi", "solaris visible note with extra words", "2026-12-02T12:00:00.000Z");

    // 25 high-ranking visible pi rows outside codex subSource & time window (exceeds filtered over-fetch = 2 * 10 = 20)
    for (let i = 0; i < 25; i += 1) {
      addObMsg(
        `ob-pi-high-${i}`,
        "ob-pi",
        "quasar quasar quasar quasar diagnostics",
        `2026-12-03T00:${String(i).padStart(2, "0")}:00.000Z`,
      );
    }

    // 2 lower-ranking visible codex rows inside later time window
    addObMsg("ob-codex-older", "ob-codex", "quasar codex note with extra filler words", "2026-12-12T08:00:00.000Z");
    addObMsg("ob-codex-newer", "ob-codex", "quasar codex note with extra filler words", "2026-12-12T09:00:00.000Z");
    obDb.exec("COMMIT;");

    obDb.close();

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false },
      },
    });
    const store = createStoreApi(cfg);

    // Unfiltered Obelisk search must skip all 15 hidden/meta/empty hits and fall back to return both visible hits
    const visHits = store.search({ query: "solaris", source: "obelisk", limit: 2, includeObelisk: true });
    assert.deepEqual(
      visHits.map((h) => h.id),
      ["ob-vis-newer", "ob-vis-older"],
    );

    // Filtered by obelisk:<subSource> + since/until -> fallback must return both codex hits in timestamp DESC order
    const subSourceHits = store.search({
      query: "quasar",
      source: "obelisk:codex",
      since: "2026-12-12T00:00:00.000Z",
      until: "2026-12-12",
      limit: 2,
      includeObelisk: true,
    });
    assert.deepEqual(
      subSourceHits.map((h) => h.id),
      ["ob-codex-newer", "ob-codex-older"],
    );
    assert.equal(subSourceHits[0].source, "obelisk:codex");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("searchLocalDb runs AND-first FTS5 pass, skips OR when satisfied, backfills uniquely on OR fallback, and preserves rawFts/single-term behavior", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-and-local-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
      },
    });

    const baseMs = Date.parse("2026-12-15T00:00:00.000Z");
    const sessions = [
      { id: "s-local", source: "alma", title: "Local AND-first", created_at_ms: baseMs, updated_at_ms: baseMs },
      { id: "s-other", source: "antigravity", title: "Other source", created_at_ms: baseMs, updated_at_ms: baseMs },
    ];
    const messages = [
      // 3 conjunctive matches with extra filler words (lower BM25 than OR-only spam below)
      {
        id: "and-1",
        session_id: "s-local",
        source: "alma",
        role: "user",
        content: "alpha filler words filler words filler words beta one",
        created_at_ms: baseMs + 1000,
      },
      {
        id: "and-2",
        session_id: "s-local",
        source: "alma",
        role: "user",
        content: "alpha filler words filler words filler words beta two",
        created_at_ms: baseMs + 2000,
      },
      {
        id: "and-3",
        session_id: "s-local",
        source: "alma",
        role: "user",
        content: "alpha filler words filler words filler words beta three",
        created_at_ms: baseMs + 3000,
      },
      // 4 high-BM25 single-term matches (would outrank and-1..3 under unconditional OR)
      {
        id: "or-only-1",
        session_id: "s-local",
        source: "alma",
        role: "user",
        content: "alpha alpha alpha alpha alpha",
        created_at_ms: baseMs + 4000,
      },
      {
        id: "or-only-2",
        session_id: "s-local",
        source: "alma",
        role: "user",
        content: "alpha alpha alpha alpha",
        created_at_ms: baseMs + 5000,
      },
      {
        id: "or-only-3",
        session_id: "s-local",
        source: "alma",
        role: "user",
        content: "beta beta beta beta",
        created_at_ms: baseMs + 6000,
      },
      {
        id: "or-only-other-source",
        session_id: "s-other",
        source: "antigravity",
        role: "user",
        content: "alpha beta antigravity match",
        created_at_ms: baseMs + 7000,
      },
    ];

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, { sessions, messages });

      const spyFtsExprs = [];
      const spiedDb = {
        prepare(sql) {
          const stmt = db.prepare(sql);
          if (!/messages_fts\s+MATCH\s+\?/i.test(sql)) return stmt;
          return {
            all(...args) {
              spyFtsExprs.push(String(args[0] ?? ""));
              return stmt.all(...args);
            },
            get(...args) {
              return stmt.get(...args);
            },
          };
        },
      };

      // 1. AND satisfies safeLimit (3) -> executes ONLY AND pass, never OR pass
      spyFtsExprs.length = 0;
      const andSatisfied = searchLocalDb(spiedDb, { query: "alpha beta", source: "alma", limit: 3 });
      assert.equal(andSatisfied.length, 3);
      assert.deepEqual(
        new Set(andSatisfied.map((r) => r.id)),
        new Set(["and-1", "and-2", "and-3"]),
      );
      assert.deepEqual(spyFtsExprs, ['"alpha" AND "beta"']);

      // 2. AND returns fewer than safeLimit (3 < 5) -> falls back to OR, preserves Phase 1 first, deduplicates IDs
      spyFtsExprs.length = 0;
      const backfilled = searchLocalDb(spiedDb, { query: "alpha beta", source: "alma", limit: 5 });
      assert.equal(backfilled.length, 5);
      assert.equal(new Set(backfilled.map((r) => r.id)).size, 5, "merged results must not contain duplicate IDs");
      assert.deepEqual(
        backfilled.slice(0, 3).map((r) => r.id),
        andSatisfied.map((r) => r.id),
        "Phase 1 AND hits must be preserved at the front in their original order",
      );
      assert.deepEqual(spyFtsExprs, ['"alpha" AND "beta"', '"alpha" OR "beta"']);

      // 3. rawFts: true executes single-pass verbatim expression
      spyFtsExprs.length = 0;
      const rawHits = searchLocalDb(spiedDb, { query: '"alpha" OR "beta"', source: "alma", limit: 3, rawFts: true });
      assert.equal(rawHits.length, 3);
      assert.deepEqual(spyFtsExprs, ['"alpha" OR "beta"']);

      // 4. Single-term query executes single-pass
      spyFtsExprs.length = 0;
      const singleTermHits = searchLocalDb(spiedDb, { query: "alpha", source: "alma", limit: 3 });
      assert.equal(singleTermHits.length, 3);
      assert.deepEqual(spyFtsExprs, ['"alpha"']);

      // 5. Blank query skips FTS and returns recent messages; stopword-only query returns []
      spyFtsExprs.length = 0;
      const blankHits = searchLocalDb(spiedDb, { query: "   ", source: "alma", limit: 2 });
      assert.equal(blankHits.length, 2);
      assert.deepEqual(spyFtsExprs, []);

      spyFtsExprs.length = 0;
      const stopwordHits = searchLocalDb(spiedDb, { query: "the and for", source: "alma", limit: 2 });
      assert.deepEqual(stopwordHits, []);
      assert.deepEqual(spyFtsExprs, []);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("searchObeliskDb runs AND-first without synthetic CJK bigrams, falls back to OR with dedup, and preserves rawFts/single-term behavior", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-and-obelisk-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    try {
      const t0 = "2026-12-15T00:00:00.000Z";
      obDb
        .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("ob-s1", "pi", "Obelisk Two-Phase", "/repo", t0, t0, 12);

      const ins = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insFts = obDb.prepare("INSERT INTO messages_fts(rowid, text) VALUES (?, ?)");
      const addRow = (uuid, text, ts, visibility = "visible", isMeta = 0) => {
        const res = ins.run(uuid, "ob-s1", "user", text, ts, visibility, isMeta);
        insFts.run(res.lastInsertRowid, text);
      };

      // Background rows so both query terms have positive IDF in BM25
      for (let i = 0; i < 15; i += 1) {
        addRow(`ob-bg-${i}`, `unrelated background discussion entry number ${i}`, `2026-12-15T00:00:${String(i + 1).padStart(2, "0")}.000Z`);
      }

      // Mixed CJK+Latin conjunctive matches (both 4-char CJK run and 6-char CJK run) with extra filler words
      addRow("ob-cjk-1", "讨论了 记忆检索 和 sqlite 相关的大量背景细节说明一 extra filler words", "2026-12-15T00:01:00.000Z");
      addRow("ob-cjk-2", "讨论了 记忆检索 和 sqlite 相关的大量背景细节说明二 extra filler words", "2026-12-15T00:02:00.000Z");
      addRow("ob-long-cjk-1", "设计了 内存检索优化方案 与 sqlite 的结合细节一 extra filler words", "2026-12-15T00:03:00.000Z");
      addRow("ob-long-cjk-2", "设计了 内存检索优化方案 与 sqlite 的结合细节二 extra filler words", "2026-12-15T00:04:00.000Z");

      // Hidden/meta row that matches AND terms but must be filtered out by OBELISK_VISIBLE_MESSAGE_FILTER
      addRow("ob-hidden-cjk", "记忆检索 sqlite hidden", "2026-12-15T00:05:00.000Z", "hidden", 0);

      // High-BM25 single-term rows that genuinely outrank the conjunctive rows under unconditional OR
      addRow("ob-or-spam-1", "记忆检索 记忆检索 记忆检索 记忆检索", "2026-12-15T00:06:00.000Z");
      addRow("ob-or-spam-2", "记忆检索 记忆检索 记忆检索", "2026-12-15T00:07:00.000Z");
      addRow("ob-or-spam-3", "sqlite sqlite sqlite sqlite", "2026-12-15T00:08:00.000Z");
      addRow("ob-or-spam-4", "sqlite sqlite sqlite", "2026-12-15T00:09:00.000Z");
    } finally {
      obDb.close();
    }

    // 1. Mixed 4-char CJK + Latin: AND satisfies limit=2 without synthetic bigrams, skipping OR spam
    const cjkAndHits = searchObeliskDb(obeliskDbPath, { query: "记忆检索 sqlite", limit: 2 });
    assert.deepEqual(
      new Set(cjkAndHits.map((r) => r.id)),
      new Set(["ob-cjk-1", "ob-cjk-2"]),
    );

    // 2. Mixed 6-char CJK + Latin: AND satisfies limit=2 using original CJK run without synthetic bigrams
    const longCjkAndHits = searchObeliskDb(obeliskDbPath, { query: "内存检索优化方案 sqlite", limit: 2 });
    assert.deepEqual(
      new Set(longCjkAndHits.map((r) => r.id)),
      new Set(["ob-long-cjk-1", "ob-long-cjk-2"]),
    );

    // 3. When AND returns fewer than limit (2 < 4), OR fallback backfills uniquely with Phase 1 first
    const backfilled = searchObeliskDb(obeliskDbPath, { query: "记忆检索 sqlite", limit: 4 });
    assert.equal(backfilled.length, 4);
    assert.equal(new Set(backfilled.map((r) => r.id)).size, 4, "Obelisk merged results must not duplicate IDs");
    assert.deepEqual(
      backfilled.slice(0, 2).map((r) => r.id),
      cjkAndHits.map((r) => r.id),
      "Phase 1 AND hits must remain at the front",
    );
    assert.equal(
      backfilled.some((r) => r.id === "ob-hidden-cjk"),
      false,
      "Hidden Obelisk rows must never be returned",
    );

    // 4. rawFts: true preserves raw OR ranking (returns high-BM25 sqlite spam first)
    const rawOrHits = searchObeliskDb(obeliskDbPath, {
      query: '"sqlite" OR "记忆检索"',
      limit: 2,
      rawFts: true,
    });
    assert.equal(rawOrHits.length, 2);
    assert.ok(rawOrHits.every((r) => r.id.startsWith("ob-or-spam-")));

    // 5. Single-term query behaves identically
    const singleHits = searchObeliskDb(obeliskDbPath, { query: "sqlite", limit: 2 });
    assert.equal(singleHits.length, 2);
    assert.ok(singleHits.every((r) => r.id.startsWith("ob-or-spam-")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("messages(source) covering index, query plan, and store.overview().local accuracy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-msg-source-idx-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
      },
    });
    const store = createStoreApi(cfg);

    // 1. Missing archive returns zeroed stats
    assert.deepEqual(store.overview().local, {
      sessionCount: 0,
      messageCount: 0,
      explicitMemoryCount: 0,
      earliestAt: null,
      latestAt: null,
      bySource: [],
    });

    // 2. Empty initialized archive creates idx_messages_source, uses covering index, and returns zeroed stats
    const db = openArchiveDb(cfg.archiveDbPath);
    try {
      const indexes = db.prepare("PRAGMA index_list(messages)").all();
      assert.ok(indexes.some((idx) => idx.name === "idx_messages_source"));

      const plan = db
        .prepare("EXPLAIN QUERY PLAN SELECT source, COUNT(*) AS c FROM messages GROUP BY source ORDER BY source")
        .all();
      const details = plan.map((row) => String(row.detail || "")).join(" | ");
      assert.match(details, /COVERING INDEX idx_messages_source/);
      assert.doesNotMatch(details, /USE TEMP B-TREE FOR GROUP BY/i);
    } finally {
      db.close();
    }

    assert.deepEqual(store.overview().local, {
      sessionCount: 0,
      messageCount: 0,
      explicitMemoryCount: 0,
      earliestAt: null,
      latestAt: null,
      bySource: [],
    });

    // 3. Multi-source archive returns exact counts, timestamps, and alphabetically sorted bySource
    const t1 = Date.parse("2026-12-18T08:00:00.000Z");
    const t2 = Date.parse("2026-12-19T09:30:00.000Z");
    const t3 = Date.parse("2026-12-20T14:45:00.000Z");
    const t4 = Date.parse("2026-12-21T18:15:00.000Z");

    const db2 = openArchiveDb(cfg.archiveDbPath);
    try {
      ingestBatch(db2, {
        sessions: [
          { id: "s-pi", source: "pi", title: "Pi session", created_at_ms: t2, updated_at_ms: t4 },
          { id: "s-alma", source: "alma", title: "Alma session", created_at_ms: t1, updated_at_ms: t3 },
          { id: "s-ag", source: "antigravity", title: "AG session", created_at_ms: t3, updated_at_ms: t3 },
        ],
        messages: [
          { id: "m1", session_id: "s-pi", source: "pi", role: "user", content: "Pi prompt 1", created_at_ms: t2 },
          { id: "m2", session_id: "s-pi", source: "pi", role: "assistant", content: "Pi reply 1", created_at_ms: t4 },
          { id: "m3", session_id: "s-alma", source: "alma", role: "user", content: "Alma prompt 1", created_at_ms: t1 },
          { id: "m4", session_id: "s-alma", source: "alma", role: "assistant", content: "Alma reply 1", created_at_ms: t2 },
          { id: "m5", session_id: "s-alma", source: "alma", role: "user", content: "Alma prompt 2", created_at_ms: t3 },
          { id: "m6", session_id: "s-ag", source: "antigravity", role: "user", content: "AG prompt 1", created_at_ms: t3 },
          // Message whose source differs from its parent session's source is still grouped by messages.source
          { id: "m7", session_id: "s-ag", source: "custom", role: "assistant", content: "Custom source reply", created_at_ms: t4 },
        ],
      });
    } finally {
      db2.close();
    }

    assert.deepEqual(store.overview().local, {
      sessionCount: 3,
      messageCount: 7,
      explicitMemoryCount: 0,
      earliestAt: new Date(t1).toISOString(),
      latestAt: new Date(t4).toISOString(),
      bySource: [
        { source: "alma", count: 3 },
        { source: "antigravity", count: 1 },
        { source: "custom", count: 1 },
        { source: "pi", count: 2 },
      ],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("openArchiveDb adds idx_messages_source to pre-existing databases that lack it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-legacy-msg-source-"));
  try {
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
      },
    });
    fs.mkdirSync(path.dirname(cfg.archiveDbPath), { recursive: true });

    const t1 = Date.parse("2026-12-19T10:00:00.000Z");
    const t2 = Date.parse("2026-12-20T12:00:00.000Z");

    // Seed a pre-existing database without idx_messages_source
    const legacyDb = new DatabaseSync(cfg.archiveDbPath);
    try {
      legacyDb.exec(`
        CREATE TABLE ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          project TEXT,
          created_at TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          message_count INTEGER NOT NULL DEFAULT 0,
          last_user_at_ms INTEGER
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          turn_index INTEGER NOT NULL,
          source TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          search_text TEXT NOT NULL,
          model TEXT,
          created_at TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_messages_session_turn ON messages(session_id, turn_index);
        CREATE INDEX idx_messages_created_ms ON messages(created_at_ms, id);
        CREATE INDEX idx_sessions_updated_ms ON sessions(updated_at_ms);
        CREATE INDEX idx_sessions_last_user_ms ON sessions(last_user_at_ms DESC);
      `);
      legacyDb.prepare(
        "INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("s1", "pi", "Legacy session", null, new Date(t1).toISOString(), t1, new Date(t2).toISOString(), t2, 2, t1);
      const insertMsg = legacyDb.prepare(
        "INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      insertMsg.run("m1", "s1", 0, "pi", "user", "Legacy pi message", "legacy pi message", null, new Date(t1).toISOString(), t1);
      insertMsg.run("m2", "s1", 1, "alma", "assistant", "Legacy alma message", "legacy alma message", null, new Date(t2).toISOString(), t2);

      const beforeIndexes = legacyDb.prepare("PRAGMA index_list(messages)").all();
      assert.equal(beforeIndexes.some((idx) => idx.name === "idx_messages_source"), false);
    } finally {
      legacyDb.close();
    }

    // Opening via openArchiveDb creates idx_messages_source automatically
    const migratedDb = openArchiveDb(cfg.archiveDbPath);
    try {
      const afterIndexes = migratedDb.prepare("PRAGMA index_list(messages)").all();
      assert.ok(afterIndexes.some((idx) => idx.name === "idx_messages_source"));

      const plan = migratedDb
        .prepare("EXPLAIN QUERY PLAN SELECT source, COUNT(*) AS c FROM messages GROUP BY source ORDER BY source")
        .all();
      const details = plan.map((row) => String(row.detail || "")).join(" | ");
      assert.match(details, /COVERING INDEX idx_messages_source/);
      assert.doesNotMatch(details, /USE TEMP B-TREE FOR GROUP BY/i);
    } finally {
      migratedDb.close();
    }

    // Re-opening is idempotent and overview() returns exact pre-existing data
    const store = createStoreApi(cfg);
    assert.deepEqual(store.overview().local, {
      sessionCount: 1,
      messageCount: 2,
      explicitMemoryCount: 0,
      earliestAt: new Date(t1).toISOString(),
      latestAt: new Date(t2).toISOString(),
      bySource: [
        { source: "alma", count: 1 },
        { source: "pi", count: 1 },
      ],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Fresh DB creates external-content single-column messages_fts with no duplicate content shadow table", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-fresh-"));
  try {
    const cfg = loadConfig({ dataDir: path.join(root, "state") });
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const ftsDef = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
        .get();
      assert.ok(ftsDef, "expected messages_fts virtual table");
      assert.match(ftsDef.sql, /content\s*=\s*'messages'/i);
      assert.match(ftsDef.sql, /content_rowid\s*=\s*'rowid'/i);
      assert.match(ftsDef.sql, /tokenize\s*=\s*'unicode61'/i);

      const contentShadow = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts_content'")
        .get();
      assert.equal(contentShadow, undefined, "external-content FTS5 must not create messages_fts_content");

      const trigger = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_fts_ad'")
        .get();
      assert.ok(trigger, "expected AFTER DELETE trigger messages_fts_ad");
      assert.match(trigger.sql, /AFTER\s+DELETE\s+ON\s+messages/i);

      assert.deepEqual(getMeta(db, "migration:messages_fts_external_content_v1"), { completed: true });

      const nowMs = Date.now();
      ingestBatch(db, {
        sessions: [
          {
            id: "alma:fresh-1",
            source: "alma",
            title: "数据库架构迁移 Architecture",
            project: "/work/repo",
            created_at_ms: nowMs,
            updated_at_ms: nowMs + 1000,
          },
        ],
        messages: [
          {
            id: "m-fresh-1",
            session_id: "alma:fresh-1",
            source: "alma",
            role: "user",
            content: "First message body with alpha token",
            created_at_ms: nowMs,
          },
          {
            id: "m-fresh-2",
            session_id: "alma:fresh-1",
            source: "alma",
            role: "assistant",
            content: "Second reply covering 索引优化 details",
            created_at_ms: nowMs + 500,
          },
        ],
      });

      const stored = db.prepare("SELECT id, content, search_text FROM messages ORDER BY turn_index ASC").all();
      assert.equal(stored[0].content, "First message body with alpha token");
      assert.equal(stored[1].content, "Second reply covering 索引优化 details");

      const titleHits = searchLocalDb(db, { query: "数据库架构", limit: 10 });
      assert.equal(titleHits.length, 2);

      const bodyHits = searchLocalDb(db, { query: "索引优化", limit: 10 });
      assert.equal(bodyHits.length, 1);
      assert.equal(bodyHits[0].id, "m-fresh-2");

      // External-content FTS5 integrity check must pass
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Legacy contentful messages_fts DB migrates automatically and idempotently on openArchiveDb", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-migrate-"));
  try {
    const cfg = loadConfig({ dataDir: path.join(root, "state") });
    fs.mkdirSync(path.dirname(cfg.archiveDbPath), { recursive: true });

    // Seed a legacy DB with contentful multi-column messages_fts and body-only messages.search_text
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
        created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        message_id UNINDEXED, session_id UNINDEXED, source UNINDEXED, role UNINDEXED,
        title, content, search_text, tokenize = 'unicode61'
      );
    `);

    const t0 = "2026-12-20T10:00:00.000Z";
    const t0Ms = Date.parse(t0);
    legacy.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "alma:leg-1", "alma", "NixOS 存储优化", "/work/nix", t0, t0Ms, t0, t0Ms, 2, t0Ms,
    );
    legacy.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "alma:leg-empty-title", "alma", "", "/work/nix", t0, t0Ms, t0, t0Ms, 1, t0Ms,
    );
    legacy.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "m-leg-1", "alma:leg-1", 0, "alma", "user", "Check zpool scrub status", "Check zpool scrub status", null, t0, t0Ms,
    );
    legacy.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "m-leg-2", "alma:leg-1", 1, "alma", "assistant", "All pools healthy", "All pools healthy", null, t0, t0Ms + 1000,
    );
    legacy.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "m-leg-3", "alma:leg-empty-title", 0, "alma", "user", "Standalone untitled note", "Standalone untitled note", null, t0, t0Ms + 2000,
    );
    legacy.prepare("INSERT INTO messages_fts VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m-leg-1", "alma:leg-1", "alma", "user", "NixOS 存储优化 存储 储优 优化", "Check zpool scrub status", "Check zpool scrub status",
    );
    legacy.prepare("INSERT INTO messages_fts VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m-leg-2", "alma:leg-1", "alma", "assistant", "NixOS 存储优化 存储 储优 优化", "All pools healthy", "All pools healthy",
    );
    legacy.prepare("INSERT INTO messages_fts VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m-leg-3", "alma:leg-empty-title", "alma", "user", "", "Standalone untitled note", "Standalone untitled note",
    );
    // Confirm legacy DB actually had messages_fts_content before migration
    assert.ok(
      legacy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts_content'").get(),
    );
    legacy.close();

    // First open triggers one-time migration
    let searchTextsAfterFirstOpen;
    withArchiveDb(cfg.archiveDbPath, (db) => {
      assert.deepEqual(getMeta(db, "migration:messages_fts_external_content_v1"), { completed: true });

      const ftsDef = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
        .get();
      assert.match(ftsDef.sql, /content\s*=\s*'messages'/i);
      assert.match(ftsDef.sql, /content_rowid\s*=\s*'rowid'/i);
      assert.equal(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts_content'").get(),
        undefined,
      );

      // Raw display content must remain untouched
      const rows = db.prepare("SELECT id, content, search_text FROM messages ORDER BY id ASC").all();
      assert.equal(rows[0].content, "Check zpool scrub status");
      assert.equal(rows[1].content, "All pools healthy");
      assert.equal(rows[2].content, "Standalone untitled note");
      searchTextsAfterFirstOpen = rows.map((r) => [r.id, r.search_text]);

      // Both message content and session titles (English + CJK) match
      const bodyHits = searchLocalDb(db, { query: "zpool scrub", limit: 10 });
      assert.equal(bodyHits.length, 1);
      assert.equal(bodyHits[0].id, "m-leg-1");

      const titleHits = searchLocalDb(db, { query: "存储优化", limit: 10 });
      assert.equal(titleHits.length, 2);
      assert.deepEqual(new Set(titleHits.map((h) => h.id)), new Set(["m-leg-1", "m-leg-2"]));

      const untitledHits = searchLocalDb(db, { query: "Standalone", limit: 10 });
      assert.equal(untitledHits.length, 1);
      assert.equal(untitledHits[0].id, "m-leg-3");

      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');");
    });

    // Second open is idempotent: search_text is not modified again and integrity-check still passes
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const rows = db.prepare("SELECT id, search_text FROM messages ORDER BY id ASC").all();
      assert.deepEqual(
        rows.map((r) => [r.id, r.search_text]),
        searchTextsAfterFirstOpen,
      );
      const titleHits = searchLocalDb(db, { query: "NixOS 存储优化", limit: 10 });
      assert.equal(titleHits.length, 2);
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Cascading session delete fires messages_fts_ad trigger and passes FTS5 integrity-check", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-delete-"));
  try {
    const cfg = loadConfig({ dataDir: path.join(root, "state") });
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const nowMs = Date.now();
      ingestBatch(db, {
        sessions: [
          {
            id: "alma:del-1",
            source: "alma",
            title: "Ephemeral Cascade Session",
            project: "/work/tmp",
            created_at_ms: nowMs,
            updated_at_ms: nowMs + 1000,
          },
          {
            id: "alma:keep-1",
            source: "alma",
            title: "Retained Session",
            project: "/work/keep",
            created_at_ms: nowMs,
            updated_at_ms: nowMs + 1000,
          },
        ],
        messages: [
          {
            id: "m-del-1",
            session_id: "alma:del-1",
            source: "alma",
            role: "user",
            content: "ephemeral cascade alpha payload",
            created_at_ms: nowMs,
          },
          {
            id: "m-del-2",
            session_id: "alma:del-1",
            source: "alma",
            role: "assistant",
            content: "ephemeral cascade beta response",
            created_at_ms: nowMs + 500,
          },
          {
            id: "m-keep-1",
            session_id: "alma:keep-1",
            source: "alma",
            role: "user",
            content: "retained permanent gamma payload",
            created_at_ms: nowMs + 600,
          },
        ],
      });

      assert.equal(searchLocalDb(db, { query: "ephemeral cascade", limit: 10 }).length, 2);
      assert.equal(searchLocalDb(db, { query: "retained permanent", limit: 10 }).length, 1);

      // Cascade delete session -> deletes messages -> AFTER DELETE trigger cleans messages_fts
      db.prepare("DELETE FROM sessions WHERE id = ?").run("alma:del-1");

      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get("alma:del-1").c, 0);
      assert.equal(searchLocalDb(db, { query: "ephemeral cascade", limit: 10 }).length, 0);
      assert.equal(searchLocalDb(db, { query: "retained permanent", limit: 10 }).length, 1);

      // FTS5 integrity check must pass with no errors after cascaded deletes
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("openArchiveDb creates idx_messages_user_session_turn on fresh and pre-existing archives and windowed queries use expected plans", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-user-turn-index-"));
  try {
    // 1. Fresh archive database creates partial covering index idx_messages_user_session_turn
    const freshPath = path.join(root, "fresh", "archive.sqlite");
    const freshDb = openArchiveDb(freshPath);
    try {
      const indexes = freshDb.prepare("PRAGMA index_list(messages)").all();
      const idx = indexes.find((row) => row.name === "idx_messages_user_session_turn");
      assert.ok(idx, "fresh archive must have idx_messages_user_session_turn");
      assert.equal(idx.partial, 1);
      const indexSql = freshDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_user_session_turn'")
        .get()?.sql;
      assert.match(String(indexSql || ""), /WHERE role = 'user'/i);
    } finally {
      freshDb.close();
    }

    // 2. Pre-existing archive database without idx_messages_user_session_turn gets it on openArchiveDb
    const legacyPath = path.join(root, "legacy", "archive.sqlite");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    const t1 = Date.parse("2026-12-20T10:00:00.000Z");
    const legacyDb = new DatabaseSync(legacyPath);
    try {
      legacyDb.exec(`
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
          created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_messages_session_turn ON messages(session_id, turn_index);
        CREATE INDEX idx_messages_created_ms ON messages(created_at_ms, id);
      `);
      legacyDb.prepare(
        "INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("s1", "pi", "Legacy", null, new Date(t1).toISOString(), t1, new Date(t1).toISOString(), t1, 1, t1);
      legacyDb.prepare(
        "INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("m1", "s1", 0, "pi", "user", "Hello legacy", "hello legacy", null, new Date(t1).toISOString(), t1);

      const beforeIndexes = legacyDb.prepare("PRAGMA index_list(messages)").all();
      assert.equal(beforeIndexes.some((row) => row.name === "idx_messages_user_session_turn"), false);
    } finally {
      legacyDb.close();
    }

    const migratedDb = openArchiveDb(legacyPath);
    try {
      const afterIndexes = migratedDb.prepare("PRAGMA index_list(messages)").all();
      assert.ok(afterIndexes.some((row) => row.name === "idx_messages_user_session_turn"));

      // 3. EXPLAIN QUERY PLAN for local windowed query uses covering index and deferred rowid lookup
      const localPlan = migratedDb
        .prepare(
          `EXPLAIN QUERY PLAN
           WITH ranked AS (
             SELECT
               rowid AS msg_rowid,
               session_id,
               ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index ASC, created_at_ms ASC, id ASC) AS rn_asc,
               COUNT(*) OVER (PARTITION BY session_id) AS total_cnt
             FROM messages
             WHERE role = 'user' AND session_id IN (?, ?)
           )
           SELECT
             r.session_id,
             m.content,
             m.created_at,
             m.created_at_ms,
             r.rn_asc,
             (r.total_cnt - r.rn_asc + 1) AS rn_desc
           FROM ranked r
           JOIN messages m ON m.rowid = r.msg_rowid
           WHERE r.rn_asc <= ? OR (r.total_cnt - r.rn_asc + 1) <= ?
           ORDER BY r.session_id, r.rn_asc ASC`,
        )
        .all("s1", "s2", 16, 16);
      const localDetails = localPlan.map((row) => String(row.detail || "")).join(" | ");
      assert.match(
        localDetails,
        /SEARCH messages USING COVERING INDEX idx_messages_user_session_turn \(session_id=\?\)/,
      );
      assert.match(localDetails, /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/);
      assert.doesNotMatch(localDetails, /USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY/i);
    } finally {
      migratedDb.close();
    }

    // 4. EXPLAIN QUERY PLAN for Obelisk windowed query uses deferred rowid lookup without 2-term tail sort
    const obeliskPath = path.join(root, "obelisk.sqlite");
    const obDb = new DatabaseSync(obeliskPath);
    try {
      obDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, created_at TEXT, updated_at TEXT
        );
        CREATE TABLE messages (
          uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER
        );
        CREATE INDEX idx_obelisk_messages_session ON messages(session_id);
      `);
      const obPlan = obDb
        .prepare(
          `EXPLAIN QUERY PLAN
           WITH ranked AS (
             SELECT
               m.rowid AS msg_rowid,
               m.session_id,
               ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.timestamp ASC, m.rowid ASC) AS rn_asc,
               COUNT(*) OVER (PARTITION BY m.session_id) AS total_cnt
             FROM messages m
             WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
               AND m.session_id IN (?, ?)
           )
           SELECT
             r.session_id,
             m.text AS content,
             m.timestamp AS created_at,
             r.rn_asc,
             (r.total_cnt - r.rn_asc + 1) AS rn_desc
           FROM ranked r
           JOIN messages m ON m.rowid = r.msg_rowid
           WHERE r.rn_asc <= ? OR (r.total_cnt - r.rn_asc + 1) <= ?
           ORDER BY r.session_id, r.rn_asc ASC`,
        )
        .all("ob-1", "ob-2", 16, 16);
      const obDetails = obPlan.map((row) => String(row.detail || "")).join(" | ");
      assert.match(obDetails, /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/);
      assert.doesNotMatch(obDetails, /USE TEMP B-TREE FOR LAST 2 TERMS OF ORDER BY/i);
    } finally {
      obDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queryLocalUserMessagesForSessions and queryObeliskUserMessagesForSessions preserve exact tie-breaking, rn_asc/rn_desc, and truncation flags", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-window-parity-"));
  try {
    const obeliskPath = path.join(root, "obelisk.sqlite");
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        obelisk: { enable: true, dbPath: obeliskPath },
      },
    });
    const edgeTurnLimit = 2; // edgeTurnLimit * 2 = 4
    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");

    // Seed local archive with:
    // - local-short: 3 user turns (< 4) with a tie on (turn_index, created_at_ms) broken by id ASC
    // - local-exact: 4 user turns (== 4) with ties on turn_index (broken by created_at_ms, then id)
    // - local-long:  7 user turns (> 4) with ties at both head and tail boundaries
    const localDb = openArchiveDb(cfg.archiveDbPath);
    try {
      const insSess = localDb.prepare(
        `INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms)
         VALUES (?, 'pi', ?, '/workspace/app', ?, ?, ?, ?, ?, ?)`,
      );
      const insMsg = localDb.prepare(
        `INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms)
         VALUES (?, ?, ?, 'pi', ?, ?, '', null, ?, ?)`,
      );
      const addLocal = (id, sid, turnIndex, role, content, offsetMs) => {
        const ms = baseMs + offsetMs;
        insMsg.run(id, sid, turnIndex, role, content, new Date(ms).toISOString(), ms);
      };

      for (const sid of ["local-short", "local-exact", "local-long"]) {
        insSess.run(sid, sid, new Date(baseMs).toISOString(), baseMs, new Date(baseMs + 90_000).toISOString(), baseMs + 90_000, 10, baseMs + 90_000);
      }

      // local-short (3 user turns, inserted out of id order for tied turn_index/timestamp)
      addLocal("ls-b", "local-short", 0, "user", "short-tie-b", 1000);
      addLocal("ls-a", "local-short", 0, "user", "short-tie-a", 1000);
      addLocal("ls-asst", "local-short", 1, "assistant", "ignored assistant", 2000);
      addLocal("ls-c", "local-short", 2, "user", "short-last", 3000);

      // local-exact (4 user turns == edgeTurnLimit * 2)
      addLocal("le-2", "local-exact", 1, "user", "exact-2", 2000);
      addLocal("le-1", "local-exact", 1, "user", "exact-1", 1000);
      addLocal("le-4", "local-exact", 2, "user", "exact-4", 3000);
      addLocal("le-3", "local-exact", 2, "user", "exact-3", 3000);

      // local-long (7 user turns > edgeTurnLimit * 2, with ties at head and tail)
      addLocal("ll-2", "local-long", 0, "user", "long-head-2", 1000);
      addLocal("ll-1", "local-long", 0, "user", "long-head-1", 1000);
      addLocal("ll-3", "local-long", 1, "user", "long-mid-3", 2000);
      addLocal("ll-asst", "local-long", 2, "assistant", "long-asst", 2500);
      addLocal("ll-4", "local-long", 3, "user", "long-mid-4", 3000);
      addLocal("ll-5", "local-long", 4, "user", "long-mid-5", 4000);
      addLocal("ll-7", "local-long", 5, "user", "long-tail-7", 5000);
      addLocal("ll-6", "local-long", 5, "user", "long-tail-6", 5000);

      // Reference dual-window query for local parity check
      const localIds = ["local-short", "local-exact", "local-long"];
      const expectedLocal = localDb
        .prepare(
          `WITH ranked AS (
             SELECT
               session_id,
               content,
               created_at,
               created_at_ms,
               ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index ASC, created_at_ms ASC, id ASC) AS rn_asc,
               ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index DESC, created_at_ms DESC, id DESC) AS rn_desc
             FROM messages
             WHERE role = 'user' AND session_id IN (?, ?, ?)
           )
           SELECT session_id, content, created_at, created_at_ms, rn_asc, rn_desc
           FROM ranked
           WHERE rn_asc <= ? OR rn_desc <= ?
           ORDER BY session_id, rn_asc ASC`,
        )
        .all(...localIds, edgeTurnLimit, edgeTurnLimit);

      const actualLocal = queryLocalUserMessagesForSessions(cfg.archiveDbPath, localIds, { edgeTurnLimit });
      assert.deepEqual(actualLocal, expectedLocal);
      assert.deepEqual(
        actualLocal.map((r) => [r.session_id, r.content, r.rn_asc, r.rn_desc]),
        [
          ["local-exact", "exact-1", 1, 4],
          ["local-exact", "exact-2", 2, 3],
          ["local-exact", "exact-3", 3, 2],
          ["local-exact", "exact-4", 4, 1],
          ["local-long", "long-head-1", 1, 7],
          ["local-long", "long-head-2", 2, 6],
          ["local-long", "long-tail-6", 6, 2],
          ["local-long", "long-tail-7", 7, 1],
          ["local-short", "short-tie-a", 1, 3],
          ["local-short", "short-tie-b", 2, 2],
          ["local-short", "short-last", 3, 1],
        ],
      );
    } finally {
      localDb.close();
    }

    // Seed read-only Obelisk DB with short (3), exact (4), and long (7) sessions,
    // including tied timestamps (broken by rowid ASC), hidden/meta rows, and assistant rows.
    const obDb = new DatabaseSync(obeliskPath);
    try {
      obDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, created_at TEXT, updated_at TEXT
        );
        CREATE TABLE messages (
          uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER
        );
      `);
      const insSess = obDb.prepare(
        `INSERT INTO sessions (id, source, title, project_path, created_at, updated_at) VALUES (?, 'pi', ?, '/workspace/app', ?, ?)`,
      );
      const insMsg = obDb.prepare(
        `INSERT INTO messages (uuid, session_id, role, text, timestamp, visibility, is_meta) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const ts = (offsetMs) => new Date(baseMs + offsetMs).toISOString();

      for (const sid of ["ob-short", "ob-exact", "ob-long"]) {
        insSess.run(sid, sid, ts(0), ts(90_000));
      }

      // ob-short (3 visible user turns, 2 with identical timestamp broken by rowid)
      insMsg.run("os-1", "ob-short", "user", "ob-short-1", ts(1000), "visible", 0);
      insMsg.run("os-hidden", "ob-short", "user", "ob-hidden", ts(1000), "hidden", 0);
      insMsg.run("os-2", "ob-short", "user", "ob-short-2", ts(1000), "visible", 0);
      insMsg.run("os-meta", "ob-short", "user", "ob-meta", ts(2000), "visible", 1);
      insMsg.run("os-3", "ob-short", "user", "ob-short-3", ts(3000), "visible", 0);

      // ob-exact (4 visible user turns == edgeTurnLimit * 2)
      insMsg.run("oe-1", "ob-exact", "user", "ob-exact-1", ts(1000), "visible", 0);
      insMsg.run("oe-2", "ob-exact", "user", "ob-exact-2", ts(1000), "visible", 0);
      insMsg.run("oe-3", "ob-exact", "user", "ob-exact-3", ts(2000), "visible", 0);
      insMsg.run("oe-4", "ob-exact", "user", "ob-exact-4", ts(2000), "visible", 0);

      // ob-long (7 visible user turns > edgeTurnLimit * 2, ties at head & tail)
      insMsg.run("ol-1", "ob-long", "user", "ob-long-1", ts(1000), "visible", 0);
      insMsg.run("ol-2", "ob-long", "user", "ob-long-2", ts(1000), "visible", 0);
      insMsg.run("ol-3", "ob-long", "user", "ob-long-3", ts(2000), "visible", 0);
      insMsg.run("ol-asst", "ob-long", "assistant", "ob-asst", ts(2500), "visible", 0);
      insMsg.run("ol-4", "ob-long", "user", "ob-long-4", ts(3000), "visible", 0);
      insMsg.run("ol-5", "ob-long", "user", "ob-long-5", ts(4000), "visible", 0);
      insMsg.run("ol-6", "ob-long", "user", "ob-long-6", ts(5000), "visible", 0);
      insMsg.run("ol-7", "ob-long", "user", "ob-long-7", ts(5000), "visible", 0);

      const obIds = ["ob-short", "ob-exact", "ob-long"];
      const expectedOb = obDb
        .prepare(
          `WITH ranked AS (
             SELECT
               m.session_id,
               m.text AS content,
               m.timestamp AS created_at,
               ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.timestamp ASC, m.rowid ASC) AS rn_asc,
               ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.timestamp DESC, m.rowid DESC) AS rn_desc
             FROM messages m
             WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
               AND m.session_id IN (?, ?, ?)
           )
           SELECT session_id, content, created_at, rn_asc, rn_desc
           FROM ranked
           WHERE rn_asc <= ? OR rn_desc <= ?
           ORDER BY session_id, rn_asc ASC`,
        )
        .all(...obIds, edgeTurnLimit, edgeTurnLimit);

      const actualOb = queryObeliskUserMessagesForSessions(obeliskPath, obIds, { edgeTurnLimit });
      assert.deepEqual(actualOb, expectedOb);
      assert.deepEqual(
        actualOb.map((r) => [r.session_id, r.content, r.rn_asc, r.rn_desc]),
        [
          ["ob-exact", "ob-exact-1", 1, 4],
          ["ob-exact", "ob-exact-2", 2, 3],
          ["ob-exact", "ob-exact-3", 3, 2],
          ["ob-exact", "ob-exact-4", 4, 1],
          ["ob-long", "ob-long-1", 1, 7],
          ["ob-long", "ob-long-2", 2, 6],
          ["ob-long", "ob-long-6", 6, 2],
          ["ob-long", "ob-long-7", 7, 1],
          ["ob-short", "ob-short-1", 1, 3],
          ["ob-short", "ob-short-2", 2, 2],
          ["ob-short", "ob-short-3", 3, 1],
        ],
      );
    } finally {
      obDb.close();
    }

    // Verify loadUserMessagesForSessions truncation flags & head/tail splits for both local and Obelisk
    const store = createStoreApi(cfg);
    const loaded = store.loadUserMessagesForSessions(
      [
        { session_id: "local-short", origin: "archive", source: "pi" },
        { session_id: "local-exact", origin: "archive", source: "pi" },
        { session_id: "local-long", origin: "archive", source: "pi" },
        { session_id: "ob-short", origin: "obelisk", source: "obelisk:pi" },
        { session_id: "ob-exact", origin: "obelisk", source: "obelisk:pi" },
        { session_id: "ob-long", origin: "obelisk", source: "obelisk:pi" },
      ],
      { edgeTurnLimit },
    );

    assert.equal(loaded.get("local-short").truncated, false);
    assert.deepEqual(
      loaded.get("local-short").messages.map((m) => m.content),
      ["short-tie-a", "short-tie-b", "short-last"],
    );
    assert.equal(loaded.get("local-exact").truncated, false);
    assert.deepEqual(
      loaded.get("local-exact").messages.map((m) => m.content),
      ["exact-1", "exact-2", "exact-3", "exact-4"],
    );
    assert.equal(loaded.get("local-long").truncated, true);
    assert.deepEqual(
      loaded.get("local-long").headMessages.map((m) => m.content),
      ["long-head-1", "long-head-2"],
    );
    assert.deepEqual(
      loaded.get("local-long").tailMessages.map((m) => m.content),
      ["long-tail-6", "long-tail-7"],
    );

    assert.equal(loaded.get("ob-short").truncated, false);
    assert.deepEqual(
      loaded.get("ob-short").messages.map((m) => m.content),
      ["ob-short-1", "ob-short-2", "ob-short-3"],
    );
    assert.equal(loaded.get("ob-exact").truncated, false);
    assert.deepEqual(
      loaded.get("ob-exact").messages.map((m) => m.content),
      ["ob-exact-1", "ob-exact-2", "ob-exact-3", "ob-exact-4"],
    );
    assert.equal(loaded.get("ob-long").truncated, true);
    assert.deepEqual(
      loaded.get("ob-long").headMessages.map((m) => m.content),
      ["ob-long-1", "ob-long-2"],
    );
    assert.deepEqual(
      loaded.get("ob-long").tailMessages.map((m) => m.content),
      ["ob-long-6", "ob-long-7"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadUserMessagesForSessions skips redundant cleaning for local archive rows while stripping wrappers and private tags for Obelisk rows", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-load-user-skip-local-"));
  try {
    const archiveDbPath = path.join(root, "state", "archive.sqlite");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const ts = Date.parse("2026-12-22T00:00:00.000Z");
    const iso = new Date(ts).toISOString();

    const db = openArchiveDb(archiveDbPath);
    db.prepare(
      `INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count, last_user_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("alma:local-1", "alma", "Local Session", "/repo/local", iso, ts, iso, ts, 2, ts);
    db.prepare(
      `INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      "local-m0",
      "alma:local-1",
      0,
      "alma",
      "user",
      "  local stored <system-reminder>not-re-stripped</system-reminder>  ",
      "local stored",
      iso,
      ts,
    );
    db.prepare(
      `INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run("local-m1", "alma:local-1", 1, "alma", "user", "   \n  ", "", iso, ts + 1000);
    db.close();

    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER);
    `);
    obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "pi:ob-1",
      "pi",
      "Obelisk Session",
      "/repo/ob",
      iso,
      iso,
      2,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-m0",
      "pi:ob-1",
      "user",
      "obelisk visible <system-reminder>drop</system-reminder> <private>secret</private> end",
      iso,
    );
    obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)").run(
      "ob-m1",
      "pi:ob-1",
      "user",
      "<private>only secret</private>",
      new Date(ts + 1000).toISOString(),
    );
    obDb.close();

    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });
    const store = createStoreApi(cfg);
    const loaded = store.loadUserMessagesForSessions([
      { session_id: "alma:local-1", source: "alma", origin: "archive", project: "/repo/local" },
      { session_id: "pi:ob-1", source: "obelisk:pi", origin: "obelisk", project: "/repo/ob" },
    ]);

    const localMsgs = loaded.get("alma:local-1")?.messages || [];
    assert.equal(localMsgs.length, 1);
    assert.equal(localMsgs[0].content, "local stored <system-reminder>not-re-stripped</system-reminder>");

    const obMsgs = loaded.get("pi:ob-1")?.messages || [];
    assert.equal(obMsgs.length, 1);
    assert.equal(obMsgs[0].content, "obelisk visible   end");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queryObeliskUserSessionMetadata bounds candidate lookup, expands batches, handles skew and excludedProjects, and uses idx_ob_messages_session", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-meta-opt-"));
  try {
    const dbPath = path.join(root, "obelisk.sqlite");
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const iso = (minOffset) => new Date(baseMs + minOffset * 60_000).toISOString();

    const sessions = [];
    const messages = [];

    // 45 newest sessions with NO visible non-meta user messages (forces expansion beyond initial window 5+32=37)
    for (let i = 0; i < 45; i++) {
      const sid = `no-user-${i}`;
      const ts = iso(5000 - i);
      sessions.push({ id: sid, source: "pi", title: `No User ${i}`, project_path: "/repo/app", started_at: ts, ended_at: ts, message_count: 2 });
      if (i % 4 === 0) {
        messages.push({ uuid: `m-asst-${i}`, session_id: sid, role: "assistant", text: "assistant only", timestamp: ts, visibility: "visible", is_meta: 0 });
      } else if (i % 4 === 1) {
        messages.push({ uuid: `m-hidden-${i}`, session_id: sid, role: "user", text: "hidden user", timestamp: ts, visibility: "hidden", is_meta: 0 });
      } else if (i % 4 === 2) {
        messages.push({ uuid: `m-meta-${i}`, session_id: sid, role: "user", text: "meta user", timestamp: ts, visibility: "visible", is_meta: 1 });
      } else {
        messages.push({ uuid: `m-empty-${i}`, session_id: sid, role: "user", text: "", timestamp: ts, visibility: "visible", is_meta: 0 });
      }
    }

    // 10 excluded-project sessions with recent visible user messages
    for (let i = 0; i < 10; i++) {
      const sid = `priv-${i}`;
      const ts = iso(4900 - i);
      sessions.push({ id: sid, source: "claude", title: `Private ${i}`, project_path: `/repo/secret/sub-${i}`, started_at: ts, ended_at: ts, message_count: 1 });
      messages.push({ uuid: `m-priv-${i}`, session_id: sid, role: "user", text: `secret prompt ${i}`, timestamp: ts, visibility: "visible", is_meta: 0 });
    }

    // 20 normal qualifying sessions
    for (let i = 0; i < 20; i++) {
      const sid = `ok-${i}`;
      const ts = iso(4000 - i * 10);
      sessions.push({ id: sid, source: i % 2 === 0 ? "pi" : "codex", title: `Normal ${i}`, project_path: "/repo/public", started_at: iso(3900 - i * 10), ended_at: ts, message_count: 2 });
      messages.push({ uuid: `m-ok-early-${i}`, session_id: sid, role: "user", text: `early ${i}`, timestamp: iso(3950 - i * 10), visibility: "visible", is_meta: 0 });
      messages.push({ uuid: `m-ok-late-${i}`, session_id: sid, role: "user", text: `late ${i}`, timestamp: ts, visibility: "visible", is_meta: 0 });
    }

    // Session whose ended_at lags behind its actual last_user_at (sits inside the over-fetch skew window)
    sessions.push({
      id: "skew-session",
      source: "codex",
      title: "Skewed Ended At",
      project_path: "/repo/public",
      started_at: iso(3850),
      ended_at: iso(3850), // older than ok-0..ok-14 by ended_at
      message_count: 1,
    });
    messages.push({
      uuid: "m-skew",
      session_id: "skew-session",
      role: "user",
      text: "late user message after ended_at",
      timestamp: iso(4050), // newer than ok-0 (4000)
      visibility: "visible",
      is_meta: 0,
    });

    // Session with null ended_at (must fall back to started_at for ordering)
    sessions.push({
      id: "null-ended-session",
      source: "pi",
      title: "Null Ended At",
      project_path: "/repo/public",
      started_at: iso(4020),
      ended_at: null,
      message_count: 1,
    });
    messages.push({
      uuid: "m-null-ended",
      session_id: "null-ended-session",
      role: "user",
      text: "null ended_at prompt",
      timestamp: iso(4020),
      visibility: "visible",
      is_meta: 0,
    });

    createObeliskDb(dbPath, { sessions, messages });
    // Explicitly set null ended_at and create realistic Obelisk session_id index
    const rw = new DatabaseSync(dbPath);
    rw.prepare("UPDATE sessions SET ended_at = NULL WHERE id = 'null-ended-session'").run();
    rw.exec("CREATE INDEX idx_ob_messages_session ON messages(session_id)");

    // Baseline query equivalence helper
    const baseline = (limit, excludedPrefixes = []) => {
      const rows = rw.prepare(
        `SELECT s.id, s.source, s.title, s.project_path AS project, MAX(m.timestamp) AS last_user_at
         FROM messages m JOIN sessions s ON s.id = m.session_id
         WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
         GROUP BY m.session_id ORDER BY last_user_at DESC`,
      ).all();
      return rows
        .filter((r) => !excludedPrefixes.some((p) => r.project && r.project.startsWith(p)))
        .slice(0, limit)
        .map((r) => ({ ...r }));
    };

    // 1. Equivalence without excludedProjects (requires batch expansion past 45 no-user sessions)
    const gotAll = queryObeliskUserSessionMetadata(dbPath, 5);
    const expAll = baseline(5);
    assert.deepEqual(gotAll, expAll);
    assert.deepEqual(Object.keys(gotAll[0]).sort(), ["id", "last_user_at", "project", "source", "title"]);

    // 2. Equivalence with excludedProjects (skips /repo/secret, surfaces skew-session & null-ended-session first)
    const gotFiltered = queryObeliskUserSessionMetadata(dbPath, 5, { excludedProjects: ["/repo/secret"] });
    const expFiltered = baseline(5, ["/repo/secret"]);
    assert.deepEqual(gotFiltered, expFiltered);
    assert.equal(gotFiltered[0].id, "skew-session");
    assert.equal(gotFiltered[1].id, "null-ended-session");

    // 3. Edge cases: zero/negative limit and missing DB
    assert.deepEqual(queryObeliskUserSessionMetadata(dbPath, 0), []);
    assert.deepEqual(queryObeliskUserSessionMetadata(dbPath, -5), []);
    assert.deepEqual(queryObeliskUserSessionMetadata(path.join(root, "missing.sqlite"), 10), []);

    // 4. EXPLAIN QUERY PLAN for candidate messages lookup uses idx_ob_messages_session with no full scan
    const batchSql = buildObeliskUserSessionMetadataBatchSql(3);
    const plan = rw.prepare(`EXPLAIN QUERY PLAN ${batchSql}`).all("ok-0", "ok-1", "ok-2");
    const planText = plan.map((r) => r.detail).join("\n");
    assert.match(planText, /SEARCH m USING INDEX idx_ob_messages_session \(session_id=\?\)/);
    assert.doesNotMatch(planText, /\bSCAN\b.*messages|\bSCAN m\b/i);

    rw.close();

    // 5. Large fetchLimit (> 200 chunk size) exercises multi-chunk IN (...) batching
    const bigDbPath = path.join(root, "obelisk-big.sqlite");
    createObeliskDb(bigDbPath, { sessions: [], messages: [] });
    const bigDb = new DatabaseSync(bigDbPath);
    bigDb.exec("CREATE INDEX idx_ob_messages_session ON messages(session_id); BEGIN;");
    const insBigSess = bigDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insBigMsg = bigDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 240; i++) {
      const sid = `big-${i}`;
      const ts = iso(1000 + i);
      insBigSess.run(sid, "pi", `Big ${i}`, "/repo/big", ts, ts, 1);
      insBigMsg.run(`bm-${i}`, sid, "user", `msg ${i}`, ts, "visible", 0);
    }
    bigDb.exec("COMMIT;");
    bigDb.close();
    const bigGot = queryObeliskUserSessionMetadata(bigDbPath, 220);
    assert.equal(bigGot.length, 220);
    assert.equal(bigGot[0].id, "big-239");
    assert.equal(bigGot[219].id, "big-20");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queryObeliskOverview pre-aggregates in one pass with exact orphan counts and CO-ROUTINE query plan", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-overview-opt-"));
  try {
    const dbPath = path.join(root, "obelisk.sqlite");
    createObeliskDb(dbPath, {
      sessions: [
        { id: "s-pi-1", source: "pi", title: "Pi 1", started_at: "2026-12-10T00:00:00.000Z", ended_at: "2026-12-10T01:00:00.000Z", message_count: 3 },
        { id: "s-codex-1", source: "codex", title: "Codex 1", started_at: "2026-12-11T00:00:00.000Z", ended_at: "2026-12-12T02:00:00.000Z", message_count: 2 },
        { id: "s-claude-empty", source: "claude", title: "Claude Empty", started_at: "2026-12-12T00:00:00.000Z", ended_at: "2026-12-12T00:30:00.000Z", message_count: 0 },
      ],
      messages: [
        { uuid: "m1", session_id: "s-pi-1", role: "user", text: "hi", timestamp: "2026-12-10T00:10:00.000Z", visibility: "visible", is_meta: 0 },
        { uuid: "m2", session_id: "s-pi-1", role: "assistant", text: "hello", timestamp: "2026-12-10T00:11:00.000Z", visibility: "visible", is_meta: 1 },
        { uuid: "m3", session_id: "s-pi-1", role: "user", text: "hidden", timestamp: "2026-12-10T00:12:00.000Z", visibility: "hidden", is_meta: 0 },
        { uuid: "m4", session_id: "s-codex-1", role: "user", text: "codex msg", timestamp: "2026-12-11T00:10:00.000Z", visibility: "visible", is_meta: 0 },
        // Orphaned visible messages (session_id has no row in sessions) + orphaned hidden message
        { uuid: "m-orphan-1", session_id: "deleted-session-1", role: "user", text: "orphan 1", timestamp: "2026-12-11T05:00:00.000Z", visibility: "visible", is_meta: 0 },
        { uuid: "m-orphan-2", session_id: "deleted-session-2", role: "assistant", text: "orphan 2", timestamp: "2026-12-11T05:01:00.000Z", visibility: "visible", is_meta: 0 },
        { uuid: "m-orphan-hidden", session_id: "deleted-session-2", role: "user", text: "orphan hidden", timestamp: "2026-12-11T05:02:00.000Z", visibility: "hidden", is_meta: 0 },
      ],
    });

    const rw = new DatabaseSync(dbPath);
    rw.exec("CREATE INDEX idx_ob_messages_session ON messages(session_id)");

    // Baseline two-query overview equivalence check
    const baseSess = rw.prepare("SELECT COUNT(*) AS c, MIN(started_at) AS min_at, MAX(ended_at) AS max_at FROM sessions").get();
    const baseMsg = rw.prepare("SELECT COUNT(*) AS c FROM messages WHERE visibility = 'visible'").get();
    const baseBySource = rw
      .prepare("SELECT s.source, COUNT(*) AS c FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.visibility = 'visible' GROUP BY s.source ORDER BY s.source")
      .all();
    const expected = {
      dbPath,
      sessionCount: Number(baseSess.c),
      messageCount: Number(baseMsg.c),
      earliestAt: baseSess.min_at,
      latestAt: baseSess.max_at,
      bySource: baseBySource.map((r) => ({ source: `obelisk:${r.source}`, count: Number(r.c) })),
    };

    const actual = queryObeliskOverview(dbPath);
    assert.deepEqual(actual, expected);
    assert.equal(actual.messageCount, 5); // 2 pi + 1 codex + 2 orphaned visible
    assert.deepEqual(actual.bySource, [
      { source: "obelisk:codex", count: 1 },
      { source: "obelisk:pi", count: 2 },
    ]);

    // Verify EXPLAIN QUERY PLAN scans messages once via CO-ROUTINE mc and LEFT JOIN sessions
    const plan = rw.prepare(`EXPLAIN QUERY PLAN ${OBELISK_OVERVIEW_MESSAGE_COUNTS_SQL}`).all();
    const planText = plan.map((r) => r.detail).join("\n");
    assert.match(planText, /CO-ROUTINE mc/);
    assert.match(planText, /LEFT-JOIN|LEFT JOIN/i);
    const messageScanCount = plan.filter((r) => /\bSCAN messages\b/i.test(r.detail)).length;
    assert.equal(messageScanCount, 1);

    rw.close();

    // Empty DB and degradation envelopes
    const emptyDbPath = path.join(root, "empty.sqlite");
    createObeliskDb(emptyDbPath, { sessions: [], messages: [] });
    assert.deepEqual(queryObeliskOverview(emptyDbPath), {
      dbPath: emptyDbPath,
      sessionCount: 0,
      messageCount: 0,
      earliestAt: null,
      latestAt: null,
      bySource: [],
    });
    assert.equal(queryObeliskOverview(path.join(root, "missing.sqlite")), null);
    const corruptPath = path.join(root, "corrupt.sqlite");
    fs.writeFileSync(corruptPath, "NOT_SQLITE");
    const corruptRes = queryObeliskOverview(corruptPath);
    assert.equal(corruptRes.dbPath, corruptPath);
    assert.equal(typeof corruptRes.error, "string");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("extractFtsSubTokens mirrors SQLite unicode61 tokenization across symbols, CJK, and pure punctuation", () => {
  assert.deepEqual(textSearch.extractFtsSubTokens("@types/node"), ["types", "node"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("c++"), ["c"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("C#"), ["c"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("$PATH"), ["path"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("#123"), ["123"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("foo_bar+baz"), ["foo", "bar", "baz"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("@中文/标签"), ["中文", "标签"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("测试C++内存"), ["测试c", "内存"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("修复@types/node"), ["修复", "types", "node"]);
  assert.deepEqual(textSearch.extractFtsSubTokens("++"), []);
  assert.deepEqual(textSearch.extractFtsSubTokens("@$"), []);
  assert.deepEqual(textSearch.extractFtsSubTokens("###"), []);
  assert.deepEqual(textSearch.extractFtsSubTokens(["@types/node", "node#123", "$PATH"]), [
    "types",
    "node",
    "123",
    "path",
  ]);
  assert.deepEqual(utils.extractFtsSubTokens(["++", "@$"]), []);
});

test("Symbol FTS5 pre-filter query plans use messages_fts lookups instead of full message table scans", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-symbol-plan-"));
  try {
    const archiveDbPath = path.join(root, "archive.sqlite");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");

    withArchiveDb(archiveDbPath, (db) => {
      const lit = buildLiteralMatchClause(["@types/node"], ["m.content", "s.title"]);
      const tier = buildLiteralMatchClause(["@types/node", "fix"], ["m.content", "s.title"]);
      const sql = buildLocalLiteralFtsPrefilterSql({
        litClause: lit.clause,
        tierClause: tier.clause,
      });
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all('"types" AND "node"', LITERAL_FTS_CANDIDATE_LIMIT, ...tier.params, ...lit.params, 15);
      const details = plan.map((row) => String(row.detail));
      assert.ok(
        details.some((d) => /SCAN messages_fts VIRTUAL TABLE/i.test(d)),
        `expected messages_fts lookup in local symbol plan: ${JSON.stringify(plan)}`,
      );
      assert.ok(
        details.some((d) => /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/i.test(d)),
        `expected primary-key rowid lookup on local messages: ${JSON.stringify(plan)}`,
      );
      assert.equal(
        details.some((d) => /^SCAN m\b/i.test(d)),
        false,
        `expected no full table scan of local messages: ${JSON.stringify(plan)}`,
      );
    });

    const obDb = createObeliskFixtureDb(obeliskDbPath);
    try {
      const lit = buildLiteralMatchClause(["@types/node"], ["m.text", "s.title"]);
      const tier = buildLiteralMatchClause(["@types/node", "fix"], ["m.text", "s.title"]);
      const sql = buildObeliskLiteralFtsPrefilterSql({
        where: ["m.visibility = 'visible' AND m.is_meta = 0 AND m.text IS NOT NULL AND m.text != ''"],
        litClause: lit.clause,
        tierClause: tier.clause,
      });
      const plan = obDb
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all('"types" AND "node"', LITERAL_FTS_CANDIDATE_LIMIT, ...tier.params, ...lit.params);
      const details = plan.map((row) => String(row.detail));
      assert.ok(
        details.some((d) => /SCAN messages_fts VIRTUAL TABLE/i.test(d)),
        `expected messages_fts lookup in Obelisk symbol plan: ${JSON.stringify(plan)}`,
      );
      assert.ok(
        details.some((d) => /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/i.test(d)),
        `expected primary-key rowid lookup on Obelisk messages: ${JSON.stringify(plan)}`,
      );
      assert.equal(
        details.some((d) => /^SCAN m\b/i.test(d)),
        false,
        `expected no full table scan of Obelisk messages: ${JSON.stringify(plan)}`,
      );
    } finally {
      obDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Symbol FTS5 pre-filtering preserves single-pass tiered ordering, Obelisk title hits, high-frequency fallback, and pure punctuation fallback", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-symbol-prefilter-"));
  try {
    const archiveDbPath = path.join(root, "archive.sqlite");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");

    // 1. Local archive: tiered ordering, pure punctuation, filters, and high-frequency c++ fallback
    withArchiveDb(archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s-proj", source: "alma", title: "Workspace", project: "/repo/app", created_at: "2026-12-20T00:00:00.000Z" },
          { id: "s-excl", source: "alma", title: "Secret", project: "/repo/excluded", created_at: "2026-12-20T00:00:00.000Z" },
        ],
        messages: [
          // Older message matches ALL terms (@types/node + fix); newer message matches ONLY @types/node
          { id: "m-all-terms", session_id: "s-proj", source: "alma", role: "user", content: "Apply @types/node fix for ESM subpath", created_at: "2026-12-20T01:00:00.000Z" },
          { id: "m-symbol-only", session_id: "s-proj", source: "alma", role: "user", content: "Upgrade @types/node to v22", created_at: "2026-12-20T02:00:00.000Z" },
          { id: "m-excl", session_id: "s-excl", source: "alma", role: "user", content: "Excluded @types/node fix note", created_at: "2026-12-20T03:00:00.000Z" },
          // Pure punctuation targets
          { id: "m-inc", session_id: "s-proj", source: "alma", role: "user", content: "Use counter++ carefully inside macro", created_at: "2026-12-20T04:00:00.000Z" },
          { id: "m-op", session_id: "s-proj", source: "alma", role: "user", content: "Custom operator @$ token parser", created_at: "2026-12-20T05:00:00.000Z" },
          // Older C++ message that will sit behind > LITERAL_FTS_CANDIDATE_LIMIT plain-C messages
          { id: "m-cpp-old", session_id: "s-proj", source: "alma", role: "user", content: "Resolve C++ template instantiation error", created_at: "2026-12-20T06:00:00.000Z" },
        ],
      });

      // Single-pass tiered ordering: all-term hit before newer symbol-only hit, excluded project filtered
      const tiered = searchLocalDb(db, {
        query: "@types/node fix",
        excludedProjects: ["/repo/excluded"],
        limit: 10,
      });
      assert.deepEqual(tiered.map((r) => r.id), ["m-all-terms", "m-symbol-only"]);
      assert.equal("match_tier" in tiered[0], false);

      // Pure punctuation fallback ("++" matches both m-cpp-old and m-inc, newest first)
      assert.deepEqual(searchLocalDb(db, { query: "++" }).map((r) => r.id), ["m-cpp-old", "m-inc"]);
      assert.deepEqual(searchLocalDb(db, { query: "@$" }).map((r) => r.id), ["m-op"]);
      assert.deepEqual(searchLocalDb(db, { query: "@@$" }), []);

      // Seed > LITERAL_FTS_CANDIDATE_LIMIT newer plain-C messages to saturate FTS5 candidate cap on "c"
      const baseMs = Date.parse("2026-12-20T07:00:00.000Z");
      const decoyCount = LITERAL_FTS_CANDIDATE_LIMIT + 50;
      const decoys = [];
      for (let i = 0; i < decoyCount; i += 1) {
        decoys.push({
          id: `m-plain-c-${i}`,
          session_id: "s-proj",
          source: "alma",
          role: "user",
          content: `Compile plain C file ${i} with gcc -c`,
          created_at: new Date(baseMs + i * 1000).toISOString(),
        });
      }
      ingestBatch(db, { sessions: [], messages: decoys });

      // High-frequency sub-token fallback must still recover m-cpp-old without recall loss
      assert.deepEqual(searchLocalDb(db, { query: "C++", limit: 5 }).map((r) => r.id), ["m-cpp-old"]);
    });

    // 2. Obelisk: tiered ordering, session-title symbol hits, pure punctuation, visibility/private filters, and high-frequency fallback
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    try {
      const t0 = "2026-12-20T00:00:00.000Z";
      const insSess = obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insMsg = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insFts = obDb.prepare("INSERT INTO messages_fts(rowid, text) VALUES (?, ?)");
      const add = (uuid, sid, text, ts, visibility = "visible") => {
        const res = insMsg.run(uuid, sid, "user", text, ts, visibility, 0);
        insFts.run(res.lastInsertRowid, text);
      };

      insSess.run("ob-s-main", "pi", "General Workspace", "/repo/app", t0, t0, 10);
      insSess.run("ob-s-title", "pi", "C++ Build Pipeline", "/repo/app", t0, t0, 3);
      insSess.run("ob-s-excl", "pi", "C++ Secret", "/repo/excluded", t0, t0, 1);

      // Tiered ordering: older all-terms hit ahead of newer symbol-only hit
      add("ob-all-terms", "ob-s-main", "Apply @types/node fix in tsconfig", "2026-12-20T01:00:00.000Z");
      add("ob-symbol-only", "ob-s-main", "Pin @types/node version", "2026-12-20T02:00:00.000Z");
      // Session-title symbol hits (body does NOT contain C++, only sessions.title does)
      add("ob-title-all", "ob-s-title", "Inspect linker flags for shared libs", "2026-12-20T03:00:00.000Z");
      add("ob-title-sym", "ob-s-title", "Inspect warning levels", "2026-12-20T04:00:00.000Z");
      add("ob-title-hidden", "ob-s-title", "Hidden linker note", "2026-12-20T04:30:00.000Z", "hidden");
      add("ob-title-private", "ob-s-title", "<private>Only private linker text</private>", "2026-12-20T04:45:00.000Z");
      add("ob-excl-title", "ob-s-excl", "Excluded linker note", "2026-12-20T04:50:00.000Z");
      // Pure punctuation targets
      add("ob-inc", "ob-s-main", "Loop uses index++", "2026-12-20T05:00:00.000Z");
      add("ob-op", "ob-s-main", "Operator @$ precedence", "2026-12-20T05:30:00.000Z");

      const obTiered = searchObeliskWithDb(obDb, { query: "@types/node fix", limit: 10 });
      assert.deepEqual(obTiered.map((r) => r.id), ["ob-all-terms", "ob-symbol-only"]);
      assert.equal("match_tier" in obTiered[0], false);

      // Obelisk session-title symbol hits: all-terms (title C++ + body linker) ranked ahead of title-only (newer),
      // while hidden, private-only, and excluded-project rows are filtered out.
      const obTitleHits = searchObeliskWithDb(obDb, {
        query: "C++ linker",
        excludedProjects: ["/repo/excluded"],
        stripPrivateTags: true,
        limit: 10,
      });
      assert.deepEqual(obTitleHits.map((r) => r.id), ["ob-title-all", "ob-title-sym"]);

      // Pure punctuation fallback on Obelisk ("++" matches ob-inc and C++ title rows, newest first)
      assert.deepEqual(
        searchObeliskWithDb(obDb, { query: "++", excludedProjects: ["/repo/excluded"] }).map((r) => r.id),
        ["ob-inc", "ob-title-sym", "ob-title-all"],
      );
      assert.deepEqual(searchObeliskWithDb(obDb, { query: "@$" }).map((r) => r.id), ["ob-op"]);
      assert.deepEqual(searchObeliskWithDb(obDb, { query: "@@$" }), []);

      // High-frequency sub-token candidate-cap fallback on Obelisk (no matching title for $PATH)
      add("ob-path-old", "ob-s-main", "Export $PATH for toolchain", "2026-12-20T06:00:00.000Z");
      const baseMs = Date.parse("2026-12-20T07:00:00.000Z");
      const decoyCount = LITERAL_FTS_CANDIDATE_LIMIT + 50;
      obDb.exec("BEGIN IMMEDIATE;");
      for (let i = 0; i < decoyCount; i += 1) {
        add(`ob-path-decoy-${i}`, "ob-s-main", `Relative path segment ${i} without dollar`, new Date(baseMs + i * 1000).toISOString());
      }
      obDb.exec("COMMIT;");

      assert.deepEqual(searchObeliskWithDb(obDb, { query: "$PATH", limit: 5 }).map((r) => r.id), ["ob-path-old"]);
    } finally {
      obDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sessions.project_norm migration, idx_sessions_project_norm query plan, and unmigrated read-only archive fallback", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-proj-norm-"));
  try {
    // 1. Fresh DB creates project_norm column, idx_sessions_project_norm index, and uses it in EXPLAIN QUERY PLAN
    const freshDbPath = path.join(root, "fresh.sqlite");
    withArchiveDb(freshDbPath, (db) => {
      const cols = db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name);
      assert.ok(cols.includes("project_norm"), "fresh sessions table must include project_norm");
      const indexes = db.prepare("PRAGMA index_list(sessions)").all().map((i) => i.name);
      assert.ok(indexes.includes("idx_sessions_project_norm"), "fresh DB must include idx_sessions_project_norm");
      assert.deepEqual(getMeta(db, "migration:sessions_project_norm_v1"), { completed: true });

      const homeSub = path.join(os.homedir(), "repos", "alpha", "sub");
      const normFilter = buildNormalizedProjectFilterSql("project_norm", homeSub, { allowAncestor: true });
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT id, project FROM sessions WHERE ${normFilter.clause}`)
        .all(...normFilter.params);
      assert.ok(
        plan.some((row) => /USING INDEX idx_sessions_project_norm/i.test(String(row.detail))),
        `expected idx_sessions_project_norm index usage in plan: ${JSON.stringify(plan)}`,
      );
      assert.ok(
        !normFilter.params.includes(os.homedir().replace(/\\/g, "/").replace(/\/+$/, "")),
        "allowAncestor must exclude home directory from exact ancestor candidates",
      );
    });

    // 2. Legacy archive DB without project_norm works in read-only mode (in-memory fallback) AND migrates cleanly on openArchiveDb
    const legacyDbPath = path.join(root, "legacy.sqlite");
    const legacy = new DatabaseSync(legacyDbPath);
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
        search_text,
        content = 'messages',
        content_rowid = 'rowid',
        tokenize = 'unicode61'
      );
    `);
    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    const homeDir = os.homedir();
    const homeRepo = path.join(homeDir, "repos", "alpha");
    const homeRepoChild = path.join(homeRepo, "packages", "web");
    const insSess = legacy.prepare(
      "INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count) VALUES (?, 'alma', ?, ?, '2026-12-20T00:00:00.000Z', ?, '2026-12-20T00:00:00.000Z', ?, 1)",
    );
    const insMsg = legacy.prepare(
      "INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms) VALUES (?, ?, 0, 'alma', 'user', ?, ?, NULL, '2026-12-20T00:00:00.000Z', ?)",
    );
    const insFts = legacy.prepare("INSERT INTO messages_fts (rowid, search_text) SELECT rowid, search_text FROM messages WHERE id = ?");

    const legacyRows = [
      ["s-root", "Alpha Root", `${homeRepo}/`, "m-root", "nebula routing cache in root"],
      ["s-child", "Alpha Child", `${homeRepoChild}\\`, "m-child", "nebula routing cache in child"],
      ["s-home", "Home Dir", homeDir, "m-home", "nebula routing cache in home dir"],
      ["s-bare", "Bare Alpha", "alpha", "m-bare", "nebula routing cache in bare alpha"],
      ["s-other", "Other Repo", "/repos/beta", "m-other", "nebula routing cache in beta"],
      ["s-null", "Null Project", null, "m-null", "nebula routing cache in null"],
    ];
    for (let i = 0; i < legacyRows.length; i += 1) {
      const [sid, title, proj, mid, text] = legacyRows[i];
      insSess.run(sid, title, proj, baseMs + i * 1000, baseMs + i * 1000);
      insMsg.run(mid, sid, text, text, baseMs + i * 1000);
      insFts.run(mid);
    }
    legacy.close();

    // Unmigrated read-only open must succeed via in-memory session filtering fallback
    const roResults = withReadonlyDb(legacyDbPath, (roDb) => {
      assert.equal(
        roDb.prepare("PRAGMA table_info(sessions)").all().some((c) => c.name === "project_norm"),
        false,
        "legacy DB must still lack project_norm during read-only check",
      );
      return {
        exact: searchLocalDb(roDb, { query: "nebula", project: homeRepo, limit: 10 }).map((r) => r.session_id).sort(),
        ancestor: searchLocalDb(roDb, { query: "nebula", project: path.join(homeRepo, "sub"), allowAncestor: true, limit: 10 })
          .map((r) => r.session_id)
          .sort(),
        basename: searchLocalDb(roDb, { query: "nebula", project: "alpha", limit: 10 }).map((r) => r.session_id).sort(),
        excluded: searchLocalDb(roDb, { query: "nebula", excludedProjects: ["/repos/beta", homeRepo], limit: 10 })
          .map((r) => r.session_id)
          .sort(),
      };
    });
    assert.deepEqual(roResults.exact, ["s-bare", "s-child", "s-root"]);
    assert.deepEqual(roResults.ancestor, ["s-root"]);
    assert.deepEqual(roResults.basename, ["s-bare", "s-root"]);
    assert.deepEqual(roResults.excluded, ["s-bare", "s-home", "s-null"]);

    // Migrating via openArchiveDb backfills project_norm, creates idx_sessions_project_norm, and returns identical sets
    const migratedResults = withArchiveDb(legacyDbPath, (db) => {
      const indexes = db.prepare("PRAGMA index_list(sessions)").all().map((i) => i.name);
      assert.ok(indexes.includes("idx_sessions_project_norm"), "migrated DB must include idx_sessions_project_norm");
      assert.deepEqual(getMeta(db, "migration:sessions_project_norm_v1"), { completed: true });

      const normRows = db.prepare("SELECT id, project_norm FROM sessions ORDER BY id").all();
      const byId = Object.fromEntries(normRows.map((r) => [r.id, r.project_norm]));
      assert.equal(byId["s-root"], homeRepo.replace(/\\/g, "/").replace(/\/+$/, ""));
      assert.equal(byId["s-child"], homeRepoChild.replace(/\\/g, "/").replace(/\/+$/, ""));
      assert.equal(byId["s-bare"], "alpha");
      assert.equal(byId["s-null"], null);

      return {
        exact: searchLocalDb(db, { query: "nebula", project: homeRepo, limit: 10 }).map((r) => r.session_id).sort(),
        ancestor: searchLocalDb(db, { query: "nebula", project: path.join(homeRepo, "sub"), allowAncestor: true, limit: 10 })
          .map((r) => r.session_id)
          .sort(),
        basename: searchLocalDb(db, { query: "nebula", project: "alpha", limit: 10 }).map((r) => r.session_id).sort(),
        excluded: searchLocalDb(db, { query: "nebula", excludedProjects: ["/repos/beta", homeRepo], limit: 10 })
          .map((r) => r.session_id)
          .sort(),
      };
    });
    assert.deepEqual(migratedResults, roResults);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("canonicalSessionKey recognizes cursor prefix and dedupeSessionsPreferLocal prefers local claude/codex over Obelisk", () => {
  assert.equal(canonicalSessionKey("cursor:comp-123"), "comp-123");
  assert.equal(canonicalSessionKey("claude:shared-uuid-1"), "shared-uuid-1");
  assert.equal(canonicalSessionKey("codex:shared-uuid-2"), "shared-uuid-2");

  const root = makeTempDir("agent-memory-obelisk-dedupe-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, "claude");
    const codexDir = path.join(root, "codex");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    fs.writeFileSync(
      path.join(claudeDir, "shared-uuid-1.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "lu1",
        sessionId: "shared-uuid-1",
        cwd: "/repo/app",
        timestamp: "2026-12-23T10:00:00.000Z",
        message: { role: "user", content: "Local Claude session message" },
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(codexDir, "shared-uuid-2.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "shared-uuid-2", cwd: "/repo/cli" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-23T11:00:00.000Z",
          payload: { id: "lm1", type: "message", role: "user", content: "Local Codex session message" },
        }),
      ].join("\n") + "\n",
    );

    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT,
        started_at TEXT, ended_at TEXT, message_count INTEGER
      );
      CREATE TABLE messages (
        uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT,
        timestamp TEXT, visibility TEXT, is_meta INTEGER
      );
    `);
    obDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        "claude:shared-uuid-1",
        "claude",
        "Obelisk Claude copy",
        "/repo/app",
        "2026-12-23T10:00:00.000Z",
        "2026-12-23T10:05:00.000Z",
        1,
      );
    obDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        "codex:shared-uuid-2",
        "codex",
        "Obelisk Codex copy",
        "/repo/cli",
        "2026-12-23T11:00:00.000Z",
        "2026-12-23T11:05:00.000Z",
        1,
      );
    obDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        "pi:obelisk-only-3",
        "pi",
        "Obelisk Pi only",
        "/repo/pi",
        "2026-12-23T09:00:00.000Z",
        "2026-12-23T09:05:00.000Z",
        1,
      );
    obDb.close();

    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      sources: {
        alma: { enable: false },
        antigravity: { enable: false },
        cursor: { enable: false },
        claude: { enable: true, projectsDir: claudeDir },
        codex: { enable: true, sessionsDir: codexDir },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    collectAll(cfg);

    const store = createStoreApi(cfg);
    const sessions = store.sessions({ limit: 20 });
    const byKey = new Map(sessions.map((s) => [canonicalSessionKey(s.id), s]));
    assert.equal(sessions.length, 3);
    assert.equal(byKey.get("shared-uuid-1")?.source, "claude");
    assert.equal(byKey.get("shared-uuid-2")?.source, "codex");
    assert.equal(byKey.get("obelisk-only-3")?.source, "obelisk:pi");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSourceFilter maps empty, explicit, obelisk, obelisk:<agent>, and plain agent names", () => {
  for (const empty of [null, undefined, "", "   "]) {
    assert.deepEqual(resolveSourceFilter(empty), {
      raw: null,
      queryLocal: true,
      queryExplicit: true,
      queryObelisk: true,
      localSource: null,
      obeliskSubSource: null,
    });
  }

  assert.deepEqual(resolveSourceFilter("explicit"), {
    raw: "explicit",
    queryLocal: false,
    queryExplicit: true,
    queryObelisk: false,
    localSource: null,
    obeliskSubSource: null,
  });
  assert.deepEqual(resolveSourceFilter("  explicit  "), {
    raw: "explicit",
    queryLocal: false,
    queryExplicit: true,
    queryObelisk: false,
    localSource: null,
    obeliskSubSource: null,
  });

  assert.deepEqual(resolveSourceFilter("obelisk"), {
    raw: "obelisk",
    queryLocal: false,
    queryExplicit: false,
    queryObelisk: true,
    localSource: null,
    obeliskSubSource: null,
  });

  assert.deepEqual(resolveSourceFilter("obelisk:pi"), {
    raw: "obelisk:pi",
    queryLocal: false,
    queryExplicit: false,
    queryObelisk: true,
    localSource: null,
    obeliskSubSource: "pi",
  });

  assert.deepEqual(resolveSourceFilter("obelisk:"), {
    raw: "obelisk:",
    queryLocal: false,
    queryExplicit: false,
    queryObelisk: true,
    localSource: null,
    obeliskSubSource: null,
  });

  for (const agent of ["pi", "claude", "codex", "alma", "antigravity"]) {
    assert.deepEqual(resolveSourceFilter(agent), {
      raw: agent,
      queryLocal: true,
      queryExplicit: false,
      queryObelisk: true,
      localSource: agent,
      obeliskSubSource: agent,
    });
  }
});

test("Plain agent source filters route across local and Obelisk stores while preserving obelisk/explicit/dedupe semantics", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-source-routing-"));
  try {
    const archiveDbPath = path.join(root, "archive.sqlite");
    const obeliskPath = path.join(root, "obelisk.sqlite");

    // Seed local SQLite archive with alma + codex (including a duplicate of an Obelisk codex session) + explicit memory
    withArchiveDb(archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "alma:local-1",
            source: "alma",
            title: "Local Alma Session",
            project: "/repo/app",
            created_at: "2026-12-20T10:00:00.000Z",
            updated_at: "2026-12-20T10:05:00.000Z",
          },
          {
            id: "codex:shared-codex-1",
            source: "codex",
            title: "Local Codex Shared Session",
            project: "/repo/app",
            created_at: "2026-12-22T10:00:00.000Z",
            updated_at: "2026-12-22T10:05:00.000Z",
          },
        ],
        messages: [
          {
            id: "la1",
            session_id: "alma:local-1",
            source: "alma",
            role: "user",
            content: "deployment runbook for alma",
            created_at: "2026-12-20T10:01:00.000Z",
          },
          {
            id: "lc1",
            session_id: "codex:shared-codex-1",
            source: "codex",
            role: "user",
            content: "deployment pipeline for local codex",
            created_at: "2026-12-22T10:01:00.000Z",
          },
        ],
      });
      saveExplicitMemory(db, {
        content: "Always run deployment smoke tests before release",
        category: "ops",
        project: "/repo/app",
      });
    });

    // Seed Obelisk SQLite DB with pi, claude, codex (including shared-codex-1 duplicate + ob-codex-only)
    const obDb = new DatabaseSync(obeliskPath);
    try {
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
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          uuid TEXT,
          session_id TEXT,
          role TEXT,
          text TEXT,
          timestamp TEXT,
          visibility TEXT,
          is_meta INTEGER
        );
        CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
      `);
      const insSess = obDb.prepare(
        "INSERT INTO sessions (id, source, title, project_path, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      insSess.run("ob-pi-1", "pi", "Obelisk Pi Session", "/repo/app", "2026-12-21T08:00:00.000Z", "2026-12-21T08:10:00.000Z", 1);
      insSess.run("ob-claude-1", "claude", "Obelisk Claude Session", "/repo/app", "2026-12-21T09:00:00.000Z", "2026-12-21T09:10:00.000Z", 1);
      insSess.run("shared-codex-1", "codex", "Obelisk Codex Duplicate", "/repo/app", "2026-12-22T10:00:00.000Z", "2026-12-22T10:06:00.000Z", 1);
      insSess.run("ob-codex-only", "codex", "Obelisk Codex Unique", "/repo/app", "2026-12-23T10:00:00.000Z", "2026-12-23T10:05:00.000Z", 1);

      const insMsg = obDb.prepare(
        "INSERT INTO messages (uuid, session_id, role, text, timestamp, visibility, is_meta) VALUES (?, ?, ?, ?, ?, 'visible', 0)",
      );
      insMsg.run("op1", "ob-pi-1", "user", "deployment steps for pi agent", "2026-12-21T08:05:00.000Z");
      insMsg.run("ocl1", "ob-claude-1", "user", "deployment checklist for claude agent", "2026-12-21T09:05:00.000Z");
      insMsg.run("ocdup", "shared-codex-1", "user", "deployment notes duplicate codex", "2026-12-22T10:05:00.000Z");
      insMsg.run("oc2", "ob-codex-only", "user", "deployment script for obelisk codex", "2026-12-23T10:02:00.000Z");
      obDb.exec("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;");
    } finally {
      obDb.close();
    }

    const ctx = {
      archiveDbPath,
      obeliskPath,
      excludedProjects: [],
      isExcludedProject: () => false,
      stripPrivateTags: true,
    };

    const makeSpyProviders = () => {
      const counts = { archive: 0, obelisk: 0 };
      const providers = {
        withArchiveRead: (dbPath, fn, { fallback = null } = {}) => {
          counts.archive += 1;
          if (!dbPath || !fs.existsSync(dbPath)) return fallback;
          return withArchiveDb(dbPath, fn);
        },
        withObeliskRead: (dbPath, fn, { fallback = null } = {}) => {
          counts.obelisk += 1;
          if (!dbPath || !fs.existsSync(dbPath)) return fallback;
          return withReadonlyDb(dbPath, fn);
        },
      };
      return { counts, providers };
    };

    // 1. Plain agent names ("pi", "claude", "codex") return matching Obelisk rows when includeObelisk is true
    {
      const { counts, providers } = makeSpyProviders();
      const piSessions = listSessionsWithProviders(ctx, { source: "pi", includeObelisk: true }, providers);
      assert.deepEqual(
        piSessions.map((s) => [s.id, s.source]),
        [["ob-pi-1", "obelisk:pi"]],
      );
      assert.equal(counts.archive, 1);
      assert.equal(counts.obelisk, 1);

      const claudeSessions = listSessionsWithProviders(ctx, { source: "claude", includeObelisk: true }, providers);
      assert.deepEqual(
        claudeSessions.map((s) => [s.id, s.source]),
        [["ob-claude-1", "obelisk:claude"]],
      );

      // Deduplication prefers local codex:shared-codex-1 over Obelisk shared-codex-1, while keeping ob-codex-only
      const codexSessions = listSessionsWithProviders(ctx, { source: "codex", includeObelisk: true }, providers);
      assert.deepEqual(
        codexSessions.map((s) => [s.id, s.source]),
        [
          ["ob-codex-only", "obelisk:codex"],
          ["codex:shared-codex-1", "codex"],
        ],
      );
    }

    // 2. searchArchiveWithProviders with plain agent names returns Obelisk hits when includeObelisk is true
    {
      const { counts, providers } = makeSpyProviders();
      const piHits = searchArchiveWithProviders(ctx, { query: "deployment", source: "pi", includeObelisk: true }, providers);
      assert.deepEqual(
        piHits.map((h) => [h.id, h.source]),
        [["op1", "obelisk:pi"]],
      );
      assert.equal(counts.archive, 1);
      assert.equal(counts.obelisk, 1);

      const claudeHits = searchArchiveWithProviders(ctx, { query: "deployment", source: "claude", includeObelisk: true }, providers);
      assert.deepEqual(
        claudeHits.map((h) => [h.id, h.source]),
        [["ocl1", "obelisk:claude"]],
      );

      const codexHits = searchArchiveWithProviders(ctx, { query: "deployment", source: "codex", includeObelisk: true }, providers);
      assert.ok(codexHits.some((h) => h.id === "lc1" && h.source === "codex"));
      assert.ok(codexHits.some((h) => h.id === "oc2" && h.source === "obelisk:codex"));
    }

    // 3. "obelisk" and "obelisk:pi" skip local SQLite completely and return only Obelisk rows
    {
      const { counts, providers } = makeSpyProviders();
      const obAllSessions = listSessionsWithProviders(ctx, { source: "obelisk", includeObelisk: true }, providers);
      assert.equal(counts.archive, 0);
      assert.equal(counts.obelisk, 1);
      assert.deepEqual(
        obAllSessions.map((s) => s.id),
        ["ob-codex-only", "shared-codex-1", "ob-claude-1", "ob-pi-1"],
      );

      const obPiSessions = listSessionsWithProviders(ctx, { source: "obelisk:pi", includeObelisk: true }, providers);
      assert.equal(counts.archive, 0);
      assert.equal(counts.obelisk, 2);
      assert.deepEqual(
        obPiSessions.map((s) => [s.id, s.source]),
        [["ob-pi-1", "obelisk:pi"]],
      );

      const obAllHits = searchArchiveWithProviders(ctx, { query: "deployment", source: "obelisk", includeObelisk: true }, providers);
      assert.equal(counts.archive, 0);
      assert.equal(counts.obelisk, 3);
      assert.ok(obAllHits.length === 4 && obAllHits.every((h) => h.source.startsWith("obelisk:")));

      const obPiHits = searchArchiveWithProviders(ctx, { query: "deployment", source: "obelisk:pi", includeObelisk: true }, providers);
      assert.equal(counts.archive, 0);
      assert.equal(counts.obelisk, 4);
      assert.deepEqual(
        obPiHits.map((h) => [h.id, h.source]),
        [["op1", "obelisk:pi"]],
      );
    }

    // 4. source: "explicit" queries only explicit memories and never queries Obelisk
    {
      const { counts, providers } = makeSpyProviders();
      const explicitHits = searchArchiveWithProviders(
        ctx,
        { query: "deployment", source: "explicit", includeObelisk: true },
        providers,
      );
      assert.equal(counts.archive, 1);
      assert.equal(counts.obelisk, 0);
      assert.equal(explicitHits.length, 1);
      assert.equal(explicitHits[0].source, "explicit");
      assert.match(explicitHits[0].content, /deployment smoke tests/);

      const explicitSessions = listSessionsWithProviders(ctx, { source: "explicit", includeObelisk: true }, providers);
      assert.deepEqual(explicitSessions, []);
      assert.equal(counts.obelisk, 0);
    }

    // 5. includeObelisk: false never reads Obelisk
    {
      const { counts, providers } = makeSpyProviders();
      assert.deepEqual(listSessionsWithProviders(ctx, { source: "pi", includeObelisk: false }, providers), []);
      assert.deepEqual(searchArchiveWithProviders(ctx, { query: "deployment", source: "pi", includeObelisk: false }, providers), []);
      assert.deepEqual(listSessionsWithProviders(ctx, { source: "obelisk", includeObelisk: false }, providers), []);
      assert.deepEqual(searchArchiveWithProviders(ctx, { query: "deployment", source: "obelisk:pi", includeObelisk: false }, providers), []);
      assert.equal(counts.obelisk, 0);
    }

    // 6. Direct Obelisk adapter functions accept plain agent names, obelisk, obelisk:<agent>, and skip explicit
    withReadonlyDb(obeliskPath, (db) => {
      assert.deepEqual(
        queryObeliskSessionsDb(db, { source: "pi" }).map((s) => [s.id, s.source]),
        [["ob-pi-1", "obelisk:pi"]],
      );
      assert.deepEqual(
        queryObeliskSessionsDb(db, { source: "claude" }).map((s) => [s.id, s.source]),
        [["ob-claude-1", "obelisk:claude"]],
      );
      assert.deepEqual(
        queryObeliskSessionsDb(db, { source: "obelisk:pi" }).map((s) => [s.id, s.source]),
        [["ob-pi-1", "obelisk:pi"]],
      );
      assert.equal(queryObeliskSessionsDb(db, { source: "obelisk" }).length, 4);
      assert.deepEqual(queryObeliskSessionsDb(db, { source: "explicit" }), []);

      assert.deepEqual(
        searchObeliskWithDb(db, { query: "deployment", source: "pi" }).map((h) => [h.id, h.source]),
        [["op1", "obelisk:pi"]],
      );
      assert.deepEqual(
        searchObeliskWithDb(db, { query: "deployment", source: "claude" }).map((h) => [h.id, h.source]),
        [["ocl1", "obelisk:claude"]],
      );
      assert.deepEqual(
        searchObeliskWithDb(db, { query: "deployment", source: "obelisk:pi" }).map((h) => [h.id, h.source]),
        [["op1", "obelisk:pi"]],
      );
      assert.equal(searchObeliskWithDb(db, { query: "deployment", source: "obelisk" }).length, 4);
      assert.deepEqual(searchObeliskWithDb(db, { query: "deployment", source: "explicit" }), []);
    });

    assert.deepEqual(
      queryObeliskSessions(obeliskPath, { source: "pi" }).map((s) => [s.id, s.source]),
      [["ob-pi-1", "obelisk:pi"]],
    );
    assert.deepEqual(queryObeliskSessions(obeliskPath, { source: "explicit" }), []);
    assert.deepEqual(
      searchObeliskDb(obeliskPath, { query: "deployment", source: "claude" }).map((h) => [h.id, h.source]),
      [["ocl1", "obelisk:claude"]],
    );
    assert.deepEqual(searchObeliskDb(obeliskPath, { query: "deployment", source: "explicit" }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("federated search fuses explicit/local/obelisk with RRF, caps to limit, deduplicates overlapping sessions, and orders empty queries by recency", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-rrf-fuse-"));
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const configPath = path.join(root, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        dataDir,
        sources: {
          alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
          antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
          obelisk: { enable: true, dbPath: obeliskDbPath },
        },
      }),
      "utf8",
    );
    const cfg = loadConfig({ configPath });
    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");

    withArchiveDb(cfg.archiveDbPath, (db) => {
      for (let i = 0; i < 6; i += 1) {
        saveExplicitMemory(db, {
          id: `exp-q-${i}`,
          content: `Pinned quasar rule number ${i}`,
          category: "architecture",
          now: new Date(baseMs + (i + 1) * 60_000),
        });
      }
      const sessions = [];
      const messages = [];
      for (let i = 0; i < 6; i += 1) {
        const ts = baseMs + (10 + i) * 60_000;
        sessions.push({
          id: `local-q-${i}`,
          source: "alma",
          title: `Local Quasar ${i}`,
          project: "/repo/quasar",
          created_at_ms: ts,
          updated_at_ms: ts,
        });
        messages.push({
          id: `lm-q-${i}`,
          session_id: `local-q-${i}`,
          source: "alma",
          role: "user",
          content: `Local quasar discussion ${i}`,
          created_at_ms: ts,
        });
      }
      // Shared session present in both local SQLite and Obelisk
      const dupTs = baseMs + 50 * 60_000;
      sessions.push({
        id: "agy:dup-nebula-42",
        source: "antigravity",
        title: "Shared Nebula Local",
        project: "/repo/nebula",
        created_at_ms: dupTs,
        updated_at_ms: dupTs,
      });
      messages.push({
        id: "lm-nebula-dup",
        session_id: "agy:dup-nebula-42",
        source: "antigravity",
        role: "user",
        content: "Nebula shared session local record",
        created_at_ms: dupTs,
      });
      ingestBatch(db, { sessions, messages });
    });

    const obSessions = [];
    const obMessages = [];
    for (let i = 0; i < 6; i += 1) {
      const tsIso = new Date(baseMs + (20 + i) * 60_000).toISOString();
      obSessions.push({
        id: `ob-q-${i}`,
        source: i % 2 === 0 ? "pi" : "codex",
        title: `Obelisk Quasar ${i}`,
        project_path: "/repo/quasar",
        started_at: tsIso,
        ended_at: tsIso,
        message_count: 1,
      });
      obMessages.push({
        uuid: `om-q-${i}`,
        session_id: `ob-q-${i}`,
        role: "user",
        text: `Obelisk quasar discussion ${i}`,
        timestamp: tsIso,
      });
    }
    const obDupIso = new Date(baseMs + 55 * 60_000).toISOString();
    obSessions.push({
      id: "antigravity-cli:dup-nebula-42",
      source: "antigravity-cli",
      title: "Shared Nebula Obelisk Copy",
      project_path: "/repo/nebula",
      started_at: obDupIso,
      ended_at: obDupIso,
      message_count: 1,
    });
    obMessages.push({
      uuid: "om-nebula-dup",
      session_id: "antigravity-cli:dup-nebula-42",
      role: "user",
      text: "Nebula shared session obelisk copy should be deduplicated",
      timestamp: obDupIso,
    });
    const obUniqueIso = new Date(baseMs + 60 * 60_000).toISOString();
    obSessions.push({
      id: "ob-nebula-unique",
      source: "pi",
      title: "Unique Obelisk Nebula",
      project_path: "/repo/nebula",
      started_at: obUniqueIso,
      ended_at: obUniqueIso,
      message_count: 1,
    });
    obMessages.push({
      uuid: "om-nebula-unique",
      session_id: "ob-nebula-unique",
      role: "user",
      text: "Nebula unique obelisk insight",
      timestamp: obUniqueIso,
    });
    createObeliskDb(obeliskDbPath, { sessions: obSessions, messages: obMessages });

    const store = createStoreApi(cfg);

    // 1. Strict limit capping + RRF interleaving across explicit, local, and Obelisk
    const syncHits = store.search({ query: "quasar", limit: 5 });
    assert.equal(syncHits.length, 5, "store.search must strictly cap to requested limit");
    assert.ok(syncHits.some((h) => h.source === "explicit"), "explicit pinned memories should surface near the top");
    assert.ok(syncHits.some((h) => h.source === "alma"), "local archive hits must not be crowded out");
    assert.ok(syncHits.some((h) => h.source.startsWith("obelisk:")), "Obelisk hits must not be starved");
    assert.equal(syncHits[0].source, "explicit", "top explicit pinned memory should lead");
    assert.ok(syncHits.every((h) => Number.isInteger(h.provider_rank) && h.provider_rank >= 0));

    // 2. Worker-thread searchAsync preserves capping, fusion order, and provider_rank
    const asyncHits = await store.searchAsync({ query: "quasar", limit: 5 });
    assert.deepEqual(asyncHits, syncHits);

    // 3. CLI `agent-memory search --limit=5` enforces limit
    const cliRes = spawnSync(
      process.execPath,
      [path.resolve("bin/agent-memory.mjs"), "search", "quasar", "--limit=5", `--config=${configPath}`],
      { encoding: "utf8" },
    );
    assert.equal(cliRes.status, 0, `CLI search failed: ${cliRes.stderr}`);
    assert.ok(!cliRes.stderr.includes("agent-memory:"), `Unexpected CLI stderr: ${cliRes.stderr}`);
    const cliHits = JSON.parse(cliRes.stdout);
    assert.equal(cliHits.length, 5);
    assert.deepEqual(
      cliHits.map((h) => h.id),
      syncHits.map((h) => h.id),
    );

    // 4. Single-source filters preserved
    const explicitOnly = store.search({ query: "quasar", source: "explicit", limit: 4 });
    assert.equal(explicitOnly.length, 4);
    assert.ok(explicitOnly.every((h) => h.source === "explicit"));
    const obPiOnly = store.search({ query: "quasar", source: "obelisk:pi", limit: 4 });
    assert.ok(obPiOnly.length > 0 && obPiOnly.length <= 4);
    assert.ok(obPiOnly.every((h) => h.source === "obelisk:pi"));
    const noObelisk = store.search({ query: "quasar", includeObelisk: false, limit: 4 });
    assert.equal(noObelisk.length, 4);
    assert.ok(noObelisk.every((h) => !h.source.startsWith("obelisk:")));

    // 5. Cross-source deduplication prefers local over Obelisk by canonicalSessionKey
    const nebulaHits = store.search({ query: "nebula", limit: 10 });
    assert.deepEqual(
      nebulaHits.map((h) => h.session_id),
      ["ob-nebula-unique", "agy:dup-nebula-42"],
    );
    assert.equal(nebulaHits[0].provider_rank, 0);
    assert.equal(nebulaHits[1].provider_rank, 0);

    // 6. Empty-query recency ordering: deduplicated + created_at_ms DESC + capped to limit
    const recentHits = store.search({ query: "", limit: 4 });
    assert.equal(recentHits.length, 4);
    assert.ok(
      recentHits.every((h) => h.session_id !== "antigravity-cli:dup-nebula-42"),
      "empty-query merge must deduplicate overlapping Obelisk session",
    );
    for (let i = 1; i < recentHits.length; i += 1) {
      assert.ok(
        recentHits[i - 1].created_at_ms >= recentHits[i].created_at_ms,
        `empty-query hits must be sorted by created_at_ms DESC (${recentHits[i - 1].created_at_ms} >= ${recentHits[i].created_at_ms})`,
      );
    }
    assert.equal(recentHits[0].session_id, "ob-nebula-unique");
    assert.equal(recentHits[1].session_id, "agy:dup-nebula-42");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Obelisk FTS5 search enforces post-redaction term verification for standard, multi-term, CJK, rawFts, and fallback queries", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-ob-priv-fts-"));
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");

    const messages = [
      {
        uuid: "ob-priv-1",
        session_id: "ob-sess-1",
        role: "user",
        text: "status update <private>canary_secret_token private_second_token</private>",
        timestamp: "2026-12-23T10:00:00.000Z",
      },
      {
        uuid: "ob-priv-cjk",
        session_id: "ob-sess-1",
        role: "user",
        text: "公开讨论 <private>机密口令 私有密钥</private>",
        timestamp: "2026-12-23T10:01:00.000Z",
      },
      {
        uuid: "ob-pub-cjk",
        session_id: "ob-sess-1",
        role: "user",
        text: "公开讨论 内存 检索 方案",
        timestamp: "2026-12-23T10:02:00.000Z",
      },
    ];

    // Add 15 stripped-only rows with higher BM25 score for overflow_probe than the 2 visible public rows
    for (let i = 0; i < 15; i += 1) {
      messages.push({
        uuid: `ob-priv-overflow-${i}`,
        session_id: "ob-sess-1",
        role: "user",
        text: `public filler ${i} <private>overflow_probe overflow_probe overflow_probe</private>`,
        timestamp: new Date(Date.parse("2026-12-23T09:00:00.000Z") + i * 1000).toISOString(),
      });
    }
    messages.push(
      {
        uuid: "ob-pub-overflow-1",
        session_id: "ob-sess-1",
        role: "user",
        text: "overflow_probe visible note with extra words to lower bm25 score",
        timestamp: "2026-12-23T10:05:00.000Z",
      },
      {
        uuid: "ob-pub-overflow-2",
        session_id: "ob-sess-1",
        role: "user",
        text: "overflow_probe second visible note with extra words to lower bm25 score",
        timestamp: "2026-12-23T10:06:00.000Z",
      },
    );

    createObeliskDb(obeliskDbPath, {
      sessions: [
        {
          id: "ob-sess-1",
          source: "pi",
          title: "Obelisk Privacy Session",
          project_path: "/repo/app",
          started_at: "2026-12-23T09:00:00.000Z",
          ended_at: "2026-12-23T10:06:00.000Z",
          message_count: messages.length,
        },
      ],
      messages,
    });

    const cfgRedacted = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      privacy: { stripPrivateTags: true, excludedProjects: [] },
      sources: {
        alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
      },
    });
    const storeRedacted = createStoreApi(cfgRedacted);

    // 1. Control: public term returns 1 redacted row without private tokens
    const controlHits = storeRedacted.search({ query: "status", limit: 10 });
    assert.equal(controlHits.length, 1);
    assert.equal(controlHits[0].id, "ob-priv-1");
    assert.equal(controlHits[0].content, "status update");
    assert.ok(!controlHits[0].content.includes("canary_secret_token"));

    // 2. Single-term and multi-term private probes return 0 rows (sync & async)
    assert.deepEqual(storeRedacted.search({ query: "canary_secret_token", limit: 10 }), []);
    assert.deepEqual(await storeRedacted.searchAsync({ query: "canary_secret_token", limit: 10 }), []);
    assert.deepEqual(storeRedacted.search({ query: "canary_secret_token private_second_token", limit: 10 }), []);
    assert.deepEqual(await storeRedacted.searchAsync({ query: "canary_secret_token private_second_token", limit: 10 }), []);
    assert.deepEqual(storeRedacted.search({ query: "private", limit: 10 }), []);

    // 3. Mixed public+private query does not satisfy AND on private token, falls back to public OR match
    const mixedHits = storeRedacted.search({ query: "status canary_secret_token", limit: 10 });
    assert.equal(mixedHits.length, 1);
    assert.equal(mixedHits[0].id, "ob-priv-1");
    assert.equal(mixedHits[0].content, "status update");

    // 4. CJK private probes return 0 rows while visible CJK still matches
    assert.deepEqual(storeRedacted.search({ query: "机密口令", limit: 10 }), []);
    assert.deepEqual(storeRedacted.search({ query: "机密口令 私有密钥", limit: 10 }), []);
    const cjkPublicHits = storeRedacted.search({ query: "内存检索", limit: 10 });
    assert.equal(cjkPublicHits.length, 1);
    assert.equal(cjkPublicHits[0].id, "ob-pub-cjk");

    // 5. rawFts queries with FTS5 operators cannot probe stripped <private> text
    for (const expr of [
      "canary_secret_token",
      "canary*",
      '"canary_secret_token"',
      "status AND canary_secret_token",
      "NEAR(status canary_secret_token, 5)",
      "text:canary_secret_token",
      "private",
    ]) {
      assert.deepEqual(
        searchObeliskDb(obeliskDbPath, { query: expr, rawFts: true, stripPrivateTags: true, limit: 10 }),
        [],
        `rawFts query "${expr}" must not leak stripped <private> text`,
      );
    }
    const rawPublicHits = searchObeliskDb(obeliskDbPath, {
      query: "status OR canary_secret_token",
      rawFts: true,
      stripPrivateTags: true,
      limit: 10,
    });
    assert.equal(rawPublicHits.length, 1);
    assert.equal(rawPublicHits[0].id, "ob-priv-1");
    assert.equal(rawPublicHits[0].content, "status update");

    // 6. Stripped-only hits exceeding CTE fetchLimit still fall back to return visible public hits
    const overflowHits = searchObeliskDb(obeliskDbPath, { query: "overflow_probe", limit: 2, stripPrivateTags: true });
    assert.deepEqual(
      overflowHits.map((r) => r.id).sort(),
      ["ob-pub-overflow-1", "ob-pub-overflow-2"],
    );
    const rawOverflowHits = searchObeliskDb(obeliskDbPath, {
      query: "overflow_probe",
      rawFts: true,
      limit: 2,
      stripPrivateTags: true,
    });
    assert.deepEqual(
      rawOverflowHits.map((r) => r.id).sort(),
      ["ob-pub-overflow-1", "ob-pub-overflow-2"],
    );

    // 7. stripPrivateTags: false preserves unredacted search behavior
    const unredactedHits = searchObeliskDb(obeliskDbPath, {
      query: "canary_secret_token",
      stripPrivateTags: false,
      limit: 10,
    });
    assert.equal(unredactedHits.length, 1);
    assert.equal(unredactedHits[0].id, "ob-priv-1");
    const unredactedRawHits = searchObeliskDb(obeliskDbPath, {
      query: "canary*",
      rawFts: true,
      stripPrivateTags: false,
      limit: 10,
    });
    assert.equal(unredactedRawHits.length, 1);
    assert.equal(unredactedRawHits[0].id, "ob-priv-1");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("openArchiveDb creates idx_messages_source_created_ms on fresh and legacy archives and avoids temp B-tree sorts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-source-created-idx-"));
  try {
    const freshPath = path.join(root, "fresh.sqlite");
    const legacyPath = path.join(root, "legacy.sqlite");
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

    const assertSourcePlans = (db) => {
      const indexes = db.prepare("PRAGMA index_list(messages)").all();
      assert.ok(
        indexes.some((idx) => idx.name === "idx_messages_source_created_ms"),
        "expected idx_messages_source_created_ms on messages",
      );

      const rawSourcePlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT m.id FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
           WHERE m.source = ? ORDER BY m.created_at_ms DESC LIMIT ?`,
        )
        .all("alma", 15);
      const rawSourceDetails = rawSourcePlan.map((r) => String(r.detail || "")).join(" | ");
      assert.match(rawSourceDetails, /SEARCH m USING INDEX idx_messages_source_created_ms/);
      assert.doesNotMatch(rawSourceDetails, /USE TEMP B-TREE FOR ORDER BY/i);

      const rawSourceDatePlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT m.id FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
           WHERE m.created_at_ms >= ? AND m.created_at_ms <= ? AND m.source = ?
           ORDER BY m.created_at_ms DESC LIMIT ?`,
        )
        .all(baseMs, baseMs + 86_400_000, "alma", 15);
      const rawSourceDateDetails = rawSourceDatePlan.map((r) => String(r.detail || "")).join(" | ");
      assert.match(rawSourceDateDetails, /SEARCH m USING INDEX idx_messages_source_created_ms/);
      assert.doesNotMatch(rawSourceDateDetails, /USE TEMP B-TREE FOR ORDER BY/i);
    };

    // 1. Fresh archive
    withArchiveDb(freshPath, (db) => {
      assertSourcePlans(db);
    });

    // 2. Pre-existing archive lacking idx_messages_source_created_ms
    const legacyDb = new DatabaseSync(legacyPath);
    try {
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
          created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_messages_session_turn ON messages(session_id, turn_index);
        CREATE INDEX idx_messages_created_ms ON messages(created_at_ms, id);
        CREATE INDEX idx_messages_source ON messages(source);
        CREATE VIRTUAL TABLE messages_fts USING fts5(
          search_text, content = 'messages', content_rowid = 'rowid', tokenize = 'unicode61'
        );
      `);
      legacyDb
        .prepare("INSERT INTO ingest_meta VALUES (?, ?)")
        .run("migration:sessions_last_user_at_ms_v1", '{"completed":true}');
      legacyDb
        .prepare("INSERT INTO ingest_meta VALUES (?, ?)")
        .run("migration:sessions_project_norm_v1", '{"completed":true}');
      legacyDb
        .prepare("INSERT INTO ingest_meta VALUES (?, ?)")
        .run("migration:messages_fts_external_content_v1", '{"completed":true}');
      legacyDb
        .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("s1", "alma", "Legacy", "/repo", "/repo", new Date(baseMs).toISOString(), baseMs, new Date(baseMs).toISOString(), baseMs, 1, baseMs);
      const ins = legacyDb
        .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("m1", "s1", 0, "alma", "user", "sqlite legacy note", "sqlite legacy note", null, new Date(baseMs).toISOString(), baseMs);
      legacyDb.prepare("INSERT INTO messages_fts (rowid, search_text) VALUES (?, ?)").run(ins.lastInsertRowid, "sqlite legacy note");

      const beforeIndexes = legacyDb.prepare("PRAGMA index_list(messages)").all();
      assert.equal(beforeIndexes.some((idx) => idx.name === "idx_messages_source_created_ms"), false);
    } finally {
      legacyDb.close();
    }

    // 3. Read-only open before migration still works accurately without idx_messages_source_created_ms
    withReadonlyDb(legacyPath, (roDb) => {
      const rawHits = searchLocalDb(roDb, { query: "", source: "alma", limit: 10 });
      assert.deepEqual(rawHits.map((r) => r.id), ["m1"]);
      const ftsHits = searchLocalDb(roDb, {
        query: "sqlite",
        source: "alma",
        since: new Date(baseMs - 1000).toISOString(),
        until: new Date(baseMs + 1000).toISOString(),
        limit: 10,
      });
      assert.deepEqual(ftsHits.map((r) => r.id), ["m1"]);
    });

    // 4. Write open via openArchiveDb upgrades schema in-place without rebuilding messages_fts
    withArchiveDb(legacyPath, (db) => {
      assertSourcePlans(db);
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("searchLocalDb uses selectivity-aware skipCtePass and rowid bounds with exact parity across date windows, rare sources, backfills, and empty slices", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-fts-selectivity-"));
  try {
    const dbPath = path.join(root, "archive.sqlite");
    const dayMs = 86_400_000;
    const baseMs = Date.parse("2026-10-01T00:00:00.000Z");

    const sessions = [
      { id: "s-alma", source: "alma", title: "Alma work", project: "/repo/app", created_at_ms: baseMs, updated_at_ms: baseMs + 60 * dayMs },
      { id: "s-codex", source: "codex", title: "Codex rare", project: "/repo/app", created_at_ms: baseMs, updated_at_ms: baseMs + 60 * dayMs },
    ];
    const messages = [];

    // 100 chronological messages across 50 days: 95% alma, 5% codex (rare source)
    for (let i = 0; i < 100; i += 1) {
      const isRare = i % 20 === 0;
      const source = isRare ? "codex" : "alma";
      const ts = baseMs + Math.floor(i / 2) * dayMs + (i % 2) * 3_600_000;
      const content =
        i % 5 === 0
          ? `sqlite migration entry ${i} extra context`
          : `sqlite notes entry ${i} general discussion`;
      messages.push({
        id: `m-${i}`,
        session_id: isRare ? "s-codex" : "s-alma",
        source,
        role: i % 2 === 0 ? "user" : "assistant",
        content,
        created_at_ms: ts,
      });
    }

    // Interleaved out-of-order historical backfill rows inserted at high rowids (inside recent rowid span, old timestamp)
    const oldBackfillMs = baseMs - 30 * dayMs;
    messages.push({
      id: "backfill-old-1",
      session_id: "s-alma",
      source: "alma",
      role: "user",
      content: "sqlite sqlite sqlite migration old backfill",
      created_at_ms: oldBackfillMs,
    });
    // Recent message inserted after the old backfill so narrow recent rowid range spans backfill-old-1
    const latestMs = baseMs + 50 * dayMs;
    messages.push({
      id: "recent-after-backfill",
      session_id: "s-alma",
      source: "alma",
      role: "user",
      content: "sqlite migration newest post backfill",
      created_at_ms: latestMs,
    });

    // Reference direct-SQL FTS5 helper (no CTE, no rowid bounds) to verify exact IDs, ordering, and rank parity
    const referenceFts = (db, ftsExpr, { source = null, sinceMs = null, untilMs = null, limit = 15 }) => {
      const clauses = [];
      const params = [ftsExpr];
      if (sinceMs !== null) { clauses.push("m.created_at_ms >= ?"); params.push(sinceMs); }
      if (untilMs !== null) { clauses.push("m.created_at_ms <= ?"); params.push(untilMs); }
      if (source) { clauses.push("m.source = ?"); params.push(source); }
      const extra = clauses.length ? ` AND ${clauses.join(" AND ")}` : "";
      return db
        .prepare(
          `SELECT m.id, bm25(messages_fts) AS rank
           FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
           WHERE messages_fts MATCH ?${extra}
           ORDER BY rank ASC, m.created_at_ms DESC LIMIT ?`,
        )
        .all(...params, limit)
        .map((r) => ({ id: r.id, rank: Number(r.rank) }));
    };

    withArchiveDb(dbPath, (db) => {
      ingestBatch(db, { sessions, messages });

      const captured = [];
      const spiedDb = {
        prepare(sql) {
          const stmt = db.prepare(sql);
          return {
            all(...args) {
              captured.push({ sql, args });
              return stmt.all(...args);
            },
            get(...args) {
              captured.push({ sql, args });
              return stmt.get(...args);
            },
            iterate(...args) {
              captured.push({ sql, args });
              return stmt.iterate(...args);
            },
          };
        },
      };

      // 1. Narrow date window (last 2 days): uses rowid bounds (INDEX 0:M1><), skips CTE/cap pass, excludes interleaved old backfill
      const winStartMs = baseMs + 48 * dayMs;
      const winEndMs = latestMs;
      captured.length = 0;
      const dateHits = searchLocalDb(spiedDb, {
        query: "sqlite",
        since: new Date(winStartMs).toISOString(),
        until: new Date(winEndMs).toISOString(),
        limit: 10,
      });
      const expectedDate = referenceFts(db, '"sqlite"', { sinceMs: winStartMs, untilMs: winEndMs, limit: 10 });
      assert.deepEqual(
        dateHits.map((r) => ({ id: r.id, rank: r.rank })),
        expectedDate,
      );
      assert.equal(dateHits.some((r) => r.id === "backfill-old-1"), false, "exact created_at_ms predicate must exclude interleaved old backfill");
      assert.ok(dateHits.some((r) => r.id === "recent-after-backfill"));

      const dateFtsQueries = captured.filter((q) => /messages_fts\s+MATCH\s+\?/i.test(q.sql));
      assert.equal(dateFtsQueries.length, 1, "narrow date window should run a single FTS5 pass");
      assert.doesNotMatch(dateFtsQueries[0].sql, /WITH\s+hits\s+AS/i);
      assert.doesNotMatch(dateFtsQueries[0].sql, /OFFSET\s+\?/i);
      assert.match(dateFtsQueries[0].sql, /messages_fts\.rowid\s*>=\s*\?\s+AND\s+messages_fts\.rowid\s*<=\s*\?/i);

      const datePlan = db.prepare(`EXPLAIN QUERY PLAN ${dateFtsQueries[0].sql}`).all(...dateFtsQueries[0].args);
      const datePlanText = datePlan.map((r) => String(r.detail || "")).join(" | ");
      assert.match(datePlanText, /SCAN messages_fts VIRTUAL TABLE INDEX 0:M1></);

      // 2. Rare source (codex, 5% of archive): uses single-pass skipCtePass without CTE or cap check
      captured.length = 0;
      const rareHits = searchLocalDb(spiedDb, { query: "sqlite", source: "codex", limit: 10 });
      const expectedRare = referenceFts(db, '"sqlite"', { source: "codex", limit: 10 });
      assert.deepEqual(
        rareHits.map((r) => ({ id: r.id, rank: r.rank })),
        expectedRare,
      );
      const rareFtsQueries = captured.filter((q) => /messages_fts\s+MATCH\s+\?/i.test(q.sql));
      assert.equal(rareFtsQueries.length, 1, "rare source should execute single-pass without CTE or cap check");
      assert.doesNotMatch(rareFtsQueries[0].sql, /WITH\s+hits\s+AS/i);
      assert.doesNotMatch(rareFtsQueries[0].sql, /OFFSET\s+\?/i);
      assert.doesNotMatch(rareFtsQueries[0].sql, /rowid\s+IN\s*\(/i);

      // 3. Multi-term AND -> OR fallback on rare source preserves Phase 1 order and skips CTE on both phases
      captured.length = 0;
      const multiRareHits = searchLocalDb(spiedDb, { query: "sqlite migration", source: "codex", limit: 5 });
      assert.equal(multiRareHits.length, 5);
      const multiFtsQueries = captured.filter((q) => /messages_fts\s+MATCH\s+\?/i.test(q.sql));
      assert.ok(multiFtsQueries.length >= 1 && multiFtsQueries.length <= 2);
      for (const q of multiFtsQueries) {
        assert.doesNotMatch(q.sql, /WITH\s+hits\s+AS/i);
        assert.doesNotMatch(q.sql, /OFFSET\s+\?/i);
      }

      // 4. Empty filter slices short-circuit without executing messages_fts MATCH
      for (const emptyOpts of [
        { query: "sqlite", source: "nonexistent-agent", limit: 10 },
        { query: "sqlite", since: "2030-01-01T00:00:00.000Z", until: "2030-01-02T00:00:00.000Z", limit: 10 },
        { query: "sqlite", since: "2026-12-10T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z", limit: 10 },
      ]) {
        captured.length = 0;
        assert.deepEqual(searchLocalDb(spiedDb, emptyOpts), []);
        const ftsCalls = captured.filter((q) => /messages_fts\s+MATCH\s+\?/i.test(q.sql));
        assert.equal(ftsCalls.length, 0, `empty slice should short-circuit before FTS5: ${JSON.stringify(emptyOpts)}`);
      }

      // 5. Out-of-order wide rowid span (>50% of total rows): skips rowid bounds, still uses skipCtePass, exact results
      // Insert a second message at oldBackfillMs with rowid 1's timestamp? Instead, update rowid 1's timestamp to oldBackfillMs
      // so oldBackfillMs spans from rowid 1 to rowid 101 (>50% of total rows) while only matching 2 rows.
      db.prepare("UPDATE messages SET created_at_ms = ? WHERE id = 'm-0'").run(oldBackfillMs);
      captured.length = 0;
      const wideSpanHits = searchLocalDb(spiedDb, {
        query: "sqlite",
        since: new Date(oldBackfillMs - 1000).toISOString(),
        until: new Date(oldBackfillMs + 1000).toISOString(),
        limit: 10,
      });
      const expectedWideSpan = referenceFts(db, '"sqlite"', {
        sinceMs: oldBackfillMs - 1000,
        untilMs: oldBackfillMs + 1000,
        limit: 10,
      });
      assert.deepEqual(
        wideSpanHits.map((r) => ({ id: r.id, rank: r.rank })),
        expectedWideSpan,
      );
      const wideFtsQueries = captured.filter((q) => /messages_fts\s+MATCH\s+\?/i.test(q.sql));
      assert.equal(wideFtsQueries.length, 1);
      assert.doesNotMatch(wideFtsQueries[0].sql, /WITH\s+hits\s+AS/i);
      assert.doesNotMatch(
        wideFtsQueries[0].sql,
        /messages_fts\.rowid\s*>=\s*\?/i,
        "wide rowid span (>50% of archive) must skip rowid range bounds",
      );
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Obelisk sparse FTS5 pre-filter uses INDEX 0:=M1 LIST SUBQUERY and handles 0-hit, 1-hit, multi-hit, AND+OR, and time-bounded queries", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-sparse-fts-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    obDb.exec("CREATE INDEX idx_ob_messages_session ON messages(session_id);");
    const insertSess = obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertMsg = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertFts = obDb.prepare("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)");

    let rowid = 1;
    const addMsg = (uuid, sessionId, text, timestamp, { visibility = "visible", isMeta = 0 } = {}) => {
      insertMsg.run(uuid, sessionId, "user", text, timestamp, visibility, isMeta);
      insertFts.run(rowid, text);
      rowid += 1;
    };

    obDb.exec("BEGIN IMMEDIATE;");
    // 10 sessions in /repo/main so /repo/sparse (2 sessions) is a sparse project
    for (let i = 0; i < 10; i += 1) {
      insertSess.run(
        `main-${i}`,
        "pi",
        `Main ${i}`,
        "/repo/main",
        "2026-12-01T00:00:00.000Z",
        "2026-12-05T00:00:00.000Z",
        3,
      );
      addMsg(`m-main-${i}-a`, `main-${i}`, "deploy error config handler main message", `2026-12-02T00:0${i}:00.000Z`);
    }

    // 2 sparse sessions in /repo/sparse
    insertSess.run("sp-1", "pi", "Sparse 1", "/repo/sparse", "2026-12-10T00:00:00.000Z", "2026-12-15T00:00:00.000Z", 5);
    insertSess.run("sp-2", "codex", "Sparse 2", "/repo/sparse", "2026-12-11T00:00:00.000Z", "2026-12-16T00:00:00.000Z", 5);

    // 1-hit term: "handler" (visible) + a hidden match that must be excluded
    addMsg("sp-handler-hidden", "sp-1", "handler hidden secret", "2026-12-12T00:00:00.000Z", { visibility: "hidden" });
    addMsg("sp-handler-1", "sp-1", "handler single visible hit", "2026-12-12T10:00:00.000Z");

    // 1-hit private-only term: "ghosttoken"
    addMsg("sp-private-only", "sp-1", "<private>ghosttoken only private</private>", "2026-12-12T11:00:00.000Z");

    // Multi-hit AND+OR terms: "error" and "config"
    addMsg("sp-and-1", "sp-1", "error config conjunctive match", "2026-12-12T12:00:00.000Z");
    addMsg("sp-or-older", "sp-2", "error standalone note", "2026-12-13T08:00:00.000Z");
    addMsg("sp-or-newer", "sp-2", "error standalone note", "2026-12-14T08:00:00.000Z");
    addMsg("sp-or-config", "sp-2", "config config high bm25 standalone", "2026-12-15T08:00:00.000Z");
    obDb.exec("COMMIT;");

    // 1. EXPLAIN QUERY PLAN for sparse FTS5 pre-filter uses INDEX 0:=M1 + LIST SUBQUERY
    const prefilterSql = buildObeliskSparseFtsPrefilterSql([
      OBELISK_VISIBLE_MESSAGE_FILTER,
      "m.session_id IN (?, ?)",
    ]);
    const prefilterPlan = obDb.prepare(`EXPLAIN QUERY PLAN ${prefilterSql}`).all('"error"', "sp-1", "sp-2");
    const prefilterDetails = prefilterPlan.map((r) => String(r.detail));
    assert.ok(
      prefilterDetails.some((d) => d.includes("INDEX 0:=M1")),
      `Expected INDEX 0:=M1 in sparse pre-filter plan, got: ${JSON.stringify(prefilterDetails)}`,
    );
    assert.ok(
      prefilterDetails.some((d) => d.includes("LIST SUBQUERY")),
      `Expected LIST SUBQUERY in sparse pre-filter plan, got: ${JSON.stringify(prefilterDetails)}`,
    );

    // 2. 0-hit sparse FTS5 query short-circuits even when /repo/main has matching rows
    const zeroHits = searchObeliskWithDb(obDb, { query: "deploy", project: "/repo/sparse", limit: 10 });
    assert.deepEqual(zeroHits, []);

    // 3. 1-hit sparse FTS5 query returns exact visible match
    const oneHit = searchObeliskWithDb(obDb, { query: "handler", project: "/repo/sparse", limit: 10 });
    assert.deepEqual(
      oneHit.map((h) => h.id),
      ["sp-handler-1"],
    );

    // 1-hit query whose only match is stripped by stripPrivateTags returns [] when enabled, and matches when disabled
    assert.deepEqual(
      searchObeliskWithDb(obDb, { query: "ghosttoken", project: "/repo/sparse", stripPrivateTags: true, limit: 10 }),
      [],
    );
    assert.deepEqual(
      searchObeliskWithDb(obDb, { query: "ghosttoken", project: "/repo/sparse", stripPrivateTags: false, limit: 10 }).map(
        (h) => h.id,
      ),
      ["sp-private-only"],
    );

    // 4. Multi-hit (2+) single-term sparse query respects BM25 + timestamp DESC tie-breaking
    const multiSingle = searchObeliskWithDb(obDb, { query: "error", project: "/repo/sparse", limit: 10 });
    assert.equal(multiSingle.length, 3);
    const newerIdx = multiSingle.findIndex((h) => h.id === "sp-or-newer");
    const olderIdx = multiSingle.findIndex((h) => h.id === "sp-or-older");
    assert.ok(newerIdx !== -1 && olderIdx !== -1 && newerIdx < olderIdx, "equal BM25 hits must tie-break by timestamp DESC");

    // 5. Multi-term AND+OR sparse query returns AND hit first followed by deduplicated OR hits
    const multiAndOr = searchObeliskWithDb(obDb, { query: "error config", project: "/repo/sparse", limit: 10 });
    assert.equal(multiAndOr[0].id, "sp-and-1");
    assert.equal(multiAndOr.length, 4);
    assert.equal(new Set(multiAndOr.map((h) => h.id)).size, 4);

    // 6. Time-bounded sparse FTS5 queries respect since/until on both 1-hit and multi-hit paths
    const boundedOne = searchObeliskWithDb(obDb, {
      query: "error",
      project: "/repo/sparse",
      since: "2026-12-14T00:00:00.000Z",
      until: "2026-12-14T23:59:59.999Z",
      limit: 10,
    });
    assert.deepEqual(
      boundedOne.map((h) => h.id),
      ["sp-or-newer"],
    );
    const boundedZero = searchObeliskWithDb(obDb, {
      query: "handler",
      project: "/repo/sparse",
      since: "2026-12-15T00:00:00.000Z",
      limit: 10,
    });
    assert.deepEqual(boundedZero, []);

    obDb.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Obelisk empty-query raw lookup uses two-phase CO-ROUTINE top_ids CTE, respects stripPrivateTags, and falls back when over-fetch buffer is exhausted", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-obelisk-raw-cte-"));
  try {
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obDb = createObeliskFixtureDb(obeliskDbPath);
    obDb.exec("CREATE INDEX idx_ob_messages_session ON messages(session_id);");
    const insertSess = obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertMsg = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");

    obDb.exec("BEGIN IMMEDIATE;");
    insertSess.run("s-pi", "pi", "Pi Session", "/repo/app", "2026-12-01T00:00:00.000Z", "2026-12-20T00:00:00.000Z", 30);
    insertSess.run("s-codex", "codex", "Codex Session", "/repo/other", "2026-12-01T00:00:00.000Z", "2026-12-20T00:00:00.000Z", 5);

    // 3 older normal visible messages in s-pi
    insertMsg.run("pi-normal-1", "s-pi", "user", "normal older message 1", "2026-12-10T01:00:00.000Z", "visible", 0);
    insertMsg.run("pi-normal-2", "s-pi", "user", "normal older message 2", "2026-12-10T02:00:00.000Z", "visible", 0);
    insertMsg.run("pi-normal-3", "s-pi", "user", "normal older message 3", "2026-12-10T03:00:00.000Z", "visible", 0);

    // 25 newer visible messages in s-pi that are entirely private-tagged (exceeds rawFetchLimit = 18 for limit = 2)
    for (let i = 0; i < 25; i += 1) {
      const ts = `2026-12-15T00:${String(i).padStart(2, "0")}:00.000Z`;
      insertMsg.run(`pi-priv-${i}`, "s-pi", "user", `<private>secret payload ${i}</private>`, ts, "visible", 0);
    }

    // 2 normal visible messages in s-codex
    insertMsg.run("codex-1", "s-codex", "user", "codex visible 1", "2026-12-12T01:00:00.000Z", "visible", 0);
    insertMsg.run("codex-2", "s-codex", "user", "codex visible 2", "2026-12-12T02:00:00.000Z", "visible", 0);
    obDb.exec("COMMIT;");

    // 1. EXPLAIN QUERY PLAN for two-phase raw CTE shows CO-ROUTINE top_ids + INTEGER PRIMARY KEY lookup
    const cteSql = buildObeliskRawRecentCteSql([OBELISK_VISIBLE_MESSAGE_FILTER, "m.session_id IN (?)"]);
    const ctePlan = obDb.prepare(`EXPLAIN QUERY PLAN ${cteSql}`).all("s-pi", 60);
    const cteDetails = ctePlan.map((r) => String(r.detail));
    assert.ok(
      cteDetails.some((d) => d.includes("CO-ROUTINE top_ids")),
      `Expected CO-ROUTINE top_ids in raw CTE plan, got: ${JSON.stringify(cteDetails)}`,
    );
    assert.ok(
      cteDetails.some((d) => d.includes("SEARCH m USING INTEGER PRIMARY KEY (rowid=?)")),
      `Expected SEARCH m USING INTEGER PRIMARY KEY (rowid=?) in raw CTE plan, got: ${JSON.stringify(cteDetails)}`,
    );

    // 2. Empty-query lookup with stripPrivateTags=false returns newest private-tagged rows directly via CTE
    const rawUnstripped = searchObeliskWithDb(obDb, {
      query: "",
      source: "obelisk:pi",
      stripPrivateTags: false,
      limit: 2,
    });
    assert.deepEqual(
      rawUnstripped.map((h) => h.id),
      ["pi-priv-24", "pi-priv-23"],
    );

    // 3. Empty-query lookup with stripPrivateTags=true exhausts the 18-row CTE over-fetch buffer and falls back to unbounded scan
    const rawStrippedFallback = searchObeliskWithDb(obDb, {
      query: "",
      source: "obelisk:pi",
      stripPrivateTags: true,
      limit: 2,
    });
    assert.deepEqual(
      rawStrippedFallback.map((h) => h.id),
      ["pi-normal-3", "pi-normal-2"],
    );

    // 4. Unfiltered empty-query lookup with stripPrivateTags=true returns newest surviving rows across all sources
    const unfilteredStripped = searchObeliskWithDb(obDb, {
      query: "",
      stripPrivateTags: true,
      limit: 3,
    });
    assert.deepEqual(
      unfilteredStripped.map((h) => h.id),
      ["codex-2", "codex-1", "pi-normal-3"],
    );

    obDb.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("maxPerSession caps chatty sessions in local and Obelisk FTS (including CTE-cap fallback, filters, sparse fast path, and AND/OR merge)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-max-per-session-"));
  try {
    const cfg = loadConfig({ dataDir: path.join(root, "state") });
    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");

    // 1. SQL builders emit ROW_NUMBER partitioning only when maxPerSession is set
    assert.doesNotMatch(buildLocalFtsSearchSql(), /ROW_NUMBER\(\)/i);
    assert.match(buildLocalFtsSearchSql([], { maxPerSession: 1 }), /ROW_NUMBER\(\)\s+OVER\s*\(\s*PARTITION\s+BY\s+m\.session_id/i);
    assert.doesNotMatch(buildObeliskFtsSearchSql(), /ROW_NUMBER\(\)/i);
    assert.match(buildObeliskFtsSearchSql([], { maxPerSession: 1 }), /ROW_NUMBER\(\)\s+OVER\s*\(\s*PARTITION\s+BY\s+m\.session_id/i);

    // 2. mergeFtsPhaseRows tracks per-session counts so OR rows never exceed maxPerSession
    const mergedCapped = mergeFtsPhaseRows(
      [{ id: "m-and-1", session_id: "s-chatty" }],
      [
        { id: "m-or-chatty-2", session_id: "s-chatty" },
        { id: "m-or-other-1", session_id: "s-other-1" },
        { id: "m-or-other-2", session_id: "s-other-2" },
      ],
      3,
      { maxPerSession: 1 },
    );
    assert.deepEqual(
      mergedCapped.map((r) => [r.id, r.session_id]),
      [
        ["m-and-1", "s-chatty"],
        ["m-or-other-1", "s-other-1"],
        ["m-or-other-2", "s-other-2"],
      ],
    );

    // 3. Local SQLite archive: 35 chatty turns (> safeLimit * 10 for limit=3) + 2 fix sessions + 1 sparse-project session
    const sessions = [
      { id: "s-chatty", source: "alma", title: "Chatty Debug Loop", project: "/repo/app", created_at_ms: baseMs, updated_at_ms: baseMs + 40_000 },
      { id: "s-fix-1", source: "alma", title: "Fix Session One", project: "/repo/app", created_at_ms: baseMs + 50_000, updated_at_ms: baseMs + 50_000 },
      { id: "s-fix-2", source: "antigravity", title: "Fix Session Two", project: "/repo/other", created_at_ms: baseMs + 60_000, updated_at_ms: baseMs + 60_000 },
      { id: "s-sparse", source: "alma", title: "Sparse Project Session", project: "/repo/sparse-only", created_at_ms: baseMs + 70_000, updated_at_ms: baseMs + 70_000 },
    ];
    const messages = [];
    for (let i = 0; i < 35; i += 1) {
      messages.push({
        id: `m-chatty-${i}`,
        session_id: "s-chatty",
        source: "alma",
        role: "user",
        content: `errstack errstack errstack failure turn ${i}${i === 0 ? " rootcause" : ""}`,
        created_at_ms: baseMs + i * 1000,
      });
    }
    messages.push(
      {
        id: "m-fix-1",
        session_id: "s-fix-1",
        source: "alma",
        role: "assistant",
        content: "Resolved errstack by resetting connection pool",
        created_at_ms: baseMs + 50_000,
      },
      {
        id: "m-fix-2",
        session_id: "s-fix-2",
        source: "antigravity",
        role: "assistant",
        content: "Patched errstack retry backoff timeout",
        created_at_ms: baseMs + 60_000,
      },
      {
        id: "m-sparse-1",
        session_id: "s-sparse",
        source: "alma",
        role: "user",
        content: "Single sparse errstack occurrence",
        created_at_ms: baseMs + 70_000,
      },
    );

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, { sessions, messages });
    });

    // Read-only SQLite compatibility (PRAGMA query_only = ON)
    withReadonlyDb(cfg.archiveDbPath, (roDb) => {
      // Unfiltered query with limit=3 -> CTE cap is 30 < 35 chatty rows -> exercises fallback past CTE cap
      const capped = searchLocalDb(roDb, { query: "errstack", limit: 3, maxPerSession: 1 });
      assert.equal(capped.length, 3);
      assert.equal(new Set(capped.map((r) => r.session_id)).size, 3, "maxPerSession=1 must return 3 distinct sessions");

      // Multi-term AND -> OR fallback respects maxPerSession across phases (s-chatty matches AND once, OR fills others)
      const andOrCapped = searchLocalDb(roDb, { query: "errstack rootcause", limit: 3, maxPerSession: 1 });
      assert.equal(andOrCapped.length, 3);
      assert.equal(andOrCapped[0].session_id, "s-chatty");
      assert.equal(new Set(andOrCapped.map((r) => r.session_id)).size, 3);

      // Omitted / null maxPerSession preserves multi-turn-per-session behavior
      const uncapped = searchLocalDb(roDb, { query: "errstack", limit: 5 });
      assert.equal(uncapped.length, 5);
      assert.ok(uncapped.every((r) => r.session_id === "s-chatty"));

      // Filtered queries (project, source, since/until) work with maxPerSession=1
      const projectFiltered = searchLocalDb(roDb, { query: "errstack", project: "/repo/app", limit: 5, maxPerSession: 1 });
      assert.deepEqual(new Set(projectFiltered.map((r) => r.session_id)), new Set(["s-chatty", "s-fix-1"]));

      const sourceFiltered = searchLocalDb(roDb, { query: "errstack", source: "antigravity", limit: 5, maxPerSession: 1 });
      assert.deepEqual(sourceFiltered.map((r) => r.session_id), ["s-fix-2"]);

      const timeFiltered = searchLocalDb(roDb, {
        query: "errstack",
        since: new Date(baseMs + 45_000).toISOString(),
        until: new Date(baseMs + 65_000).toISOString(),
        limit: 5,
        maxPerSession: 1,
      });
      assert.deepEqual(new Set(timeFiltered.map((r) => r.session_id)), new Set(["s-fix-1", "s-fix-2"]));

      // Sparse-session fast path (1 session, 1 message) works with maxPerSession=1
      const sparseHits = searchLocalDb(roDb, { query: "errstack", project: "/repo/sparse-only", limit: 5, maxPerSession: 1 });
      assert.deepEqual(sparseHits.map((r) => r.id), ["m-sparse-1"]);
    });

    // 4. Obelisk DB: 35 chatty turns + 2 fix sessions under read-only handle
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const obSessions = [
      { id: "ob-chatty", source: "pi", title: "Obelisk Chatty", project_path: "/repo/app", started_at: new Date(baseMs).toISOString(), ended_at: new Date(baseMs + 40_000).toISOString(), message_count: 35 },
      { id: "ob-fix-1", source: "pi", title: "Obelisk Fix 1", project_path: "/repo/app", started_at: new Date(baseMs + 50_000).toISOString(), ended_at: new Date(baseMs + 50_000).toISOString(), message_count: 1 },
      { id: "ob-fix-2", source: "claude", title: "Obelisk Fix 2", project_path: "/repo/other", started_at: new Date(baseMs + 60_000).toISOString(), ended_at: new Date(baseMs + 60_000).toISOString(), message_count: 1 },
    ];
    const obMessages = [];
    for (let i = 0; i < 35; i += 1) {
      obMessages.push({
        uuid: `ob-chatty-${i}`,
        session_id: "ob-chatty",
        role: "user",
        text: `errstack errstack errstack obelisk loop ${i}`,
        timestamp: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    obMessages.push(
      {
        uuid: "ob-fix-1-m",
        session_id: "ob-fix-1",
        role: "assistant",
        text: "Fixed errstack in obelisk session one",
        timestamp: new Date(baseMs + 50_000).toISOString(),
      },
      {
        uuid: "ob-fix-2-m",
        session_id: "ob-fix-2",
        role: "assistant",
        text: "Fixed errstack in obelisk session two",
        timestamp: new Date(baseMs + 60_000).toISOString(),
      },
    );
    createObeliskDb(obeliskDbPath, { sessions: obSessions, messages: obMessages });

    withReadonlyDb(obeliskDbPath, (obRoDb) => {
      const obCapped = searchObeliskWithDb(obRoDb, { query: "errstack", limit: 3, maxPerSession: 1 });
      assert.equal(obCapped.length, 3);
      assert.equal(new Set(obCapped.map((r) => r.session_id)).size, 3);

      const obUncapped = searchObeliskWithDb(obRoDb, { query: "errstack", limit: 5 });
      assert.equal(obUncapped.length, 5);
      assert.ok(obUncapped.every((r) => r.session_id === "ob-chatty"));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
