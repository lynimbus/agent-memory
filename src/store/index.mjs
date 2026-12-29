/**
 * Federated store orchestration combining local SQLite archive and Obelisk read-only DB.
 */

import fs from "node:fs";

import { compileProjectMatcher, isEnabled, normalizeExcludedProjects } from "../config.mjs";
import {
  canonicalSessionKey,
  parseTimeBoundMs,
  sanitizeSingleLine,
  stripPrivateTags,
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";
import {
  queryObeliskMessageByIdDb,
  queryObeliskMessagesByIdsDb,
  queryObeliskOverview,
  queryObeliskRecentMessages,
  queryObeliskSessionsDb,
  queryObeliskTimelineWindowDb,
  queryObeliskTurnsDb,
  queryObeliskUserMessagesForSessions,
  queryObeliskUserSessionMetadata,
  searchObeliskWithDb,
  withObeliskDb,
} from "./obelisk.mjs";
import { runReadInWorker } from "./read-worker.mjs";
import { resolveSourceFilter } from "./source-filter.mjs";
import {
  SQL_LIMITS,
  executeReadonlySql,
  runSqlInWorker,
  validateReadonlySql,
} from "./sql.mjs";
import {
  editExplicitMemory,
  forgetExplicitMemory,
  listExplicitMemories,
  listRecentForgottenMemories,
  queryLocalMessageByIdDb,
  queryLocalMessagesByIdsDb,
  queryLocalOverview,
  queryLocalRecentMessages,
  queryLocalSessionsDb,
  queryLocalTimelineWindowDb,
  queryLocalTurnsDb,
  queryLocalUserMessagesForSessions,
  queryLocalUserSessionMetadata,
  restoreExplicitMemory,
  saveExplicitMemory,
  searchExplicitMemoriesDb,
  searchLocalDb,
  withArchiveDb,
} from "./sqlite.mjs";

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

function appendLoadedUserMessages(
  result,
  msgRows,
  { useWindow, edgeTurnLimit, fromObelisk, sourceBySession, stripPrivateTags = true },
) {
  for (const m of msgRows) {
    let entry = result.get(m.session_id);
    if (!entry) {
      entry = { messages: [], headMessages: [], tailMessages: [], truncated: false };
      result.set(m.session_id, entry);
    }
    if (useWindow && Number(m.rn_asc) + Number(m.rn_desc) - 1 > edgeTurnLimit * 2) {
      entry.truncated = true;
    }
    const clean = fromObelisk
      ? stripSystemWrappers(m.content, {
          source: m.source ?? sourceBySession?.get(m.session_id) ?? "obelisk:unknown",
          role: "user",
          stripPrivateTags,
        })
      : String(m.content ?? "").trim();
    if (!clean) continue;
    const msg = fromObelisk
      ? (() => {
          const ts = toIsoAndMs(m.created_at);
          return { content: clean, created_at: ts.iso, created_at_ms: ts.ms };
        })()
      : { content: clean, created_at: m.created_at, created_at_ms: Number(m.created_at_ms) };
    entry.messages.push(msg);
    if (useWindow) {
      if (Number(m.rn_asc) <= edgeTurnLimit) entry.headMessages.push(msg);
      if (Number(m.rn_desc) <= edgeTurnLimit) entry.tailMessages.push(msg);
    }
  }
}

function getRecentUserSessionMetadata(
  { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, stripPrivateTags: shouldStripPrivate = true },
  { limit = 120 } = {},
) {
  const fetchLimit = Math.max(1, Math.min(400, Number(limit) || 120));
  const byKey = new Map();
  const formatTitle = (rawTitle) =>
    sanitizeSingleLine(shouldStripPrivate ? stripPrivateTags(rawTitle ?? "") : String(rawTitle ?? ""));

  for (const s of queryLocalUserSessionMetadata(archiveDbPath, fetchLimit, { excludedProjects })) {
    if (isExcludedProject(s.project)) continue;
    const lastMs = Number(s.last_user_ms || 0);
    byKey.set(canonicalSessionKey(s.id), {
      session_id: s.id,
      source: s.source,
      title: formatTitle(s.title),
      project: s.project || null,
      last_user_at: new Date(lastMs).toISOString(),
      last_user_ms: lastMs,
      origin: "archive",
    });
  }

  for (const s of queryObeliskUserSessionMetadata(obeliskPath, fetchLimit, { excludedProjects })) {
    if (isExcludedProject(s.project)) continue;
    const key = canonicalSessionKey(s.id);
    if (byKey.has(key)) continue;
    const ts = toIsoAndMs(s.last_user_at);
    byKey.set(key, {
      session_id: s.id,
      source: `obelisk:${s.source || "unknown"}`,
      title: formatTitle(s.title),
      project: s.project || null,
      last_user_at: ts.iso,
      last_user_ms: ts.ms,
      origin: "obelisk",
    });
  }

  return [...byKey.values()].sort((a, b) => b.last_user_ms - a.last_user_ms);
}

function loadUserMessagesForSessions(
  { archiveDbPath, obeliskPath, isExcludedProject, stripPrivateTags },
  sessionMetas = [],
  { edgeTurnLimit = null } = {},
) {
  const result = new Map();
  if (!sessionMetas || sessionMetas.length === 0) return result;

  const archiveIds = [];
  const obeliskIds = [];
  const sourceBySession = new Map();
  for (const meta of sessionMetas) {
    if (isExcludedProject(meta.project)) continue;
    sourceBySession.set(meta.session_id, meta.source);
    const isObelisk = meta.origin === "obelisk" || String(meta.source || "").startsWith("obelisk:");
    if (isObelisk) obeliskIds.push(meta.session_id);
    else archiveIds.push(meta.session_id);
  }

  const useWindow = Number.isInteger(edgeTurnLimit) && edgeTurnLimit > 0;
  if (archiveIds.length > 0) {
    const rows = queryLocalUserMessagesForSessions(archiveDbPath, archiveIds, { edgeTurnLimit });
    appendLoadedUserMessages(result, rows, {
      useWindow,
      edgeTurnLimit,
      fromObelisk: false,
      sourceBySession,
      stripPrivateTags,
    });
  }
  if (obeliskIds.length > 0) {
    const rows = queryObeliskUserMessagesForSessions(obeliskPath, obeliskIds, { edgeTurnLimit });
    appendLoadedUserMessages(result, rows, {
      useWindow,
      edgeTurnLimit,
      fromObelisk: true,
      sourceBySession,
      stripPrivateTags,
    });
  }
  return result;
}

function getRecentUserConversations(ctx, { limit = 120 } = {}) {
  const metas = getRecentUserSessionMetadata(ctx, { limit });
  if (metas.length === 0) return [];
  const msgsBySession = loadUserMessagesForSessions(ctx, metas);
  const results = [];
  for (const meta of metas) {
    const messages = msgsBySession.get(meta.session_id)?.messages || [];
    if (messages.length === 0) continue;
    const { origin, ...publicMeta } = meta;
    results.push({ ...publicMeta, messages });
  }
  return results;
}

function getOverview({ archiveDbPath, obeliskPath }) {
  return {
    archiveDbPath,
    local: queryLocalOverview(archiveDbPath),
    obelisk: queryObeliskOverview(obeliskPath),
  };
}

function resolveWarningHandler(ctxOnWarning, callOnWarning) {
  const hasCtx = typeof ctxOnWarning === "function";
  const hasCall = typeof callOnWarning === "function";
  if (hasCtx && hasCall) {
    return (msg) => {
      ctxOnWarning(msg);
      callOnWarning(msg);
    };
  }
  if (hasCall) return callOnWarning;
  if (hasCtx) return ctxOnWarning;
  return null;
}

const syncReadProviders = {
  withArchiveRead: (archiveDbPath, fn, { fallback = null } = {}) => {
    if (!archiveDbPath || !fs.existsSync(archiveDbPath)) return fallback;
    return withArchiveDb(archiveDbPath, fn);
  },
  withObeliskRead: (obeliskPath, fn, { fallback = null, onWarning = null } = {}) =>
    withObeliskDb(obeliskPath, fn, { fallback, onWarning }),
};

export { resolveSourceFilter };

export function listSessionsWithProviders(
  { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, stripPrivateTags = true, onWarning: ctxOnWarning = null },
  { source = null, since = null, until = null, project = null, limit = 25, includeObelisk = true, onWarning = null } = {},
  providers = syncReadProviders,
) {
  const filter = resolveSourceFilter(source);
  const localRows = filter.queryLocal
    ? providers.withArchiveRead(
        archiveDbPath,
        (db) => queryLocalSessionsDb(db, { source: filter.localSource, since, until, project, limit, excludedProjects }),
        { fallback: [] },
      )
    : [];
  const warningHandler = resolveWarningHandler(ctxOnWarning, onWarning);
  const obeliskRows =
    includeObelisk && filter.queryObelisk
      ? providers.withObeliskRead(
          obeliskPath,
          (db) =>
            queryObeliskSessionsDb(db, {
              source: filter.raw,
              since,
              until,
              project,
              limit,
              excludedProjects,
              stripPrivateTags,
            }),
          { fallback: [], onWarning: warningHandler },
        )
      : [];
  const combined = [...localRows, ...obeliskRows].filter((s) => !isExcludedProject(s.project));
  return dedupeSessionsPreferLocal(combined, limit);
}

function listSessions(ctx, opts = {}) {
  return listSessionsWithProviders(ctx, opts, syncReadProviders);
}

const RRF_K = 60;
const RRF_EXPLICIT_WEIGHT = 1.02;
const RRF_ARCHIVE_WEIGHT = 1;

function fuseFederatedSearchHits({ explicitHits, localHits, obHits, hasQuery, limit }) {
  const localSessionKeys = new Set();
  for (const hit of localHits) {
    const key = canonicalSessionKey(hit.session_id);
    if (key) localSessionKeys.add(key);
  }
  const dedupedObHits = obHits.filter((hit) => {
    const key = canonicalSessionKey(hit.session_id);
    return !key || !localSessionKeys.has(key);
  });

  const entries = [];
  const pushProviderHits = (hits, providerOrder, weight) => {
    for (let providerRank = 0; providerRank < hits.length; providerRank += 1) {
      const hit = hits[providerRank];
      entries.push({
        hit: { ...hit, provider_rank: providerRank },
        providerOrder,
        providerRank,
        rrfScore: weight / (RRF_K + providerRank),
        createdAtMs: Number(hit.created_at_ms) || 0,
      });
    }
  };

  pushProviderHits(explicitHits, 0, RRF_EXPLICIT_WEIGHT);
  pushProviderHits(localHits, 1, RRF_ARCHIVE_WEIGHT);
  pushProviderHits(dedupedObHits, 2, RRF_ARCHIVE_WEIGHT);

  if (hasQuery) {
    entries.sort(
      (a, b) =>
        b.rrfScore - a.rrfScore ||
        b.createdAtMs - a.createdAtMs ||
        a.providerOrder - b.providerOrder ||
        a.providerRank - b.providerRank,
    );
  } else {
    entries.sort(
      (a, b) =>
        b.createdAtMs - a.createdAtMs ||
        a.providerOrder - b.providerOrder ||
        a.providerRank - b.providerRank,
    );
  }

  return entries.slice(0, limit).map((entry) => entry.hit);
}

export function searchArchiveWithProviders(
  { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, stripPrivateTags, onWarning: ctxOnWarning = null },
  {
    query = "",
    since = null,
    until = null,
    source = null,
    project = null,
    allowAncestor = false,
    limit = 15,
    includeObelisk = true,
    rawFts = false,
    onWarning = null,
  } = {},
  providers = syncReadProviders,
) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 15)));
  const hasQuery = rawFts ? Boolean(String(query || "").trim()) : Boolean(sanitizeSingleLine(query));
  const filter = resolveSourceFilter(source);
  const queryArchive = filter.queryExplicit || filter.queryLocal;
  const { explicitHits, localHits } = queryArchive
    ? providers.withArchiveRead(
        archiveDbPath,
        (db) => ({
          explicitHits: filter.queryExplicit
            ? searchExplicitMemoriesDb(db, {
                query,
                since,
                until,
                source: filter.raw,
                project,
                allowAncestor,
                limit: safeLimit,
                rawFts,
                excludedProjects,
              })
            : [],
          localHits: filter.queryLocal
            ? searchLocalDb(db, {
                query,
                since,
                until,
                source: filter.localSource,
                project,
                allowAncestor,
                limit: safeLimit,
                rawFts,
                excludedProjects,
              })
            : [],
        }),
        { fallback: { explicitHits: [], localHits: [] } },
      )
    : { explicitHits: [], localHits: [] };
  const warningHandler = resolveWarningHandler(ctxOnWarning, onWarning);
  const obHits =
    includeObelisk && filter.queryObelisk
      ? providers.withObeliskRead(
          obeliskPath,
          (db) =>
            searchObeliskWithDb(db, {
              query,
              since,
              until,
              source: filter.raw,
              project,
              allowAncestor,
              limit: safeLimit,
              rawFts,
              excludedProjects,
              stripPrivateTags,
            }),
          { fallback: [], onWarning: warningHandler },
        )
      : [];
  const filterExcluded = (hits) =>
    typeof isExcludedProject === "function" ? hits.filter((hit) => !isExcludedProject(hit.project)) : hits;
  return fuseFederatedSearchHits({
    explicitHits: filterExcluded(explicitHits),
    localHits: filterExcluded(localHits),
    obHits: filterExcluded(obHits),
    hasQuery,
    limit: safeLimit,
  });
}

