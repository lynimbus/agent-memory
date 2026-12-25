/**
 * Shared lightweight OpenAI-compatible JSON chat client.
 * Handles Bearer authentication, AbortSignal timeouts, HTTP 400 response_format
 * fallback retry, Markdown JSON code-fence stripping, and JSON parsing.
 */

import { redactSecret } from "./utils.mjs";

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
      throw new Error(
        `${errorPrefix} returned invalid JSON response (${safeErrMsg})${snippet ? `: ${snippet}` : ""}. ` +
          "Verify that apiUrl points to an OpenAI-compatible /chat/completions endpoint.",
      );
    }
  }
  if (typeof res?.json === "function") {
    try {
      return await res.json();
    } catch (err) {
      const safeErrMsg = redactSecret(err?.message || String(err), apiKey);
      throw new Error(
        `${errorPrefix} returned invalid JSON response (${safeErrMsg}). ` +
          "Verify that apiUrl points to an OpenAI-compatible /chat/completions endpoint.",
      );
    }
  }
  throw new Error("Response object does not implement text() or json()");
}

export async function callOpenAiJsonChat({
  apiUrl,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  timeoutMs = 30_000,
  responseFormat = { type: "json_object" },
  errorPrefix = "LLM API",
  fetchImpl = fetch,
}) {
  const normalizedApiKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!normalizedApiKey && !isLoopbackUrl(apiUrl)) {
    throw new Error(
      `${errorPrefix} requires an API key for non-loopback endpoint (${apiUrl || "unset"}). ` +
        "Set AGENT_MEMORY_API_KEY, OPENAI_API_KEY, or configure apiKey / apiKeyFile in config.json (or use a local loopback endpoint).",
    );
  }

  const headers = { "Content-Type": "application/json" };
  if (normalizedApiKey) headers.Authorization = `Bearer ${normalizedApiKey}`;

  const payload = {
    model,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    messages,
  };

  try {
    let res = await fetchImpl(apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 400 && payload.response_format) {
      const errText = await readResponseText(res);
      if (errText.includes("response_format")) {
        const retryPayload = { ...payload };
        delete retryPayload.response_format;
        res = await fetchImpl(apiUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(retryPayload),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } else {
        throw new Error(formatHttpError(errorPrefix, 400, errText, normalizedApiKey));
      }
    }

    if (!res.ok) {
      const rawBody = await readResponseText(res);
      throw new Error(formatHttpError(errorPrefix, res.status, rawBody, normalizedApiKey));
    }

    const parsed = await readResponseJson(res, errorPrefix, normalizedApiKey);
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new Error(
        `${errorPrefix} returned empty message.content. Verify the configured model returns chat completion text.`,
      );
    }
    const extracted = stripJsonCodeFence(content);
    try {
      return JSON.parse(extracted);
    } catch (err) {
      const safeErrMsg = redactSecret(err?.message || String(err), normalizedApiKey);
      const snippet = redactSecret(String(content ?? "").trim(), normalizedApiKey).slice(0, 160);
      throw new Error(
        `${errorPrefix} returned non-JSON message.content (${safeErrMsg})${snippet ? `: ${snippet}` : ""}. ` +
          "Ensure the configured model supports JSON output or retry with a JSON-capable model.",
      );
    }
  } catch (err) {
    throw redactError(err, normalizedApiKey);
  }
}
