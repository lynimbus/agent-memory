/**
 * Read-only SQL validation, bounded synchronous execution, and isolated worker execution.
 */

import { fork } from "node:child_process";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { compileProjectMatcher, normalizeExcludedProjects } from "../config.mjs";
import { stripPrivateTags as stripPrivateTagBlocks } from "../message-clean.mjs";
import { segmentForFts } from "../text-search.mjs";
import { withReadonlyDb } from "./sqlite.mjs";

export const SQL_LIMITS = Object.freeze({
  maxSqlLength: 4096,
  maxParams: 64,
  maxRows: 500,
  maxBytes: 256 * 1024,
  timeoutMs: 2000,
});

const SQL_WORKER_PATH = fileURLToPath(new URL("../sql-worker.mjs", import.meta.url));

function skipQuotedSegment(sql, start, quote) {
  let i = start + 1;
  const n = sql.length;
  while (i < n) {
    if (sql[i] === quote && sql[i + 1] === quote) {
      i += 2;
      continue;
    }
    if (sql[i] === quote) return i + 1;
    i += 1;
  }
  return i;
}

function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      out += " ";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      out += " ";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedSegment(sql, i, ch);
      out += `${ch}${ch}`;
    } else if (ch === "[") {
      i += 1;
      while (i < n && sql[i] !== "]") i += 1;
      if (i < n) i += 1;
      out += "[]";
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function validateSqlParams(params, maxSqlLength, maxParams) {
  if (!Array.isArray(params)) throw new Error("SQL params must be an array");
  if (params.length > maxParams) throw new Error(`SQL params exceed maximum count of ${maxParams}`);
  for (let i = 0; i < params.length; i += 1) {
    const p = params[i];
    if (p === null || typeof p === "boolean") continue;
    if (typeof p === "number") {
      if (!Number.isFinite(p)) throw new Error(`Invalid SQL param at index ${i}: non-finite number`);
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
}

export function validateReadonlySql(
  statement,
  params = [],
  { maxSqlLength = SQL_LIMITS.maxSqlLength, maxParams = SQL_LIMITS.maxParams } = {},
) {
  if (typeof statement !== "string") throw new Error("SQL statement must be a string");
  const clean = statement.trim();
  if (!clean) throw new Error("SQL statement must not be empty");
  if (clean.length > maxSqlLength) {
    throw new Error(`SQL statement exceeds maximum length of ${maxSqlLength} characters`);
  }

  const body = stripSqlCommentsAndLiterals(clean).trim().replace(/;\s*$/, "").trim();
  if (body.includes(";")) throw new Error("Multi-statement SQL is not allowed");
  if (!/^(SELECT|WITH|EXPLAIN|PRAGMA\s+table_info)\b/i.test(body)) {
    throw new Error("Only read-only SQL (SELECT / WITH / EXPLAIN / PRAGMA table_info) is allowed");
  }
  if (/\bWITH\s+RECURSIVE\b/i.test(body)) {
    throw new Error("Recursive CTEs (WITH RECURSIVE) are not allowed");
  }
  if (/\b(?:zeroblob|randomblob)\s*\(/i.test(body)) {
    throw new Error("Unbounded blob generators (zeroblob / randomblob) are not allowed");
  }

  validateSqlParams(params, maxSqlLength, maxParams);
  return clean;
}

function normalizeSqlParams(params) {
  return params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : p));
}

function quoteSqlIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function redactRowStrings(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = typeof value === "string" ? stripPrivateTagBlocks(value) : value;
  }
  return out;
}

const VIRTUAL_TABLE_SHADOW_SUFFIXES = [
  "_data",
  "_idx",
  "_content",
  "_docsize",
  "_config",
  "_segments",
  "_segdir",
  "_stat",
];

function parseFts5Info(ddl) {
  const isFts5 = /\bUSING\s+fts5\s*\(/i.test(ddl);
  if (!isFts5) return { isFts5: false, isContentless: false, contentTable: null };
  const match = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)"|([a-zA-Z_][a-zA-Z0-9_]*))/i.exec(ddl);
  if (!match) return { isFts5: true, isContentless: false, contentTable: null };
  const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  if (!target) return { isFts5: true, isContentless: true, contentTable: null };
  return { isFts5: true, isContentless: false, contentTable: target };
}

function getTableColumns(db, tableName) {
  return db.prepare(`PRAGMA table_info(${quoteSqlIdent(tableName)})`).all();
}

function hasIntegerPrimaryKeyAlias(cols, tableSql) {
  if (/\bWITHOUT\s+ROWID\b/i.test(tableSql)) return false;
  if (/\bPRIMARY\s+KEY\s+DESC\b/i.test(tableSql)) return false;
  const pkCols = cols.filter((c) => Number(c.pk) > 0);
  return pkCols.length === 1 && String(pkCols[0].type || "").trim().toUpperCase() === "INTEGER";
}

function collectExcludedIds(sourceDb, regularTablesByLower, isExcluded) {
  const excludedSessionIds = new Set();
  const excludedMemoryIds = new Set();
  if (!isExcluded) return { excludedSessionIds, excludedMemoryIds };

  const sessionsTable = regularTablesByLower.get("sessions");
  if (sessionsTable) {
    const cols = getTableColumns(sourceDb, sessionsTable.name);
    const idCol = cols.find((c) => c.name.toLowerCase() === "id")?.name;
    const projCols = cols
      .filter((c) => {
        const lower = c.name.toLowerCase();
        return lower === "project" || lower === "project_path";
      })
      .map((c) => c.name);
    if (idCol && projCols.length > 0) {
      const selectCols = [quoteSqlIdent(idCol), ...projCols.map(quoteSqlIdent)].join(", ");
      const stmt = sourceDb.prepare(`SELECT ${selectCols} FROM ${quoteSqlIdent(sessionsTable.name)}`);
      for (const row of stmt.iterate()) {
        if (projCols.some((col) => isExcluded(row[col]))) {
          excludedSessionIds.add(row[idCol]);
        }
      }
    }
  }

  const memoriesTable = regularTablesByLower.get("explicit_memories");
  if (memoriesTable) {
    const cols = getTableColumns(sourceDb, memoriesTable.name);
    const idCol = cols.find((c) => c.name.toLowerCase() === "id")?.name;
    const projCols = cols
      .filter((c) => {
        const lower = c.name.toLowerCase();
        return lower === "project" || lower === "project_path";
      })
      .map((c) => c.name);
    if (idCol && projCols.length > 0) {
      const selectCols = [quoteSqlIdent(idCol), ...projCols.map(quoteSqlIdent)].join(", ");
      const stmt = sourceDb.prepare(`SELECT ${selectCols} FROM ${quoteSqlIdent(memoriesTable.name)}`);
      for (const row of stmt.iterate()) {
        if (projCols.some((col) => isExcluded(row[col]))) {
          excludedMemoryIds.add(row[idCol]);
        }
      }
    }
  }

  return { excludedSessionIds, excludedMemoryIds };
}

function buildFilteredMemoryDb(sourceDb, { excludedProjects = [], stripPrivateTags = false } = {}) {
  const memDb = new DatabaseSync(":memory:");
  try {
    const masterRows = sourceDb
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL")
      .all();

    const virtualTables = [];
    const virtualTableNamesLower = new Set();
    const shadowTableNamesLower = new Set();

    for (const entry of masterRows) {
      if (entry.type === "table" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(entry.sql)) {
        virtualTables.push(entry);
        const lower = entry.name.toLowerCase();
        virtualTableNamesLower.add(lower);
        for (const suffix of VIRTUAL_TABLE_SHADOW_SUFFIXES) {
          shadowTableNamesLower.add(`${lower}${suffix}`);
        }
      }
    }

    const regularTables = [];
    const regularTablesByLower = new Map();
    const indexes = [];
    const views = [];

    for (const entry of masterRows) {
      const nameLower = entry.name.toLowerCase();
      const tblLower = String(entry.tbl_name || "").toLowerCase();
      if (nameLower.startsWith("sqlite_") || tblLower.startsWith("sqlite_")) continue;
      if (entry.type === "table") {
        if (virtualTableNamesLower.has(nameLower) || shadowTableNamesLower.has(nameLower)) continue;
        regularTables.push(entry);
        regularTablesByLower.set(nameLower, entry);
      } else if (entry.type === "index") {
        if (virtualTableNamesLower.has(tblLower) || shadowTableNamesLower.has(tblLower)) continue;
        indexes.push(entry);
      } else if (entry.type === "view") {
        views.push(entry);
      }
    }

    const isExcluded = excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
    const { excludedSessionIds, excludedMemoryIds } = collectExcludedIds(
      sourceDb,
      regularTablesByLower,
      isExcluded,
    );

    const allowedMessageRowids = new Set();
    const redactedSessionTitles = new Map();
    const hasMessagesTable = regularTablesByLower.has("messages");

    memDb.exec("PRAGMA foreign_keys = OFF;");
    memDb.exec("BEGIN;");

    // Copy sessions first so redactedSessionTitles is populated before messages.
    const orderedTables = [
      ...regularTables.filter((t) => t.name.toLowerCase() === "sessions"),
      ...regularTables.filter((t) => t.name.toLowerCase() !== "sessions"),
    ];

    for (const table of orderedTables) {
      memDb.exec(table.sql);
      const cols = getTableColumns(sourceDb, table.name);
      if (cols.length === 0) continue;

      const tableLower = table.name.toLowerCase();
      const colNames = cols.map((c) => c.name);
      const colNamesLower = new Set(colNames.map((n) => n.toLowerCase()));
      const isWithoutRowid = /\bWITHOUT\s+ROWID\b/i.test(table.sql);
      const intPkAlias = hasIntegerPrimaryKeyAlias(cols, table.sql);
      const includeExplicitRowid =
        !isWithoutRowid &&
        !intPkAlias &&
        !colNamesLower.has("rowid") &&
        !colNamesLower.has("_rowid_") &&
        !colNamesLower.has("oid");
      const trackMessageRowid = tableLower === "messages" && !isWithoutRowid;

      const projCols = colNames.filter((n) => {
        const l = n.toLowerCase();
        return l === "project" || l === "project_path";
      });
      const idCol = colNames.find((n) => n.toLowerCase() === "id") ?? null;
      const sessionIdCol = colNames.find((n) => n.toLowerCase() === "session_id") ?? null;
      const titleCol = colNames.find((n) => n.toLowerCase() === "title") ?? null;
      const contentCol = colNames.find((n) => n.toLowerCase() === "content") ?? null;
      const searchTextCol = colNames.find((n) => n.toLowerCase() === "search_text") ?? null;

      const selectParts = [];
      if (includeExplicitRowid || trackMessageRowid) {
        selectParts.push("rowid AS __am_rowid");
      }
      for (const col of colNames) {
        selectParts.push(quoteSqlIdent(col));
      }

      const insertCols = includeExplicitRowid ? ["rowid", ...colNames] : colNames;
      const placeholders = insertCols.map(() => "?").join(", ");
      const insertStmt = memDb.prepare(
        `INSERT INTO ${quoteSqlIdent(table.name)} (${insertCols.map(quoteSqlIdent).join(", ")}) VALUES (${placeholders})`,
      );
      const selectStmt = sourceDb.prepare(
        `SELECT ${selectParts.join(", ")} FROM ${quoteSqlIdent(table.name)}`,
      );

      for (const row of selectStmt.iterate()) {
        if (isExcluded) {
          if (tableLower === "sessions" && idCol && excludedSessionIds.has(row[idCol])) continue;
          if (tableLower === "explicit_memories" && idCol && excludedMemoryIds.has(row[idCol])) continue;
          if (projCols.length > 0 && projCols.some((c) => isExcluded(row[c]))) continue;
          if (sessionIdCol && excludedSessionIds.has(row[sessionIdCol])) continue;
        }

        const values = [];
        if (includeExplicitRowid) {
          values.push(row.__am_rowid);
        }

        let contentChanged = false;
        let redactedContentValue = null;

        for (const col of colNames) {
          let val = row[col];
          if (stripPrivateTags && typeof val === "string") {
            const cleaned = stripPrivateTagBlocks(val);
            if (col === contentCol && cleaned !== val) {
              contentChanged = true;
              redactedContentValue = cleaned;
            }
            if (tableLower === "sessions" && col === titleCol && idCol && cleaned !== val) {
              redactedSessionTitles.set(row[idCol], cleaned);
            }
            val = cleaned;
          }
          values.push(val);
        }

        if (stripPrivateTags && searchTextCol) {
          const searchTextIdx = (includeExplicitRowid ? 1 : 0) + colNames.indexOf(searchTextCol);
          const sessionTitleChanged =
            tableLower === "messages" && sessionIdCol && redactedSessionTitles.has(row[sessionIdCol]);
          if (contentChanged || sessionTitleChanged) {
            const contentVal = contentChanged
              ? redactedContentValue
              : contentCol
                ? values[(includeExplicitRowid ? 1 : 0) + colNames.indexOf(contentCol)]
                : "";
            const bodySeg = segmentForFts(String(contentVal ?? ""));
            const titleSeg = sessionTitleChanged
              ? segmentForFts(String(redactedSessionTitles.get(row[sessionIdCol]) ?? ""))
              : "";
            values[searchTextIdx] = titleSeg ? (bodySeg ? `${titleSeg} ${bodySeg}` : titleSeg) : bodySeg;
          }
        }

        insertStmt.run(...values);
        if (trackMessageRowid) {
          allowedMessageRowids.add(row.__am_rowid);
        }
      }
    }

    for (const vt of virtualTables) {
      const ftsInfo = parseFts5Info(vt.sql);
      if (!ftsInfo.isFts5) {
        throw new Error(`Unsupported virtual table '${vt.name}' cannot be privacy-filtered`);
      }
      if (ftsInfo.isContentless) {
        throw new Error(`Contentless FTS5 table '${vt.name}' cannot be privacy-filtered`);
      }

      memDb.exec(vt.sql);

      if (ftsInfo.contentTable) {
        if (!regularTablesByLower.has(ftsInfo.contentTable.toLowerCase())) {
          throw new Error(
            `External-content FTS5 table '${vt.name}' references missing table '${ftsInfo.contentTable}'`,
          );
        }
        memDb.exec(
          `INSERT INTO ${quoteSqlIdent(vt.name)}(${quoteSqlIdent(vt.name)}) VALUES('rebuild');`,
        );
        continue;
      }

      const cols = getTableColumns(sourceDb, vt.name);
      if (cols.length === 0) continue;
      const colNames = cols.map((c) => c.name);
      const vtLower = vt.name.toLowerCase();
      const projCols = colNames.filter((n) => {
        const l = n.toLowerCase();
        return l === "project" || l === "project_path";
      });
      const sessionIdCol = colNames.find((n) => n.toLowerCase() === "session_id") ?? null;
      const memoryIdCol = colNames.find((n) => n.toLowerCase() === "memory_id") ?? null;
      const contentCol = colNames.find((n) => n.toLowerCase() === "content") ?? null;
      const searchTextCol = colNames.find((n) => n.toLowerCase() === "search_text") ?? null;

      const selectStmt = sourceDb.prepare(
        `SELECT rowid AS __am_rowid, ${colNames.map(quoteSqlIdent).join(", ")} FROM ${quoteSqlIdent(vt.name)}`,
      );
      const insertCols = ["rowid", ...colNames];
      const insertStmt = memDb.prepare(
        `INSERT INTO ${quoteSqlIdent(vt.name)} (${insertCols.map(quoteSqlIdent).join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`,
      );

      for (const row of selectStmt.iterate()) {
        if (isExcluded) {
          if (projCols.length > 0 && projCols.some((c) => isExcluded(row[c]))) continue;
          if (sessionIdCol && excludedSessionIds.has(row[sessionIdCol])) continue;
          if (memoryIdCol && excludedMemoryIds.has(row[memoryIdCol])) continue;
          if (vtLower === "messages_fts" && hasMessagesTable && !allowedMessageRowids.has(row.__am_rowid)) {
            continue;
          }
        }

        const values = [row.__am_rowid];
        let contentChanged = false;
        let redactedContentValue = null;
        for (const col of colNames) {
          let val = row[col];
          if (stripPrivateTags && typeof val === "string") {
            const cleaned = stripPrivateTagBlocks(val);
            if (col === contentCol && cleaned !== val) {
              contentChanged = true;
              redactedContentValue = cleaned;
            }
            val = cleaned;
          }
          values.push(val);
        }
        if (stripPrivateTags && searchTextCol && contentChanged) {
          const searchTextIdx = 1 + colNames.indexOf(searchTextCol);
          values[searchTextIdx] = segmentForFts(String(redactedContentValue ?? ""));
        }
        insertStmt.run(...values);
      }
    }

    for (const idx of indexes) {
      memDb.exec(idx.sql);
    }
    for (const view of views) {
      memDb.exec(view.sql);
    }

    memDb.exec("COMMIT;");
    memDb.exec("PRAGMA query_only = ON;");
    return memDb;
  } catch (err) {
    try { memDb.exec("ROLLBACK;"); } catch {}
    try { memDb.close(); } catch {}
    throw new Error(`Failed to apply SQL privacy filtering: ${err?.message || String(err)}`);
  }
}

function runReadonlyStatement(db, clean, boundParams, { rowCap, byteCap, stripPrivateTags }) {
  const stmt = db.prepare(clean);
  const rows = [];
  let totalBytes = 2; // "[]"
  let truncated = false;
  let truncatedReason = null;

  for (const row of stmt.iterate(...boundParams)) {
    if (rows.length >= rowCap) {
      truncated = true;
      truncatedReason = "row_limit";
      break;
    }
    const plainRow = stripPrivateTags ? redactRowStrings(row) : { ...row };
    const rowBytes = Buffer.byteLength(JSON.stringify(plainRow), "utf8");
    const separatorBytes = rows.length > 0 ? 1 : 0;
    if (totalBytes + separatorBytes + rowBytes > byteCap) {
      if (rows.length === 0) {
        throw new Error(
          `SQL query result exceeds maximum output size (first row is ${rowBytes} bytes, limit is ${byteCap} bytes). Try selecting fewer columns or truncating large text columns with substr(content, 1, 2000).`,
        );
      }
      truncated = true;
      truncatedReason = "byte_limit";
      break;
    }
    rows.push(plainRow);
    totalBytes += separatorBytes + rowBytes;
  }

  return { rows, truncated, truncatedReason };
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
    excludedProjects = [],
    stripPrivateTags = false,
    onTempDir = null,
  } = {},
) {
  const clean = validateReadonlySql(statement, params, { maxSqlLength, maxParams });
  const boundParams = normalizeSqlParams(params);
  const rowCap = Math.max(1, Math.floor(Number(maxRows) || SQL_LIMITS.maxRows));
  const byteCap = Math.max(64, Math.floor(Number(maxBytes) || SQL_LIMITS.maxBytes));
  const normalizedExcluded = normalizeExcludedProjects(excludedProjects);
  const shouldStripPrivate = Boolean(stripPrivateTags);
  const needsPrivacyFilter = normalizedExcluded.length > 0 || shouldStripPrivate;

  if (needsPrivacyFilter) {
    const filteredDb = withReadonlyDb(
      dbPath,
      (sourceDb) =>
        buildFilteredMemoryDb(sourceDb, {
          excludedProjects: normalizedExcluded,
          stripPrivateTags: shouldStripPrivate,
        }),
      { onTempDir },
    );
    try {
      return runReadonlyStatement(filteredDb, clean, boundParams, {
        rowCap,
        byteCap,
        stripPrivateTags: shouldStripPrivate,
      });
    } finally {
      try { filteredDb.close(); } catch {}
    }
  }

  return withReadonlyDb(
    dbPath,
    (db) => runReadonlyStatement(db, clean, boundParams, { rowCap, byteCap, stripPrivateTags: false }),
    { onTempDir },
  );
}

