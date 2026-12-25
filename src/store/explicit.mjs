/**
 * Explicit (pinned) memory storage, listing, soft-deletion (forgetting),
 * and FTS5 / literal-fallback search backed by `explicit_memories`.
 *
 * Parameter convention: every exported function in this module accepts an
 * already-open SQLite `DatabaseSync` handle (`db`). Path-opening wrappers
 * (`saveExplicit`, `listExplicit`, `forgetExplicit`, `recentForgotten`) live
 * in `src/store/index.mjs`.
 */

import crypto from "node:crypto";

import { buildProjectFilterSql, compileProjectMatcher } from "../config.mjs";
import {
  buildSafeFtsQuery,
  escapeSqlLike,
  extractQueryTerms,
  formatFtsTerms,
  hasSymbolBearingTerms,
  isStopwordOnlyQuery,
  parseTimeBoundMs,
  sanitizeSingleLine,
  segmentForFts,
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";
import {
  LITERAL_FALLBACK_SCAN_LIMIT,
  buildLiteralMatchClause,
  hasTable,
  queryWithProjectFilter,
  runTwoPhaseLiteralFallback,
} from "./query-helpers.mjs";
import { runImmediateTx } from "./schema.mjs";

const EXPLICIT_COL_NAMES = [
  "id",
  "content",
  "category",
  "project",
  "source",
  "status",
  "created_at",
  "created_at_ms",
  "updated_at",
  "updated_at_ms",
  "forgotten_at",
  "forgotten_at_ms",
];

const EXPLICIT_COLS = EXPLICIT_COL_NAMES.join(", ");

function explicitCols(alias = "") {
  return alias ? EXPLICIT_COL_NAMES.map((col) => `${alias}.${col}`).join(", ") : EXPLICIT_COLS;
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

function formatExplicitSearchHit(r) {
  return {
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
  };
}

/** Persist a new active explicit memory and index it in `explicit_memories_fts` (`db` handle). */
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

/** List explicit memories filtered by status/category/project (`db` handle). */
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

/** List recently soft-deleted explicit memories (`db` handle). */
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

function findActiveExplicitMemoriesToForget(db, { cleanId, cleanQuery, cleanCategory, cleanProject }) {
  if (cleanId) {
    const row = db.prepare(
      `SELECT ${EXPLICIT_COLS} FROM explicit_memories WHERE id = ? AND status = 'active'`,
    ).get(cleanId);
    return row ? [row] : [];
  }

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
  const likeRows = db.prepare(
    `SELECT ${explicitCols("e")} FROM explicit_memories e
     WHERE ${extraWhere.join(" AND ")} AND LOWER(e.content) LIKE ? ESCAPE '\\'
     ORDER BY e.updated_at_ms DESC, e.id DESC`,
  ).all(...extraParams, likePattern);
  if (likeRows.length > 0) return likeRows;

  const ftsExpr = buildSafeFtsQuery(cleanQuery, { mode: "and" }) || buildSafeFtsQuery(cleanQuery, { mode: "or" });
  if (!ftsExpr) return [];
  return db.prepare(
    `SELECT ${explicitCols("e")}
     FROM explicit_memories_fts f
     JOIN explicit_memories e ON e.id = f.memory_id
     WHERE explicit_memories_fts MATCH ? AND ${extraWhere.join(" AND ")}
     ORDER BY bm25(explicit_memories_fts) ASC, e.updated_at_ms DESC`,
  ).all(ftsExpr, ...extraParams);
}

function markExplicitMemoriesForgotten(db, matchedRows, ts) {
  if (matchedRows.length === 0) return;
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

/** Soft-delete matching active explicit memories by id or query (`db` handle). */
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
    matchedRows = findActiveExplicitMemoriesToForget(db, { cleanId, cleanQuery, cleanCategory, cleanProject });
    markExplicitMemoriesForgotten(db, matchedRows, ts);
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

function buildExplicitSearchWhere({ since, until, project = null, allowAncestor = false }) {
  const where = ["e.status = 'active'"];
  const params = [];
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (sinceMs !== null) { where.push("e.updated_at_ms >= ?"); params.push(sinceMs); }
  if (untilMs !== null) { where.push("e.updated_at_ms <= ?"); params.push(untilMs); }
  const projectSql = buildProjectFilterSql("e.project", project, { allowAncestor });
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  return { where, params };
}

function runExplicitRecentQuery(db, { where, params, safeLimit, isExcluded }) {
  const baseSql = `SELECT ${explicitCols("e")}, 0 AS rank
     FROM explicit_memories e
     WHERE ${where.join(" AND ")}
     ORDER BY e.updated_at_ms DESC, e.id DESC`;
  return queryWithProjectFilter(db, baseSql, params, safeLimit, isExcluded);
}

function runExplicitFtsQuery(db, ftsExpr, { where, params, safeLimit, isExcluded }) {
  const baseSql = `SELECT ${explicitCols("e")}, bm25(explicit_memories_fts) AS rank
     FROM explicit_memories_fts
     JOIN explicit_memories e ON e.id = explicit_memories_fts.memory_id
     WHERE explicit_memories_fts MATCH ? AND ${where.join(" AND ")}
     ORDER BY rank ASC, e.updated_at_ms DESC`;
  return queryWithProjectFilter(db, baseSql, [ftsExpr, ...params], safeLimit, isExcluded);
}

function runExplicitLiteralPhase(db, literalTerms, { where, params, safeLimit, isExcluded }) {
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, [
    "content",
    "category",
    "project",
  ]);
  const baseSql = `WITH recent_window AS (
       SELECT ${explicitCols("e")}
       FROM explicit_memories e
       WHERE ${where.join(" AND ")}
       ORDER BY e.updated_at_ms DESC, e.id DESC LIMIT ?
     )
     SELECT *, 0 AS rank FROM recent_window
     WHERE ${litClause}
     ORDER BY updated_at_ms DESC, id DESC`;
  return queryWithProjectFilter(db, baseSql, [...params, LITERAL_FALLBACK_SCAN_LIMIT, ...litParams], safeLimit, isExcluded);
}

/** Search active explicit memories via FTS5, literal fallback, or recency (`db` handle). */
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
  const searchOpts = {
    ...buildExplicitSearchWhere({ since, until, project, allowAncestor }),
    safeLimit,
    isExcluded,
  };

  let rows;
  if (rawFts) {
    const ftsExpr = String(query || "").trim();
    rows = ftsExpr ? runExplicitFtsQuery(db, ftsExpr, searchOpts) : runExplicitRecentQuery(db, searchOpts);
  } else {
    const cleanQuery = sanitizeSingleLine(query);
    if (!cleanQuery) {
      rows = runExplicitRecentQuery(db, searchOpts);
    } else if (isStopwordOnlyQuery(cleanQuery)) {
      rows = [];
    } else {
      const literalTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
      const terms = extractQueryTerms(cleanQuery);
      if (terms.length === 0 || hasSymbolBearingTerms(terms)) {
        rows = runTwoPhaseLiteralFallback(cleanQuery, literalTerms, safeLimit, (phaseTerms) =>
          runExplicitLiteralPhase(db, phaseTerms, searchOpts),
        );
      } else {
        rows = runExplicitFtsQuery(db, formatFtsTerms(terms, "or"), searchOpts);
      }
    }
  }

  return rows.map(formatExplicitSearchHit);
}
