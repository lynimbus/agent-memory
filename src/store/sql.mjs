/**
 * Read-only SQL validation, bounded synchronous execution, and isolated worker execution.
 */

import { fork } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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

const MAX_FTS_CANDIDATES = 10_000;
const FTS_AUX_FUNCTIONS = new Set(["bm25", "snippet", "highlight"]);

// Columns that are system identifiers, foreign keys, timestamps, or enums and never
// hold user-authored <private> blocks. Leaving them unwrapped in TEMP VIEWs preserves
// SQLite B-tree index pushdown for WHERE/JOIN/ORDER BY predicates.
const INDEX_SAFE_UNREDACTED_COLUMNS = new Set([
  "id",
  "uuid",
  "session_id",
  "memory_id",
  "turn_index",
  "source",
  "role",
  "model",
  "project",
  "project_path",
  "status",
  "visibility",
  "is_meta",
  "created_at",
  "created_at_ms",
  "updated_at",
  "updated_at_ms",
  "started_at",
  "ended_at",
  "timestamp",
  "forgotten_at",
  "forgotten_at_ms",
  "message_count",
  "last_user_at_ms",
]);

const NUMERIC_OR_BLOB_TYPE_RE = /^(?:INT|INTEGER|TINYINT|SMALLINT|MEDIUMINT|BIGINT|UNSIGNED|REAL|DOUBLE|FLOAT|NUMERIC|DECIMAL|BOOLEAN|BOOL|BLOB)\b/i;

function tokenizeSql(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  let nextParamIdx = 0;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    // Line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      continue;
    }
    // Blob literal: x'...' or X'...'
    if ((ch === "x" || ch === "X") && next === "'") {
      const end = skipQuotedSegment(sql, i + 1, "'");
      tokens.push({ type: "blob", raw: sql.slice(i, end) });
      i = end;
      continue;
    }
    // Single-quoted string literal
    if (ch === "'") {
      const end = skipQuotedSegment(sql, i, "'");
      const rawInner = sql.slice(i + 1, end > i + 1 && sql[end - 1] === "'" ? end - 1 : end);
      tokens.push({ type: "string", value: rawInner.replace(/''/g, "'") });
      i = end;
      continue;
    }
    // Double-quoted or backtick-quoted identifier
    if (ch === '"' || ch === "`") {
      const end = skipQuotedSegment(sql, i, ch);
      const rawInner = sql.slice(i + 1, end > i + 1 && sql[end - 1] === ch ? end - 1 : end);
      const unescaped = ch === '"' ? rawInner.replace(/""/g, '"') : rawInner.replace(/``/g, "`");
      tokens.push({ type: "ident", value: unescaped, lower: unescaped.toLowerCase(), quoted: true });
      i = end;
      continue;
    }
    // Bracket-quoted identifier
    if (ch === "[") {
      const closeIdx = sql.indexOf("]", i + 1);
      const end = closeIdx === -1 ? n : closeIdx + 1;
      const inner = sql.slice(i + 1, closeIdx === -1 ? n : closeIdx);
      tokens.push({ type: "ident", value: inner, lower: inner.toLowerCase(), quoted: true });
      i = end;
      continue;
    }
    // Positional / numbered parameter (? or ?N)
    if (ch === "?") {
      let j = i + 1;
      while (j < n && sql[j] >= "0" && sql[j] <= "9") j += 1;
      let paramIndex;
      if (j > i + 1) {
        paramIndex = Number(sql.slice(i + 1, j)) - 1;
        nextParamIdx = Math.max(nextParamIdx, paramIndex + 1);
      } else {
        paramIndex = nextParamIdx;
        nextParamIdx += 1;
      }
      tokens.push({ type: "param", index: paramIndex });
      i = j;
      continue;
    }
    // Named parameter (:name, @name, $name)
    if ((ch === ":" || ch === "@" || ch === "$") && next && /[a-zA-Z_0-9]/.test(next)) {
      let j = i + 1;
      while (j < n && /[a-zA-Z0-9_$:]/.test(sql[j])) j += 1;
      tokens.push({ type: "named_param", raw: sql.slice(i, j) });
      i = j;
      continue;
    }
    // Number
    if ((ch >= "0" && ch <= "9") || (ch === "." && next >= "0" && next <= "9")) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXeE.+_-]/.test(sql[j])) {
        if ((sql[j] === "+" || sql[j] === "-") && sql[j - 1] !== "e" && sql[j - 1] !== "E") break;
        j += 1;
      }
      tokens.push({ type: "number", raw: sql.slice(i, j) });
      i = j;
      continue;
    }
    // Unquoted identifier or keyword
    if (/[a-zA-Z_\x80-\uffff]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[a-zA-Z0-9_$\x80-\uffff]/.test(sql[j])) j += 1;
      const value = sql.slice(i, j);
      tokens.push({ type: "ident", value, lower: value.toLowerCase(), quoted: false });
      i = j;
      continue;
    }
    // Two-character operators
    if (
      (ch === "!" && next === "=") ||
      (ch === "<" && (next === ">" || next === "=")) ||
      (ch === ">" && next === "=") ||
      (ch === "|" && next === "|")
    ) {
      tokens.push({ type: "punct", value: ch + next });
      i += 2;
      continue;
    }
    tokens.push({ type: "punct", value: ch });
    i += 1;
  }

  return tokens;
}

