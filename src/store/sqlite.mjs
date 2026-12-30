/**
 * Local SQLite archive lifecycle, transactional ingestion, and read-only queries.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { resolveSourceFilter } from "./source-filter.mjs";
import {
  buildNormalizedProjectFilterSql,
  buildProjectFilterSql,
  compileProjectMatcher,
  matchesProjectFilter,
  normalizeProjectPath,
} from "../config.mjs";
import {
  buildSafeFtsQuery, escapeSqlLike, extractFtsSubTokens, extractQueryTerms, formatFtsTerms,
  hasSymbolBearingTerms, hasSymbolToken, isStopwordOnlyQuery, makeTempDir, parseTimeBoundMs,
  safeChmodSync, sanitizeSingleLine, segmentForFts, stripPrivateTags as stripPrivateTagBlocks,
  stripSystemWrappers, toIsoAndMs,
} from "../utils.mjs";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', project TEXT, project_norm TEXT,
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
CREATE INDEX IF NOT EXISTS idx_messages_user_session_turn ON messages(session_id, turn_index, created_at_ms, id) WHERE role = 'user';
CREATE INDEX IF NOT EXISTS idx_messages_created_ms ON messages(created_at_ms, id);
CREATE INDEX IF NOT EXISTS idx_messages_source ON messages(source);
CREATE INDEX IF NOT EXISTS idx_messages_source_created_ms ON messages(source, created_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_ms ON sessions(updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_last_user_ms ON sessions(last_user_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project_norm ON sessions(project_norm);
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
const PROJECT_NORM_BACKFILL_KEY = "migration:sessions_project_norm_v1";
const SESSION_ID_INLINE_THRESHOLD = 500;
export const SPARSE_SESSION_ROWID_SESSION_CAP = 5;
export const SPARSE_SESSION_ROWID_MSG_CAP = 200;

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

function backfillProjectNorm(db) {
  const rows = db.prepare("SELECT id, project FROM sessions").all();
  const updateStmt = db.prepare("UPDATE sessions SET project_norm = ? WHERE id = ?");
  for (const row of rows) {
    const norm = normalizeProjectPath(row.project) || null;
    updateStmt.run(norm, row.id);
  }
  setMeta(db, PROJECT_NORM_BACKFILL_KEY, { completed: true });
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

function runImmediateTx(db, fn) {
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
    setMeta(db, PROJECT_NORM_BACKFILL_KEY, { completed: true });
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
  if (!existingCols.some((col) => col.name === "project_norm")) {
    runImmediateTx(db, () => {
      db.exec("CREATE TABLE IF NOT EXISTS ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      const cols = db.prepare("PRAGMA table_info(sessions)").all();
      if (!cols.some((col) => col.name === "project_norm")) db.exec("ALTER TABLE sessions ADD COLUMN project_norm TEXT;");
      if (!getMeta(db, PROJECT_NORM_BACKFILL_KEY)) backfillProjectNorm(db);
    });
  }
  db.exec(SCHEMA_SQL);
  if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) {
    runImmediateTx(db, () => { if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) backfillLastUserAtMs(db); });
  }
  if (!getMeta(db, PROJECT_NORM_BACKFILL_KEY)) {
    runImmediateTx(db, () => { if (!getMeta(db, PROJECT_NORM_BACKFILL_KEY)) backfillProjectNorm(db); });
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

/**
 * Rebuild FTS5 indexes (`messages_fts` and `explicit_memories_fts`) inside an
 * immediate transaction without dropping or resetting the underlying archive tables.
 */