const SQL_WORKER_IDLE_MS_DEFAULT = 30_000;

let sqlWorker = null;
let activeRequest = null;
const requestQueue = [];
let nextRequestId = 1;
let idleTimer = null;
let idleTimeoutMs = SQL_WORKER_IDLE_MS_DEFAULT;
let exitHookRegistered = false;

function cleanupTmpDir(dirPath) {
  if (!dirPath) return;
  try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch {}
}

function clearIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

function terminateIdleWorker(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    if (child.connected) {
      child.send({ type: "shutdown" }, () => {
        try { if (child.connected) child.disconnect(); } catch {}
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try { child.kill("SIGTERM"); } catch {}
  }
}

function refWorker(child) {
  child.ref();
  child.channel?.ref?.();
}

function unrefWorker(child) {
  child.unref();
  child.channel?.unref?.();
}

function scheduleIdleShutdown() {
  clearIdleTimer();
  if (!sqlWorker || activeRequest || requestQueue.length > 0) return;
  unrefWorker(sqlWorker);
  if (idleTimeoutMs <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeRequest || requestQueue.length > 0 || !sqlWorker) return;
    const idleChild = sqlWorker;
    sqlWorker = null;
    terminateIdleWorker(idleChild);
  }, idleTimeoutMs);
  idleTimer.unref();
}

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    clearIdleTimer();
    const child = sqlWorker;
    sqlWorker = null;
    if (child && !child.killed && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
  });
}