function parseFts5Info(ddl) {
  const isFts5 = /\bUSING\s+fts5\s*\(/i.test(ddl);
  if (!isFts5) return { isFts5: false, isContentless: false, contentTable: null, tokenize: null, unindexedCols: new Set() };

  const contentMatch = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)"|([a-zA-Z_][a-zA-Z0-9_]*))/i.exec(ddl);
  let isContentless = false;
  let contentTable = null;
  if (contentMatch) {
    const target = (contentMatch[1] ?? contentMatch[2] ?? contentMatch[3] ?? "").trim();
    if (!target) isContentless = true;
    else contentTable = target;
  }

  const tokMatch = /\btokenize\s*=\s*(?:'((?:''|[^'])*)'|"((?:""|[^"])*)"|([a-zA-Z0-9_]+))/i.exec(ddl);
  const tokenize = tokMatch ? (tokMatch[1]?.replace(/''/g, "'") ?? tokMatch[2]?.replace(/""/g, '"') ?? tokMatch[3] ?? null) : null;

  const unindexedCols = new Set();
  const unindexedRe = /(?:^|[(,])\s*(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-zA-Z_][a-zA-Z0-9_]*))\s+UNINDEXED\b/gi;
  let m;
  while ((m = unindexedRe.exec(ddl)) !== null) {
    const name = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim().toLowerCase();
    if (name) unindexedCols.add(name);
  }

  return { isFts5: true, isContentless, contentTable, tokenize, unindexedCols };
}

function getMainTableColumns(db, tableName) {
  return db.prepare(`PRAGMA main.table_info(${quoteSqlIdent(tableName)})`).all();
}

function shouldRedactViewColumn(col) {
  if (Number(col.pk) > 0) return false;
  const lower = col.name.toLowerCase();
  if (INDEX_SAFE_UNREDACTED_COLUMNS.has(lower)) return false;
  const type = String(col.type || "").trim();
  if (type && NUMERIC_OR_BLOB_TYPE_RE.test(type)) return false;
  return true;
}

function ftsQueryHasUnsafeNegation(queryStr) {
  // Strip double-quoted phrase literals before scanning for FTS5 NOT or ^ operators.
  const withoutPhrases = String(queryStr ?? "").replace(/"(?:""|[^"])*"/g, " ");
  return /\bNOT\b/.test(withoutPhrases) || /\^/.test(withoutPhrases);
}

function inspectDatabaseSchema(db) {
  const masterRows = db
    .prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_master WHERE sql IS NOT NULL")
    .all();

  const virtualTables = [];
  const virtualTablesByLower = new Map();
  const shadowTableNamesLower = new Set();

  for (const entry of masterRows) {
    if (entry.type === "table" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(entry.sql)) {
      const ftsInfo = parseFts5Info(entry.sql);
      const lower = entry.name.toLowerCase();
      const vtEntry = { ...entry, lower, ftsInfo };
      virtualTables.push(vtEntry);
      virtualTablesByLower.set(lower, vtEntry);
      for (const suffix of VIRTUAL_TABLE_SHADOW_SUFFIXES) {
        shadowTableNamesLower.add(`${lower}${suffix}`);
      }
    }
  }

  const regularTables = [];
  const regularTablesByLower = new Map();
  const shadowTables = [];
  const views = [];
  const allMainObjectNamesLower = new Set([
    "sqlite_master",
    "sqlite_schema",
    "sqlite_temp_master",
    "sqlite_temp_schema",
  ]);

  for (const entry of masterRows) {
    const nameLower = entry.name.toLowerCase();
    const tblLower = String(entry.tbl_name || "").toLowerCase();
    allMainObjectNamesLower.add(nameLower);
    if (nameLower.startsWith("sqlite_") || tblLower.startsWith("sqlite_")) continue;

    if (entry.type === "table") {
      if (virtualTablesByLower.has(nameLower)) continue;
      if (shadowTableNamesLower.has(nameLower)) {
        shadowTables.push(entry);
        continue;
      }
      regularTables.push(entry);
      regularTablesByLower.set(nameLower, entry);
    } else if (entry.type === "view") {
      views.push(entry);
    }
  }

  // Fail closed if any virtual table cannot be safely privacy-filtered.
  for (const vt of virtualTables) {
    if (!vt.ftsInfo.isFts5) {
      throw new Error(`Unsupported virtual table '${vt.name}' cannot be privacy-filtered`);
    }
    if (vt.ftsInfo.isContentless) {
      throw new Error(`Contentless FTS5 table '${vt.name}' cannot be privacy-filtered`);
    }
    if (vt.ftsInfo.contentTable && !regularTablesByLower.has(vt.ftsInfo.contentTable.toLowerCase())) {
      throw new Error(
        `External-content FTS5 table '${vt.name}' references missing table '${vt.ftsInfo.contentTable}'`,
      );
    }
  }

  return {
    regularTables,
    regularTablesByLower,
    virtualTables,
    virtualTablesByLower,
    shadowTables,
    shadowTableNamesLower,
    views,
    allMainObjectNamesLower,
  };
}

