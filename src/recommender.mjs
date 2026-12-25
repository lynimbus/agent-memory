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
import { readCurrentMemory } from "./dreaming.mjs";
import { embedQuery, resolveEmbeddingsConfig } from "./embeddings.mjs";
import {
  buildRecommenderUserPrompt,
  DEFAULT_LANGUAGE,
  formatHeuristicReason,
  formatSemanticHeuristicReason,
  getRecallIntroHeader,
  getRecommenderSystemPrompt,
  normalizeLanguage,
} from "./i18n.mjs";
import { callOpenAiJsonChat } from "./llm.mjs";
import { createStoreApi } from "./store.mjs";
import {
  canonicalSessionKey,
  extractFocusedSnippet,
  extractQueryTerms,
  isLowInformationQuery,
  isStopwordOnlyQuery,
  sanitizeSingleLine,
  stripPrivateTags,
} from "./utils.mjs";

const MAX_CANDIDATE_CAP = 60;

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
  const hasSemanticHits = hits.some((h) => typeof h?.similarity === "number" && Number.isFinite(h.similarity) && h.similarity > 0);
  if (terms.length === 0 && !hasSemanticHits) return [];

  const activeProject = normalizeProjectPath(project || cwd);
  const allowAncestor = !normalizeProjectPath(project);
  const denom = Math.max(1, Math.min(terms.length || 1, HEURISTIC_TERM_DENOM_CAP));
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
    const semanticSim =
      typeof h.similarity === "number" && Number.isFinite(h.similarity) && h.similarity > 0
        ? Math.min(1, h.similarity)
        : 0;
    if (matched === 0 && semanticSim === 0) continue;

    const projectMatch = Boolean(activeProject && matchesProjectFilter(h.project, activeProject, { allowAncestor }));
    const lexicalComponent = matched > 0 ? Math.min(1, matched / denom) * HEURISTIC_TERM_COVERAGE_WEIGHT : 0;
    const semanticComponent = semanticSim > 0 ? semanticSim * HEURISTIC_TERM_COVERAGE_WEIGHT : 0;
    let score = Math.max(lexicalComponent, semanticComponent);
    if (matched > 0 && semanticSim > 0) {
      score = Math.min(HEURISTIC_TERM_COVERAGE_WEIGHT, score + 0.08);
    }
    if (titleHit) score += HEURISTIC_TITLE_HIT_BONUS;
    if (projectMatch) score += HEURISTIC_PROJECT_MATCH_BONUS;
    if (h.source === "explicit" || h.explicit) score += 0.08;
    score += Math.max(
      HEURISTIC_RANK_DECAY_FLOOR,
      HEURISTIC_RANK_DECAY_BASE / (1 + i * HEURISTIC_RANK_DECAY_SLOPE),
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
      reason:
        matched > 0
          ? formatHeuristicReason(matched, h.source, language)
          : formatSemanticHeuristicReason(semanticSim, h.source, language),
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

export async function callRecommenderLlm(
  { prompt, cwd, project, indexSnippet, manifest, maxSelected, language = DEFAULT_LANGUAGE },
  { apiUrl, apiKey, model, timeoutMs = 2500, fetchImpl = fetch },
) {
  const userContent = buildRecommenderUserPrompt(
    { prompt, cwd, project, indexSnippet, manifest, maxSelected },
    language,
  );

  const parsed = await callOpenAiJsonChat({
    apiUrl,
    apiKey,
    model,
    temperature: 0,
    maxTokens: Math.min(2400, Math.max(600, maxSelected * 120)),
    timeoutMs,
    errorPrefix: "Recommender",
    fetchImpl,
    messages: [
      { role: "system", content: getRecommenderSystemPrompt(maxSelected, language) },
      { role: "user", content: userContent },
    ],
  });

  if (!Array.isArray(parsed?.selected)) {
    throw new Error("Recommender returned invalid selected array");
  }
  return parsed.selected.slice(0, maxSelected);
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

async function retrieveCandidates(searchFn, { cleanPrompt, cleanProject, cleanCwd, safeLimit, candidateCap }) {
  if (cleanProject) {
    return await searchFn({
      query: cleanPrompt,
      project: cleanProject,
      limit: candidateCap,
      includeObelisk: true,
    });
  }
  if (!cleanCwd) {
    return await searchFn({ query: cleanPrompt, limit: candidateCap, includeObelisk: true });
  }

  const projectHits = await searchFn({
    query: cleanPrompt,
    project: cleanCwd,
    allowAncestor: true,
    limit: candidateCap,
    includeObelisk: true,
  });
  const uniqueProjectSessions = new Set(projectHits.map((h) => canonicalSessionKey(h.session_id))).size;
  if (uniqueProjectSessions >= safeLimit) {
    return projectHits;
  }

  const globalHits = await searchFn({ query: cleanPrompt, limit: candidateCap, includeObelisk: true });
  if (projectHits.length === 0) return globalHits;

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
}) {
  let selectedItems = null;
  let usedMode = mode;
  let fallback = false;
  let fallbackReason = null;

  if (mode === "auto" || mode === "llm") {
    try {
      const { indexMd } = readCurrentMemory(cfg);
      const picks = await callRecommenderLlm(
        {
          prompt: cleanPrompt,
          cwd,
          project,
          indexSnippet: indexMd,
          manifest,
          maxSelected: limit,
          language,
        },
        {
          apiUrl: cfg.apiUrl,
          apiKey: cfg.apiKey,
          model: cfg.recommender.model,
          timeoutMs,
          fetchImpl,
        },
      );
      selectedItems = picks
        .map((p) => {
          const hit = hitByIdx[Number(p.idx)];
          if (!hit) return null;
          return formatMemoryItem(hit, {
            summary: p.summary || extractFocusedSnippet(hit.content, terms, cfg.recommender.snippetChars),
            reason: sanitizeSingleLine(p.reason || "side-model selected"),
            score: 0.9,
          });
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
      snippetChars: cfg.recommender.snippetChars,
      cwd,
      project,
      language,
      terms,
    });
    selectedItems = heur.map((s) => formatMemoryItem(s.hit, s));
    usedMode = "heuristic";
  }

  return { selectedItems, usedMode, fallback, fallbackReason };
}

export async function recommendContext(
  cfg,
  {
    prompt = "",
    cwd = null,
    project = null,
    limit = cfg.recommender.maxSelected,
    mode = cfg.recommender.mode,
    searchType = "hybrid",
    timeoutMs = cfg.recommender.timeoutMs,
    fetchImpl = fetch,
    explicit = false,
    store = null,
    useReadWorker = false,
  } = {},
) {
  const excludedProjects = normalizeExcludedProjects(cfg.privacy?.excludedProjects);
  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const sanitizedPrompt = shouldStripPrivate ? stripPrivateTags(prompt) : String(prompt ?? "");
  const cleanPrompt = sanitizeSingleLine(sanitizedPrompt);
  const cleanCwd = normalizeProjectPath(cwd) || null;
  const cleanProject = normalizeProjectPath(project) || null;
  let skipReason = null;
  if (
    (cleanCwd && isProjectExcluded(cleanCwd, excludedProjects)) ||
    (cleanProject && isProjectExcluded(cleanProject, excludedProjects))
  ) {
    skipReason = "excluded_project";
  } else if (!isEnabled(cfg.recommender)) {
    skipReason = "disabled";
  } else if (mode === "off") {
    skipReason = "mode_off";
  } else if (!cleanPrompt) {
    skipReason = "empty_query";
  } else if (!explicit && isLowInformationQuery(cleanPrompt)) {
    skipReason = "low_information";
  }
  if (skipReason) {
    return { memories: [], rendered: "", mode: "skipped", skipReason, fallback: false, candidateCount: 0 };
  }

  const safeLimit = Math.max(1, Math.min(20, Math.trunc(Number(limit) || cfg.recommender.maxSelected || 3)));
  const baseCandidates = Math.max(1, Math.trunc(Number(cfg.recommender.maxCandidates) || 14));
  const candidateCap = Math.min(MAX_CANDIDATE_CAP, Math.max(baseCandidates, safeLimit * 2));
  const language = normalizeLanguage(cfg?.recommender?.language ?? cfg?.language, DEFAULT_LANGUAGE);

  const warnings = [];
  const onWarning = (msg) => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };
  const resolvedStore = store || createStoreApi(cfg, { onWarning });
  const normalizedSearchType =
    searchType === "hybrid" || searchType === "vector" || searchType === "text" ? searchType : "hybrid";

  let effectiveSearchType = normalizedSearchType;
  let precomputedVector = null;
  let precomputedModel = null;
  let maxScanRows;
  let minSimilarity;

  if (normalizedSearchType !== "text") {
    const embCfg = resolveEmbeddingsConfig(cfg);
    maxScanRows = embCfg.maxScanRows;
    minSimilarity = embCfg.minSimilarity;
    if (!embCfg.enabled) {
      if (normalizedSearchType === "vector") {
        onWarning("Embeddings are disabled; falling back to lexical FTS5 search.");
      }
      effectiveSearchType = "text";
    } else if (!embCfg.configured) {
      onWarning(`Embeddings enabled but not configured (${embCfg.reason}); falling back to lexical FTS5 search.`);
      effectiveSearchType = "text";
    } else if (!cfg?.archiveDbPath || !fs.existsSync(cfg.archiveDbPath)) {
      effectiveSearchType = "text";
    } else {
      try {
        const embedded = await embedQuery(cfg, cleanPrompt, { fetchImpl });
        precomputedVector = embedded.vector;
        precomputedModel = embCfg.model;
      } catch (err) {
        onWarning(`Embeddings query failed (${err?.message || err}); falling back to lexical FTS5 search.`);
        effectiveSearchType = "text";
      }
    }
  }

  const vectorSearchArgs =
    effectiveSearchType !== "text" && precomputedVector && precomputedModel
      ? {
          searchType: effectiveSearchType,
          queryVector: precomputedVector,
          embeddingModel: precomputedModel,
          maxScanRows,
          minSimilarity,
        }
      : { searchType: "text" };

  const searchFn =
    typeof resolvedStore.hybridSearch === "function"
      ? (opts) => resolvedStore.hybridSearch({ ...opts, ...vectorSearchArgs, useReadWorker, fetchImpl, onWarning })
      : useReadWorker && typeof resolvedStore.searchAsync === "function"
        ? (opts) => resolvedStore.searchAsync({ ...opts, ...vectorSearchArgs, onWarning })
        : (opts) => resolvedStore.search({ ...opts, ...vectorSearchArgs, onWarning });
  const rawHits = await retrieveCandidates(searchFn, {
    cleanPrompt,
    cleanProject,
    cleanCwd,
    safeLimit,
    candidateCap,
  });
  if (rawHits.length === 0) {
    return {
      memories: [],
      rendered: "",
      mode,
      skipReason: "no_candidates",
      fallback: false,
      candidateCount: 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const terms = resolveScoringTerms(cleanPrompt);
  const needsManifest = mode === "auto" || mode === "llm";
  const { hitByIdx, manifest, candidateCount } = needsManifest
    ? buildCandidateManifest(rawHits, terms, cfg.recommender.snippetChars, candidateCap)
    : { hitByIdx: [], manifest: [], candidateCount: countUniqueCandidates(rawHits) };
  if (candidateCount === 0) {
    return {
      memories: [],
      rendered: "",
      mode,
      skipReason: "no_candidates",
      fallback: false,
      candidateCount: 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const { selectedItems, usedMode, fallback, fallbackReason } = await selectWithLlmOrFallback({
    cfg,
    rawHits,
    hitByIdx,
    manifest,
    cleanPrompt,
    terms,
    cwd: cleanCwd,
    project: cleanProject,
    limit: safeLimit,
    mode,
    language,
    timeoutMs,
    fetchImpl,
  });

  return {
    memories: selectedItems,
    rendered: renderRecalledBlock(selectedItems, { language }),
    mode: usedMode,
    fallback,
    ...(fallbackReason ? { fallbackReason } : {}),
    candidateCount,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
