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

const BLOCKED_SQL_FUNCTIONS = new Set(["zeroblob", "randomblob", "printf", "format"]);

const FROM_TERMINATORS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "SELECT",
  "VALUES",
  "SET",
]);

function readQuotedSegment(sql, start, quote) {
  let i = start + 1;
  const n = sql.length;
  let value = "";
  while (i < n) {
    if (sql[i] === quote && sql[i + 1] === quote) {
      value += quote;
      i += 2;
      continue;
    }
    if (sql[i] === quote) return { value, nextIndex: i + 1 };
    value += sql[i];
    i += 1;
  }
  return { value, nextIndex: i };
}

function tokenizeSql(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
    } else if ((ch === "x" || ch === "X") && next === "'") {
      const { nextIndex } = readQuotedSegment(sql, i + 1, "'");
      tokens.push({ type: "string" });
      i = nextIndex;
    } else if (ch === "'") {
      const { nextIndex } = readQuotedSegment(sql, i, "'");
      tokens.push({ type: "string" });
      i = nextIndex;
    } else if (ch === '"' || ch === "`") {
      const { value, nextIndex } = readQuotedSegment(sql, i, ch);
      tokens.push({ type: "ident", value });
      i = nextIndex;
    } else if (ch === "[") {
      i += 1;
      const start = i;
      while (i < n && sql[i] !== "]") i += 1;
      tokens.push({ type: "ident", value: sql.slice(start, i) });
      if (i < n) i += 1;
    } else if (/[A-Za-z_\x80-\uffff]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$\x80-\uffff]/.test(sql[i])) i += 1;
      const value = sql.slice(start, i);
      tokens.push({ type: "word", value, upper: value.toUpperCase() });
    } else if (ch === "(" || ch === ")" || ch === "," || ch === ";" || ch === ".") {
      tokens.push({ type: "punct", value: ch });
      i += 1;
    } else {
      tokens.push({ type: "other", value: ch });
      i += 1;
    }
  }
  return tokens;
}

function findMatchingParen(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === "punct" && t.value === "(") depth += 1;
    else if (t.type === "punct" && t.value === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function cteBodyReferencesTable(bodyTokens, targetLower) {
  const stack = [{ inFrom: false, expectTable: false }];

  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    const frame = stack[stack.length - 1];

    if (t.type === "punct" && t.value === "(") {
      const next = bodyTokens[i + 1];
      const isSubquery =
        next?.type === "word" && (next.upper === "SELECT" || next.upper === "VALUES" || next.upper === "WITH");
      if (frame.inFrom && frame.expectTable && !isSubquery) {
        frame.expectTable = false;
        stack.push({ inFrom: true, expectTable: true });
      } else {
        if (frame.inFrom && frame.expectTable) frame.expectTable = false;
        stack.push({ inFrom: false, expectTable: false });
      }
      continue;
    }

    if (t.type === "punct" && t.value === ")") {
      if (stack.length > 1) stack.pop();
      continue;
    }

    if (t.type === "word") {
      if (t.upper === "FROM") {
        frame.inFrom = true;
        frame.expectTable = true;
        continue;
      }
      if (frame.inFrom && t.upper === "JOIN") {
        frame.expectTable = true;
        continue;
      }
      if (frame.inFrom && FROM_TERMINATORS.has(t.upper)) {
        frame.inFrom = false;
        frame.expectTable = false;
        continue;
      }
    }

    if (frame.inFrom && t.type === "punct" && t.value === ",") {
      frame.expectTable = true;
      continue;
    }

    if (frame.inFrom && frame.expectTable && (t.type === "word" || t.type === "ident")) {
      const next = bodyTokens[i + 1];
      if (next?.type === "punct" && next.value === ".") {
        i += 1; // Skip schema qualifier and '.' so the table name itself is checked next.
        continue;
      }
      if (t.value.toLowerCase() === targetLower) return true;
      frame.expectTable = false;
    }
  }

  return false;
}

function assertNoRecursiveCtes(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== "word" || t.upper !== "WITH") continue;

    let idx = i + 1;
    if (tokens[idx]?.type === "word" && tokens[idx].upper === "RECURSIVE") {
      throw new Error("Recursive CTEs (WITH RECURSIVE) are not allowed");
    }

    while (idx < tokens.length) {
      const nameTok = tokens[idx];
      if (!nameTok || (nameTok.type !== "word" && nameTok.type !== "ident")) break;
      const cteNameLower = nameTok.value.toLowerCase();
      idx += 1;

      // Optional column list: cte_name(col1, col2)
      if (tokens[idx]?.type === "punct" && tokens[idx].value === "(") {
        const closeCols = findMatchingParen(tokens, idx);
        if (closeCols === -1) break;
        idx = closeCols + 1;
      }

      if (!(tokens[idx]?.type === "word" && tokens[idx].upper === "AS")) break;
      idx += 1;

      // Optional [NOT] MATERIALIZED
      if (tokens[idx]?.type === "word" && tokens[idx].upper === "NOT") idx += 1;
      if (tokens[idx]?.type === "word" && tokens[idx].upper === "MATERIALIZED") idx += 1;

      if (!(tokens[idx]?.type === "punct" && tokens[idx].value === "(")) break;
      const closeBody = findMatchingParen(tokens, idx);
      if (closeBody === -1) break;

      const bodyTokens = tokens.slice(idx + 1, closeBody);
      if (cteBodyReferencesTable(bodyTokens, cteNameLower)) {
        throw new Error(`Recursive CTEs (self-referencing CTE "${nameTok.value}") are not allowed`);
      }

      idx = closeBody + 1;
      if (tokens[idx]?.type === "punct" && tokens[idx].value === ",") {
        idx += 1;
        continue;
      }
      break;
    }
  }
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

  const tokens = tokenizeSql(clean);
  if (tokens.length > 0 && tokens[tokens.length - 1].type === "punct" && tokens[tokens.length - 1].value === ";") {
    tokens.pop();
  }
  if (tokens.some((t) => t.type === "punct" && t.value === ";")) {
    throw new Error("Multi-statement SQL is not allowed");
  }

  const first = tokens[0];
  const second = tokens[1];
  const isAllowedLead =
    first?.type === "word" &&
    (first.upper === "SELECT" ||
      first.upper === "WITH" ||
      first.upper === "EXPLAIN" ||
      (first.upper === "PRAGMA" && second?.type === "word" && second.upper === "TABLE_INFO"));
  if (!isAllowedLead) {
    throw new Error("Only read-only SQL (SELECT / WITH / EXPLAIN / PRAGMA table_info) is allowed");
  }

  assertNoRecursiveCtes(tokens);

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (
      (t.type === "word" || t.type === "ident") &&
      next.type === "punct" &&
      next.value === "(" &&
      BLOCKED_SQL_FUNCTIONS.has(t.value.toLowerCase())
    ) {
      throw new Error(
        "Unbounded blob or string generators (zeroblob / randomblob / printf / format) are not allowed",
      );
    }
  }

  validateSqlParams(params, maxSqlLength, maxParams);
  return clean;
}

function normalizeSqlParams(params) {
  return params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : p));
}

function disableDangerousSqlFunctions(db) {
  for (const fn of BLOCKED_SQL_FUNCTIONS) {
    db.function(fn, { varargs: true }, () => {
      throw new Error(`SQL function ${fn}() is not allowed in read-only SQL`);
    });
  }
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
      disableDangerousSqlFunctions(db);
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
