/**
 * Local SQLite archive schema, migrations, connection lifecycle, snapshot
 * read-only open, metadata persistence, and transactional batch ingestion.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  makeTempDir,
  safeChmodSync,
  sanitizeSingleLine,
  segmentForFts,
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', project TEXT,
  created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0, last_user_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, source TEXT NOT NULL,
  role TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL, model TEXT,
  created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_messages_created_ms ON messages(created_at_ms, id);
CREATE INDEX IF NOT EXISTS idx_messages_source ON messages(source);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_ms ON sessions(updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_last_user_ms ON sessions(last_user_at_ms DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  search_text,
  content = 'messages',
  content_rowid = 'rowid',
  tokenize = 'unicode61'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
END;
CREATE TABLE IF NOT EXISTS explicit_memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  search_text TEXT NOT NULL,
  category TEXT,
  project TEXT,
  source TEXT NOT NULL DEFAULT 'explicit',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  forgotten_at TEXT,
  forgotten_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_explicit_memories_status_updated
  ON explicit_memories(status, updated_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_explicit_memories_category
  ON explicit_memories(category);
CREATE INDEX IF NOT EXISTS idx_explicit_memories_project
  ON explicit_memories(project);
CREATE VIRTUAL TABLE IF NOT EXISTS explicit_memories_fts USING fts5(
  memory_id UNINDEXED,
  category,
  project,
  content,
  search_text,
  tokenize = 'unicode61'
);`;

const LAST_USER_AT_MS_BACKFILL_KEY = "migration:sessions_last_user_at_ms_v1";
const MESSAGES_FTS_EXTERNAL_CONTENT_KEY = "migration:messages_fts_external_content_v1";

function getSegmentedTitle(title, cache) {
  if (!title) return "";
  let segmented = cache.get(title);
  if (segmented === undefined) {
    segmented = segmentForFts(title);
    cache.set(title, segmented);
  }
  return segmented;
}

export function openSnapshotDb(resolved, directErr, onTempDir) {
  const tmpDir = makeTempDir("agent-memory-ro-");
  if (typeof onTempDir === "function") onTempDir(tmpDir);
  const tmpDb = path.join(tmpDir, path.basename(resolved));
  let db = null;
  try {
    fs.copyFileSync(resolved, tmpDb);
    for (const suffix of ["-wal", "-shm"]) {
      if (fs.existsSync(`${resolved}${suffix}`)) fs.copyFileSync(`${resolved}${suffix}`, `${tmpDb}${suffix}`);
    }
    db = new DatabaseSync(tmpDb, { readOnly: true, timeout: 5000 });
    db.exec("PRAGMA query_only = ON;");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return { db, tmpDir };
  } catch {
    if (db) try { db.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw directErr;
  }
}

export function withReadonlyDb(dbPath, fn, { onTempDir = null } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) throw new Error(`SQLite database not found: ${dbPath}`);
  const resolved = fs.realpathSync(dbPath);
  let db = null;
  let tmpDir = null;

  // Phase 1: Open and probe database (snapshot fallback only on open/probe failure).
  try {
    db = new DatabaseSync(resolved, { readOnly: true, timeout: 5000 });
    db.exec("PRAGMA query_only = ON;");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch (directErr) {
    if (db) { try { db.close(); } catch {} db = null; }
    ({ db, tmpDir } = openSnapshotDb(resolved, directErr, onTempDir));
  }

  // Phase 2: Execute callback outside the open/probe catch so query errors propagate directly.
  try {
    return fn(db);
  } finally {
    if (db) try { db.close(); } catch {}
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function tightenSqlitePermissions(archiveDbPath) {
  for (const filePath of [archiveDbPath, `${archiveDbPath}-wal`, `${archiveDbPath}-shm`]) {
    if (fs.existsSync(filePath)) safeChmodSync(filePath, 0o600);
  }
}

function backfillLastUserAtMs(db) {
  const hasMessages = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
  if (hasMessages) {
    db.exec(`UPDATE sessions SET last_user_at_ms = (
      SELECT MAX(m.created_at_ms) FROM messages m WHERE m.session_id = sessions.id AND m.role = 'user'
    );`);
  }
  setMeta(db, LAST_USER_AT_MS_BACKFILL_KEY, { completed: true });
}

function migrateMessagesFtsExternalContent(db) {
  const sessionsWithTitles = db
    .prepare("SELECT id, title FROM sessions WHERE title IS NOT NULL AND title != ''")
    .all();
  if (sessionsWithTitles.length > 0) {
    const titleSegCache = new Map();
    const updateSearchText = db.prepare(
      `UPDATE messages
       SET search_text = CASE WHEN search_text = '' THEN ? ELSE ? || ' ' || search_text END
       WHERE session_id = ?`,
    );
    for (const s of sessionsWithTitles) {
      const titleSeg = getSegmentedTitle(sanitizeSingleLine(s.title), titleSegCache);
      if (titleSeg) updateSearchText.run(titleSeg, titleSeg, s.id);
    }
  }
  db.exec(`
    DROP TRIGGER IF EXISTS messages_fts_ad;
    DROP TABLE IF EXISTS messages_fts;
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      search_text,
      content = 'messages',
      content_rowid = 'rowid',
      tokenize = 'unicode61'
    );
    CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
    END;
    INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
  `);
  setMeta(db, MESSAGES_FTS_EXTERNAL_CONTENT_KEY, { completed: true });
}

export function runImmediateTx(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    fn();
    db.exec("COMMIT;");
  } catch (err) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw err;
  }
}

export function openArchiveDb(archiveDbPath) {
  const dir = path.dirname(archiveDbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmodSync(dir, 0o700);
  const db = new DatabaseSync(archiveDbPath, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  const existingCols = db.prepare("PRAGMA table_info(sessions)").all();
  if (existingCols.length === 0) {
    db.exec(SCHEMA_SQL);
    setMeta(db, LAST_USER_AT_MS_BACKFILL_KEY, { completed: true });
    setMeta(db, MESSAGES_FTS_EXTERNAL_CONTENT_KEY, { completed: true });
    tightenSqlitePermissions(archiveDbPath);
    return db;
  }
  if (!existingCols.some((col) => col.name === "last_user_at_ms")) {
    runImmediateTx(db, () => {
      db.exec("CREATE TABLE IF NOT EXISTS ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      const cols = db.prepare("PRAGMA table_info(sessions)").all();
      if (!cols.some((col) => col.name === "last_user_at_ms")) db.exec("ALTER TABLE sessions ADD COLUMN last_user_at_ms INTEGER;");
      if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) backfillLastUserAtMs(db);
    });
  }
  db.exec(SCHEMA_SQL);
  if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) {
    runImmediateTx(db, () => { if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) backfillLastUserAtMs(db); });
  }
  if (!getMeta(db, MESSAGES_FTS_EXTERNAL_CONTENT_KEY)) {
    runImmediateTx(db, () => { if (!getMeta(db, MESSAGES_FTS_EXTERNAL_CONTENT_KEY)) migrateMessagesFtsExternalContent(db); });
  }
  tightenSqlitePermissions(archiveDbPath);
  return db;
}

export function withArchiveDb(archiveDbPath, fn) {
  const db = openArchiveDb(archiveDbPath);
  try { return fn(db); } finally { db.close(); tightenSqlitePermissions(archiveDbPath); }
}

export function getMeta(db, key) {
  const row = db.prepare("SELECT value FROM ingest_meta WHERE key = ?").get(key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

export function setMeta(db, key, value) {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  db.prepare("INSERT OR REPLACE INTO ingest_meta (key, value) VALUES (?, ?)").run(key, raw);
}

function prepareIngestStatements(db) {
  return {
    upsertSession: db.prepare(`INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
        project = COALESCE(excluded.project, sessions.project),
        updated_at = CASE WHEN excluded.updated_at_ms >= sessions.updated_at_ms THEN excluded.updated_at ELSE sessions.updated_at END,
        updated_at_ms = MAX(sessions.updated_at_ms, excluded.updated_at_ms)`),
    msgExists: db.prepare("SELECT 1 FROM messages WHERE id = ?"),
    maxTurn: db.prepare("SELECT COALESCE(MAX(turn_index), -1) AS m FROM messages WHERE session_id = ?"),
    getTitle: db.prepare("SELECT title FROM sessions WHERE id = ?"),
    insertMsg: db.prepare("INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
    insertFts: db.prepare("INSERT INTO messages_fts (rowid, search_text) VALUES (?, ?)"),
    refreshCount: db.prepare("UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id) WHERE id = ?"),
    updateLastUserAt: db.prepare(`UPDATE sessions SET last_user_at_ms = CASE
      WHEN last_user_at_ms IS NULL THEN ? ELSE MAX(last_user_at_ms, ?) END WHERE id = ?`),
  };
}

function ensureMessageSession(m, stmts, state) {
  if (state.titleMap.has(m.session_id)) return;
  const row = stmts.getTitle.get(m.session_id);
  if (row) { state.titleMap.set(m.session_id, sanitizeSingleLine(row.title || "")); return; }
  const c = toIsoAndMs(m.created_at_ms ?? m.created_at);
  const title = sanitizeSingleLine(m.session_title || "");
  stmts.upsertSession.run(m.session_id, m.source, title, m.project ?? null, c.iso, c.ms, c.iso, c.ms);
  state.titleMap.set(m.session_id, title);
  state.sessionsUpserted += 1;
}

function ingestMessage(m, stmts, state, { stripPrivateTags = true } = {}) {
  if (stmts.msgExists.get(m.id)) return;
  const cleanContent = stripSystemWrappers(m.content, { source: m.source, role: m.role, stripPrivateTags });
  if (!cleanContent) return;

  ensureMessageSession(m, stmts, state);
  const nextTurn = state.turnMap.get(m.session_id) ?? Number(stmts.maxTurn.get(m.session_id)?.m ?? -1) + 1;
  state.turnMap.set(m.session_id, nextTurn + 1);

  const c = toIsoAndMs(m.created_at_ms ?? m.created_at);
  const bodySeg = segmentForFts(cleanContent);
  const titleSeg = getSegmentedTitle(state.titleMap.get(m.session_id) || "", state.titleSegCache);
  const searchText = titleSeg ? `${titleSeg} ${bodySeg}` : bodySeg;

  const { lastInsertRowid } = stmts.insertMsg.run(
    m.id, m.session_id, nextTurn, m.source, m.role, cleanContent, searchText, m.model ?? null, c.iso, c.ms,
  );
  stmts.insertFts.run(lastInsertRowid, searchText);
  if (m.role === "user") {
    const prev = state.lastUserMsBySession.get(m.session_id);
    if (prev === undefined || c.ms > prev) state.lastUserMsBySession.set(m.session_id, c.ms);
  }
  state.touched.add(m.session_id);
  state.messagesInserted += 1;
}

/** Losslessly ingest sessions and messages into local archive.sqlite (idempotent on message.id). */
export function ingestBatch(db, { sessions = [], messages = [] }, { stripPrivateTags = true } = {}) {
  if (sessions.length === 0 && messages.length === 0) return { sessionsUpserted: 0, messagesInserted: 0 };
  const stmts = prepareIngestStatements(db);
  const state = {
    sessionsUpserted: 0, messagesInserted: 0, touched: new Set(),
    lastUserMsBySession: new Map(), turnMap: new Map(), titleMap: new Map(), titleSegCache: new Map(),
  };

  runImmediateTx(db, () => {
    for (const s of sessions) {
      const c = toIsoAndMs(s.created_at_ms ?? s.created_at);
      const u = toIsoAndMs(s.updated_at_ms ?? s.updated_at ?? c.ms);
      const title = sanitizeSingleLine(s.title || "");
      stmts.upsertSession.run(s.id, s.source, title, s.project ?? null, c.iso, c.ms, u.iso, u.ms);
      state.titleMap.set(s.id, title);
      state.sessionsUpserted += 1;
    }
    for (const m of messages) ingestMessage(m, stmts, state, { stripPrivateTags });
    for (const sid of state.touched) stmts.refreshCount.run(sid);
    for (const [sid, ms] of state.lastUserMsBySession) stmts.updateLastUserAt.run(ms, ms, sid);
  });
  return { sessionsUpserted: state.sessionsUpserted, messagesInserted: state.messagesInserted };
}
