/**
 * Federated store orchestration combining local SQLite archive and Obelisk read-only DB.
 */

import fs from "node:fs";

import { compileProjectMatcher, isEnabled, normalizeExcludedProjects } from "../config.mjs";
import { embedQuery, resolveEmbeddingsConfig } from "../embeddings.mjs";
import {
  canonicalSessionKey,
  parseTimeBoundMs,
  sanitizeSingleLine,
  stripSystemWrappers,
  toIsoAndMs,
} from "../utils.mjs";
import { fuseWithRrf } from "../vector.mjs";
import {
  queryObeliskOverview,
  queryObeliskRecentMessages,
  queryObeliskSessions,
  queryObeliskSessionsDb,
  queryObeliskTurns,
  queryObeliskTurnsDb,
  queryObeliskUserMessagesForSessions,
  queryObeliskUserSessionMetadata,
  searchObeliskDb,
  searchObeliskWithDb,
  withObeliskDb,
} from "./obelisk.mjs";
import { runReadInWorker } from "./read-worker.mjs";
import {
  SQL_LIMITS,
  executeReadonlySql,
  runSqlInWorker,
  validateReadonlySql,
} from "./sql.mjs";
import {
  DEFAULT_VECTOR_SCAN_LIMIT,
  forgetExplicitMemory,
  getEmbeddingStatsDb,
  listExplicitMemories,
  listRecentForgottenMemories,
  queryLocalOverview,
  queryLocalRecentMessages,
  queryLocalSessions,
  queryLocalSessionsDb,
  queryLocalTurns,
  queryLocalTurnsDb,
  queryLocalUserMessagesForSessions,
  queryLocalUserSessionMetadata,
  saveExplicitMemory,
  searchExplicitMemoriesDb,
  searchExplicitVectorsDb,
  searchLocalDb,
  searchLocalVectorsDb,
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
    const source = m.source ?? sourceBySession?.get(m.session_id) ?? (fromObelisk ? "obelisk:unknown" : null);
    const clean = stripSystemWrappers(m.content, { source, role: "user", stripPrivateTags });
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
  { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject },
  { limit = 120 } = {},
) {
  const fetchLimit = Math.max(1, Math.min(400, Number(limit) || 120));
  const byKey = new Map();

  for (const s of queryLocalUserSessionMetadata(archiveDbPath, fetchLimit, { excludedProjects })) {
    if (isExcludedProject(s.project)) continue;
    const lastMs = Number(s.last_user_ms || 0);
    byKey.set(canonicalSessionKey(s.id), {
      session_id: s.id,
      source: s.source,
      title: sanitizeSingleLine(s.title || ""),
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
      title: sanitizeSingleLine(s.title || ""),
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

export function listSessionsWithProviders(
  { archiveDbPath, obeliskPath, excludedProjects, isExcludedProject, onWarning: ctxOnWarning = null },
  { source = null, since = null, project = null, limit = 25, includeObelisk = true, onWarning = null } = {},
  providers = syncReadProviders,
) {
  const localRows =
    source && source.startsWith("obelisk")
      ? []
      : providers.withArchiveRead(
          archiveDbPath,
          (db) => queryLocalSessionsDb(db, { source, since, project, limit, excludedProjects }),
          { fallback: [] },
        );
  const warningHandler = resolveWarningHandler(ctxOnWarning, onWarning);
  const obeliskRows =
    includeObelisk && (!source || source.startsWith("obelisk"))
      ? providers.withObeliskRead(
          obeliskPath,
          (db) => queryObeliskSessionsDb(db, { source, since, project, limit, excludedProjects }),
          { fallback: [], onWarning: warningHandler },
        )
      : [];
  const combined = [...localRows, ...obeliskRows].filter((s) => !isExcludedProject(s.project));
  return dedupeSessionsPreferLocal(combined, limit);
}

function listSessions(ctx, opts = {}) {
  return listSessionsWithProviders(ctx, opts, syncReadProviders);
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
    searchType = "text",
    queryVector = null,
    embeddingModel = null,
    maxScanRows = DEFAULT_VECTOR_SCAN_LIMIT,
    minSimilarity = 0.15,
    onWarning = null,
  } = {},
  providers = syncReadProviders,
) {
  const warningHandler = resolveWarningHandler(ctxOnWarning, onWarning);
  const queryLocal = !source || !source.startsWith("obelisk");
  const normalizedSearchType =
    searchType === "hybrid" || searchType === "vector" || searchType === "text" ? searchType : "text";
  const wantVector =
    queryLocal &&
    !rawFts &&
    (normalizedSearchType === "hybrid" || normalizedSearchType === "vector") &&
    Boolean(queryVector && queryVector.length > 0 && embeddingModel);

  const localResult = queryLocal
    ? providers.withArchiveRead(
        archiveDbPath,
        (db) => {
          let explicitHits = [];
          let localHits = [];
          let explicitVectorHits = [];
          let localVectorHits = [];
          let vectorWarning = null;
          let fellBackToLexical = false;

          if (wantVector) {
            const stats = getEmbeddingStatsDb(db, embeddingModel, queryVector.length);
            if (stats.totalForModelAndDims === 0) {
              fellBackToLexical = true;
              if (stats.totalForModel > 0) {
                vectorWarning =
                  `Embeddings dimension mismatch for model "${embeddingModel}" ` +
                  `(query dims=${queryVector.length}, indexed dims=${stats.dimensionsForModel.join(", ")}); ` +
                  "falling back to lexical FTS5 search.";
              } else if (stats.otherModels.length > 0) {
                vectorWarning =
                  `Embeddings model mismatch: no vectors indexed for model "${embeddingModel}" ` +
                  `(existing vectors use: ${stats.otherModels.join(", ")}); ` +
                  "falling back to lexical FTS5 search.";
              } else {
                vectorWarning =
                  `No embeddings indexed for model "${embeddingModel}"; ` +
                  "falling back to lexical FTS5 search.";
              }
            } else {
              explicitVectorHits = searchExplicitVectorsDb(db, {
                queryVector,
                model: embeddingModel,
                since,
                until,
                source,
                project,
                allowAncestor,
                limit,
                excludedProjects,
                maxScanRows,
                minSimilarity,
              });
              localVectorHits =
                source === "explicit"
                  ? []
                  : searchLocalVectorsDb(db, {
                      queryVector,
                      model: embeddingModel,
                      since,
                      until,
                      source,
                      project,
                      allowAncestor,
                      limit,
                      excludedProjects,
                      maxScanRows,
                      minSimilarity,
                    });
            }
          }

          const runLexical = !wantVector || normalizedSearchType === "hybrid" || fellBackToLexical;
          if (runLexical) {
            explicitHits = searchExplicitMemoriesDb(db, {
              query,
              since,
              until,
              source,
              project,
              allowAncestor,
              limit,
              rawFts,
              excludedProjects,
            });
            localHits =
              source === "explicit"
                ? []
                : searchLocalDb(db, {
                    query,
                    since,
                    until,
                    source,
                    project,
                    allowAncestor,
                    limit,
                    rawFts,
                    excludedProjects,
                  });
          }

          return {
            explicitHits,
            localHits,
            explicitVectorHits,
            localVectorHits,
            vectorWarning,
            fellBackToLexical,
          };
        },
        {
          fallback: {
            explicitHits: [],
            localHits: [],
            explicitVectorHits: [],
            localVectorHits: [],
            vectorWarning: null,
            fellBackToLexical: wantVector,
          },
        },
      )
    : {
        explicitHits: [],
        localHits: [],
        explicitVectorHits: [],
        localVectorHits: [],
        vectorWarning: null,
        fellBackToLexical: false,
      };

  if (localResult.vectorWarning && typeof warningHandler === "function") {
    warningHandler(localResult.vectorWarning);
  }

  if (wantVector && !localResult.fellBackToLexical && normalizedSearchType === "vector") {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
    return [...localResult.explicitVectorHits, ...localResult.localVectorHits]
      .filter((hit) => !isExcludedProject(hit.project))
      .sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0) || Number(b.created_at_ms || 0) - Number(a.created_at_ms || 0))
      .slice(0, safeLimit)
      .map((hit) => ({ ...hit, match_type: "vector" }));
  }

  const obHits =
    includeObelisk && source !== "explicit" && (!source || source.startsWith("obelisk"))
      ? providers.withObeliskRead(
          obeliskPath,
          (db) =>
            searchObeliskWithDb(db, {
              query,
              since,
              until,
              source,
              project,
              allowAncestor,
              limit,
              rawFts,
              excludedProjects,
              stripPrivateTags,
            }),
          { fallback: [], onWarning: warningHandler },
        )
      : [];

  const lexicalHits = [...localResult.explicitHits, ...localResult.localHits, ...obHits].filter(
    (hit) => !isExcludedProject(hit.project),
  );

  if (wantVector && !localResult.fellBackToLexical && normalizedSearchType === "hybrid") {
    const vectorHits = [...localResult.explicitVectorHits, ...localResult.localVectorHits]
      .filter((hit) => !isExcludedProject(hit.project))
      .sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0) || Number(b.created_at_ms || 0) - Number(a.created_at_ms || 0));
    return fuseWithRrf(lexicalHits, vectorHits, { limit });
  }

  return lexicalHits;
}

