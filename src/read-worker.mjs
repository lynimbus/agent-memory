/**
 * Persistent background worker thread for bounded read-only MCP SQLite queries
 * (`memory_search`, `memory_sessions`, `memory_turns`).
 *
 * Reuses read-only SQLite handles (`readOnly: true`, `PRAGMA query_only = ON`)
 * capped to the active `archive` and `obelisk` slots, verifies file identity
 * (realpath, dev, ino) before each query, and runs `openSnapshotDb` lock
 * fallback inside the worker thread with guaranteed temp-dir cleanup.
 */

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";

import { compileProjectMatcher } from "./config.mjs";
import {
  getMessagesByIdsWithProviders,
  getTimelineWithProviders,
  getTurnsWithProviders,
  listExplicitWithProviders,
  listSessionsWithProviders,
  searchArchiveWithProviders,
} from "./store/index.mjs";
import { openSnapshotDb } from "./store/sqlite.mjs";

const handleCache = new Map();

const SQLITE_RETRYABLE_ERRCODES = new Set([
  5,  // SQLITE_BUSY
  6,  // SQLITE_LOCKED
  8,  // SQLITE_READONLY
  10, // SQLITE_IOERR
  14, // SQLITE_CANTOPEN
  15, // SQLITE_PROTOCOL
]);

function closeCachedHandle(slot) {
  const entry = handleCache.get(slot);
  if (!entry) return;
  handleCache.delete(slot);
  try {
    entry.db.close();
  } catch {}
}

function closeAllCachedHandles() {
  for (const slot of [...handleCache.keys()]) {
    closeCachedHandle(slot);
  }
}

function isRetryableSqliteError(err) {
  if (!err) return false;
  const code = Number(err.errcode);
  if (Number.isInteger(code) && SQLITE_RETRYABLE_ERRCODES.has(code & 0xff)) {
    return true;
  }
  const msg = String(err.message || "");
  return /database is locked|database table is locked|unable to open database file|readonly database|disk I\/O error/i.test(
    msg,
  );
}

function runWithSnapshotFallback(resolved, directErr, fn) {
  const { db, tmpDir } = openSnapshotDb(resolved, directErr);
  try {
    return fn(db);
  } finally {
    try {
      db.close();
    } catch {}
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

function withCachedReadonlyDb(slot, dbPath, fn, { fallback = null, silentDegrade = false, onWarning = null } = {}) {
  if (!dbPath) {
    closeCachedHandle(slot);
    return fallback;
  }

  let resolved;
  let stat;
  try {
    resolved = fs.realpathSync(dbPath);
    stat = fs.statSync(resolved);
  } catch {
    closeCachedHandle(slot);
    return fallback;
  }
  if (!stat.isFile()) {
    closeCachedHandle(slot);
    return fallback;
  }

  let entry = handleCache.get(slot);
  if (entry && (entry.path !== resolved || entry.dev !== stat.dev || entry.ino !== stat.ino)) {
    closeCachedHandle(slot);
    entry = null;
  }

  try {
    if (!entry) {
      let db = null;
      try {
        db = new DatabaseSync(resolved, { readOnly: true, timeout: 5000 });
        db.exec("PRAGMA query_only = ON;");
        db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
        entry = { path: resolved, dev: stat.dev, ino: stat.ino, db };
        handleCache.set(slot, entry);
      } catch (directErr) {
        if (db) {
          try {
            db.close();
          } catch {}
        }
        return runWithSnapshotFallback(resolved, directErr, fn);
      }
    }

    try {
      return fn(entry.db);
    } catch (queryErr) {
      if (isRetryableSqliteError(queryErr)) {
        closeCachedHandle(slot);
        return runWithSnapshotFallback(resolved, queryErr, fn);
      }
      throw queryErr;
    }
  } catch (err) {
    if (silentDegrade) {
      closeCachedHandle(slot);
      if (typeof onWarning === "function") {
        onWarning(`Obelisk database error (${dbPath}): ${err?.message || String(err)}`);
      }
      return fallback;
    }
    throw err;
  }
}

const workerProviders = {
  withArchiveRead: (archiveDbPath, fn, { fallback = null } = {}) =>
    withCachedReadonlyDb("archive", archiveDbPath, fn, { fallback, silentDegrade: false }),
  withObeliskRead: (obeliskPath, fn, { fallback = null, onWarning = null } = {}) =>
    withCachedReadonlyDb("obelisk", obeliskPath, fn, { fallback, silentDegrade: true, onWarning }),
};

function handleReadRequest(op, rawCtx, opts = {}) {
  const warnings = [];
  const onWarning = (msg) => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };
  const excludedProjects = Array.isArray(rawCtx?.excludedProjects) ? rawCtx.excludedProjects : [];
  const ctx = {
    archiveDbPath: rawCtx?.archiveDbPath ?? null,
    obeliskPath: rawCtx?.obeliskPath ?? null,
    excludedProjects,
    isExcludedProject: compileProjectMatcher(excludedProjects),
    stripPrivateTags: rawCtx?.stripPrivateTags !== false,
    onWarning,
  };

  let result;
  switch (op) {
    case "sessions":
      result = listSessionsWithProviders(ctx, opts, workerProviders);
      break;
    case "search":
      result = searchArchiveWithProviders(ctx, opts, workerProviders);
      break;
    case "turns":
      result = getTurnsWithProviders(ctx, opts.sessionId, opts.turnOpts, workerProviders);
      break;
    case "timeline":
      result = getTimelineWithProviders(ctx, opts, workerProviders);
      break;
    case "getMessages":
      result = getMessagesByIdsWithProviders(ctx, opts.ids, opts, workerProviders);
      break;
    case "listExplicit":
      result = listExplicitWithProviders(ctx, opts, workerProviders);
      break;
    default:
      throw new Error(`Unknown read worker operation: ${op}`);
  }
  return { result, warnings };
}

if (parentPort) {
  parentPort.on("message", (payload) => {
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "shutdown") {
      closeAllCachedHandles();
      parentPort.close();
      return;
    }
    if (payload.type !== "request") return;

    const { id, op, ctx, opts } = payload;
    try {
      const { result, warnings } = handleReadRequest(op, ctx, opts);
      parentPort.postMessage({ type: "result", id, result, warnings });
    } catch (err) {
      parentPort.postMessage({ type: "error", id, message: err?.message || String(err) });
    }
  });
}
