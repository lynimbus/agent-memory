/**
 * Shared lightweight OpenAI-compatible JSON chat client.
 * Handles Bearer authentication, AbortSignal timeouts, bounded exponential-backoff
 * retries with Retry-After handling, HTTP 400 response_format fallback retry,
 * Markdown JSON code-fence stripping, and JSON parsing.
 */

import { redactSecret } from "./utils.mjs";

export const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export const DEFAULT_RETRY_CONFIG = Object.freeze({
  maxRetries: 0,
  baseDelayMs: 1000,
  maxRetryAfterMs: 60_000,
});

const MAX_ALLOWED_RETRIES = 10;

const RETRYABLE_ERROR_CODES = new Set([
  "ABORT_ERR",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

const RETRYABLE_ERROR_MSG_RE =
  /fetch failed|network|socket|timeout|timed out|aborted|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE/i;

export function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(Number(status));
}

export function classifyLlmError({ status = null, error = null, isParseError = false } = {}) {
  if (isParseError) {
    return { retryable: false, category: "parse_error" };
  }
  if (status !== null && status !== undefined) {
    const code = Number(status);
    if (code === 429) return { retryable: true, category: "rate_limit" };
    if (RETRYABLE_HTTP_STATUSES.has(code)) return { retryable: true, category: "transient_http" };
    if (code === 401 || code === 403) return { retryable: false, category: "auth_error" };
    if (code === 400 || code === 404) return { retryable: false, category: "client_error" };
    return { retryable: false, category: "http_error" };
  }
  if (error) {
    if (error.retryable === false) {
      return { retryable: false, category: error.category || "non_retryable" };
    }
    const name = String(error?.name || "");
    const errCode = String(error?.code || "");
    const causeCode = String(error?.cause?.code || "");
    const message = String(error?.message || error || "");
    if (name === "TimeoutError" || name === "AbortError" || errCode === "ABORT_ERR") {
      return { retryable: true, category: "timeout" };
    }
    if (
      error instanceof TypeError ||
      RETRYABLE_ERROR_CODES.has(errCode) ||
      RETRYABLE_ERROR_CODES.has(causeCode) ||
      RETRYABLE_ERROR_MSG_RE.test(message)
    ) {
      return { retryable: true, category: "network_error" };
    }
  }
  return { retryable: false, category: "unknown" };
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  if (typeof headers === "object") {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) {
        return Array.isArray(v) ? v[0] : v;
      }
    }
  }
  return null;
}

export function parseRetryAfterMs(
  headersOrValue,
  nowMs = Date.now(),
  maxRetryAfterMs = DEFAULT_RETRY_CONFIG.maxRetryAfterMs,
) {
  const cap = Number.isFinite(Number(maxRetryAfterMs)) && Number(maxRetryAfterMs) >= 0
    ? Number(maxRetryAfterMs)
    : DEFAULT_RETRY_CONFIG.maxRetryAfterMs;
  const raw =
    typeof headersOrValue === "string" || typeof headersOrValue === "number"
      ? String(headersOrValue)
      : getHeaderCaseInsensitive(headersOrValue, "retry-after");
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  // Numeric delay in seconds (RFC 9110 §10.2.3)
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(Math.ceil(seconds * 1000), cap);
  }

  // HTTP-date format
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const delta = Math.max(0, parsedDateMs - nowMs);
    return Math.min(delta, cap);
  }
  return null;
}

