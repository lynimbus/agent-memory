/**
 * Read-only Obelisk SQLite federation adapter (Pi / Claude / Codex).
 * Centralizes visible-message filtering, silent degradation, and row normalization.
 */

import fs from "node:fs";

import { buildProjectFilterSql, compileProjectMatcher, normalizeProjectPath } from "../config.mjs";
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
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";
import {
  buildLiteralMatchClause,
  ftsReachedCandidateCap,
  LITERAL_FALLBACK_SCAN_LIMIT,
  LITERAL_FTS_CANDIDATE_LIMIT,
  mergeFtsPhaseRows,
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

function normalizeObeliskSession(row) {
  const u = toIsoAndMs(row.updated_at);
  return {
    id: row.id,
    source: `obelisk:${row.source || "unknown"}`,
    title: sanitizeSingleLine(row.title || "(untitled)"),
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
    session_title: sanitizeSingleLine(row.session_title || "(untitled)"),
    project: row.project || null,
  };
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
         SELECT ${OBELISK_SEARCH_COLS}, hits.rank
         FROM hits
         JOIN messages m ON m.rowid = hits.rowid
         LEFT JOIN sessions s ON s.id = m.session_id
         ${whereSql}
         ORDER BY hits.rank ASC, m.timestamp DESC
         LIMIT ?`;
}

export function queryObeliskOverview(obeliskDbPath) {
  return withObeliskDb(
    obeliskDbPath,
    (db) => {
      const s = db.prepare("SELECT COUNT(*) AS c, MIN(started_at) AS min_at, MAX(ended_at) AS max_at FROM sessions").get();
      const m = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE visibility = 'visible'").get();
      const bySource = db
        .prepare("SELECT s.source, COUNT(*) AS c FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.visibility = 'visible' GROUP BY s.source ORDER BY s.source")
        .all();
      return {
        dbPath: obeliskDbPath,
        sessionCount: Number(s?.c ?? 0),
        messageCount: Number(m?.c ?? 0),
        earliestAt: s?.min_at ?? null,
        latestAt: s?.max_at ?? null,
        bySource: bySource.map((r) => ({ source: `obelisk:${r.source}`, count: Number(r.c) })),
      };
    },
    { fallback: null, onError: (err) => ({ dbPath: obeliskDbPath, error: err.message }) },
  );
}

export function queryObeliskSessionsDb(
  db,
  { source = null, since = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  if (source && !source.startsWith("obelisk")) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = [];
  const params = [];
  if (source && source.startsWith("obelisk:")) {
    where.push("source = ?");
    params.push(source.slice("obelisk:".length));
  }
  const sinceIso = normalizeObeliskTimeBound(since, { isEnd: false });
  if (sinceIso) {
    where.push("COALESCE(ended_at, started_at) >= ?");
    params.push(sinceIso);
  }
  const projectSql = buildProjectFilterSql("project_path", project);
  if (projectSql) {
    where.push(projectSql.clause);
    params.push(...projectSql.params);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  if (isExcluded) {
    const stmt = db.prepare(
      `SELECT id, source, title, project_path AS project, started_at AS created_at, COALESCE(ended_at, started_at) AS updated_at, message_count FROM sessions ${clause} ORDER BY updated_at DESC`,
    );
    const rows = [];
    for (const r of stmt.iterate(...params)) {
      if (isExcluded(r.project)) continue;
      rows.push(normalizeObeliskSession(r));
      if (rows.length >= limit) break;
    }
    return rows;
  }
  const rows = db
    .prepare(`SELECT id, source, title, project_path AS project, started_at AS created_at, COALESCE(ended_at, started_at) AS updated_at, message_count FROM sessions ${clause} ORDER BY updated_at DESC LIMIT ?`)
    .all(...params, limit);
  return rows.map(normalizeObeliskSession);
}

export function queryObeliskSessions(
  obeliskDbPath,
  { source = null, since = null, project = null, limit = 25, excludedProjects = [], onWarning = null } = {},
) {
  if (source && !source.startsWith("obelisk")) return [];
  return withObeliskDb(
    obeliskDbPath,
    (db) => queryObeliskSessionsDb(db, { source, since, project, limit, excludedProjects }),
    { fallback: [], onWarning },
  );
}

function buildObeliskSearchWhere({ since, until, subSource, project = null, allowAncestor = false }) {
  const where = [OBELISK_VISIBLE_MESSAGE_FILTER];
  const params = [];
  const sinceIso = normalizeObeliskTimeBound(since, { isEnd: false });
  const untilIso = normalizeObeliskTimeBound(until, { isEnd: true });
  if (sinceIso) { where.push("m.timestamp >= ?"); params.push(sinceIso); }
  if (untilIso) { where.push("m.timestamp <= ?"); params.push(untilIso); }
  if (subSource) { where.push("s.source = ?"); params.push(subSource); }
  const projectSql = buildProjectFilterSql("s.project_path", project, { allowAncestor });
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  return { where, params };
}

function normalizeAndFilterObeliskSearchRows(rows, { isExcluded, stripPrivateTags, safeLimit }) {
  const out = [];
  for (const r of rows) {
    if (isExcluded && isExcluded(r.project)) continue;
    const normalized = normalizeObeliskMessage(r, { stripPrivateTags });
    if (!normalized.content) continue;
    out.push({ ...normalized, turn_index: 0, rank: Number(r.rank ?? 0) });
    if (out.length >= safeLimit) break;
  }
  return out;
}

function runObeliskFtsPhase(db, ftsExpr, { where, params, safeLimit, candidateLimit, isExcluded = null, stripPrivateTags = true }) {
  const fetchLimit = isExcluded ? candidateLimit : safeLimit;
  const rawRows = db.prepare(buildObeliskFtsSearchSql(where)).all(ftsExpr, candidateLimit, ...params, fetchLimit);
  let rows = normalizeAndFilterObeliskSearchRows(rawRows, { isExcluded, stripPrivateTags, safeLimit });
  if (rows.length < safeLimit && ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
    const stmt = db.prepare(
      `SELECT ${OBELISK_SEARCH_COLS}, bm25(messages_fts) AS rank
       FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
       WHERE messages_fts MATCH ? AND ${where.join(" AND ")} ORDER BY rank ASC, m.timestamp DESC`,
    );
    rows = normalizeAndFilterObeliskSearchRows(stmt.iterate(ftsExpr, ...params), {
      isExcluded,
      stripPrivateTags,
      safeLimit,
    });
  }
  return rows;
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

function normalizeObeliskRowsForMerge(rows, { isExcluded, stripPrivateTags, safeLimit }) {
  const out = [];
  for (const r of rows) {
    if (isExcluded && isExcluded(r.project)) continue;
    const normalized = normalizeObeliskMessage(r, { stripPrivateTags });
    if (!normalized.content) continue;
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
    });
  }

  const ftsEntries = normalizeObeliskRowsForMerge(ftsStmt.iterate(...ftsParams), {
    isExcluded,
    stripPrivateTags,
    safeLimit,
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
    rawFts = false,
    excludedProjects = [],
    stripPrivateTags = true,
  } = {},
) {
  if (source && !source.startsWith("obelisk")) return [];
  const subSource = source && source.startsWith("obelisk:") ? source.slice("obelisk:".length) : null;
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const hasUserFilters = Boolean(since || until || subSource || isExcluded || normalizeProjectPath(project));
  const candidateLimit = hasUserFilters ? Math.min(safeLimit * 10, 1000) : Math.min(safeLimit * 4, 400);

  let andExpr = "";
  let orExpr = "";
  let useLiteralFallback = false;
  let literalTerms = [];
  const cleanQuery = sanitizeSingleLine(query);

  if (rawFts) {
    orExpr = String(query || "").trim();
  } else if (cleanQuery) {
    if (isStopwordOnlyQuery(cleanQuery)) return [];
    const andTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
    const orTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: true });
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

  const { where, params } = buildObeliskSearchWhere({ since, until, subSource, project, allowAncestor });
  if (useLiteralFallback) {
    return runObeliskLiteralFallback(db, cleanQuery, literalTerms, {
      where, params, safeLimit, isExcluded, stripPrivateTags, subSource, project, allowAncestor,
    });
  }
  if (andExpr) {
    const andRows = runObeliskFtsPhase(db, andExpr, {
      where, params, safeLimit, candidateLimit, isExcluded, stripPrivateTags,
    });
    if (andRows.length >= safeLimit || !orExpr) {
      return andRows;
    }
    const orRows = runObeliskFtsPhase(db, orExpr, {
      where, params, safeLimit, candidateLimit, isExcluded, stripPrivateTags,
    });
    return mergeFtsPhaseRows(andRows, orRows, safeLimit);
  }
  if (orExpr) {
    return runObeliskFtsPhase(db, orExpr, {
      where, params, safeLimit, candidateLimit, isExcluded, stripPrivateTags,
    });
  }
  const stmt = db.prepare(
    `SELECT ${OBELISK_SEARCH_COLS}, 0 AS rank FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
     WHERE ${where.join(" AND ")} ORDER BY m.timestamp DESC`,
  );
  return normalizeAndFilterObeliskSearchRows(stmt.iterate(...params), {
    isExcluded,
    stripPrivateTags,
    safeLimit,
  });
}

export function searchObeliskDb(
  obeliskDbPath,
  opts = {},
) {
  if (opts.source && !opts.source.startsWith("obelisk")) return [];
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

export function queryObeliskUserSessionMetadata(obeliskDbPath, fetchLimit, { excludedProjects = [] } = {}) {
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  return withObeliskDb(
    obeliskDbPath,
    (db) => {
      if (isExcluded) {
        const stmt = db.prepare(
          `SELECT s.id, s.source, s.title, s.project_path AS project, MAX(m.timestamp) AS last_user_at
           FROM messages m JOIN sessions s ON s.id = m.session_id
           WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
           GROUP BY m.session_id ORDER BY last_user_at DESC`,
        );
        const rows = [];
        for (const r of stmt.iterate()) {
          if (isExcluded(r.project)) continue;
          rows.push(r);
          if (rows.length >= fetchLimit) break;
        }
        return rows;
      }
      return db.prepare(
        `SELECT s.id, s.source, s.title, s.project_path AS project, MAX(m.timestamp) AS last_user_at
         FROM messages m JOIN sessions s ON s.id = m.session_id
         WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
         GROUP BY m.session_id ORDER BY last_user_at DESC LIMIT ?`,
      ).all(fetchLimit);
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
               m.session_id,
               m.text AS content,
               m.timestamp AS created_at,
               ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.timestamp ASC, m.rowid ASC) AS rn_asc,
               ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.timestamp DESC, m.rowid DESC) AS rn_desc
             FROM messages m
             WHERE m.role = 'user' AND ${OBELISK_VISIBLE_MESSAGE_FILTER}
               AND m.session_id IN (${placeholders})
           )
           SELECT session_id, content, created_at, rn_asc, rn_desc
           FROM ranked
           WHERE rn_asc <= ? OR rn_desc <= ?
           ORDER BY session_id, rn_asc ASC`,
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

export function queryObeliskUserConversations(
  obeliskDbPath,
  { fetchLimit, existingSessionKeys, excludedProjects = [] },
) {
  const sessRows = queryObeliskUserSessionMetadata(obeliskDbPath, fetchLimit, { excludedProjects });
  const needed = sessRows.filter((s) => !existingSessionKeys.has(canonicalSessionKey(s.id)));
  if (needed.length === 0) return { sessions: [], messages: [] };
  const msgRows = queryObeliskUserMessagesForSessions(obeliskDbPath, needed.map((r) => r.id));
  const sessions = needed.map((s) => ({
    id: s.id, source: `obelisk:${s.source || "unknown"}`, title: s.title, project: s.project, last_user_at: s.last_user_at,
  }));
  return { sessions, messages: msgRows };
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
  const sessionEnvelope = { ...session, source };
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

export function queryObeliskTurns(
  obeliskDbPath,
  sessionId,
  opts = {},
) {
  return withObeliskDb(
    obeliskDbPath,
    (db) => queryObeliskTurnsDb(db, sessionId, opts),
    { fallback: null, onWarning: opts.onWarning ?? null },
  );
}
