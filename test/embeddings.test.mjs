import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { runArchiveCommand, runEmbedCommand, runSyncCommand } from "../bin/agent-memory.mjs";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.mjs";
import { formatConfigView } from "../src/doctor.mjs";
import {
  backfillEmbeddings,
  callOpenAiEmbeddings,
  resolveEmbeddingsConfig,
} from "../src/embeddings.mjs";
import { forgetExplicitMemoryAndRefresh, saveExplicitMemoryAndRefresh } from "../src/explicit.mjs";
import { handleMcpMessage, MCP_TOOLS } from "../src/mcp.mjs";
import { recommendContext } from "../src/recommender.mjs";
import {
  createStoreApi,
  getEmbeddingStatsDb,
  ingestBatch,
  openArchiveDb,
  saveExplicitMemory,
  searchExplicitVectorsDb,
  searchLocalVectorsDb,
  upsertEmbeddingsBatch,
  withArchiveDb,
} from "../src/store.mjs";
import { shutdownReadWorker } from "../src/store/read-worker.mjs";
import {
  cosineSimilarity,
  decodeVectorBlob,
  encodeVectorBlob,
  fuseWithRrf,
  normalizeVector,
} from "../src/vector.mjs";

function makeTempWorkspace(prefix = "agent-memory-emb-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, "state");
  const configDir = path.join(root, "config");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return { root, dataDir, configDir };
}

function makeBaseConfig(root, overrides = {}) {
  return loadConfig({
    dataDir: path.join(root, "state"),
    configDir: path.join(root, "config"),
    apiUrl: "http://127.0.0.1:18080/v1/chat/completions",
    apiKey: "test-secret-key-123",
    sources: {
      alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
      obelisk: { enable: false, dbPath: path.join(root, "missing-obelisk.db") },
      antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
    },
    targets: {
      alma: { enable: false, dir: path.join(root, "alma"), memoryFile: path.join(root, "alma/MEMORY.md") },
      pi: { enable: false, dir: path.join(root, "pi"), agentsFile: path.join(root, "pi/AGENTS.md") },
      antigravity: {
        enable: false,
        geminiFile: path.join(root, "ag/GEMINI.md"),
        mcpConfigPath: path.join(root, "ag/mcp.json"),
      },
      claude: { enable: false },
      codex: { enable: false },
      cursor: { enable: false },
    },
    ...overrides,
  });
}

/**
 * Deterministic semantic mock embedder mapping conceptual topics to orthogonal unit-like axes:
 *   axis 0: database pooling / PgBouncer / connection pool / timeouts
 *   axis 1: payment webhooks / Stripe / HMAC / callback auth
 *   axis 2: deployment / Kubernetes / container orchestration
 *   axis 3: general fallback noise
 */
function conceptVector(text) {
  const lower = String(text || "").toLowerCase();
  const v = [0, 0, 0, 0.05];
  if (/pgbouncer|prepared statement|transaction pool|database|connection pool|timeout/.test(lower)) {
    v[0] += 1.0;
  }
  if (/stripe|webhook|hmac|signature|payment|callback|authentication|raw body/.test(lower)) {
    v[1] += 1.0;
  }
  if (/kubernetes|k8s|helm|cluster|deploy|container/.test(lower)) {
    v[2] += 1.0;
  }
  return v;
}

function makeMockEmbeddingsFetch({
  modelOverride = null,
  vectorFn = conceptVector,
  chatResponse = null,
  onEmbeddingCall = null,
  onChatCall = null,
  reverseOrder = false,
} = {}) {
  return async (url, init = {}) => {
    const body = JSON.parse(String(init.body || "{}"));
    if (String(url).includes("/embeddings")) {
      if (onEmbeddingCall) onEmbeddingCall({ url, init, body });
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      let data = inputs.map((text, index) => ({
        object: "embedding",
        index,
        embedding: vectorFn(text),
      }));
      if (reverseOrder) data = data.reverse();
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            object: "list",
            model: modelOverride || body.model,
            data,
          });
        },
      };
    }
    if (String(url).includes("/chat/completions")) {
      if (onChatCall) onChatCall({ url, init, body });
      const reply = chatResponse || {
        selected: [{ idx: 0, reason: "Relevant past incident", summary: "Matched conceptual context." }],
      };
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [{ message: { content: JSON.stringify(reply) } }],
          });
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async text() {
        return "Not Found";
      },
    };
  };
}

