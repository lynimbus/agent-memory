/**
 * Read-only SQL validation, bounded synchronous execution, and isolated worker execution.
 */

import { fork } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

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
  const boundParams = normalizeSqlParams(params);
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

      for (const row of stmt.iterate(...boundParams)) {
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
    },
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

  const { dbPath, statement, params, maxRows, maxBytes } = current.req;
  try {
    child.send({ type: "query", id: current.id, dbPath, statement, params, maxRows, maxBytes }, (err) => {
      if (err && !current.settled) {
        abortActiveWorker(child, current, err);
      }
    });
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

export function runSqlInWorker({ dbPath, statement, params, maxRows, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    requestQueue.push({
      id: nextRequestId++,
      req: { dbPath, statement, params, maxRows, maxBytes, timeoutMs },
      resolve,
      reject,
    });
    pumpQueue();
  });
}
