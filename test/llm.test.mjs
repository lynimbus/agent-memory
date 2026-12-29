import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { collectAll } from "../src/collectors.mjs";
import { runDreaming } from "../src/dreaming.mjs";
import {
  callOpenAiJsonChat,
  classifyLlmError,
  computeRetryDelayMs,
  parseRetryAfterMs,
} from "../src/llm.mjs";
import { recommendContext } from "../src/recommender.mjs";
import { makeFixture } from "./helpers.mjs";

function okJsonResponse(obj) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () =>
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(obj) } }],
      }),
  };
}

test("classifyLlmError separates retryable transient failures from non-retryable client/auth/parse errors", () => {
  for (const status of [429, 500, 502, 503, 504]) {
    assert.equal(classifyLlmError({ status }).retryable, true, `HTTP ${status} should be retryable`);
  }
  for (const status of [400, 401, 403, 404]) {
    assert.equal(classifyLlmError({ status }).retryable, false, `HTTP ${status} should not be retryable`);
  }
  assert.equal(classifyLlmError({ isParseError: true }).retryable, false);

  const timeoutErr = new Error("The operation was aborted due to timeout");
  timeoutErr.name = "TimeoutError";
  assert.equal(classifyLlmError({ error: timeoutErr }).retryable, true);

  const netErr = new TypeError("fetch failed");
  assert.equal(classifyLlmError({ error: netErr }).retryable, true);

  const resetErr = new Error("socket hang up");
  resetErr.code = "ECONNRESET";
  assert.equal(classifyLlmError({ error: resetErr }).retryable, true);

  const markedNonRetryable = new Error("parse failure");
  markedNonRetryable.retryable = false;
  assert.equal(classifyLlmError({ error: markedNonRetryable }).retryable, false);
});

test("parseRetryAfterMs handles numeric seconds, HTTP-date, Headers/plain objects, and caps at maxRetryAfterMs", () => {
  const now = Date.parse("2026-12-29T12:00:00.000Z");

  assert.equal(parseRetryAfterMs("5", now, 60_000), 5000);
  assert.equal(parseRetryAfterMs("1.5", now, 60_000), 1500);
  assert.equal(parseRetryAfterMs("120", now, 60_000), 60_000);
  assert.equal(parseRetryAfterMs(new Headers({ "Retry-After": "12" }), now, 60_000), 12_000);
  assert.equal(parseRetryAfterMs({ "Retry-After": "300" }, now, 60_000), 60_000);

  // HTTP-date 25 seconds in the future
  const futureDate = new Date(now + 25_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, now, 60_000), 25_000);

  // HTTP-date 5 minutes in the future is capped at 60s
  const farFutureDate = new Date(now + 300_000).toUTCString();
  assert.equal(parseRetryAfterMs(farFutureDate, now, 60_000), 60_000);

  // HTTP-date in the past clamps to 0
  const pastDate = new Date(now - 10_000).toUTCString();
  assert.equal(parseRetryAfterMs(pastDate, now, 60_000), 0);

  assert.equal(parseRetryAfterMs("not-a-date", now, 60_000), null);
  assert.equal(parseRetryAfterMs(null, now, 60_000), null);
});