function searchArchive(ctx, opts = {}) {
  return searchArchiveWithProviders(ctx, opts, syncReadProviders);
}

function saveExplicit({ archiveDbPath, excludedProjects, stripPrivateTags }, opts = {}) {
  return withArchiveDb(archiveDbPath, (db) =>
    saveExplicitMemory(db, { ...opts, excludedProjects, stripPrivateTags }),
  );
}

export function listExplicitWithProviders(
  { archiveDbPath, excludedProjects = [], isExcludedProject = null },
  opts = {},
  providers = syncReadProviders,
) {
  const rows = providers.withArchiveRead(
    archiveDbPath,
    (db) => listExplicitMemories(db, { ...opts, excludedProjects }),
    { fallback: [] },
  );
  return isExcludedProject ? rows.filter((row) => !isExcludedProject(row.project)) : rows;
}

function listExplicit(ctx, opts = {}) {
  return listExplicitWithProviders(ctx, opts, syncReadProviders);
}

function editExplicit({ archiveDbPath }, opts = {}) {
  const cleanId = opts?.id ? String(opts.id).trim() : "";
  if (!cleanId) {
    throw new Error("Explicit memory 'id' is required to edit a memory");
  }
  const hasUpdate =
    opts?.content !== undefined ||
    opts?.category !== undefined ||
    opts?.project !== undefined ||
    Boolean(opts?.clearCategory) ||
    Boolean(opts?.clearProject);
  if (!hasUpdate) {
    throw new Error("At least one of 'content', 'category', or 'project' must be provided to edit a memory");
  }
  if (!fs.existsSync(archiveDbPath)) {
    throw new Error(`Explicit memory not found: ${cleanId}`);
  }
  return withArchiveDb(archiveDbPath, (db) => editExplicitMemory(db, opts));
}