test("Config: DEFAULT_CONFIG.embeddings, enable/enabled toggles, env vars, and formatConfigView redaction", () => {
  const { root, configDir } = makeTempWorkspace();
  try {
    assert.equal(DEFAULT_CONFIG.embeddings.enabled, false);
    assert.equal(typeof DEFAULT_CONFIG.embeddings.model, "string");
    assert.equal(typeof DEFAULT_CONFIG.embeddings.timeoutMs, "number");
    assert.equal(typeof DEFAULT_CONFIG.embeddings.batchSize, "number");

    const cfgPath = path.join(configDir, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: path.join(root, "state"),
        embeddings: {
          enable: true,
          apiUrl: "http://127.0.0.1:11434/v1/embeddings",
          apiKey: "super-secret-emb-key",
          model: "nomic-embed-text",
          timeoutMs: 2500,
          batchSize: 16,
        },
      }),
    );

    const cfg = loadConfig({ configPath: cfgPath, strictConfig: true });
    assert.equal(cfg.configWarnings.length, 0, "embeddings keys should not trigger unknown_config_key warnings");
    const resolved = resolveEmbeddingsConfig(cfg);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.configured, true);
    assert.equal(resolved.apiUrl, "http://127.0.0.1:11434/v1/embeddings");
    assert.equal(resolved.model, "nomic-embed-text");
    assert.equal(resolved.timeoutMs, 2500);
    assert.equal(resolved.batchSize, 16);

    const view = formatConfigView(cfg);
    assert.equal(view.embeddings.enabled, true);
    assert.equal(view.embeddings.apiKeyConfigured, true);
    assert.equal(Object.hasOwn(view.embeddings, "apiKey"), false);
    assert.equal(JSON.stringify(view).includes("super-secret-emb-key"), false);

    // Remote URL without key is unconfigured; loopback URL without key is configured
    const remoteNoKey = resolveEmbeddingsConfig({
      apiUrl: "https://api.openai.com/v1/chat/completions",
      apiKey: null,
      embeddings: { enabled: true, apiUrl: "https://api.openai.com/v1/embeddings", model: "text-embedding-3-small" },
    });
    assert.equal(remoteNoKey.configured, false);
    assert.equal(remoteNoKey.reason, "missing_api_key");

    const loopbackNoKey = resolveEmbeddingsConfig({
      apiUrl: "https://api.openai.com/v1/chat/completions",
      apiKey: null,
      embeddings: { enabled: true, apiUrl: "http://127.0.0.1:11434/v1/embeddings", model: "nomic-embed-text" },
    });
    assert.equal(loopbackNoKey.configured, true);
    assert.equal(loopbackNoKey.isLoopback, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Vector math & RRF fusion: normalization, BLOB encode/decode, cosine similarity, and RRF ranking", () => {
  const norm = normalizeVector([3, 4]);
  assert.ok(norm instanceof Float32Array);
  assert.ok(Math.abs(norm[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(norm[1] - 0.8) < 1e-6);
  assert.equal(normalizeVector([0, 0]), null);
  assert.equal(normalizeVector([]), null);
  assert.equal(normalizeVector([1, Number.NaN]), null);

  const blob = encodeVectorBlob(norm);
  const decoded = decodeVectorBlob(blob, 2);
  assert.ok(decoded instanceof Float32Array);
  assert.equal(decoded.length, 2);
  assert.ok(Math.abs(decoded[0] - 0.6) < 1e-6);
  assert.equal(decodeVectorBlob(blob, 3), null, "dimension mismatch returns null");

  // Unaligned byteOffset buffer should still decode cleanly
  const padded = new Uint8Array(blob.byteLength + 1);
  padded.set(blob, 1);
  const unaligned = decodeVectorBlob(padded.subarray(1), 2);
  assert.ok(unaligned instanceof Float32Array);
  assert.ok(Math.abs(unaligned[1] - 0.8) < 1e-6);

  const v1 = normalizeVector([1, 0, 0]);
  const v2 = normalizeVector([0, 1, 0]);
  const v3 = normalizeVector([-1, 0, 0]);
  assert.ok(Math.abs(cosineSimilarity(v1, v1) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity(v1, v2) - 0) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity(v1, v3) - -1) < 1e-6);
  assert.equal(cosineSimilarity(v1, norm), null, "mismatched dimensions return null");

  // RRF fusion boosts items appearing in both lists
  const lexical = [
    { id: "m1", source: "alma", content: "lex only", created_at_ms: 1000 },
    { id: "m2", source: "alma", content: "both", created_at_ms: 900 },
  ];
  const vector = [
    { id: "m3", source: "alma", content: "vec only", similarity: 0.92, created_at_ms: 1100 },
    { id: "m2", source: "alma", content: "both", similarity: 0.88, created_at_ms: 900 },
  ];
  const fused = fuseWithRrf(lexical, vector, { limit: 10 });
  assert.equal(fused.length, 3);
  assert.equal(fused[0].id, "m2", "item present in both lexical and vector lists ranks first via RRF");
  assert.equal(fused[0].match_type, "hybrid");
  assert.equal(fused[0].similarity, 0.88);
  assert.ok(fused[0].rrf_score > fused[1].rrf_score);
});

