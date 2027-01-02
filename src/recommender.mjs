/**
 * L1 Side-Model Recommender (inspired by @code_hiyouga's recommender view of memory).
 * Instead of betting on the main LLM to remember to search memory, this module:
 *   1. Skips low-information / chit-chat prompts in <1ms.
 *   2. Over-fetches compact candidates from L2 (local archive + Obelisk FTS5).
 *   3. Asks a fast side-model (e.g. Magpie `deepseek-flash`, configurable timeout
 *      budget, default 4500ms in `src/config.mjs`) to pick 0..3 genuinely useful
 *      background snippets — falling back cleanly to deterministic heuristic
 *      ranking on timeout or network error.
 */

import fs from "node:fs";
import {
  isEnabled,
  isProjectExcluded,
  matchesProjectFilter,
  normalizeExcludedProjects,
  normalizeProjectPath,
} from "./config.mjs";
import { scoreCandidates } from "./decision-model.mjs";
import {
  DEFAULT_LANGUAGE,
  formatHeuristicReason,
  getRecallIntroHeader,
  getRecommenderFallbackReason,
  normalizeLanguage,
} from "./i18n.mjs";
import { createStoreApi } from "./store.mjs";
import {
  DEFAULT_NEIGHBOR_MAX_CHARS,
  formatExpandedContext,
  normalizeNeighborMaxBytes,
  normalizeNeighborMaxChars,
  normalizeNeighborTurns,
  truncateTextToBudget,
} from "./store/neighbors.mjs";
import {
  canonicalSessionKey,
  extractFocusedSnippet,
  extractQueryTerms,
  isLowInformationQuery,
  isStopwordOnlyQuery,
  sanitizeSingleLine,
  stripPrivateTags,
  toIsoAndMs,
} from "./utils.mjs";

const MAX_CANDIDATE_CAP = 60;
const DEFAULT_L1_FALLBACK_THRESHOLD = 2;
const DEFAULT_L1_MAX_PICKS = 2;
const DEFAULT_L1_MAX_ENTRIES = 40;
const INDEX_ENTRY_RE = /^-\s*\[([^\]]+)\]\s*(.+)$/;

function candidateId(hit) {
  return `${hit.source}|${hit.session_id}|${hit.id}`;
}

const HEURISTIC_TERM_DENOM_CAP = 4;
const HEURISTIC_TERM_COVERAGE_WEIGHT = 0.72;
const HEURISTIC_TITLE_HIT_BONUS = 0.12;
const HEURISTIC_PROJECT_MATCH_BONUS = 0.12;
const HEURISTIC_RANK_DECAY_BASE = 0.08;
const HEURISTIC_RANK_DECAY_FLOOR = 0.02;
const HEURISTIC_RANK_DECAY_SLOPE = 0.3;
const HEURISTIC_RECENCY_WEIGHT = 0.06;
const HEURISTIC_RECENCY_HALF_LIFE_DAYS = 30;
const MS_PER_DAY = 86_400_000;

function resolveScoringTerms(query) {
  const clean = sanitizeSingleLine(query);
  const terms = extractQueryTerms(clean);
  if (terms.length > 0) return terms;
  if (clean && !isStopwordOnlyQuery(clean)) return [clean.toLowerCase()];
  return [];
}