function forgetExplicit({ archiveDbPath, excludedProjects, stripPrivateTags }, opts = {}) {
  if (!fs.existsSync(archiveDbPath)) {
    const cleanId = opts?.id ? String(opts.id).trim() : "";
    const cleanQuery = opts?.query ? String(opts.query).trim() : "";
    if (!cleanId && !cleanQuery) {
      throw new Error("Either 'id' or 'query' is required to forget a memory");
    }
    return {
      ...(opts?.dryRun ? { dryRun: true } : {}),
      forgotten: false,
      count: 0,
      ids: [],
      memories: [],
    };
  }
  return withArchiveDb(archiveDbPath, (db) =>
    forgetExplicitMemory(db, { ...opts, excludedProjects, stripPrivateTags }),
  );
}

function restoreExplicit({ archiveDbPath }, opts = {}) {
  if (!fs.existsSync(archiveDbPath)) {
    const cleanId = opts?.id ? String(opts.id).trim() : "";
    const cleanQuery = opts?.query ? String(opts.query).trim() : "";
    if (!cleanId && !cleanQuery) {
      throw new Error("Either 'id' or 'query' is required to restore a memory");
    }
    return { restored: false, count: 0, ids: [], memories: [] };
  }
  return withArchiveDb(archiveDbPath, (db) => restoreExplicitMemory(db, opts));
}