test("callOpenAiJsonChat retries HTTP 429, 502, 503, and network errors with bounded backoff and honors Retry-After up to cap", async () => {
  // 1. Retries 429 (with Retry-After), 502, and 503 before succeeding
  const sleeps = [];
  let calls = 0;
  const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
  const result = await callOpenAiJsonChat({
    apiUrl: "https://api.openai.com/v1/chat/completions",
    apiKey: "sk-test-retry-123",
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hi" }],
    maxRetries: 3,
    baseDelayMs: 1000,
    maxRetryAfterMs: 60_000,
    nowImpl: () => nowMs,
    randomImpl: () => 1,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ "Retry-After": "180" }), // should cap at 60_000
          text: async () => "rate limited",
        };
      }
      if (calls === 2) {
        return {
          ok: false,
          status: 502,
          headers: new Headers(),
          text: async () => "bad gateway",
        };
      }
      if (calls === 3) {
        return {
          ok: false,
          status: 503,
          headers: new Headers({ "Retry-After": new Date(nowMs + 7000).toUTCString() }),
          text: async () => "service unavailable",
        };
      }
      return okJsonResponse({ ok: true, recovered: true });
    },
  });

  assert.deepEqual(result, { ok: true, recovered: true });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [60_000, 2000, 7000]);

  // 2. Retries transient network errors with jittered exponential backoff
  const netSleeps = [];
  let netCalls = 0;
  const netResult = await callOpenAiJsonChat({
    apiUrl: "https://api.openai.com/v1/chat/completions",
    apiKey: "sk-test-net-123",
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hi" }],
    maxRetries: 2,
    baseDelayMs: 500,
    maxRetryAfterMs: 60_000,
    randomImpl: () => 0.5, // equal jitter multiplier = 0.75
    sleepImpl: async (ms) => {
      netSleeps.push(ms);
    },
    fetchImpl: async () => {
      netCalls += 1;
      if (netCalls <= 2) {
        const err = new TypeError("fetch failed");
        err.cause = Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
        throw err;
      }
      return okJsonResponse({ ok: true });
    },
  });

  assert.deepEqual(netResult, { ok: true });
  assert.equal(netCalls, 3);
  assert.deepEqual(netSleeps, [
    computeRetryDelayMs(0, { baseDelayMs: 500, maxRetryAfterMs: 60_000, randomImpl: () => 0.5 }),
    computeRetryDelayMs(1, { baseDelayMs: 500, maxRetryAfterMs: 60_000, randomImpl: () => 0.5 }),
  ]);
});

test("callOpenAiJsonChat fails immediately on HTTP 401, 403, 404, non-response_format 400, and invalid JSON", async () => {
  for (const status of [401, 403, 404]) {
    let calls = 0;
    const sleeps = [];
    await assert.rejects(
      () =>
        callOpenAiJsonChat({
          apiUrl: "https://api.openai.com/v1/chat/completions",
          apiKey: "sk-secret-do-not-retry",
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hi" }],
          maxRetries: 3,
          baseDelayMs: 100,
          sleepImpl: async (ms) => sleeps.push(ms),
          fetchImpl: async () => {
            calls += 1;
            return { ok: false, status, text: async () => `error ${status}` };
          },
        }),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(calls, 1, `HTTP ${status} must not be retried`);
    assert.deepEqual(sleeps, []);
  }

  // Invalid JSON response is not retried
  let parseCalls = 0;
  const parseSleeps = [];
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "https://api.openai.com/v1/chat/completions",
        apiKey: "sk-secret-parse",
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
        maxRetries: 3,
        baseDelayMs: 100,
        sleepImpl: async (ms) => parseSleeps.push(ms),
        fetchImpl: async () => {
          parseCalls += 1;
          return { ok: true, status: 200, text: async () => "<html>not json</html>" };
        },
      }),
    /invalid JSON response/,
  );
  assert.equal(parseCalls, 1);
  assert.deepEqual(parseSleeps, []);
});