export function rebuildArchiveFts(archiveDbPath) {
  return withArchiveDb(archiveDbPath, (db) => {
    let messagesCount = 0;
    let explicitMemoriesCount = 0;
    runImmediateTx(db, () => {
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');");
      messagesCount = Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);

      db.exec("DELETE FROM explicit_memories_fts;");
      const activeRows = db
        .prepare(
          `SELECT id, category, project, content, search_text
           FROM explicit_memories
           WHERE status = 'active'`,
        )
        .all();
      const insertExplicitFts = db.prepare(
        `INSERT INTO explicit_memories_fts (memory_id, category, project, content, search_text)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const row of activeRows) {
        insertExplicitFts.run(
          row.id,
          row.category || "",
          row.project || "",
          row.content,
          row.search_text,
        );
      }
      explicitMemoriesCount = activeRows.length;
    });
    return { messagesCount, explicitMemoriesCount };
  });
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
    upsertSession: db.prepare(`INSERT INTO sessions (id, source, title, project, project_norm, created_at, created_at_ms, updated_at, updated_at_ms, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
        project = COALESCE(excluded.project, sessions.project),
        project_norm = CASE WHEN excluded.project IS NOT NULL THEN excluded.project_norm ELSE sessions.project_norm END,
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
  const project = m.project ?? null;
  const projectNorm = normalizeProjectPath(project) || null;
  stmts.upsertSession.run(m.session_id, m.source, title, project, projectNorm, c.iso, c.ms, c.iso, c.ms);
  state.titleMap.set(m.session_id, title);
  state.sessionsUpserted += 1;
}

function ingestMessage(m, stmts, state, { stripPrivateTags = true, alreadyCleaned = false } = {}) {
  if (stmts.msgExists.get(m.id)) return;
  const cleanContent =
    alreadyCleaned === true
      ? String(m.content ?? "").trim()
      : stripSystemWrappers(m.content, { source: m.source, role: m.role, stripPrivateTags });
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
export function ingestBatch(
  db,
  { sessions = [], messages = [] },
  { stripPrivateTags = true, alreadyCleaned = false } = {},
) {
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
      const project = s.project ?? null;
      const projectNorm = normalizeProjectPath(project) || null;
      stmts.upsertSession.run(s.id, s.source, title, project, projectNorm, c.iso, c.ms, u.iso, u.ms);
      state.titleMap.set(s.id, title);
      state.sessionsUpserted += 1;
    }
    for (const m of messages) ingestMessage(m, stmts, state, { stripPrivateTags, alreadyCleaned });
    for (const sid of state.touched) stmts.refreshCount.run(sid);
    for (const [sid, ms] of state.lastUserMsBySession) stmts.updateLastUserAt.run(ms, ms, sid);
  });
  return { sessionsUpserted: state.sessionsUpserted, messagesInserted: state.messagesInserted };
}

const LOCAL_SEARCH_COLS =
  "m.id, m.session_id, m.turn_index, m.source, m.role, m.content, m.created_at, m.created_at_ms, s.title AS session_title, s.project";

export function normalizeMaxPerSession(value) {
  if (value === null || value === undefined || value === false) return null;
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function buildLocalFtsSearchSql(whereClauses = [], { maxPerSession = null } = {}) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  if (normalizeMaxPerSession(maxPerSession) !== null) {
    return `WITH hits AS (
             SELECT rowid, bm25(messages_fts) AS rank FROM messages_fts
             WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?
           ),
           ranked AS (
             SELECT ${LOCAL_SEARCH_COLS}, hits.rank,
                    ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY hits.rank ASC, m.created_at_ms DESC) AS session_rn
             FROM hits JOIN messages m ON m.rowid = hits.rowid LEFT JOIN sessions s ON s.id = m.session_id
             ${whereSql}
           )
           SELECT id, session_id, turn_index, source, role, content, created_at, created_at_ms, session_title, project, rank
           FROM ranked
           WHERE session_rn <= ?
           ORDER BY rank ASC, created_at_ms DESC LIMIT ?`;
  }
  return `WITH hits AS (
           SELECT rowid, bm25(messages_fts) AS rank FROM messages_fts
           WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?
         )
         SELECT ${LOCAL_SEARCH_COLS}, hits.rank
         FROM hits JOIN messages m ON m.rowid = hits.rowid LEFT JOIN sessions s ON s.id = m.session_id
         ${whereSql} ORDER BY hits.rank ASC, m.created_at_ms DESC LIMIT ?`;
}

export function ftsReachedCandidateCap(db, ftsExpr, candidateLimit) {
  return Boolean(
    db.prepare("SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1 OFFSET ?")
      .get(ftsExpr, Math.max(0, candidateLimit - 1)),
  );
}

/**
 * Build a session_id membership predicate that stays safely below SQLite's bound-parameter
 * limit and works on strictly read-only connections (PRAGMA query_only = ON).
 */
export function buildSessionIdFilterSql(columnSql, sessionIds, { inlineThreshold = SESSION_ID_INLINE_THRESHOLD } = {}) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    return { clause: "1 = 0", params: [] };
  }
  if (sessionIds.length === 1) {
    return { clause: `${columnSql} = ?`, params: [sessionIds[0]] };
  }
  if (sessionIds.length <= inlineThreshold) {
    return {
      clause: `${columnSql} IN (${sessionIds.map(() => "?").join(", ")})`,
      params: sessionIds,
    };
  }
  return {
    clause: `${columnSql} IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(sessionIds)],
  };
}

function hasColumn(db, tableName, columnName) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return cols.some((col) => col.name === columnName);
}

function resolveEligibleLocalSessionIds(db, { project = null, allowAncestor = false, isExcluded = null } = {}) {
  const normalizedProject = normalizeProjectPath(project);
  if (!normalizedProject && !isExcluded) {
    return { active: false, ids: null, totalSessions: 0 };
  }

  const hasProjectNorm = hasColumn(db, "sessions", "project_norm");
  if (normalizedProject && hasProjectNorm) {
    const projectSql = buildNormalizedProjectFilterSql("project_norm", normalizedProject, { allowAncestor });
    const rows = db.prepare(`SELECT id, project FROM sessions WHERE ${projectSql.clause}`).all(...projectSql.params);
    const ids = [];
    for (const row of rows) {
      if (isExcluded && isExcluded(row.project)) continue;
      ids.push(row.id);
    }
    if (ids.length === 0) {
      return { active: true, ids, totalSessions: 0 };
    }
    const totalSessions = Number(db.prepare("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? rows.length);
    return { active: true, ids, totalSessions };
  }

  // Fallback for unmigrated read-only archives (no project_norm column) or excludedProjects-only filtering
  const rows = db.prepare("SELECT id, project FROM sessions").all();
  const ids = [];
  let excludedAny = false;
  for (const row of rows) {
    if (normalizedProject && !matchesProjectFilter(row.project, normalizedProject, { allowAncestor })) {
      excludedAny = true;
      continue;
    }
    if (isExcluded && isExcluded(row.project)) {
      excludedAny = true;
      continue;
    }
    ids.push(row.id);
  }
  if (!normalizedProject && !excludedAny) {
    return { active: false, ids: null, totalSessions: rows.length };
  }
  return { active: true, ids, totalSessions: rows.length };
}

function buildLocalSearchWhere({ since, until, source, sessionIds = null }) {
  const where = [];
  const params = [];
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (sinceMs !== null) { where.push("m.created_at_ms >= ?"); params.push(sinceMs); }
  if (untilMs !== null) { where.push("m.created_at_ms <= ?"); params.push(untilMs); }
  if (source) { where.push("m.source = ?"); params.push(source); }
  if (sessionIds !== null) {
    const sessSql = buildSessionIdFilterSql("m.session_id", sessionIds);
    where.push(sessSql.clause);
    params.push(...sessSql.params);
  }
  return { where, params, hasDateFilter: sinceMs !== null || untilMs !== null };
}

export function mergeFtsPhaseRows(primaryRows, fallbackRows, safeLimit, { maxPerSession = null } = {}) {
  const sessionCap = normalizeMaxPerSession(maxPerSession);
  if (sessionCap === null) {
    if (primaryRows.length === 0) return fallbackRows.slice(0, safeLimit);
    const merged = primaryRows.slice(0, safeLimit);
    if (merged.length >= safeLimit) return merged;
    const seen = new Set(merged.map((r) => r.id));
    for (const row of fallbackRows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      merged.push(row);
      if (merged.length >= safeLimit) break;
    }
    return merged;
  }

  const merged = [];
  const seen = new Set();
  const sessionCounts = new Map();
  const tryPush = (row) => {
    if (seen.has(row.id)) return false;
    const sid = row.session_id;
    if (sid !== undefined && sid !== null) {
      const count = sessionCounts.get(sid) ?? 0;
      if (count >= sessionCap) return false;
      sessionCounts.set(sid, count + 1);
    }
    seen.add(row.id);
    merged.push(row);
    return true;
  };

  for (const row of primaryRows) {
    if (merged.length >= safeLimit) break;
    tryPush(row);
  }
  if (merged.length >= safeLimit) return merged;
  for (const row of fallbackRows) {
    if (merged.length >= safeLimit) break;
    tryPush(row);
  }
  return merged;
}

export function runFilteredOrLimitedQuery(db, baseSql, params, limit, isExcluded, offset = 0) {
  if (!isExcluded) {
    if (offset > 0) {
      return db.prepare(`${baseSql} LIMIT ? OFFSET ?`).all(...params, limit, offset);
    }
    return db.prepare(`${baseSql} LIMIT ?`).all(...params, limit);
  }
  if (limit <= 0) return [];
  const out = [];
  let skipped = 0;
  for (const row of db.prepare(baseSql).iterate(...params)) {
    if (isExcluded(row.project)) continue;
    if (skipped < offset) {
      skipped += 1;
      continue;
    }
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

function isTinyLocalSessionMessageSet(db, sessionIds) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0 || sessionIds.length > SPARSE_SESSION_ROWID_SESSION_CAP) {
    return false;
  }
  const sessSql = buildSessionIdFilterSql("session_id", sessionIds);
  const count = Number(
    db.prepare(`SELECT COUNT(*) AS c FROM (SELECT 1 FROM messages WHERE ${sessSql.clause} LIMIT ?)`)
      .get(...sessSql.params, SPARSE_SESSION_ROWID_MSG_CAP + 1)?.c ?? 0,
  );
  return count <= SPARSE_SESSION_ROWID_MSG_CAP;
}

function resolveLocalFtsFilterPlan(db, { baseWhere, baseParams, hasDateFilter, sessionFilter }) {
  let skipCtePass =
    sessionFilter.active &&
    (sessionFilter.ids.length <= SPARSE_SESSION_ROWID_SESSION_CAP ||
      (sessionFilter.totalSessions > 0 && sessionFilter.ids.length * 2 < sessionFilter.totalSessions));
  const sparseSessionIds =
    sessionFilter.active && isTinyLocalSessionMessageSet(db, sessionFilter.ids) ? sessionFilter.ids : null;
  let rowidBounds = null;

  if (baseWhere.length > 0 && (hasDateFilter || !skipCtePass)) {
    const whereSql = baseWhere.join(" AND ");
    if (hasDateFilter) {
      const slice = db
        .prepare(`SELECT COUNT(*) AS c, MIN(m.rowid) AS min_r, MAX(m.rowid) AS max_r FROM messages m WHERE ${whereSql}`)
        .get(...baseParams);
      if (slice?.min_r === null || slice?.min_r === undefined) {
        return { empty: true, skipCtePass: false, sparseSessionIds: null, rowidBounds: null };
      }
      const filteredCount = Number(slice.c ?? 0);
      if (filteredCount === 0) {
        return { empty: true, skipCtePass: false, sparseSessionIds: null, rowidBounds: null };
      }
      const totalMessages = Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);
      if (totalMessages > 0 && filteredCount * 2 < totalMessages) {
        skipCtePass = true;
      }
      const minRowid = Number(slice.min_r);
      const maxRowid = Number(slice.max_r);
      if (totalMessages > 0 && maxRowid >= minRowid && (maxRowid - minRowid + 1) * 2 < totalMessages) {
        rowidBounds = { min: minRowid, max: maxRowid };
        skipCtePass = true;
      }
    } else {
      const slice = db
        .prepare(`SELECT COUNT(*) AS c FROM messages m WHERE ${whereSql}`)
        .get(...baseParams);
      const filteredCount = Number(slice?.c ?? 0);
      if (filteredCount === 0) {
        return { empty: true, skipCtePass: false, sparseSessionIds: null, rowidBounds: null };
      }
      const totalMessages = Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);
      if (totalMessages > 0 && filteredCount * 2 < totalMessages) {
        skipCtePass = true;
      }
    }
  }

  return { empty: false, skipCtePass, sparseSessionIds, rowidBounds };
}

function runLocalFtsPhase(
  db,
  ftsExpr,
  {
    where,
    params,
    safeLimit,
    maxPerSession = null,
    skipCtePass = false,
    sparseSessionIds = null,
    rowidBounds = null,
    baseWhere = [],
    baseParams = [],
  },
) {
  const safeMaxPerSession = normalizeMaxPerSession(maxPerSession);

  // Fast FTS5 rowid pre-check for tiny eligible session sets (e.g., sparse cwd):
  // avoids scanning 40k+ FTS5 postings when 0 or 1 rows match in the eligible sessions.
  if (sparseSessionIds) {
    const sessSql = buildSessionIdFilterSql("session_id", sparseSessionIds);
    const matchedRowids = db
      .prepare(
        `SELECT rowid FROM messages_fts
         WHERE messages_fts MATCH ? AND rowid IN (SELECT rowid FROM messages WHERE ${sessSql.clause})`,
      )
      .all(ftsExpr, ...sessSql.params);
    if (matchedRowids.length === 0) {
      return [];
    }
    if (matchedRowids.length === 1) {
      const extraWhere = baseWhere.length > 0 ? ` AND ${baseWhere.join(" AND ")}` : "";
      return db
        .prepare(
          `SELECT ${LOCAL_SEARCH_COLS}, 0 AS rank
           FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
           WHERE m.rowid = ?${extraWhere} LIMIT 1`,
        )
        .all(matchedRowids[0].rowid, ...baseParams);
    }
  }

  const hasFilters = where.length > 0;
  const needsWidenedCte = hasFilters || safeMaxPerSession !== null;
  if (!skipCtePass) {
    const candidateLimit = needsWidenedCte ? Math.min(safeLimit * 10, 1000) : safeLimit;
    const sql = buildLocalFtsSearchSql(where, { maxPerSession: safeMaxPerSession });
    const rows = safeMaxPerSession !== null
      ? db.prepare(sql).all(ftsExpr, candidateLimit, ...params, safeMaxPerSession, safeLimit)
      : db.prepare(sql).all(ftsExpr, candidateLimit, ...params, safeLimit);
    if (!needsWidenedCte || rows.length >= safeLimit || !ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
      return rows;
    }
  }

  const fallbackWhereClauses = [];
  const fallbackParams = [ftsExpr];
  if (rowidBounds) {
    fallbackWhereClauses.push("messages_fts.rowid >= ?", "messages_fts.rowid <= ?");
    fallbackParams.push(rowidBounds.min, rowidBounds.max);
  }
  if (where.length > 0) {
    fallbackWhereClauses.push(...where);
    fallbackParams.push(...params);
  }
  const fallbackWhere = fallbackWhereClauses.length > 0 ? ` AND ${fallbackWhereClauses.join(" AND ")}` : "";
  if (safeMaxPerSession !== null) {
    return db
      .prepare(
        `WITH matched AS (
           SELECT ${LOCAL_SEARCH_COLS}, bm25(messages_fts) AS rank
           FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
           WHERE messages_fts MATCH ?${fallbackWhere}
         ),
         ranked AS (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rank ASC, created_at_ms DESC) AS session_rn
           FROM matched
         )
         SELECT id, session_id, turn_index, source, role, content, created_at, created_at_ms, session_title, project, rank
         FROM ranked
         WHERE session_rn <= ?
         ORDER BY rank ASC, created_at_ms DESC LIMIT ?`,
      )
      .all(...fallbackParams, safeMaxPerSession, safeLimit);
  }
  return db
    .prepare(
      `SELECT ${LOCAL_SEARCH_COLS}, bm25(messages_fts) AS rank
       FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
       WHERE messages_fts MATCH ?${fallbackWhere} ORDER BY rank ASC, m.created_at_ms DESC LIMIT ?`,
    )
    .all(...fallbackParams, safeLimit);
}

export const LITERAL_FALLBACK_SCAN_LIMIT = 5000;
export const LITERAL_FTS_CANDIDATE_LIMIT = 2000;

export function buildLiteralMatchClause(terms, columns) {
  const parts = [];
  const params = [];
  for (const term of terms) {
    const pattern = `%${escapeSqlLike(String(term).toLowerCase())}%`;
    const colChecks = columns.map((col) => `LOWER(COALESCE(${col}, '')) LIKE ? ESCAPE '\\'`);
    parts.push(`(${colChecks.join(" OR ")})`);
    for (let i = 0; i < columns.length; i += 1) params.push(pattern);
  }
  return { clause: parts.join(" AND "), params };
}

export function runLiteralFallbackWithSymbols(cleanQuery, literalTerms, safeLimit, runPhase) {
  const effectiveTerms = literalTerms.length > 0 ? literalTerms : [cleanQuery.toLowerCase()];
  const primaryRows = runPhase(effectiveTerms);
  if (primaryRows.length >= safeLimit || effectiveTerms.length <= 1) {
    return primaryRows;
  }
  const symbolTerms = effectiveTerms.filter((t) => hasSymbolToken(t));
  if (symbolTerms.length > 0 && symbolTerms.length < effectiveTerms.length) {
    return mergeFtsPhaseRows(primaryRows, runPhase(symbolTerms), safeLimit);
  }
  return primaryRows;
}

export function buildLocalLiteralFtsPrefilterSql({ where = [], litClause, tierClause = null, isExcluded = false }) {
  const allWhere = [...where, litClause].filter(Boolean);
  const whereSql = allWhere.length ? `WHERE ${allWhere.join(" AND ")}` : "";
  const tierSelectSql = tierClause ? `, CASE WHEN (${tierClause}) THEN 0 ELSE 1 END AS match_tier` : "";
  const orderBySql = tierClause ? "match_tier ASC, m.created_at_ms DESC" : "m.created_at_ms DESC";
  const limitSql = isExcluded ? "" : " LIMIT ?";
  return `WITH hits AS (
            SELECT rowid FROM messages_fts
            WHERE messages_fts MATCH ?
            ORDER BY rowid DESC
            LIMIT ?
          )
          SELECT ${LOCAL_SEARCH_COLS}, 0 AS rank${tierSelectSql}
          FROM hits
          JOIN messages m ON m.rowid = hits.rowid
          LEFT JOIN sessions s ON s.id = m.session_id
          ${whereSql}
          ORDER BY ${orderBySql}${limitSql}`;
}

function runLocalLiteralFtsPrefilter(
  db,
  ftsExpr,
  filterTerms,
  tierTerms,
  { where, params, safeLimit, candidateLimit = LITERAL_FTS_CANDIDATE_LIMIT, isExcluded = null },
) {
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(filterTerms, ["m.content", "s.title"]);
  const tier = tierTerms ? buildLiteralMatchClause(tierTerms, ["m.content", "s.title"]) : null;
  const baseSql = buildLocalLiteralFtsPrefilterSql({
    where,
    litClause,
    tierClause: tier ? tier.clause : null,
    isExcluded: true,
  });
  const baseParams = [ftsExpr, candidateLimit, ...(tier ? tier.params : []), ...params, ...litParams];
  return runFilteredOrLimitedQuery(db, baseSql, baseParams, safeLimit, isExcluded);
}

function runLocalLiteralPhase(
  db,
  literalTerms,
  { where, params, safeLimit, scanLimit = LITERAL_FALLBACK_SCAN_LIMIT, isExcluded = null, tierTerms = null },
) {
  const filterWhereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, ["content", "session_title"]);
  const tier = tierTerms ? buildLiteralMatchClause(tierTerms, ["content", "session_title"]) : null;
  const tierSelectSql = tier ? `, CASE WHEN (${tier.clause}) THEN 0 ELSE 1 END AS match_tier` : "";
  const orderBySql = tier ? "match_tier ASC, created_at_ms DESC" : "created_at_ms DESC";
  const baseParams = [...params, scanLimit, ...(tier ? tier.params : []), ...litParams];
  return runFilteredOrLimitedQuery(
    db,
    `WITH recent_window AS (
       SELECT ${LOCAL_SEARCH_COLS}
       FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
       ${filterWhereSql}
       ORDER BY m.created_at_ms DESC LIMIT ?
     )
     SELECT *, 0 AS rank${tierSelectSql} FROM recent_window
     WHERE ${litClause}
     ORDER BY ${orderBySql}`,
    baseParams,
    safeLimit,
    isExcluded,
  );
}

function runLocalLiteralFallback(db, cleanQuery, literalTerms, opts) {
  const effectiveTerms = literalTerms.length > 0 ? literalTerms : [cleanQuery.toLowerCase()];
  const symbolTerms = effectiveTerms.filter((t) => hasSymbolToken(t));
  const filterTerms = symbolTerms.length > 0 ? symbolTerms : effectiveTerms;
  const tierTerms = filterTerms.length < effectiveTerms.length ? effectiveTerms : null;
  const subTokens = extractFtsSubTokens(filterTerms);

  if (subTokens.length > 0) {
    const ftsExpr = formatFtsTerms(subTokens, "and");
    const candidateLimit = opts.candidateLimit ?? LITERAL_FTS_CANDIDATE_LIMIT;
    const rows = runLocalLiteralFtsPrefilter(db, ftsExpr, filterTerms, tierTerms, { ...opts, candidateLimit });
    if (rows.length >= opts.safeLimit || !ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
      return rows;
    }
  }
  return runLocalLiteralPhase(db, filterTerms, { ...opts, tierTerms });
}

function runLocalRecentFallback(db, { where, params, safeLimit, isExcluded = null }) {
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return runFilteredOrLimitedQuery(
    db,
    `SELECT ${LOCAL_SEARCH_COLS}, 0 AS rank FROM messages m LEFT JOIN sessions s ON s.id = m.session_id ${clause}
     ORDER BY m.created_at_ms DESC`,
    params,
    safeLimit,
    isExcluded,
  );
}

function hasTable(db, tableName) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

export function searchLocalDb(
  db,
  {
    query = "",
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
    limit = 15,
    maxPerSession = null,
    rawFts = false,
    excludedProjects = [],
  } = {},
) {
  if (!hasTable(db, "messages") || !hasTable(db, "sessions") || !hasTable(db, "messages_fts")) {
    return [];
  }
  const cleanQuery = rawFts ? "" : sanitizeSingleLine(query);
  if (!rawFts && cleanQuery && isStopwordOnlyQuery(cleanQuery)) {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const safeMaxPerSession = normalizeMaxPerSession(maxPerSession);
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const sessionFilter = resolveEligibleLocalSessionIds(db, { project, allowAncestor, isExcluded });
  if (sessionFilter.active && sessionFilter.ids.length === 0) {
    return [];
  }

  const { where: baseWhere, params: baseParams, hasDateFilter } = buildLocalSearchWhere({ since, until, source });
  const { where, params } = sessionFilter.active
    ? buildLocalSearchWhere({ since, until, source, sessionIds: sessionFilter.ids })
    : { where: baseWhere, params: baseParams };

  let rows;
  if (rawFts) {
    const ftsExpr = String(query || "").trim();
    if (!ftsExpr) {
      rows = runLocalRecentFallback(db, { where, params, safeLimit });
    } else {
      const ftsPlan = resolveLocalFtsFilterPlan(db, { baseWhere, baseParams, hasDateFilter, sessionFilter });
      if (ftsPlan.empty) return [];
      const ftsOpts = { where, params, safeLimit, maxPerSession: safeMaxPerSession, ...ftsPlan, baseWhere, baseParams };
      rows = runLocalFtsPhase(db, ftsExpr, ftsOpts);
    }
  } else if (!cleanQuery) {
    rows = runLocalRecentFallback(db, { where, params, safeLimit });
  } else {
    const literalTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
    const terms = extractQueryTerms(cleanQuery);
    if (terms.length === 0 || hasSymbolBearingTerms(terms)) {
      rows = runLocalLiteralFallback(db, cleanQuery, literalTerms, { where, params, safeLimit });
    } else {
      const ftsPlan = resolveLocalFtsFilterPlan(db, { baseWhere, baseParams, hasDateFilter, sessionFilter });
      if (ftsPlan.empty) return [];
      const ftsOpts = { where, params, safeLimit, maxPerSession: safeMaxPerSession, ...ftsPlan, baseWhere, baseParams };
      if (terms.length === 1) {
        rows = runLocalFtsPhase(db, formatFtsTerms(terms, "or"), ftsOpts);
      } else {
        const andRows = runLocalFtsPhase(db, formatFtsTerms(terms, "and"), ftsOpts);
        if (andRows.length >= safeLimit) {
          rows = andRows;
        } else {
          const orRows = runLocalFtsPhase(db, formatFtsTerms(terms, "or"), ftsOpts);
          rows = mergeFtsPhaseRows(andRows, orRows, safeLimit, { maxPerSession: safeMaxPerSession });
        }
      }
    }
  }
  return rows.map((r) => ({
    id: r.id, session_id: r.session_id, session_title: r.session_title || "(untitled)",
    project: r.project || null, turn_index: Number(r.turn_index), source: r.source, role: r.role,
    content: r.content, created_at: r.created_at, created_at_ms: Number(r.created_at_ms), rank: Number(r.rank ?? 0),
  }));
}

export function queryLocalOverview(archiveDbPath) {
  if (!fs.existsSync(archiveDbPath)) {
    return { sessionCount: 0, messageCount: 0, explicitMemoryCount: 0, earliestAt: null, latestAt: null, bySource: [] };
  }
  return withArchiveDb(archiveDbPath, (db) => {
    const sessions = db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS min_at, MAX(updated_at) AS max_at FROM sessions").get();
    const messages = db.prepare("SELECT COUNT(*) AS c FROM messages").get();
    const explicit = db.prepare("SELECT COUNT(*) AS c FROM explicit_memories WHERE status = 'active'").get();
    const bySource = db.prepare("SELECT source, COUNT(*) AS c FROM messages GROUP BY source ORDER BY source").all();
    return {
      sessionCount: Number(sessions?.c ?? 0), messageCount: Number(messages?.c ?? 0),
      explicitMemoryCount: Number(explicit?.c ?? 0),
      earliestAt: sessions?.min_at ?? null, latestAt: sessions?.max_at ?? null,
      bySource: bySource.map((r) => ({ source: r.source, count: Number(r.c) })),
    };
  });
}

export function queryLocalSessionsDb(
  db,
  { source = null, since = null, until = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  const filter = resolveSourceFilter(source);
  if (!filter.queryLocal || !hasTable(db, "sessions")) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = [];
  const params = [];
  if (filter.localSource) { where.push("source = ?"); params.push(filter.localSource); }
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  if (sinceMs !== null) { where.push("updated_at_ms >= ?"); params.push(sinceMs); }
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (untilMs !== null) { where.push("updated_at_ms <= ?"); params.push(untilMs); }
  const projectSql = hasColumn(db, "sessions", "project_norm")
    ? buildNormalizedProjectFilterSql("project_norm", project)
    : buildProjectFilterSql("project", project);
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return runFilteredOrLimitedQuery(
    db,
    `SELECT id, source, title, project, created_at, updated_at, updated_at_ms, message_count FROM sessions ${clause} ORDER BY updated_at_ms DESC`,
    params,
    limit,
    isExcluded,
  );
}

export function queryLocalSessions(
  archiveDbPath,
  { source = null, since = null, until = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  const filter = resolveSourceFilter(source);
  if (!fs.existsSync(archiveDbPath) || !filter.queryLocal) return [];
  return withArchiveDb(archiveDbPath, (db) =>
    queryLocalSessionsDb(db, { source, since, until, project, limit, excludedProjects }),
  );
}

export function queryLocalRecentMessages(archiveDbPath, { sinceMs, limit, excludedProjects = [] }) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const sql = `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                      s.title AS session_title, s.project
               FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
               WHERE m.created_at_ms >= ? AND m.role != 'tool' ORDER BY m.created_at_ms DESC`;
  return withArchiveDb(archiveDbPath, (db) =>
    runFilteredOrLimitedQuery(db, sql, [sinceMs], limit, isExcluded).reverse(),
  );
}

export function queryLocalUserSessionMetadata(archiveDbPath, fetchLimit, { excludedProjects = [] } = {}) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  return withArchiveDb(archiveDbPath, (db) =>
    runFilteredOrLimitedQuery(
      db,
      `SELECT id, source, title, project, last_user_at_ms AS last_user_ms
       FROM sessions WHERE last_user_at_ms IS NOT NULL ORDER BY last_user_at_ms DESC`,
      [],
      fetchLimit,
      isExcluded,
    ),
  );
}

export function queryLocalUserMessagesForSessions(archiveDbPath, archiveIds, { edgeTurnLimit = null } = {}) {
  if (!archiveIds || archiveIds.length === 0 || !fs.existsSync(archiveDbPath)) return [];
  const useWindow = Number.isInteger(edgeTurnLimit) && edgeTurnLimit > 0;
  const placeholders = archiveIds.map(() => "?").join(", ");
  return withArchiveDb(archiveDbPath, (db) => {
    if (useWindow) {
      return db.prepare(
        `WITH ranked AS (
           SELECT
             rowid AS msg_rowid,
             session_id,
             ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index ASC, created_at_ms ASC, id ASC) AS rn_asc,
             COUNT(*) OVER (PARTITION BY session_id) AS total_cnt
           FROM messages
           WHERE role = 'user' AND session_id IN (${placeholders})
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
      ).all(...archiveIds, edgeTurnLimit, edgeTurnLimit);
    }
    return db.prepare(
      `SELECT session_id, content, created_at, created_at_ms
       FROM messages
       WHERE role = 'user' AND session_id IN (${placeholders})
       ORDER BY turn_index ASC, created_at_ms ASC`,
    ).all(...archiveIds);
  });
}

function clampNonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function queryLocalTurnsDb(
  db,
  sessionId,
  { messageId = null, before = 3, after = 3, limit = 30, offset = 0, excludedProjects = [] } = {},
) {
  if (!hasTable(db, "sessions") || !hasTable(db, "messages")) return null;
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const cols = "id, turn_index, source, role, content, created_at";
  const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId);
  if (!session || (isExcluded && isExcluded(session.project))) return null;
  const totalMessages = Number(
    db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get(sessionId)?.c ?? 0,
  );
  const safeLimit = clampNonNegativeInt(limit);
  const safeOffset = clampNonNegativeInt(offset);
  const safeBefore = clampNonNegativeInt(before);
  const safeAfter = clampNonNegativeInt(after);
  if (messageId) {
    const anchor = db.prepare("SELECT turn_index FROM messages WHERE session_id = ? AND id = ?").get(sessionId, messageId);
    if (!anchor) {
      return {
        session,
        messages: [],
        anchor_found: false,
        anchor_id: messageId,
        total_messages: totalMessages,
        has_more: totalMessages > 0,
      };
    }
    const t = Number(anchor.turn_index);
    const rows = db.prepare(`SELECT ${cols} FROM messages WHERE session_id = ? AND turn_index BETWEEN ? AND ? ORDER BY turn_index ASC`)
      .all(sessionId, Math.max(0, t - safeBefore), t + safeAfter);
    const hasMore = rows.length > 0
      ? Boolean(
          db.prepare("SELECT EXISTS(SELECT 1 FROM messages WHERE session_id = ? AND turn_index > ?) AS more")
            .get(sessionId, Number(rows[rows.length - 1].turn_index))?.more,
        )
      : totalMessages > 0;
    return {
      session,
      messages: rows,
      anchor_found: true,
      anchor_id: messageId,
      total_messages: totalMessages,
      has_more: hasMore,
    };
  }
  const rows = safeLimit === 0
    ? []
    : db.prepare(`SELECT ${cols} FROM messages WHERE session_id = ? ORDER BY turn_index ASC LIMIT ? OFFSET ?`)
        .all(sessionId, safeLimit, safeOffset);
  return {
    session,
    messages: rows,
    total_messages: totalMessages,
    has_more: safeOffset + rows.length < totalMessages,
  };
}