function recentForgotten({ archiveDbPath, excludedProjects, isExcludedProject }, opts = {}) {
  if (!fs.existsSync(archiveDbPath)) return [];
  const rows = withArchiveDb(archiveDbPath, (db) =>
    listRecentForgottenMemories(db, { ...opts, excludedProjects }),
  );
  return rows.filter((row) => !isExcludedProject(row.project));
}

function getRecentMessages(
  { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, stripPrivateTags },
  { sinceIso, limit = 400 } = {},
) {
  const sinceMs = parseTimeBoundMs(sinceIso, { isEnd: false }) ?? (Date.now() - 72 * 3_600_000);
  const localRows = queryLocalRecentMessages(archiveDbPath, { sinceMs, limit, excludedProjects });
  const localSessionKeys = new Set(localRows.map((r) => canonicalSessionKey(r.session_id)));
  const obeliskRows = queryObeliskRecentMessages(obeliskPath, {
    sinceMs,
    limit,
    excludedSessionKeys: localSessionKeys,
    excludedProjects,
    stripPrivateTags,
  });
  return [...localRows, ...obeliskRows]
    .filter((row) => !isExcludedProject(row.project))
    .sort((a, b) => a.created_at_ms - b.created_at_ms)
    .slice(-limit);
}

export function getTurnsWithProviders(
  { archiveDbPath, obeliskPath, excludedProjects, stripPrivateTags, onWarning: ctxOnWarning = null },
  sessionId,
  opts = {},
  providers = syncReadProviders,
) {
  const local = providers.withArchiveRead(
    archiveDbPath,
    (db) => queryLocalTurnsDb(db, sessionId, { ...opts, excludedProjects }),
    { fallback: null },
  );
  if (local) return local;
  const warningHandler = resolveWarningHandler(ctxOnWarning, opts?.onWarning);
  return providers.withObeliskRead(
    obeliskPath,
    (db) => queryObeliskTurnsDb(db, sessionId, { ...opts, excludedProjects, stripPrivateTags }),
    { fallback: null, onWarning: warningHandler },
  );
}

