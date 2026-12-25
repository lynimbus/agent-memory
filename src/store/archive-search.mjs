/**
 * Local SQLite archive queries: FTS5 and literal fallback search, overview
 * statistics, session listing, user-message windows, and turn slicing.
 *
 * Parameter convention: functions suffixed with `*Db` take an open SQLite
 * `DatabaseSync` handle (`db`); unsuffixed functions take `archiveDbPath`.
 */

import fs from "node:fs";

import { buildProjectFilterSql, compileProjectMatcher } from "../config.mjs";
import {
  extractQueryTerms,
  formatFtsTerms,
  hasSymbolBearingTerms,
  isStopwordOnlyQuery,
  parseTimeBoundMs,
  sanitizeSingleLine,
} from "../utils.mjs";
import {
  LITERAL_FALLBACK_SCAN_LIMIT,
  buildLiteralMatchClause,
  clampNonNegativeInt,
  ftsReachedCandidateCap,
  hasTable,
  mergeFtsPhaseRows,
  queryWithProjectFilter,
  runTwoPhaseLiteralFallback,
} from "./query-helpers.mjs";
import { withArchiveDb } from "./schema.mjs";

const LOCAL_SEARCH_COLS =
  "m.id, m.session_id, m.turn_index, m.source, m.role, m.content, m.created_at, m.created_at_ms, s.title AS session_title, s.project";

export function buildLocalFtsSearchSql(whereClauses = []) {
  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  return `WITH hits AS (
           SELECT rowid, bm25(messages_fts) AS rank FROM messages_fts
           WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?
         )
         SELECT ${LOCAL_SEARCH_COLS}, hits.rank
         FROM hits JOIN messages m ON m.rowid = hits.rowid LEFT JOIN sessions s ON s.id = m.session_id
         ${whereSql} ORDER BY hits.rank ASC, m.created_at_ms DESC LIMIT ?`;
}

function buildLocalSearchWhere({ since, until, source, project = null, allowAncestor = false }) {
  const where = [];
  const params = [];
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  const untilMs = parseTimeBoundMs(until, { isEnd: true });
  if (sinceMs !== null) { where.push("m.created_at_ms >= ?"); params.push(sinceMs); }
  if (untilMs !== null) { where.push("m.created_at_ms <= ?"); params.push(untilMs); }
  if (source) { where.push("m.source = ?"); params.push(source); }
  const projectSql = buildProjectFilterSql("s.project", project, { allowAncestor });
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  return { where, params };
}

function runLocalFtsPhase(db, ftsExpr, { where, params, safeLimit, isExcluded = null }) {
  const hasFilters = where.length > 0 || Boolean(isExcluded);
  // Oversample 10x (capped at 1000) when SQL or project-exclusion filters are active so
  // post-filter results still fill `safeLimit` without scanning the entire FTS index first.
  const candidateLimit = hasFilters ? Math.min(safeLimit * 10, 1000) : safeLimit;
  const fetchLimit = isExcluded ? candidateLimit : safeLimit;
  let rows = db.prepare(buildLocalFtsSearchSql(where)).all(ftsExpr, candidateLimit, ...params, fetchLimit);
  if (isExcluded) {
    rows = rows.filter((r) => !isExcluded(r.project)).slice(0, safeLimit);
  }
  if (hasFilters && rows.length < safeLimit && ftsReachedCandidateCap(db, ftsExpr, candidateLimit)) {
    const fallbackWhere = where.length > 0 ? ` AND ${where.join(" AND ")}` : "";
    const baseSql = `SELECT ${LOCAL_SEARCH_COLS}, bm25(messages_fts) AS rank
       FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid LEFT JOIN sessions s ON s.id = m.session_id
       WHERE messages_fts MATCH ?${fallbackWhere} ORDER BY rank ASC, m.created_at_ms DESC`;
    rows = queryWithProjectFilter(db, baseSql, [ftsExpr, ...params], safeLimit, isExcluded);
  }
  return rows;
}

