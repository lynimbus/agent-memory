/**
 * OpenAI-compatible embeddings client, privacy-aware text preparation,
 * and non-blocking batch backfill for archive.sqlite.
 * Zero external npm dependencies (Node.js built-ins only).
 */

import crypto from "node:crypto";
import fs from "node:fs";

import { DEFAULT_CONFIG, isEnabled, normalizeExcludedProjects } from "./config.mjs";
import { isLoopbackUrl } from "./llm.mjs";
import {
  listPendingEmbeddingItemsDb,
  upsertEmbeddingsBatch,
  withArchiveDb,
} from "./store/sqlite.mjs";
import { sanitizeSingleLine, stripSystemWrappers, toIsoAndMs } from "./utils.mjs";
import {
  cosineSimilarity,
  decodeVectorBlob,
  encodeVectorBlob,
  fuseWithRrf,
  normalizeVector,
} from "./vector.mjs";

export {
  cosineSimilarity,
  decodeVectorBlob,
  encodeVectorBlob,
  fuseWithRrf,
  normalizeVector,
};

export function deriveEmbeddingsUrl(chatApiUrl) {
  const raw = typeof chatApiUrl === "string" ? chatApiUrl.trim() : "";
  if (!raw) return "https://api.openai.com/v1/embeddings";
  if (/\/chat\/completions\/?$/i.test(raw)) {
    return raw.replace(/\/chat\/completions\/?$/i, "/embeddings");
  }
  if (/\/embeddings\/?$/i.test(raw)) {
    return raw.replace(/\/+$/, "");
  }
  if (/\/v1\/?$/i.test(raw)) {
    return `${raw.replace(/\/+$/, "")}/embeddings`;
  }
  return "https://api.openai.com/v1/embeddings";
}

export function resolveEmbeddingsConfig(cfg) {
  const section = cfg?.embeddings || {};
  const defaults = DEFAULT_CONFIG.embeddings;
  const enabled = isEnabled(section, false);
  const explicitUrl = typeof section.apiUrl === "string" ? section.apiUrl.trim() : "";
  const apiUrl = explicitUrl || deriveEmbeddingsUrl(cfg?.apiUrl);
  const rawApiKey =
    (typeof section.apiKey === "string" && section.apiKey.trim()) ||
    (typeof cfg?.apiKey === "string" && cfg.apiKey.trim()) ||
    "";
  const apiKey = rawApiKey || null;
  const model = (typeof section.model === "string" ? section.model.trim() : "") || defaults.model;
  const timeoutMs = Math.max(
    100,
    Math.min(120_000, Math.trunc(Number(section.timeoutMs) || defaults.timeoutMs)),
  );
  const batchSize = Math.max(
    1,
    Math.min(256, Math.trunc(Number(section.batchSize) || defaults.batchSize)),
  );
  const maxChars = Math.max(
    200,
    Math.min(32_000, Math.trunc(Number(section.maxChars) || defaults.maxChars)),
  );
  const maxScanRows = Math.max(
    100,
    Math.min(200_000, Math.trunc(Number(section.maxScanRows) || defaults.maxScanRows)),
  );
  const rawMinSim = Number(section.minSimilarity);
  const minSimilarity = Number.isFinite(rawMinSim)
    ? Math.max(-1, Math.min(1, rawMinSim))
    : defaults.minSimilarity;
  const loopback = isLoopbackUrl(apiUrl);

  let reason = null;
  if (!enabled) {
    reason = "disabled";
  } else if (!apiUrl) {
    reason = "missing_url";
  } else if (!model) {
    reason = "missing_model";
  } else if (!apiKey && !loopback) {
    reason = "missing_api_key";
  }

  return {
    enabled,
    configured: reason === null,
    reason,
    apiUrl,
    apiKey,
    model,
    timeoutMs,
    batchSize,
    maxChars,
    maxScanRows,
    minSimilarity,
    isLoopback: loopback,
  };
}

async function readResponseText(res) {
  if (typeof res?.text === "function") return await res.text();
  if (typeof res?.json === "function") {
    const data = await res.json();
    return typeof data === "string" ? data : JSON.stringify(data);
  }
  return "";
}

async function readResponseJson(res, errorPrefix) {
  if (typeof res?.text === "function") {
    const rawBody = await res.text();
    try {
      return JSON.parse(rawBody);
    } catch (err) {
      const snippet = String(rawBody ?? "").trim().slice(0, 160);
      throw new Error(
        `${errorPrefix} returned invalid JSON response (${err.message})${snippet ? `: ${snippet}` : ""}.`,
      );
    }
  }
  if (typeof res?.json === "function") {
    try {
      return await res.json();
    } catch (err) {
      throw new Error(`${errorPrefix} returned invalid JSON response (${err.message}).`);
    }
  }
  throw new Error("Response object does not implement text() or json()");
}