export function scoreHeuristic(
  hits,
  query,
  {
    maxSelected = 3,
    minScore = 0.28,
    snippetChars = 240,
    nowMs = Date.now(),
    cwd = null,
    project = null,
    language = DEFAULT_LANGUAGE,
    terms: precomputedTerms = null,
  } = {},
) {
  const terms = Array.isArray(precomputedTerms) ? precomputedTerms : resolveScoringTerms(query);
  if (terms.length === 0) return [];

  const activeProject = normalizeProjectPath(project || cwd);
  const allowAncestor = !normalizeProjectPath(project);
  const denom = Math.max(1, Math.min(terms.length, HEURISTIC_TERM_DENOM_CAP));
  const scored = [];
  const seenSession = new Set();

  for (let i = 0; i < hits.length; i += 1) {
    const h = hits[i];
    const titleLower = String(h.session_title || "").toLowerCase();
    const categoryLower = h.category ? String(h.category).toLowerCase() : "";
    const projectLower = h.project ? String(h.project).toLowerCase() : "";
    const hasNeighbors = Array.isArray(h.neighbors) && h.neighbors.length > 0;
    let contentLower = null;
    let matched = 0;
    let titleHit = false;
    for (const t of terms) {
      if (titleLower.includes(t)) {
        matched += 1;
        titleHit = true;
      } else if (
        (categoryLower && categoryLower.includes(t)) ||
        (projectLower && projectLower.includes(t))
      ) {
        matched += 1;
      } else {
        if (contentLower === null) {
          contentLower = String((hasNeighbors && h.context_content) ? h.context_content : h.content || "").toLowerCase();
        }
        if (contentLower.includes(t)) {
          matched += 1;
        }
      }
    }
    if (matched === 0) continue;

    const projectMatch = Boolean(activeProject && matchesProjectFilter(h.project, activeProject, { allowAncestor }));
    let score = Math.min(1, matched / denom) * HEURISTIC_TERM_COVERAGE_WEIGHT;
    if (titleHit) score += HEURISTIC_TITLE_HIT_BONUS;
    if (projectMatch) score += HEURISTIC_PROJECT_MATCH_BONUS;
    if (h.source === "explicit" || h.explicit) score += 0.08;
    const rankPos =
      Number.isInteger(h.provider_rank) && h.provider_rank >= 0 ? h.provider_rank : i;
    score += Math.max(
      HEURISTIC_RANK_DECAY_FLOOR,
      HEURISTIC_RANK_DECAY_BASE / (1 + rankPos * HEURISTIC_RANK_DECAY_SLOPE),
    );
    const ageDays = Math.max(0, (nowMs - Number(h.created_at_ms || 0)) / MS_PER_DAY);
    score += HEURISTIC_RECENCY_WEIGHT / (1 + ageDays / HEURISTIC_RECENCY_HALF_LIFE_DAYS);

    const rounded = Math.round(Math.min(1, score) * 100) / 100;
    if (rounded < minScore) continue;

    scored.push({
      id: candidateId(h),
      hit: h,
      score: rounded,
      projectMatch,
      reason: formatHeuristicReason(matched, h.source, language),
      summary: "",
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.projectMatch) - Number(a.projectMatch) ||
      b.hit.created_at_ms - a.hit.created_at_ms,
  );

  const selected = [];
  for (const s of scored) {
    if (selected.length >= maxSelected) break;
    const sessKey = canonicalSessionKey(s.hit.session_id);
    if (seenSession.has(sessKey)) continue;
    seenSession.add(sessKey);
    s.summary = extractFocusedSnippet(s.hit.content, terms, snippetChars);
    selected.push(s);
  }
  return selected;
}

function buildExpandedSummary(hit, terms, snippetChars, neighborMaxChars, neighborMaxBytes = null) {
  const hasNeighbors = Array.isArray(hit?.neighbors) && hit.neighbors.length > 0;
  if (!hasNeighbors) {
    return terms.length > 0
      ? extractFocusedSnippet(hit.content, terms, snippetChars)
      : sanitizeSingleLine(hit.content);
  }
  const focusedHit = terms.length > 0
    ? extractFocusedSnippet(hit.content, terms, snippetChars)
    : sanitizeSingleLine(hit.content).slice(0, snippetChars);
  const expanded = formatExpandedContext({ ...hit, content: focusedHit }, hit.neighbors, { singleLine: true });
  const totalBudget = Math.max(320, snippetChars + normalizeNeighborMaxChars(neighborMaxChars) + 48);
  return neighborMaxBytes ? truncateTextToBudget(expanded, totalBudget, neighborMaxBytes) : truncateTextToBudget(expanded, totalBudget);
}

export function parseIndexEntries(indexMd, { maxEntries = DEFAULT_L1_MAX_ENTRIES } = {}) {
  const lines = String(indexMd ?? "").split(/\r?\n/);
  const entries = [];
  const seenSessions = new Set();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = INDEX_ENTRY_RE.exec(trimmed);
    if (!match) continue;
    const metaParts = match[1].split("|").map((s) => s.trim()).filter(Boolean);
    const desc = sanitizeSingleLine(match[2]);
    if (metaParts.length === 0 || !desc) continue;

    let date = "";
    let source = "";
    let sessionId = "";
    if (metaParts.length >= 3) {
      [date, source, sessionId] = metaParts;
    } else if (metaParts.length === 2) {
      if (/^\d{4}-\d{2}-\d{2}/.test(metaParts[0])) {
        [date, sessionId] = metaParts;
      } else {
        [source, sessionId] = metaParts;
      }
    } else {
      sessionId = metaParts[0];
    }

    sessionId = String(sessionId || "").trim();
    if (!sessionId) continue;
    const dedupeKey = canonicalSessionKey(sessionId);
    if (seenSessions.has(dedupeKey)) continue;
    seenSessions.add(dedupeKey);

    entries.push({
      idx: entries.length,
      date,
      source,
      sessionId,
      text: desc,
      rawLine: trimmed,
    });
    if (entries.length >= maxEntries) break;
  }

  return entries;
}

function readIndexMd(cfg) {
  const indexPath = cfg?.indexMdPath;
  if (!indexPath || !fs.existsSync(indexPath)) return "";
  return fs.readFileSync(indexPath, "utf8").trim();
}