function runLocalLiteralPhase(
  db,
  literalTerms,
  { where, params, safeLimit, scanLimit = LITERAL_FALLBACK_SCAN_LIMIT, isExcluded = null },
) {
  const filterWhereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { clause: litClause, params: litParams } = buildLiteralMatchClause(literalTerms, ["content", "session_title"]);
  const baseSql = `WITH recent_window AS (
       SELECT ${LOCAL_SEARCH_COLS}
       FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
       ${filterWhereSql}
       ORDER BY m.created_at_ms DESC LIMIT ?
     )
     SELECT *, 0 AS rank FROM recent_window
     WHERE ${litClause}
     ORDER BY created_at_ms DESC`;
  return queryWithProjectFilter(db, baseSql, [...params, scanLimit, ...litParams], safeLimit, isExcluded);
}

function runLocalRecentFallback(db, { where, params, safeLimit, isExcluded = null }) {
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const baseSql = `SELECT ${LOCAL_SEARCH_COLS}, 0 AS rank FROM messages m LEFT JOIN sessions s ON s.id = m.session_id ${clause}
     ORDER BY m.created_at_ms DESC`;
  return queryWithProjectFilter(db, baseSql, params, safeLimit, isExcluded);
}

export function searchLocalDb(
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
  if (!hasTable(db, "messages") || !hasTable(db, "sessions") || !hasTable(db, "messages_fts")) {
    return [];
  }
  const { where, params } = buildLocalSearchWhere({ since, until, source, project, allowAncestor });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  let rows;
  if (rawFts) {
    const ftsExpr = String(query || "").trim();
    rows = ftsExpr
      ? runLocalFtsPhase(db, ftsExpr, { where, params, safeLimit, isExcluded })
      : runLocalRecentFallback(db, { where, params, safeLimit, isExcluded });
  } else {
    const cleanQuery = sanitizeSingleLine(query);
    if (!cleanQuery) {
      rows = runLocalRecentFallback(db, { where, params, safeLimit, isExcluded });
    } else if (isStopwordOnlyQuery(cleanQuery)) {
      rows = [];
    } else {
      const literalTerms = extractQueryTerms(cleanQuery, { includeCjkBigrams: false });
      const terms = extractQueryTerms(cleanQuery);
      if (terms.length === 0 || hasSymbolBearingTerms(terms)) {
        rows = runTwoPhaseLiteralFallback(cleanQuery, literalTerms, safeLimit, (phaseTerms) =>
          runLocalLiteralPhase(db, phaseTerms, { where, params, safeLimit, isExcluded }),
        );
      } else if (terms.length === 1) {
        rows = runLocalFtsPhase(db, formatFtsTerms(terms, "or"), { where, params, safeLimit, isExcluded });
      } else {
        const andRows = runLocalFtsPhase(db, formatFtsTerms(terms, "and"), { where, params, safeLimit, isExcluded });
        if (andRows.length >= safeLimit) {
          rows = andRows;
        } else {
          const orRows = runLocalFtsPhase(db, formatFtsTerms(terms, "or"), { where, params, safeLimit, isExcluded });
          rows = mergeFtsPhaseRows(andRows, orRows, safeLimit);
        }
      }
    }
  }
  return rows.map((r) => ({
    id: r.id, session_id: r.session_id, session_title: r.session_title || "(untitled)",
    project: r.project || null, turn_index: Number(r.turn_index), source: r.source, role: r.role,
    content: r.content, created_at: r.created_at, created_at_ms: Number(r.created_at_ms), rank: Number(r.rank ?? 0),
  }));
}

