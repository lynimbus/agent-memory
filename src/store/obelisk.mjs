/**
 * Read-only Obelisk SQLite federation adapter (Pi / Claude / Codex).
 * Centralizes visible-message filtering, silent degradation, and row normalization.
 */

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { buildProjectFilterSql, compileProjectMatcher, matchesProjectFilter, normalizeProjectPath } from "../config.mjs";
import {
  canonicalSessionKey,
  escapeSqlLike,
  extractFtsSubTokens,
  extractQueryTerms,
  formatFtsTerms,
  hasSymbolBearingTerms,
  hasSymbolToken,
  isStopwordOnlyQuery,
  parseTimeBoundMs,
  sanitizeSingleLine,
  stripPrivateTags,
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";
import { resolveSourceFilter } from "./source-filter.mjs";
import {
  buildLiteralMatchClause,
  buildSessionIdFilterSql,
  ftsReachedCandidateCap,
  LITERAL_FALLBACK_SCAN_LIMIT,
  LITERAL_FTS_CANDIDATE_LIMIT,
  mergeFtsPhaseRows,
  normalizeMaxPerSession,
  runFilteredOrLimitedQuery,
  runLiteralFallbackWithSymbols,
  SPARSE_SESSION_ROWID_MSG_CAP,
  SPARSE_SESSION_ROWID_SESSION_CAP,
  withReadonlyDb,
} from "./sqlite.mjs";

export const OBELISK_VISIBLE_MESSAGE_FILTER =
  "m.visibility = 'visible' AND m.is_meta = 0 AND m.text IS NOT NULL AND m.text != ''";

const OBELISK_SEARCH_COLS =
  "m.uuid AS id, m.session_id, m.role, m.text AS content, m.timestamp AS created_at, s.title AS session_title, s.project_path AS project, s.source AS ob_source";

function normalizeObeliskTimeBound(raw, { isEnd = false } = {}) {
  const ms = parseTimeBoundMs(raw, { isEnd });
  return ms === null ? null : new Date(ms).toISOString();
}

export function withObeliskDb(obeliskDbPath, fn, { fallback = null, onError = null, onWarning = null } = {}) {
  if (!obeliskDbPath || !fs.existsSync(obeliskDbPath)) return fallback;
  try {
    return withReadonlyDb(obeliskDbPath, fn);
  } catch (err) {
    // Obelisk is an optional external read-only DB; degrade to local archive on lock/schema errors.
    if (typeof onWarning === "function") {
      onWarning(`Obelisk database error (${obeliskDbPath}): ${err?.message || String(err)}`);
    }
    return onError ? onError(err) : fallback;
  }
}

function sanitizeObeliskTitle(rawTitle, { stripPrivateTags: shouldStripPrivate = true, fallback = "(untitled)" } = {}) {
  const base = shouldStripPrivate ? stripPrivateTags(rawTitle ?? "") : String(rawTitle ?? "");
  const clean = sanitizeSingleLine(base);
  return clean || fallback;
}

function normalizeObeliskSession(row, { stripPrivateTags = true } = {}) {
  const u = toIsoAndMs(row.updated_at);
  return {
    id: row.id,
    source: `obelisk:${row.source || "unknown"}`,
    title: sanitizeObeliskTitle(row.title, { stripPrivateTags }),
    project: row.project || null,
    created_at: row.created_at,
    updated_at: u.iso,
    updated_at_ms: u.ms,
    message_count: Number(row.message_count ?? 0),
  };
}

function normalizeObeliskMessage(row, { stripPrivateTags = true } = {}) {
  const ts = toIsoAndMs(row.created_at);
  const source = `obelisk:${row.ob_source || "unknown"}`;
  const role = row.role || "assistant";
  return {
    id: row.id,
    session_id: row.session_id,
    source,
    role,
    content: stripSystemWrappers(row.content, { source, role, stripPrivateTags }),
    created_at: ts.iso,
    created_at_ms: ts.ms,
    session_title: sanitizeObeliskTitle(row.session_title, { stripPrivateTags }),
    project: row.project || null,
  };
}

export function buildObeliskFtsSearchSql(whereClauses = [], { maxPerSession = null } = {}) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  if (normalizeMaxPerSession(maxPerSession) !== null) {
    return `WITH hits AS (
             SELECT rowid, bm25(messages_fts) AS rank
             FROM messages_fts
             WHERE messages_fts MATCH ?
             ORDER BY rank
             LIMIT ?
           ),
           ranked AS (
             SELECT ${OBELISK_SEARCH_COLS}, hits.rank,
                    ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY hits.rank ASC, m.timestamp DESC) AS session_rn
             FROM hits
             JOIN messages m ON m.rowid = hits.rowid
             LEFT JOIN sessions s ON s.id = m.session_id
             ${whereSql}
           )
           SELECT id, session_id, role, content, created_at, session_title, project, ob_source, rank
           FROM ranked
           WHERE session_rn <= ?
           ORDER BY rank ASC, created_at DESC
           LIMIT ?`;
  }
  return `WITH hits AS (
           SELECT rowid, bm25(messages_fts) AS rank
           FROM messages_fts
           WHERE messages_fts MATCH ?
           ORDER BY rank
           LIMIT ?
         )
         SELECT ${OBELISK_SEARCH_COLS}, hits.rank
         FROM hits
         JOIN messages m ON m.rowid = hits.rowid
         LEFT JOIN sessions s ON s.id = m.session_id
         ${whereSql}
         ORDER BY hits.rank ASC, m.timestamp DESC
         LIMIT ?`;
}

export function buildObeliskSparseFtsPrefilterSql(whereClauses = []) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  return `SELECT rowid FROM messages_fts
          WHERE messages_fts MATCH ? AND rowid IN (
            SELECT m.rowid FROM messages m ${whereSql}
          )`;
}