function normalizeOptionalTag(value) {
  if (value === null || value === undefined) return null;
  const trimmed = sanitizeSingleLine(value);
  return trimmed || null;
}

function formatExplicitRow(r) {
  return {
    id: r.id,
    content: r.content,
    category: r.category || null,
    project: r.project || null,
    source: r.source || "explicit",
    status: r.status,
    created_at: r.created_at,
    created_at_ms: Number(r.created_at_ms),
    updated_at: r.updated_at,
    updated_at_ms: Number(r.updated_at_ms),
    forgotten_at: r.forgotten_at || null,
    forgotten_at_ms: r.forgotten_at_ms !== null && r.forgotten_at_ms !== undefined ? Number(r.forgotten_at_ms) : null,
  };
}

const EXPLICIT_COLS =
  "id, content, category, project, source, status, created_at, created_at_ms, updated_at, updated_at_ms, forgotten_at, forgotten_at_ms";

export function saveExplicitMemory(
  db,
  {
    content,
    category = null,
    project = null,
    source = "explicit",
    id = null,
    now = new Date(),
    stripPrivateTags = true,
  } = {},
) {
  const shouldStripPrivate = stripPrivateTags !== false;
  const cleanSource = normalizeOptionalTag(source) || "explicit";
  const cleanContent = stripSystemWrappers(String(content ?? ""), {
    source: cleanSource,
    role: "explicit",
    stripPrivateTags: shouldStripPrivate,
  }).trim();
  if (!cleanContent) {
    throw new Error("Explicit memory content must be a non-empty string");
  }
  const rawCategory =
    shouldStripPrivate && category !== null && category !== undefined ? stripPrivateTagBlocks(category) : category;
  const rawProject =
    shouldStripPrivate && project !== null && project !== undefined ? stripPrivateTagBlocks(project) : project;
  const cleanCategory = normalizeOptionalTag(rawCategory);
  const cleanProject = normalizeProjectPath(normalizeOptionalTag(rawProject)) || null;
  const ts = toIsoAndMs(now instanceof Date ? now.getTime() : now);
  const memId = id ? sanitizeSingleLine(id) : `mem_${crypto.randomBytes(6).toString("hex")}`;
  const searchText = segmentForFts([cleanContent, cleanCategory, cleanProject].filter(Boolean).join(" "));

  runImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO explicit_memories
        (id, content, search_text, category, project, source, status, created_at, created_at_ms, updated_at, updated_at_ms, forgotten_at, forgotten_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, NULL)`,
    ).run(memId, cleanContent, searchText, cleanCategory, cleanProject, cleanSource, ts.iso, ts.ms, ts.iso, ts.ms);

    db.prepare(
      `INSERT INTO explicit_memories_fts (memory_id, category, project, content, search_text)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(memId, cleanCategory || "", cleanProject || "", cleanContent, searchText);
  });

  const row = db.prepare(`SELECT ${EXPLICIT_COLS} FROM explicit_memories WHERE id = ?`).get(memId);
  return formatExplicitRow(row);
}