function validatePrivacySqlTokens(tokens, schema) {
  const referencedVts = new Set();
  let usesMatchOrFtsAux = false;
  const tableContextBefore = new Set(["from", "join", "pragma"]);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "ident") continue;

    // 1. Block internal helper prefix (__am_) so callers cannot probe privacy functions.
    if (tok.lower.startsWith("__am_")) {
      throw new Error(`Access to internal identifier '${tok.value}' is not allowed under privacy filtering`);
    }

    // 2. Block direct access to FTS shadow tables (e.g. messages_fts_data).
    if (schema.shadowTableNamesLower.has(tok.lower)) {
      throw new Error(`Direct access to internal FTS shadow table '${tok.value}' is not allowed under privacy filtering`);
    }

    // 3. Block schema-qualified access via main.<obj> or temp.<obj> that would bypass TEMP VIEWs.
    if (
      (tok.lower === "main" || tok.lower === "temp") &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.type === "ident"
    ) {
      const targetLower = tokens[i + 2].lower;
      const prev = tokens[i - 1];
      const inTablePosition =
        (prev?.type === "ident" && !prev.quoted && tableContextBefore.has(prev.lower)) ||
        (prev?.type === "punct" && (prev.value === "," || prev.value === "("));
      if (
        inTablePosition ||
        targetLower === "table_info" ||
        schema.allMainObjectNamesLower.has(targetLower)
      ) {
        throw new Error(
          `Schema-qualified access to '${tok.value}.${tokens[i + 2].value}' is not allowed under privacy filtering`,
        );
      }
    }

    // 4. Track referenced virtual tables and FTS5 search operators/functions.
    if (schema.virtualTablesByLower.has(tok.lower)) {
      referencedVts.add(tok.lower);
      if (tokens[i + 1]?.type === "punct" && tokens[i + 1]?.value === "(") {
        usesMatchOrFtsAux = true;
      }
    }
    if (!tok.quoted && tok.lower === "match") {
      usesMatchOrFtsAux = true;
    }
    if (!tok.quoted && FTS_AUX_FUNCTIONS.has(tok.lower) && tokens[i + 1]?.type === "punct" && tokens[i + 1]?.value === "(") {
      usesMatchOrFtsAux = true;
    }
  }

  return { referencedVts, usesMatchOrFtsAux };
}

function resolveLiteralOrParam(tok, boundParams) {
  if (!tok) return { ok: false };
  if (tok.type === "string") return { ok: true, value: tok.value };
  if (tok.type === "param") {
    if (tok.index < 0 || tok.index >= boundParams.length) return { ok: false };
    const val = boundParams[tok.index];
    if (val === null || val === undefined) return { ok: false };
    return { ok: true, value: String(val) };
  }
  return { ok: false };
}