export async function callOpenAiEmbeddings({
  apiUrl,
  apiKey,
  model,
  input,
  timeoutMs = 3000,
  errorPrefix = "Embeddings API",
  fetchImpl = fetch,
}) {
  const inputs = Array.isArray(input) ? input.map((v) => String(v ?? "")) : [String(input ?? "")];
  if (inputs.length === 0) {
    return { vectors: [], model, dimensions: 0 };
  }

  const normalizedApiKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!normalizedApiKey && !isLoopbackUrl(apiUrl)) {
    throw new Error(
      `${errorPrefix} requires an API key for non-loopback endpoint (${apiUrl || "unset"}). ` +
        "Set AGENT_MEMORY_EMBEDDINGS_API_KEY, AGENT_MEMORY_API_KEY, OPENAI_API_KEY, or use a local loopback endpoint.",
    );
  }

  const headers = { "Content-Type": "application/json" };
  if (normalizedApiKey) {
    headers.Authorization = `Bearer ${normalizedApiKey}`;
  }

  const res = await fetchImpl(apiUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, input: inputs }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const rawBody = await readResponseText(res);
    const detail = String(rawBody ?? "").trim().slice(0, 300);
    throw new Error(
      detail ? `${errorPrefix} HTTP ${res.status}: ${detail}` : `${errorPrefix} HTTP ${res.status}`,
    );
  }

  const parsed = await readResponseJson(res, errorPrefix);
  if (!Array.isArray(parsed?.data) || parsed.data.length !== inputs.length) {
    throw new Error(
      `${errorPrefix} returned invalid data array (expected ${inputs.length} embeddings, got ${Array.isArray(parsed?.data) ? parsed.data.length : typeof parsed?.data}).`,
    );
  }

  const ordered = [...parsed.data].sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
  const vectors = [];
  let dimensions = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const normalized = normalizeVector(ordered[i]?.embedding);
    if (!normalized) {
      throw new Error(`${errorPrefix} returned invalid or zero-norm embedding vector at index ${i}.`);
    }
    if (dimensions === 0) {
      dimensions = normalized.length;
    } else if (normalized.length !== dimensions) {
      throw new Error(
        `${errorPrefix} returned inconsistent vector dimensions (${normalized.length} vs ${dimensions}).`,
      );
    }
    vectors.push(normalized);
  }

  return {
    vectors,
    model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : model,
    dimensions,
  };
}

export async function embedQuery(cfg, query, { fetchImpl = fetch } = {}) {
  const embCfg = resolveEmbeddingsConfig(cfg);
  if (!embCfg.configured) {
    throw new Error(`Embeddings not configured (${embCfg.reason})`);
  }
  const clean = sanitizeSingleLine(query).slice(0, embCfg.maxChars);
  if (!clean) {
    throw new Error("Query text is empty");
  }
  const res = await callOpenAiEmbeddings({
    apiUrl: embCfg.apiUrl,
    apiKey: embCfg.apiKey,
    model: embCfg.model,
    input: [clean],
    timeoutMs: embCfg.timeoutMs,
    fetchImpl,
  });
  return {
    vector: res.vectors[0],
    model: embCfg.model,
    responseModel: res.model,
    dimensions: res.dimensions,
  };
}

export function buildMessageEmbeddingText(row, { stripPrivateTags = true, maxChars = 4000 } = {}) {
  const cleanBody = stripSystemWrappers(row?.content ?? "", {
    source: row?.source ?? null,
    role: row?.role ?? null,
    stripPrivateTags,
  }).trim();
  if (!cleanBody) return "";
  const title = sanitizeSingleLine(row?.session_title || "");
  const combined = title ? `${title}\n${cleanBody}` : cleanBody;
  return combined.slice(0, maxChars).trim();
}

export function buildExplicitEmbeddingText(row, { stripPrivateTags = true, maxChars = 4000 } = {}) {
  const cleanBody = stripSystemWrappers(row?.content ?? "", {
    source: row?.source ?? "explicit",
    role: "explicit",
    stripPrivateTags,
  }).trim();
  if (!cleanBody) return "";
  const parts = [];
  if (row?.category) parts.push(`[${sanitizeSingleLine(row.category)}]`);
  if (row?.project) parts.push(`project:${sanitizeSingleLine(row.project)}`);
  parts.push(cleanBody);
  return parts.join(" ").slice(0, maxChars).trim();
}

export function hashEmbeddingText(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 32);
}

/**
 * Generate missing embeddings in batches for active explicit memories and archived messages.
 * Network requests run outside SQLite write transactions so local writes are never blocked.
 */