function createSessionsListGetter(store, { useReadWorker = false } = {}) {
  let sessionsListPromise = null;
  return () => {
    if (!sessionsListPromise) {
      const sessionsFn =
        useReadWorker && typeof store.sessionsAsync === "function"
          ? (opts) => store.sessionsAsync(opts)
          : (opts) => store.sessions(opts);
      sessionsListPromise = Promise.resolve().then(() => sessionsFn({ limit: 100 }));
    }
    return sessionsListPromise;
  };
}

async function resolveSessionForIndexEntry(
  store,
  entry,
  { useReadWorker = false, getSessionsList = null } = {},
) {
  const turnsFn =
    useReadWorker && typeof store.turnsAsync === "function"
      ? (sid, opts) => store.turnsAsync(sid, opts)
      : (sid, opts) => store.turns(sid, opts);

  const exact = await turnsFn(entry.sessionId, { limit: 6 });
  if (exact && Array.isArray(exact.messages) && exact.messages.length > 0) {
    return exact;
  }

  // Support short session IDs recorded in INDEX.md (e.g. `agy:f5d07e51`)
  const targetKey = canonicalSessionKey(entry.sessionId);
  if (targetKey.length < 4) return null;

  const candidates = getSessionsList
    ? await getSessionsList()
    : await (useReadWorker && typeof store.sessionsAsync === "function"
        ? store.sessionsAsync({ limit: 100 })
        : store.sessions({ limit: 100 }));
  const matched = (candidates || []).find(
    (s) =>
      s.id === entry.sessionId ||
      s.id.startsWith(entry.sessionId) ||
      canonicalSessionKey(s.id).startsWith(targetKey),
  );
  if (!matched) return null;
  const fallback = await turnsFn(matched.id, { limit: 6 });
  if (fallback && Array.isArray(fallback.messages) && fallback.messages.length > 0) {
    return fallback;
  }
  return null;
}

function buildHitFromIndexTurnRes(turnRes, entry, score, project) {
  if (!turnRes || !turnRes.session) return null;
  const session = turnRes.session;
  if (project && !matchesProjectFilter(session.project, project)) return null;

  const msgs = turnRes.messages.filter((m) => m.role !== "tool");
  const chosen = msgs.length > 0 ? msgs : turnRes.messages;
  const anchorMsg = chosen[chosen.length - 1] || turnRes.messages[0];
  const combinedContent = chosen
    .slice(0, 4)
    .map((m) => `${m.role}: ${sanitizeSingleLine(m.content)}`)
    .join(" | ");
  const ts = toIsoAndMs(anchorMsg.created_at || entry.date || undefined);

  return {
    id: anchorMsg.id || `${session.id}:l1`,
    session_id: session.id,
    session_title: session.title || entry.text.slice(0, 60),
    project: session.project || null,
    turn_index: Number(anchorMsg.turn_index ?? 0),
    source: session.source || entry.source || "l1",
    role: anchorMsg.role || "assistant",
    content: combinedContent || entry.text,
    created_at: ts.iso,
    created_at_ms: ts.ms,
    rank: 0,
    _l1Score: score,
    _l1Fallback: true,
  };
}

function resolveRecommenderEndpoint(cfg) {
  return {
    apiUrl: cfg.recommender?.apiUrl || cfg.apiUrl,
    apiKey: cfg.recommender?.apiKey ?? cfg.apiKey ?? null,
    model: cfg.recommender?.model,
  };
}

export async function callRecommenderLlm(
  { prompt, cwd, project, indexSnippet, manifest, maxSelected, language = DEFAULT_LANGUAGE },
  { apiUrl, apiKey, model, timeoutMs = 2500, fetchImpl = fetch } = {},
) {
  const res = await scoreCandidates(
    {
      prompt,
      cwd,
      project,
      indexSnippet,
      candidates: (manifest || []).map((m, i) => ({
        idx: Number.isInteger(m.idx) ? m.idx : i,
        source: m.source,
        date: m.date,
        title: m.title,
        project: m.project,
        text: m.snippet ?? m.text ?? "",
      })),
      maxSelected,
      minScore: 0,
      language,
    },
    {
      apiUrl,
      apiKey,
      model,
      timeoutMs,
      fetchImpl,
    },
  );
  return res.scores;
}

/**
 * Format a single recalled hit for MCP/CLI consumers.
 * Naming boundary: item-level SQLite/MCP contract identifiers (`session_id`, `message_id`)
 * stay `snake_case`, while top-level recommendation summaries (`candidateCount`, `fallbackReason`)
 * and config objects use `camelCase`.
 */
