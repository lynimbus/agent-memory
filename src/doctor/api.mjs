/**
 * API credentials and optional live endpoint reachability diagnostics.
 */

import { makeCheck, redactSecret } from "./config-view.mjs";

function isLoopbackUrl(apiUrl) {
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

export function checkApiCredentials(cfg) {
  const hasKey = Boolean(cfg.apiKey);
  const loopback = isLoopbackUrl(cfg.apiUrl);

  if (hasKey) {
    return makeCheck(
      "api.credentials",
      "api",
      "pass",
      `API key configured (source: ${cfg.apiKeySource || "configured"})`,
    );
  }
  if (loopback) {
    return makeCheck(
      "api.credentials",
      "api",
      "pass",
      `No API key configured; loopback endpoint (${cfg.apiUrl}) allows keyless requests`,
    );
  }
  return makeCheck(
    "api.credentials",
    "api",
    "fail",
    `No API key configured for non-loopback endpoint (${cfg.apiUrl})`,
    {
      remediation: `export AGENT_MEMORY_API_KEY="<your-api-key>" # or set apiKeyFile in "${cfg.configPath}"`,
    },
  );
}

function classifyApiEndpointResponse(res, probeUrl, rawUrl, configPath) {
  if (res.ok) {
    return makeCheck("api.endpoint", "api", "pass", `API endpoint reachable (HTTP ${res.status} from ${probeUrl})`);
  }
  if (res.status === 401 || res.status === 403) {
    return makeCheck(
      "api.endpoint",
      "api",
      "fail",
      `API endpoint rejected credentials (HTTP ${res.status} from ${probeUrl})`,
      {
        remediation: `Verify AGENT_MEMORY_API_KEY, OPENAI_API_KEY, or apiKeyFile in "${configPath}".`,
      },
    );
  }
  if (res.status === 404 || res.status === 405) {
    return makeCheck(
      "api.endpoint",
      "api",
      "warn",
      `API host is reachable but ${probeUrl} returned HTTP ${res.status}`,
      {
        remediation: `Verify apiUrl (${rawUrl}) points to an OpenAI-compatible chat completions endpoint.`,
      },
    );
  }
  return makeCheck("api.endpoint", "api", "fail", `API endpoint returned HTTP ${res.status} from ${probeUrl}`, {
    remediation: `Check upstream API availability and apiUrl (${rawUrl}).`,
  });
}

export async function checkApiEndpoint(cfg, { fetchImpl = fetch } = {}) {
  const rawUrl = String(cfg.apiUrl || "").trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return makeCheck("api.endpoint", "api", "fail", `Invalid apiUrl: ${rawUrl || "(empty)"}`, {
      remediation: `Set a valid OpenAI-compatible apiUrl in "${cfg.configPath}" or export AGENT_MEMORY_API_URL.`,
    });
  }

  const probeUrl = rawUrl.endsWith("/chat/completions")
    ? `${rawUrl.slice(0, -"/chat/completions".length)}/models`
    : parsedUrl.toString();

  const headers = {};
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${String(cfg.apiKey).trim()}`;
  }

  try {
    const res = await fetchImpl(probeUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(5000),
    });
    return classifyApiEndpointResponse(res, probeUrl, rawUrl, cfg.configPath);
  } catch (err) {
    const safeMsg = redactSecret(err?.message || String(err), cfg.apiKey);
    return makeCheck("api.endpoint", "api", "fail", `API endpoint unreachable (${probeUrl}): ${safeMsg}`, {
      remediation: `Verify network connectivity and apiUrl (${rawUrl}).`,
    });
  }
}