test("callOpenAiJsonChat preserves HTTP 400 response_format downgrade and enforces attempt limit and overall deadline", async () => {
  // 1. HTTP 400 response_format downgrade followed by transient 503 keeps response_format stripped on retry
  const bodies = [];
  const sleeps = [];
  let step = 0;
  const downgradedRes = await callOpenAiJsonChat({
    apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
    model: "llama3.2",
    messages: [{ role: "user", content: "hi" }],
    maxRetries: 2,
    baseDelayMs: 50,
    randomImpl: () => 1,
    sleepImpl: async (ms) => sleeps.push(ms),
    fetchImpl: async (_url, opts) => {
      bodies.push(JSON.parse(opts.body));
      step += 1;
      if (step === 1) {
        return { ok: false, status: 400, text: async () => "unsupported parameter: response_format" };
      }
      if (step === 2) {
        return { ok: false, status: 503, text: async () => "temporary overload" };
      }
      return okJsonResponse({ downgraded: true });
    },
  });

  assert.deepEqual(downgradedRes, { downgraded: true });
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0].response_format, { type: "json_object" });
  assert.equal("response_format" in bodies[1], false);
  assert.equal("response_format" in bodies[2], false);
  assert.deepEqual(sleeps, [50]);

  // 2. Never exceeds configured maxRetries attempt limit
  let limitCalls = 0;
  const limitSleeps = [];
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
        model: "llama3.2",
        messages: [{ role: "user", content: "hi" }],
        maxRetries: 2,
        baseDelayMs: 100,
        randomImpl: () => 1,
        sleepImpl: async (ms) => limitSleeps.push(ms),
        fetchImpl: async () => {
          limitCalls += 1;
          return { ok: false, status: 503, text: async () => "still down" };
        },
      }),
    /HTTP 503: still down/,
  );
  assert.equal(limitCalls, 3); // 1 initial + 2 retries
  assert.deepEqual(limitSleeps, [100, 200]);

  // 3. Never exceeds overall totalTimeoutMs deadline
  let fakeNow = 10_000;
  let deadlineCalls = 0;
  const deadlineSleeps = [];
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
        model: "llama3.2",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 4500,
        totalTimeoutMs: 1500,
        maxRetries: 3,
        baseDelayMs: 1000,
        randomImpl: () => 1,
        nowImpl: () => fakeNow,
        sleepImpl: async (ms) => {
          deadlineSleeps.push(ms);
          fakeNow += ms;
        },
        fetchImpl: async () => {
          deadlineCalls += 1;
          fakeNow += 400; // simulated request latency
          return { ok: false, status: 429, text: async () => "rate limited" };
        },
      }),
    /HTTP 429: rate limited/,
  );
  // Attempt 1 takes 400ms (1100ms left) -> sleeps 1000ms (100ms left) -> Attempt 2 takes 400ms (past deadline) -> stops immediately
  assert.equal(deadlineCalls, 2);
  assert.deepEqual(deadlineSleeps, [1000]);

  // 4. requiresApiKey: false allows keyless requests even on non-loopback endpoints (e.g. LAN Ollama)
  const keylessRes = await callOpenAiJsonChat({
    apiUrl: "http://192.168.1.50:11434/v1/chat/completions",
    apiKey: null,
    requiresApiKey: false,
    model: "llama3.2",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async (_url, opts) => {
      assert.equal("Authorization" in opts.headers, false);
      return okJsonResponse({ localLan: true });
    },
  });
  assert.deepEqual(keylessRes, { localLan: true });
});

test("runDreaming recovers from transient 429/503 while recommendContext falls back without retry sleeps", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    // 1. Dreaming retries transient 429 and 503 and commits cleanly
    let dreamCalls = 0;
    const dreamCfg = {
      ...cfg,
      apiKey: "sk-dream-retry-key",
      dreaming: {
        ...cfg.dreaming,
        retry: { maxRetries: 3, baseDelayMs: 5, maxRetryAfterMs: 50 },
      },
    };
    const dreamRes = await runDreaming(dreamCfg, {
      fetchImpl: async () => {
        dreamCalls += 1;
        if (dreamCalls === 1) {
          return { ok: false, status: 429, headers: new Headers({ "Retry-After": "0" }), text: async () => "limit" };
        }
        if (dreamCalls === 2) {
          return { ok: false, status: 503, text: async () => "upstream busy" };
        }
        return okJsonResponse({
          memory_md: "## User Profile\n- Recovered after transient outage",
          index_md: "- [2026-12-29 | alma | alma:t1] NixOS memory debugging",
          summary: "recovered dream",
        });
      },
    });
    assert.equal(dreamRes.skipped, false);
    assert.equal(dreamCalls, 3);
    assert.match(fs.readFileSync(cfg.memoryMdPath, "utf8"), /Recovered after transient outage/);

    // 2. Recommender defaults to maxRetries: 0 and falls back immediately to heuristic in auto mode
    let recCalls = 0;
    const recCfg = {
      ...cfg,
      apiKey: "sk-rec-key",
      recommender: { ...cfg.recommender, l1FallbackThreshold: 0 },
    };
    assert.equal(recCfg.recommender.retry.maxRetries, 0);
    const recStart = Date.now();
    const recRes = await recommendContext(recCfg, {
      prompt: "上次 valgrind 复现 sing-box 内存泄漏的命令是什么",
      mode: "auto",
      fetchImpl: async () => {
        recCalls += 1;
        return { ok: false, status: 429, headers: new Headers({ "Retry-After": "30" }), text: async () => "rate limited" };
      },
    });
    const recElapsedMs = Date.now() - recStart;
    assert.equal(recCalls, 1, "recommender auto mode must not retry on 429 by default");
    assert.ok(recElapsedMs < 2000, `recommender must not sleep on Retry-After: 30 (elapsed ${recElapsedMs}ms)`);
    assert.equal(recRes.mode, "heuristic");
    assert.equal(recRes.fallback, true);
    assert.ok(recRes.memories.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