function extractFtsMatchSpecs(tokens, boundParams, vt, vtColNamesLower) {
  const specs = [];
  const aliases = new Set([vt.lower]);

  // Collect table aliases for this virtual table (FROM vt [AS] alias / JOIN vt [AS] alias).
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "ident" || tok.lower !== vt.lower) continue;
    const prev = tokens[i - 1];
    const isTablePos =
      (prev?.type === "ident" && !prev.quoted && (prev.lower === "from" || prev.lower === "join")) ||
      (prev?.type === "punct" && (prev.value === "," || prev.value === "("));
    if (!isTablePos) continue;

    let aliasIdx = i + 1;
    if (tokens[aliasIdx]?.type === "ident" && !tokens[aliasIdx].quoted && tokens[aliasIdx].lower === "as") {
      aliasIdx += 1;
    }
    const candidate = tokens[aliasIdx];
    if (
      candidate?.type === "ident" &&
      !new Set(["where", "join", "inner", "left", "right", "cross", "on", "using", "group", "order", "limit", "union", "intersect", "except"]).has(candidate.lower)
    ) {
      aliases.add(candidate.lower);
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // Pattern 1: <lhs> MATCH <rhs>
    if (tok.type === "ident" && !tok.quoted && tok.lower === "match") {
      const rhs = resolveLiteralOrParam(tokens[i + 1], boundParams);
      if (!rhs.ok) {
        throw new Error("Dynamic FTS5 MATCH expressions are not supported under privacy filtering");
      }
      const lhs = tokens[i - 1];
      let columnName = null;
      if (lhs?.type === "ident") {
        if (aliases.has(lhs.lower)) {
          columnName = null;
        } else if (vtColNamesLower.has(lhs.lower)) {
          // Verify qualifier if written as alias.col
          const dot = tokens[i - 2];
          const qual = tokens[i - 3];
          if (dot?.type === "punct" && dot.value === "." && qual?.type === "ident" && !aliases.has(qual.lower)) {
            continue;
          }
          columnName = lhs.value;
        } else {
          continue;
        }
      }
      specs.push({ columnName, query: rhs.value });
      continue;
    }

    // Pattern 2: Table-valued function syntax vt('query') or vt(?)
    if (tok.type === "ident" && tok.lower === vt.lower && tokens[i + 1]?.type === "punct" && tokens[i + 1]?.value === "(") {
      const arg = resolveLiteralOrParam(tokens[i + 2], boundParams);
      if (!arg.ok || tokens[i + 3]?.type !== "punct" || tokens[i + 3]?.value !== ")") {
        throw new Error(`Dynamic FTS5 table-valued call on '${vt.name}' is not supported under privacy filtering`);
      }
      specs.push({ columnName: null, query: arg.value });
    }
  }

  return specs;
}

function buildExcludedPredicateSql(alias, cols, { sessionsMeta, memoriesMeta, fnExcl }) {
  const clauses = [];
  const projCols = cols.filter((c) => {
    const l = c.name.toLowerCase();
    return l === "project" || l === "project_path";
  });
  for (const col of projCols) {
    clauses.push(`${fnExcl}(${alias}.${quoteSqlIdent(col.name)}) = 0`);
  }

  const sessionIdCol = cols.find((c) => c.name.toLowerCase() === "session_id")?.name ?? null;
  if (sessionIdCol && sessionsMeta && sessionsMeta.idCol && sessionsMeta.projCols.length > 0) {
    const exclChecks = sessionsMeta.projCols
      .map((pc) => `${fnExcl}(__am_s.${quoteSqlIdent(pc)}) = 1`)
      .join(" OR ");
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM main.${quoteSqlIdent(sessionsMeta.name)} __am_s WHERE __am_s.${quoteSqlIdent(sessionsMeta.idCol)} = ${alias}.${quoteSqlIdent(sessionIdCol)} AND (${exclChecks}))`,
    );
  }

  const memoryIdCol = cols.find((c) => c.name.toLowerCase() === "memory_id")?.name ?? null;
  if (memoryIdCol && memoriesMeta && memoriesMeta.idCol && memoriesMeta.projCols.length > 0) {
    const exclChecks = memoriesMeta.projCols
      .map((pc) => `${fnExcl}(__am_em.${quoteSqlIdent(pc)}) = 1`)
      .join(" OR ");
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM main.${quoteSqlIdent(memoriesMeta.name)} __am_em WHERE __am_em.${quoteSqlIdent(memoriesMeta.idCol)} = ${alias}.${quoteSqlIdent(memoryIdCol)} AND (${exclChecks}))`,
    );
  }

  return clauses;
}