export async function backfillEmbeddings(
  cfg,
  {
    fetchImpl = fetch,
    limit = null,
    batchSize = null,
    force = false,
    dryRun = false,
    now = new Date(),
  } = {},
) {
  const embCfg = resolveEmbeddingsConfig(cfg);
  if (!embCfg.enabled) {
    return {
      skipped: true,
      reason: "disabled",
      model: embCfg.model,
      indexedMessages: 0,
      indexedExplicit: 0,
      totalIndexed: 0,
      pendingMessages: 0,
      pendingExplicit: 0,
      batches: 0,
    };
  }
  if (!embCfg.configured) {
    return {
      skipped: true,
      reason: embCfg.reason,
      model: embCfg.model,
      indexedMessages: 0,
      indexedExplicit: 0,
      totalIndexed: 0,
      pendingMessages: 0,
      pendingExplicit: 0,
      batches: 0,
    };
  }
  if (!cfg?.archiveDbPath || !fs.existsSync(cfg.archiveDbPath)) {
    return {
      skipped: true,
      reason: "no_archive_db",
      model: embCfg.model,
      indexedMessages: 0,
      indexedExplicit: 0,
      totalIndexed: 0,
      pendingMessages: 0,
      pendingExplicit: 0,
      batches: 0,
    };
  }

  const excludedProjects = normalizeExcludedProjects(cfg.privacy?.excludedProjects);
  const stripPrivateTags = cfg.privacy?.stripPrivateTags !== false;
  const effectiveBatchSize = Math.max(
    1,
    Math.min(256, Math.trunc(Number(batchSize) || embCfg.batchSize)),
  );

  const pending = withArchiveDb(cfg.archiveDbPath, (db) =>
    listPendingEmbeddingItemsDb(db, {
      model: embCfg.model,
      force: Boolean(force),
      excludedProjects,
      limit,
    }),
  );

  const workItems = [];
  let skippedEmpty = 0;

  for (const row of pending.explicit) {
    const text = buildExplicitEmbeddingText(row, { stripPrivateTags, maxChars: embCfg.maxChars });
    if (!text) {
      skippedEmpty += 1;
      continue;
    }
    workItems.push({
      item_type: "explicit",
      item_id: row.id,
      text,
      content_hash: hashEmbeddingText(text),
    });
  }

  for (const row of pending.messages) {
    const text = buildMessageEmbeddingText(row, { stripPrivateTags, maxChars: embCfg.maxChars });
    if (!text) {
      skippedEmpty += 1;
      continue;
    }
    workItems.push({
      item_type: "message",
      item_id: row.id,
      text,
      content_hash: hashEmbeddingText(text),
    });
  }

  const pendingExplicit = workItems.filter((w) => w.item_type === "explicit").length;
  const pendingMessages = workItems.filter((w) => w.item_type === "message").length;

  if (dryRun || workItems.length === 0) {
    return {
      skipped: workItems.length === 0 && !dryRun,
      ...(dryRun ? { dryRun: true } : {}),
      ...(workItems.length === 0 && !dryRun ? { reason: "up_to_date" } : {}),
      model: embCfg.model,
      dimensions: null,
      indexedMessages: 0,
      indexedExplicit: 0,
      totalIndexed: 0,
      pendingMessages,
      pendingExplicit,
      skippedEmpty,
      batches: 0,
    };
  }

  const ts = toIsoAndMs(now instanceof Date ? now.getTime() : now);
  let indexedMessages = 0;
  let indexedExplicit = 0;
  let dimensions = null;
  let batches = 0;

  for (let offset = 0; offset < workItems.length; offset += effectiveBatchSize) {
    const chunk = workItems.slice(offset, offset + effectiveBatchSize);
    const { vectors, dimensions: chunkDims } = await callOpenAiEmbeddings({
      apiUrl: embCfg.apiUrl,
      apiKey: embCfg.apiKey,
      model: embCfg.model,
      input: chunk.map((c) => c.text),
      timeoutMs: embCfg.timeoutMs,
      fetchImpl,
    });
    if (dimensions === null) dimensions = chunkDims;

    const rowsToWrite = chunk.map((item, idx) => ({
      item_type: item.item_type,
      item_id: item.item_id,
      model: embCfg.model,
      dimensions: vectors[idx].length,
      content_hash: item.content_hash,
      vector: vectors[idx],
      created_at: ts.iso,
      created_at_ms: ts.ms,
    }));

    withArchiveDb(cfg.archiveDbPath, (db) => {
      upsertEmbeddingsBatch(db, rowsToWrite);
    });

    for (const item of chunk) {
      if (item.item_type === "explicit") indexedExplicit += 1;
      else indexedMessages += 1;
    }
    batches += 1;
  }

  return {
    skipped: false,
    model: embCfg.model,
    dimensions,
    indexedMessages,
    indexedExplicit,
    totalIndexed: indexedMessages + indexedExplicit,
    pendingMessages,
    pendingExplicit,
    skippedEmpty,
    batches,
  };
}
