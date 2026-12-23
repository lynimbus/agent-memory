/**
 * Federated store orchestration combining local SQLite archive and Obelisk read-only DB.
 */

import fs from "node:fs";

import {
  canonicalSessionKey,
  parseTimeBoundMs,
  sanitizeSingleLine,
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";
import {
  queryObeliskOverview,
  queryObeliskRecentMessages,
  queryObeliskSessions,
  queryObeliskTurns,
  queryObeliskUserConversations,
  searchObeliskDb,
} from "./obelisk.mjs";
import {
  queryLocalOverview,
  queryLocalRecentMessages,
  queryLocalSessions,
  queryLocalTurns,
  queryLocalUserConversations,
  searchLocalDb,
  withArchiveDb,
  withReadonlyDb,
} from "./sqlite.mjs";

const READONLY_SQL_RE = /^(SELECT|WITH|EXPLAIN|PRAGMA\s+table_info)/i;

function dedupeSessionsPreferLocal(sessions, limit) {
  const sorted = [...sessions].sort((a, b) => Number(b.updated_at_ms ?? 0) - Number(a.updated_at_ms ?? 0));
  const deduped = [];
  const seenKeys = new Map();
  for (const item of sorted) {
    const key = canonicalSessionKey(item.id);
    const existingIdx = seenKeys.get(key);
    if (existingIdx !== undefined) {
      const existing = deduped[existingIdx];
      if (String(existing.source).startsWith("obelisk:") && !String(item.source).startsWith("obelisk:")) {
        deduped[existingIdx] = item;
      }
      continue;
    }
    seenKeys.set(key, deduped.length);
    deduped.push(item);
  }
  return deduped.slice(0, limit).map(({ updated_at_ms, ...rest }) => rest);
}

function groupUserMessagesBySession(msgRows) {
  const msgsBySession = new Map();
  for (const m of msgRows) {
    const clean = stripSystemWrappers(m.content);
    if (!clean) continue;
    const entry = m.created_at_ms !== undefined
      ? { content: clean, created_at: m.created_at, created_at_ms: Number(m.created_at_ms) }
      : (() => {
          const ts = toIsoAndMs(m.created_at);
          return { content: clean, created_at: ts.iso, created_at_ms: ts.ms };
        })();
    let list = msgsBySession.get(m.session_id);
    if (!list) {
      list = [];
      msgsBySession.set(m.session_id, list);
    }
    list.push(entry);
  }
  return msgsBySession;
}

function collectUserConversations(targetMap, sessRows, msgRows) {
  const msgsBySession = groupUserMessagesBySession(msgRows);
  for (const s of sessRows) {
    const messages = msgsBySession.get(s.id) || [];
    if (messages.length === 0) continue;
    const ts = toIsoAndMs(s.last_user_at || messages[messages.length - 1].created_at_ms);
    targetMap.set(canonicalSessionKey(s.id), {
      session_id: s.id,
      source: s.source,
      title: sanitizeSingleLine(s.title || ""),
      project: s.project || null,
      last_user_at: ts.iso,
      last_user_ms: ts.ms,
      messages,
    });
  }
}

function getOverview({ archiveDbPath, obeliskPath }) {
  return {
    archiveDbPath,
    local: queryLocalOverview(archiveDbPath),
    obelisk: queryObeliskOverview(obeliskPath),
  };
}

function listSessions({ archiveDbPath, obeliskPath }, { source = null, since = null, limit = 25, includeObelisk = true } = {}) {
  const localRows = queryLocalSessions(archiveDbPath, { source, since, limit });
  const obeliskRows = includeObelisk ? queryObeliskSessions(obeliskPath, { source, since, limit }) : [];
  return dedupeSessionsPreferLocal([...localRows, ...obeliskRows], limit);
}

function searchArchive(
  { archiveDbPath, obeliskPath },
  { query = "", since = null, until = null, source = null, limit = 15, includeObelisk = true, rawFts = false } = {},
) {
  const queryLocal = fs.existsSync(archiveDbPath) && (!source || !source.startsWith("obelisk"));
  const localHits = queryLocal
    ? withArchiveDb(archiveDbPath, (db) => searchLocalDb(db, { query, since, until, source, limit, rawFts }))
    : [];
  const obHits = includeObelisk
    ? searchObeliskDb(obeliskPath, { query, since, until, source, limit, rawFts })
    : [];
  return [...localHits, ...obHits];
}

function getRecentMessages({ archiveDbPath, obeliskPath }, { sinceIso, limit = 400 } = {}) {
  const sinceMs = parseTimeBoundMs(sinceIso, { isEnd: false }) ?? (Date.now() - 72 * 3_600_000);
  const localRows = queryLocalRecentMessages(archiveDbPath, { sinceMs, limit });
  const localSessionKeys = new Set(localRows.map((r) => canonicalSessionKey(r.session_id)));
  const obeliskRows = queryObeliskRecentMessages(obeliskPath, {
    sinceMs,
    limit,
    excludedSessionKeys: localSessionKeys,
  });
  return [...localRows, ...obeliskRows]
    .sort((a, b) => a.created_at_ms - b.created_at_ms)
    .slice(-limit);
}

function getRecentUserConversations({ archiveDbPath, obeliskPath }, { limit = 120 } = {}) {
  const fetchLimit = Math.max(1, Math.min(400, Number(limit) || 120));
  const byKey = new Map();

  const local = queryLocalUserConversations(archiveDbPath, fetchLimit);
  collectUserConversations(byKey, local.sessions, local.messages);

  const obelisk = queryObeliskUserConversations(obeliskPath, { fetchLimit, existingSessionKeys: byKey });
  collectUserConversations(byKey, obelisk.sessions, obelisk.messages);

  return [...byKey.values()].sort((a, b) => b.last_user_ms - a.last_user_ms);
}

function getTurns({ archiveDbPath, obeliskPath }, sessionId, opts = {}) {
  const local = queryLocalTurns(archiveDbPath, sessionId, opts);
  if (local) return local;
  return queryObeliskTurns(obeliskPath, sessionId, opts);
}

function runReadonlySql({ archiveDbPath, obeliskPath }, statement, params = [], { target = "local" } = {}) {
  const clean = String(statement ?? "").trim();
  if (!READONLY_SQL_RE.test(clean)) {
    throw new Error("Only read-only SQL (SELECT / WITH / EXPLAIN / PRAGMA table_info) is allowed");
  }
  const dbPath = target === "obelisk" ? obeliskPath : archiveDbPath;
  return withReadonlyDb(dbPath, (db) => db.prepare(clean).all(...params));
}

export function createStoreApi(cfg) {
  const obeliskPath = cfg.sources?.obelisk?.enable ? cfg.sources.obelisk.dbPath : null;
  const ctx = { archiveDbPath: cfg.archiveDbPath, obeliskPath };

  return {
    overview: () => getOverview(ctx),
    sessions: (opts) => listSessions(ctx, opts),
    search: (opts) => searchArchive(ctx, opts),
    recentMessages: (opts) => getRecentMessages(ctx, opts),
    recentUserConversations: (opts) => getRecentUserConversations(ctx, opts),
    turns: (sessionId, opts) => getTurns(ctx, sessionId, opts),
    sql: (statement, params, opts) => runReadonlySql(ctx, statement, params, opts),
  };
}