function getTurns(ctx, sessionId, opts = {}) {
  return getTurnsWithProviders(ctx, sessionId, opts, syncReadProviders);
}

function parseCompositeCandidateId(rawId) {
  if (typeof rawId !== "string" || !rawId.includes("|")) return null;
  const parts = rawId.split("|");
  if (parts.length < 3) return null;
  const source = parts[0].trim();
  const sessionId = parts[1].trim();
  const innerId = parts.slice(2).join("|").trim();
  if (!source || !sessionId || !innerId) return null;
  return { source, sessionId, innerId };
}

function compareTimelineMessages(a, b) {
  return (
    (Number(a.created_at_ms) || 0) - (Number(b.created_at_ms) || 0) ||
    String(a.id || "").localeCompare(String(b.id || ""))
  );
}

export function getTimelineWithProviders(
  ctx,
  {
    messageId = null,
    timestamp = null,
    query = null,
    before = 5,
    after = 5,
    project = null,
    source = null,
    includeObelisk = true,
    onWarning = null,
  } = {},
  providers = syncReadProviders,
) {
  const { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, stripPrivateTags = true, onWarning: ctxOnWarning = null } = ctx;
  const warningHandler = resolveWarningHandler(ctxOnWarning, onWarning);
  const safeBefore = Math.min(50, Math.max(0, Number.isInteger(before) ? before : 5));
  const safeAfter = Math.min(50, Math.max(0, Number.isInteger(after) ? after : 5));

  let anchorType = null;
  let anchorMs = null;
  let anchorIso = null;
  let anchorId = null;
  let anchorRecord = null;

  const cleanMessageId = typeof messageId === "string" ? messageId.trim() : "";
  const cleanTimestamp = typeof timestamp === "string" ? timestamp.trim() : "";
  const cleanQuery = typeof query === "string" ? query.trim() : "";

  if (cleanMessageId) {
    anchorType = "message_id";
    const parsed = parseCompositeCandidateId(cleanMessageId);
    const lookupId = parsed ? parsed.innerId : cleanMessageId;
    anchorRecord = providers.withArchiveRead(
      archiveDbPath,
      (db) => queryLocalMessageByIdDb(db, lookupId, { excludedProjects, stripPrivateTags }),
      { fallback: null },
    );
    if (!anchorRecord && includeObelisk) {
      anchorRecord = providers.withObeliskRead(
        obeliskPath,
        (db) => queryObeliskMessageByIdDb(db, lookupId, { excludedProjects, stripPrivateTags }),
        { fallback: null, onWarning: warningHandler },
      );
    }
    if (!anchorRecord || (typeof isExcludedProject === "function" && isExcludedProject(anchorRecord.project))) {
      return {
        found: false,
        anchor_type: anchorType,
        anchor_id: cleanMessageId,
        before_count: 0,
        after_count: 0,
        count: 0,
        messages: [],
      };
    }
    anchorMs = Number(anchorRecord.created_at_ms);
    anchorIso = anchorRecord.created_at;
    anchorId = anchorRecord.id;
  } else if (cleanTimestamp) {
    anchorType = "timestamp";
    anchorMs = parseTimeBoundMs(cleanTimestamp, { isEnd: false });
    if (anchorMs === null) {
      return {
        found: false,
        anchor_type: anchorType,
        anchor_timestamp: cleanTimestamp,
        before_count: 0,
        after_count: 0,
        count: 0,
        messages: [],
      };
    }
    anchorIso = new Date(anchorMs).toISOString();
  } else if (cleanQuery) {
    anchorType = "query";
    const hits = searchArchiveWithProviders(
      ctx,
      { query: cleanQuery, project, source, limit: 10, includeObelisk, onWarning: warningHandler },
      providers,
    );
    const topHit = hits.find((h) => h.source !== "explicit" && !h.explicit) || hits[0] || null;
    if (!topHit) {
      return {
        found: false,
        anchor_type: anchorType,
        query: cleanQuery,
        before_count: 0,
        after_count: 0,
        count: 0,
        messages: [],
      };
    }
    anchorMs = Number(topHit.created_at_ms);
    anchorIso = topHit.created_at || new Date(anchorMs).toISOString();
    if (topHit.source !== "explicit" && !topHit.explicit) {
      anchorId = topHit.id;
      anchorRecord = {
        id: topHit.id,
        session_id: topHit.session_id,
        session_title: topHit.session_title || "(untitled)",
        turn_index: topHit.turn_index ?? null,
        source: topHit.source,
        role: topHit.role,
        project: topHit.project || null,
        content: topHit.content,
        created_at: anchorIso,
        created_at_ms: anchorMs,
      };
    }
  } else {
    throw new Error("One of 'message_id', 'timestamp', or 'query' is required");
  }

  const filter = resolveSourceFilter(source);
  const localWindow = filter.queryLocal
    ? providers.withArchiveRead(
        archiveDbPath,
        (db) =>
          queryLocalTimelineWindowDb(db, {
            anchorMs,
            anchorId,
            before: safeBefore,
            after: safeAfter,
            source: filter.localSource,
            project,
            excludedProjects,
            stripPrivateTags,
          }),
        { fallback: { before: [], after: [] } },
      )
    : { before: [], after: [] };

  const obeliskWindow =
    includeObelisk && filter.queryObelisk
      ? providers.withObeliskRead(
          obeliskPath,
          (db) =>
            queryObeliskTimelineWindowDb(db, {
              anchorIso,
              anchorId,
              before: safeBefore,
              after: safeAfter,
              source: filter.raw,
              project,
              excludedProjects,
              stripPrivateTags,
            }),
          { fallback: { before: [], after: [] }, onWarning: warningHandler },
        )
      : { before: [], after: [] };

  const localSessionKeys = new Set();
  for (const row of [...localWindow.before, ...localWindow.after]) {
    const key = canonicalSessionKey(row.session_id);
    if (key) localSessionKeys.add(key);
  }
  if (anchorRecord && !String(anchorRecord.source || "").startsWith("obelisk:")) {
    const key = canonicalSessionKey(anchorRecord.session_id);
    if (key) localSessionKeys.add(key);
  }

  const filterMerged = (localRows, obRows) => {
    const seen = new Set(anchorId ? [anchorId] : []);
    const out = [];
    for (const row of localRows) {
      if (typeof isExcludedProject === "function" && isExcludedProject(row.project)) continue;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push({ ...row, is_anchor: false });
    }
    for (const row of obRows) {
      if (typeof isExcludedProject === "function" && isExcludedProject(row.project)) continue;
      const sessKey = canonicalSessionKey(row.session_id);
      if (sessKey && localSessionKeys.has(sessKey)) continue;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push({ ...row, is_anchor: false });
    }
    out.sort(compareTimelineMessages);
    return out;
  };

  const beforeItems = safeBefore > 0
    ? filterMerged(localWindow.before, obeliskWindow.before).slice(-safeBefore)
    : [];
  const afterItems = safeAfter > 0
    ? filterMerged(localWindow.after, obeliskWindow.after).slice(0, safeAfter)
    : [];

  const messages = [
    ...beforeItems,
    ...(anchorRecord ? [{ ...anchorRecord, is_anchor: true }] : []),
    ...afterItems,
  ];

  return {
    found: true,
    anchor_type: anchorType,
    anchor: anchorRecord
      ? {
          id: anchorRecord.id,
          session_id: anchorRecord.session_id,
          source: anchorRecord.source,
          created_at: anchorRecord.created_at,
        }
      : { timestamp: anchorIso },
    before_count: beforeItems.length,
    after_count: afterItems.length,
    count: messages.length,
    messages,
  };
}