export function listExplicitMemories(
  db,
  { status = "active", category = null, project = null, limit = 100, offset = 0, excludedProjects = [] } = {},
) {
  if (!hasTable(db, "explicit_memories")) return [];
  const safeStatus = status === "forgotten" || status === "all" ? status : "active";
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = [];
  const params = [];

  if (safeStatus !== "all") {
    where.push("status = ?");
    params.push(safeStatus);
  }
  const cleanCategory = normalizeOptionalTag(category);
  if (cleanCategory) {
    where.push("LOWER(category) = LOWER(?)");
    params.push(cleanCategory);
  }
  const projectSql = buildProjectFilterSql("project", project);
  if (projectSql) {
    where.push(projectSql.clause);
    params.push(...projectSql.params);
  }

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const baseSql = `SELECT ${EXPLICIT_COLS} FROM explicit_memories ${clause}
     ORDER BY updated_at_ms DESC, created_at_ms DESC, id DESC`;
  return runFilteredOrLimitedQuery(db, baseSql, params, safeLimit, isExcluded, safeOffset).map(formatExplicitRow);
}

export function listRecentForgottenMemories(db, { sinceMs = null, limit = 25, excludedProjects = [] } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 25));
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = ["status = 'forgotten'"];
  const params = [];
  if (typeof sinceMs === "number" && Number.isFinite(sinceMs)) {
    where.push("forgotten_at_ms >= ?");
    params.push(sinceMs);
  }
  const baseSql = `SELECT ${EXPLICIT_COLS} FROM explicit_memories
     WHERE ${where.join(" AND ")}
     ORDER BY forgotten_at_ms DESC, id DESC`;
  return runFilteredOrLimitedQuery(db, baseSql, params, safeLimit, isExcluded).map(formatExplicitRow);
}