export function buildObeliskRawRecentCteSql(whereClauses = []) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  return `WITH top_ids AS (
            SELECT m.rowid, m.timestamp
            FROM messages m
            ${whereSql}
            ORDER BY m.timestamp DESC
            LIMIT ?
          )
          SELECT ${OBELISK_SEARCH_COLS}, 0 AS rank
          FROM top_ids
          JOIN messages m ON m.rowid = top_ids.rowid
          LEFT JOIN sessions s ON s.id = m.session_id
          ORDER BY top_ids.timestamp DESC`;
}

export const OBELISK_OVERVIEW_MESSAGE_COUNTS_SQL = `SELECT s.source, SUM(mc.c) AS c
FROM (
  SELECT session_id, COUNT(*) AS c
  FROM messages
  WHERE visibility = 'visible'
  GROUP BY session_id
) mc
LEFT JOIN sessions s ON s.id = mc.session_id
GROUP BY s.source
ORDER BY s.source`;

const OBELISK_SESSION_ID_CHUNK_SIZE = 200;

export function buildObeliskUserSessionMetadataBatchSql(batchSize) {
  const count = Math.max(1, Math.trunc(Number(batchSize) || 1));
  const placeholders = Array.from({ length: count }, () => "?").join(", ");
  return `SELECT m.session_id, MAX(m.timestamp) AS last_user_at
          FROM messages m
          WHERE m.session_id IN (${placeholders})
            AND m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
          GROUP BY m.session_id`;
}

export function queryObeliskOverview(obeliskDbPath) {
  return withObeliskDb(
    obeliskDbPath,
    (db) => {
      const s = db.prepare("SELECT COUNT(*) AS c, MIN(started_at) AS min_at, MAX(ended_at) AS max_at FROM sessions").get();
      const sourceRows = db.prepare(OBELISK_OVERVIEW_MESSAGE_COUNTS_SQL).all();
      let messageCount = 0;
      const bySource = [];
      for (const r of sourceRows) {
        const count = Number(r.c ?? 0);
        messageCount += count;
        if (r.source !== null && r.source !== undefined) {
          bySource.push({ source: `obelisk:${r.source}`, count });
        }
      }
      return {
        dbPath: obeliskDbPath,
        sessionCount: Number(s?.c ?? 0),
        messageCount,
        earliestAt: s?.min_at ?? null,
        latestAt: s?.max_at ?? null,
        bySource,
      };
    },
    { fallback: null, onError: (err) => ({ dbPath: obeliskDbPath, error: err.message }) },
  );
}

export function queryObeliskSessionsDb(
  db,
  { source = null, since = null, until = null, project = null, limit = 25, excludedProjects = [], stripPrivateTags = true } = {},
) {
  const filter = resolveSourceFilter(source);
  if (!filter.queryObelisk) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = [];
  const params = [];
  if (filter.obeliskSubSource) {
    where.push("source = ?");
    params.push(filter.obeliskSubSource);
  }
  const sinceIso = normalizeObeliskTimeBound(since, { isEnd: false });
  if (sinceIso) {
    where.push("COALESCE(ended_at, started_at) >= ?");
    params.push(sinceIso);
  }
  const untilIso = normalizeObeliskTimeBound(until, { isEnd: true });
  if (untilIso) {
    where.push("COALESCE(ended_at, started_at) <= ?");
    params.push(untilIso);
  }
  const projectSql = buildProjectFilterSql("project_path", project);
  if (projectSql) {
    where.push(projectSql.clause);
    params.push(...projectSql.params);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return runFilteredOrLimitedQuery(
    db,
    `SELECT id, source, title, project_path AS project, started_at AS created_at, COALESCE(ended_at, started_at) AS updated_at, message_count FROM sessions ${clause} ORDER BY updated_at DESC`,
    params,
    limit,
    isExcluded,
  ).map((r) => normalizeObeliskSession(r, { stripPrivateTags }));
}

export function queryObeliskSessions(
  obeliskDbPath,
  { source = null, since = null, until = null, project = null, limit = 25, excludedProjects = [], stripPrivateTags = true, onWarning = null } = {},
) {
  const filter = resolveSourceFilter(source);
  if (!filter.queryObelisk) return [];
  return withObeliskDb(
    obeliskDbPath,
    (db) => queryObeliskSessionsDb(db, { source, since, until, project, limit, excludedProjects, stripPrivateTags }),
    { fallback: [], onWarning },
  );
}

function resolveEligibleObeliskSessionIds(db, { subSource = null, project = null, allowAncestor = false, isExcluded = null } = {}) {
  const normalizedProject = normalizeProjectPath(project);
  if (!subSource && !normalizedProject && !isExcluded) {
    return { active: false, ids: null, totalSessions: 0 };
  }
  const where = [];
  const params = [];
  if (subSource) {
    where.push("source = ?");
    params.push(subSource);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT id, project_path FROM sessions ${clause}`).all(...params);
  const ids = [];
  let excludedAny = false;
  for (const row of rows) {
    if (normalizedProject && !matchesProjectFilter(row.project_path, normalizedProject, { allowAncestor })) {
      excludedAny = true;
      continue;
    }
    if (isExcluded && isExcluded(row.project_path)) {
      excludedAny = true;
      continue;
    }
    ids.push(row.id);
  }
  if (!subSource && !normalizedProject && !excludedAny) {
    return { active: false, ids: null, totalSessions: rows.length };
  }
  return { active: true, ids, totalSessions: rows.length };
}

function buildObeliskSearchWhere({ since, until, subSource, sessionIds = null }) {
  const where = [OBELISK_VISIBLE_MESSAGE_FILTER];
  const params = [];
  const sinceIso = normalizeObeliskTimeBound(since, { isEnd: false });
  const untilIso = normalizeObeliskTimeBound(until, { isEnd: true });
  if (sinceIso) { where.push("m.timestamp >= ?"); params.push(sinceIso); }
  if (untilIso) { where.push("m.timestamp <= ?"); params.push(untilIso); }
  if (sessionIds !== null) {
    const sessSql = buildSessionIdFilterSql("m.session_id", sessionIds);
    where.push(sessSql.clause);
    params.push(...sessSql.params);
  } else if (subSource) {
    where.push("s.source = ?");
    params.push(subSource);
  }
  return { where, params };
}

function matchesLiteralTerms(normalized, literalTerms, matchMode = "all") {
  if (!literalTerms || literalTerms.length === 0) return true;
  const contentLower = String(normalized.content || "").toLowerCase();
  const titleLower = String(normalized.session_title || "").toLowerCase();
  const matchesTerm = (term) => {
    const needle = String(term).toLowerCase();
    return contentLower.includes(needle) || titleLower.includes(needle);
  };
  return matchMode === "any" ? literalTerms.some(matchesTerm) : literalTerms.every(matchesTerm);
}

function createRedactedRawFtsMatcher(ftsExpr) {
  let memDb = null;
  let clearStmt = null;
  let insStmt = null;
  let matchStmt = null;
  let failed = false;

  return {
    matches(redactedContent) {
      if (failed) return false;
      try {
        if (!memDb) {
          memDb = new DatabaseSync(":memory:");
          memDb.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize = 'unicode61');");
          clearStmt = memDb.prepare("DELETE FROM messages_fts");
          insStmt = memDb.prepare("INSERT INTO messages_fts(rowid, text) VALUES (1, ?)");
          matchStmt = memDb.prepare("SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1");
        }
        clearStmt.run();
        insStmt.run(redactedContent);
        return Boolean(matchStmt.get(ftsExpr));
      } catch {
        failed = true;
        return false;
      }
    },
    close() {
      if (memDb) {
        try { memDb.close(); } catch {}
        memDb = null;
      }
    },
  };
}

function normalizeAndFilterObeliskSearchRows(
  rows,
  { isExcluded, stripPrivateTags: shouldStripPrivate, safeLimit, literalTerms = null, matchMode = "all", rawFtsExpr = null },
) {
  const out = [];
  const rawFtsMatcher = shouldStripPrivate && rawFtsExpr ? createRedactedRawFtsMatcher(rawFtsExpr) : null;
  try {
    for (const r of rows) {
      if (isExcluded && isExcluded(r.project)) continue;
      const normalized = normalizeObeliskMessage(r, { stripPrivateTags: shouldStripPrivate });
      if (!normalized.content) continue;
      if (shouldStripPrivate && literalTerms && !matchesLiteralTerms(normalized, literalTerms, matchMode)) continue;
      if (rawFtsMatcher) {
        const rawText = String(r.content ?? "");
        if (stripPrivateTags(rawText) !== rawText && !rawFtsMatcher.matches(normalized.content)) continue;
      }
      out.push({ ...normalized, turn_index: 0, rank: Number(r.rank ?? 0) });
      if (out.length >= safeLimit) break;
    }
  } finally {
    rawFtsMatcher?.close();
  }
  return out;
}

function isTinyObeliskSessionMessageSet(db, sessionIds) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0 || sessionIds.length > SPARSE_SESSION_ROWID_SESSION_CAP) {
    return false;
  }
  const sessSql = buildSessionIdFilterSql("m.session_id", sessionIds);
  const count = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM (SELECT 1 FROM messages m WHERE ${sessSql.clause} AND ${OBELISK_VISIBLE_MESSAGE_FILTER} LIMIT ?)`,
      )
      .get(...sessSql.params, SPARSE_SESSION_ROWID_MSG_CAP + 1)?.c ?? 0,
  );
  return count <= SPARSE_SESSION_ROWID_MSG_CAP;
}