function getTimeline(ctx, opts = {}) {
  return getTimelineWithProviders(ctx, opts, syncReadProviders);
}

export function getMessagesByIdsWithProviders(
  ctx,
  rawIds = [],
  { includeObelisk = true, onWarning = null } = {},
  providers = syncReadProviders,
) {
  const { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, stripPrivateTags = true, onWarning: ctxOnWarning = null } = ctx;
  const warningHandler = resolveWarningHandler(ctxOnWarning, onWarning);
  const ids = (Array.isArray(rawIds) ? rawIds : []).map((id) => String(id).trim()).filter(Boolean);
  if (ids.length === 0) {
    return { count: 0, requested_count: 0, messages: [], missing_ids: [] };
  }

  const parsedByRaw = new Map();
  const lookupIds = new Set();
  for (const rawId of ids) {
    lookupIds.add(rawId);
    const parsed = parseCompositeCandidateId(rawId);
    if (parsed) {
      parsedByRaw.set(rawId, parsed);
      lookupIds.add(parsed.innerId);
    }
  }

  const allLookupIds = [...lookupIds];
  const localData = providers.withArchiveRead(
    archiveDbPath,
    (db) => queryLocalMessagesByIdsDb(db, allLookupIds, { excludedProjects, stripPrivateTags }),
    { fallback: { messages: [], explicit: [] } },
  );

  const localMsgById = new Map();
  for (const row of localData.messages || []) {
    if (typeof isExcludedProject === "function" && isExcludedProject(row.project)) continue;
    localMsgById.set(row.id, row);
  }
  const localExplicitById = new Map();
  for (const row of localData.explicit || []) {
    if (typeof isExcludedProject === "function" && isExcludedProject(row.project)) continue;
    localExplicitById.set(row.id, row);
  }

  const remainingForObelisk = allLookupIds.filter(
    (id) => !localMsgById.has(id) && !localExplicitById.has(id),
  );
  const obeliskMsgById = new Map();
  if (includeObelisk && remainingForObelisk.length > 0) {
    const obRows = providers.withObeliskRead(
      obeliskPath,
      (db) => queryObeliskMessagesByIdsDb(db, remainingForObelisk, { excludedProjects, stripPrivateTags }),
      { fallback: [], onWarning: warningHandler },
    );
    for (const row of obRows) {
      if (typeof isExcludedProject === "function" && isExcludedProject(row.project)) continue;
      obeliskMsgById.set(row.id, row);
    }
  }

  const messages = [];
  const missingIds = [];
  for (const rawId of ids) {
    let record = localExplicitById.get(rawId) || localMsgById.get(rawId) || obeliskMsgById.get(rawId) || null;
    if (!record) {
      const parsed = parsedByRaw.get(rawId);
      if (parsed) {
        if (parsed.source === "explicit") {
          record = localExplicitById.get(parsed.innerId) || null;
        } else {
          record = localMsgById.get(parsed.innerId) || obeliskMsgById.get(parsed.innerId) || null;
        }
      }
    }
    if (record) {
      messages.push({ ...record });
    } else {
      missingIds.push(rawId);
    }
  }

  return {
    count: messages.length,
    requested_count: ids.length,
    messages,
    missing_ids: missingIds,
  };
}