export function queryLocalOverview(archiveDbPath) {
  if (!fs.existsSync(archiveDbPath)) {
    return { sessionCount: 0, messageCount: 0, explicitMemoryCount: 0, earliestAt: null, latestAt: null, bySource: [] };
  }
  return withArchiveDb(archiveDbPath, (db) => {
    const sessions = db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS min_at, MAX(updated_at) AS max_at FROM sessions").get();
    const messages = db.prepare("SELECT COUNT(*) AS c FROM messages").get();
    const explicit = db.prepare("SELECT COUNT(*) AS c FROM explicit_memories WHERE status = 'active'").get();
    const bySource = db.prepare("SELECT source, COUNT(*) AS c FROM messages GROUP BY source ORDER BY source").all();
    return {
      sessionCount: Number(sessions?.c ?? 0), messageCount: Number(messages?.c ?? 0),
      explicitMemoryCount: Number(explicit?.c ?? 0),
      earliestAt: sessions?.min_at ?? null, latestAt: sessions?.max_at ?? null,
      bySource: bySource.map((r) => ({ source: r.source, count: Number(r.c) })),
    };
  });
}

export function queryLocalSessionsDb(
  db,
  { source = null, since = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  if ((source && source.startsWith("obelisk")) || !hasTable(db, "sessions")) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const where = [];
  const params = [];
  if (source) { where.push("source = ?"); params.push(source); }
  const sinceMs = parseTimeBoundMs(since, { isEnd: false });
  if (sinceMs !== null) { where.push("updated_at_ms >= ?"); params.push(sinceMs); }
  const projectSql = buildProjectFilterSql("project", project);
  if (projectSql) { where.push(projectSql.clause); params.push(...projectSql.params); }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const baseSql = `SELECT id, source, title, project, created_at, updated_at, updated_at_ms, message_count FROM sessions ${clause} ORDER BY updated_at_ms DESC`;
  return queryWithProjectFilter(db, baseSql, params, limit, isExcluded);
}

export function queryLocalSessions(
  archiveDbPath,
  { source = null, since = null, project = null, limit = 25, excludedProjects = [] } = {},
) {
  if (!fs.existsSync(archiveDbPath) || (source && source.startsWith("obelisk"))) return [];
  return withArchiveDb(archiveDbPath, (db) =>
    queryLocalSessionsDb(db, { source, since, project, limit, excludedProjects }),
  );
}

export function queryLocalRecentMessages(archiveDbPath, { sinceMs, limit, excludedProjects = [] }) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const baseSql = `SELECT m.id, m.session_id, m.source, m.role, m.content, m.created_at, m.created_at_ms,
                          s.title AS session_title, s.project
                   FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
                   WHERE m.created_at_ms >= ? ORDER BY m.created_at_ms DESC`;
  return withArchiveDb(archiveDbPath, (db) =>
    queryWithProjectFilter(db, baseSql, [sinceMs], limit, isExcluded).reverse(),
  );
}

export function queryLocalUserSessionMetadata(archiveDbPath, fetchLimit, { excludedProjects = [] } = {}) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const baseSql = `SELECT id, source, title, project, last_user_at_ms AS last_user_ms
     FROM sessions WHERE last_user_at_ms IS NOT NULL ORDER BY last_user_at_ms DESC`;
  return withArchiveDb(archiveDbPath, (db) =>
    queryWithProjectFilter(db, baseSql, [], fetchLimit, isExcluded),
  );
}

export function queryLocalUserMessagesForSessions(archiveDbPath, archiveIds, { edgeTurnLimit = null } = {}) {
  if (!archiveIds || archiveIds.length === 0 || !fs.existsSync(archiveDbPath)) return [];
  const useWindow = Number.isInteger(edgeTurnLimit) && edgeTurnLimit > 0;
  const placeholders = archiveIds.map(() => "?").join(", ");
  return withArchiveDb(archiveDbPath, (db) => {
    if (useWindow) {
      return db.prepare(
        `WITH ranked AS (
           SELECT
             session_id,
             content,
             created_at,
             created_at_ms,
             ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index ASC, created_at_ms ASC, id ASC) AS rn_asc,
             ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index DESC, created_at_ms DESC, id DESC) AS rn_desc
           FROM messages
           WHERE role = 'user' AND session_id IN (${placeholders})
         )
         SELECT session_id, content, created_at, created_at_ms, rn_asc, rn_desc
         FROM ranked
         WHERE rn_asc <= ? OR rn_desc <= ?
         ORDER BY session_id, rn_asc ASC`,
      ).all(...archiveIds, edgeTurnLimit, edgeTurnLimit);
    }
    return db.prepare(
      `SELECT session_id, content, created_at, created_at_ms
       FROM messages
       WHERE role = 'user' AND session_id IN (${placeholders})
       ORDER BY turn_index ASC, created_at_ms ASC`,
    ).all(...archiveIds);
  });
}

