/**
 * Generic, endpoint-driven Decision Model scorer.
 *
 * Contract:
 *   scoreCandidates(input, options) -> Promise<{
 *     scores: Array<{ idx: number, score: number }>,
 *     protocol: "systemone" | "decisions" | "chat-score" | "custom",
 *     model: string,
 *     latencyMs: number,
 *     usage?: object | null,
 *   }>
 *
 * Protocol selection (purely by `decisionApiUrl` pathname — no vendor names):
 *   1. pathname contains `/systemone` or `/v1beta/decisions`:
 *      System One / Google Decisions dialect — object-map `questions` (`noul` / `score`).
 *      Google `/v1beta/decisions` sends `x-goog-api-key`; other endpoints send optional Bearer token.
 *   2. pathname ends with `/decisions` (and is not `/v1beta/decisions`):
 *      OpenAI Decisions dialect — array `questions` (`name` + `type: "predicate"`).
 *   3. `decisionApiUrl` unset (or failed when `fallbackToChat` is true):
 *      Generic OpenAI-compatible `chat/completions` minimal JSON scoring (no summary/reason rewrite).
 *
 * Loopback URLs (`127.0.0.1`, `localhost`, `::1`) do not require an API key.
 */

import {
  buildDecisionScoreUserPrompt,
  DEFAULT_LANGUAGE,
  getDecisionScoreSystemPrompt,
} from "./i18n.mjs";
import { callOpenAiJsonChat, isLoopbackUrl } from "./llm.mjs";
import { redactSecret, sanitizeSingleLine } from "./utils.mjs";

export const DEFAULT_DECISION_MODEL = "gemini-decision-2";

const DEFAULT_MAX_SCORE_CANDIDATES = 60;
const DEFAULT_SCORE_THRESHOLD = 0.25;
const DEFAULT_RUBRIC_LEVELS = 4;

/**
 * Infer decision protocol strictly from `decisionApiUrl`.
 * Returns `"systemone"`, `"decisions"`, or `null` (when unset or unrecognized).
 */
export function detectDecisionProtocol(decisionApiUrl) {
  const raw = typeof decisionApiUrl === "string" ? decisionApiUrl.trim() : "";
  if (!raw) return null;
  let pathname;
  try {
    pathname = new URL(raw).pathname.replace(/\/+$/, "").toLowerCase();
  } catch {
    return null;
  }
  if (pathname.includes("/systemone") || pathname.includes("/v1beta/decisions")) {
    return "systemone";
  }
  if (pathname.endsWith("/decisions")) {
    return "decisions";
  }
  return null;
}

function isGoogleGenerativelanguageUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    return (
      parsed.hostname.toLowerCase() === "generativelanguage.googleapis.com" ||
      parsed.pathname.toLowerCase().includes("/v1beta/decisions")
    );
  } catch {
    return false;
  }
}

function clamp01(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return Math.round(value * 1000) / 1000;
}