function runObeliskFtsPhase(
  db,
  ftsExpr,
  {
    where,
    params,
    safeLimit,
    candidateLimit,
    maxPerSession = null,
    stripPrivateTags = true,
    skipCtePass = false,
    sparseSessionIds = null,
    literalTerms = null,
    matchMode = "all",
    rawFtsExpr = null,
  },
) {
  const safeMaxPerSession = normalizeMaxPerSession(maxPerSession);
  const fallbackLimit = Math.min(Math.max(safeLimit * 4, safeLimit + 16), 400);
  if (sparseSessionIds) {
    const matchedRowids = db
      .prepare(buildObeliskSparseFtsPrefilterSql(where))
      .all(ftsExpr, ...params);
    if (matchedRowids.length === 0) {
      return [];
    }
    if (matchedRowids.length === 1) {
      const rawSingle = db
        .prepare(
          `SELECT ${OBELISK_SEARCH_COLS}, 0 AS rank
           FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
           WHERE m.rowid = ? AND ${where.join(" AND ")} LIMIT 1`,
        )
        .all(matchedRowids[0].rowid, ...params);
      return normalizeAndFilterObeliskSearchRows(rawSingle, { isExcluded: null, stripPrivateTags, safeLimit, literalTerms, matchMode, rawFtsExpr });
    }
    const rowids = matchedRowids.map((r) => r.rowid);
    const placeholders = rowids.map(() => "?").join(", ");
    const rawSparseRows = db
      .prepare(
        `SELECT ${OBELISK_SEARCH_COLS}, bm25(messages_fts) AS rank
         FROM messages_fts
         JOIN messages m ON m.rowid = messages_fts.rowid
         LEFT JOIN sessions s ON s.id = m.session_id
         WHERE messages_fts MATCH ? AND messages_fts.rowid IN (${placeholders}) AND ${where.join(" AND ")}
         ORDER BY rank ASC, m.timestamp DESC
         LIMIT ?`,
      )
      .all(ftsExpr, ...rowids, ...params, fallbackLimit);
    return normalizeAndFilterObeliskSearchRows(rawSparseRows, { isExcluded: null, stripPrivateTags, safeLimit, literalTerms, matchMode, rawFtsExpr });
  }
  if (!skipCtePass) {
    const fetchLimit = Math.min(Math.max(safeLimit * 2, safeLimit + 8), candidateLimit);
    const sql = buildObeliskFtsSearchSql(where, { maxPerSession: safeMaxPerSession });
    const rawRows = safeMaxPerSession !== null
      ? db.prepare(sql).all(ftsExpr, candidateLimit, ...params, safeMaxPerSession, fetchLimit)
      : db.prepare(sql).all(ftsExpr, candidateLimit, ...params, fetchLimit);
    const rows = normalizeAndFilterObeliskSearchRows(rawRows, {
      isExcluded: null,
      stripPrivateTags,
      safeLimit,
      literalTerms,
      matchMode,
      rawFtsExpr,
    });
    if (rows.length >= safeLimit || (rawRows.length < fetchLimit && !ftsReachedCandidateCap(db, ftsExpr, candidateLimit))) {
      return rows;
    }
  }
  const fallbackStmt = safeMaxPerSession !== null
    ? db.prepare(
        `WITH matched AS (
           SELECT ${OBELISK_SEARCH_COLS}, bm25(messages_fts) AS rank
           FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
           WHERE messages_fts MATCH ? AND ${where.join(" AND ")}
         ),
         ranked AS (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rank ASC, created_at DESC) AS session_rn
           FROM matched
         )
         SELECT id, session_id, role, content, created_at, session_title, project, ob_source, rank
         FROM ranked
         WHERE session_rn <= ?
         ORDER BY rank ASC, created_at DESC`,
      )
    : db.prepare(
        `SELECT ${OBELISK_SEARCH_COLS}, bm25(messages_fts) AS rank
         FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
         WHERE messages_fts MATCH ? AND ${where.join(" AND ")} ORDER BY rank ASC, m.timestamp DESC`,
      );
  const fallbackIter = safeMaxPerSession !== null
    ? fallbackStmt.iterate(ftsExpr, ...params, safeMaxPerSession)
    : fallbackStmt.iterate(ftsExpr, ...params);
  return normalizeAndFilterObeliskSearchRows(fallbackIter, {
    isExcluded: null,
    stripPrivateTags,
    safeLimit,
    literalTerms,
    matchMode,
    rawFtsExpr,
  });
}