function abortActiveWorker(child, current, err) {
  if (sqlWorker === child) {
    sqlWorker = null;
    clearIdleTimer();
  }
  try { child.kill("SIGKILL"); } catch {}
  if (current && !current.settled) {
    current.settled = true;
    clearTimeout(current.timer);
    if (activeRequest === current) activeRequest = null;
    cleanupTmpDir(current.tmpDir);
    current.tmpDir = null;
    current.reject(err);
  }
  pumpQueue();
}

function spawnSqlWorker() {
  registerExitHook();
  const child = fork(SQL_WORKER_PATH, [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [],
  });
  let childTmpDir = null;

  const cleanupChildTmpDir = () => {
    if (!childTmpDir) return;
    cleanupTmpDir(childTmpDir);
    childTmpDir = null;
  };

  child.on("message", (msg) => {
    if (sqlWorker !== child || !msg || typeof msg !== "object") return;
    const current = activeRequest;
    if (!current || current.settled || msg.id !== current.id) return;

    if (msg.type === "tmpDir") {
      childTmpDir = msg.path;
      current.tmpDir = msg.path;
      return;
    }

    if (msg.type === "result" || msg.type === "error") {
      childTmpDir = null;
      current.settled = true;
      clearTimeout(current.timer);
      activeRequest = null;
      if (msg.type === "result") {
        current.resolve(msg.result);
      } else {
        current.reject(new Error(msg.message || "SQL query failed"));
      }
      pumpQueue();
    }
  });

  child.on("error", (err) => {
    cleanupChildTmpDir();
    if (sqlWorker !== child) return;
    abortActiveWorker(child, activeRequest, err);
  });

  child.on("exit", (code, signal) => {
    cleanupChildTmpDir();
    if (sqlWorker !== child) return;
    sqlWorker = null;
    clearIdleTimer();
    const current = activeRequest;
    if (current && !current.settled) {
      current.settled = true;
      clearTimeout(current.timer);
      activeRequest = null;
      cleanupTmpDir(current.tmpDir);
      current.tmpDir = null;
      current.reject(new Error(`SQL worker exited unexpectedly (code=${code}, signal=${signal})`));
    }
    pumpQueue();
  });

  sqlWorker = child;
  return child;
}