function searchArchive(ctx, opts = {}) {
  return searchArchiveWithProviders(ctx, opts, syncReadProviders);
}

async function hybridSearchArchive(ctx, opts = {}) {
  const {
    searchType = "hybrid",
    useReadWorker = false,
    fetchImpl = fetch,
    queryVector: providedVector = null,
    embeddingModel: providedModel = null,
    onWarning = null,
    ...restOpts
  } = opts || {};

  const normalizedSearchType =
    searchType === "hybrid" || searchType === "vector" || searchType === "text" ? searchType : "hybrid";
  const warningHandler = resolveWarningHandler(ctx.onWarning, onWarning);
  const runSearch = (searchOpts) =>
    useReadWorker
      ? runReadInWorker("search", ctx, { ...searchOpts, onWarning })
      : Promise.resolve(searchArchive(ctx, { ...searchOpts, onWarning }));

  const cleanQuery = sanitizeSingleLine(restOpts.query);
  if (normalizedSearchType === "text" || restOpts.rawFts || !cleanQuery) {
    return await runSearch({ ...restOpts, searchType: "text" });
  }

  if (restOpts.source && String(restOpts.source).startsWith("obelisk")) {
    return await runSearch({ ...restOpts, searchType: "text" });
  }

  if (providedVector && providedVector.length > 0 && providedModel) {
    const embCfg = resolveEmbeddingsConfig(ctx.cfg);
    return await runSearch({
      ...restOpts,
      searchType: normalizedSearchType,
      queryVector: providedVector,
      embeddingModel: providedModel,
      maxScanRows: restOpts.maxScanRows ?? embCfg.maxScanRows,
      minSimilarity: restOpts.minSimilarity ?? embCfg.minSimilarity,
    });
  }

  const embCfg = resolveEmbeddingsConfig(ctx.cfg);
  if (!embCfg.enabled) {
    if (normalizedSearchType === "vector" && typeof warningHandler === "function") {
      warningHandler("Embeddings are disabled; falling back to lexical FTS5 search.");
    }
    return await runSearch({ ...restOpts, searchType: "text" });
  }
  if (!embCfg.configured) {
    if (typeof warningHandler === "function") {
      warningHandler(`Embeddings enabled but not configured (${embCfg.reason}); falling back to lexical FTS5 search.`);
    }
    return await runSearch({ ...restOpts, searchType: "text" });
  }
  if (!ctx.archiveDbPath || !fs.existsSync(ctx.archiveDbPath)) {
    return await runSearch({ ...restOpts, searchType: "text" });
  }

  let embedded;
  try {
    embedded = await embedQuery(ctx.cfg, cleanQuery, { fetchImpl });
  } catch (err) {
    if (typeof warningHandler === "function") {
      warningHandler(`Embeddings query failed (${err?.message || err}); falling back to lexical FTS5 search.`);
    }
    return await runSearch({ ...restOpts, searchType: "text" });
  }

  return await runSearch({
    ...restOpts,
    searchType: normalizedSearchType,
    queryVector: embedded.vector,
    embeddingModel: embCfg.model,
    maxScanRows: restOpts.maxScanRows ?? embCfg.maxScanRows,
    minSimilarity: restOpts.minSimilarity ?? embCfg.minSimilarity,
  });
}