const OBELISK_TITLE_SESSION_LIMIT = 500;

export function buildObeliskLiteralFtsPrefilterSql({ where = [], litClause, tierClause = null }) {
  const allWhere = [...where, litClause].filter(Boolean);
  const whereSql = allWhere.length ? `WHERE ${allWhere.join(" AND ")}` : "";
  const tierSelectSql = tierClause ? `, CASE WHEN (${tierClause}) THEN 0 ELSE 1 END AS match_tier` : "";
  const orderBySql = tierClause ? "match_tier ASC, m.timestamp DESC" : "m.timestamp DESC";
  return `WITH hits AS (
            SELECT rowid FROM messages_fts
            WHERE messages_fts MATCH ?
            ORDER BY rowid DESC
            LIMIT ?
          )
          SELECT ${OBELISK_SEARCH_COLS}, 0 AS rank${tierSelectSql}
          FROM hits
          JOIN messages m ON m.rowid = hits.rowid
          LEFT JOIN sessions s ON s.id = m.session_id
          ${whereSql}
          ORDER BY ${orderBySql}`;
}

function queryObeliskTitleMatchedSessionIds(db, filterTerms, { subSource = null, project = null, allowAncestor = false } = {}) {
  if (!filterTerms || filterTerms.length === 0) return [];
  const titleParts = [];
  const params = [];
  for (const term of filterTerms) {
    titleParts.push("LOWER(COALESCE(s.title, '')) LIKE ? ESCAPE '\\'");
    params.push(`%${escapeSqlLike(String(term).toLowerCase())}%`);
  }
  const where = [`(${titleParts.join(" OR ")})`];
  if (subSource) {
    where.push("s.source = ?");
    params.push(subSource);
  }
  const projectSql = buildProjectFilterSql("s.project_path", project, { allowAncestor });
  if (projectSql) {
    where.push(projectSql.clause);
    params.push(...projectSql.params);
  }
  const rows = db.prepare(
    `SELECT s.id FROM sessions s
     WHERE ${where.join(" AND ")}
     ORDER BY COALESCE(s.ended_at, s.started_at) DESC
     LIMIT ?`,
  ).all(...params, OBELISK_TITLE_SESSION_LIMIT);
  return rows.map((r) => r.id);
}

function normalizeObeliskRowsForMerge(rows, { isExcluded, stripPrivateTags, safeLimit, literalTerms = null }) {
  const out = [];
  for (const r of rows) {
    if (isExcluded && isExcluded(r.project)) continue;
    const normalized = normalizeObeliskMessage(r, { stripPrivateTags });
    if (!normalized.content) continue;
    if (stripPrivateTags && literalTerms && !matchesLiteralTerms(normalized, literalTerms)) continue;
    out.push({
      row: { ...normalized, turn_index: 0, rank: Number(r.rank ?? 0) },
      tier: Number(r.match_tier ?? 0),
    });
    if (out.length >= safeLimit) break;
  }
  return out;
}