function getMessagesByIds(ctx, ids, opts = {}) {
  return getMessagesByIdsWithProviders(ctx, ids, opts, syncReadProviders);
}

function resolveSqlTargetPath({ archiveDbPath, obeliskPath, obeliskEnabled }, target) {
  if (target === "obelisk") {
    if (!obeliskEnabled) {
      throw new Error(
        "Obelisk target is disabled in configuration. Use target 'local' to query the local archive, or enable sources.obelisk in config.",
      );
    }
    if (!obeliskPath || !fs.existsSync(obeliskPath)) {
      throw new Error(
        "Obelisk SQLite database file is missing. Check sources.obelisk.dbPath in configuration, or use target 'local'.",
      );
    }
    return obeliskPath;
  }
  if (!archiveDbPath || !fs.existsSync(archiveDbPath)) {
    throw new Error(
      "Local archive SQLite database file is missing. Run archive ingestion (e.g. 'agent-memory sync' or 'agent-memory archive') or check your configuration.",
    );
  }
  return archiveDbPath;
}

function runReadonlySql(
  ctx,
  statement,
  params = [],
  {
    target = "local",
    maxRows = SQL_LIMITS.maxRows,
    maxBytes = SQL_LIMITS.maxBytes,
    maxSqlLength = SQL_LIMITS.maxSqlLength,
    maxParams = SQL_LIMITS.maxParams,
  } = {},
) {
  const clean = validateReadonlySql(statement, params, { maxSqlLength, maxParams });
  const dbPath = resolveSqlTargetPath(ctx, target);
  const { rows } = executeReadonlySql(dbPath, clean, params, { maxRows, maxBytes, maxSqlLength, maxParams });
  return rows;
}