function matchExplicitRowsByCriteria(
  db,
  {
    status,
    id = null,
    query = null,
    category = null,
    project = null,
    useFtsFallback = false,
    excludedProjects = [],
  },
) {
  const cleanId = normalizeOptionalTag(id);
  const cleanQuery = String(query ?? "").trim();
  const cleanCategory = normalizeOptionalTag(category);
  const cleanProject = normalizeProjectPath(normalizeOptionalTag(project)) || null;
  const projectSql = buildProjectFilterSql("e.project", cleanProject);
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const filterAllowed = (rows) => (isExcluded ? rows.filter((row) => !isExcluded(row.project)) : rows);


  if (!cleanId && !cleanQuery && !cleanCategory && !projectSql) {
    return [];
  }

  const extraWhere = ["e.status = ?"];
  const extraParams = [status];
  if (cleanId) {
    extraWhere.push("e.id = ?");
    extraParams.push(cleanId);
  }
  if (cleanCategory) {
    extraWhere.push("LOWER(e.category) = LOWER(?)");
    extraParams.push(cleanCategory);
  }
  if (projectSql) {
    extraWhere.push(projectSql.clause);
    extraParams.push(...projectSql.params);
  }

  if (!cleanQuery) {
    return filterAllowed(
      db.prepare(
        `SELECT ${EXPLICIT_COLS} FROM explicit_memories e
         WHERE ${extraWhere.join(" AND ")}
         ORDER BY e.updated_at_ms DESC, e.id DESC`,
      ).all(...extraParams),
    );
  }

  const likePattern = `%${escapeSqlLike(cleanQuery.toLowerCase())}%`;
  let matchedRows = filterAllowed(
    db.prepare(
      `SELECT ${EXPLICIT_COLS} FROM explicit_memories e
       WHERE ${extraWhere.join(" AND ")} AND LOWER(e.content) LIKE ? ESCAPE '\\'
       ORDER BY e.updated_at_ms DESC, e.id DESC`,
    ).all(...extraParams, likePattern),
  );

  if (matchedRows.length === 0) {
    if (useFtsFallback) {
      const ftsExpr = buildSafeFtsQuery(cleanQuery, { mode: "and" }) || buildSafeFtsQuery(cleanQuery, { mode: "or" });
      if (ftsExpr) {
        matchedRows = filterAllowed(
          db.prepare(
            `SELECT e.id, e.content, e.category, e.project, e.source, e.status,
                    e.created_at, e.created_at_ms, e.updated_at, e.updated_at_ms,
                    e.forgotten_at, e.forgotten_at_ms
             FROM explicit_memories_fts f
             JOIN explicit_memories e ON e.id = f.memory_id
             WHERE explicit_memories_fts MATCH ? AND ${extraWhere.join(" AND ")}
             ORDER BY bm25(explicit_memories_fts) ASC, e.updated_at_ms DESC`,
          ).all(ftsExpr, ...extraParams),
        );
      }
    } else {
      const terms = extractQueryTerms(cleanQuery);
      if (terms.length > 0) {
        const { clause: litClause, params: litParams } = buildLiteralMatchClause(terms, [
          "e.content",
          "e.category",
          "e.project",
          "e.search_text",
        ]);
        matchedRows = filterAllowed(
          db.prepare(
            `SELECT ${EXPLICIT_COLS} FROM explicit_memories e
             WHERE ${extraWhere.join(" AND ")} AND ${litClause}
             ORDER BY e.updated_at_ms DESC, e.id DESC`,
          ).all(...extraParams, ...litParams),
        );
      }
    }
  }

  return matchedRows;
}