export function normalizeRetryOptions(retry = null, direct = {}) {
  const merged = {
    ...(retry && typeof retry === "object" ? retry : {}),
    ...(direct.maxRetries !== undefined ? { maxRetries: direct.maxRetries } : {}),
    ...(direct.baseDelayMs !== undefined ? { baseDelayMs: direct.baseDelayMs } : {}),
    ...(direct.maxRetryAfterMs !== undefined ? { maxRetryAfterMs: direct.maxRetryAfterMs } : {}),
  };
  const rawMaxRetries = Number(merged.maxRetries);
  const maxRetries = Number.isFinite(rawMaxRetries)
    ? Math.max(0, Math.min(MAX_ALLOWED_RETRIES, Math.trunc(rawMaxRetries)))
    : DEFAULT_RETRY_CONFIG.maxRetries;
  const rawBaseDelay = Number(merged.baseDelayMs);
  const baseDelayMs =
    Number.isFinite(rawBaseDelay) && rawBaseDelay >= 0
      ? Math.trunc(rawBaseDelay)
      : DEFAULT_RETRY_CONFIG.baseDelayMs;
  const rawMaxRetryAfter = Number(merged.maxRetryAfterMs);
  const maxRetryAfterMs =
    Number.isFinite(rawMaxRetryAfter) && rawMaxRetryAfter >= 0
      ? Math.trunc(rawMaxRetryAfter)
      : DEFAULT_RETRY_CONFIG.maxRetryAfterMs;
  return { maxRetries, baseDelayMs, maxRetryAfterMs };
}

export function computeRetryDelayMs(
  attempt,
  {
    baseDelayMs = DEFAULT_RETRY_CONFIG.baseDelayMs,
    maxRetryAfterMs = DEFAULT_RETRY_CONFIG.maxRetryAfterMs,
    retryAfterMs = null,
    randomImpl = Math.random,
  } = {},
) {
  const cap = Math.max(0, Number(maxRetryAfterMs) || 0);
  if (retryAfterMs !== null && retryAfterMs !== undefined && Number.isFinite(Number(retryAfterMs))) {
    return Math.max(0, Math.min(Math.trunc(Number(retryAfterMs)), cap));
  }
  const base = Math.max(0, Number(baseDelayMs) || 0);
  const exp = Math.min(base * 2 ** Math.max(0, attempt), cap);
  const rand = Math.max(0, Math.min(1, Number(randomImpl()) || 0));
  // Equal jitter in [0.5 * exp, 1.0 * exp], bounded by cap
  return Math.min(Math.round(exp * (0.5 + 0.5 * rand)), cap);
}

function defaultSleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeNonRetryableError(message, category = "non_retryable") {
  const err = new Error(message);
  err.retryable = false;
  err.category = category;
  return err;
}

function tryParseJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function findBalancedJson(text, openChar, closeChar) {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== openChar) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === openChar) {
        depth += 1;
      } else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1).trim();
          if (tryParseJson(candidate)) {
            return candidate;
          }
          break;
        }
      }
    }
  }
  return null;
}

function extractBalancedJson(text) {
  return findBalancedJson(text, "{", "}") ?? findBalancedJson(text, "[", "]");
}

export function stripJsonCodeFence(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return "";

  if ((text.startsWith("{") || text.startsWith("[")) && tryParseJson(text)) {
    return text;
  }

  // Check anchored or embedded markdown code fences first
  const fenceRegex = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(text)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;
    if (tryParseJson(inner)) return inner;
    const balancedInFence = extractBalancedJson(inner);
    if (balancedInFence) return balancedInFence;
  }

  // Fall back to balanced JSON object/array extraction for prose-wrapped responses
  // or JSON strings containing embedded markdown code fences
  const balanced = extractBalancedJson(text);
  if (balanced) return balanced;

  // Preserve legacy fence stripping if the entire reply was a single fence with malformed JSON
  if (text.startsWith("```")) {
    const anchored = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
    if (anchored) return anchored[1].trim();
  }
  return text;
}