function normalizeScores(rawEntries, { candidateCount, maxSelected, minScore = 0 } = {}) {
  if (!Array.isArray(rawEntries)) return [];
  const bestByIdx = new Map();
  for (const item of rawEntries) {
    const idx = Number(item?.idx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= candidateCount) continue;
    const rawScore =
      typeof item?.score === "number" && Number.isFinite(item.score)
        ? item.score
        : typeof item?.noul === "number" && Number.isFinite(item.noul)
          ? item.noul
          : typeof item?.probability === "number" && Number.isFinite(item.probability)
            ? item.probability
            : item?.score !== undefined && Number.isFinite(Number(item.score))
              ? Number(item.score)
              : 0.85;
    const score = clamp01(rawScore);
    if (score === null || score < minScore) continue;
    const prev = bestByIdx.get(idx);
    if (prev === undefined || score > prev) {
      bestByIdx.set(idx, score);
    }
  }

  return [...bestByIdx.entries()]
    .map(([idx, score]) => ({ idx, score }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, Math.max(1, Number(maxSelected) || 3));
}

function redactError(err, secret) {
  if (!secret) return err;
  if (err instanceof Error) {
    const safeMsg = redactSecret(err.message, secret);
    if (safeMsg === err.message) return err;
    const wrapped = new Error(safeMsg);
    wrapped.name = err.name;
    if ("code" in err) wrapped.code = err.code;
    return wrapped;
  }
  return redactSecret(String(err), secret);
}

function formatHttpError(status, rawBody, apiKey) {
  const detail = redactSecret(String(rawBody ?? "").trim(), apiKey).slice(0, 300);
  const head = detail ? `Decision API HTTP ${status}: ${detail}` : `Decision API HTTP ${status}`;
  if (status === 401 || status === 403) {
    return `${head}. Check decision API key configuration and endpoint permissions.`;
  }
  if (status === 404) {
    return `${head}. Verify recommender.decisionApiUrl and recommender.decisionModel.`;
  }
  if (status === 429) {
    return `${head}. Rate limit or quota exceeded; retry later.`;
  }
  return head;
}

function buildDecisionInput({ prompt, cwd, project, candidates }) {
  const lines = [`Current user request: ${sanitizeSingleLine(prompt)}`];
  if (cwd) lines.push(`Working directory: ${sanitizeSingleLine(cwd)}`);
  if (project) lines.push(`Project filter: ${sanitizeSingleLine(project)}`);
  lines.push("", "Candidate memories:");
  for (const c of candidates) {
    const meta = [c.source, c.date, c.title].filter(Boolean).join(" | ");
    const prefix = meta ? `[${c.idx}] (${meta})` : `[${c.idx}]`;
    lines.push(`${prefix} ${sanitizeSingleLine(c.text || c.snippet || "")}`);
  }
  return lines.join("\n");
}

function buildQuestions(candidates, protocol, { questionType = "noul" } = {}) {
  if (protocol === "decisions") {
    return candidates.map((c) => ({
      name: `rel_${c.idx}`,
      type: "predicate",
      instructions: `Is candidate [${c.idx}] directly relevant and helpful for answering the current user request?`,
    }));
  }

  const questions = {};
  for (const c of candidates) {
    const key = `rel_${c.idx}`;
    if (questionType === "score") {
      questions[key] = {
        type: "score",
        instructions: `Rate how directly relevant and useful candidate [${c.idx}] is for answering the current user request.`,
        criteria: [
          "Irrelevant: unrelated topic or noise.",
          "Low: tangentially related, unlikely to help.",
          "Medium: somewhat useful background context.",
          "High: directly relevant facts, commands, errors, or decisions.",
        ],
      };
    } else {
      questions[key] = {
        type: "noul",
        instructions: `Is candidate [${c.idx}] directly relevant and helpful for answering the current user request?`,
        criteria: {
          true_description: `Candidate [${c.idx}] contains concrete facts, commands, errors, decisions, or context useful for the current user request.`,
          false_description: `Candidate [${c.idx}] is unrelated, generic noise, or not useful for the current user request.`,
        },
      };
    }
  }
  return questions;
}

function getLegendLevelCount(legend) {
  if (Array.isArray(legend) && legend.length >= 2) return legend.length;
  if (legend && typeof legend === "object") {
    const count = Object.keys(legend).length;
    if (count >= 2) return count;
  }
  return DEFAULT_RUBRIC_LEVELS;
}

function extractAnswerScore(ans) {
  if (!ans || typeof ans !== "object") return null;
  if (typeof ans.noul === "number" && Number.isFinite(ans.noul)) return ans.noul;
  if (typeof ans.probability === "number" && Number.isFinite(ans.probability)) return ans.probability;
  if (typeof ans.score === "number" && Number.isFinite(ans.score)) {
    return ans.score / (getLegendLevelCount(ans.legend) - 1);
  }
  if (ans.probabilities && typeof ans.probabilities === "object" && !Array.isArray(ans.probabilities)) {
    const yesProb = ans.probabilities.yes ?? ans.probabilities.true;
    if (typeof yesProb === "number" && Number.isFinite(yesProb)) return yesProb;
  }
  return null;
}

/**
 * Parse a System One / Google Decisions object-map response (`answers: { rel_0: ... }`)
 * or an OpenAI Decisions array response (`answers: [{ name: "rel_0", ... }]`).
 */
export function parseDecisionResponse(
  payload,
  { protocol = "systemone", candidateCount, maxSelected = 3, minScore = DEFAULT_SCORE_THRESHOLD } = {},
) {
  const answers = payload?.answers;
  if (protocol === "decisions") {
    if (!Array.isArray(answers)) {
      throw new Error("Decision API returned invalid answers array");
    }
    const raw = [];
    for (let i = 0; i < answers.length; i += 1) {
      const ans = answers[i];
      if (!ans || typeof ans !== "object") continue;
      let idx = i;
      if (typeof ans.name === "string") {
        const m = /^rel_(\d+)$/.exec(ans.name.trim());
        if (m) idx = Number(m[1]);
      }
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidateCount) continue;
      const score = extractAnswerScore(ans);
      if (score !== null) raw.push({ idx, score });
    }
    return normalizeScores(raw, { candidateCount, maxSelected, minScore });
  }

  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new Error("Decision API returned invalid answers object");
  }
  const raw = [];
  for (let i = 0; i < candidateCount; i += 1) {
    const score = extractAnswerScore(answers[`rel_${i}`]);
    if (score !== null) raw.push({ idx: i, score });
  }
  return normalizeScores(raw, { candidateCount, maxSelected, minScore });
}

