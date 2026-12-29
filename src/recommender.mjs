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

import {
  isEnabled,
  isProjectExcluded,
  matchesProjectFilter,
  normalizeExcludedProjects,
  normalizeProjectPath,
} from "./config.mjs";
import { scoreCandidates } from "./decision-model.mjs";
import { readCurrentMemory } from "./dreaming.mjs";
import {
  DEFAULT_LANGUAGE,
  formatHeuristicReason,
  getRecallIntroHeader,
  getRecommenderFallbackReason,
  normalizeLanguage,
} from "./i18n.mjs";
import { createStoreApi } from "./store.mjs";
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
          contentLower = String(h.content || "").toLowerCase();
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

async function resolveSessionForIndexEntry(store, entry, { useReadWorker = false } = {}) {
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

  const sessionsFn =
    useReadWorker && typeof store.sessionsAsync === "function"
      ? (opts) => store.sessionsAsync(opts)
      : (opts) => store.sessions(opts);
  const candidates = await sessionsFn({ limit: 100 });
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

function resolveRecommenderEndpoint(cfg) {
  return {
    apiUrl: cfg.recommender?.apiUrl || cfg.apiUrl,
    apiKey: cfg.recommender?.apiKey ?? cfg.apiKey ?? null,
    model: cfg.recommender?.model,
  };
}

async function runL1IndexFallback({
  cfg,
  store,
  indexMd,
  cleanPrompt,
  cwd,
  project,
  maxPicks,
  language,
  timeoutMs,
  fetchImpl,
  decisionAdapter,
  useReadWorker,
}) {
  const entries = parseIndexEntries(indexMd);
  if (entries.length === 0) {
    return { hits: [], protocol: null, model: null, latencyMs: 0, attempted: false };
  }

  const endpoint = resolveRecommenderEndpoint(cfg);
  const decisionRes = await scoreCandidates(
    {
      prompt: cleanPrompt,
      cwd,
      project,
      candidates: entries.map((e) => ({
        idx: e.idx,
        source: e.source,
        date: e.date,
        title: e.sessionId,
        text: e.text,
      })),
      maxSelected: Math.min(DEFAULT_L1_MAX_PICKS, maxPicks),
      minScore: cfg.recommender?.minScore ?? 0.25,
      language,
    },
    {
      apiUrl: endpoint.apiUrl,
      apiKey: endpoint.apiKey,
      model: endpoint.model,
      timeoutMs,
      fetchImpl,
      adapter: decisionAdapter,
    },
  );

  const hits = [];
  for (const pick of decisionRes.scores) {
    const entry = entries[pick.idx];
    if (!entry) continue;
    const turnRes = await resolveSessionForIndexEntry(store, entry, { useReadWorker });
    if (!turnRes || !turnRes.session) continue;
    const session = turnRes.session;
    if (project && !matchesProjectFilter(session.project, project)) continue;

    const msgs = turnRes.messages.filter((m) => m.role !== "tool");
    const chosen = msgs.length > 0 ? msgs : turnRes.messages;
    const anchorMsg = chosen[chosen.length - 1] || turnRes.messages[0];
    const combinedContent = chosen
      .slice(0, 4)
      .map((m) => `${m.role}: ${sanitizeSingleLine(m.content)}`)
      .join(" | ");
    const ts = toIsoAndMs(anchorMsg.created_at || entry.date || undefined);

    hits.push({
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
      _l1Score: pick.score,
      _l1Fallback: true,
    });
  }

  return {
    hits,
    protocol: decisionRes.protocol,
    model: decisionRes.model,
    latencyMs: decisionRes.latencyMs,
    usage: decisionRes.usage ?? null,
    attempted: true,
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
function formatMemoryItem(hit, { summary, reason, score = null }) {
  const date = String(hit.created_at || "").slice(0, 10) || "unknown";
  const title = sanitizeSingleLine(hit.session_title || "(untitled)").slice(0, 60);
  const body = sanitizeSingleLine(summary || hit.content).slice(0, 320);
  const refSuffix =
    hit.source === "explicit" || hit.explicit
      ? `(memory_id=${hit.id})`
      : `(session=${hit.session_id})`;
  return {
    id: candidateId(hit),
    content: `[${hit.source} | ${date} | ${title}] ${body} ${refSuffix}`,
    source: hit.source,
    session_id: hit.session_id,
    message_id: hit.id,
    timestamp: hit.created_at,
    score,
    reason,
  };
}

const COMPACT_PREVIEW_MAX_CHARS = 96;

function truncateCompactPreview(text, maxChars = COMPACT_PREVIEW_MAX_CHARS) {
  const clean = sanitizeSingleLine(text || "");
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function formatCompactMemoryItem(hit, { summary, score = null }) {
  const title = sanitizeSingleLine(hit.session_title || "(untitled)").slice(0, 60);
  const preview = truncateCompactPreview(summary || hit.content, COMPACT_PREVIEW_MAX_CHARS);
  return {
    id: candidateId(hit),
    message_id: hit.id,
    session_id: hit.session_id,
    source: hit.source,
    timestamp: hit.created_at,
    title,
    preview,
    ...(hit.project ? { project: hit.project } : {}),
    ...(score !== null ? { score } : {}),
  };
}

function formatRecalledItem(hit, meta, { compact = false } = {}) {
  return compact ? formatCompactMemoryItem(hit, meta) : formatMemoryItem(hit, meta);
}

export function renderRecalledBlock(memories, { language = DEFAULT_LANGUAGE } = {}) {
  if (!memories || memories.length === 0) return "";
  const header = getRecallIntroHeader(language);
  const lines = [
    header,
    ...memories.map((m) => {
      if (typeof m.content === "string") return `- ${m.content}`;
      const date = String(m.timestamp || "").slice(0, 10) || "unknown";
      return `- [${m.source} | ${date} | ${m.title || "(untitled)"}] ${m.preview || ""} (id=${m.message_id || m.id})`;
    }),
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

function buildCandidateManifest(rawHits, terms, snippetChars, maxCandidates = Infinity) {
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
    manifest.push({
      idx,
      source: h.source,
      date: String(h.created_at || "").slice(0, 10),
      title: sanitizeSingleLine(h.session_title || "").slice(0, 60),
      ...(h.project ? { project: sanitizeSingleLine(h.project).slice(0, 120) } : {}),
      role: h.role,
      snippet: extractFocusedSnippet(h.content, terms, snippetChars),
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
  },
) {
  const filterOpts = {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(source ? { source } : {}),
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
  rawHits,
  hitByIdx,
  manifest,
  cleanPrompt,
  terms,
  cwd,
  project,
  limit,
  mode,
  language,
  timeoutMs,
  fetchImpl,
  decisionAdapter = null,
  compact = false,
}) {
  let selectedItems = null;
  let usedMode = mode;
  let fallback = false;
  let fallbackReason = null;
  let decisionProtocol = null;
  let decisionModel = null;
  let decisionLatencyMs = null;
  let decisionUsage = null;

  if (mode === "auto" || mode === "llm") {
    try {
      const { indexMd } = readCurrentMemory(cfg);
      const endpoint = resolveRecommenderEndpoint(cfg);
      const scoreRes = await scoreCandidates(
        {
          prompt: cleanPrompt,
          cwd,
          project,
          indexSnippet: indexMd,
          candidates: manifest.map((m) => ({
            idx: m.idx,
            source: m.source,
            date: m.date,
            title: m.title,
            project: m.project,
            text: m.snippet,
          })),
          maxSelected: limit,
          minScore: 0,
          language,
        },
        {
          apiUrl: endpoint.apiUrl,
          apiKey: endpoint.apiKey,
          model: endpoint.model,
          timeoutMs,
          fetchImpl,
          adapter: decisionAdapter,
        },
      );
      decisionProtocol = scoreRes.protocol;
      decisionModel = scoreRes.model;
      decisionLatencyMs = scoreRes.latencyMs;
      decisionUsage = scoreRes.usage ?? null;

      selectedItems = scoreRes.scores
        .map((p) => {
          const hit = hitByIdx[Number(p.idx)];
          if (!hit) return null;
          return formatRecalledItem(
            hit,
            {
              summary: extractFocusedSnippet(
                hit.content,
                terms,
                compact ? COMPACT_PREVIEW_MAX_CHARS : cfg.recommender.snippetChars,
              ),
              reason: getRecommenderFallbackReason(language),
              score: typeof p.score === "number" ? p.score : 0.9,
            },
            { compact },
          );
        })
        .filter(Boolean);
      usedMode = "llm";
    } catch (err) {
      if (mode === "llm") throw err;
      fallback = true;
      fallbackReason = err?.message || String(err);
      usedMode = "heuristic";
    }
  }

  if (selectedItems === null) {
    const heur = scoreHeuristic(rawHits, cleanPrompt, {
      maxSelected: limit,
      minScore: cfg.recommender.minScore,
      snippetChars: compact ? COMPACT_PREVIEW_MAX_CHARS : cfg.recommender.snippetChars,
      cwd,
      project,
      language,
      terms,
    });
    selectedItems = heur.map((s) => formatRecalledItem(s.hit, s, { compact }));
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
    compact = false,
  } = {},
) {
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
  });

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
    const selectedItems = dedupedHits.slice(0, safeLimit).map((hit) =>
      formatRecalledItem(
        hit,
        {
          summary:
            terms.length > 0
              ? extractFocusedSnippet(
                  hit.content,
                  terms,
                  compact ? COMPACT_PREVIEW_MAX_CHARS : cfg.recommender.snippetChars,
                )
              : hit.content,
          reason: "raw FTS match",
          score: null,
        },
        { compact },
      ),
    );
    return {
      memories: selectedItems,
      rendered: renderRecalledBlock(selectedItems, { language }),
      mode: "raw",
      fallback: false,
      ...(compact ? { compact: true } : {}),
      candidateCount: dedupedHits.length,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const l1FallbackThreshold = Math.max(
    0,
    Math.trunc(Number(cfg.recommender?.l1FallbackThreshold ?? DEFAULT_L1_FALLBACK_THRESHOLD)),
  );
  const initialUniqueCount = countUniqueCandidates(rawHits);
  let l1Fallback = false;
  let l1FallbackMeta = null;

  if (
    (effectiveMode === "auto" || effectiveMode === "llm") &&
    initialUniqueCount < l1FallbackThreshold
  ) {
    const { indexMd } = readCurrentMemory(cfg);
    if (indexMd) {
      try {
        const l1Res = await runL1IndexFallback({
          cfg,
          store: resolvedStore,
          indexMd,
          cleanPrompt,
          cwd: cleanCwd,
          project: cleanProject,
          maxPicks: Math.min(DEFAULT_L1_MAX_PICKS, safeLimit),
          language,
          timeoutMs,
          fetchImpl,
          decisionAdapter,
          useReadWorker,
        });
        if (l1Res.hits.length > 0) {
          l1Fallback = true;
          l1FallbackMeta = l1Res;
          const seenSess = new Set(rawHits.map((h) => canonicalSessionKey(h.session_id)));
          const merged = [...rawHits];
          for (const h of l1Res.hits) {
            const key = canonicalSessionKey(h.session_id);
            if (seenSess.has(key)) continue;
            seenSess.add(key);
            merged.push(h);
          }
          rawHits = merged;
        }
      } catch (err) {
        if (effectiveMode === "llm" && rawHits.length === 0) throw err;
        onWarning(`L1 INDEX fallback skipped: ${err?.message || String(err)}`);
      }
    }
  }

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
  // If FTS5 returned 0 hits and L1 fallback resolved 1..2 sessions directly, return them without a redundant second LLM call.
  if (l1Fallback && initialUniqueCount === 0 && l1FallbackMeta) {
    const selectedItems = rawHits.slice(0, safeLimit).map((hit) =>
      formatRecalledItem(
        hit,
        {
          summary: extractFocusedSnippet(
            hit.content,
            terms,
            compact ? COMPACT_PREVIEW_MAX_CHARS : cfg.recommender.snippetChars,
          ),
          reason: getRecommenderFallbackReason(language),
          score: typeof hit._l1Score === "number" ? hit._l1Score : 0.8,
        },
        { compact },
      ),
    );
    return {
      memories: selectedItems,
      rendered: renderRecalledBlock(selectedItems, { language }),
      mode: "llm",
      fallback: false,
      ...(compact ? { compact: true } : {}),
      l1Fallback: true,
      decisionProtocol: l1FallbackMeta.protocol,
      decisionModel: l1FallbackMeta.model,
      decisionLatencyMs: l1FallbackMeta.latencyMs,
      ...(l1FallbackMeta.usage ? { decisionUsage: l1FallbackMeta.usage } : {}),
      candidateCount: selectedItems.length,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const needsManifest = effectiveMode === "auto" || effectiveMode === "llm";
  const { hitByIdx, manifest, candidateCount } = needsManifest
    ? buildCandidateManifest(rawHits, terms, cfg.recommender.snippetChars, candidateCap)
    : { hitByIdx: [], manifest: [], candidateCount: countUniqueCandidates(rawHits) };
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

  const {
    selectedItems,
    usedMode,
    fallback,
    fallbackReason,
    decisionProtocol,
    decisionModel,
    decisionLatencyMs,
    decisionUsage,
  } = await selectWithLlmOrFallback({
    cfg,
    rawHits,
    hitByIdx,
    manifest,
    cleanPrompt,
    terms,
    cwd: cleanCwd,
    project: cleanProject,
    limit: safeLimit,
    mode: effectiveMode,
    language,
    timeoutMs,
    fetchImpl,
    decisionAdapter,
    compact,
  });

  return {
    memories: selectedItems,
    rendered: renderRecalledBlock(selectedItems, { language }),
    mode: usedMode,
    fallback,
    ...(compact ? { compact: true } : {}),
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