function buildSelectExprForColumn(col, { alias, tableLower, colsByLower, sessionsMeta, stripPrivateTags, fnStrip, fnRedactSearch }) {
  const qCol = `${alias}.${quoteSqlIdent(col.name)}`;
  if (!stripPrivateTags || !shouldRedactViewColumn(col)) {
    return `${qCol} AS ${quoteSqlIdent(col.name)}`;
  }

  const lower = col.name.toLowerCase();
  if (lower === "search_text") {
    const contentCol = colsByLower.get("content")?.name ?? colsByLower.get("text")?.name ?? null;
    const contentExpr = contentCol ? `${alias}.${quoteSqlIdent(contentCol)}` : "NULL";
    const sessionIdCol = colsByLower.get("session_id")?.name ?? null;
    const titleSubquery =
      tableLower === "messages" && sessionIdCol && sessionsMeta && sessionsMeta.idCol && sessionsMeta.titleCol
        ? `(SELECT __am_st.${quoteSqlIdent(sessionsMeta.titleCol)} FROM main.${quoteSqlIdent(sessionsMeta.name)} __am_st WHERE __am_st.${quoteSqlIdent(sessionsMeta.idCol)} = ${alias}.${quoteSqlIdent(sessionIdCol)})`
        : "NULL";
    return `${fnRedactSearch}(${qCol}, ${contentExpr}, ${titleSubquery}) AS ${quoteSqlIdent(col.name)}`;
  }

  return `${fnStrip}(${qCol}) AS ${quoteSqlIdent(col.name)}`;
}