function runObeliskLiteralFtsPrefilter(
  db,
  ftsExpr,
  filterTerms,
  tierTerms,
  {
    where,
    params,
    safeLimit,
    candidateLimit = LITERAL_FTS_CANDIDATE_LIMIT,
    isExcluded = null,
    stripPrivateTags = true,
    subSource = null,
    project = null,
    allowAncestor = false,
  },
) {
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(filterTerms, ["m.text", "s.title"]);
  const tier = tierTerms ? buildLiteralMatchClause(tierTerms, ["m.text", "s.title"]) : null;
  const sql = buildObeliskLiteralFtsPrefilterSql({
    where,
    litClause,
    tierClause: tier ? tier.clause : null,
  });
  const ftsStmt = db.prepare(sql);
  const ftsParams = [ftsExpr, candidateLimit, ...(tier ? tier.params : []), ...params, ...litParams];

  const titleSessionIds = queryObeliskTitleMatchedSessionIds(db, filterTerms, {
    subSource,
    project,
    allowAncestor,
  });

  if (titleSessionIds.length === 0) {
    return normalizeAndFilterObeliskSearchRows(ftsStmt.iterate(...ftsParams), {
      isExcluded,
      stripPrivateTags,
      safeLimit,
      literalTerms: filterTerms,
    });
  }

  const ftsEntries = normalizeObeliskRowsForMerge(ftsStmt.iterate(...ftsParams), {
    isExcluded,
    stripPrivateTags,
    safeLimit,
    literalTerms: filterTerms,
  });

  const placeholders = titleSessionIds.map(() => "?").join(", ");
  const tierSelectSql = tier ? `, CASE WHEN (${tier.clause}) THEN 0 ELSE 1 END AS match_tier` : "";
  const orderBySql = tier ? "match_tier ASC, m.timestamp DESC" : "m.timestamp DESC";
  const titleStmt = db.prepare(
    `SELECT ${OBELISK_SEARCH_COLS}, 0 AS rank${tierSelectSql}
     FROM messages m
     JOIN sessions s ON s.id = m.session_id
     WHERE m.session_id IN (${placeholders}) AND ${where.join(" AND ")} AND ${litClause}
     ORDER BY ${orderBySql}`,
  );
  const titleParams = [...(tier ? tier.params : []), ...titleSessionIds, ...params, ...litParams];
  const titleEntries = normalizeObeliskRowsForMerge(titleStmt.iterate(...titleParams), {
    isExcluded,
    stripPrivateTags,
    safeLimit,
    literalTerms: filterTerms,
  });

  const byId = new Map();
  for (const entry of [...ftsEntries, ...titleEntries]) {
    const existing = byId.get(entry.row.id);
    if (!existing || entry.tier < existing.tier) {
      byId.set(entry.row.id, entry);
    }
  }
  return [...byId.values()]
    .sort((a, b) => a.tier - b.tier || b.row.created_at_ms - a.row.created_at_ms)
    .slice(0, safeLimit)
    .map((entry) => entry.row);
}

function runObeliskLiteralPhase(
  db,
  literalTerms,
  { where, params, safeLimit, scanLimit = LITERAL_FALLBACK_SCAN_LIMIT, isExcluded = null, stripPrivateTags = true, tierTerms = null },
) {
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, ["content", "session_title"]);
  const tier = tierTerms ? buildLiteralMatchClause(tierTerms, ["content", "session_title"]) : null;
  const tierSelectSql = tier ? `, CASE WHEN (${tier.clause}) THEN 0 ELSE 1 END AS match_tier` : "";
  const orderBySql = tier ? "match_tier ASC, created_at DESC" : "created_at DESC";
  const stmt = db.prepare(
    `WITH recent_window AS (
       SELECT ${OBELISK_SEARCH_COLS}
       FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
       WHERE ${where.join(" AND ")}
       ORDER BY m.timestamp DESC LIMIT ?
     )
     SELECT *, 0 AS rank${tierSelectSql} FROM recent_window
     WHERE ${litClause}
     ORDER BY ${orderBySql}`,
  );
  return normalizeAndFilterObeliskSearchRows(
    stmt.iterate(...params, scanLimit, ...(tier ? tier.params : []), ...litParams),
    {
      isExcluded,
      stripPrivateTags,
      safeLimit,
      literalTerms,
    },
  );
}

function runObeliskLiteralFallback(db, cleanQuery, literalTerms, opts) {
  const effectiveTerms = literalTerms.length > 0 ? literalTerms : [cleanQuery.toLowerCase()];
  const symbolTerms = effectiveTerms.filter((t) => hasSymbolToken(t));
  const filterTerms = symbolTerms.length > 0 ? symbolTerms : effectiveTerms;
  const tierTerms = filterTerms.length < effectiveTerms.length ? effectiveTerms : null;
  const subTokens = extractFtsSubTokens(filterTerms);

  if (subTokens.length > 0) {
    const ftsExpr = formatFtsTerms(subTokens, "and");
    const candidateLimit = opts.candidateLimit ?? LITERAL_FTS_CANDIDATE_LIMIT;
    const rows = runObeliskLiteralFtsPrefilter(db, ftsExpr, filterTerms, tierTerms, { ...opts, candidateLimit });
    if (rows.length >= opts.safeLimit || !ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
      return rows;
    }
  }
  return runObeliskLiteralPhase(db, filterTerms, { ...opts, tierTerms });
}