function formatMemoryItem(hit, { summary, reason, score = null, maxBodyChars = 320, maxBodyBytes = null }) {
  const date = String(hit.created_at || "").slice(0, 10) || "unknown";
  const title = sanitizeSingleLine(hit.session_title || "(untitled)").slice(0, 60);
  const rawBody = sanitizeSingleLine(summary || hit.content);
  const body =
    maxBodyBytes !== null && maxBodyBytes > 0
      ? truncateTextToBudget(rawBody, maxBodyChars, maxBodyBytes)
      : rawBody.slice(0, maxBodyChars);
  const refSuffix =
    hit.source === "explicit" || hit.explicit
      ? `(memory_id=${hit.id})`
      : `(session=${hit.session_id})`;
  const hasNeighbors = Array.isArray(hit.neighbors) && hit.neighbors.length > 0;
  return {
    id: candidateId(hit),
    content: `[${hit.source} | ${date} | ${title}] ${body} ${refSuffix}`,
    source: hit.source,
    session_id: hit.session_id,
    message_id: hit.id,
    timestamp: hit.created_at,
    score,
    reason,
    ...(hasNeighbors ? { neighbors: hit.neighbors } : {}),
  };
}

export function renderRecalledBlock(memories, { language = DEFAULT_LANGUAGE } = {}) {
  if (!memories || memories.length === 0) return "";
  const header = getRecallIntroHeader(language);
  const lines = [
    header,
    ...memories.map((m) => `- ${m.content}`),
  ];
  return lines.join("\n");
}

function countUniqueCandidates(rawHits) {
  const seenIds = new Set();
  const seenSessions = new Set();
  let count = 0;
  for (const h of rawHits) {
    const id = candidateId(h);
    const sessKey = canonicalSessionKey(h.session_id);
    if (seenIds.has(id) || seenSessions.has(sessKey)) continue;
    seenIds.add(id);
    seenSessions.add(sessKey);
    count += 1;
  }
  return count;
}

function buildCandidateManifest(
  rawHits,
  terms,
  snippetChars,
  maxCandidates = Infinity,
  neighborMaxChars = DEFAULT_NEIGHBOR_MAX_CHARS,
  neighborMaxBytes = null,
) {
  const hitByIdx = [];
  const seenIds = new Set();
  const seenManifestSessions = new Set();
  const manifest = [];
  let candidateCount = 0;
  for (const h of rawHits) {
    const id = candidateId(h);
    const sessKey = canonicalSessionKey(h.session_id);
    if (seenIds.has(id) || seenManifestSessions.has(sessKey)) continue;
    seenIds.add(id);
    seenManifestSessions.add(sessKey);
    candidateCount += 1;
    if (manifest.length >= maxCandidates) continue;
    const idx = hitByIdx.length;
    hitByIdx.push(h);
    const hasNeighbors = Array.isArray(h.neighbors) && h.neighbors.length > 0;
    manifest.push({
      idx,
      source: h.source,
      date: String(h.created_at || "").slice(0, 10),
      title: sanitizeSingleLine(h.session_title || "").slice(0, 60),
      ...(h.project ? { project: sanitizeSingleLine(h.project).slice(0, 120) } : {}),
      role: h.role,
      snippet: hasNeighbors
        ? buildExpandedSummary(h, terms, snippetChars, neighborMaxChars, neighborMaxBytes)
        : extractFocusedSnippet(h.content, terms, snippetChars),
    });
  }
  return { hitByIdx, manifest, candidateCount };
}

async function retrieveCandidates(
  searchFn,
  {
    cleanPrompt,
    cleanProject,
    cleanCwd,
    since = null,
    until = null,
    source = null,
    safeLimit,
    candidateCap,
    rawMode = false,
    neighborTurns = 0,
    neighborMaxChars = DEFAULT_NEIGHBOR_MAX_CHARS,
    neighborMaxBytes = null,
  },
) {
  const filterOpts = {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(source ? { source } : {}),
    maxPerSession: rawMode ? null : 1,
    ...(neighborTurns > 0 ? { neighborTurns, neighborMaxChars } : {}),
    ...(neighborTurns > 0 && neighborMaxBytes ? { neighborMaxBytes } : {}),
  };
  if (cleanProject) {
    return await searchFn({
      query: cleanPrompt,
      project: cleanProject,
      ...filterOpts,
      limit: candidateCap,
      includeObelisk: true,
    });
  }
  if (!cleanCwd) {
    return await searchFn({
      query: cleanPrompt,
      ...filterOpts,
      limit: candidateCap,
      includeObelisk: true,
    });
  }

  const projectHits = await searchFn({
    query: cleanPrompt,
    project: cleanCwd,
    allowAncestor: true,
    includeGlobalExplicit: true,
    ...filterOpts,
    limit: candidateCap,
    includeObelisk: true,
  });
  if (projectHits.length === 0) {
    return await searchFn({
      query: cleanPrompt,
      ...filterOpts,
      limit: candidateCap,
      includeObelisk: true,
    });
  }
  const sufficientProjectHits = rawMode
    ? projectHits.length >= safeLimit
    : new Set(projectHits.map((h) => canonicalSessionKey(h.session_id))).size >= safeLimit;
  if (sufficientProjectHits) {
    return projectHits;
  }

  const globalHits = await searchFn({
    query: cleanPrompt,
    ...filterOpts,
    limit: candidateCap,
    includeObelisk: true,
  });

  const merged = [...projectHits];
  const seenIds = new Set(projectHits.map((h) => candidateId(h)));
  const maxMerged = Math.max(candidateCap, projectHits.length);
  for (const hit of globalHits) {
    const id = candidateId(hit);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    merged.push(hit);
    if (merged.length >= maxMerged) break;
  }
  return merged;
}