function createTempFtsView(db, vt, { schema, sessionsMeta, memoriesMeta, hasExcluded, stripPrivateTags, fnExcl, fnStrip, fnRedactSearch }) {
  const vtCols = getMainTableColumns(db, vt.name);
  if (vtCols.length === 0) return;

  if (vt.ftsInfo.contentTable) {
    const backing = schema.regularTablesByLower.get(vt.ftsInfo.contentTable.toLowerCase());
    const backingCols = getMainTableColumns(db, backing.name);
    const backingColsByLower = new Map(backingCols.map((c) => [c.name.toLowerCase(), c]));
    const selectList = vtCols
      .map((col) => {
        const backingCol = backingColsByLower.get(col.name.toLowerCase()) || col;
        return buildSelectExprForColumn(backingCol, {
          alias: "__am_t",
          tableLower: backing.name.toLowerCase(),
          colsByLower: backingColsByLower,
          sessionsMeta,
          stripPrivateTags,
          fnStrip,
          fnRedactSearch,
        });
      })
      .join(", ");
    const whereClauses = hasExcluded
      ? buildExcludedPredicateSql("__am_t", backingCols, { sessionsMeta, memoriesMeta, fnExcl })
      : [];
    const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    db.exec(`CREATE TEMP VIEW ${quoteSqlIdent(vt.name)} AS SELECT ${selectList} FROM main.${quoteSqlIdent(backing.name)} __am_t${whereSql};`);
    return;
  }

  const vtColsByLower = new Map(vtCols.map((c) => [c.name.toLowerCase(), c]));
  const selectList = vtCols
    .map((col) =>
      buildSelectExprForColumn(col, {
        alias: "__am_t",
        tableLower: vt.lower,
        colsByLower: vtColsByLower,
        sessionsMeta,
        stripPrivateTags,
        fnStrip,
        fnRedactSearch,
      }),
    )
    .join(", ");
  const whereClauses = hasExcluded
    ? buildExcludedPredicateSql("__am_t", vtCols, { sessionsMeta, memoriesMeta, fnExcl })
    : [];
  if (hasExcluded && vt.lower === "messages_fts" && schema.regularTablesByLower.has("messages") && sessionsMeta?.idCol && sessionsMeta.projCols.length > 0) {
    const exclChecks = sessionsMeta.projCols
      .map((pc) => `${fnExcl}(__am_s.${quoteSqlIdent(pc)}) = 1`)
      .join(" OR ");
    whereClauses.push(
      `NOT EXISTS (SELECT 1 FROM main."messages" __am_m JOIN main.${quoteSqlIdent(sessionsMeta.name)} __am_s ON __am_s.${quoteSqlIdent(sessionsMeta.idCol)} = __am_m."session_id" WHERE __am_m.rowid = __am_t.rowid AND (${exclChecks}))`,
    );
  }
  const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(" AND ")}` : "";
  db.exec(`CREATE TEMP VIEW ${quoteSqlIdent(vt.name)} AS SELECT ${selectList} FROM main.${quoteSqlIdent(vt.name)} __am_t${whereSql};`);
}

function materializeCandidateTempFts(
  db,
  vt,
  matchSpecs,
  { schema, sessionsMeta, memoriesMeta, hasExcluded, stripPrivateTags, fnExcl, fnStrip, fnRedactSearch },
) {
  if (matchSpecs.length === 0) {
    throw new Error(`FTS5 query on '${vt.name}' must use a static MATCH expression under privacy filtering`);
  }
  if (stripPrivateTags) {
    for (const spec of matchSpecs) {
      if (ftsQueryHasUnsafeNegation(spec.query)) {
        throw new Error(
          `FTS5 NOT and ^ operators on '${vt.name}' are not supported when privacy.stripPrivateTags is enabled`,
        );
      }
    }
  }

  const candidateRowids = new Set();
  for (const spec of matchSpecs) {
    const lhsSql = spec.columnName
      ? quoteSqlIdent(spec.columnName)
      : quoteSqlIdent(vt.name);
    const stmt = db.prepare(
      `SELECT rowid AS __am_rowid FROM main.${quoteSqlIdent(vt.name)} WHERE ${lhsSql} MATCH ? LIMIT ?`,
    );
    const hits = stmt.all(spec.query, MAX_FTS_CANDIDATES + 1);
    if (hits.length > MAX_FTS_CANDIDATES) {
      throw new Error(
        `FTS5 query on '${vt.name}' matched more than ${MAX_FTS_CANDIDATES} candidate rows; narrow your MATCH query`,
      );
    }
    for (const h of hits) {
      candidateRowids.add(h.__am_rowid);
    }
  }

  const vtCols = getMainTableColumns(db, vt.name);
  if (vtCols.length === 0) return;

  const colDefs = vtCols.map((c) =>
    vt.ftsInfo.unindexedCols.has(c.name.toLowerCase())
      ? `${quoteSqlIdent(c.name)} UNINDEXED`
      : quoteSqlIdent(c.name),
  );
  if (vt.ftsInfo.tokenize) {
    colDefs.push(`tokenize = '${vt.ftsInfo.tokenize.replace(/'/g, "''")}'`);
  }
  db.exec(`CREATE VIRTUAL TABLE temp.${quoteSqlIdent(vt.name)} USING fts5(${colDefs.join(", ")});`);

  if (candidateRowids.size === 0) return;

  const rowidList = [...candidateRowids];
  const insertCols = ["rowid", ...vtCols.map((c) => c.name)];
  const insertStmt = db.prepare(
    `INSERT INTO temp.${quoteSqlIdent(vt.name)} (${insertCols.map(quoteSqlIdent).join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`,
  );

  // Build filtered & redacted candidate SELECT over either external content table or standalone FTS table.
  let sourceTableSql;
  let selectExprs;
  let whereClauses;

  if (vt.ftsInfo.contentTable) {
    const backing = schema.regularTablesByLower.get(vt.ftsInfo.contentTable.toLowerCase());
    const backingCols = getMainTableColumns(db, backing.name);
    const backingColsByLower = new Map(backingCols.map((c) => [c.name.toLowerCase(), c]));
    sourceTableSql = `main.${quoteSqlIdent(backing.name)} __am_t`;
    selectExprs = vtCols.map((col) => {
      const backingCol = backingColsByLower.get(col.name.toLowerCase()) || col;
      return buildSelectExprForColumn(backingCol, {
        alias: "__am_t",
        tableLower: backing.name.toLowerCase(),
        colsByLower: backingColsByLower,
        sessionsMeta,
        stripPrivateTags,
        fnStrip,
        fnRedactSearch,
      });
    });
    whereClauses = hasExcluded
      ? buildExcludedPredicateSql("__am_t", backingCols, { sessionsMeta, memoriesMeta, fnExcl })
      : [];
  } else {
    const vtColsByLower = new Map(vtCols.map((c) => [c.name.toLowerCase(), c]));
    sourceTableSql = `main.${quoteSqlIdent(vt.name)} __am_t`;
    selectExprs = vtCols.map((col) =>
      buildSelectExprForColumn(col, {
        alias: "__am_t",
        tableLower: vt.lower,
        colsByLower: vtColsByLower,
        sessionsMeta,
        stripPrivateTags,
        fnStrip,
        fnRedactSearch,
      }),
    );
    whereClauses = hasExcluded
      ? buildExcludedPredicateSql("__am_t", vtCols, { sessionsMeta, memoriesMeta, fnExcl })
      : [];
    if (hasExcluded && vt.lower === "messages_fts" && schema.regularTablesByLower.has("messages") && sessionsMeta?.idCol && sessionsMeta.projCols.length > 0) {
      const exclChecks = sessionsMeta.projCols
        .map((pc) => `${fnExcl}(__am_s.${quoteSqlIdent(pc)}) = 1`)
        .join(" OR ");
      whereClauses.push(
        `NOT EXISTS (SELECT 1 FROM main."messages" __am_m JOIN main.${quoteSqlIdent(sessionsMeta.name)} __am_s ON __am_s.${quoteSqlIdent(sessionsMeta.idCol)} = __am_m."session_id" WHERE __am_m.rowid = __am_t.rowid AND (${exclChecks}))`,
      );
    }
  }

  const CHUNK_SIZE = 500;
  for (let offset = 0; offset < rowidList.length; offset += CHUNK_SIZE) {
    const chunk = rowidList.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const allWhere = [`__am_t.rowid IN (${placeholders})`, ...whereClauses].join(" AND ");
    const fetchStmt = db.prepare(
      `SELECT __am_t.rowid AS __am_rowid, ${selectExprs.join(", ")} FROM ${sourceTableSql} WHERE ${allWhere}`,
    );
    for (const row of fetchStmt.iterate(...chunk)) {
      const values = [row.__am_rowid];
      for (const col of vtCols) {
        values.push(row[col.name]);
      }
      insertStmt.run(...values);
    }
  }
}