function saveExplicit({ archiveDbPath }, opts = {}) {
  return withArchiveDb(archiveDbPath, (db) => saveExplicitMemory(db, opts));
}

function listExplicit({ archiveDbPath }, opts = {}) {
  if (!fs.existsSync(archiveDbPath)) return [];
  return withArchiveDb(archiveDbPath, (db) => listExplicitMemories(db, opts));
}

function forgetExplicit({ archiveDbPath }, opts = {}) {
  if (!fs.existsSync(archiveDbPath)) {
    const cleanId = opts?.id ? String(opts.id).trim() : "";
    const cleanQuery = opts?.query ? String(opts.query).trim() : "";
    if (!cleanId && !cleanQuery) {
      throw new Error("Either 'id' or 'query' is required to forget a memory");
    }
    return { forgotten: false, count: 0, ids: [], memories: [] };
  }
  return withArchiveDb(archiveDbPath, (db) => forgetExplicitMemory(db, opts));
}

function recentForgotten({ archiveDbPath }, opts = {}) {
  if (!fs.existsSync(archiveDbPath)) return [];
  return withArchiveDb(archiveDbPath, (db) => listRecentForgottenMemories(db, opts));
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
    cfg,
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
    hybridSearch: (opts) => hybridSearchArchive(ctx, opts),
    recentMessages: (opts) => getRecentMessages(ctx, opts),
    recentUserSessionMetadata: (opts) => getRecentUserSessionMetadata(ctx, opts),
    loadUserMessagesForSessions: (sessionMetas, opts) => loadUserMessagesForSessions(ctx, sessionMetas, opts),
    recentUserConversations: (opts) => getRecentUserConversations(ctx, opts),
    turns: (sessionId, opts) => getTurns(ctx, sessionId, opts),
    turnsAsync: (sessionId, opts) => runReadInWorker("turns", ctx, { sessionId, turnOpts: opts }),
    saveExplicit: (opts) => saveExplicit(ctx, opts),
    listExplicit: (opts) => listExplicit(ctx, opts),
    forgetExplicit: (opts) => forgetExplicit(ctx, opts),
    recentForgotten: (opts) => recentForgotten(ctx, opts),
    sql: (statement, params, opts) => runReadonlySql(ctx, statement, params, opts),
    sqlAsync: (statement, params, opts) => runReadonlySqlAsync(ctx, statement, params, opts),
  };
}