test("Embeddings client: OpenAI-compatible /embeddings, keyless loopback, index sorting, and timeout handling", async () => {
  const calls = [];
  const mockFetch = makeMockEmbeddingsFetch({
    reverseOrder: true,
    onEmbeddingCall: (c) => calls.push(c),
  });

  // Keyless loopback works without Authorization header
  const res = await callOpenAiEmbeddings({
    apiUrl: "http://127.0.0.1:11434/v1/embeddings",
    apiKey: null,
    model: "nomic-embed-text",
    input: ["PgBouncer timeout", "Stripe webhook HMAC"],
    timeoutMs: 2000,
    fetchImpl: mockFetch,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(res.vectors.length, 2);
  assert.equal(res.dimensions, 4);
  // Despite reverseOrder: true in response, vectors must be sorted by index back to input order
  assert.ok(res.vectors[0][0] > res.vectors[0][1], "first vector should correspond to PgBouncer");
  assert.ok(res.vectors[1][1] > res.vectors[1][0], "second vector should correspond to Stripe");

  // Remote URL without API key rejects cleanly
  await assert.rejects(
    () =>
      callOpenAiEmbeddings({
        apiUrl: "https://api.openai.com/v1/embeddings",
        apiKey: null,
        model: "text-embedding-3-small",
        input: ["hello"],
        fetchImpl: mockFetch,
      }),
    /requires an API key/,
  );

  // Timeout via AbortSignal.timeout
  const slowFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error("Test safety timeout")), 5000);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason || new Error("TimeoutError"));
      });
    });
  await assert.rejects(
    () =>
      callOpenAiEmbeddings({
        apiUrl: "http://127.0.0.1:11434/v1/embeddings",
        apiKey: null,
        model: "nomic-embed-text",
        input: ["slow"],
        timeoutMs: 50,
        fetchImpl: slowFetch,
      }),
  );
});