async function runReadonlySqlAsync(
  ctx,
  statement,
  params = [],
  {
    target = "local",
    maxRows = SQL_LIMITS.maxRows,
    maxBytes = SQL_LIMITS.maxBytes,
    maxSqlLength = SQL_LIMITS.maxSqlLength,
    maxParams = SQL_LIMITS.maxParams,
    timeoutMs = SQL_LIMITS.timeoutMs,
  } = {},
) {
  const clean = validateReadonlySql(statement, params, { maxSqlLength, maxParams });
  const dbPath = resolveSqlTargetPath(ctx, target);
  const effectiveTimeoutMs = Math.max(50, Math.floor(Number(timeoutMs) || SQL_LIMITS.timeoutMs));
  return await runSqlInWorker({ dbPath, statement: clean, params, maxRows, maxBytes, timeoutMs: effectiveTimeoutMs });
}

/**
 * Create the L2 store query API.
 * Naming boundary: aggregated summary objects (`overview()` -> `sessionCount`, `messageCount`,
 * `earliestAt`, `latestAt`, `bySource`) and config objects use `camelCase`; underlying SQLite/MCP
 * row records (`sessions()`, `search()`, `recentMessages()`, `recentUserConversations()`, `turns()`)
 * preserve `snake_case` columns (`session_id`, `created_at_ms`, `last_user_ms`, `message_count`, etc.).
 */
export function createStoreApi(cfg, { onWarning = null } = {}) {
  const obeliskEnabled = isEnabled(cfg.sources?.obelisk, false);
  const obeliskPath = obeliskEnabled ? cfg.sources.obelisk.dbPath : null;
  const excludedProjects = normalizeExcludedProjects(cfg.privacy?.excludedProjects);
  const stripPrivateTags = cfg.privacy?.stripPrivateTags !== false;
  const ctx = {
    archiveDbPath: cfg.archiveDbPath,
    obeliskPath,
    obeliskEnabled,
    excludedProjects,
    isExcludedProject: compileProjectMatcher(excludedProjects),
    stripPrivateTags,
    onWarning: typeof onWarning === "function" ? onWarning : null,
  };

  return {
    overview: () => getOverview(ctx),
    sessions: (opts) => listSessions(ctx, opts),
    sessionsAsync: (opts) => runReadInWorker("sessions", ctx, opts),
    search: (opts) => searchArchive(ctx, opts),
    searchAsync: (opts) => runReadInWorker("search", ctx, opts),
    recentMessages: (opts) => getRecentMessages(ctx, opts),
    recentUserSessionMetadata: (opts) => getRecentUserSessionMetadata(ctx, opts),
    loadUserMessagesForSessions: (sessionMetas, opts) => loadUserMessagesForSessions(ctx, sessionMetas, opts),
    recentUserConversations: (opts) => getRecentUserConversations(ctx, opts),
    turns: (sessionId, opts) => getTurns(ctx, sessionId, opts),
    turnsAsync: (sessionId, opts) => runReadInWorker("turns", ctx, { sessionId, turnOpts: opts }),
    timeline: (opts) => getTimeline(ctx, opts),
    timelineAsync: (opts) => runReadInWorker("timeline", ctx, opts),
    getMessages: (ids, opts) => getMessagesByIds(ctx, ids, opts),
    getMessagesAsync: (ids, opts) => runReadInWorker("getMessages", ctx, { ids, ...(opts || {}) }),
    saveExplicit: (opts) => saveExplicit(ctx, opts),
    editExplicit: (opts) => editExplicit(ctx, opts),
    listExplicit: (opts) => listExplicit(ctx, opts),
    listExplicitAsync: (opts) => runReadInWorker("listExplicit", ctx, opts),
    forgetExplicit: (opts) => forgetExplicit(ctx, opts),
    restoreExplicit: (opts) => restoreExplicit(ctx, opts),
    recentForgotten: (opts) => recentForgotten(ctx, opts),
    sql: (statement, params, opts) => runReadonlySql(ctx, statement, params, opts),
    sqlAsync: (statement, params, opts) => runReadonlySqlAsync(ctx, statement, params, opts),
  };
}