function setupPrivacyViews(db, cleanSql, boundParams, { excludedProjects = [], stripPrivateTags = false } = {}) {
  try {
    const schema = inspectDatabaseSchema(db);
    const tokens = tokenizeSql(cleanSql);
    const { referencedVts, usesMatchOrFtsAux } = validatePrivacySqlTokens(tokens, schema);

    const hasExcluded = excludedProjects.length > 0;
    const isExcluded = hasExcluded ? compileProjectMatcher(excludedProjects) : null;

    // Register deterministic helper functions with unguessable per-query names.
    const nonce = crypto.randomBytes(6).toString("hex");
    const fnExcl = `__am_excl_${nonce}`;
    const fnStrip = `__am_strip_${nonce}`;
    const fnRedactSearch = `__am_rsearch_${nonce}`;

    if (hasExcluded) {
      db.function(fnExcl, { deterministic: true }, (projectVal) => (isExcluded(projectVal) ? 1 : 0));
    }
    if (stripPrivateTags) {
      db.function(fnStrip, { deterministic: true }, (val) => {
        if (typeof val !== "string" || !val.includes("<")) return val;
        return stripPrivateTagBlocks(val);
      });
      db.function(fnRedactSearch, { deterministic: true }, (searchText, content, sessionTitle) => {
        const hasContentTag = typeof content === "string" && content.includes("<");
        const hasTitleTag = typeof sessionTitle === "string" && sessionTitle.includes("<");
        const hasSearchTag = typeof searchText === "string" && searchText.includes("<");
        if (!hasContentTag && !hasTitleTag && !hasSearchTag) return searchText;

        let contentChanged = false;
        let cleanedContent = content;
        if (hasContentTag) {
          cleanedContent = stripPrivateTagBlocks(content);
          contentChanged = cleanedContent !== content;
        }

        let titleChanged = false;
        let cleanedTitle = sessionTitle;
        if (hasTitleTag) {
          cleanedTitle = stripPrivateTagBlocks(sessionTitle);
          titleChanged = cleanedTitle !== sessionTitle;
        }

        if (contentChanged || titleChanged) {
          const bodySeg = segmentForFts(String(cleanedContent ?? ""));
          const titleSeg = titleChanged ? segmentForFts(String(cleanedTitle ?? "")) : "";
          return titleSeg ? (bodySeg ? `${titleSeg} ${bodySeg}` : titleSeg) : bodySeg;
        }
        return hasSearchTag ? stripPrivateTagBlocks(searchText) : searchText;
      });
    }

    // Collect sessions / explicit_memories metadata for FK-based exclusion & title redaction.
    const sessionsTable = schema.regularTablesByLower.get("sessions");
    let sessionsMeta = null;
    if (sessionsTable) {
      const sCols = getMainTableColumns(db, sessionsTable.name);
      sessionsMeta = {
        name: sessionsTable.name,
        idCol: sCols.find((c) => c.name.toLowerCase() === "id")?.name ?? null,
        titleCol: sCols.find((c) => c.name.toLowerCase() === "title")?.name ?? null,
        projCols: sCols
          .filter((c) => {
            const l = c.name.toLowerCase();
            return l === "project" || l === "project_path";
          })
          .map((c) => c.name),
      };
    }

    const memoriesTable = schema.regularTablesByLower.get("explicit_memories");
    let memoriesMeta = null;
    if (memoriesTable) {
      const mCols = getMainTableColumns(db, memoriesTable.name);
      memoriesMeta = {
        name: memoriesTable.name,
        idCol: mCols.find((c) => c.name.toLowerCase() === "id")?.name ?? null,
        projCols: mCols
          .filter((c) => {
            const l = c.name.toLowerCase();
            return l === "project" || l === "project_path";
          })
          .map((c) => c.name),
      };
    }

    // Main DB handle is opened with { readOnly: true }, so main stays strictly read-only
    // while we install TEMP VIEWs / candidate-only TEMP FTS5 tables in RAM.
    db.exec("PRAGMA query_only = OFF;");
    db.exec("PRAGMA temp_store = MEMORY;");

    // 1. Create TEMP VIEWs shadowing every regular table in main (zero row copy).
    for (const table of schema.regularTables) {
      const cols = getMainTableColumns(db, table.name);
      if (cols.length === 0) continue;
      const tableLower = table.name.toLowerCase();
      const colsByLower = new Map(cols.map((c) => [c.name.toLowerCase(), c]));
      const selectList = cols
        .map((col) =>
          buildSelectExprForColumn(col, {
            alias: "__am_t",
            tableLower,
            colsByLower,
            sessionsMeta,
            stripPrivateTags,
            fnStrip,
            fnRedactSearch,
          }),
        )
        .join(", ");
      const whereClauses = hasExcluded
        ? buildExcludedPredicateSql("__am_t", cols, { sessionsMeta, memoriesMeta, fnExcl })
        : [];
      const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(" AND ")}` : "";
      db.exec(
        `CREATE TEMP VIEW ${quoteSqlIdent(table.name)} AS SELECT ${selectList} FROM main.${quoteSqlIdent(table.name)} __am_t${whereSql};`,
      );
    }

    // Determine which virtual tables will be materialized as candidate-only temp FTS5 tables.
    const materializedVtLowers = new Set();
    if (usesMatchOrFtsAux) {
      for (const vt of schema.virtualTables) {
        if (referencedVts.has(vt.lower)) {
          materializedVtLowers.add(vt.lower);
        }
      }
    }

    // 2. Shadow FTS5 internal shadow tables with empty TEMP VIEWs as defense-in-depth
    //    (skip shadow tables owned by virtual tables we are about to materialize in temp).
    for (const shadow of schema.shadowTables) {
      const shadowLower = shadow.name.toLowerCase();
      let ownedByMaterialized = false;
      for (const vtLower of materializedVtLowers) {
        if (VIRTUAL_TABLE_SHADOW_SUFFIXES.some((s) => shadowLower === `${vtLower}${s}`)) {
          ownedByMaterialized = true;
          break;
        }
      }
      if (ownedByMaterialized) continue;
      db.exec(
        `CREATE TEMP VIEW ${quoteSqlIdent(shadow.name)} AS SELECT * FROM main.${quoteSqlIdent(shadow.name)} WHERE 0;`,
      );
    }

    // 3. Handle FTS5 virtual tables: zero-copy TEMP VIEW unless the query runs MATCH/aux on it,
    //    in which case materialize ONLY the matching candidate rowids into a temp FTS5 table.
    for (const vt of schema.virtualTables) {
      if (materializedVtLowers.has(vt.lower)) {
        const vtCols = getMainTableColumns(db, vt.name);
        const vtColNamesLower = new Set(vtCols.map((c) => c.name.toLowerCase()));
        const matchSpecs = extractFtsMatchSpecs(tokens, boundParams, vt, vtColNamesLower);
        materializeCandidateTempFts(db, vt, matchSpecs, {
          schema,
          sessionsMeta,
          memoriesMeta,
          hasExcluded,
          stripPrivateTags,
          fnExcl,
          fnStrip,
          fnRedactSearch,
        });
      } else {
        createTempFtsView(db, vt, {
          schema,
          sessionsMeta,
          memoriesMeta,
          hasExcluded,
          stripPrivateTags,
          fnExcl,
          fnStrip,
          fnRedactSearch,
        });
      }
    }

    // 4. Recreate pre-existing main views in temp so they resolve through our TEMP VIEWs.
    for (const view of schema.views) {
      const viewTokens = tokenizeSql(view.sql);
      validatePrivacySqlTokens(viewTokens, schema);
      const tempViewSql = view.sql.replace(/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?VIEW\b/i, "CREATE TEMP VIEW");
      db.exec(tempViewSql);
    }

    db.exec("PRAGMA query_only = ON;");
  } catch (err) {
    try { db.exec("PRAGMA query_only = ON;"); } catch {}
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

  return withReadonlyDb(
    dbPath,
    (db) => {
      if (needsPrivacyFilter) {
        setupPrivacyViews(db, clean, boundParams, {
          excludedProjects: normalizedExcluded,
          stripPrivateTags: shouldStripPrivate,
        });
      }
      return runReadonlyStatement(db, clean, boundParams, {
        rowCap,
        byteCap,
        stripPrivateTags: shouldStripPrivate,
      });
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