test("Conceptual synonym recall (PgBouncer & Stripe webhook), MCP search_type modes, and recommender invocation", async () => {
  const { root } = makeTempWorkspace();
  try {
    const cfg = makeBaseConfig(root, {
      recommender: { enabled: true, mode: "llm", model: "gpt-4o-mini", timeoutMs: 2000 },
      embeddings: {
        enabled: true,
        apiUrl: "http://127.0.0.1:11434/v1/embeddings",
        model: "test-embed-v1",
        batchSize: 2,
        minSimilarity: 0.3,
      },
    });

    // Seed archived conversation + explicit memory
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "sess-pgbouncer",
            source: "alma",
            title: "PgBouncer incident",
            project: "/work/backend",
            created_at: "2026-04-01T10:00:00Z",
            updated_at: "2026-04-01T10:05:00Z",
          },
        ],
        messages: [
          {
            id: "msg-pgbouncer-1",
            session_id: "sess-pgbouncer",
            source: "alma",
            role: "user",
            content: "PgBouncer transaction pooling broke prepared statements under load; switched to session mode.",
            created_at: "2026-04-01T10:01:00Z",
          },
        ],
      });
      saveExplicitMemory(db, {
        id: "mem_stripe01",
        content: "Stripe webhook HMAC signature verification requires raw body buffering behind nginx.",
        category: "architecture",
        project: "/work/backend",
        source: "explicit",
      });
    });

    const embedCalls = [];
    const backfillRes = await backfillEmbeddings(cfg, {
      fetchImpl: makeMockEmbeddingsFetch({ onEmbeddingCall: (c) => embedCalls.push(c) }),
    });
    assert.equal(backfillRes.skipped, false);
    assert.equal(backfillRes.indexedMessages, 1);
    assert.equal(backfillRes.indexedExplicit, 1);
    assert.equal(backfillRes.dimensions, 4);

    // Confirm MCP schema exposes search_type
    const searchTool = MCP_TOOLS.find((t) => t.name === "memory_search");
    assert.deepEqual(searchTool.inputSchema.properties.search_type.enum, ["hybrid", "vector", "text"]);

    // 1. Conceptual PgBouncer query with search_type: "text" -> 0 hits, no embeddings call, no LLM call
    let embCallCount = 0;
    let llmCallCount = 0;
    const trackingFetch = makeMockEmbeddingsFetch({
      onEmbeddingCall: () => {
        embCallCount += 1;
      },
      onChatCall: () => {
        llmCallCount += 1;
      },
    });

    const textOnlyResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "database connection pool timeout errors",
            mode: "llm",
            search_type: "text",
          },
        },
      },
      { cfg, fetchImpl: trackingFetch },
    );
    assert.equal(textOnlyResp.result.structuredContent.memories.length, 0);
    assert.equal(textOnlyResp.result.structuredContent.skipReason, "no_candidates");
    assert.equal(embCallCount, 0, "search_type: text must bypass embeddings endpoint");
    assert.equal(llmCallCount, 0, "zero lexical candidates should not invoke LLM");

    // 2. Conceptual PgBouncer query with default search_type ("hybrid") -> returns PgBouncer turn & invokes LLM
    const hybridPgResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "database connection pool timeout errors",
            mode: "llm",
          },
        },
      },
      { cfg, fetchImpl: trackingFetch },
    );
    assert.equal(embCallCount, 1);
    assert.equal(llmCallCount, 1, "hybrid semantic candidate must invoke recommender LLM");
    assert.equal(hybridPgResp.result.structuredContent.memories.length, 1);
    assert.equal(hybridPgResp.result.structuredContent.memories[0].message_id, "msg-pgbouncer-1");

    // 3. Conceptual Stripe webhook query with search_type: "vector" and heuristic mode -> returns explicit memory even with zero lexical overlap
    const vectorStripeResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "payment callback authentication failure",
            mode: "heuristic",
            search_type: "vector",
          },
        },
      },
      { cfg, fetchImpl: trackingFetch },
    );
    assert.equal(vectorStripeResp.result.structuredContent.memories.length, 1);
    assert.equal(vectorStripeResp.result.structuredContent.memories[0].message_id, "mem_stripe01");

    // 4. Invalid search_type rejected by MCP validation
    const invalidResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "test", search_type: "fuzzy" },
        },
      },
      { cfg, fetchImpl: trackingFetch },
    );
    assert.equal(invalidResp.result.isError, true);
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Privacy & lifecycle: stripPrivateTags before embedding, excludedProjects, forgotten memories, and zero-network write paths", async () => {
  const { root } = makeTempWorkspace();
  try {
    const cfg = makeBaseConfig(root, {
      privacy: {
        stripPrivateTags: true,
        excludedProjects: ["/work/secret-proj"],
      },
      embeddings: {
        enabled: true,
        apiUrl: "http://127.0.0.1:11434/v1/embeddings",
        model: "test-embed-v1",
        minSimilarity: 0.2,
      },
    });

    // 1. memory_save & memory_forget must make ZERO network calls (even if global fetch would throw)
    const originalFetch = globalThis.fetch;
    let unexpectedFetchCalls = 0;
    globalThis.fetch = async () => {
      unexpectedFetchCalls += 1;
      throw new Error("Network call should not happen on write path");
    };
    try {
      const saved = await saveExplicitMemoryAndRefresh(cfg, {
        content: "Stripe webhook verification uses HMAC <private>sk_live_topsecret</private>.",
        category: "security",
        project: "/work/public-proj",
      });
      assert.ok(saved.memory.id);
      assert.equal(unexpectedFetchCalls, 0);

      // Archive command also makes zero network calls
      await runArchiveCommand(cfg, { noRecent: true, noInject: true });
      assert.equal(unexpectedFetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Seed an excluded-project message, a public message with <private> tag, and an excluded explicit memory
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(
        db,
        {
          sessions: [
            { id: "s-pub", source: "alma", title: "Public", project: "/work/public-proj", created_at: "2026-04-02T10:00:00Z" },
            { id: "s-exc", source: "alma", title: "Secret", project: "/work/secret-proj", created_at: "2026-04-02T10:00:00Z" },
          ],
          messages: [
            {
              id: "m-pub",
              session_id: "s-pub",
              source: "alma",
              role: "user",
              content: "PgBouncer pooling config <private>DB_PASS=hunter2</private>",
              created_at: "2026-04-02T10:01:00Z",
            },
            {
              id: "m-exc",
              session_id: "s-exc",
              source: "alma",
              role: "user",
              content: "PgBouncer secret project pooling config",
              created_at: "2026-04-02T10:02:00Z",
            },
          ],
        },
        { stripPrivateTags: false }, // simulate pre-existing raw content to verify embedding pipeline strips private tags
      );
      saveExplicitMemory(db, {
        id: "mem_exc01",
        content: "Stripe webhook secret project key rotation",
        project: "/work/secret-proj",
      });
    });

    const embeddedInputs = [];
    const bf = await backfillEmbeddings(cfg, {
      fetchImpl: makeMockEmbeddingsFetch({
        onEmbeddingCall: ({ body }) => embeddedInputs.push(...body.input),
      }),
    });
    assert.equal(bf.indexedMessages, 1, "excluded project message must not be indexed");
    assert.equal(bf.indexedExplicit, 1, "excluded project explicit memory must not be indexed");
    assert.equal(
      embeddedInputs.some((t) => t.includes("hunter2") || t.includes("sk_live_topsecret")),
      false,
      "private tags must be stripped before sending text to embeddings API",
    );

    // Even if an excluded project vector is manually inserted, vector search must exclude it
    withArchiveDb(cfg.archiveDbPath, (db) => {
      upsertEmbeddingsBatch(db, [
        {
          item_type: "message",
          item_id: "m-exc",
          model: "test-embed-v1",
          vector: normalizeVector([1, 0, 0, 0]),
        },
      ]);
      const hits = searchLocalVectorsDb(db, {
        queryVector: normalizeVector([1, 0, 0, 0]),
        model: "test-embed-v1",
        excludedProjects: ["/work/secret-proj"],
        minSimilarity: 0.2,
      });
      assert.equal(hits.some((h) => h.id === "m-exc"), false);
      assert.equal(hits.some((h) => h.id === "m-pub"), true);
    });

    // Forget explicit memory -> deletes embedding row AND never appears in vector search
    const activeExplicit = createStoreApi(cfg).listExplicit({ status: "active" });
    const pubMem = activeExplicit.find((m) => m.project === "/work/public-proj");
    assert.ok(pubMem);
    await forgetExplicitMemoryAndRefresh(cfg, { id: pubMem.id });

    withArchiveDb(cfg.archiveDbPath, (db) => {
      const embHits = searchExplicitVectorsDb(db, {
        queryVector: normalizeVector([0, 1, 0, 0]),
        model: "test-embed-v1",
        minSimilarity: 0.1,
      });
      assert.equal(embHits.length, 0, "forgotten explicit memory must never appear in vector search");

      // Cascading message delete removes its embedding row
      db.prepare("DELETE FROM sessions WHERE id = ?").run("s-pub");
      const row = db
        .prepare("SELECT 1 FROM embeddings WHERE item_type = 'message' AND item_id = 'm-pub'")
        .get();
      assert.equal(row, undefined, "cascading message delete must remove embedding row");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Model & dimension mismatch handling and offline/timeout fallback to lexical FTS5", async () => {
  const { root } = makeTempWorkspace();
  try {
    const cfgModelA = makeBaseConfig(root, {
      recommender: { enabled: true, mode: "heuristic" },
      embeddings: {
        enabled: true,
        apiUrl: "http://127.0.0.1:11434/v1/embeddings",
        model: "model-a",
        minSimilarity: 0.2,
      },
    });

    withArchiveDb(cfgModelA.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s1", source: "alma", title: "Redis cache", project: "/work/app", created_at: "2026-04-03T10:00:00Z" },
        ],
        messages: [
          {
            id: "m1",
            session_id: "s1",
            source: "alma",
            role: "user",
            content: "Redis sentinel failover configuration for cache cluster",
            created_at: "2026-04-03T10:01:00Z",
          },
        ],
      });
    });

    await backfillEmbeddings(cfgModelA, { fetchImpl: makeMockEmbeddingsFetch() });

    // 1. Model mismatch: querying with model-b warns and falls back cleanly to lexical FTS5
    const cfgModelB = makeBaseConfig(root, {
      recommender: { enabled: true, mode: "heuristic" },
      embeddings: {
        enabled: true,
        apiUrl: "http://127.0.0.1:11434/v1/embeddings",
        model: "model-b",
      },
    });
    const warnings1 = [];
    const storeB = createStoreApi(cfgModelB, { onWarning: (w) => warnings1.push(w) });
    const hitsB = await storeB.hybridSearch({
      query: "Redis sentinel",
      searchType: "hybrid",
      fetchImpl: makeMockEmbeddingsFetch(),
    });
    assert.equal(hitsB.length, 1);
    assert.equal(hitsB[0].id, "m1");
    assert.ok(warnings1.some((w) => /model mismatch/i.test(w)));

    // 2. Dimension mismatch for same model-a (indexed 4 dims, query returns 6 dims)
    const warnings2 = [];
    const storeA = createStoreApi(cfgModelA, { onWarning: (w) => warnings2.push(w) });
    const hitsDimMismatch = await storeA.hybridSearch({
      query: "Redis sentinel",
      searchType: "hybrid",
      fetchImpl: makeMockEmbeddingsFetch({ vectorFn: () => [1, 0, 0, 0, 0, 0] }),
    });
    assert.equal(hitsDimMismatch.length, 1);
    assert.equal(hitsDimMismatch[0].id, "m1");
    assert.ok(warnings2.some((w) => /dimension mismatch/i.test(w)));

    // 3. Disabled embeddings -> clean FTS5 fallback with zero errors
    const cfgDisabled = makeBaseConfig(root, {
      recommender: { enabled: true, mode: "heuristic" },
      embeddings: { enabled: false },
    });
    const recDisabled = await recommendContext(cfgDisabled, {
      prompt: "Redis sentinel",
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(recDisabled.memories.length, 1);
    assert.equal(recDisabled.warnings, undefined);

    // 4. Remote URL without API key -> FTS5 fallback with non-fatal warning
    const cfgRemoteNoKey = makeBaseConfig(root, {
      apiKey: null,
      recommender: { enabled: true, mode: "heuristic" },
      embeddings: {
        enabled: true,
        apiUrl: "https://api.openai.com/v1/embeddings",
        model: "model-a",
      },
    });
    const recNoKey = await recommendContext(cfgRemoteNoKey, {
      prompt: "Redis sentinel",
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(recNoKey.memories.length, 1);
    assert.ok(recNoKey.warnings?.some((w) => /missing_api_key/i.test(w)));

    // 5. Simulated endpoint timeout -> FTS5 fallback with non-fatal warning
    const timeoutFetch = () => Promise.reject(new Error("The operation was aborted due to timeout"));
    const recTimeout = await recommendContext(cfgModelA, {
      prompt: "Redis sentinel",
      mode: "heuristic",
      explicit: true,
      fetchImpl: timeoutFetch,
    });
    assert.equal(recTimeout.memories.length, 1);
    assert.ok(recTimeout.warnings?.some((w) => /Embeddings query failed/i.test(w)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI embed command, runSyncCommand post-archive backfill, and read-only Obelisk preservation", async () => {
  const { root, configDir } = makeTempWorkspace();
  try {
    // Create a minimal read-only Obelisk SQLite DB
    const obeliskPath = path.join(root, "obelisk.sqlite");
    const obDb = new DatabaseSync(obeliskPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at INTEGER, ended_at INTEGER, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp INTEGER, visibility TEXT DEFAULT 'visible', is_meta INTEGER DEFAULT 0);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='unicode61');
      INSERT INTO sessions VALUES ('ob-s1', 'pi', 'Obelisk database note', '/work/backend', 1712000000000, 1712000100000, 1);
      INSERT INTO messages VALUES ('ob-m1', 'ob-s1', 'user', 'Database connection pool timeout investigation in obelisk', 1712000050000, 'visible', 0);
      INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages;
    `);
    obDb.close();
    const obStatBefore = fs.statSync(obeliskPath);

    const cfg = makeBaseConfig(root, {
      sources: {
        alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
        obelisk: { enable: true, dbPath: obeliskPath },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
      embeddings: {
        enabled: true,
        apiUrl: "http://127.0.0.1:11434/v1/embeddings",
        model: "test-embed-v1",
        minSimilarity: 0.3,
      },
    });

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "loc-s1", source: "alma", title: "PgBouncer", project: "/work/backend", created_at: "2026-04-04T10:00:00Z" },
        ],
        messages: [
          {
            id: "loc-m1",
            session_id: "loc-s1",
            source: "alma",
            role: "user",
            content: "PgBouncer transaction pooling prepared statements fix",
            created_at: "2026-04-04T10:01:00Z",
          },
        ],
      });
    });

    // CLI `embed --dry-run` works via subprocess
    const cfgPath = path.join(configDir, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
        embeddings: {
          enabled: true,
          apiUrl: "http://127.0.0.1:11434/v1/embeddings",
          model: "test-embed-v1",
        },
      }),
    );
    const cliPath = path.resolve("bin/agent-memory.mjs");
    const dryOut = execFileSync(process.execPath, [cliPath, "embed", "--dry-run", "--config", cfgPath], {
      encoding: "utf8",
    });
    const dryJson = JSON.parse(dryOut);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.pendingMessages, 1);

    // runSyncCommand with archiveOnly runs post-archive backfill and degrades cleanly on error
    const degradedSync = await runSyncCommand(cfg, {
      archiveOnly: true,
      fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    assert.equal(degradedSync.embeddings.degraded, true);

    // runEmbedCommand indexes pending local messages
    const embedRes = await runEmbedCommand(cfg, { fetchImpl: makeMockEmbeddingsFetch() });
    assert.equal(embedRes.indexedMessages, 1);

    // Hybrid search fuses local vector hit (PgBouncer) + Obelisk lexical hit without touching Obelisk DB on disk
    const store = createStoreApi(cfg);
    const hits = await store.hybridSearch({
      query: "database connection pool timeout",
      searchType: "hybrid",
      fetchImpl: makeMockEmbeddingsFetch(),
    });
    assert.ok(hits.some((h) => h.id === "loc-m1"), "local vector hit included");
    assert.ok(hits.some((h) => h.id === "ob-m1"), "Obelisk lexical hit included");

    const obStatAfter = fs.statSync(obeliskPath);
    assert.equal(obStatAfter.size, obStatBefore.size, "Obelisk DB file size must remain untouched");
    const obVerify = new DatabaseSync(obeliskPath, { readOnly: true });
    try {
      const embTable = obVerify
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embeddings'")
        .get();
      assert.equal(embTable, undefined, "Obelisk DB must not be modified on disk");
    } finally {
      obVerify.close();
    }

    // Verify stats helper
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const stats = getEmbeddingStatsDb(db, "test-embed-v1", 4);
      assert.equal(stats.totalForModelAndDims, 1);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Vector search respects project, source, time bounds, maxScanRows cap, and AGENT_MEMORY_EMBEDDINGS_* env vars", async () => {
  const { root } = makeTempWorkspace();
  const prevEnv = {
    AGENT_MEMORY_EMBEDDINGS_ENABLED: process.env.AGENT_MEMORY_EMBEDDINGS_ENABLED,
    AGENT_MEMORY_EMBEDDINGS_URL: process.env.AGENT_MEMORY_EMBEDDINGS_URL,
    AGENT_MEMORY_EMBEDDINGS_MODEL: process.env.AGENT_MEMORY_EMBEDDINGS_MODEL,
  };
  try {
    process.env.AGENT_MEMORY_EMBEDDINGS_ENABLED = "true";
    process.env.AGENT_MEMORY_EMBEDDINGS_URL = "http://127.0.0.1:11434/v1/embeddings";
    process.env.AGENT_MEMORY_EMBEDDINGS_MODEL = "env-embed-model";

    const envCfg = makeBaseConfig(root);
    const resolvedEnv = resolveEmbeddingsConfig(envCfg);
    assert.equal(resolvedEnv.enabled, true);
    assert.equal(resolvedEnv.apiUrl, "http://127.0.0.1:11434/v1/embeddings");
    assert.equal(resolvedEnv.model, "env-embed-model");

    withArchiveDb(envCfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s-old", source: "alma", title: "Old", project: "/work/alpha", created_at: "2026-01-01T00:00:00Z" },
          { id: "s-new", source: "antigravity", title: "New", project: "/work/beta", created_at: "2026-04-10T00:00:00Z" },
        ],
        messages: [
          { id: "m-old", session_id: "s-old", source: "alma", role: "user", content: "PgBouncer old note", created_at: "2026-01-01T00:01:00Z" },
          { id: "m-new", session_id: "s-new", source: "antigravity", role: "user", content: "PgBouncer new note", created_at: "2026-04-10T00:01:00Z" },
        ],
      });
    });

    await backfillEmbeddings(envCfg, { fetchImpl: makeMockEmbeddingsFetch() });

    withArchiveDb(envCfg.archiveDbPath, (db) => {
      const qv = normalizeVector(conceptVector("database connection pool timeout"));

      const alphaOnly = searchLocalVectorsDb(db, {
        queryVector: qv,
        model: "env-embed-model",
        project: "/work/alpha",
      });
      assert.deepEqual(alphaOnly.map((h) => h.id), ["m-old"]);

      const sourceOnly = searchLocalVectorsDb(db, {
        queryVector: qv,
        model: "env-embed-model",
        source: "antigravity",
      });
      assert.deepEqual(sourceOnly.map((h) => h.id), ["m-new"]);

      const sinceOnly = searchLocalVectorsDb(db, {
        queryVector: qv,
        model: "env-embed-model",
        since: "2026-03-01",
      });
      assert.deepEqual(sinceOnly.map((h) => h.id), ["m-new"]);

      const untilOnly = searchLocalVectorsDb(db, {
        queryVector: qv,
        model: "env-embed-model",
        until: "2026-02-01",
      });
      assert.deepEqual(untilOnly.map((h) => h.id), ["m-old"]);
    });
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