export function isLoopbackUrl(apiUrl) {
  try {
    const { hostname } = new URL(String(apiUrl || ""));
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

function redactError(err, secret, depth = 0) {
  if (!secret || depth > 4) return err;
  if (err instanceof Error) {
    const safeMessage = redactSecret(err.message, secret);
    const hasCause = "cause" in err && err.cause !== undefined;
    const redactedCause = hasCause ? redactError(err.cause, secret, depth + 1) : undefined;
    if (safeMessage === err.message && (!hasCause || redactedCause === err.cause)) {
      return err;
    }
    const wrapped = new Error(safeMessage);
    wrapped.name = err.name;
    if ("code" in err) wrapped.code = err.code;
    if (hasCause) wrapped.cause = redactedCause;
    return wrapped;
  }
  if (typeof err === "string") {
    return redactSecret(err, secret);
  }
  return err;
}

function formatHttpError(errorPrefix, status, rawBody, apiKey = "") {
  const detail = redactSecret(String(rawBody ?? "").trim(), apiKey).slice(0, 300);
  const head = detail ? `${errorPrefix} HTTP ${status}: ${detail}` : `${errorPrefix} HTTP ${status}`;
  let hint;
  if (status === 401 || status === 403) {
    hint = "Check your API key (AGENT_MEMORY_API_KEY, OPENAI_API_KEY, or apiKeyFile) and account permissions.";
  } else if (status === 404) {
    hint = "Verify apiUrl and model name in your agent-memory configuration.";
  } else if (status === 429) {
    hint = "Rate limit or quota exceeded; retry later or switch to another model/provider.";
  } else if (status >= 500) {
    hint = "The upstream LLM service returned a server error; retry later or check provider status.";
  } else {
    hint = "Verify apiUrl, model, and request settings in your agent-memory configuration.";
  }
  return `${head}. ${hint}`;
}

async function readResponseText(res) {
  if (typeof res?.text === "function") {
    return await res.text();
  }
  if (typeof res?.json === "function") {
    const data = await res.json();
    return typeof data === "string" ? data : JSON.stringify(data);
  }
  return "";
}

async function readResponseJson(res, errorPrefix, apiKey = "") {
  if (typeof res?.text === "function") {
    const rawBody = await res.text();
    try {
      return JSON.parse(rawBody);
    } catch (err) {
      const safeErrMsg = redactSecret(err?.message || String(err), apiKey);
      const snippet = redactSecret(String(rawBody ?? "").trim(), apiKey).slice(0, 160);
      throw makeNonRetryableError(
        `${errorPrefix} returned invalid JSON response (${safeErrMsg})${snippet ? `: ${snippet}` : ""}. ` +
          "Verify that apiUrl points to an OpenAI-compatible /chat/completions endpoint.",
        "parse_error",
      );
    }
  }
  if (typeof res?.json === "function") {
    try {
      return await res.json();
    } catch (err) {
      const safeErrMsg = redactSecret(err?.message || String(err), apiKey);
      throw makeNonRetryableError(
        `${errorPrefix} returned invalid JSON response (${safeErrMsg}). ` +
          "Verify that apiUrl points to an OpenAI-compatible /chat/completions endpoint.",
        "parse_error",
      );
    }
  }
  throw makeNonRetryableError("Response object does not implement text() or json()", "parse_error");
}

export async function callOpenAiJsonChat({
  apiUrl,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  timeoutMs = 30_000,
  totalTimeoutMs = null,
  requiresApiKey = true,
  retry = null,
  maxRetries,
  baseDelayMs,
  maxRetryAfterMs,
  responseFormat = { type: "json_object" },
  errorPrefix = "LLM API",
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  randomImpl = Math.random,
  nowImpl = Date.now,
}) {
  const normalizedApiKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!normalizedApiKey && requiresApiKey && !isLoopbackUrl(apiUrl)) {
    throw makeNonRetryableError(
      `${errorPrefix} requires an API key for non-loopback endpoint (${apiUrl || "unset"}). ` +
        "Set AGENT_MEMORY_API_KEY, OPENAI_API_KEY, or configure apiKey / apiKeyFile in config.json (or use a local loopback endpoint).",
      "auth_error",
    );
  }

  const retryCfg = normalizeRetryOptions(retry, {
    maxRetries,
    baseDelayMs,
    maxRetryAfterMs,
  });

  const headers = { "Content-Type": "application/json" };
  if (normalizedApiKey) headers.Authorization = `Bearer ${normalizedApiKey}`;

  const activePayload = {
    model,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    messages,
  };

  const perAttemptTimeoutMs = Math.max(1, Number(timeoutMs) || 30_000);
  const hasDeadline =
    totalTimeoutMs !== null &&
    totalTimeoutMs !== undefined &&
    Number.isFinite(Number(totalTimeoutMs)) &&
    Number(totalTimeoutMs) > 0;
  const deadlineMs = hasDeadline ? nowImpl() + Number(totalTimeoutMs) : null;

  let downgradedResponseFormat = false;

  for (let attempt = 0; attempt <= retryCfg.maxRetries; attempt += 1) {
    if (deadlineMs !== null && nowImpl() >= deadlineMs) {
      const timeoutErr = new Error(`${errorPrefix} timed out after exceeding ${Number(totalTimeoutMs)}ms deadline.`);
      timeoutErr.name = "TimeoutError";
      throw redactError(timeoutErr, normalizedApiKey);
    }

    const computeSignalTimeout = () => {
      if (deadlineMs === null) return perAttemptTimeoutMs;
      return Math.max(1, Math.min(perAttemptTimeoutMs, deadlineMs - nowImpl()));
    };

    try {
      let res = await fetchImpl(apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(activePayload),
        signal: AbortSignal.timeout(computeSignalTimeout()),
      });

      if (res.status === 400 && activePayload.response_format && !downgradedResponseFormat) {
        const errText = await readResponseText(res);
        if (errText.includes("response_format")) {
          downgradedResponseFormat = true;
          delete activePayload.response_format;
          if (deadlineMs !== null && nowImpl() >= deadlineMs) {
            const timeoutErr = new Error(`${errorPrefix} timed out after exceeding ${Number(totalTimeoutMs)}ms deadline.`);
            timeoutErr.name = "TimeoutError";
            throw timeoutErr;
          }
          res = await fetchImpl(apiUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(activePayload),
            signal: AbortSignal.timeout(computeSignalTimeout()),
          });
        } else {
          throw makeNonRetryableError(
            formatHttpError(errorPrefix, 400, errText, normalizedApiKey),
            "client_error",
          );
        }
      }

      if (!res.ok) {
        const rawBody = await readResponseText(res);
        const errMsg = formatHttpError(errorPrefix, res.status, rawBody, normalizedApiKey);
        const classification = classifyLlmError({ status: res.status });
        if (!classification.retryable || attempt >= retryCfg.maxRetries) {
          throw makeNonRetryableError(errMsg, classification.category);
        }
        const retryAfterMs = parseRetryAfterMs(res.headers, nowImpl(), retryCfg.maxRetryAfterMs);
        const delayMs = computeRetryDelayMs(attempt, {
          baseDelayMs: retryCfg.baseDelayMs,
          maxRetryAfterMs: retryCfg.maxRetryAfterMs,
          retryAfterMs,
          randomImpl,
        });
        if (deadlineMs !== null) {
          const remainingMs = deadlineMs - nowImpl();
          if (remainingMs <= 0 || delayMs >= remainingMs) {
            throw makeNonRetryableError(errMsg, classification.category);
          }
        }
        await sleepImpl(delayMs);
        continue;
      }

      const parsed = await readResponseJson(res, errorPrefix, normalizedApiKey);
      const content = parsed?.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw makeNonRetryableError(
          `${errorPrefix} returned empty message.content. Verify the configured model returns chat completion text.`,
          "parse_error",
        );
      }
      const extracted = stripJsonCodeFence(content);
      try {
        return JSON.parse(extracted);
      } catch (err) {
        const safeErrMsg = redactSecret(err?.message || String(err), normalizedApiKey);
        const snippet = redactSecret(String(content ?? "").trim(), normalizedApiKey).slice(0, 160);
        throw makeNonRetryableError(
          `${errorPrefix} returned non-JSON message.content (${safeErrMsg})${snippet ? `: ${snippet}` : ""}. ` +
            "Ensure the configured model supports JSON output or retry with a JSON-capable model.",
          "parse_error",
        );
      }
    } catch (err) {
      const safeErr = redactError(err, normalizedApiKey);
      const classification = classifyLlmError({ error: err });
      if (!classification.retryable || attempt >= retryCfg.maxRetries) {
        throw safeErr;
      }
      const delayMs = computeRetryDelayMs(attempt, {
        baseDelayMs: retryCfg.baseDelayMs,
        maxRetryAfterMs: retryCfg.maxRetryAfterMs,
        randomImpl,
      });
      if (deadlineMs !== null) {
        const remainingMs = deadlineMs - nowImpl();
        if (remainingMs <= 0 || delayMs >= remainingMs) {
          throw safeErr;
        }
      }
      await sleepImpl(delayMs);
    }
  }
}
