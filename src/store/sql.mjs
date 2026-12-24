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

export function runSqlInWorker({ dbPath, statement, params, maxRows, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let workerTmpDir = null;
    const child = fork(SQL_WORKER_PATH, [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });

    const cleanupTmpDir = () => {
      if (!workerTmpDir) return;
      try { fs.rmSync(workerTmpDir, { recursive: true, force: true }); } catch {}
      workerTmpDir = null;
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error(`SQL query timed out after ${timeoutMs}ms`));
      try { child.kill("SIGKILL"); } catch {}
      cleanupTmpDir();
    }, timeoutMs);

    child.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "tmpDir") { workerTmpDir = msg.path; return; }
      if (msg.type === "result") finish(resolve, msg.result);
      else if (msg.type === "error") finish(reject, new Error(msg.message || "SQL query failed"));
    });
    child.on("error", (err) => { cleanupTmpDir(); finish(reject, err); });
    child.on("exit", (code, signal) => {
      cleanupTmpDir();
      if (!settled) finish(reject, new Error(`SQL worker exited unexpectedly (code=${code}, signal=${signal})`));
    });
    child.send({ dbPath, statement, params, maxRows, maxBytes });
  });
}
