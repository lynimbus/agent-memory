/**
 * Shared lightweight OpenAI-compatible JSON chat client.
 * Handles Bearer authentication, AbortSignal timeouts, HTTP 400 response_format
 * fallback retry, Markdown JSON code-fence stripping, and JSON parsing.
 */

export function stripJsonCodeFence(rawText) {
  let text = String(rawText ?? "").trim();
  if (text.startsWith("```")) {
    const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
    if (match) text = match[1].trim();
  }
  return text;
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

async function readResponseJson(res) {
  if (typeof res?.text === "function") {
    const rawBody = await res.text();
    return JSON.parse(rawBody);
  }
  if (typeof res?.json === "function") {
    return await res.json();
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
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const payload = {
    model,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    messages,
  };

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
      throw new Error(
        errText ? `${errorPrefix} HTTP 400: ${errText.slice(0, 300)}` : `${errorPrefix} HTTP 400`,
      );
    }
  }

  if (!res.ok) {
    const rawBody = await readResponseText(res);
    throw new Error(
      rawBody
        ? `${errorPrefix} HTTP ${res.status}: ${rawBody.slice(0, 300)}`
        : `${errorPrefix} HTTP ${res.status}`,
    );
  }

  const parsed = await readResponseJson(res);
  const content = parsed?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`${errorPrefix} returned empty message.content`);
  }
  return JSON.parse(stripJsonCodeFence(content));
}