function ensureSqlWorker() {
  if (sqlWorker && sqlWorker.connected && !sqlWorker.killed && sqlWorker.exitCode === null) {
    return sqlWorker;
  }
  if (sqlWorker) {
    const stale = sqlWorker;
    sqlWorker = null;
    try { stale.kill("SIGKILL"); } catch {}
  }
  return spawnSqlWorker();
}

function pumpQueue() {
  if (activeRequest) return;
  if (requestQueue.length === 0) {
    scheduleIdleShutdown();
    return;
  }

  clearIdleTimer();
  const next = requestQueue.shift();
  const child = ensureSqlWorker();
  refWorker(child);

  const current = {
    id: next.id,
    req: next.req,
    resolve: next.resolve,
    reject: next.reject,
    tmpDir: null,
    settled: false,
    timer: null,
  };
  activeRequest = current;

  current.timer = setTimeout(() => {
    if (current.settled) return;
    abortActiveWorker(child, current, new Error(`SQL query timed out after ${current.req.timeoutMs}ms`));
  }, current.req.timeoutMs);

  const { dbPath, statement, params, maxRows, maxBytes, excludedProjects, stripPrivateTags } = current.req;
  try {
    child.send(
      {
        type: "query",
        id: current.id,
        dbPath,
        statement,
        params,
        maxRows,
        maxBytes,
        excludedProjects,
        stripPrivateTags,
      },
      (err) => {
        if (err && !current.settled) {
          abortActiveWorker(child, current, err);
        }
      },
    );
  } catch (err) {
    if (!current.settled) {
      abortActiveWorker(child, current, err);
    }
  }
}

export function getSqlWorkerPid() {
  return sqlWorker && !sqlWorker.killed && sqlWorker.exitCode === null ? sqlWorker.pid : null;
}

export function setSqlWorkerIdleTimeoutMs(ms) {
  idleTimeoutMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : SQL_WORKER_IDLE_MS_DEFAULT;
  if (sqlWorker && !activeRequest && requestQueue.length === 0) {
    scheduleIdleShutdown();
  }
}

export function shutdownSqlWorker() {
  clearIdleTimer();
  const child = sqlWorker;
  sqlWorker = null;
  if (!child) return;
  if (activeRequest && !activeRequest.settled) {
    abortActiveWorker(child, activeRequest, new Error("SQL worker shut down"));
    return;
  }
  terminateIdleWorker(child);
}

export function runSqlInWorker({
  dbPath,
  statement,
  params,
  maxRows,
  maxBytes,
  timeoutMs,
  excludedProjects = [],
  stripPrivateTags = false,
}) {
  return new Promise((resolve, reject) => {
    requestQueue.push({
      id: nextRequestId++,
      req: { dbPath, statement, params, maxRows, maxBytes, timeoutMs, excludedProjects, stripPrivateTags },
      resolve,
      reject,
    });
    pumpQueue();
  });
}