async function selectWithLlmOrFallback({
  cfg,
  store,
  rawHits,
  descriptors,
  candidates,
  indexSnippet = "",
  hasL1Candidates = false,
  initialUniqueCount = 0,
  ftsSessionKeys = new Set(),
  cleanPrompt,
  terms,
  cwd,
  project,
  limit,
  mode,
  language,
  remainingTimeoutMs,
  effectiveTimeoutMs,
  fetchImpl,
  decisionAdapter = null,
  useReadWorker = false,
  neighborTurns = 0,
  neighborMaxChars = DEFAULT_NEIGHBOR_MAX_CHARS,
  neighborMaxBytes = null,
  onWarning = null,
}) {
  const expandedBodyCap =
    neighborTurns > 0
      ? Math.max(320, cfg.recommender.snippetChars + normalizeNeighborMaxChars(neighborMaxChars) + 48)
      : 320;
  const formatHit = (hit, meta) => {
    const hasNeighbors = neighborTurns > 0 && Array.isArray(hit.neighbors) && hit.neighbors.length > 0;
    return formatMemoryItem(hit, {
      ...meta,
      summary: hasNeighbors
        ? buildExpandedSummary(hit, terms, cfg.recommender.snippetChars, neighborMaxChars, neighborMaxBytes)
        : meta.summary,
      maxBodyChars: hasNeighbors ? expandedBodyCap : 320,
      maxBodyBytes: hasNeighbors ? neighborMaxBytes : null,
    });
  };
  let selectedItems = null;
  let usedMode = mode;
  let fallback = false;
  let fallbackReason = null;
  let decisionProtocol = null;
  let decisionModel = null;
  let decisionLatencyMs = null;
  let decisionUsage = null;
  let resolvedL1Count = 0;

  if (mode === "auto" || mode === "llm") {
    try {
      const budgetMs = remainingTimeoutMs();
      if (budgetMs <= 0) {
        throw new Error(`Recommender timeout budget exhausted (${effectiveTimeoutMs}ms)`);
      }
      const endpoint = resolveRecommenderEndpoint(cfg);
      const l1MinScore = cfg.recommender?.minScore ?? 0.25;
      const isL1Only = initialUniqueCount === 0 && hasL1Candidates;
      const scoreRes = await scoreCandidates(
        {
          prompt: cleanPrompt,
          cwd,
          project,
          ...(indexSnippet ? { indexSnippet } : {}),
          candidates,
          maxSelected: isL1Only ? Math.min(DEFAULT_L1_MAX_PICKS, limit) : limit,
          minScore: isL1Only ? l1MinScore : 0,
          language,
        },
        {
          apiUrl: endpoint.apiUrl,
          apiKey: endpoint.apiKey,
          model: endpoint.model,
          timeoutMs: budgetMs,
          fetchImpl,
          adapter: decisionAdapter,
        },
      );
      decisionProtocol = scoreRes.protocol;
      decisionModel = scoreRes.model;
      decisionLatencyMs = scoreRes.latencyMs;
      decisionUsage = scoreRes.usage ?? null;

      // Resolve only picked INDEX.md entries concurrently with a single shared lazy sessions(limit=100) cache.
      const indexPicks = [];
      for (let i = 0; i < scoreRes.scores.length; i += 1) {
        const p = scoreRes.scores[i];
        const desc = descriptors[Number(p.idx)];
        if (!desc || desc.kind !== "index") continue;
        const pickScore = typeof p.score === "number" ? p.score : 0.8;
        if (pickScore < l1MinScore) continue;
        indexPicks.push({ scoreIdx: i, entry: desc.entry, score: pickScore });
      }

      const resolvedByScoreIdx = new Map();
      if (indexPicks.length > 0) {
        const getSessionsList = createSessionsListGetter(store, { useReadWorker });
        const resolvedList = await Promise.all(
          indexPicks.map(async (item) => {
            try {
              const turnRes = await resolveSessionForIndexEntry(store, item.entry, {
                useReadWorker,
                getSessionsList,
              });
              return {
                scoreIdx: item.scoreIdx,
                hit: buildHitFromIndexTurnRes(turnRes, item.entry, item.score, project),
              };
            } catch (err) {
              if (onWarning) {
                onWarning(`L1 session resolution skipped (${item.entry.sessionId}): ${err?.message || String(err)}`);
              }
              return { scoreIdx: item.scoreIdx, hit: null };
            }
          }),
        );
        for (const r of resolvedList) {
          if (r.hit) resolvedByScoreIdx.set(r.scoreIdx, r.hit);
        }
      }

      selectedItems = [];
      const seenSessions = new Set();
      for (let i = 0; i < scoreRes.scores.length; i += 1) {
        if (selectedItems.length >= limit) break;
        const p = scoreRes.scores[i];
        const desc = descriptors[Number(p.idx)];
        if (!desc) continue;

        if (desc.kind === "fts") {
          const hit = desc.hit;
          const sessKey = canonicalSessionKey(hit.session_id);
          if (seenSessions.has(sessKey)) continue;
          seenSessions.add(sessKey);
          selectedItems.push(
            formatHit(hit, {
              summary: extractFocusedSnippet(hit.content, terms, cfg.recommender.snippetChars),
              reason: getRecommenderFallbackReason(language),
              score: typeof p.score === "number" ? p.score : 0.9,
            }),
          );
        } else {
          const hit = resolvedByScoreIdx.get(i);
          if (!hit) continue;
          const sessKey = canonicalSessionKey(hit.session_id);
          if (seenSessions.has(sessKey)) continue;
          seenSessions.add(sessKey);
          if (!ftsSessionKeys.has(sessKey)) {
            resolvedL1Count += 1;
          }
          selectedItems.push(
            formatHit(hit, {
              summary: extractFocusedSnippet(hit.content, terms, cfg.recommender.snippetChars),
              reason: getRecommenderFallbackReason(language),
              score: typeof p.score === "number" ? p.score : 0.8,
            }),
          );
        }
      }
      usedMode = "llm";
    } catch (err) {
      if (mode === "llm") throw err;
      if (rawHits.length === 0) {
        if (onWarning) {
          onWarning(`L1 INDEX fallback skipped: ${err?.message || String(err)}`);
        }
        selectedItems = [];
        usedMode = mode;
      } else {
        fallback = true;
        fallbackReason = err?.message || String(err);
        usedMode = "heuristic";
      }
    }
  }

  if (selectedItems === null) {
    const heur = scoreHeuristic(rawHits, cleanPrompt, {
      maxSelected: limit,
      minScore: cfg.recommender.minScore,
      snippetChars: cfg.recommender.snippetChars,
      cwd,
      project,
      language,
      terms,
    });
    selectedItems = heur.map((s) => formatHit(s.hit, s));
    usedMode = "heuristic";
  }

  return {
    selectedItems,
    usedMode,
    fallback,
    fallbackReason,
    decisionProtocol,
    decisionModel,
    decisionLatencyMs,
    decisionUsage,
    resolvedL1Count,
  };
}