export function queryLocalUserConversations(archiveDbPath, fetchLimit) {
  const sessRows = queryLocalUserSessionMetadata(archiveDbPath, fetchLimit);
  if (sessRows.length === 0) return { sessions: [], messages: [] };
  const msgRows = queryLocalUserMessagesForSessions(archiveDbPath, sessRows.map((r) => r.id));
  return {
    sessions: sessRows.map((s) => ({ id: s.id, source: s.source, title: s.title, project: s.project, last_user_at: Number(s.last_user_ms) })),
    messages: msgRows,
  };
}

export function queryLocalTurnsDb(
  db,
  sessionId,
  { messageId = null, before = 3, after = 3, limit = 30, offset = 0, excludedProjects = [] } = {},
) {
  if (!hasTable(db, "sessions") || !hasTable(db, "messages")) return null;
  const isExcluded = excludedProjects && excludedProjects.length > 0 ? compileProjectMatcher(excludedProjects) : null;
  const cols = "id, turn_index, source, role, content, created_at";
  const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId);
  if (!session || (isExcluded && isExcluded(session.project))) return null;
  const totalMessages = Number(
    db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get(sessionId)?.c ?? 0,
  );
  const safeLimit = clampNonNegativeInt(limit);
  const safeOffset = clampNonNegativeInt(offset);
  const safeBefore = clampNonNegativeInt(before);
  const safeAfter = clampNonNegativeInt(after);
  if (messageId) {
    const anchor = db.prepare("SELECT turn_index FROM messages WHERE session_id = ? AND id = ?").get(sessionId, messageId);
    if (!anchor) {
      return {
        session,
        messages: [],
        anchor_found: false,
        anchor_id: messageId,
        total_messages: totalMessages,
        has_more: totalMessages > 0,
      };
    }
    const t = Number(anchor.turn_index);
    const rows = db.prepare(`SELECT ${cols} FROM messages WHERE session_id = ? AND turn_index BETWEEN ? AND ? ORDER BY turn_index ASC`)
      .all(sessionId, Math.max(0, t - safeBefore), t + safeAfter);
    const hasMore = rows.length > 0
      ? Boolean(
          db.prepare("SELECT EXISTS(SELECT 1 FROM messages WHERE session_id = ? AND turn_index > ?) AS more")
            .get(sessionId, Number(rows[rows.length - 1].turn_index))?.more,
        )
      : totalMessages > 0;
    return {
      session,
      messages: rows,
      anchor_found: true,
      anchor_id: messageId,
      total_messages: totalMessages,
      has_more: hasMore,
    };
  }
  const rows = safeLimit === 0
    ? []
    : db.prepare(`SELECT ${cols} FROM messages WHERE session_id = ? ORDER BY turn_index ASC LIMIT ? OFFSET ?`)
        .all(sessionId, safeLimit, safeOffset);
  return {
    session,
    messages: rows,
    total_messages: totalMessages,
    has_more: safeOffset + rows.length < totalMessages,
  };
}

export function queryLocalTurns(
  archiveDbPath,
  sessionId,
  { messageId = null, before = 3, after = 3, limit = 30, offset = 0, excludedProjects = [] } = {},
) {
  if (!fs.existsSync(archiveDbPath)) return null;
  return withArchiveDb(archiveDbPath, (db) =>
    queryLocalTurnsDb(db, sessionId, { messageId, before, after, limit, offset, excludedProjects }),
  );
}