export function searchObeliskWithDb(
  db,
  {
    query = "",
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
    limit = 15,
    maxPerSession = null,
    rawFts = false,
    excludedProjects = [],
    stripPrivateTags = true,
  } = {},
) {
  const filter = resolveSourceFilter(source);
  if (!filter.queryObelisk) return [];
  const subSource = filter.obeliskSubSource;
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const safeMaxPerSession = normalizeMaxPerSession(maxPerSession);
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const hasUserFilters = Boolean(since || until || subSource || isExcluded || normalizeProjectPath(project));
  const candidateLimit =
    hasUserFilters || safeMaxPerSession !== null ? Math.min(safeLimit * 10, 1000) : Math.min(safeLimit * 4, 400);

  let andExpr = "";
  let orExpr = "";
  let andTerms = [];
  let orTerms = [];
  let useLiteralFallback = false;
  let literalTerms = [];
  const cleanQuery = sanitizeSingleLine(query);

  if (rawFts) {
    orExpr = String(query || "").trim();
  } else if (cleanQuery) {
    if (isStopwordOnlyQuery(cleanQuery)) return [];
    andTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
    orTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: true });
    if (orTerms.length === 0 || hasSymbolBearingTerms(orTerms)) {
      useLiteralFallback = true;
      literalTerms = andTerms;
    } else {
      if (andTerms.length >= 2) {
        andExpr = formatFtsTerms(andTerms, "and");
      }
      if (orTerms.length > 0) {
        orExpr = formatFtsTerms(orTerms, "or");
      }
    }
  }

  const sessionFilter = resolveEligibleObeliskSessionIds(db, { subSource, project, allowAncestor, isExcluded });
  if (sessionFilter.active && sessionFilter.ids.length === 0) {
    return [];
  }

  const skipCtePass =
    sessionFilter.active &&
    (sessionFilter.ids.length <= SPARSE_SESSION_ROWID_SESSION_CAP ||
      (sessionFilter.totalSessions > 0 && sessionFilter.ids.length * 2 < sessionFilter.totalSessions));
  const sparseSessionIds =
    sessionFilter.active && isTinyObeliskSessionMessageSet(db, sessionFilter.ids) ? sessionFilter.ids : null;
  const { where, params } = buildObeliskSearchWhere({
    since,
    until,
    subSource,
    sessionIds: sessionFilter.active ? sessionFilter.ids : null,
  });
  if (useLiteralFallback) {
    return runObeliskLiteralFallback(db, cleanQuery, literalTerms, {
      where, params, safeLimit, isExcluded: null, stripPrivateTags, subSource, project, allowAncestor,
    });
  }
  const ftsOpts = { where, params, safeLimit, candidateLimit, stripPrivateTags, skipCtePass, sparseSessionIds };
  if (andExpr) {
    const andRows = runObeliskFtsPhase(db, andExpr, { ...ftsOpts, maxPerSession: safeMaxPerSession, literalTerms: andTerms, matchMode: "all" });
    if (andRows.length >= safeLimit || !orExpr) {
      return andRows;
    }
    const orRows = runObeliskFtsPhase(db, orExpr, { ...ftsOpts, maxPerSession: safeMaxPerSession, literalTerms: orTerms, matchMode: "any" });
    return mergeFtsPhaseRows(andRows, orRows, safeLimit, { maxPerSession: safeMaxPerSession });
  }
  if (orExpr) {
    return runObeliskFtsPhase(db, orExpr, {
      ...ftsOpts,
      maxPerSession: safeMaxPerSession,
      literalTerms: rawFts ? null : orTerms,
      matchMode: "any",
      rawFtsExpr: rawFts ? orExpr : null,
    });
  }
  const rawFetchLimit = Math.min(Math.max(safeLimit * 4, safeLimit + 16), 400);
  const rawCteRows = db
    .prepare(buildObeliskRawRecentCteSql(where))
    .all(...params, rawFetchLimit);
  const cteNormalized = normalizeAndFilterObeliskSearchRows(rawCteRows, {
    isExcluded: null,
    stripPrivateTags,
    safeLimit,
  });
  if (cteNormalized.length >= safeLimit || rawCteRows.length < rawFetchLimit) {
    return cteNormalized;
  }
  const stmt = db.prepare(
    `SELECT ${OBELISK_SEARCH_COLS}, 0 AS rank FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
     WHERE ${where.join(" AND ")} ORDER BY m.timestamp DESC`,
  );
  return normalizeAndFilterObeliskSearchRows(stmt.iterate(...params), {
    isExcluded: null,
    stripPrivateTags,
    safeLimit,
  });
}

export function searchObeliskDb(
  obeliskDbPath,
  opts = {},
) {
  const filter = resolveSourceFilter(opts.source);
  if (!filter.queryObelisk) return [];
  const cleanQuery = sanitizeSingleLine(opts.query ?? "");
  if (!opts.rawFts && cleanQuery && isStopwordOnlyQuery(cleanQuery)) return [];
  return withObeliskDb(
    obeliskDbPath,
    (db) => searchObeliskWithDb(db, opts),
    { fallback: [], onWarning: opts.onWarning ?? null },
  );
}

export function queryObeliskRecentMessages(
  obeliskDbPath,
  { sinceMs, limit, excludedSessionKeys, excludedProjects = [], stripPrivateTags = true },
) {
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  return withObeliskDb(
    obeliskDbPath,
    (db) => {
      const stmt = db.prepare(
        `SELECT ${OBELISK_SEARCH_COLS}
         FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
         WHERE ${OBELISK_VISIBLE_MESSAGE_FILTER} AND m.timestamp >= ?
         ORDER BY m.timestamp DESC`,
      );
      const results = [];
      for (const r of stmt.iterate(new Date(sinceMs).toISOString())) {
        if (excludedSessionKeys?.has(canonicalSessionKey(r.session_id))) continue;
        if (isExcluded && isExcluded(r.project)) continue;
        const normalized = normalizeObeliskMessage(r, { stripPrivateTags });
        if (!normalized.content) continue;
        results.push(normalized);
        if (results.length >= limit) break;
      }
      return results.reverse();
    },
    { fallback: [] },
  );
}

function queryObeliskLastUserAtForCandidates(db, candidates) {
  const lastUserBySession = new Map();
  for (let i = 0; i < candidates.length; i += OBELISK_SESSION_ID_CHUNK_SIZE) {
    const chunk = candidates.slice(i, i + OBELISK_SESSION_ID_CHUNK_SIZE);
    const ids = chunk.map((s) => s.id);
    const rows = db.prepare(buildObeliskUserSessionMetadataBatchSql(ids.length)).all(...ids);
    for (const r of rows) {
      lastUserBySession.set(r.session_id, r.last_user_at);
    }
  }
  return lastUserBySession;
}

