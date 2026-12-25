/**
 * Local SQLite archive lifecycle, transactional ingestion, and read-only queries.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { buildProjectFilterSql, compileProjectMatcher } from "../config.mjs";
import {
  buildSafeFtsQuery, escapeSqlLike, extractQueryTerms, formatFtsTerms, hasSymbolBearingTerms,
  hasSymbolToken, isStopwordOnlyQuery, makeTempDir, parseTimeBoundMs, safeChmodSync,
  sanitizeSingleLine, segmentForFts, stripSystemWrappers, toIsoAndMs,
} from "../utils.mjs";
import { cosineSimilarity, decodeVectorBlob, encodeVectorBlob } from "../vector.mjs";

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
);
CREATE TABLE IF NOT EXISTS embeddings (
  item_type TEXT NOT NULL,
  item_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (item_type, item_id, model)
);
CREATE INDEX IF NOT EXISTS idx_embeddings_model_type
  ON embeddings(model, item_type, item_id);
CREATE TRIGGER IF NOT EXISTS messages_embeddings_ad AFTER DELETE ON messages BEGIN
  DELETE FROM embeddings WHERE item_type = 'message' AND item_id = old.id;
END;`;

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

const LOCAL_SEARCH_COLS =
  "m.id, m.session_id, m.turn_index, m.source, m.role, m.content, m.created_at, m.created_at_ms, s.title AS session_title, s.project";

export function buildLocalFtsSearchSql(whereClauses = []) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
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

function buildLocalSearchWhere({ since, until, source, project = null, allowAncestor = false }) {
  const where = [];
  const params = [];
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (sinceMs !== null) { where.push("m.created_at_ms >= ?"); params.push(sinceMs); }
  if (untilMs !== null) { where.push("m.created_at_ms <= ?"); params.push(untilMs); }
  if (source) { where.push("m.source = ?"); params.push(source); }
  const projectSql = buildProjectFilterSql("s.project", project, { allowAncestor });
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  return { where, params };
}

export function mergeFtsPhaseRows(primaryRows, fallbackRows, safeLimit) {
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

function collectFiltered(stmt, params, limit, isExcluded) {
  const out = [];
  for (const row of stmt.iterate(...params)) {
    if (isExcluded(row.project)) continue;
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

function runLocalFtsPhase(db, ftsExpr, { where, params, safeLimit, isExcluded = null }) {
  const hasFilters = where.length > 0 || Boolean(isExcluded);
  const candidateLimit = hasFilters ? Math.min(safeLimit * 10, 1000) : safeLimit;
  const fetchLimit = isExcluded ? candidateLimit : safeLimit;
  let rows = db.prepare(buildLocalFtsSearchSql(where)).all(ftsExpr, candidateLimit, ...params, fetchLimit);
  if (isExcluded) {
    rows = rows.filter((r) => !isExcluded(r.project)).slice(0, safeLimit);
  }
  if (hasFilters && rows.length < safeLimit && ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
    const fallbackWhere = where.length > 0 ? ` AND ${where.join(" AND ")}` : "";
    if (isExcluded) {
      const stmt = db.prepare(
        `SELECT ${LOCAL_SEARCH_COLS}, bm25(messages_fts) AS rank
         FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
         WHERE messages_fts MATCH ?${fallbackWhere} ORDER BY rank ASC, m.created_at_ms DESC`,
      );
      rows = collectFiltered(stmt, [ftsExpr, ...params], safeLimit, isExcluded);
    } else {
      rows = db.prepare(
        `SELECT ${LOCAL_SEARCH_COLS}, bm25(messages_fts) AS rank
         FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
         WHERE messages_fts MATCH ?${fallbackWhere} ORDER BY rank ASC, m.created_at_ms DESC LIMIT ?`,
      ).all(ftsExpr, ...params, safeLimit);
    }
  }
  return rows;
}

export const LITERAL_FALLBACK_SCAN_LIMIT = 5000;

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

function runLocalLiteralPhase(
  db,
  literalTerms,
  { where, params, safeLimit, scanLimit = LITERAL_FALLBACK_SCAN_LIMIT, isExcluded = null },
) {
  const filterWhereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, ["content", "session_title"]);
  if (isExcluded) {
    const stmt = db.prepare(
      `WITH recent_window AS (
         SELECT ${LOCAL_SEARCH_COLS}
         FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
         ${filterWhereSql}
         ORDER BY m.created_at_ms DESC LIMIT ?
       )
       SELECT *, 0 AS rank FROM recent_window
       WHERE ${litClause}
       ORDER BY created_at_ms DESC`,
    );
    return collectFiltered(stmt, [...params, scanLimit, ...litParams], safeLimit, isExcluded);
  }
  return db.prepare(
    `WITH recent_window AS (
       SELECT ${LOCAL_SEARCH_COLS}
       FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
       ${filterWhereSql}
       ORDER BY m.created_at_ms DESC LIMIT ?
     )
     SELECT *, 0 AS rank FROM recent_window
     WHERE ${litClause}
     ORDER BY created_at_ms DESC LIMIT ?`,
  ).all(...params, scanLimit, ...litParams, safeLimit);
}

function runLocalLiteralFallback(db, cleanQuery, literalTerms, opts) {
  const effectiveTerms = literalTerms.length > 0 ? literalTerms : [cleanQuery.toLowerCase()];
  const primaryRows = runLocalLiteralPhase(db, effectiveTerms, opts);
  if (primaryRows.length >= opts.safeLimit || effectiveTerms.length <= 1) {
    return primaryRows;
  }
  const symbolTerms = effectiveTerms.filter((t) => hasSymbolToken(t));
  if (symbolTerms.length > 0 && symbolTerms.length < effectiveTerms.length) {
    const fallbackRows = runLocalLiteralPhase(db, symbolTerms, opts);
    return mergeFtsPhaseRows(primaryRows, fallbackRows, opts.safeLimit);
  }
  return primaryRows;
}

function runLocalRecentFallback(db, { where, params, safeLimit, isExcluded = null }) {
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  if (isExcluded) {
    const stmt = db.prepare(
      `SELECT ${LOCAL_SEARCH_COLS}, 0 AS rank FROM messages m LEFT JOIN sessions s ON s.id = m.session_id ${clause}
       ORDER BY m.created_at_ms DESC`,
    );
    return collectFiltered(stmt, params, safeLimit, isExcluded);
  }
  return db.prepare(
    `SELECT ${LOCAL_SEARCH_COLS}, 0 AS rank FROM messages m LEFT JOIN sessions s ON s.id = m.session_id ${clause}
     ORDER BY m.created_at_ms DESC LIMIT ?`,
  ).all(...params, safeLimit);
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
    rawFts = false,
    excludedProjects = [],
  } = {},
) {
  if (!hasTable(db, "messages") || !hasTable(db, "sessions") || !hasTable(db, "messages_fts")) {
    return [];
  }
  const { where, params } = buildLocalSearchWhere({ since, until, source, project, allowAncestor });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  let rows;
  if (rawFts) {
    const ftsExpr = String(query || "").trim();
    rows = ftsExpr
      ? runLocalFtsPhase(db, ftsExpr, { where, params, safeLimit, isExcluded })
      : runLocalRecentFallback(db, { where, params, safeLimit, isExcluded });
  } else {
    const cleanQuery = sanitizeSingleLine(query);
    if (!cleanQuery) {
      rows = runLocalRecentFallback(db, { where, params, safeLimit, isExcluded });
    } else if (isStopwordOnlyQuery(cleanQuery)) {
      rows = [];
    } else {
      const literalTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
      const terms = extractQueryTerms(cleanQuery);
      if (terms.length === 0 || hasSymbolBearingTerms(terms)) {
        rows = runLocalLiteralFallback(db, cleanQuery, literalTerms, { where, params, safeLimit, isExcluded });
      } else if (terms.length === 1) {
        rows = runLocalFtsPhase(db, formatFtsTerms(terms, "or"), { where, params, safeLimit, isExcluded });
      } else {
        const andRows = runLocalFtsPhase(db, formatFtsTerms(terms, "and"), { where, params, safeLimit, isExcluded });
        if (andRows.length >= safeLimit) {
          rows = andRows;
        } else {
          const orRows = runLocalFtsPhase(db, formatFtsTerms(terms, "or"), { where, params, safeLimit, isExcluded });
          rows = mergeFtsPhaseRows(andRows, orRows, safeLimit);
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
  { source = null, since = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  if ((source && source.startsWith("obelisk")) || !hasTable(db, "sessions")) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = [];
  const params = [];
  if (source) { where.push("source = ?"); params.push(source); }
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  if (sinceMs !== null) { where.push("updated_at_ms >= ?"); params.push(sinceMs); }
  const projectSql = buildProjectFilterSql("project", project);
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  if (isExcluded) {
    const stmt = db.prepare(
      `SELECT id, source, title, project, created_at, updated_at, updated_at_ms, message_count FROM sessions ${clause} ORDER BY updated_at_ms DESC`,
    );
    return collectFiltered(stmt, params, limit, isExcluded);
  }
  return db.prepare(
    `SELECT id, source, title, project, created_at, updated_at, updated_at_ms, message_count FROM sessions ${clause} ORDER BY updated_at_ms DESC LIMIT ?`,
  ).all(...params, limit);
}

export function queryLocalSessions(
  archiveDbPath,
  { source = null, since = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  if (!fs.existsSync(archiveDbPath) || (source && source.startsWith("obelisk"))) return [];
  return withArchiveDb(archiveDbPath, (db) =>
    queryLocalSessionsDb(db, { source, since, project, limit, excludedProjects }),
  );
}

export function queryLocalRecentMessages(archiveDbPath, { sinceMs, limit, excludedProjects = [] }) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  if (isExcluded) {
    const sql = `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                        s.title AS session_title, s.project
                 FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
                 WHERE m.created_at_ms >= ? ORDER BY m.created_at_ms DESC`;
    return withArchiveDb(archiveDbPath, (db) => collectFiltered(db.prepare(sql), [sinceMs], limit, isExcluded).reverse());
  }
  const sql = `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                      s.title AS session_title, s.project
               FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
               WHERE m.created_at_ms >= ? ORDER BY m.created_at_ms DESC LIMIT ?`;
  return withArchiveDb(archiveDbPath, (db) => db.prepare(sql).all(sinceMs, limit).reverse());
}

export function queryLocalUserSessionMetadata(archiveDbPath, fetchLimit, { excludedProjects = [] } = {}) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  return withArchiveDb(archiveDbPath, (db) => {
    if (isExcluded) {
      const stmt = db.prepare(
        `SELECT id, source, title, project, last_user_at_ms AS last_user_ms
         FROM sessions WHERE last_user_at_ms IS NOT NULL ORDER BY last_user_at_ms DESC`,
      );
      return collectFiltered(stmt, [], fetchLimit, isExcluded);
    }
    return db.prepare(
      `SELECT id, source, title, project, last_user_at_ms AS last_user_ms
       FROM sessions WHERE last_user_at_ms IS NOT NULL ORDER BY last_user_at_ms DESC LIMIT ?`,
    ).all(fetchLimit);
  });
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
             session_id,
             content,
             created_at,
             created_at_ms,
             ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index ASC, created_at_ms ASC, id ASC) AS rn_asc,
             ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index DESC, created_at_ms DESC, id DESC) AS rn_desc
           FROM messages
           WHERE role = 'user' AND session_id IN (${placeholders})
         )
         SELECT session_id, content, created_at, created_at_ms, rn_asc, rn_desc
         FROM ranked
         WHERE rn_asc <= ? OR rn_desc <= ?
         ORDER BY session_id, rn_asc ASC`,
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

export function queryLocalUserConversations(archiveDbPath, fetchLimit) {
  const sessRows = queryLocalUserSessionMetadata(archiveDbPath, fetchLimit);
  if (sessRows.length === 0) return { sessions: [], messages: [] };
  const msgRows = queryLocalUserMessagesForSessions(archiveDbPath, sessRows.map((r) => r.id));
  return {
    sessions: sessRows.map((s) => ({ id: s.id, source: s.source, title: s.title, project: s.project, last_user_at: Number(s.last_user_ms) })),
    messages: msgRows,
  };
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

export function queryLocalTurns(
  archiveDbPath,
  sessionId,
  { messageId = null, before = 3, after = 3, limit = 30, offset = 0, excludedProjects = [] } = {},
) {
  if (!fs.existsSync(archiveDbPath)) return null;
  return withArchiveDb(archiveDbPath, (db) =>
    queryLocalTurnsDb(db, sessionId, { messageId, before, after, limit, offset, excludedProjects }),
  );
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
  { content, category = null, project = null, source = "explicit", id = null, now = new Date() } = {},
) {
  const cleanSource = normalizeOptionalTag(source) || "explicit";
  const cleanContent = stripSystemWrappers(String(content ?? ""), { source: cleanSource, role: "explicit" }).trim();
  if (!cleanContent) {
    throw new Error("Explicit memory content must be a non-empty string");
  }
  const cleanCategory = normalizeOptionalTag(category);
  const cleanProject = normalizeOptionalTag(project);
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
  { status = "active", category = null, project = null, limit = 100, offset = 0 } = {},
) {
  const safeStatus = status === "forgotten" || status === "all" ? status : "active";
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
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
  const cleanProject = normalizeOptionalTag(project);
  if (cleanProject) {
    where.push("LOWER(project) = LOWER(?)");
    params.push(cleanProject);
  }

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db.prepare(
    `SELECT ${EXPLICIT_COLS} FROM explicit_memories ${clause}
     ORDER BY updated_at_ms DESC, created_at_ms DESC, id DESC LIMIT ? OFFSET ?`,
  ).all(...params, safeLimit, safeOffset);

  return rows.map(formatExplicitRow);
}

export function listRecentForgottenMemories(db, { sinceMs = null, limit = 25 } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 25));
  const where = ["status = 'forgotten'"];
  const params = [];
  if (typeof sinceMs === "number" && Number.isFinite(sinceMs)) {
    where.push("forgotten_at_ms >= ?");
    params.push(sinceMs);
  }
  const rows = db.prepare(
    `SELECT ${EXPLICIT_COLS} FROM explicit_memories
     WHERE ${where.join(" AND ")}
     ORDER BY forgotten_at_ms DESC, id DESC LIMIT ?`,
  ).all(...params, safeLimit);
  return rows.map(formatExplicitRow);
}

export function forgetExplicitMemory(
  db,
  { id = null, query = null, category = null, project = null, now = new Date() } = {},
) {
  const cleanId = normalizeOptionalTag(id);
  const cleanQuery = String(query ?? "").trim();
  if (!cleanId && !cleanQuery) {
    throw new Error("Either 'id' or 'query' is required to forget a memory");
  }
  const cleanCategory = normalizeOptionalTag(category);
  const cleanProject = normalizeOptionalTag(project);
  const ts = toIsoAndMs(now instanceof Date ? now.getTime() : now);

  let matchedRows = [];
  runImmediateTx(db, () => {
    if (cleanId) {
      const row = db.prepare(
        `SELECT ${EXPLICIT_COLS} FROM explicit_memories WHERE id = ? AND status = 'active'`,
      ).get(cleanId);
      if (row) matchedRows = [row];
    } else {
      const extraWhere = ["e.status = 'active'"];
      const extraParams = [];
      if (cleanCategory) {
        extraWhere.push("LOWER(e.category) = LOWER(?)");
        extraParams.push(cleanCategory);
      }
      if (cleanProject) {
        extraWhere.push("LOWER(e.project) = LOWER(?)");
        extraParams.push(cleanProject);
      }

      const likePattern = `%${escapeSqlLike(cleanQuery.toLowerCase())}%`;
      matchedRows = db.prepare(
        `SELECT ${EXPLICIT_COLS} FROM explicit_memories e
         WHERE ${extraWhere.join(" AND ")} AND LOWER(e.content) LIKE ? ESCAPE '\\'
         ORDER BY e.updated_at_ms DESC, e.id DESC`,
      ).all(...extraParams, likePattern);

      if (matchedRows.length === 0) {
        const ftsExpr = buildSafeFtsQuery(cleanQuery, { mode: "and" }) || buildSafeFtsQuery(cleanQuery, { mode: "or" });
        if (ftsExpr) {
          matchedRows = db.prepare(
            `SELECT e.id, e.content, e.category, e.project, e.source, e.status,
                    e.created_at, e.created_at_ms, e.updated_at, e.updated_at_ms,
                    e.forgotten_at, e.forgotten_at_ms
             FROM explicit_memories_fts f
             JOIN explicit_memories e ON e.id = f.memory_id
             WHERE explicit_memories_fts MATCH ? AND ${extraWhere.join(" AND ")}
             ORDER BY bm25(explicit_memories_fts) ASC, e.updated_at_ms DESC`,
          ).all(ftsExpr, ...extraParams);
        }
      }
    }

    if (matchedRows.length > 0) {
      const markStmt = db.prepare(
        `UPDATE explicit_memories
         SET status = 'forgotten', updated_at = ?, updated_at_ms = ?, forgotten_at = ?, forgotten_at_ms = ?
         WHERE id = ?`,
      );
      const delFtsStmt = db.prepare("DELETE FROM explicit_memories_fts WHERE memory_id = ?");
      const delEmbStmt = hasTable(db, "embeddings")
        ? db.prepare("DELETE FROM embeddings WHERE item_type = 'explicit' AND item_id = ?")
        : null;
      for (const r of matchedRows) {
        markStmt.run(ts.iso, ts.ms, ts.iso, ts.ms, r.id);
        delFtsStmt.run(r.id);
        if (delEmbStmt) delEmbStmt.run(r.id);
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

export function searchExplicitMemoriesDb(
  db,
  {
    query = "",
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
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
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }

  const runRecent = () => {
    if (isExcluded) {
      const stmt = db.prepare(
        `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
                e.updated_at, e.updated_at_ms, 0 AS rank
         FROM explicit_memories e
         WHERE ${where.join(" AND ")}
         ORDER BY e.updated_at_ms DESC, e.id DESC`,
      );
      return collectFiltered(stmt, params, safeLimit, isExcluded);
    }
    return db.prepare(
      `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
              e.updated_at, e.updated_at_ms, 0 AS rank
       FROM explicit_memories e
       WHERE ${where.join(" AND ")}
       ORDER BY e.updated_at_ms DESC, e.id DESC LIMIT ?`,
    ).all(...params, safeLimit);
  };

  const runFts = (ftsExpr) => {
    if (isExcluded) {
      const stmt = db.prepare(
        `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
                e.updated_at, e.updated_at_ms, bm25(explicit_memories_fts) AS rank
         FROM explicit_memories_fts
         JOIN explicit_memories e ON e.id = explicit_memories_fts.memory_id
         WHERE explicit_memories_fts MATCH ? AND ${where.join(" AND ")}
         ORDER BY rank ASC, e.updated_at_ms DESC`,
      );
      return collectFiltered(stmt, [ftsExpr, ...params], safeLimit, isExcluded);
    }
    return db.prepare(
      `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
              e.updated_at, e.updated_at_ms, bm25(explicit_memories_fts) AS rank
       FROM explicit_memories_fts
       JOIN explicit_memories e ON e.id = explicit_memories_fts.memory_id
       WHERE explicit_memories_fts MATCH ? AND ${where.join(" AND ")}
       ORDER BY rank ASC, e.updated_at_ms DESC LIMIT ?`,
    ).all(ftsExpr, ...params, safeLimit);
  };

  const runLiteralPhase = (literalTerms) => {
    const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, [
      "content",
      "category",
      "project",
    ]);
    if (isExcluded) {
      const stmt = db.prepare(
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
      );
      return collectFiltered(stmt, [...params, LITERAL_FALLBACK_SCAN_LIMIT, ...litParams], safeLimit, isExcluded);
    }
    return db.prepare(
      `WITH recent_window AS (
         SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
                e.updated_at, e.updated_at_ms
         FROM explicit_memories e
         WHERE ${where.join(" AND ")}
         ORDER BY e.updated_at_ms DESC, e.id DESC LIMIT ?
       )
       SELECT *, 0 AS rank FROM recent_window
       WHERE ${litClause}
       ORDER BY updated_at_ms DESC, id DESC LIMIT ?`,
    ).all(...params, LITERAL_FALLBACK_SCAN_LIMIT, ...litParams, safeLimit);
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
        const effectiveTerms = literalTerms.length > 0 ? literalTerms : [cleanQuery.toLowerCase()];
        const primaryRows = runLiteralPhase(effectiveTerms);
        const symbolTerms = effectiveTerms.filter((t) => hasSymbolToken(t));
        if (primaryRows.length < safeLimit && symbolTerms.length > 0 && symbolTerms.length < effectiveTerms.length) {
          rows = mergeFtsPhaseRows(primaryRows, runLiteralPhase(symbolTerms), safeLimit);
        } else {
          rows = primaryRows;
        }
      } else {
        rows = runFts(formatFtsTerms(terms, "or"));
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
  }));
}

export const DEFAULT_VECTOR_SCAN_LIMIT = 10_000;

export function upsertEmbeddingsBatch(db, items = []) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  let upserted = 0;
  runImmediateTx(db, () => {
    const stmt = db.prepare(
      `INSERT INTO embeddings (item_type, item_id, model, dimensions, content_hash, vector, created_at, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_type, item_id, model) DO UPDATE SET
         dimensions = excluded.dimensions,
         content_hash = excluded.content_hash,
         vector = excluded.vector,
         created_at = excluded.created_at,
         created_at_ms = excluded.created_at_ms`,
    );
    for (const item of items) {
      const blob = item.vector instanceof Float32Array ? encodeVectorBlob(item.vector) : item.vector;
      const dims = item.dimensions ?? (item.vector instanceof Float32Array ? item.vector.length : 0);
      const ts = toIsoAndMs(item.created_at_ms ?? item.created_at ?? Date.now());
      stmt.run(item.item_type, item.item_id, item.model, dims, item.content_hash || "", blob, ts.iso, ts.ms);
      upserted += 1;
    }
  });
  return upserted;
}

export function getEmbeddingStatsDb(db, model = null, expectedDims = null) {
  if (!hasTable(db, "embeddings")) {
    return {
      totalAll: 0,
      totalForModel: 0,
      totalForModelAndDims: 0,
      otherModels: [],
      dimensionsForModel: [],
    };
  }
  const totalAll = Number(db.prepare("SELECT COUNT(*) AS c FROM embeddings").get()?.c ?? 0);
  if (!model) {
    return {
      totalAll,
      totalForModel: 0,
      totalForModelAndDims: 0,
      otherModels: [],
      dimensionsForModel: [],
    };
  }
  const modelRows = db
    .prepare("SELECT model, dimensions, COUNT(*) AS c FROM embeddings GROUP BY model, dimensions")
    .all();
  let totalForModel = 0;
  let totalForModelAndDims = 0;
  const otherModelsSet = new Set();
  const dimsSet = new Set();
  for (const r of modelRows) {
    const c = Number(r.c ?? 0);
    const d = Number(r.dimensions ?? 0);
    if (r.model === model) {
      totalForModel += c;
      dimsSet.add(d);
      if (expectedDims === null || expectedDims === undefined || d === expectedDims) {
        totalForModelAndDims += c;
      }
    } else if (c > 0) {
      otherModelsSet.add(r.model);
    }
  }
  return {
    totalAll,
    totalForModel,
    totalForModelAndDims,
    otherModels: [...otherModelsSet],
    dimensionsForModel: [...dimsSet],
  };
}

export function listPendingEmbeddingItemsDb(
  db,
  { model, force = false, excludedProjects = [], limit = null } = {},
) {
  if (!model || !hasTable(db, "embeddings")) {
    return { explicit: [], messages: [] };
  }
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const maxTotal = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : Infinity;

  const explicit = [];
  if (hasTable(db, "explicit_memories") && explicit.length < maxTotal) {
    const sql = force
      ? `SELECT e.id, e.content, e.category, e.project, e.source, e.updated_at_ms
         FROM explicit_memories e
         WHERE e.status = 'active'
         ORDER BY e.updated_at_ms DESC, e.id DESC`
      : `SELECT e.id, e.content, e.category, e.project, e.source, e.updated_at_ms
         FROM explicit_memories e
         LEFT JOIN embeddings emb
           ON emb.item_type = 'explicit' AND emb.item_id = e.id AND emb.model = ?
         WHERE e.status = 'active' AND emb.item_id IS NULL
         ORDER BY e.updated_at_ms DESC, e.id DESC`;
    const stmt = db.prepare(sql);
    const iter = force ? stmt.iterate() : stmt.iterate(model);
    for (const row of iter) {
      if (isExcluded && isExcluded(row.project)) continue;
      explicit.push(row);
      if (explicit.length >= maxTotal) break;
    }
  }

  const messages = [];
  const remaining = maxTotal === Infinity ? Infinity : Math.max(0, maxTotal - explicit.length);
  if (hasTable(db, "messages") && hasTable(db, "sessions") && remaining > 0) {
    const sql = force
      ? `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at_ms,
                s.title AS session_title, s.project
         FROM messages m
         LEFT JOIN sessions s ON s.id = m.session_id
         ORDER BY m.created_at_ms DESC, m.id DESC`
      : `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at_ms,
                s.title AS session_title, s.project
         FROM messages m
         LEFT JOIN sessions s ON s.id = m.session_id
         LEFT JOIN embeddings emb
           ON emb.item_type = 'message' AND emb.item_id = m.id AND emb.model = ?
         WHERE emb.item_id IS NULL
         ORDER BY m.created_at_ms DESC, m.id DESC`;
    const stmt = db.prepare(sql);
    const iter = force ? stmt.iterate() : stmt.iterate(model);
    for (const row of iter) {
      if (isExcluded && isExcluded(row.project)) continue;
      messages.push(row);
      if (messages.length >= remaining) break;
    }
  }

  return { explicit, messages };
}

export function searchLocalVectorsDb(
  db,
  {
    queryVector,
    model,
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
    limit = 15,
    excludedProjects = [],
    maxScanRows = DEFAULT_VECTOR_SCAN_LIMIT,
    minSimilarity = 0.15,
  } = {},
) {
  if (
    !queryVector ||
    queryVector.length === 0 ||
    !model ||
    !hasTable(db, "embeddings") ||
    !hasTable(db, "messages") ||
    !hasTable(db, "sessions")
  ) {
    return [];
  }
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const safeScanLimit = Math.max(100, Math.min(200_000, Math.trunc(Number(maxScanRows) || DEFAULT_VECTOR_SCAN_LIMIT)));
  const threshold = Number.isFinite(Number(minSimilarity)) ? Number(minSimilarity) : 0.15;
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;

  const { where, params } = buildLocalSearchWhere({ since, until, source, project, allowAncestor });
  where.push("emb.item_type = 'message'");
  where.push("emb.model = ?");
  params.push(model);
  where.push("emb.dimensions = ?");
  params.push(queryVector.length);

  const stmt = db.prepare(
    `SELECT ${LOCAL_SEARCH_COLS}, emb.vector
     FROM embeddings emb
     JOIN messages m ON m.id = emb.item_id
     LEFT JOIN sessions s ON s.id = m.session_id
     WHERE ${where.join(" AND ")}
     ORDER BY m.created_at_ms DESC
     LIMIT ?`,
  );

  const scored = [];
  for (const r of stmt.iterate(...params, safeScanLimit)) {
    if (isExcluded && isExcluded(r.project)) continue;
    const vec = decodeVectorBlob(r.vector, queryVector.length);
    if (!vec) continue;
    const sim = cosineSimilarity(queryVector, vec);
    if (sim === null || sim < threshold) continue;
    scored.push({
      id: r.id,
      session_id: r.session_id,
      session_title: r.session_title || "(untitled)",
      project: r.project || null,
      turn_index: Number(r.turn_index),
      source: r.source,
      role: r.role,
      content: r.content,
      created_at: r.created_at,
      created_at_ms: Number(r.created_at_ms),
      rank: -sim,
      similarity: Math.round(sim * 10_000) / 10_000,
    });
  }

  scored.sort((a, b) => b.similarity - a.similarity || b.created_at_ms - a.created_at_ms);
  return scored.slice(0, safeLimit);
}

export function searchExplicitVectorsDb(
  db,
  {
    queryVector,
    model,
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
    limit = 15,
    excludedProjects = [],
    maxScanRows = DEFAULT_VECTOR_SCAN_LIMIT,
    minSimilarity = 0.15,
  } = {},
) {
  if (source && source !== "explicit") return [];
  if (
    !queryVector ||
    queryVector.length === 0 ||
    !model ||
    !hasTable(db, "embeddings") ||
    !hasTable(db, "explicit_memories")
  ) {
    return [];
  }
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const safeScanLimit = Math.max(100, Math.min(200_000, Math.trunc(Number(maxScanRows) || DEFAULT_VECTOR_SCAN_LIMIT)));
  const threshold = Number.isFinite(Number(minSimilarity)) ? Number(minSimilarity) : 0.15;
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;

  const where = ["e.status = 'active'", "emb.item_type = 'explicit'", "emb.model = ?", "emb.dimensions = ?"];
  const params = [model, queryVector.length];
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (sinceMs !== null) { where.push("e.updated_at_ms >= ?"); params.push(sinceMs); }
  if (untilMs !== null) { where.push("e.updated_at_ms <= ?"); params.push(untilMs); }
  const projectSql = buildProjectFilterSql("e.project", project, { allowAncestor });
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }

  const stmt = db.prepare(
    `SELECT e.id, e.content, e.category, e.project, e.source, e.created_at, e.created_at_ms,
            e.updated_at, e.updated_at_ms, emb.vector
     FROM embeddings emb
     JOIN explicit_memories e ON e.id = emb.item_id
     WHERE ${where.join(" AND ")}
     ORDER BY e.updated_at_ms DESC, e.id DESC
     LIMIT ?`,
  );

  const scored = [];
  for (const r of stmt.iterate(...params, safeScanLimit)) {
    if (isExcluded && isExcluded(r.project)) continue;
    const vec = decodeVectorBlob(r.vector, queryVector.length);
    if (!vec) continue;
    const sim = cosineSimilarity(queryVector, vec);
    if (sim === null || sim < threshold) continue;
    scored.push({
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
      rank: -sim,
      similarity: Math.round(sim * 10_000) / 10_000,
      explicit: true,
    });
  }

  scored.sort((a, b) => b.similarity - a.similarity || b.updated_at_ms - a.updated_at_ms);
  return scored.slice(0, safeLimit);
}
