/**
 * Bounded synchronous read-only SQLite query execution.
 */

import { BLOCKED_SQL_FUNCTIONS, SQL_LIMITS, validateReadonlySql } from "./sql-guard.mjs";
import { withReadonlyDb } from "./sqlite.mjs";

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