export function queryObeliskUserSessionMetadata(obeliskDbPath, fetchLimit, { excludedProjects = [] } = {}) {
  const safeLimit = clampNonNegativeInt(fetchLimit);
  if (safeLimit === 0) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  return withObeliskDb(
    obeliskDbPath,
    (db) => {
      const sessStmt = db.prepare(
        `SELECT id, source, title, project_path AS project
         FROM sessions
         ORDER BY COALESCE(ended_at, started_at) DESC`,
      );
      const collected = [];
      let candidateBatch = [];
      let targetBatchSize = Math.max(safeLimit + 32, Math.ceil(safeLimit * 1.25));

      const flushBatch = () => {
        if (candidateBatch.length === 0) return;
        const lastUserBySession = queryObeliskLastUserAtForCandidates(db, candidateBatch);
        for (const s of candidateBatch) {
          if (!lastUserBySession.has(s.id)) continue;
          collected.push({
            id: s.id,
            source: s.source,
            title: s.title,
            project: s.project,
            last_user_at: lastUserBySession.get(s.id),
          });
        }
        candidateBatch = [];
      };

      for (const s of sessStmt.iterate()) {
        if (isExcluded && isExcluded(s.project)) continue;
        candidateBatch.push(s);
        if (candidateBatch.length >= targetBatchSize) {
          flushBatch();
          if (collected.length >= safeLimit) break;
          const remaining = safeLimit - collected.length;
          targetBatchSize = Math.max(remaining + 32, Math.ceil(remaining * 1.25));
        }
      }

      if (collected.length < safeLimit && candidateBatch.length > 0) {
        flushBatch();
      }

      collected.sort((a, b) => {
        const ta = a.last_user_at ?? "";
        const tb = b.last_user_at ?? "";
        if (tb > ta) return 1;
        if (tb < ta) return -1;
        return 0;
      });
      return collected.slice(0, safeLimit);
    },
    { fallback: [] },
  );
}

export function queryObeliskUserMessagesForSessions(obeliskDbPath, obeliskIds, { edgeTurnLimit = null } = {}) {
  if (!obeliskIds || obeliskIds.length === 0) return [];
  const useWindow = Number.isInteger(edgeTurnLimit) && edgeTurnLimit > 0;
  const placeholders = obeliskIds.map(() => "?").join(", ");
  return withObeliskDb(
    obeliskDbPath,
    (db) => {
      if (useWindow) {
        return db.prepare(
          `WITH ranked AS (
             SELECT
               m.rowid AS msg_rowid,
               m.session_id,
               ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.timestamp ASC, m.rowid ASC) AS rn_asc,
               COUNT(*) OVER (PARTITION BY m.session_id) AS total_cnt
             FROM messages m
             WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
               AND m.session_id IN (${placeholders})
           )
           SELECT
             r.session_id,
             m.text AS content,
             m.timestamp AS created_at,
             r.rn_asc,
             (r.total_cnt - r.rn_asc + 1) AS rn_desc
           FROM ranked r
           JOIN messages m ON m.rowid = r.msg_rowid
           WHERE r.rn_asc <= ? OR (r.total_cnt - r.rn_asc + 1) <= ?
           ORDER BY r.session_id, r.rn_asc ASC`,
        ).all(...obeliskIds, edgeTurnLimit, edgeTurnLimit);
      }
      return db.prepare(
        `SELECT m.session_id, m.text AS content, m.timestamp AS created_at
         FROM messages m
         WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
           AND m.session_id IN (${placeholders})
         ORDER BY m.timestamp ASC`,
      ).all(...obeliskIds);
    },
    { fallback: [] },
  );
}

function clampNonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function queryObeliskAnchorSlice(db, sessionId, messageId, safeBefore, safeAfter, { source, stripPrivateTags }) {
  const where = `m.session_id = ? AND ${OBELISK_VISIBLE_MESSAGE_FILTER}`;
  const cols = "m.rowid, m.uuid AS id, m.role, m.text AS content, m.timestamp AS created_at";
  const anchor = db.prepare(`SELECT ${cols} FROM messages m WHERE ${where} AND m.uuid = ? LIMIT 1`).get(sessionId, messageId);
  if (!anchor) {
    const existsRow = db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND uuid = ? LIMIT 1").get(sessionId, messageId);
    return {
      found: false,
      reason: existsRow ? "filtered" : null,
      slice: [],
      startIndex: 0,
    };
  }
  if (!stripSystemWrappers(anchor.content, { source, role: anchor.role, stripPrivateTags })) {
    return {
      found: false,
      reason: "filtered",
      slice: [],
      startIndex: 0,
    };
  }
  const beforeRows = safeBefore > 0
    ? db.prepare(`SELECT ${cols} FROM messages m WHERE ${where} AND (m.timestamp < ? OR (m.timestamp = ? AND m.rowid < ?)) ORDER BY m.timestamp DESC, m.rowid DESC LIMIT ?`)
        .all(sessionId, anchor.created_at, anchor.created_at, anchor.rowid, safeBefore)
        .reverse()
    : [];
  const afterRows = safeAfter > 0
    ? db.prepare(`SELECT ${cols} FROM messages m WHERE ${where} AND (m.timestamp > ? OR (m.timestamp = ? AND m.rowid > ?)) ORDER BY m.timestamp ASC, m.rowid ASC LIMIT ?`)
        .all(sessionId, anchor.created_at, anchor.created_at, anchor.rowid, safeAfter)
    : [];
  const slice = [...beforeRows, anchor, ...afterRows];
  const first = slice[0];
  const startIndex = Number(
    db.prepare(
      `SELECT COUNT(*) AS c FROM messages m
       WHERE ${where} AND (m.timestamp < ? OR (m.timestamp = ? AND m.rowid < ?))`,
    ).get(sessionId, first.created_at, first.created_at, first.rowid)?.c ?? 0,
  );
  return { found: true, reason: null, slice, startIndex };
}

