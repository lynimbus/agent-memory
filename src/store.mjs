/**
 * L2 Lossless Archive Store (SQLite + FTS5 via Node 22+ built-in node:sqlite).
 * Stores raw conversations & tool calls from Alma and Antigravity,
 * and federates read-only queries with Obelisk's SQLite DB (Pi / Claude / Codex).
 */

import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { isEnabled } from "./config.mjs";
import {
  buildSafeFtsQuery,
  canonicalSessionKey,
  makeTempDir,
  parseTimeBoundMs,
  safeChmodSync,
  sanitizeSingleLine,
  segmentForFts,
  stripSystemWrappers,
  toIsoAndMs,
} from "./utils.mjs";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ingest_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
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

CREATE TABLE IF NOT EXISTS messages (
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

CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_messages_created_ms ON messages(created_at_ms, id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_ms ON sessions(updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_last_user_ms ON sessions(last_user_at_ms DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  source UNINDEXED,
  role UNINDEXED,
  title,
  content,
  search_text,
  tokenize = 'unicode61'
);
`;

export const SQL_LIMITS = Object.freeze({
  maxSqlLength: 4096,
  maxParams: 64,
  maxRows: 500,
  maxBytes: 256 * 1024,
  timeoutMs: 2000,
});

function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    // Line comment: -- ... \n
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      out += " ";
      continue;
    }
    // Single-quoted string literal: '...' (with '' escapes)
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    // Double-quoted identifier: "..." (with "" escapes)
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    // Backtick-quoted identifier: `...`
    if (ch === "`") {
      i += 1;
      while (i < n) {
        if (sql[i] === "`" && sql[i + 1] === "`") {
          i += 2;
          continue;
        }
        if (sql[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "``";
      continue;
    }
    // Bracket-quoted identifier: [...]
    if (ch === "[") {
      i += 1;
      while (i < n && sql[i] !== "]") i += 1;
      if (i < n) i += 1;
      out += "[]";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function validateReadonlySql(
  statement,
  params = [],
  { maxSqlLength = SQL_LIMITS.maxSqlLength, maxParams = SQL_LIMITS.maxParams } = {},
) {
  if (typeof statement !== "string") {
    throw new Error("SQL statement must be a string");
  }
  const clean = statement.trim();
  if (!clean) {
    throw new Error("SQL statement must not be empty");
  }
  if (clean.length > maxSqlLength) {
    throw new Error(`SQL statement exceeds maximum length of ${maxSqlLength} characters`);
  }

  const structural = stripSqlCommentsAndLiterals(clean).trim();
  const body = structural.replace(/;\s*$/, "").trim();
  if (body.includes(";")) {
    throw new Error("Multi-statement SQL is not allowed");
  }
  if (!/^(SELECT|WITH|EXPLAIN|PRAGMA\s+table_info)\b/i.test(body)) {
    throw new Error("Only read-only SQL (SELECT / WITH / EXPLAIN / PRAGMA table_info) is allowed");
  }
  if (/\bWITH\s+RECURSIVE\b/i.test(body)) {
    throw new Error("Recursive CTEs (WITH RECURSIVE) are not allowed");
  }
  if (/\b(?:zeroblob|randomblob)\s*\(/i.test(body)) {
    throw new Error("Unbounded blob generators (zeroblob / randomblob) are not allowed");
  }

  if (!Array.isArray(params)) {
    throw new Error("SQL params must be an array");
  }
  if (params.length > maxParams) {
    throw new Error(`SQL params exceed maximum count of ${maxParams}`);
  }
  for (let i = 0; i < params.length; i += 1) {
    const p = params[i];
    if (p === null || typeof p === "boolean") continue;
    if (typeof p === "number") {
      if (!Number.isFinite(p)) {
        throw new Error(`Invalid SQL param at index ${i}: non-finite number`);
      }
      continue;
    }
    if (typeof p === "string") {
      if (p.length > maxSqlLength) {
        throw new Error(`SQL param at index ${i} exceeds maximum length of ${maxSqlLength} characters`);
      }
      continue;
    }
    if (p instanceof Uint8Array) {
      if (p.byteLength > maxSqlLength) {
        throw new Error(`SQL param at index ${i} exceeds maximum size of ${maxSqlLength} bytes`);
      }
      continue;
    }
    throw new Error(`Invalid SQL param at index ${i}: unsupported type ${typeof p}`);
  }

  return clean;
}

export function withReadonlyDb(dbPath, fn, { onTempDir = null } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`);
  }
  const resolved = fs.realpathSync(dbPath);
  let db = null;
  let tmpDir = null;

  // Phase 1: Open and probe database (snapshot fallback only on open/probe failure).
  try {
    db = new DatabaseSync(resolved, { readOnly: true, timeout: 5000 });
    db.exec("PRAGMA query_only = ON;");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch (directErr) {
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }
    // Snapshot fallback when WAL recovery requires write access.
    tmpDir = makeTempDir("agent-memory-ro-");
    if (typeof onTempDir === "function") {
      onTempDir(tmpDir);
    }
    const tmpDb = path.join(tmpDir, path.basename(resolved));
    try {
      fs.copyFileSync(resolved, tmpDb);
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(`${resolved}${suffix}`)) {
          fs.copyFileSync(`${resolved}${suffix}`, `${tmpDb}${suffix}`);
        }
      }
      db = new DatabaseSync(tmpDb, { readOnly: true, timeout: 5000 });
      db.exec("PRAGMA query_only = ON;");
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    } catch {
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
      throw directErr;
    }
  }

  // Phase 2: Execute callback outside the open/probe catch so query errors propagate directly.
  try {
    return fn(db);
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

function tightenSqlitePermissions(archiveDbPath) {
  for (const filePath of [archiveDbPath, `${archiveDbPath}-wal`, `${archiveDbPath}-shm`]) {
    if (fs.existsSync(filePath)) {
      safeChmodSync(filePath, 0o600);
    }
  }
}

const LAST_USER_AT_MS_BACKFILL_KEY = "migration:sessions_last_user_at_ms_v1";

function backfillLastUserAtMs(db) {
  const hasMessagesTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
    .get();
  if (hasMessagesTable) {
    db.exec(`
      UPDATE sessions
      SET last_user_at_ms = (
        SELECT MAX(m.created_at_ms)
        FROM messages m
        WHERE m.session_id = sessions.id AND m.role = 'user'
      );
    `);
  }
  setMeta(db, LAST_USER_AT_MS_BACKFILL_KEY, { completed: true });
}

export function executeReadonlySql(
  dbPath,
  statement,
  params = [],
  {
    maxSqlLength = SQL_LIMITS.maxSqlLength,
    maxParams = SQL_LIMITS.maxParams,
    maxRows = SQL_LIMITS.maxRows,
    maxBytes = SQL_LIMITS.maxBytes,
    onTempDir = null,
  } = {},
) {
  const clean = validateReadonlySql(statement, params, { maxSqlLength, maxParams });
  const rowCap = Math.max(1, Math.floor(Number(maxRows) || SQL_LIMITS.maxRows));
  const byteCap = Math.max(64, Math.floor(Number(maxBytes) || SQL_LIMITS.maxBytes));

  return withReadonlyDb(
    dbPath,
    (db) => {
      const stmt = db.prepare(clean);
      const rows = [];
      let totalBytes = 2; // "[]"
      let truncated = false;
      let truncatedReason = null;

      for (const row of stmt.iterate(...params)) {
        if (rows.length >= rowCap) {
          truncated = true;
          truncatedReason = "row_limit";
          break;
        }
        const plainRow = { ...row };
        const rowBytes = Buffer.byteLength(JSON.stringify(plainRow), "utf8");
        const separatorBytes = rows.length > 0 ? 1 : 0;
        if (totalBytes + separatorBytes + rowBytes > byteCap) {
          if (rows.length === 0) {
            throw new Error(`SQL query result exceeds maximum output size (${byteCap} bytes)`);
          }
          truncated = true;
          truncatedReason = "byte_limit";
          break;
        }
        rows.push(plainRow);
        totalBytes += separatorBytes + rowBytes;
      }

      return { rows, truncated, truncatedReason };
    },
    { onTempDir },
  );
}

const SQL_WORKER_PATH = fileURLToPath(new URL("./sql-worker.mjs", import.meta.url));

function runSqlInWorker({ dbPath, statement, params, maxRows, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let workerTmpDir = null;
    const child = fork(SQL_WORKER_PATH, [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });

    const cleanupTmpDir = () => {
      if (workerTmpDir) {
        try {
          fs.rmSync(workerTmpDir, { recursive: true, force: true });
        } catch {}
        workerTmpDir = null;
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error(`SQL query timed out after ${timeoutMs}ms`));
      try {
        child.kill("SIGKILL");
      } catch {}
      cleanupTmpDir();
    }, timeoutMs);

    child.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "tmpDir") {
        workerTmpDir = msg.path;
        return;
      }
      if (msg.type === "result") {
        finish(resolve, msg.result);
      } else if (msg.type === "error") {
        finish(reject, new Error(msg.message || "SQL query failed"));
      }
    });

    child.on("error", (err) => {
      cleanupTmpDir();
      finish(reject, err);
    });

    child.on("exit", (code, signal) => {
      cleanupTmpDir();
      if (!settled) {
        finish(reject, new Error(`SQL worker exited unexpectedly (code=${code}, signal=${signal})`));
      }
    });

    child.send({ dbPath, statement, params, maxRows, maxBytes });
  });
}

export function openArchiveDb(archiveDbPath) {
  const dir = path.dirname(archiveDbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmodSync(dir, 0o700);
  const db = new DatabaseSync(archiveDbPath, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  const existingSessionCols = db.prepare("PRAGMA table_info(sessions)").all();
  const isFreshDb = existingSessionCols.length === 0;
  const hasLastUserCol = existingSessionCols.some((col) => col.name === "last_user_at_ms");

  if (isFreshDb) {
    db.exec(SCHEMA_SQL);
    setMeta(db, LAST_USER_AT_MS_BACKFILL_KEY, { completed: true });
    tightenSqlitePermissions(archiveDbPath);
    return db;
  }

  if (!hasLastUserCol) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ingest_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      const cols = db.prepare("PRAGMA table_info(sessions)").all();
      if (!cols.some((col) => col.name === "last_user_at_ms")) {
        db.exec("ALTER TABLE sessions ADD COLUMN last_user_at_ms INTEGER;");
      }
      if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) {
        backfillLastUserAtMs(db);
      }
      db.exec("COMMIT;");
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch {}
      throw err;
    }
  }

  db.exec(SCHEMA_SQL);

  if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (!getMeta(db, LAST_USER_AT_MS_BACKFILL_KEY)) {
        backfillLastUserAtMs(db);
      }
      db.exec("COMMIT;");
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch {}
      throw err;
    }
  }

  tightenSqlitePermissions(archiveDbPath);
  return db;
}

export function withArchiveDb(archiveDbPath, fn) {
  const db = openArchiveDb(archiveDbPath);
  try {
    return fn(db);
  } finally {
    db.close();
    tightenSqlitePermissions(archiveDbPath);
  }
}

export function getMeta(db, key) {
  const row = db.prepare("SELECT value FROM ingest_meta WHERE key = ?").get(key);
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

export function setMeta(db, key, value) {
  db.prepare("INSERT OR REPLACE INTO ingest_meta (key, value) VALUES (?, ?)").run(
    key,
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

/**
 * Losslessly ingest sessions and messages into local archive.sqlite.
 * Idempotent on message.id.
 */
export function ingestBatch(db, { sessions = [], messages = [] }) {
  if (sessions.length === 0 && messages.length === 0) {
    return { sessionsUpserted: 0, messagesInserted: 0 };
  }

  const upsertSession = db.prepare(`
    INSERT INTO sessions (id, source, title, project, created_at, created_at_ms, updated_at, updated_at_ms, message_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
      project = COALESCE(excluded.project, sessions.project),
      updated_at = CASE WHEN excluded.updated_at_ms >= sessions.updated_at_ms THEN excluded.updated_at ELSE sessions.updated_at END,
      updated_at_ms = MAX(sessions.updated_at_ms, excluded.updated_at_ms)
  `);
  const msgExists = db.prepare("SELECT 1 FROM messages WHERE id = ?");
  const maxTurn = db.prepare("SELECT COALESCE(MAX(turn_index), -1) AS m FROM messages WHERE session_id = ?");
  const getTitle = db.prepare("SELECT title FROM sessions WHERE id = ?");
  const insertMsg = db.prepare(`
    INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, model, created_at, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO messages_fts (message_id, session_id, source, role, title, content, search_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const refreshCount = db.prepare(`
    UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id) WHERE id = ?
  `);
  const updateLastUserAt = db.prepare(`
    UPDATE sessions
    SET last_user_at_ms = CASE
      WHEN last_user_at_ms IS NULL THEN ?
      ELSE MAX(last_user_at_ms, ?)
    END
    WHERE id = ?
  `);

  let sessionsUpserted = 0;
  let messagesInserted = 0;
  const touched = new Set();
  const lastUserMsBySession = new Map();
  const turnMap = new Map();
  const titleMap = new Map();

  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const s of sessions) {
      const c = toIsoAndMs(s.created_at_ms ?? s.created_at);
      const u = toIsoAndMs(s.updated_at_ms ?? s.updated_at ?? c.ms);
      const title = sanitizeSingleLine(s.title || "");
      upsertSession.run(s.id, s.source, title, s.project ?? null, c.iso, c.ms, u.iso, u.ms);
      titleMap.set(s.id, title);
      sessionsUpserted += 1;
    }

    for (const m of messages) {
      if (msgExists.get(m.id)) continue;
      const cleanContent = stripSystemWrappers(m.content);
      if (!cleanContent) continue;

      if (!titleMap.has(m.session_id)) {
        const row = getTitle.get(m.session_id);
        if (!row) {
          const c = toIsoAndMs(m.created_at_ms ?? m.created_at);
          const title = sanitizeSingleLine(m.session_title || "");
          upsertSession.run(m.session_id, m.source, title, m.project ?? null, c.iso, c.ms, c.iso, c.ms);
          titleMap.set(m.session_id, title);
          sessionsUpserted += 1;
        } else {
          titleMap.set(m.session_id, sanitizeSingleLine(row.title || ""));
        }
      }

      let turn = turnMap.get(m.session_id);
      if (turn === undefined) {
        turn = Number(maxTurn.get(m.session_id)?.m ?? -1) + 1;
      }
      turnMap.set(m.session_id, turn + 1);

      const c = toIsoAndMs(m.created_at_ms ?? m.created_at);
      const searchText = segmentForFts(cleanContent);
      const titleSeg = segmentForFts(titleMap.get(m.session_id) || "");

      insertMsg.run(m.id, m.session_id, turn, m.source, m.role, cleanContent, searchText, m.model ?? null, c.iso, c.ms);
      insertFts.run(m.id, m.session_id, m.source, m.role, titleSeg, cleanContent, searchText);
      if (m.role === "user") {
        const prev = lastUserMsBySession.get(m.session_id);
        if (prev === undefined || c.ms > prev) {
          lastUserMsBySession.set(m.session_id, c.ms);
        }
      }
      touched.add(m.session_id);
      messagesInserted += 1;
    }

    for (const sid of touched) {
      refreshCount.run(sid);
    }
    for (const [sid, ms] of lastUserMsBySession) {
      updateLastUserAt.run(ms, ms, sid);
    }
    db.exec("COMMIT;");
  } catch (err) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw err;
  }

  return { sessionsUpserted, messagesInserted };
}

export function buildLocalFtsSearchSql(whereClauses = []) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  return `WITH hits AS (
           SELECT message_id, bm25(messages_fts) AS rank
           FROM messages_fts
           WHERE messages_fts MATCH ?
           ORDER BY rank
           LIMIT ?
         )
         SELECT m.id, m.session_id, m.turn_index, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                s.title AS session_title, s.project, hits.rank
         FROM hits
         JOIN messages m ON m.id = hits.message_id
         LEFT JOIN sessions s ON s.id = m.session_id
         ${whereSql}
         ORDER BY hits.rank ASC, m.created_at_ms DESC
         LIMIT ?`;
}

export function buildObeliskFtsSearchSql(whereClauses = []) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  return `WITH hits AS (
           SELECT rowid, bm25(messages_fts) AS rank
           FROM messages_fts
           WHERE messages_fts MATCH ?
           ORDER BY rank
           LIMIT ?
         )
         SELECT m.uuid AS id, m.session_id, m.role, m.text AS content, m.timestamp AS created_at,
                s.title AS session_title, s.project_path AS project, s.source AS ob_source,
                hits.rank
         FROM hits
         JOIN messages m ON m.rowid = hits.rowid
         LEFT JOIN sessions s ON s.id = m.session_id
         ${whereSql}
         ORDER BY hits.rank ASC, m.timestamp DESC
         LIMIT ?`;
}

function ftsReachedCandidateCap(db, ftsExpr, candidateLimit) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1 OFFSET ?")
      .get(ftsExpr, Math.max(0, candidateLimit - 1)),
  );
}

function searchLocalDb(db, { query = "", since = null, until = null, source = null, limit = 15, rawFts = false } = {}) {
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  const ftsExpr = rawFts ? String(query || "").trim() : buildSafeFtsQuery(query, { mode: "or" });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));

  const where = [];
  const params = [];
  if (sinceMs !== null) {
    where.push("m.created_at_ms >= ?");
    params.push(sinceMs);
  }
  if (untilMs !== null) {
    where.push("m.created_at_ms <= ?");
    params.push(untilMs);
  }
  if (source) {
    where.push("m.source = ?");
    params.push(source);
  }

  let rows;
  if (ftsExpr) {
    const hasFilters = where.length > 0;
    const candidateLimit = hasFilters ? Math.min(safeLimit * 10, 1000) : safeLimit;
    rows = db
      .prepare(buildLocalFtsSearchSql(where))
      .all(ftsExpr, candidateLimit, ...params, safeLimit);

    if (hasFilters && rows.length < safeLimit && ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
      rows = db
        .prepare(
          `SELECT m.id, m.session_id, m.turn_index, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                  s.title AS session_title, s.project, bm25(messages_fts) AS rank
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.message_id
           LEFT JOIN sessions s ON s.id = m.session_id
           WHERE messages_fts MATCH ? AND ${where.join(" AND ")}
           ORDER BY rank ASC, m.created_at_ms DESC
           LIMIT ?`,
        )
        .all(ftsExpr, ...params, safeLimit);
    }
  } else {
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    rows = db
      .prepare(
        `SELECT m.id, m.session_id, m.turn_index, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                s.title AS session_title, s.project, 0 AS rank
         FROM messages m
         LEFT JOIN sessions s ON s.id = m.session_id
         ${clause}
         ORDER BY m.created_at_ms DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit);
  }

  return rows.map((r) => ({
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
    rank: Number(r.rank ?? 0),
  }));
}

function searchObeliskDb(obeliskDbPath, { query = "", since = null, until = null, source = null, limit = 15, rawFts = false } = {}) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) return [];
  if (source && !source.startsWith("obelisk")) return [];

  const subSource = source && source.startsWith("obelisk:") ? source.slice("obelisk:".length) : null;
  const ftsExpr = rawFts ? String(query || "").trim() : buildSafeFtsQuery(query, { mode: "or" });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));

  try {
    return withReadonlyDb(obeliskDbPath, (db) => {
      const where = ["m.visibility = 'visible'", "m.is_meta = 0", "m.text IS NOT NULL", "m.text != ''"];
      const params = [];
      const hasUserFilters = Boolean(since || until || subSource);
      if (since) {
        where.push("m.timestamp >= ?");
        params.push(since);
      }
      if (until) {
        where.push("m.timestamp <= ?");
        params.push(until.length === 10 ? `${until}T23:59:59.999Z` : until);
      }
      if (subSource) {
        where.push("s.source = ?");
        params.push(subSource);
      }

      let rows;
      if (ftsExpr) {
        const candidateLimit = hasUserFilters ? Math.min(safeLimit * 10, 1000) : Math.min(safeLimit * 4, 400);
        rows = db
          .prepare(buildObeliskFtsSearchSql(where))
          .all(ftsExpr, candidateLimit, ...params, safeLimit);

        if (rows.length < safeLimit && ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
          rows = db
            .prepare(
              `SELECT m.uuid AS id, m.session_id, m.role, m.text AS content, m.timestamp AS created_at,
                      s.title AS session_title, s.project_path AS project, s.source AS ob_source,
                      bm25(messages_fts) AS rank
               FROM messages_fts
               JOIN messages m ON m.rowid = messages_fts.rowid
               LEFT JOIN sessions s ON s.id = m.session_id
               WHERE messages_fts MATCH ? AND ${where.join(" AND ")}
               ORDER BY rank ASC, m.timestamp DESC
               LIMIT ?`,
            )
            .all(ftsExpr, ...params, safeLimit);
        }
      } else {
        rows = db
          .prepare(
            `SELECT m.uuid AS id, m.session_id, m.role, m.text AS content, m.timestamp AS created_at,
                    s.title AS session_title, s.project_path AS project, s.source AS ob_source,
                    0 AS rank
             FROM messages m
             LEFT JOIN sessions s ON s.id = m.session_id
             WHERE ${where.join(" AND ")}
             ORDER BY m.timestamp DESC
             LIMIT ?`,
          )
          .all(...params, safeLimit);
      }

      return rows.map((r) => {
        const ts = toIsoAndMs(r.created_at);
        return {
          id: r.id,
          session_id: r.session_id,
          session_title: sanitizeSingleLine(r.session_title || "(untitled)"),
          project: r.project || null,
          turn_index: 0,
          source: `obelisk:${r.ob_source || "unknown"}`,
          role: r.role || "assistant",
          content: stripSystemWrappers(r.content),
          created_at: ts.iso,
          created_at_ms: ts.ms,
          rank: Number(r.rank ?? 0),
        };
      });
    });
  } catch {
    // Obelisk is an optional external read-only DB; degrade to local archive on lock/schema errors.
    return [];
  }
}

/**
 * Create the L2 store query API.
 * Naming boundary: aggregated summary objects (`overview()` -> `sessionCount`, `messageCount`,
 * `earliestAt`, `latestAt`, `bySource`) and config objects use `camelCase`; underlying SQLite/MCP
 * row records (`sessions()`, `search()`, `recentMessages()`, `recentUserConversations()`, `turns()`)
 * preserve `snake_case` columns (`session_id`, `created_at_ms`, `last_user_ms`, `message_count`, etc.).
 */
export function createStoreApi(cfg) {
  const obeliskPath = isEnabled(cfg.sources?.obelisk, false) ? cfg.sources.obelisk.dbPath : null;

  return {
    overview() {
      const local = fs.existsSync(cfg.archiveDbPath)
        ? withArchiveDb(cfg.archiveDbPath, (db) => {
            const sessions = db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS min_at, MAX(updated_at) AS max_at FROM sessions").get();
            const messages = db.prepare("SELECT COUNT(*) AS c FROM messages").get();
            const bySource = db.prepare("SELECT source, COUNT(*) AS c FROM messages GROUP BY source ORDER BY source").all();
            return {
              sessionCount: Number(sessions?.c ?? 0),
              messageCount: Number(messages?.c ?? 0),
              earliestAt: sessions?.min_at ?? null,
              latestAt: sessions?.max_at ?? null,
              bySource: bySource.map((r) => ({ source: r.source, count: Number(r.c) })),
            };
          })
        : { sessionCount: 0, messageCount: 0, earliestAt: null, latestAt: null, bySource: [] };

      let obelisk = null;
      if (obeliskPath && fs.existsSync(obeliskPath)) {
        try {
          obelisk = withReadonlyDb(obeliskPath, (db) => {
            const s = db.prepare("SELECT COUNT(*) AS c, MIN(started_at) AS min_at, MAX(ended_at) AS max_at FROM sessions").get();
            const m = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE visibility = 'visible'").get();
            const bySource = db
              .prepare("SELECT s.source, COUNT(*) AS c FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.visibility = 'visible' GROUP BY s.source ORDER BY s.source")
              .all();
            return {
              dbPath: obeliskPath,
              sessionCount: Number(s?.c ?? 0),
              messageCount: Number(m?.c ?? 0),
              earliestAt: s?.min_at ?? null,
              latestAt: s?.max_at ?? null,
              bySource: bySource.map((r) => ({ source: `obelisk:${r.source}`, count: Number(r.c) })),
            };
          });
        } catch (err) {
          obelisk = { dbPath: obeliskPath, error: err.message };
        }
      }

      return { archiveDbPath: cfg.archiveDbPath, local, obelisk };
    },

    sessions({ source = null, since = null, limit = 25, includeObelisk = true } = {}) {
      const results = [];
      if (fs.existsSync(cfg.archiveDbPath)) {
        withArchiveDb(cfg.archiveDbPath, (db) => {
          const where = [];
          const params = [];
          if (source && !source.startsWith("obelisk")) {
            where.push("source = ?");
            params.push(source);
          }
          const sinceMs = parseTimeBoundMs(since, { isEnd: false });
          if (sinceMs !== null) {
            where.push("updated_at_ms >= ?");
            params.push(sinceMs);
          }
          if (!source || !source.startsWith("obelisk")) {
            const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const rows = db
              .prepare(`SELECT id, source, title, project, created_at, updated_at, updated_at_ms, message_count FROM sessions ${clause} ORDER BY updated_at_ms DESC LIMIT ?`)
              .all(...params, limit);
            results.push(...rows);
          }
        });
      }

      if (includeObelisk && obeliskPath && fs.existsSync(obeliskPath) && (!source || source.startsWith("obelisk"))) {
        try {
          withReadonlyDb(obeliskPath, (db) => {
            const where = [];
            const params = [];
            if (source && source.startsWith("obelisk:")) {
              where.push("source = ?");
              params.push(source.slice("obelisk:".length));
            }
            if (since) {
              where.push("COALESCE(ended_at, started_at) >= ?");
              params.push(since);
            }
            const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const rows = db
              .prepare(`SELECT id, source, title, project_path AS project, started_at AS created_at, COALESCE(ended_at, started_at) AS updated_at, message_count FROM sessions ${clause} ORDER BY updated_at DESC LIMIT ?`)
              .all(...params, limit);
            for (const r of rows) {
              const u = toIsoAndMs(r.updated_at);
              results.push({
                id: r.id,
                source: `obelisk:${r.source || "unknown"}`,
                title: sanitizeSingleLine(r.title || "(untitled)"),
                project: r.project || null,
                created_at: r.created_at,
                updated_at: u.iso,
                updated_at_ms: u.ms,
                message_count: Number(r.message_count ?? 0),
              });
            }
          });
        } catch {
          // Obelisk is an optional external read-only DB; degrade to local archive on lock/schema errors.
        }
      }

      results.sort((a, b) => Number(b.updated_at_ms ?? 0) - Number(a.updated_at_ms ?? 0));
      const deduped = [];
      const seenKeys = new Map();
      for (const item of results) {
        const key = canonicalSessionKey(item.id);
        const existingIdx = seenKeys.get(key);
        if (existingIdx !== undefined) {
          const existing = deduped[existingIdx];
          // Prefer local archive over obelisk mirror when both exist.
          if (String(existing.source).startsWith("obelisk:") && !String(item.source).startsWith("obelisk:")) {
            deduped[existingIdx] = item;
          }
          continue;
        }
        seenKeys.set(key, deduped.length);
        deduped.push(item);
      }
      return deduped.slice(0, limit).map(({ updated_at_ms, ...rest }) => rest);
    },

    search({ query = "", since = null, until = null, source = null, limit = 15, includeObelisk = true, rawFts = false } = {}) {
      const localHits = fs.existsSync(cfg.archiveDbPath) && (!source || !source.startsWith("obelisk"))
        ? withArchiveDb(cfg.archiveDbPath, (db) => searchLocalDb(db, { query, since, until, source, limit, rawFts }))
        : [];
      const obHits = includeObelisk
        ? searchObeliskDb(obeliskPath, { query, since, until, source, limit, rawFts })
        : [];
      return [...localHits, ...obHits];
    },

    /**
     * Fetch recent cross-agent messages in chronological order for offline Dreaming synthesis.
     */
    recentMessages({ sinceIso, limit = 400 } = {}) {
      const sinceMs = parseTimeBoundMs(sinceIso, { isEnd: false }) ?? (Date.now() - 72 * 3_600_000);
      const all = [];
      const localSessionKeys = new Set();

      if (fs.existsSync(cfg.archiveDbPath)) {
        withArchiveDb(cfg.archiveDbPath, (db) => {
          const rows = db
            .prepare(
              `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                      s.title AS session_title, s.project
               FROM messages m
               LEFT JOIN sessions s ON s.id = m.session_id
               WHERE m.created_at_ms >= ?
               ORDER BY m.created_at_ms DESC
               LIMIT ?`,
            )
            .all(sinceMs, limit)
            .reverse();
          for (const r of rows) {
            localSessionKeys.add(canonicalSessionKey(r.session_id));
            all.push(r);
          }
        });
      }

      if (obeliskPath && fs.existsSync(obeliskPath)) {
        try {
          withReadonlyDb(obeliskPath, (db) => {
            const rows = db
              .prepare(
                `SELECT m.uuid AS id, m.session_id, m.role, m.text AS content, m.timestamp AS created_at,
                        s.title AS session_title, s.project_path AS project, s.source AS ob_source
                 FROM messages m
                 LEFT JOIN sessions s ON s.id = m.session_id
                 WHERE m.visibility = 'visible' AND m.is_meta = 0
                   AND m.text IS NOT NULL AND m.text != ''
                   AND m.timestamp >= ?
                 ORDER BY m.timestamp DESC
                 LIMIT ?`,
              )
              .all(new Date(sinceMs).toISOString(), limit)
              .reverse();
            for (const r of rows) {
              if (localSessionKeys.has(canonicalSessionKey(r.session_id))) continue;
              const ts = toIsoAndMs(r.created_at);
              const content = stripSystemWrappers(r.content);
              if (!content) continue;
              all.push({
                id: r.id,
                session_id: r.session_id,
                source: `obelisk:${r.ob_source || "unknown"}`,
                role: r.role || "assistant",
                content,
                created_at: ts.iso,
                created_at_ms: ts.ms,
                session_title: sanitizeSingleLine(r.session_title || "(untitled)"),
                project: r.project || null,
              });
            }
          });
        } catch {
          // Obelisk is an optional external read-only DB; degrade to local archive on lock/schema errors.
        }
      }

      all.sort((a, b) => a.created_at_ms - b.created_at_ms);
      return all.slice(-limit);
    },

    /**
     * Fetch sorted, deduplicated session metadata (without loading messages) for
     * sessions that have at least one user message, newest first.
     */
    recentUserSessionMetadata({ limit = 120 } = {}) {
      const fetchLimit = Math.max(1, Math.min(400, Number(limit) || 120));
      const byKey = new Map();

      if (fs.existsSync(cfg.archiveDbPath)) {
        withArchiveDb(cfg.archiveDbPath, (db) => {
          const sessRows = db
            .prepare(
              `SELECT id, source, title, project,
                      last_user_at_ms AS last_user_ms
               FROM sessions
               WHERE last_user_at_ms IS NOT NULL
               ORDER BY last_user_at_ms DESC
               LIMIT ?`,
            )
            .all(fetchLimit);

          for (const s of sessRows) {
            const lastMs = Number(s.last_user_ms || 0);
            const lastIso = new Date(lastMs).toISOString();
            byKey.set(canonicalSessionKey(s.id), {
              session_id: s.id,
              source: s.source,
              title: sanitizeSingleLine(s.title || ""),
              project: s.project || null,
              last_user_at: lastIso,
              last_user_ms: lastMs,
              origin: "archive",
            });
          }
        });
      }

      if (obeliskPath && fs.existsSync(obeliskPath)) {
        try {
          withReadonlyDb(obeliskPath, (db) => {
            const sessRows = db
              .prepare(
                `SELECT s.id, s.source, s.title, s.project_path AS project,
                        MAX(m.timestamp) AS last_user_at
                 FROM messages m
                 JOIN sessions s ON s.id = m.session_id
                 WHERE m.role = 'user' AND m.visibility = 'visible' AND m.is_meta = 0
                   AND m.text IS NOT NULL AND m.text != ''
                 GROUP BY m.session_id
                 ORDER BY last_user_at DESC
                 LIMIT ?`,
              )
              .all(fetchLimit);

            for (const s of sessRows) {
              const key = canonicalSessionKey(s.id);
              if (byKey.has(key)) continue;
              const ts = toIsoAndMs(s.last_user_at);
              byKey.set(key, {
                session_id: s.id,
                source: `obelisk:${s.source || "unknown"}`,
                title: sanitizeSingleLine(s.title || ""),
                project: s.project || null,
                last_user_at: ts.iso,
                last_user_ms: ts.ms,
                origin: "obelisk",
              });
            }
          });
        } catch {
          // Obelisk is an optional external read-only DB; degrade to local archive on lock/schema errors.
        }
      }

      return [...byKey.values()].sort((a, b) => b.last_user_ms - a.last_user_ms);
    },

    /**
     * Load user messages for a batch of session metadata records.
     * When edgeTurnLimit > 0, uses SQLite window functions to fetch only the first
     * and last `edgeTurnLimit` user turns per session and reports whether middle
     * turns were omitted (`truncated: true`).
     */
    loadUserMessagesForSessions(sessionMetas = [], { edgeTurnLimit = null } = {}) {
      const result = new Map();
      if (!sessionMetas || sessionMetas.length === 0) return result;

      const archiveIds = [];
      const obeliskIds = [];
      for (const meta of sessionMetas) {
        const isObelisk = meta.origin === "obelisk" || String(meta.source || "").startsWith("obelisk:");
        if (isObelisk) {
          obeliskIds.push(meta.session_id);
        } else {
          archiveIds.push(meta.session_id);
        }
      }

      const useWindow = Number.isInteger(edgeTurnLimit) && edgeTurnLimit > 0;
      const ensureEntry = (sid) => {
        let entry = result.get(sid);
        if (!entry) {
          entry = { messages: [], headMessages: [], tailMessages: [], truncated: false };
          result.set(sid, entry);
        }
        return entry;
      };

      if (archiveIds.length > 0 && fs.existsSync(cfg.archiveDbPath)) {
        withArchiveDb(cfg.archiveDbPath, (db) => {
          const placeholders = archiveIds.map(() => "?").join(", ");
          const msgRows = useWindow
            ? db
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
                     WHERE role = 'user' AND session_id IN (${placeholders})
                   )
                   SELECT session_id, content, created_at, created_at_ms, rn_asc, rn_desc
                   FROM ranked
                   WHERE rn_asc <= ? OR rn_desc <= ?
                   ORDER BY session_id, rn_asc ASC`,
                )
                .all(...archiveIds, edgeTurnLimit, edgeTurnLimit)
            : db
                .prepare(
                  `SELECT session_id, content, created_at, created_at_ms
                   FROM messages
                   WHERE role = 'user' AND session_id IN (${placeholders})
                   ORDER BY turn_index ASC, created_at_ms ASC`,
                )
                .all(...archiveIds);

          for (const m of msgRows) {
            const entry = ensureEntry(m.session_id);
            if (useWindow && Number(m.rn_asc) + Number(m.rn_desc) - 1 > edgeTurnLimit * 2) {
              entry.truncated = true;
            }
            const raw = String(m.content ?? "");
            const clean = raw.includes("<") ? stripSystemWrappers(raw) : raw.trim();
            if (!clean) continue;
            const msg = {
              content: clean,
              created_at: m.created_at,
              created_at_ms: Number(m.created_at_ms),
            };
            entry.messages.push(msg);
            if (useWindow) {
              if (Number(m.rn_asc) <= edgeTurnLimit) entry.headMessages.push(msg);
              if (Number(m.rn_desc) <= edgeTurnLimit) entry.tailMessages.push(msg);
            }
          }
        });
      }

      if (obeliskIds.length > 0 && obeliskPath && fs.existsSync(obeliskPath)) {
        try {
          withReadonlyDb(obeliskPath, (db) => {
            const placeholders = obeliskIds.map(() => "?").join(", ");
            const msgRows = useWindow
              ? db
                  .prepare(
                    `WITH ranked AS (
                       SELECT
                         session_id,
                         text AS content,
                         timestamp AS created_at,
                         ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY timestamp ASC, rowid ASC) AS rn_asc,
                         ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY timestamp DESC, rowid DESC) AS rn_desc
                       FROM messages
                       WHERE role = 'user' AND visibility = 'visible' AND is_meta = 0
                         AND text IS NOT NULL AND text != ''
                         AND session_id IN (${placeholders})
                     )
                     SELECT session_id, content, created_at, rn_asc, rn_desc
                     FROM ranked
                     WHERE rn_asc <= ? OR rn_desc <= ?
                     ORDER BY session_id, rn_asc ASC`,
                  )
                  .all(...obeliskIds, edgeTurnLimit, edgeTurnLimit)
              : db
                  .prepare(
                    `SELECT session_id, text AS content, timestamp AS created_at
                     FROM messages
                     WHERE role = 'user' AND visibility = 'visible' AND is_meta = 0
                       AND text IS NOT NULL AND text != ''
                       AND session_id IN (${placeholders})
                     ORDER BY timestamp ASC`,
                  )
                  .all(...obeliskIds);

            for (const m of msgRows) {
              const entry = ensureEntry(m.session_id);
              if (useWindow && Number(m.rn_asc) + Number(m.rn_desc) - 1 > edgeTurnLimit * 2) {
                entry.truncated = true;
              }
              const clean = stripSystemWrappers(m.content);
              if (!clean) continue;
              const ts = toIsoAndMs(m.created_at);
              const msg = {
                content: clean,
                created_at: ts.iso,
                created_at_ms: ts.ms,
              };
              entry.messages.push(msg);
              if (useWindow) {
                if (Number(m.rn_asc) <= edgeTurnLimit) entry.headMessages.push(msg);
                if (Number(m.rn_desc) <= edgeTurnLimit) entry.tailMessages.push(msg);
              }
            }
          });
        } catch {}
      }

      return result;
    },

    /**
     * Fetch recent cross-agent sessions containing ONLY user messages (assistant replies discarded),
     * sorted in reverse chronological order (newest session first), deduplicated across archive + Obelisk.
     */
    recentUserConversations({ limit = 120 } = {}) {
      const metas = this.recentUserSessionMetadata({ limit });
      if (metas.length === 0) return [];
      const msgsBySession = this.loadUserMessagesForSessions(metas);
      const results = [];
      for (const meta of metas) {
        const loaded = msgsBySession.get(meta.session_id);
        const messages = loaded?.messages || [];
        if (messages.length === 0) continue;
        const { origin, ...publicMeta } = meta;
        results.push({
          ...publicMeta,
          messages,
        });
      }
      return results;
    },

    turns(sessionId, { messageId = null, before = 3, after = 3, limit = 30, offset = 0 } = {}) {
      if (fs.existsSync(cfg.archiveDbPath)) {
        const local = withArchiveDb(cfg.archiveDbPath, (db) => {
          const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId);
          if (!session) return null;
          let rows;
          if (messageId) {
            const anchor = db.prepare("SELECT turn_index FROM messages WHERE session_id = ? AND id = ?").get(sessionId, messageId);
            if (!anchor) return null;
            const t = Number(anchor.turn_index);
            rows = db
              .prepare("SELECT id, turn_index, source, role, content, created_at FROM messages WHERE session_id = ? AND turn_index BETWEEN ? AND ? ORDER BY turn_index ASC")
              .all(sessionId, Math.max(0, t - before), t + after);
          } else {
            rows = db
              .prepare("SELECT id, turn_index, source, role, content, created_at FROM messages WHERE session_id = ? ORDER BY turn_index ASC LIMIT ? OFFSET ?")
              .all(sessionId, limit, offset);
          }
          return { session, messages: rows };
        });
        if (local) return local;
      }

      if (obeliskPath && fs.existsSync(obeliskPath)) {
        try {
          return withReadonlyDb(obeliskPath, (db) => {
            const session = db.prepare("SELECT id, source, title, project_path AS project, started_at AS created_at, ended_at AS updated_at, message_count FROM sessions WHERE id = ?").get(sessionId);
            if (!session) return null;
            const clampNonNegativeInt = (v) => {
              const n = Number(v);
              return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
            };
            const safeLimit = clampNonNegativeInt(limit);
            const safeOffset = clampNonNegativeInt(offset);
            const safeBefore = clampNonNegativeInt(before);
            const safeAfter = clampNonNegativeInt(after);
            const visibleWhere = "session_id = ? AND visibility = 'visible' AND is_meta = 0 AND text IS NOT NULL";
            let slice;
            if (messageId) {
              const anchor = db
                .prepare(`SELECT rowid, uuid AS id, role, text AS content, timestamp AS created_at FROM messages WHERE ${visibleWhere} AND uuid = ? LIMIT 1`)
                .get(sessionId, messageId);
              if (anchor) {
                const beforeRows = safeBefore > 0
                  ? db
                      .prepare(
                        `SELECT uuid AS id, role, text AS content, timestamp AS created_at FROM messages WHERE ${visibleWhere} AND (timestamp < ? OR (timestamp = ? AND rowid < ?)) ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
                      )
                      .all(sessionId, anchor.created_at, anchor.created_at, anchor.rowid, safeBefore)
                      .reverse()
                  : [];
                const afterRows = safeAfter > 0
                  ? db
                      .prepare(
                        `SELECT uuid AS id, role, text AS content, timestamp AS created_at FROM messages WHERE ${visibleWhere} AND (timestamp > ? OR (timestamp = ? AND rowid > ?)) ORDER BY timestamp ASC, rowid ASC LIMIT ?`,
                      )
                      .all(sessionId, anchor.created_at, anchor.created_at, anchor.rowid, safeAfter)
                  : [];
                slice = [...beforeRows, anchor, ...afterRows];
              } else {
                slice = db
                  .prepare(`SELECT uuid AS id, role, text AS content, timestamp AS created_at FROM messages WHERE ${visibleWhere} ORDER BY timestamp ASC, rowid ASC`)
                  .all(sessionId);
              }
            } else if (safeLimit === 0) {
              slice = [];
            } else {
              slice = db
                .prepare(`SELECT uuid AS id, role, text AS content, timestamp AS created_at FROM messages WHERE ${visibleWhere} ORDER BY timestamp ASC, rowid ASC LIMIT ? OFFSET ?`)
                .all(sessionId, safeLimit, safeOffset);
            }
            return {
              session: { ...session, source: `obelisk:${session.source}` },
              // Obelisk messages table has no persisted turn_index column; synthesize from slice position.
              messages: slice.map((r, i) => ({
                id: r.id,
                turn_index: i + safeOffset,
                source: `obelisk:${session.source}`,
                role: r.role,
                content: stripSystemWrappers(r.content),
                created_at: r.created_at,
              })),
            };
          });
        } catch {
          // Obelisk is an optional external read-only DB; degrade to local archive on lock/schema errors.
        }
      }
      return null;
    },

    sql(
      statement,
      params = [],
      {
        target = "local",
        maxRows = SQL_LIMITS.maxRows,
        maxBytes = SQL_LIMITS.maxBytes,
        maxSqlLength = SQL_LIMITS.maxSqlLength,
        maxParams = SQL_LIMITS.maxParams,
      } = {},
    ) {
      const dbPath = target === "obelisk" ? obeliskPath : cfg.archiveDbPath;
      const { rows } = executeReadonlySql(dbPath, statement, params, {
        maxRows,
        maxBytes,
        maxSqlLength,
        maxParams,
      });
      return rows;
    },

    async sqlAsync(
      statement,
      params = [],
      {
        target = "local",
        maxRows = SQL_LIMITS.maxRows,
        maxBytes = SQL_LIMITS.maxBytes,
        maxSqlLength = SQL_LIMITS.maxSqlLength,
        maxParams = SQL_LIMITS.maxParams,
        timeoutMs = SQL_LIMITS.timeoutMs,
      } = {},
    ) {
      const clean = validateReadonlySql(statement, params, { maxSqlLength, maxParams });
      const dbPath = target === "obelisk" ? obeliskPath : cfg.archiveDbPath;
      if (!dbPath || !fs.existsSync(dbPath)) {
        throw new Error(`SQLite database not found: ${dbPath}`);
      }
      const effectiveTimeoutMs = Math.max(50, Math.floor(Number(timeoutMs) || SQL_LIMITS.timeoutMs));
      return await runSqlInWorker({
        dbPath,
        statement: clean,
        params,
        maxRows,
        maxBytes,
        timeoutMs: effectiveTimeoutMs,
      });
    },
  };
}