export function editExplicitMemory(
  db,
  {
    id,
    content = undefined,
    category = undefined,
    project = undefined,
    clearCategory = false,
    clearProject = false,
    expectedUpdatedAt = null,
    now = new Date(),
    excludedProjects = [],
    stripPrivateTags = true,
  } = {},
) {
  const cleanId = normalizeOptionalTag(id);
  if (!cleanId) {
    throw new Error("Explicit memory 'id' is required to edit a memory");
  }
  const hasContent = content !== undefined;
  const hasCategory = Boolean(clearCategory) || category !== undefined;
  const hasProject = Boolean(clearProject) || project !== undefined;
  if (!hasContent && !hasCategory && !hasProject) {
    throw new Error("At least one of 'content', 'category', or 'project' must be provided to edit a memory");
  }
  const shouldStripPrivate = stripPrivateTags !== false;
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const cleanExpected = expectedUpdatedAt !== null && expectedUpdatedAt !== undefined
    ? String(expectedUpdatedAt).trim()
    : "";
  const ts = toIsoAndMs(now instanceof Date ? now.getTime() : now);

  let updatedRow = null;
  runImmediateTx(db, () => {
    const existing = db.prepare(`SELECT ${EXPLICIT_COLS} FROM explicit_memories WHERE id = ?`).get(cleanId);
    if (!existing || (isExcluded && isExcluded(existing.project))) {
      throw new Error(`Explicit memory not found: ${cleanId}`);
    }
    if (existing.status !== "active") {
      throw new Error(
        `Cannot edit forgotten explicit memory '${cleanId}'. Restore it first before editing.`,
      );
    }
    if (cleanExpected && existing.updated_at !== cleanExpected) {
      throw new Error(
        `Conflict editing explicit memory '${cleanId}': expected updated_at '${cleanExpected}', but current updated_at is '${existing.updated_at}'`,
      );
    }

    const nextContent = hasContent
      ? stripSystemWrappers(String(content ?? ""), {
          source: existing.source || "explicit",
          role: "explicit",
          stripPrivateTags: shouldStripPrivate,
        }).trim()
      : existing.content;
    if (hasContent && (content === null || !nextContent)) {
      throw new Error("Explicit memory content must be a non-empty string");
    }
    const rawCategory =
      shouldStripPrivate && category !== null && category !== undefined ? stripPrivateTagBlocks(category) : category;
    const rawProject =
      shouldStripPrivate && project !== null && project !== undefined ? stripPrivateTagBlocks(project) : project;
    const nextCategory = hasCategory
      ? (clearCategory || category === null ? null : normalizeOptionalTag(rawCategory))
      : (existing.category || null);
    const nextProject = hasProject
      ? (clearProject || project === null ? null : (normalizeProjectPath(normalizeOptionalTag(rawProject)) || null))
      : (existing.project || null);
    if (isExcluded && nextProject && isExcluded(nextProject)) {
      throw new Error("Cannot assign explicit memory to an excluded project");
    }
    const searchText = segmentForFts([nextContent, nextCategory, nextProject].filter(Boolean).join(" "));

    db.prepare(
      `UPDATE explicit_memories
       SET content = ?, search_text = ?, category = ?, project = ?, updated_at = ?, updated_at_ms = ?
       WHERE id = ?`,
    ).run(nextContent, searchText, nextCategory, nextProject, ts.iso, ts.ms, cleanId);

    db.prepare("DELETE FROM explicit_memories_fts WHERE memory_id = ?").run(cleanId);
    db.prepare(
      `INSERT INTO explicit_memories_fts (memory_id, category, project, content, search_text)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(cleanId, nextCategory || "", nextProject || "", nextContent, searchText);

    updatedRow = db.prepare(`SELECT ${EXPLICIT_COLS} FROM explicit_memories WHERE id = ?`).get(cleanId);
  });

  return formatExplicitRow(updatedRow);
}

export function forgetExplicitMemory(
  db,
  { id = null, query = null, category = null, project = null, dryRun = false, now = new Date(), excludedProjects = [] } = {},
) {
  const cleanId = normalizeOptionalTag(id);
  const cleanQuery = String(query ?? "").trim();
  const cleanCategory = normalizeOptionalTag(category);
  const cleanProject = normalizeOptionalTag(project);
  if (!cleanId && !cleanQuery && !cleanCategory && !cleanProject) {
    throw new Error("At least one of 'id', 'query', 'category', or 'project' is required to forget a memory");
  }

  if (dryRun) {
    const matchedRows = matchExplicitRowsByCriteria(db, {
      status: "active",
      id: cleanId,
      query: cleanQuery,
      category,
      project,
      useFtsFallback: true,
      excludedProjects,
    });
    const memories = matchedRows.map(formatExplicitRow);
    return {
      dryRun: true,
      forgotten: false,
      count: memories.length,
      ids: memories.map((m) => m.id),
      memories,
    };
  }

  const ts = toIsoAndMs(now instanceof Date ? now.getTime() : now);

  let matchedRows = [];
  runImmediateTx(db, () => {
    matchedRows = matchExplicitRowsByCriteria(db, {
      status: "active",
      id: cleanId,
      query: cleanQuery,
      category,
      project,
      useFtsFallback: true,
      excludedProjects,
    });

    if (matchedRows.length > 0) {
      const markStmt = db.prepare(
        `UPDATE explicit_memories
         SET status = 'forgotten', updated_at = ?, updated_at_ms = ?, forgotten_at = ?, forgotten_at_ms = ?
         WHERE id = ?`,
      );
      const delFtsStmt = db.prepare("DELETE FROM explicit_memories_fts WHERE memory_id = ?");
      for (const r of matchedRows) {
        markStmt.run(ts.iso, ts.ms, ts.iso, ts.ms, r.id);
        delFtsStmt.run(r.id);
      }
    }
  });

  const updated = matchedRows.map((r) =>
    formatExplicitRow({
      ...r,
      status: "forgotten",
      updated_at: ts.iso,
      updated_at_ms: ts.ms,
      forgotten_at: ts.iso,
      forgotten_at_ms: ts.ms,
    }),
  );

  return {
    forgotten: updated.length > 0,
    count: updated.length,
    ids: updated.map((m) => m.id),
    memories: updated,
  };
}

export function restoreExplicitMemory(
  db,
  { id = null, query = null, category = null, project = null, now = new Date(), excludedProjects = [] } = {},
) {
  const cleanId = normalizeOptionalTag(id);
  const cleanQuery = String(query ?? "").trim();
  const cleanCategory = normalizeOptionalTag(category);
  const cleanProject = normalizeOptionalTag(project);
  if (!cleanId && !cleanQuery && !cleanCategory && !cleanProject) {
    throw new Error("At least one of 'id', 'query', 'category', or 'project' is required to restore a memory");
  }
  const ts = toIsoAndMs(now instanceof Date ? now.getTime() : now);

  let matchedRows = [];
  runImmediateTx(db, () => {
    matchedRows = matchExplicitRowsByCriteria(db, {
      status: "forgotten",
      id: cleanId,
      query: cleanQuery,
      category,
      project,
      useFtsFallback: false,
      excludedProjects,
    });

    if (matchedRows.length > 0) {
      const restoreStmt = db.prepare(
        `UPDATE explicit_memories
         SET status = 'active', search_text = ?, updated_at = ?, updated_at_ms = ?, forgotten_at = NULL, forgotten_at_ms = NULL
         WHERE id = ?`,
      );
      const delFtsStmt = db.prepare("DELETE FROM explicit_memories_fts WHERE memory_id = ?");
      const insFtsStmt = db.prepare(
        `INSERT INTO explicit_memories_fts (memory_id, category, project, content, search_text)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const r of matchedRows) {
        const searchText = segmentForFts([r.content, r.category, r.project].filter(Boolean).join(" "));
        restoreStmt.run(searchText, ts.iso, ts.ms, r.id);
        delFtsStmt.run(r.id);
        insFtsStmt.run(r.id, r.category || "", r.project || "", r.content, searchText);
      }
    }
  });

  const updated = matchedRows.map((r) =>
    formatExplicitRow({
      ...r,
      status: "active",
      updated_at: ts.iso,
      updated_at_ms: ts.ms,
      forgotten_at: null,
      forgotten_at_ms: null,
    }),
  );

  return {
    restored: updated.length > 0,
    count: updated.length,
    ids: updated.map((m) => m.id),
    memories: updated,
  };
}