export function queryObeliskTurnsDb(
  db,
  sessionId,
  { messageId = null, before = 3, after = 3, limit = 30, offset = 0, excludedProjects = [], stripPrivateTags = true } = {},
) {
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const session = db
    .prepare("SELECT id, source, title, project_path AS project, started_at AS created_at, ended_at AS updated_at, message_count FROM sessions WHERE id = ?")
    .get(sessionId);
  if (!session || (isExcluded && isExcluded(session.project))) return null;
  const source = `obelisk:${session.source}`;
  const sessionEnvelope = {
    ...session,
    source,
    title: sanitizeObeliskTitle(session.title, { stripPrivateTags }),
  };
  const totalMessages = Number(
    db.prepare(`SELECT COUNT(*) AS c FROM messages m WHERE m.session_id = ? AND ${OBELISK_VISIBLE_MESSAGE_FILTER}`)
      .get(sessionId)?.c ?? 0,
  );
  const safeLimit = clampNonNegativeInt(limit);
  const safeOffset = clampNonNegativeInt(offset);
  const safeBefore = clampNonNegativeInt(before);
  const safeAfter = clampNonNegativeInt(after);
  if (messageId) {
    const anchorResult = queryObeliskAnchorSlice(db, sessionId, messageId, safeBefore, safeAfter, {
      source,
      stripPrivateTags,
    });
    if (!anchorResult.found) {
      return {
        session: sessionEnvelope,
        messages: [],
        anchor_found: false,
        anchor_id: messageId,
        ...(anchorResult.reason ? { anchor_reason: anchorResult.reason } : {}),
        total_messages: totalMessages,
        has_more: totalMessages > 0,
      };
    }
    const messages = anchorResult.slice
      .map((r, i) => ({
        id: r.id,
        turn_index: anchorResult.startIndex + i,
        source,
        role: r.role,
        content: stripSystemWrappers(r.content, { source, role: r.role, stripPrivateTags }),
        created_at: r.created_at,
      }))
      .filter((m) => Boolean(m.content));
    return {
      session: sessionEnvelope,
      messages,
      anchor_found: true,
      anchor_id: messageId,
      total_messages: totalMessages,
      has_more: anchorResult.startIndex + anchorResult.slice.length < totalMessages,
    };
  }
  const slice = safeLimit === 0
    ? []
    : db
        .prepare(`SELECT m.uuid AS id, m.role, m.text AS content, m.timestamp AS created_at FROM messages m WHERE m.session_id = ? AND ${OBELISK_VISIBLE_MESSAGE_FILTER} ORDER BY m.timestamp ASC, m.rowid ASC LIMIT ? OFFSET ?`)
        .all(sessionId, safeLimit, safeOffset);
  return {
    session: sessionEnvelope,
    // Obelisk messages table has no persisted turn_index column; synthesize from visible SQLite position.
    messages: slice
      .map((r, i) => ({
        id: r.id,
        turn_index: safeOffset + i,
        source,
        role: r.role,
        content: stripSystemWrappers(r.content, { source, role: r.role, stripPrivateTags }),
        created_at: r.created_at,
      }))
      .filter((m) => Boolean(m.content)),
    total_messages: totalMessages,
    has_more: safeOffset + slice.length < totalMessages,
  };
}

/**
 * Batch-fetch ±radius adjacent visible conversation turns for matched Obelisk hits.
 * Enforces `OBELISK_VISIBLE_MESSAGE_FILTER` and `excludedProjects`.
 */
export function queryObeliskNeighborsDb(
  db,
  hits = [],
  { radius = 1, excludedProjects = [] } = {},
) {
  const safeRadius = clampNonNegativeInt(radius);
  const candidatesByHitId = new Map();
  if (safeRadius === 0 || !Array.isArray(hits) || hits.length === 0) {
    return candidatesByHitId;
  }

  const sessionIds = [...new Set(hits.map((h) => h?.session_id).filter(Boolean))];
  if (sessionIds.length === 0) return candidatesByHitId;

  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const sessSql = buildSessionIdFilterSql("id", sessionIds);
  const sessionRows = db
    .prepare(`SELECT id, source, project_path FROM sessions WHERE ${sessSql.clause}`)
    .all(...sessSql.params);
  const sessionSourceById = new Map();
  for (const row of sessionRows) {
    if (isExcluded && isExcluded(row.project_path)) continue;
    sessionSourceById.set(row.id, `obelisk:${row.source || "unknown"}`);
  }
  if (sessionSourceById.size === 0) return candidatesByHitId;

  const where = `m.session_id = ? AND ${OBELISK_VISIBLE_MESSAGE_FILTER}`;
  const cols = "m.rowid, m.uuid AS id, m.role, m.text AS content, m.timestamp AS created_at";
  const anchorStmt = db.prepare(
    `SELECT m.rowid, m.timestamp AS created_at FROM messages m WHERE ${where} AND m.uuid = ? LIMIT 1`,
  );
  const beforeStmt = db.prepare(
    `SELECT ${cols} FROM messages m
     WHERE ${where} AND (m.timestamp < ? OR (m.timestamp = ? AND m.rowid < ?))
     ORDER BY m.timestamp DESC, m.rowid DESC
     LIMIT ?`,
  );
  const afterStmt = db.prepare(
    `SELECT ${cols} FROM messages m
     WHERE ${where} AND (m.timestamp > ? OR (m.timestamp = ? AND m.rowid > ?))
     ORDER BY m.timestamp ASC, m.rowid ASC
     LIMIT ?`,
  );

  for (const hit of hits) {
    if (!hit || !hit.id || !hit.session_id) continue;
    const obSource = sessionSourceById.get(hit.session_id);
    if (!obSource) continue;
    const anchor = anchorStmt.get(hit.session_id, hit.id);
    if (!anchor) continue;

    const beforeRows = beforeStmt
      .all(hit.session_id, anchor.created_at, anchor.created_at, anchor.rowid, safeRadius)
      .reverse();
    const afterRows = afterStmt.all(hit.session_id, anchor.created_at, anchor.created_at, anchor.rowid, safeRadius);
    const candidates = [];
    for (let i = 0; i < beforeRows.length; i += 1) {
      candidates.push({
        row: { ...beforeRows[i], source: obSource, turn_index: 0 },
        relation: "before",
        distance: beforeRows.length - i,
        order: i,
      });
    }
    for (let i = 0; i < afterRows.length; i += 1) {
      candidates.push({
        row: { ...afterRows[i], source: obSource, turn_index: 0 },
        relation: "after",
        distance: i + 1,
        order: i,
      });
    }
    candidatesByHitId.set(hit.id, candidates);
  }

  return candidatesByHitId;
}
