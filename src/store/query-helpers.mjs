/**
 * Backend-agnostic SQLite query helpers shared by local archive search,
 * explicit memory search, and the read-only Obelisk federation adapter.
 * Depends on no storage backend to preserve strict acyclic module layering.
 */

import { escapeSqlLike, hasSymbolToken } from "../utils.mjs";

// Cap the recent-row window scanned during SQL LIKE literal fallback so symbol-bearing
// queries (e.g. "C++", "C#") stay responsive on large archives without full table scans.
export const LITERAL_FALLBACK_SCAN_LIMIT = 5000;

export function clampNonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function hasTable(db, tableName) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

export function ftsReachedCandidateCap(db, ftsExpr, candidateLimit) {
  return Boolean(
    db.prepare("SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1 OFFSET ?")
      .get(ftsExpr, Math.max(0, candidateLimit - 1)),
  );
}

export function mergeFtsPhaseRows(primaryRows, fallbackRows, safeLimit) {
  if (primaryRows.length === 0) return fallbackRows.slice(0, safeLimit);
  const merged = primaryRows.slice(0, safeLimit);
  if (merged.length >= safeLimit) return merged;
  const seen = new Set(merged.map((r) => r.id));
  for (const row of fallbackRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
    if (merged.length >= safeLimit) break;
  }
  return merged;
}

export function buildLiteralMatchClause(terms, columns) {
  const parts = [];
  const params = [];
  for (const term of terms) {
    const pattern = `%${escapeSqlLike(String(term).toLowerCase())}%`;
    const colChecks = columns.map((col) => `LOWER(COALESCE(${col}, '')) LIKE ? ESCAPE '\\'`);
    parts.push(`(${colChecks.join(" OR ")})`);
    for (let i = 0; i < columns.length; i += 1) params.push(pattern);
  }
  return { clause: parts.join(" AND "), params };
}

/**
 * Execute a SELECT query with optional post-fetch project exclusion filtering.
 * When `isExcluded` is active, iterates lazily without SQL LIMIT so excluded rows
 * do not starve the requested `limit`; otherwise appends `LIMIT ?` directly in SQL.
 */
export function queryWithProjectFilter(db, baseSql, params, limit, isExcluded) {
  if (isExcluded) {
    if (limit <= 0) return [];
    const stmt = db.prepare(baseSql);
    const out = [];
    for (const row of stmt.iterate(...params)) {
      if (isExcluded(row.project)) continue;
      out.push(row);
      if (out.length >= limit) break;
    }
    return out;
  }
  return db.prepare(`${baseSql} LIMIT ?`).all(...params, limit);
}

/**
 * Two-phase literal fallback for queries containing symbol tokens that FTS5
 * unicode61 tokenizers drop (e.g. "C++ error"). Phase 1 requires all extracted
 * terms; if under-filled and symbol terms are a strict subset, phase 2 relaxes
 * to symbol-bearing terms only and merges deduplicated results.
 */
export function runTwoPhaseLiteralFallback(cleanQuery, literalTerms, safeLimit, runPhase) {
  const effectiveTerms = literalTerms.length > 0 ? literalTerms : [cleanQuery.toLowerCase()];
  const primaryRows = runPhase(effectiveTerms);
  if (primaryRows.length >= safeLimit || effectiveTerms.length <= 1) {
    return primaryRows;
  }
  const symbolTerms = effectiveTerms.filter((t) => hasSymbolToken(t));
  if (symbolTerms.length > 0 && symbolTerms.length < effectiveTerms.length) {
    const fallbackRows = runPhase(symbolTerms);
    return mergeFtsPhaseRows(primaryRows, fallbackRows, safeLimit);
  }
  return primaryRows;
}