export function searchExplicitMemoriesDb(
  db,
  {
    query = "",
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
    includeGlobalExplicit = false,
    limit = 15,
    rawFts = false,
    excludedProjects = [],
  } = {},
) {
  if (source && source !== "explicit") return [];
  if (!hasTable(db, "explicit_memories") || !hasTable(db, "explicit_memories_fts")) return [];

  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = ["e.status = 'active'"];
  const params = [];
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (sinceMs !== null) { where.push("e.updated_at_ms >= ?"); params.push(sinceMs); }
  if (untilMs !== null) { where.push("e.updated_at_ms <= ?"); params.push(untilMs); }
  const projectSql = buildProjectFilterSql("e.project", project, { allowAncestor });
  if (projectSql) {
    where.push(
      includeGlobalExplicit
        ? `(e.project IS NULL OR TRIM(e.project) = '' OR ${projectSql.clause})`
        : projectSql.clause,
    );
    params.push(...projectSql.params);
  }

  const runRecent = () =>
    runFilteredOrLimitedQuery(
      db,
      `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
              e.updated_at, e.updated_at_ms, 0 AS rank
       FROM explicit_memories e
       WHERE ${where.join(" AND ")}
       ORDER BY e.updated_at_ms DESC, e.id DESC`,
      params,
      safeLimit,
      isExcluded,
    );

  const runFts = (ftsExpr) =>
    runFilteredOrLimitedQuery(
      db,
      `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
              e.updated_at, e.updated_at_ms, bm25(explicit_memories_fts) AS rank
       FROM explicit_memories_fts
       JOIN explicit_memories e ON e.id = explicit_memories_fts.memory_id
       WHERE explicit_memories_fts MATCH ? AND ${where.join(" AND ")}
       ORDER BY rank ASC, e.updated_at_ms DESC`,
      [ftsExpr, ...params],
      safeLimit,
      isExcluded,
    );

  const runLiteralPhase = (literalTerms) => {
    const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, [
      "content",
      "category",
      "project",
    ]);
    return runFilteredOrLimitedQuery(
      db,
      `WITH recent_window AS (
         SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
                e.updated_at, e.updated_at_ms
         FROM explicit_memories e
         WHERE ${where.join(" AND ")}
         ORDER BY e.updated_at_ms DESC, e.id DESC LIMIT ?
       )
       SELECT *, 0 AS rank FROM recent_window
       WHERE ${litClause}
       ORDER BY updated_at_ms DESC, id DESC`,
      [...params, LITERAL_FALLBACK_SCAN_LIMIT, ...litParams],
      safeLimit,
      isExcluded,
    );
  };

  let rows;
  if (rawFts) {
    const ftsExpr = String(query || "").trim();
    rows = ftsExpr ? runFts(ftsExpr) : runRecent();
  } else {
    const cleanQuery = sanitizeSingleLine(query);
    if (!cleanQuery) {
      rows = runRecent();
    } else if (isStopwordOnlyQuery(cleanQuery)) {
      rows = [];
    } else {
      const literalTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
      const terms = extractQueryTerms(cleanQuery);
      if (terms.length === 0 || hasSymbolBearingTerms(terms)) {
        rows = runLiteralFallbackWithSymbols(cleanQuery, literalTerms, safeLimit, runLiteralPhase);
      } else if (terms.length === 1) {
        rows = runFts(formatFtsTerms(terms, "or"));
      } else {
        const andRows = runFts(formatFtsTerms(terms, "and"));
        if (andRows.length >= safeLimit) {
          rows = andRows;
        } else {
          const orRows = runFts(formatFtsTerms(terms, "or")).map((row) => ({
            ...row,
            _orFallback: true,
          }));
          rows = mergeFtsPhaseRows(andRows, orRows, safeLimit);
        }
      }
    }
  }

  return rows.map((r) => ({
    id: r.id,
    session_id: `explicit:${r.id}`,
    session_title: r.category ? `Pinned Memory (${r.category})` : "Pinned Memory",
    project: r.project || null,
    category: r.category || null,
    turn_index: 0,
    source: "explicit",
    role: "explicit",
    content: r.content,
    created_at: r.created_at,
    created_at_ms: Number(r.created_at_ms),
    updated_at: r.updated_at,
    updated_at_ms: Number(r.updated_at_ms),
    rank: Number(r.rank ?? 0),
    explicit: true,
    ...(r._orFallback ? { _ftsFallback: true } : {}),
  }));
}

/**
 * Batch-fetch ±radius adjacent conversation turns for matched local archive hits
 * using a single open DB connection and the `(session_id, turn_index)` index.
 * Respects `excludedProjects`; callers apply privacy redaction and budgets.
 */
export function queryLocalNeighborsDb(
  db,
  hits = [],
  { radius = 1, excludedProjects = [] } = {},
) {
  const safeRadius = clampNonNegativeInt(radius);
  const candidatesByHitId = new Map();
  if (safeRadius === 0 || !Array.isArray(hits) || hits.length === 0) {
    return candidatesByHitId;
  }
  if (!hasTable(db, "sessions") || !hasTable(db, "messages")) {
    return candidatesByHitId;
  }

  const sessionIds = [...new Set(hits.map((h) => h?.session_id).filter(Boolean))];
  if (sessionIds.length === 0) return candidatesByHitId;

  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const sessSql = buildSessionIdFilterSql("id", sessionIds);
  const sessionRows = db.prepare(`SELECT id, project FROM sessions WHERE ${sessSql.clause}`).all(...sessSql.params);
  const allowedSessions = new Set();
  for (const row of sessionRows) {
    if (isExcluded && isExcluded(row.project)) continue;
    allowedSessions.add(row.id);
  }
  if (allowedSessions.size === 0) return candidatesByHitId;

  const cols = "id, turn_index, source, role, content, created_at";
  const beforeStmt = db.prepare(
    `SELECT ${cols} FROM messages
     WHERE session_id = ? AND turn_index < ?
     ORDER BY turn_index DESC, id DESC
     LIMIT ?`,
  );
  const afterStmt = db.prepare(
    `SELECT ${cols} FROM messages
     WHERE session_id = ? AND turn_index > ?
     ORDER BY turn_index ASC, id ASC
     LIMIT ?`,
  );
  const anchorStmt = db.prepare(
    "SELECT turn_index FROM messages WHERE session_id = ? AND id = ? LIMIT 1",
  );

  for (const hit of hits) {
    if (!hit || !hit.id || !hit.session_id || !allowedSessions.has(hit.session_id)) continue;
    let turnIndex = Number(hit.turn_index);
    if (!Number.isFinite(turnIndex)) {
      const anchor = anchorStmt.get(hit.session_id, hit.id);
      if (!anchor) continue;
      turnIndex = Number(anchor.turn_index);
    }

    const beforeRows = beforeStmt.all(hit.session_id, turnIndex, safeRadius).reverse();
    const afterRows = afterStmt.all(hit.session_id, turnIndex, safeRadius);
    const candidates = [];
    for (let i = 0; i < beforeRows.length; i += 1) {
      candidates.push({
        row: beforeRows[i],
        relation: "before",
        distance: beforeRows.length - i,
        order: i,
      });
    }
    for (let i = 0; i < afterRows.length; i += 1) {
      candidates.push({
        row: afterRows[i],
        relation: "after",
        distance: i + 1,
        order: i,
      });
    }
    candidatesByHitId.set(hit.id, candidates);
  }

  return candidatesByHitId;
}