export async function callDecisionEndpoint(
  {
    prompt,
    cwd = null,
    project = null,
    candidates = [],
    maxSelected = 3,
    minScore = DEFAULT_SCORE_THRESHOLD,
    questionType = "noul",
  },
  {
    decisionApiUrl,
    decisionApiKey = null,
    decisionModel = DEFAULT_DECISION_MODEL,
    timeoutMs = 4500,
    fetchImpl = fetch,
  } = {},
) {
  const targetUrl = typeof decisionApiUrl === "string" ? decisionApiUrl.trim() : "";
  const protocol = detectDecisionProtocol(targetUrl);
  if (!protocol) {
    throw new Error(
      `Unsupported decisionApiUrl (${targetUrl || "unset"}). Expected a /systemone, /v1beta/decisions, or /decisions endpoint.`,
    );
  }

  const normalizedKey = typeof decisionApiKey === "string" ? decisionApiKey.trim() : "";
  const isGoogle = isGoogleGenerativelanguageUrl(targetUrl);
  if (!normalizedKey && !isLoopbackUrl(targetUrl)) {
    throw new Error(
      `Decision API requires an API key for non-loopback endpoint (${targetUrl}). ` +
        "Set AGENT_MEMORY_DECISION_API_KEY, GEMINI_API_KEY, GOOGLE_API_KEY, or configure recommender.decisionApiKeyFile.",
    );
  }

  const boundedCandidates = candidates.slice(0, DEFAULT_MAX_SCORE_CANDIDATES);
  const model = decisionModel || DEFAULT_DECISION_MODEL;
  if (boundedCandidates.length === 0) {
    return { scores: [], protocol, model, latencyMs: 0, usage: null };
  }

  const headers = { "Content-Type": "application/json" };
  if (normalizedKey) {
    if (isGoogle) headers["x-goog-api-key"] = normalizedKey;
    else headers.Authorization = `Bearer ${normalizedKey}`;
  }

  const body = {
    model,
    input: buildDecisionInput({ prompt, cwd, project, candidates: boundedCandidates }),
    questions: buildQuestions(boundedCandidates, protocol, { questionType }),
  };

  const startedAt = Date.now();
  try {
    const res = await fetchImpl(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = typeof res?.text === "function"
      ? await res.text()
      : typeof res?.json === "function"
        ? JSON.stringify(await res.json())
        : "";

    if (!res.ok) {
      throw new Error(formatHttpError(res.status, rawText, normalizedKey));
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      const safeErr = redactSecret(err?.message || String(err), normalizedKey);
      throw new Error(`Decision API returned invalid JSON (${safeErr}).`);
    }

    const scores = parseDecisionResponse(parsed, {
      protocol,
      candidateCount: boundedCandidates.length,
      maxSelected,
      minScore,
    });
    return {
      scores,
      protocol,
      model: parsed?.model || model,
      latencyMs: Date.now() - startedAt,
      usage: parsed?.usage ?? null,
    };
  } catch (err) {
    throw redactError(err, normalizedKey);
  }
}

export async function callChatScore(
  {
    prompt,
    cwd = null,
    project = null,
    indexSnippet = "",
    candidates = [],
    maxSelected = 3,
    minScore = 0,
    language = DEFAULT_LANGUAGE,
  },
  {
    apiUrl,
    apiKey,
    model,
    timeoutMs = 4500,
    fetchImpl = fetch,
  } = {},
) {
  const boundedCandidates = candidates.slice(0, DEFAULT_MAX_SCORE_CANDIDATES);
  if (boundedCandidates.length === 0) {
    return { scores: [], protocol: "chat-score", model, latencyMs: 0, usage: null };
  }

  const startedAt = Date.now();
  const userContent = buildDecisionScoreUserPrompt(
    { prompt, cwd, project, indexSnippet, candidates: boundedCandidates, maxSelected },
    language,
  );

  const parsed = await callOpenAiJsonChat({
    apiUrl,
    apiKey,
    model,
    temperature: 0,
    maxTokens: Math.min(320, Math.max(64, maxSelected * 48)),
    timeoutMs,
    errorPrefix: "Recommender",
    fetchImpl,
    messages: [
      { role: "system", content: getDecisionScoreSystemPrompt(maxSelected, language) },
      { role: "user", content: userContent },
    ],
  });

  const rawList = Array.isArray(parsed?.scores)
    ? parsed.scores
    : Array.isArray(parsed?.selected)
      ? parsed.selected
      : null;
  if (!rawList) {
    throw new Error("Recommender returned invalid scores array");
  }

  const scores = normalizeScores(rawList, {
    candidateCount: boundedCandidates.length,
    maxSelected,
    minScore,
  });
  return {
    scores,
    protocol: "chat-score",
    model,
    latencyMs: Date.now() - startedAt,
    usage: null,
  };
}

/**
 * Unified Decision Model entrypoint.
 *   1. If `adapter` is injected, call it.
 *   2. If `decisionApiUrl` is configured, call it using the protocol detected from its URL path;
 *      when `fallbackToChat` is true and the decision call fails, fall back to `callChatScore`.
 *   3. Otherwise call generic `chat/completions` minimal JSON scoring (`callChatScore`).
 */
export async function scoreCandidates(
  input,
  {
    apiUrl,
    apiKey,
    model,
    decisionApiUrl = null,
    decisionApiKey = null,
    decisionModel = DEFAULT_DECISION_MODEL,
    questionType = "noul",
    timeoutMs = 4500,
    fetchImpl = fetch,
    fallbackToChat = false,
    adapter = null,
  } = {},
) {
  if (typeof adapter === "function") {
    const startedAt = Date.now();
    const rawScores = await adapter(input);
    const scores = normalizeScores(rawScores, {
      candidateCount: input.candidates?.length ?? 0,
      maxSelected: input.maxSelected ?? 3,
      minScore: input.minScore ?? 0,
    });
    return {
      scores,
      protocol: "custom",
      model: model || "custom",
      latencyMs: Date.now() - startedAt,
      usage: null,
    };
  }

  const configuredDecisionUrl = typeof decisionApiUrl === "string" ? decisionApiUrl.trim() : "";
  if (configuredDecisionUrl) {
    try {
      const effectiveKey = isGoogleGenerativelanguageUrl(configuredDecisionUrl)
        ? decisionApiKey
        : decisionApiKey || apiKey || null;
      return await callDecisionEndpoint(input, {
        decisionApiUrl: configuredDecisionUrl,
        decisionApiKey: effectiveKey,
        decisionModel,
        questionType,
        timeoutMs,
        fetchImpl,
      });
    } catch (err) {
      if (!fallbackToChat) throw err;
    }
  }

  return await callChatScore(input, {
    apiUrl,
    apiKey,
    model,
    timeoutMs,
    fetchImpl,
  });
}