export async function recommendContext(
  cfg,
  {
    prompt = "",
    cwd = null,
    project = null,
    source = null,
    since = null,
    until = null,
    limit = cfg.recommender.maxSelected,
    mode = cfg.recommender.mode,
    timeoutMs = cfg.recommender.timeoutMs,
    fetchImpl = fetch,
    decisionAdapter = null,
    explicit = false,
    store = null,
    useReadWorker = false,
    neighborTurns = cfg.recommender?.neighborTurns ?? 0,
    neighborMaxChars = cfg.recommender?.neighborMaxChars ?? DEFAULT_NEIGHBOR_MAX_CHARS,
    neighborMaxBytes = null,
  } = {},
) {
  const safeNeighborTurns = normalizeNeighborTurns(neighborTurns);
  const safeNeighborMaxChars = normalizeNeighborMaxChars(neighborMaxChars);
  const safeNeighborMaxBytes = normalizeNeighborMaxBytes(neighborMaxBytes);
  const excludedProjects = normalizeExcludedProjects(cfg.privacy?.excludedProjects);
  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const sanitizedPrompt = shouldStripPrivate ? stripPrivateTags(prompt) : String(prompt ?? "");
  const cleanPrompt = sanitizeSingleLine(sanitizedPrompt);
  const cleanCwd = normalizeProjectPath(cwd) || null;
  const cleanProject = normalizeProjectPath(project) || null;
  const cleanSource = typeof source === "string" ? source.trim() || null : null;
  const cleanSince = typeof since === "string" ? since.trim() || null : since ?? null;
  const cleanUntil = typeof until === "string" ? until.trim() || null : until ?? null;
  const isRawMode = mode === "raw";
  const hasRawFilter = Boolean(cleanSince || cleanUntil || cleanSource || cleanProject);
  const recommenderEnabled = isEnabled(cfg.recommender);
  let skipReason = null;
  if (
    (cleanCwd && isProjectExcluded(cleanCwd, excludedProjects)) ||
    (cleanProject && isProjectExcluded(cleanProject, excludedProjects))
  ) {
    skipReason = "excluded_project";
  } else if (!isRawMode && !explicit && !recommenderEnabled) {
    skipReason = "disabled";
  } else if (mode === "off") {
    skipReason = "mode_off";
  } else if (!cleanPrompt && !(isRawMode && hasRawFilter)) {
    skipReason = "empty_query";
  } else if (!explicit && !isRawMode && isLowInformationQuery(cleanPrompt)) {
    skipReason = "low_information";
  }
  if (skipReason) {
    return { memories: [], rendered: "", mode: "skipped", skipReason, fallback: false, candidateCount: 0 };
  }

  const effectiveMode = !isRawMode && !recommenderEnabled ? "heuristic" : mode;

  const maxLimit = isRawMode ? 100 : 20;
  const safeLimit = Math.max(1, Math.min(maxLimit, Math.trunc(Number(limit) || cfg.recommender.maxSelected || 3)));
  const baseCandidates = Math.max(1, Math.trunc(Number(cfg.recommender.maxCandidates) || 14));
  const candidateCap = isRawMode
    ? safeLimit
    : Math.min(MAX_CANDIDATE_CAP, Math.max(baseCandidates, safeLimit * 2));
  const language = normalizeLanguage(cfg?.recommender?.language ?? cfg?.language, DEFAULT_LANGUAGE);

  const warnings = [];
  const onWarning = (msg) => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };
  const resolvedStore = store || createStoreApi(cfg, { onWarning });
  const searchFn =
    useReadWorker && typeof resolvedStore.searchAsync === "function"
      ? (opts) => resolvedStore.searchAsync({ ...opts, onWarning })
      : (opts) => resolvedStore.search({ ...opts, onWarning });
  let rawHits = await retrieveCandidates(searchFn, {
    cleanPrompt,
    cleanProject,
    cleanCwd,
    since: cleanSince,
    until: cleanUntil,
    source: cleanSource,
    safeLimit,
    candidateCap,
    rawMode: isRawMode,
    neighborTurns: safeNeighborTurns,
    neighborMaxChars: safeNeighborMaxChars,
    neighborMaxBytes: safeNeighborMaxBytes,
  });

  const expandedBodyCap =
    safeNeighborTurns > 0
      ? Math.max(320, cfg.recommender.snippetChars + safeNeighborMaxChars + 48)
      : 320;

  if (isRawMode) {
    if (rawHits.length === 0) {
      return {
        memories: [],
        rendered: "",
        mode: effectiveMode,
        skipReason: "no_candidates",
        fallback: false,
        candidateCount: 0,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    const terms = resolveScoringTerms(cleanPrompt);
    const seenIds = new Set();
    const dedupedHits = [];
    for (const hit of rawHits) {
      const id = candidateId(hit);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      dedupedHits.push(hit);
    }
    const selectedItems = dedupedHits.slice(0, safeLimit).map((hit) => {
      const hasNeighbors = safeNeighborTurns > 0 && Array.isArray(hit.neighbors) && hit.neighbors.length > 0;
      return formatMemoryItem(hit, {
        summary: hasNeighbors
          ? buildExpandedSummary(hit, terms, cfg.recommender.snippetChars, safeNeighborMaxChars, safeNeighborMaxBytes)
          : terms.length > 0
            ? extractFocusedSnippet(hit.content, terms, cfg.recommender.snippetChars)
            : hit.content,
        reason: "raw FTS match",
        score: null,
        maxBodyChars: hasNeighbors ? expandedBodyCap : 320,
        maxBodyBytes: hasNeighbors ? safeNeighborMaxBytes : null,
      });
    });
    return {
      memories: selectedItems,
      rendered: renderRecalledBlock(selectedItems, { language }),
      mode: "raw",
      fallback: false,
      candidateCount: dedupedHits.length,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const rawTimeout = timeoutMs ?? cfg.recommender.timeoutMs ?? 4500;
  const effectiveTimeoutMs = Math.max(
    1,
    Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0 ? Number(rawTimeout) : 4500,
  );
  const deadlineAt = Date.now() + effectiveTimeoutMs;
  const remainingTimeoutMs = () => Math.max(0, deadlineAt - Date.now());

  const l1FallbackThreshold = Math.max(
    0,
    Math.trunc(Number(cfg.recommender?.l1FallbackThreshold ?? DEFAULT_L1_FALLBACK_THRESHOLD)),
  );
  const initialUniqueCount = countUniqueCandidates(rawHits);
  const needsLlmScoring = effectiveMode === "auto" || effectiveMode === "llm";
  const terms = resolveScoringTerms(cleanPrompt);

  if (!needsLlmScoring) {
    if (rawHits.length === 0) {
      return {
        memories: [],
        rendered: "",
        mode: effectiveMode,
        skipReason: "no_candidates",
        fallback: false,
        candidateCount: 0,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    const candidateCount = countUniqueCandidates(rawHits);
    if (candidateCount === 0) {
      return {
        memories: [],
        rendered: "",
        mode: effectiveMode,
        skipReason: "no_candidates",
        fallback: false,
        candidateCount: 0,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    const heur = scoreHeuristic(rawHits, cleanPrompt, {
      maxSelected: safeLimit,
      minScore: cfg.recommender.minScore,
      snippetChars: cfg.recommender.snippetChars,
      cwd: cleanCwd,
      project: cleanProject,
      language,
      terms,
    });
    const selectedItems = heur.map((s) => {
      const hasNeighbors = safeNeighborTurns > 0 && Array.isArray(s.hit.neighbors) && s.hit.neighbors.length > 0;
      return formatMemoryItem(s.hit, {
        ...s,
        summary: hasNeighbors
          ? buildExpandedSummary(s.hit, terms, cfg.recommender.snippetChars, safeNeighborMaxChars, safeNeighborMaxBytes)
          : s.summary,
        maxBodyChars: hasNeighbors ? expandedBodyCap : 320,
        maxBodyBytes: hasNeighbors ? safeNeighborMaxBytes : null,
      });
    });
    return {
      memories: selectedItems,
      rendered: renderRecalledBlock(selectedItems, { language }),
      mode: "heuristic",
      fallback: false,
      candidateCount,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  let cachedIndexMd = null;
  const getIndexMd = () => {
    if (cachedIndexMd === null) {
      cachedIndexMd = readIndexMd(cfg);
    }
    return cachedIndexMd;
  };

  const {
    hitByIdx: ftsHits,
    manifest: ftsManifest,
    candidateCount: ftsCandidateCount,
  } = buildCandidateManifest(
    rawHits,
    terms,
    cfg.recommender.snippetChars,
    candidateCap,
    safeNeighborMaxChars,
    safeNeighborMaxBytes,
  );

  const ftsSessionKeys = new Set(rawHits.map((h) => canonicalSessionKey(h.session_id)));
  const descriptors = [];
  const candidates = [];

  for (let i = 0; i < ftsManifest.length; i += 1) {
    const m = ftsManifest[i];
    const idx = descriptors.length;
    descriptors.push({ kind: "fts", hit: ftsHits[i] });
    candidates.push({
      idx,
      source: m.source,
      date: m.date,
      title: m.title,
      project: m.project,
      text: m.snippet,
    });
  }

  let hasL1Candidates = false;
  if (initialUniqueCount < l1FallbackThreshold) {
    const indexMd = getIndexMd();
    if (indexMd) {
      const indexEntries = parseIndexEntries(indexMd);
      for (const entry of indexEntries) {
        if (descriptors.length >= MAX_CANDIDATE_CAP) break;
        const entryKey = canonicalSessionKey(entry.sessionId);
        if (ftsSessionKeys.has(entryKey)) continue;
        const idx = descriptors.length;
        descriptors.push({ kind: "index", entry });
        candidates.push({
          idx,
          source: entry.source,
          date: entry.date,
          title: entry.sessionId,
          text: entry.text,
        });
        hasL1Candidates = true;
      }
    }
  }

  if (descriptors.length === 0) {
    return {
      memories: [],
      rendered: "",
      mode: effectiveMode,
      skipReason: "no_candidates",
      fallback: false,
      candidateCount: 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const indexSnippet = hasL1Candidates ? "" : getIndexMd();

  const {
    selectedItems,
    usedMode,
    fallback,
    fallbackReason,
    decisionProtocol,
    decisionModel,
    decisionLatencyMs,
    decisionUsage,
    resolvedL1Count,
  } = await selectWithLlmOrFallback({
    cfg,
    store: resolvedStore,
    rawHits,
    descriptors,
    candidates,
    indexSnippet,
    hasL1Candidates,
    initialUniqueCount,
    ftsSessionKeys,
    cleanPrompt,
    terms,
    cwd: cleanCwd,
    project: cleanProject,
    limit: safeLimit,
    mode: effectiveMode,
    language,
    remainingTimeoutMs,
    effectiveTimeoutMs,
    fetchImpl,
    decisionAdapter,
    useReadWorker,
    neighborTurns: safeNeighborTurns,
    neighborMaxChars: safeNeighborMaxChars,
    neighborMaxBytes: safeNeighborMaxBytes,
    onWarning,
  });

  if (initialUniqueCount === 0 && selectedItems.length === 0) {
    return {
      memories: [],
      rendered: "",
      mode: effectiveMode,
      skipReason: "no_candidates",
      fallback: false,
      candidateCount: 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const l1Fallback = resolvedL1Count > 0;
  const candidateCount = ftsCandidateCount + resolvedL1Count;

  return {
    memories: selectedItems,
    rendered: renderRecalledBlock(selectedItems, { language }),
    mode: usedMode,
    fallback,
    ...(l1Fallback ? { l1Fallback: true } : {}),
    ...(decisionProtocol ? { decisionProtocol } : {}),
    ...(decisionModel ? { decisionModel } : {}),
    ...(decisionLatencyMs !== null ? { decisionLatencyMs } : {}),
    ...(decisionUsage ? { decisionUsage } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    candidateCount,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
