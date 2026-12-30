import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test, { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { collectAll } from "../src/collectors.mjs";
import { loadConfig } from "../src/config.mjs";
import { renderExplicitMemoriesMarkdown } from "../src/explicit.mjs";
import { callOpenAiJsonChat, stripJsonCodeFence } from "../src/llm.mjs";
import { handleMcpMessage } from "../src/mcp.mjs";
import * as messageClean from "../src/message-clean.mjs";
import { buildRecentConversations } from "../src/recent.mjs";
import * as recommenderMod from "../src/recommender.mjs";
import {
  callChatScore,
  callDecisionEndpoint,
  detectDecisionProtocol,
  parseDecisionResponse,
  scoreCandidates,
} from "../src/decision-model.mjs";
import { recommendContext, parseIndexEntries, scoreHeuristic } from "../src/recommender.mjs";
import {
  createStoreApi,
  ingestBatch,
  withArchiveDb,
  withReadonlyDb,
} from "../src/store.mjs";
import { shutdownReadWorker } from "../src/store/read-worker.mjs";
import { searchObeliskWithDb } from "../src/store/obelisk.mjs";
import { buildSessionIdFilterSql, saveExplicitMemory, searchLocalDb } from "../src/store/sqlite.mjs";
import { derivePiExtensionTimeoutMs, installTargetIntegrations } from "../src/targets.mjs";
import * as textSearch from "../src/text-search.mjs";
import * as utils from "../src/utils.mjs";
import {
  MARKER_BEGIN,
  MARKER_END,
  atomicWriteText,
  canonicalSessionKey,
  makeTempDir,
  redactSecret,
  stripMemoryMarkers,
  stripPrivateTags,
  stripSystemWrappers,
  upsertMarkerBlock,
  withLock,
} from "../src/utils.mjs";
import { createObeliskDb, createObeliskFixtureDb, makeFixture } from "./helpers.mjs";

test("stripJsonCodeFence strips optional json and bare markdown code fences", () => {
  assert.equal(stripJsonCodeFence('  {"ok": true}  '), '{"ok": true}');
  assert.equal(stripJsonCodeFence("```json\n{\"a\": 1}\n```"), '{"a": 1}');
  assert.equal(stripJsonCodeFence("```\n{\"b\": 2}\n```"), '{"b": 2}');
});

test("callOpenAiJsonChat handles fenced JSON, HTTP 400 response_format fallback retry, non-response_format 400, and json()-only mocks", async () => {
  // 1. Fenced JSON + headers + optional parameters
  const seenRequests = [];
  const parsed = await callOpenAiJsonChat({
    apiUrl: "http://127.0.0.1:9999/v1/chat/completions",
    apiKey: "secret-key",
    model: "test-model",
    temperature: 0,
    maxTokens: 600,
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: "```json\n{\"selected\": [{\"idx\": 0}]}\n```" } }],
          }),
      };
    },
  });
  assert.deepEqual(parsed, { selected: [{ idx: 0 }] });
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].init.headers.Authorization, "Bearer secret-key");
  assert.equal(seenRequests[0].body.temperature, 0);
  assert.equal(seenRequests[0].body.max_tokens, 600);
  assert.deepEqual(seenRequests[0].body.response_format, { type: "json_object" });

  // 2. HTTP 400 mentioning response_format retries once without response_format
  const retryBodies = [];
  let attempt = 0;
  const retried = await callOpenAiJsonChat({
    apiUrl: "http://127.0.0.1:9999/v1/chat/completions",
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    errorPrefix: "Recommender",
    fetchImpl: async (_url, init) => {
      attempt += 1;
      retryBodies.push(JSON.parse(init.body));
      if (attempt === 1) {
        return {
          ok: false,
          status: 400,
          text: async () => '{"error":"response_format is not supported by this model"}',
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
      };
    },
  });
  assert.deepEqual(retried, { ok: true });
  assert.equal(retryBodies.length, 2);
  assert.ok("response_format" in retryBodies[0]);
  assert.equal("response_format" in retryBodies[1], false);

  // 3. HTTP 400 NOT mentioning response_format throws immediately without retry
  let nonRfAttempts = 0;
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:9999/v1/chat/completions",
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        errorPrefix: "Dreaming API",
        fetchImpl: async () => {
          nonRfAttempts += 1;
          return {
            ok: false,
            status: 400,
            text: async () => "invalid model parameter",
          };
        },
      }),
    /Dreaming API HTTP 400: invalid model parameter/,
  );
  assert.equal(nonRfAttempts, 1);

  // 4. Compatible with mock fetchImpl implementing only json() (without text())
  const jsonOnly = await callOpenAiJsonChat({
    apiUrl: "http://127.0.0.1:9999/v1/chat/completions",
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{"fromJsonOnly": true}' } }] }),
    }),
  });
  assert.deepEqual(jsonOnly, { fromJsonOnly: true });
});

test("src/utils.mjs preserves full compatibility re-exports for message-clean and text-search", () => {
  const expectedExports = [
    "MARKER_BEGIN",
    "MARKER_END",
    "safeChmodSync",
    "atomicWriteText",
    "withLock",
    "sanitizeSingleLine",
    "truncateText",
    "toIsoAndMs",
    "parseTimeBoundMs",
    "canonicalSessionKey",
    "isSyntheticUserMessage",
    "isNoiseSession",
    "stripMemoryMarkers",
    "stripSystemWrappers",
    "segmentForFts",
    "isLowInformationQuery",
    "extractQueryTerms",
    "buildSafeFtsQuery",
    "upsertMarkerBlock",
    "extractFocusedSnippet",
    "makeTempDir",
  ];
  for (const name of expectedExports) {
    assert.ok(name in utils, `src/utils.mjs should export ${name}`);
  }

  // Verify re-exported symbols reference the exact functions from split modules
  assert.equal(utils.canonicalSessionKey, messageClean.canonicalSessionKey);
  assert.equal(utils.isSyntheticUserMessage, messageClean.isSyntheticUserMessage);
  assert.equal(utils.isNoiseSession, messageClean.isNoiseSession);
  assert.equal(utils.sanitizeSingleLine, messageClean.sanitizeSingleLine);
  assert.equal(utils.stripMemoryMarkers, messageClean.stripMemoryMarkers);
  assert.equal(utils.stripSystemWrappers, messageClean.stripSystemWrappers);

  assert.equal(utils.segmentForFts, textSearch.segmentForFts);
  assert.equal(utils.isLowInformationQuery, textSearch.isLowInformationQuery);
  assert.equal(utils.extractQueryTerms, textSearch.extractQueryTerms);
  assert.equal(utils.buildSafeFtsQuery, textSearch.buildSafeFtsQuery);
  assert.equal(utils.extractFocusedSnippet, textSearch.extractFocusedSnippet);

  // Verify sanitizeSingleLine semantics across nullish, non-string, multiline, and Unicode whitespace inputs
  assert.equal(messageClean.sanitizeSingleLine(null), "");
  assert.equal(messageClean.sanitizeSingleLine(undefined), "");
  assert.equal(messageClean.sanitizeSingleLine(0), "0");
  assert.equal(messageClean.sanitizeSingleLine(false), "false");
  assert.equal(messageClean.sanitizeSingleLine(42), "42");
  assert.equal(messageClean.sanitizeSingleLine("  line1\r\n\t line2 \n  line3  "), "line1 line2 line3");
  assert.equal(messageClean.sanitizeSingleLine("\u00A0alpha\u3000\u2003beta\u2028gamma\u00A0"), "alpha beta gamma");
});

test("recommender no longer re-exports canonicalSessionKey and STOPWORDS has no duplicates", () => {
  assert.equal("canonicalSessionKey" in recommenderMod, false);

  const textSearchSrc = fs.readFileSync(path.resolve("src/text-search.mjs"), "utf8");
  const match = /const STOPWORDS = new Set\(\[([\s\S]*?)\]\);/.exec(textSearchSrc);
  assert.ok(match, "STOPWORDS set should exist in src/text-search.mjs");
  const words = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.equal(words.length, new Set(words).size, "STOPWORDS should not contain duplicate entries");
});

test("callOpenAiJsonChat enforces non-loopback API keys, allows keyless loopback calls, and wraps HTTP/JSON errors", async () => {
  // 1. Rejects missing apiKey on non-loopback endpoint without calling fetchImpl
  let remoteFetchCalls = 0;
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "https://api.openai.com/v1/chat/completions",
        apiKey: null,
        model: "gpt-4o-mini",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => {
          remoteFetchCalls += 1;
          throw new Error("should not be called");
        },
      }),
    /Dreaming API requires an API key.*AGENT_MEMORY_API_KEY/,
  );
  assert.equal(remoteFetchCalls, 0);

  // 2. Allows keyless calls to loopback hosts (127.0.0.1, localhost, [::1])
  for (const loopbackUrl of [
    "http://127.0.0.1:3425/v1/chat/completions",
    "http://localhost:11434/v1/chat/completions",
    "http://[::1]:8080/v1/chat/completions",
  ]) {
    let seenAuth;
    const res = await callOpenAiJsonChat({
      apiUrl: loopbackUrl,
      apiKey: null,
      model: "local-model",
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: async (_url, init) => {
        seenAuth = init.headers.Authorization;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '{"ok": true}' } }] }),
        };
      },
    });
    assert.deepEqual(res, { ok: true });
    assert.equal(seenAuth, undefined);
  }

  // 3. Wraps HTTP 401 and invalid JSON parse errors with actionable guidance
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          text: async () => "invalid_api_key",
        }),
      }),
    /Dreaming API HTTP 401: invalid_api_key\. Check your API key/,
  );

  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => "<html>Bad Gateway</html>",
        }),
      }),
    /Dreaming API returned invalid JSON response.*apiUrl/,
  );

  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: "Sorry, I cannot comply." } }] }),
        }),
      }),
    /Dreaming API returned non-JSON message\.content.*JSON-capable model/,
  );
});

test("stripJsonCodeFence and callOpenAiJsonChat extract JSON from prose preamble, postamble, and embedded fences", async () => {
  // 1. Embedded markdown code fence with prose preamble and postamble
  const embeddedFence = [
    "Sure! Here is the consolidated memory JSON:",
    "",
    "```json",
    '{"memory_md": "## Profile\\n- NixOS", "index_md": "- item", "summary": "updated"}',
    "```",
    "",
    "Let me know if you want any adjustments.",
  ].join("\n");
  assert.deepEqual(JSON.parse(stripJsonCodeFence(embeddedFence)), {
    memory_md: "## Profile\n- NixOS",
    index_md: "- item",
    summary: "updated",
  });

  // 2. Raw JSON wrapped in prose preamble/postamble (including stray braces and braces inside strings)
  const proseWrapped =
    'Note {draft}: below is the payload:\n{"memory_md": "Handles } braces and \\"quotes\\"", "index_md": "- [2026-12-23] ok", "summary": "ok"}\nHope this helps!';
  assert.deepEqual(JSON.parse(stripJsonCodeFence(proseWrapped)), {
    memory_md: 'Handles } braces and "quotes"',
    index_md: "- [2026-12-23] ok",
    summary: "ok",
  });

  // 3. End-to-end through callOpenAiJsonChat
  const parsed = await callOpenAiJsonChat({
    apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: embeddedFence } }] }),
    }),
  });
  assert.equal(parsed.summary, "updated");
});

test("recommendContext skips excluded cwd without searching or calling LLM, and strips <private> blocks from prompt", async () => {
  const { root, cfg: baseCfg } = makeFixture();
  try {
    const secretDir = path.join(root, "confidential-repo");
    const cfg = {
      ...baseCfg,
      apiUrl: "http://127.0.0.1:18080/v1/chat/completions",
      apiKey: "test-key",
      privacy: {
        stripPrivateTags: true,
        excludedProjects: [secretDir],
      },
    };
    collectAll(cfg);

    // 1. Excluded cwd skips search and external LLM completely
    let llmCalls = 0;
    const skippedRes = await recommendContext(cfg, {
      prompt: "如何用 valgrind 复现 sing-box 内存泄漏？",
      cwd: path.join(secretDir, "subdir"),
      mode: "llm",
      fetchImpl: async () => {
        llmCalls += 1;
        throw new Error("LLM should not be called for excluded cwd");
      },
    });
    assert.equal(skippedRes.mode, "skipped");
    assert.equal(skippedRes.memories.length, 0);
    assert.equal(skippedRes.candidateCount, 0);
    assert.equal(llmCalls, 0);

    // 2. Prompt containing <private> block strips secret before search and LLM call
    let capturedBody = "";
    const redactedRes = await recommendContext(cfg, {
      prompt: "如何用 valgrind 复现 <private>SUPER_SECRET_KEY=sk-live-999</private> sing-box 内存泄漏？",
      cwd: path.join(root, "public-repo"),
      mode: "llm",
      fetchImpl: async (_url, opts) => {
        llmCalls += 1;
        capturedBody = String(opts?.body || "");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ selected: [{ idx: 0, reason: "match", summary: "valgrind tip" }] }) } }],
            }),
        };
      },
    });
    assert.equal(llmCalls, 1);
    assert.equal(redactedRes.mode, "llm");
    assert.ok(redactedRes.memories.length >= 1);
    assert.ok(!capturedBody.includes("SUPER_SECRET_KEY"));
    assert.ok(!capturedBody.includes("sk-live-999"));
    assert.ok(capturedBody.includes("valgrind"));

    // 3. Prompt containing ONLY <private> block skips search and LLM completely
    const privateOnlyRes = await recommendContext(cfg, {
      prompt: "<private>only secret prompt about valgrind sing-box</private>",
      cwd: path.join(root, "public-repo"),
      mode: "llm",
      fetchImpl: async () => {
        llmCalls += 1;
        throw new Error("LLM should not be called for private-only prompt");
      },
    });
    assert.equal(privateOnlyRes.mode, "skipped");
    assert.equal(privateOnlyRes.memories.length, 0);
    assert.equal(llmCalls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension retains recommender fallback metadata and stays compatible with minimal pi.on-only hosts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-fallback-"));
  const pidsFile = path.join(root, "fb-pids.log");
  const readPids = () =>
    fs.existsSync(pidsFile)
      ? fs
          .readFileSync(pidsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number)
      : [];

  try {
    const mockWorker = path.join(root, "fb-worker.mjs");
    fs.writeFileSync(
      mockWorker,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `fs.appendFileSync(${JSON.stringify(pidsFile)}, \`\${process.pid}\\n\`);`,
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        "  process.stdout.write(JSON.stringify({",
        '    jsonrpc: "2.0",',
        "    id: msg.id,",
        "    result: {",
        "      structuredContent: {",
        '        rendered: "- [alma | 2026-12-20 | fallback] heuristic match",',
        '        memories: [{ id: "h1", content: "heuristic match" }, { id: "h2", content: "second match" }],',
        '        mode: "heuristic",',
        "        fallback: true,",
        '        fallbackReason: "Recommender HTTP 503",',
        "        candidateCount: 9,",
        "      },",
        "    },",
        '  }) + "\\n");',
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?fb=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    // 1. Full Pi host with UI hooks and slash command
    const handlers = new Map();
    const commands = new Map();
    const statuses = [];
    const ui = {
      setStatus(_key, text) {
        statuses.push(text);
      },
      notify() {},
    };
    agentMemoryExtension(
      {
        ui,
        on(eventName, handler) {
          handlers.set(eventName, handler);
        },
        registerCommand(name, def) {
          commands.set(name, def);
        },
      },
      { mcpBin: mockWorker, timeoutMs: 2000 },
    );

    const sections = {};
    await handlers.get("before_agent_start")(
      { messageType: "user", prompt: "show fallback recall metadata", systemPromptOptions: { sections } },
      { cwd: root, ui },
    );
    assert.equal(sections.recalled_memory, "- [alma | 2026-12-20 | fallback] heuristic match");
    assert.equal(statuses.at(-1), "memory: fallback (2)");

    const report = commands.get("memory-recall").handler("status", { ui });
    assert.match(report, /Memory recall status: degraded/);
    assert.match(report, /Last recall: 2 memories recalled \(heuristic fallback, 9 candidates checked\)/);
    assert.match(report, /Fallback reason: Recommender HTTP 503/);
    assert.match(report, /Recalled memories:/);
    assert.match(report, /- heuristic match/);
    assert.match(report, /- second match/);
    assert.match(report, /\/memory-recall last/);
    assert.doesNotMatch(report, /Circuit breaker|trips=|MCP worker|mode=heuristic/i);

    const lastOut = commands.get("memory-recall").handler("last", { ui });
    assert.match(lastOut, /Last recalled context \(2 memories\):/);
    assert.match(lastOut, /- \[alma \| 2026-12-20 \| fallback\] heuristic match/);

    // 2. Minimal Pi host exposing only pi.on (no registerCommand, no ui)
    const minimalHandlers = new Map();
    agentMemoryExtension(
      {
        on(eventName, handler) {
          minimalHandlers.set(eventName, handler);
        },
      },
      { mcpBin: mockWorker, timeoutMs: 2000 },
    );
    const minSections = {};
    await minimalHandlers.get("before_agent_start")(
      { messageType: "user", prompt: "minimal host fallback query", systemPromptOptions: { sections: minSections } },
      { cwd: root },
    );
    assert.equal(minSections.recalled_memory, "- [alma | 2026-12-20 | fallback] heuristic match");
  } finally {
    for (const pid of readPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("installTargetIntegrations propagates recommender.timeoutMs with >= 2500ms headroom to Pi extension", async () => {
  const { root, cfg, piDir } = makeFixture();
  try {
    // Unit-check timeout derivation helper
    assert.equal(derivePiExtensionTimeoutMs(cfg), 7000);
    assert.equal(derivePiExtensionTimeoutMs({ recommender: { timeoutMs: 8000 } }), 10500);
    assert.equal(derivePiExtensionTimeoutMs({ recommender: { timeoutMs: 0 } }), 7000);
    assert.equal(derivePiExtensionTimeoutMs({}), 7000);

    // Install with custom recommender.timeoutMs = 8000 -> extension timeout = 10500ms
    const cfgCustom = {
      ...cfg,
      recommender: { ...cfg.recommender, timeoutMs: 8000 },
    };
    const installed = await installTargetIntegrations(cfgCustom, {
      mcpCommand: "/nix/store/fake/bin/agent-memory-mcp",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });
    assert.equal(installed.piExtension.changed, true);

    const extPath = path.join(piDir, "extensions", "agent-memory.ts");
    const extContent = fs.readFileSync(extPath, "utf8");
    assert.doesNotMatch(extContent, /__AGENT_MEMORY_MCP__/);
    assert.doesNotMatch(extContent, /__AGENT_MEMORY_PI_TIMEOUT_MS__/);
    assert.match(extContent, /Number\("10500"\)/);

    const { default: installedExt } = await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`);
    const commands = new Map();
    installedExt({
      on() {},
      registerCommand(name, def) {
        commands.set(name, def);
      },
    });
    const statusText = commands.get("memory-recall").handler("status");
    assert.match(statusText, /Timeout: 10500ms/);

    // Updating recommender.timeoutMs updates the installed Pi extension
    const cfgUpdated = {
      ...cfg,
      recommender: { ...cfg.recommender, timeoutMs: 6000 },
    };
    const reinstalled = await installTargetIntegrations(cfgUpdated, {
      mcpCommand: "/nix/store/fake/bin/agent-memory-mcp",
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
    });
    assert.equal(reinstalled.piExtension.changed, true);
    assert.match(fs.readFileSync(extPath, "utf8"), /Number\("8500"\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommendContext and scoreHeuristic prioritize cwd project, boost matching hits, include project in manifest, and fall back globally when sparse", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-cwd-rank-"));
  try {
    const dataDir = path.join(root, "state");
    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      apiUrl: "http://127.0.0.1:18080/v1/chat/completions",
      apiKey: "test-key",
      sources: {
        alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
        obelisk: { enable: false, dbPath: path.join(root, "no-obelisk.sqlite") },
        antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
      },
    });

    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s-alpha-1", source: "alma", title: "Alpha Build", project: "/work/alpha", created_at_ms: baseMs, updated_at_ms: baseMs },
          { id: "s-beta-1", source: "alma", title: "Beta Build", project: "/work/beta", created_at_ms: baseMs + 3600_000, updated_at_ms: baseMs + 3600_000 },
          { id: "s-beta-2", source: "alma", title: "Beta Deploy", project: "/work/beta", created_at_ms: baseMs + 7200_000, updated_at_ms: baseMs + 7200_000 },
          { id: "s-host", source: "alma", title: "NixOS Host", project: null, created_at_ms: baseMs + 10_800_000, updated_at_ms: baseMs + 10_800_000 },
        ],
        messages: [
          { id: "m-a1", session_id: "s-alpha-1", source: "alma", role: "user", content: "Fix webpack bundle timeout error", created_at_ms: baseMs },
          { id: "m-b1", session_id: "s-beta-1", source: "alma", role: "user", content: "Fix webpack bundle timeout error in beta", created_at_ms: baseMs + 3600_000 },
          { id: "m-b2", session_id: "s-beta-2", source: "alma", role: "user", content: "Fix webpack bundle timeout error in beta deploy", created_at_ms: baseMs + 7200_000 },
          { id: "m-host", session_id: "s-host", source: "alma", role: "user", content: "Rebuild NixOS flake switch command", created_at_ms: baseMs + 10_800_000 },
        ],
      });
    });

    // 1. Direct scoreHeuristic test: same-project hit gets bounded boost and outranks newer other-project hit
    const directHits = [
      { id: "m-b1", session_id: "s-beta-1", session_title: "Beta Build", project: "/work/beta", source: "alma", role: "user", content: "Fix webpack timeout", created_at_ms: baseMs + 3600_000 },
      { id: "m-a1", session_id: "s-alpha-1", session_title: "Alpha Build", project: "/work/alpha", source: "alma", role: "user", content: "Fix webpack timeout", created_at_ms: baseMs },
    ];
    const ranked = scoreHeuristic(directHits, "webpack timeout", { cwd: "/work/alpha/packages/ui", nowMs: baseMs + 7200_000 });
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].hit.session_id, "s-alpha-1");
    assert.ok(ranked[0].score > ranked[1].score, `Expected alpha score (${ranked[0].score}) > beta score (${ranked[1].score})`);
    assert.ok(ranked[0].score <= 1, "Score must remain bounded at <= 1");

    // 2. Sparse local hits (1 in /work/alpha, limit=3): alpha ranks #1, beta backfills slots #2 and #3
    const sparseRes = await recommendContext(cfg, {
      prompt: "webpack bundle timeout",
      cwd: "/work/alpha/src",
      limit: 3,
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(sparseRes.memories.length, 3);
    assert.equal(sparseRes.memories[0].session_id, "s-alpha-1");
    assert.deepEqual(
      new Set(sparseRes.memories.slice(1).map((m) => m.session_id)),
      new Set(["s-beta-1", "s-beta-2"]),
    );

    // 3. Sufficient local hits (2 in /work/beta, limit=2): stays within /work/beta without pulling /work/alpha
    const localFullRes = await recommendContext(cfg, {
      prompt: "webpack bundle timeout",
      cwd: "/work/beta",
      limit: 2,
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(localFullRes.memories.length, 2);
    assert.deepEqual(
      new Set(localFullRes.memories.map((m) => m.session_id)),
      new Set(["s-beta-1", "s-beta-2"]),
    );

    // 4. Zero local hits (host-level NixOS query from /work/alpha): gracefully falls back to global search
    const hostFallbackRes = await recommendContext(cfg, {
      prompt: "NixOS flake switch",
      cwd: "/work/alpha",
      limit: 2,
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(hostFallbackRes.memories.length, 1);
    assert.equal(hostFallbackRes.memories[0].session_id, "s-host");

    // 5. Explicit project filter is strict (no global backfill even when fewer than limit match)
    const strictProjRes = await recommendContext(cfg, {
      prompt: "webpack bundle timeout",
      project: "alpha",
      limit: 3,
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(strictProjRes.memories.length, 1);
    assert.equal(strictProjRes.memories[0].session_id, "s-alpha-1");

    // 6. Side-model LLM candidate manifest includes project labels
    let capturedUserMsg = "";
    const llmRes = await recommendContext(cfg, {
      prompt: "webpack bundle timeout",
      cwd: "/work/alpha",
      limit: 2,
      mode: "llm",
      explicit: true,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        capturedUserMsg = body.messages[1].content;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ selected: [{ idx: 0, reason: "same repo", summary: "alpha fix" }] }) } }],
            }),
        };
      },
    });
    assert.equal(llmRes.mode, "llm");
    assert.equal(llmRes.memories.length, 1);
    assert.equal(llmRes.memories[0].session_id, "s-alpha-1");
    assert.ok(capturedUserMsg.includes('"/work/alpha"'), "LLM manifest must include candidate project label");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Recommender inherits top-level language ('zh' default) and supports explicit recommender.language override", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-lang-"));
  try {
    const baseCfg = loadConfig({
      dataDir: path.join(root, "data"),
      apiKey: "test-key",
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });
    assert.equal(baseCfg.language, "zh");
    assert.equal(baseCfg.recommender.language, "zh");

    withArchiveDb(baseCfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "lang-s1",
            source: "alma",
            title: "Webpack config",
            created_at: "2026-06-03T10:00:00.000Z",
            updated_at: "2026-06-03T10:00:00.000Z",
          },
        ],
        messages: [
          {
            id: "lang-m1",
            session_id: "lang-s1",
            source: "alma",
            role: "user",
            content: "Fix langalignwebpack timeout in production build",
            created_at: "2026-06-03T10:00:00.000Z",
          },
        ],
      });
    });

    // 1. Default config inherits "zh" and emits Chinese heuristic reason and rendered header
    const zhRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "langalignwebpack timeout", mode: "heuristic" } },
      },
      { cfg: baseCfg },
    );
    const zhData = zhRes.result.structuredContent;
    assert.equal(zhData.memories.length, 1);
    assert.match(zhData.memories[0].reason, /命中 \d+ 个关键词（alma）/);
    assert.match(zhData.rendered, /以下为系统根据当前提问自动召回的历史上下文/);

    // 2. Explicit recommender.language = "en" emits English heuristic reason and rendered header
    const enCfg = loadConfig({
      dataDir: path.join(root, "data"),
      apiKey: "test-key",
      recommender: { language: "en" },
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });
    assert.equal(enCfg.language, "zh");
    assert.equal(enCfg.recommender.language, "en");

    const enRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "langalignwebpack timeout", mode: "heuristic" } },
      },
      { cfg: enCfg },
    );
    const enData = enRes.result.structuredContent;
    assert.equal(enData.memories.length, 1);
    assert.match(enData.memories[0].reason, /^Matched \d+ keywords? \(alma\)$/);
    assert.match(enData.rendered, /automatically recalled for the current request/i);
    assert.doesNotMatch(enData.rendered, /以下为系统/);

    // 3. LLM mode sends Chinese prompts by default and English prompts when recommender.language='en'
    const capturedPrompts = [];
    const mockFetch = async (_url, init) => {
      capturedPrompts.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ selected: [{ idx: 0, reason: "ok", summary: "sum" }] }) } }],
          }),
      };
    };

    await recommendContext(baseCfg, { prompt: "langalignwebpack timeout", mode: "llm", fetchImpl: mockFetch, explicit: true });
    await recommendContext(enCfg, { prompt: "langalignwebpack timeout", mode: "llm", fetchImpl: mockFetch, explicit: true });

    assert.equal(capturedPrompts.length, 2);
    assert.match(capturedPrompts[0].messages[0].content, /实时记忆推荐器/);
    assert.match(capturedPrompts[0].messages[1].content, /当前提问：/);
    assert.match(capturedPrompts[1].messages[0].content, /real-time memory recommender/i);
    assert.match(capturedPrompts[1].messages[1].content, /Current prompt:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommendContext preserves candidateCount parity across modes, caps LLM manifest at maxCandidates, and scores full rawHits on auto fallback", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-manifest-cap-"));
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      apiUrl: "http://127.0.0.1:18080/v1/chat/completions",
      apiKey: "test-key",
      recommender: {
        maxCandidates: 5,
        maxSelected: 2,
      },
      sources: {
        alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
      },
    });

    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    // Seed 5 unique sessions in local SQLite (including agy:shared-conv with 2 messages)
    withArchiveDb(cfg.archiveDbPath, (db) => {
      const sessions = [
        { id: "agy:shared-conv", source: "antigravity", title: "Local Shared Session", project: "/work/shared", created_at_ms: baseMs, updated_at_ms: baseMs },
      ];
      const messages = [
        { id: "loc-shared-1", session_id: "agy:shared-conv", source: "antigravity", role: "user", content: "Investigate quantumcache eviction latency spike", created_at_ms: baseMs },
        { id: "loc-shared-2", session_id: "agy:shared-conv", source: "antigravity", role: "assistant", content: "Second turn in same session about quantumcache eviction", created_at_ms: baseMs + 1000 },
      ];
      for (let i = 1; i <= 4; i += 1) {
        const ts = baseMs + i * 60_000;
        sessions.push({
          id: `local-s-${i}`,
          source: "alma",
          title: `Local Session ${i}`,
          project: `/work/local-${i}`,
          created_at_ms: ts,
          updated_at_ms: ts,
        });
        messages.push({
          id: `local-m-${i}`,
          session_id: `local-s-${i}`,
          source: "alma",
          role: "user",
          content: `Notes on quantumcache eviction behavior in local-${i}`,
          created_at_ms: ts,
        });
      }
      ingestBatch(db, { sessions, messages });
    });

    // Seed Obelisk DB with a duplicate canonicalSessionKey (antigravity-cli:shared-conv) + 4 distinct sessions.
    // Total across local (5 unique sessions) + Obelisk (4 non-duplicate sessions) = 9 unique sessions.
    // With strict limit capping in store.search, a default store call with maxCandidates=5 returns at most 5 hits;
    // we also inject a wider-fetch store wrapper (limit: 10) below to exercise manifest capping when rawHits > maxCandidates.
    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, message_count INTEGER);
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, timestamp TEXT, visibility TEXT, is_meta INTEGER);
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
    `);
    const insertObSess = obDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertObMsg = obDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 'visible', 0)");
    const insertObFts = obDb.prepare("INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages WHERE uuid = ?");

    const dupTs = new Date(baseMs + 5000).toISOString();
    insertObSess.run("antigravity-cli:shared-conv", "antigravity-cli", "Obelisk Dup Copy", "/work/obelisk-dup", dupTs, dupTs, 1);
    insertObMsg.run("ob-dup-1", "antigravity-cli:shared-conv", "user", "Obelisk duplicate quantumcache eviction note", dupTs);
    insertObFts.run("ob-dup-1");

    for (let i = 1; i <= 4; i += 1) {
      const ts = new Date(baseMs + (10 + i) * 60_000).toISOString();
      const isStrongest = i === 4;
      insertObSess.run(
        `ob-s-${i}`,
        "pi",
        isStrongest ? "quantumcache eviction tuning" : `Obelisk Session ${i}`,
        isStrongest ? "/work/target-repo" : `/work/ob-${i}`,
        ts,
        ts,
        1,
      );
      insertObMsg.run(
        `ob-m-${i}`,
        `ob-s-${i}`,
        "user",
        isStrongest
          ? "Root cause of quantumcache eviction tuning latency spike fixed by raising slab watermark"
          : `Discussion about quantumcache eviction in ob-${i}`,
        ts,
      );
      insertObFts.run(`ob-m-${i}`);
    }
    obDb.close();

    const realStore = createStoreApi(cfg);
    // Default store strictly caps to candidateCap=5
    const defaultHeurRes = await recommendContext(cfg, {
      prompt: "quantumcache eviction tuning",
      limit: 2,
      mode: "heuristic",
      explicit: true,
      store: realStore,
    });
    assert.ok(defaultHeurRes.candidateCount <= 5);
    assert.equal(defaultHeurRes.memories[0].session_id, "ob-s-4");

    // Wider-fetch store returns 10 hits (9 unique sessions > maxCandidates=5) to test manifest capping and parity
    const wideStore = {
      search: (opts) => realStore.search({ ...opts, limit: 10 }),
    };

    // 1. Heuristic mode skips manifest building yet returns exact deduplicated candidateCount (9)
    const heurRes = await recommendContext(cfg, {
      prompt: "quantumcache eviction tuning",
      limit: 2,
      mode: "heuristic",
      explicit: true,
      store: wideStore,
    });
    assert.equal(heurRes.mode, "heuristic");
    assert.equal(heurRes.fallback, false);
    assert.equal(heurRes.candidateCount, 9);
    assert.equal(heurRes.memories.length, 2);
    assert.equal(heurRes.memories[0].session_id, "ob-s-4");

    // 2. Auto fallback to heuristic produces identical memories, rendered block, and candidateCount (9)
    const autoFbRes = await recommendContext(cfg, {
      prompt: "quantumcache eviction tuning",
      limit: 2,
      mode: "auto",
      explicit: true,
      store: wideStore,
      fetchImpl: async () => {
        throw new Error("simulated timeout");
      },
    });
    assert.equal(autoFbRes.mode, "heuristic");
    assert.equal(autoFbRes.fallback, true);
    assert.match(autoFbRes.fallbackReason, /simulated timeout/);
    assert.equal(autoFbRes.candidateCount, heurRes.candidateCount);
    assert.deepEqual(autoFbRes.memories, heurRes.memories);
    assert.equal(autoFbRes.rendered, heurRes.rendered);

    // 3. LLM mode caps manifest at maxCandidates=5 with contiguous idx 0..4 while preserving full candidateCount=9
    let capturedManifest = null;
    const llmRes = await recommendContext(cfg, {
      prompt: "quantumcache eviction tuning",
      limit: 2,
      mode: "llm",
      explicit: true,
      store: wideStore,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const userContent = body.messages[1].content;
        const jsonStart = userContent.indexOf("[");
        capturedManifest = JSON.parse(userContent.slice(jsonStart));
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      selected: [
                        { idx: 0, reason: "top local hit", summary: "picked idx 0" },
                        { idx: 5, reason: "out of range hallucination", summary: "should be ignored" },
                      ],
                    }),
                  },
                },
              ],
            }),
        };
      },
    });

    assert.ok(Array.isArray(capturedManifest), "Expected parsed JSON manifest in LLM user prompt");
    assert.equal(capturedManifest.length, 5);
    assert.deepEqual(
      capturedManifest.map((entry) => entry.idx),
      [0, 1, 2, 3, 4],
    );
    assert.ok(
      capturedManifest.every((entry) => typeof entry.project === "string" && entry.project.startsWith("/work/")),
      "All capped manifest entries must preserve project labels",
    );
    assert.equal(llmRes.mode, "llm");
    assert.equal(llmRes.candidateCount, 9);
    assert.equal(llmRes.memories.length, 1);
    assert.equal(llmRes.memories[0].reason, "由侧模型选中");
    assert.ok(!llmRes.memories[0].content.includes("picked idx 0"), "must reuse local snippet instead of LLM summary");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scoreHeuristic defers snippet extraction to selected items, avoids unnecessary content reads, and preserves category/project/terms parity", () => {
  const baseMs = Date.parse("2026-12-20T00:00:00.000Z");

  // 1. Content-only match: non-selected hits read content once (scoring), selected hits read content twice (scoring + snippet)
  const contentReads = new Map();
  const contentHits = Array.from({ length: 10 }, (_, i) => {
    const id = `m-${i}`;
    const rawContent = `${"filler ".repeat(80)}alpha beta gamma payload for hit ${i}`;
    contentReads.set(id, 0);
    return {
      id,
      session_id: `sess-${i}`,
      session_title: `Unrelated Title ${i}`,
      source: "alma",
      role: "user",
      created_at_ms: baseMs + i * 60_000,
      get content() {
        contentReads.set(id, contentReads.get(id) + 1);
        return rawContent;
      },
    };
  });

  const selectedContent = scoreHeuristic(contentHits, "alpha beta gamma", {
    maxSelected: 3,
    nowMs: baseMs + 3_600_000,
  });
  assert.equal(selectedContent.length, 3);
  const selectedIds = new Set(selectedContent.map((s) => s.hit.id));
  for (const h of contentHits) {
    if (selectedIds.has(h.id)) {
      assert.equal(contentReads.get(h.id), 2, `Selected hit ${h.id} should read content twice (scoring + snippet)`);
    } else {
      assert.equal(contentReads.get(h.id), 1, `Non-selected hit ${h.id} must not trigger snippet extraction`);
    }
  }

  // 2. Title-only match: non-selected hits never read content at all; selected hits read content once (for snippet only)
  const titleReads = new Map();
  const titleHits = Array.from({ length: 10 }, (_, i) => {
    const id = `tm-${i}`;
    const rawContent = `${"body text ".repeat(80)}details for title hit ${i}`;
    titleReads.set(id, 0);
    return {
      id,
      session_id: `tsess-${i}`,
      session_title: `Alpha Beta Guide ${i}`,
      source: "alma",
      role: "user",
      created_at_ms: baseMs + i * 60_000,
      get content() {
        titleReads.set(id, titleReads.get(id) + 1);
        return rawContent;
      },
    };
  });

  const selectedTitle = scoreHeuristic(titleHits, "alpha beta", {
    maxSelected: 3,
    nowMs: baseMs + 3_600_000,
  });
  assert.equal(selectedTitle.length, 3);
  const selectedTitleIds = new Set(selectedTitle.map((s) => s.hit.id));
  for (const h of titleHits) {
    if (selectedTitleIds.has(h.id)) {
      assert.equal(titleReads.get(h.id), 1, `Selected title-matched hit ${h.id} should read content once for snippet`);
    } else {
      assert.equal(titleReads.get(h.id), 0, `Non-selected title-matched hit ${h.id} should avoid reading content`);
    }
  }

  // 3. Category, project, and precomputed terms parity
  const metaHits = [
    {
      id: "cat-1",
      session_id: "s-cat",
      session_title: "General",
      category: "architecture",
      project: "/work/my-service",
      source: "explicit",
      role: "user",
      content: "no matching keywords in body",
      created_at_ms: baseMs,
    },
  ];
  const viaQuery = scoreHeuristic(metaHits, "architecture my-service", { nowMs: baseMs });
  const viaPrecomputed = scoreHeuristic(metaHits, "", {
    nowMs: baseMs,
    terms: ["architecture", "my-service"],
  });
  assert.equal(viaQuery.length, 1);
  assert.deepEqual(viaPrecomputed, viaQuery);
});

test("redactSecret redacts literal and URL-encoded secrets and handles edge cases safely", () => {
  const canary = "sk-test/INERT+CANARY=987654";
  const encodedUpper = encodeURIComponent(canary);
  const encodedLower = encodedUpper.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

  assert.equal(
    redactSecret(`key=${canary} again=${canary}`, `  ${canary}  `),
    "key=[REDACTED] again=[REDACTED]",
  );
  assert.equal(
    redactSecret(`url=?k=${encodedUpper}&alt=${encodedLower}`, canary),
    "url=?k=[REDACTED]&alt=[REDACTED]",
  );

  // Empty, whitespace-only, and non-string secrets leave text unchanged and never throw
  const msg = "LLM API HTTP 401: invalid_api_key";
  assert.equal(redactSecret(msg, ""), msg);
  assert.equal(redactSecret(msg, "   \t\n "), msg);
  assert.equal(redactSecret(msg, null), msg);
  assert.equal(redactSecret(msg, undefined), msg);
  assert.equal(redactSecret(msg, 12345), msg);
  assert.equal(redactSecret(msg, { key: "abc" }), msg);
  assert.equal(redactSecret(null, canary), "");
  assert.equal(redactSecret(undefined, canary), "");
});

test("callOpenAiJsonChat redacts API key across HTTP 401/400, invalid JSON, non-JSON content, and fetchImpl errors", async () => {
  const canary = "sk-test-INERT-CANARY-987654";
  const urlCanary = "sk-test/INERT+CANARY=987654";
  const encodedCanary = encodeURIComponent(urlCanary);

  // 1. HTTP 401 body echoing canary key (including boundary truncation past 300 chars)
  const pad = "x".repeat(285);
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: `  ${canary}  `,
        model: "test-model",
        errorPrefix: "Recommender",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          text: async () => `{"error":"Incorrect API key: ${canary}"}`,
        }),
      }),
    (err) => {
      assert.match(err.message, /Recommender HTTP 401:/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.match(err.message, /Check your API key/);
      assert.equal(err.message.includes(canary), false);
      return true;
    },
  );

  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: canary,
        model: "test-model",
        errorPrefix: "Recommender",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          text: async () => `${pad} ${canary}`,
        }),
      }),
    (err) => {
      assert.equal(err.message.includes("sk-test-"), false, "partial secret prefix must not leak at slice boundary");
      assert.equal(err.message.includes(canary), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );

  // 2. HTTP 400 non-response_format body echoing canary key
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: canary,
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: false,
          status: 400,
          text: async () => `bad request for key ${canary}`,
        }),
      }),
    (err) => {
      assert.match(err.message, /Dreaming API HTTP 400:/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.equal(err.message.includes(canary), false);
      return true;
    },
  );

  // 3. HTTP 400 response_format retry still works and redacts errors from retry response
  let retryCalls = 0;
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: canary,
        model: "test-model",
        errorPrefix: "Recommender",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => {
          retryCalls += 1;
          if (retryCalls === 1) {
            return {
              ok: false,
              status: 400,
              text: async () => `response_format unsupported for ${canary}`,
            };
          }
          return {
            ok: false,
            status: 500,
            text: async () => `upstream failure with ${canary}`,
          };
        },
      }),
    (err) => {
      assert.match(err.message, /Recommender HTTP 500:/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.equal(err.message.includes(canary), false);
      return true;
    },
  );
  assert.equal(retryCalls, 2);

  // 4. Invalid JSON response via res.text() and res.json() echoing canary key
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: canary,
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => `<html>Auth failed for ${canary}</html>`,
        }),
      }),
    (err) => {
      assert.match(err.message, /Dreaming API returned invalid JSON response/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.equal(err.message.includes(canary), false);
      return true;
    },
  );

  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: canary,
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error(`Unexpected token near ${canary}`);
          },
        }),
      }),
    (err) => {
      assert.match(err.message, /Dreaming API returned invalid JSON response/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.equal(err.message.includes(canary), false);
      return true;
    },
  );

  // 5. Non-JSON message.content echoing canary key
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: canary,
        model: "test-model",
        errorPrefix: "Dreaming API",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: `Invalid token ${canary} in reply` } }],
            }),
        }),
      }),
    (err) => {
      assert.match(err.message, /Dreaming API returned non-JSON message\.content/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.equal(err.message.includes(canary), false);
      return true;
    },
  );

  // 6. Thrown fetchImpl error with literal and URL-encoded canary key (and cause)
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: urlCanary,
        model: "test-model",
        errorPrefix: "Recommender",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => {
          const cause = new Error(`upstream rejected token=${encodedCanary}`);
          throw new Error(`fetch failed for Bearer ${urlCanary}`, { cause });
        },
      }),
    (err) => {
      assert.match(err.message, /fetch failed for Bearer \[REDACTED\]/);
      assert.equal(err.message.includes(urlCanary), false);
      assert.equal(err.message.includes(encodedCanary), false);
      assert.match(err.cause.message, /upstream rejected token=\[REDACTED\]/);
      assert.equal(err.cause.message.includes(encodedCanary), false);
      return true;
    },
  );

  // 7. Empty/whitespace apiKey on loopback endpoint leaves error text unchanged
  await assert.rejects(
    () =>
      callOpenAiJsonChat({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKey: "   ",
        model: "test-model",
        errorPrefix: "Recommender",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          text: async () => "invalid_api_key",
        }),
      }),
    /Recommender HTTP 401: invalid_api_key\. Check your API key/,
  );
});

test("Pre-filtering short-circuits zero eligible sessions before FTS5, handles >500 sessions via json_each on read-only local/Obelisk DBs, and short-circuits unmatched cwd in recommendContext", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-prefilter-500-"));
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const baseMs = Date.parse("2026-12-21T00:00:00.000Z");

    // 1. Unit check: buildSessionIdFilterSql switches to json_each(?) above 500 sessions
    const smallFilter = buildSessionIdFilterSql("m.session_id", ["s1", "s2"]);
    assert.equal(smallFilter.clause, "m.session_id IN (?, ?)");
    assert.deepEqual(smallFilter.params, ["s1", "s2"]);
    const largeIds = Array.from({ length: 550 }, (_, i) => `s-${i}`);
    const largeFilter = buildSessionIdFilterSql("m.session_id", largeIds);
    assert.equal(largeFilter.clause, "m.session_id IN (SELECT value FROM json_each(?))");
    assert.equal(largeFilter.params.length, 1);
    assert.deepEqual(JSON.parse(largeFilter.params[0]), largeIds);

    // 2. Seed local archive with 560 sessions (550 eligible + 10 excluded) to exercise >500 session json_each path
    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      sources: {
        alma: { enable: false },
        obelisk: { enable: true, dbPath: obeliskDbPath },
        antigravity: { enable: false },
      },
      recommender: { mode: "heuristic" },
    });

    const localSessions = [];
    const localMessages = [];
    for (let i = 0; i < 550; i += 1) {
      const sid = `loc-s-${i}`;
      localSessions.push({
        id: sid,
        source: "alma",
        title: `Session ${i}`,
        project: `/repos/fleet/svc-${i}`,
        created_at_ms: baseMs + i * 1000,
        updated_at_ms: baseMs + i * 1000,
      });
      localMessages.push({
        id: `loc-m-${i}`,
        session_id: sid,
        source: "alma",
        role: "user",
        content: i === 549 ? "quasar telemetry pipeline alert critical" : `quasar telemetry note ${i}`,
        created_at_ms: baseMs + i * 1000,
      });
    }
    for (let i = 0; i < 10; i += 1) {
      const sid = `loc-excl-${i}`;
      localSessions.push({
        id: sid,
        source: "alma",
        title: `Secret ${i}`,
        project: "/repos/secret-vault",
        created_at_ms: baseMs + (600 + i) * 1000,
        updated_at_ms: baseMs + (600 + i) * 1000,
      });
      localMessages.push({
        id: `loc-em-${i}`,
        session_id: sid,
        source: "alma",
        role: "user",
        content: "quasar quasar quasar telemetry pipeline alert critical secret",
        created_at_ms: baseMs + (600 + i) * 1000,
      });
    }
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, { sessions: localSessions, messages: localMessages });
    });

    // 3. Seed read-only Obelisk DB with 560 sessions (550 eligible + 10 excluded)
    const ob = createObeliskFixtureDb(obeliskDbPath);
    const insObSess = ob.prepare(
      "INSERT INTO sessions (id, source, title, project_path, started_at, ended_at, message_count) VALUES (?, 'pi', ?, ?, ?, ?, 1)",
    );
    const insObMsg = ob.prepare(
      "INSERT INTO messages (uuid, session_id, role, text, timestamp, visibility, is_meta) VALUES (?, ?, 'user', ?, ?, 'visible', 0)",
    );
    const insObFts = ob.prepare("INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages WHERE uuid = ?");
    ob.exec("BEGIN;");
    for (let i = 0; i < 550; i += 1) {
      const sid = `ob-s-${i}`;
      const ts = new Date(baseMs + i * 1000).toISOString();
      insObSess.run(sid, `Ob Session ${i}`, `/repos/fleet/svc-${i}`, ts, ts);
      insObMsg.run(`ob-m-${i}`, sid, i === 549 ? "quasar telemetry pipeline alert critical" : `quasar telemetry ob ${i}`, ts);
      insObFts.run(`ob-m-${i}`);
    }
    for (let i = 0; i < 10; i += 1) {
      const sid = `ob-excl-${i}`;
      const ts = new Date(baseMs + (600 + i) * 1000).toISOString();
      insObSess.run(sid, `Ob Secret ${i}`, "/repos/secret-vault", ts, ts);
      insObMsg.run(`ob-em-${i}`, sid, "quasar quasar quasar telemetry pipeline alert critical secret", ts);
      insObFts.run(`ob-em-${i}`);
    }
    ob.exec("COMMIT;");
    ob.close();
    const obMtimeBefore = fs.statSync(obeliskDbPath).mtimeMs;

    // 4. Verify zero-eligible-session short-circuit skips FTS5 MATCH completely on both local and Obelisk DBs
    withReadonlyDb(cfg.archiveDbPath, (roDb) => {
      let ftsQueries = 0;
      const spiedLocal = {
        prepare(sql) {
          if (/messages_fts\s+MATCH/i.test(sql)) ftsQueries += 1;
          return roDb.prepare(sql);
        },
      };
      const emptyLocal = searchLocalDb(spiedLocal, {
        query: "quasar telemetry",
        project: "/repos/does-not-exist/sub",
        allowAncestor: true,
        limit: 10,
      });
      assert.deepEqual(emptyLocal, []);
      assert.equal(ftsQueries, 0, "unmatched project must short-circuit before running FTS5 MATCH on local DB");

      // Large (>500) eligible session set works under PRAGMA query_only = ON and excludes /repos/secret-vault
      const largeLocal = searchLocalDb(roDb, {
        query: "quasar telemetry pipeline alert critical",
        project: "/repos/fleet",
        excludedProjects: ["/repos/secret-vault"],
        limit: 5,
      });
      assert.equal(largeLocal.length, 5);
      assert.equal(largeLocal[0].session_id, "loc-s-549");
      assert.ok(largeLocal.every((r) => r.project !== "/repos/secret-vault"));
    });

    withReadonlyDb(obeliskDbPath, (obRoDb) => {
      let obFtsQueries = 0;
      const spiedOb = {
        prepare(sql) {
          if (/messages_fts\s+MATCH/i.test(sql)) obFtsQueries += 1;
          return obRoDb.prepare(sql);
        },
      };
      const emptyOb = searchObeliskWithDb(spiedOb, {
        query: "quasar telemetry",
        project: "/repos/does-not-exist/sub",
        allowAncestor: true,
        limit: 10,
      });
      assert.deepEqual(emptyOb, []);
      assert.equal(obFtsQueries, 0, "unmatched project must short-circuit before running FTS5 MATCH on Obelisk DB");

      // Large (>500) eligible session set works on strictly read-only Obelisk DB
      const largeOb = searchObeliskWithDb(obRoDb, {
        query: "quasar telemetry pipeline alert critical",
        project: "/repos/fleet",
        excludedProjects: ["/repos/secret-vault"],
        limit: 5,
      });
      assert.equal(largeOb.length, 5);
      assert.equal(largeOb[0].session_id, "ob-s-549");
      assert.ok(largeOb.every((r) => r.project !== "/repos/secret-vault"));
    });
    assert.equal(fs.statSync(obeliskDbPath).mtimeMs, obMtimeBefore, "Obelisk DB must never be mutated");

    // 5. recommendContext with unmatched cwd short-circuits to global results, and sparse cwd merges with global hits
    const store = createStoreApi(cfg);
    const unmatchedRec = await recommendContext(cfg, {
      prompt: "quasar telemetry pipeline alert critical",
      cwd: "/repos/brand-new-unmatched/app",
      limit: 3,
      mode: "heuristic",
      explicit: true,
      store,
    });
    assert.equal(unmatchedRec.memories.length, 3);
    assert.ok(unmatchedRec.memories.some((m) => m.session_id === "loc-s-549" || m.session_id === "ob-s-549"));

    const sparseRec = await recommendContext(cfg, {
      prompt: "quasar telemetry",
      cwd: "/repos/fleet/svc-0/sub",
      limit: 3,
      mode: "heuristic",
      explicit: true,
      store,
    });
    assert.equal(sparseRec.memories.length, 3);
    assert.ok(
      sparseRec.memories.some((m) => m.session_id === "loc-s-0" || m.session_id === "ob-s-0"),
      "sparse cwd hit must be included and merged with global backfill",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommender manifest includes Obelisk hit under dense explicit+local history and scoreHeuristic applies symmetric rank decay", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-rrf-rec-"));
  try {
    const dataDir = path.join(root, "state");
    const obeliskDbPath = path.join(root, "obelisk.sqlite");
    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      apiUrl: "http://127.0.0.1:18080/v1/chat/completions",
      apiKey: "test-key",
      sources: {
        alma: { enable: false, dbPath: path.join(root, "no-alma.db") },
        antigravity: { enable: false, brainDir: path.join(root, "no-agy") },
        obelisk: { enable: true, dbPath: obeliskDbPath },
      },
    });

    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    const symTs = baseMs + 200 * 60_000;

    withArchiveDb(cfg.archiveDbPath, (db) => {
      for (let i = 0; i < 15; i += 1) {
        saveExplicitMemory(db, {
          id: `exp-hd-${i}`,
          content: `Pinned hyperdrive note ${i}`,
          category: "ops",
          now: new Date(baseMs + i * 60_000),
        });
      }
      const sessions = [];
      const messages = [];
      for (let i = 0; i < 15; i += 1) {
        const ts = baseMs + (20 + i) * 60_000;
        sessions.push({
          id: `local-hd-${i}`,
          source: "alma",
          title: `Local Hyperdrive ${i}`,
          project: "/repo/drive",
          created_at_ms: ts,
          updated_at_ms: ts,
        });
        messages.push({
          id: `lm-hd-${i}`,
          session_id: `local-hd-${i}`,
          source: "alma",
          role: "user",
          content: `Local hyperdrive calibration step ${i}`,
          created_at_ms: ts,
        });
      }
      // Identical local hit for heuristic rank-decay symmetry test
      sessions.push({
        id: "local-sym-1",
        source: "alma",
        title: "Symmetra Parity",
        project: "/repo/sym",
        created_at_ms: symTs,
        updated_at_ms: symTs,
      });
      messages.push({
        id: "lm-sym-1",
        session_id: "local-sym-1",
        source: "alma",
        role: "user",
        content: "Symmetra parity benchmark payload",
        created_at_ms: symTs,
      });
      ingestBatch(db, { sessions, messages });
    });

    const obHdIso = new Date(baseMs + 100 * 60_000).toISOString();
    const symIso = new Date(symTs).toISOString();
    createObeliskDb(obeliskDbPath, {
      sessions: [
        {
          id: "ob-hd-top",
          source: "codex",
          title: "Obelisk Hyperdrive Fix",
          project_path: "/repo/drive",
          started_at: obHdIso,
          ended_at: obHdIso,
          message_count: 1,
        },
        {
          id: "ob-sym-1",
          source: "codex",
          title: "Symmetra Parity",
          project_path: "/repo/sym",
          started_at: symIso,
          ended_at: symIso,
          message_count: 1,
        },
      ],
      messages: [
        {
          uuid: "om-hd-top",
          session_id: "ob-hd-top",
          role: "user",
          text: "Critical hyperdrive fix discovered in Obelisk codex session",
          timestamp: obHdIso,
        },
        {
          uuid: "om-sym-1",
          session_id: "ob-sym-1",
          role: "user",
          text: "Symmetra parity benchmark payload",
          timestamp: symIso,
        },
      ],
    });

    // 1. Dense history (15 explicit + 15 local sessions): Obelisk hit enters manifest within maxCandidates (14)
    let capturedUserPrompt = "";
    const recLlm = await recommendContext(cfg, {
      prompt: "hyperdrive calibration fix",
      limit: 3,
      mode: "llm",
      explicit: true,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        capturedUserPrompt = body.messages[1].content;
        const manifestMatch = capturedUserPrompt.match(/obelisk:codex/);
        assert.ok(manifestMatch, "LLM candidate manifest must include the Obelisk hit within maxCandidates");
        // Parse manifest idx for the obelisk:codex item
        const obIdxMatch = capturedUserPrompt.match(/"idx":\s*(\d+),\s*"source":\s*"obelisk:codex"/);
        assert.ok(obIdxMatch, "Manifest must serialize idx for obelisk:codex candidate");
        const obIdx = Number(obIdxMatch[1]);
        assert.ok(obIdx < cfg.recommender.maxCandidates, `Obelisk idx (${obIdx}) must be < maxCandidates (${cfg.recommender.maxCandidates})`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    selected: [{ idx: obIdx, reason: "critical obelisk fix", summary: "Hyperdrive fix" }],
                  }),
                },
              },
            ],
          }),
        };
      },
    });
    assert.equal(recLlm.mode, "llm");
    assert.equal(recLlm.memories.length, 1);
    assert.equal(recLlm.memories[0].source, "obelisk:codex");
    assert.equal(recLlm.memories[0].session_id, "ob-hd-top");

    // 2. Symmetric rank decay in scoreHeuristic for identical local and Obelisk rank-0 hits
    const store = createStoreApi(cfg);
    const symHits = store.search({ query: "symmetra", limit: 5 });
    assert.equal(symHits.length, 2);
    // Tie on RRF score and created_at_ms: deterministic stable source order puts local before Obelisk
    assert.equal(symHits[0].source, "alma");
    assert.equal(symHits[1].source, "obelisk:codex");
    assert.equal(symHits[0].provider_rank, 0);
    assert.equal(symHits[1].provider_rank, 0);

    const heurRanked = scoreHeuristic(symHits, "symmetra parity benchmark", {
      maxSelected: 2,
      nowMs: symTs + 3600_000,
    });
    assert.equal(heurRanked.length, 2);
    assert.equal(
      heurRanked[0].score,
      heurRanked[1].score,
      `Identical rank-0 local (${heurRanked[0].score}) and Obelisk (${heurRanked[1].score}) hits must receive identical scores`,
    );

    const recHeur = await recommendContext(cfg, {
      prompt: "symmetra parity benchmark",
      limit: 2,
      mode: "heuristic",
      explicit: true,
    });
    assert.equal(recHeur.memories.length, 2);
    assert.equal(recHeur.memories[0].score, recHeur.memories[1].score);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Language inheritance preserves BCP-47 tags and localizes MCP empty states, recent omission markers, explicit overflow footers, and recommender fallback reasons", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-i18n-unify-"));
  try {
    // 1. Custom BCP-47 tags are preserved across both language and recommender.language,
    //    and explicit recommender.language overrides work without unknown-key warnings.
    const jaCfgPath = path.join(root, "ja-config.json");
    fs.writeFileSync(jaCfgPath, JSON.stringify({ language: "ja" }), "utf8");
    const jaCfg = loadConfig({ configPath: jaCfgPath, dataDir: path.join(root, "data-ja") });
    assert.equal(jaCfg.language, "ja");
    assert.equal(jaCfg.recommender.language, "ja");
    assert.deepEqual(jaCfg.configWarnings, []);

    const ptCfgPath = path.join(root, "pt-config.json");
    fs.writeFileSync(ptCfgPath, JSON.stringify({ language: "pt_BR" }), "utf8");
    const ptCfg = loadConfig({ configPath: ptCfgPath, dataDir: path.join(root, "data-pt") });
    assert.equal(ptCfg.language, "pt-BR");
    assert.equal(ptCfg.recommender.language, "pt-BR");

    const overrideRecPath = path.join(root, "override-rec.json");
    fs.writeFileSync(
      overrideRecPath,
      JSON.stringify({ language: "zh", recommender: { language: "fr-CA" } }),
      "utf8",
    );
    const overrideRecCfg = loadConfig({ configPath: overrideRecPath, dataDir: path.join(root, "data-rec") });
    assert.equal(overrideRecCfg.language, "zh");
    assert.equal(overrideRecCfg.recommender.language, "fr-CA");
    assert.deepEqual(overrideRecCfg.configWarnings, []);

    // 2. Uninitialized MCP resources return localized guidance for "zh" and "en"
    const zhCfg = loadConfig({
      configPath: path.join(root, "missing.json"),
      dataDir: path.join(root, "data-zh"),
      apiKey: "test-key",
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });
    const enCfg = loadConfig({
      configPath: path.join(root, "missing.json"),
      dataDir: path.join(root, "data-en"),
      language: "en",
      apiKey: "test-key",
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });

    for (const [uri, zhRe, enRe] of [
      ["memory://EXPLICIT.md", /尚未保存任何置顶显式记忆.*`agent-memory remember`/, /No explicit pinned memories.*`agent-memory remember`/],
      ["memory://MEMORY.md", /MEMORY\.md 尚未初始化.*`agent-memory sync`.*`agent-memory dream`/, /MEMORY\.md has not been initialized yet.*`agent-memory sync`.*`agent-memory dream`/],
      ["memory://RECENT.md", /RECENT\.md 尚未初始化.*`agent-memory sync`.*`agent-memory recent`/, /RECENT\.md has not been initialized yet.*`agent-memory sync`.*`agent-memory recent`/],
      ["memory://INDEX.md", /INDEX\.md 尚未初始化.*`agent-memory sync`.*`agent-memory dream`/, /INDEX\.md has not been initialized yet.*`agent-memory sync`.*`agent-memory dream`/],
    ]) {
      const zhRes = await handleMcpMessage(
        { jsonrpc: "2.0", id: `zh-${uri}`, method: "resources/read", params: { uri } },
        { cfg: zhCfg },
      );
      assert.match(zhRes.result.contents[0].text, zhRe);

      const enRes = await handleMcpMessage(
        { jsonrpc: "2.0", id: `en-${uri}`, method: "resources/read", params: { uri } },
        { cfg: enCfg },
      );
      assert.match(enRes.result.contents[0].text, enRe);
    }

    // 3. Explicit memory budget overflow footer localizes cleanly in "zh" and "en"
    const manyMemories = Array.from({ length: 6 }, (_, i) => ({
      id: `mem_${i + 1}`,
      content: `Pinned preference #${i + 1} with enough length to overflow the character budget`,
    }));
    const zhExplicit = renderExplicitMemoriesMarkdown(manyMemories, {
      maxTotalChars: 180,
      maxEntryChars: 100,
      language: "zh",
    });
    const enExplicit = renderExplicitMemoriesMarkdown(manyMemories, {
      maxTotalChars: 180,
      maxEntryChars: 100,
      language: "en",
    });
    assert.match(zhExplicit, /因字符预算限制，另有 \d+ 条置顶记忆未显示/);
    assert.match(enExplicit, /\+\d+ more pinned memories omitted due to budget/);

    // 4. Recent conversations omitted-turn marker localizes cleanly in "zh" and "en"
    const recentDbCfg = zhCfg;
    withArchiveDb(recentDbCfg.archiveDbPath, (db) => {
      const startMs = Date.parse("2026-12-20T00:00:00.000Z");
      ingestBatch(db, {
        sessions: [
          {
            id: "i18n-recent-s1",
            source: "alma",
            title: "I18n Recent Session",
            created_at_ms: startMs,
            updated_at_ms: startMs + 7000,
          },
        ],
        messages: Array.from({ length: 7 }, (_, i) => ({
          id: `i18n-recent-m${i}`,
          session_id: "i18n-recent-s1",
          source: "alma",
          role: "user",
          content: `i18n recent turn ${i + 1} with uniquelocalizetoken`,
          created_at_ms: startMs + i * 1000,
        })),
      });
    });

    const zhRecent = buildRecentConversations(recentDbCfg, {
      maxSessions: 5,
      maxMsgChars: 220,
      maxMsgsPerSession: 4,
      maxTotalChars: 10_000,
    });
    const enRecent = buildRecentConversations(
      { ...recentDbCfg, language: "en" },
      {
        maxSessions: 5,
        maxMsgChars: 220,
        maxMsgsPerSession: 4,
        maxTotalChars: 10_000,
      },
    );
    assert.match(zhRecent.markdown, /\[\.\.\. 已省略 3 条 \.\.\.\]/);
    assert.match(enRecent.markdown, /\[\.\.\. 3 omitted \.\.\.\]/);

    // 5. Recommender LLM fallback reason (when side-model omits reason) localizes in "zh" and "en"
    const emptyReasonFetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ selected: [{ idx: 0, reason: "", summary: "summary" }] }) } }],
        }),
    });
    const zhRec = await recommendContext(recentDbCfg, {
      prompt: "uniquelocalizetoken",
      mode: "llm",
      fetchImpl: emptyReasonFetch,
      explicit: true,
    });
    const enRec = await recommendContext(
      { ...recentDbCfg, language: "en", recommender: { ...recentDbCfg.recommender, language: "en" } },
      {
        prompt: "uniquelocalizetoken",
        mode: "llm",
        fetchImpl: emptyReasonFetch,
        explicit: true,
      },
    );
    assert.equal(zhRec.memories[0].reason, "由侧模型选中");
    assert.equal(enRec.memories[0].reason, "side-model selected");
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseIndexEntries parses 3-field and 2-field INDEX.md lines and deduplicates by canonical session key", () => {
  const indexMd = [
    "- [2026-12-28 | alma | alma:my742gdfjs3jz9xtug5] 铜傀儡整理方案",
    "- [2026-12-28 | agy:f5d07e51] agent-memory 方案C落 main 474ae0a",
    "- [2026-12-27 | antigravity-cli:f5d07e51] duplicate session ignored",
    "plain note ignored",
  ].join("\n");
  const entries = parseIndexEntries(indexMd);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].sessionId, "alma:my742gdfjs3jz9xtug5");
  assert.equal(entries[0].source, "alma");
  assert.equal(entries[1].sessionId, "agy:f5d07e51");
  assert.equal(entries[1].date, "2026-12-28");
});

test("recommendContext performs L1 INDEX.md semantic fallback when FTS5 hits 0 (including short session ID prefix) or < 2", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    fs.mkdirSync(path.dirname(cfg.indexMdPath), { recursive: true });
    fs.writeFileSync(
      cfg.indexMdPath,
      "- [2026-12-29 | alma | alma:t1] 代理内存泄露排查复现命令\n- [2026-12-29 | antigravity | agy:conv] 记忆模块接入本地网关\n",
    );

    // 1. Zero FTS5 hits -> L1 fallback selects alma:t1 via synonym query and pulls turns from L2 SQLite
    let calls = 0;
    const zeroHitRes = await recommendContext(
      { ...cfg, apiUrl: "http://127.0.0.1:3425/v1/chat/completions" },
      {
        prompt: "怎么定位网络组件 OOM", // zero lexical overlap with valgrind / sing-box
        mode: "llm",
        fetchImpl: async () => {
          calls += 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ scores: [{ idx: 0, score: 0.91 }] }) } }],
              }),
          };
        },
      },
    );
    assert.equal(calls, 1);
    assert.equal(zeroHitRes.mode, "llm");
    assert.equal(zeroHitRes.l1Fallback, true);
    assert.equal(zeroHitRes.memories.length, 1);
    assert.equal(zeroHitRes.memories[0].session_id, "alma:t1");
    assert.match(zeroHitRes.memories[0].content, /valgrind/);

    // 2. Custom decisionAdapter supports short session ID prefix matching (agy:co -> agy:conv-1)
    const prefixRes = await recommendContext(cfg, {
      prompt: "完全换词提问没有任何关键词匹配",
      mode: "llm",
      decisionAdapter: async ({ candidates }) => {
        assert.equal(candidates.length, 2);
        return [{ idx: 1, score: 0.88 }];
      },
    });
    assert.equal(prefixRes.l1Fallback, true);
    assert.equal(prefixRes.memories[0].session_id, "agy:conv-1");
    assert.match(prefixRes.memories[0].content, /Magpie/);

    // 3. Single FTS5 hit (< 2) triggers L1 fallback to merge a second candidate
    const lowHitRes = await recommendContext(cfg, {
      prompt: "valgrind",
      mode: "llm",
      decisionAdapter: async ({ candidates }) => {
        // First call scores L1 index entries; second call scores merged candidates
        return candidates.map((c) => ({ idx: c.idx, score: 0.85 }));
      },
    });
    assert.equal(lowHitRes.l1Fallback, true);
    assert.ok(lowHitRes.candidateCount >= 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("detectDecisionProtocol infers systemone and decisions protocols strictly from URL path", () => {
  assert.equal(detectDecisionProtocol(null), null);
  assert.equal(detectDecisionProtocol(""), null);
  assert.equal(detectDecisionProtocol("not-a-url"), null);
  assert.equal(detectDecisionProtocol("http://127.0.0.1:3425/v1/chat/completions"), null);
  assert.equal(detectDecisionProtocol("http://127.0.0.1:3425/v1/systemone"), "systemone");
  assert.equal(detectDecisionProtocol("http://127.0.0.1:3425/v1/systemone/"), "systemone");
  assert.equal(detectDecisionProtocol("https://generativelanguage.googleapis.com/v1beta/decisions"), "systemone");
  assert.equal(detectDecisionProtocol("http://127.0.0.1:3425/v1/decisions"), "decisions");
  assert.equal(detectDecisionProtocol("https://api.example.com/v1/decisions/"), "decisions");
});

test("callDecisionEndpoint handles /v1beta/decisions (x-goog-api-key, noul & score), key redaction, and heuristic fallback", async () => {
  let capturedUrl = "";
  let capturedHeaders = {};
  let capturedBody = null;
  const fakeKey = "AIzaTestFakeKeyDoNotLeak12345";

  const noulRes = await callDecisionEndpoint(
    {
      prompt: "fix sing-box leak",
      cwd: "/work/dotfiles",
      candidates: [
        { idx: 0, source: "alma", date: "2026-12-29", title: "Leak", text: "valgrind command" },
        { idx: 1, source: "alma", date: "2026-12-28", title: "Cake", text: "baking recipe" },
      ],
      maxSelected: 2,
      minScore: 0.3,
    },
    {
      apiUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
      apiKey: fakeKey,
      model: "gemini-decision-2",
      fetchImpl: async (url, opts) => {
        capturedUrl = String(url);
        capturedHeaders = opts.headers;
        capturedBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                rel_0: { type: "noul", noul: 0.94, confidence: 0.94 },
                rel_1: { type: "noul", noul: 0.08, confidence: 0.92 },
              },
              usage: { total_input_tokens: 80, total_output_tokens: 0 },
            }),
        };
      },
    },
  );

  assert.equal(capturedUrl, "https://generativelanguage.googleapis.com/v1beta/decisions");
  assert.equal(capturedHeaders["x-goog-api-key"], fakeKey);
  assert.equal(capturedHeaders.Authorization, undefined);
  assert.equal(capturedBody.model, "gemini-decision-2");
  assert.equal(capturedBody.questions.rel_0.type, "noul");
  assert.ok(capturedBody.questions.rel_0.criteria.true_description);
  assert.deepEqual(noulRes.scores, [{ idx: 0, score: 0.94 }]);
  assert.equal(noulRes.protocol, "systemone");
  assert.equal(noulRes.usage.total_output_tokens, 0);

  // Rubric score question parsing (array legend and object-map legend)
  assert.deepEqual(
    parseDecisionResponse(
      {
        answers: {
          rel_0: { type: "score", score: 2.4, legend: ["Irrelevant", "Low", "Medium", "High"] },
          rel_1: { type: "score", score: 0.3, legend: ["Irrelevant", "Low", "Medium", "High"] },
        },
      },
      { protocol: "systemone", candidateCount: 2, maxSelected: 2, minScore: 0.25 },
    ),
    [{ idx: 0, score: 0.8 }],
  );
  assert.deepEqual(
    parseDecisionResponse(
      {
        answers: {
          rel_0: { type: "score", score: 2.25, legend: { "0": "Irrelevant", "1": "Low", "2": "Medium", "3": "High" } },
        },
      },
      { protocol: "systemone", candidateCount: 1, maxSelected: 1, minScore: 0.25 },
    ),
    [{ idx: 0, score: 0.75 }],
  );

  // API key redaction on HTTP error
  await assert.rejects(
    () =>
      callDecisionEndpoint(
        { prompt: "test", candidates: [{ idx: 0, text: "a" }] },
        {
          apiUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
          apiKey: fakeKey,
          model: "gemini-decision-2",
          fetchImpl: async () => ({
            ok: false,
            status: 403,
            text: async () => `Permission denied for key ${fakeKey}`,
          }),
        },
      ),
    (err) => {
      assert.match(err.message, /Decision API HTTP 403/);
      assert.ok(!err.message.includes(fakeKey), "API key must be redacted from error message");
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    },
  );

  // Missing key on non-loopback recommender.apiUrl in mode="auto" falls back directly to heuristic
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    const fallbackRes = await recommendContext(
      {
        ...cfg,
        recommender: {
          ...cfg.recommender,
          apiUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
          apiKey: null,
          model: "gemini-decision-2",
        },
      },
      { prompt: "valgrind sing-box", mode: "auto" },
    );
    assert.equal(fallbackRes.mode, "heuristic");
    assert.equal(fallbackRes.fallback, true);
    assert.match(fallbackRes.fallbackReason, /API key/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("callDecisionEndpoint supports loopback-exempt /systemone and /decisions dialects and never calls chat endpoint on failure", async () => {
  // 1. /systemone loopback requires no key
  let sysHeaders = null;
  let sysBody = null;
  const sysRes = await callDecisionEndpoint(
    {
      prompt: "valgrind leak",
      candidates: [
        { idx: 0, text: "valgrind --leak-check=full" },
        { idx: 1, text: "cake recipe" },
      ],
      maxSelected: 2,
      minScore: 0.25,
    },
    {
      apiUrl: "http://127.0.0.1:3425/v1/systemone",
      model: "gemini-decision-2",
      fetchImpl: async (_url, opts) => {
        sysHeaders = opts.headers;
        sysBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                rel_0: { type: "noul", noul: 0.96, confidence: 0.96 },
                rel_1: { type: "noul", noul: 0.02, confidence: 0.98 },
              },
              model: "gemini-decision-2",
              usage: { input_tokens: 140, output_tokens: 0 },
            }),
        };
      },
    },
  );
  assert.equal(sysHeaders.Authorization, undefined);
  assert.equal(sysBody.model, "gemini-decision-2");
  assert.equal(sysBody.questions.rel_0.type, "noul");
  assert.deepEqual(sysRes.scores, [{ idx: 0, score: 0.96 }]);
  assert.equal(sysRes.protocol, "systemone");

  // 2. /decisions array dialect with name + type="predicate" and positional fallback when name is null
  let decHeaders = null;
  let decBody = null;
  const decRes = await callDecisionEndpoint(
    {
      prompt: "valgrind leak",
      candidates: [
        { idx: 0, text: "valgrind --leak-check=full" },
        { idx: 1, text: "cake recipe" },
      ],
      maxSelected: 2,
      minScore: 0.25,
    },
    {
      apiUrl: "http://127.0.0.1:3425/v1/decisions",
      apiKey: "optional-bearer",
      model: "gemini-decision-2",
      fetchImpl: async (_url, opts) => {
        decHeaders = opts.headers;
        decBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: [
                { name: "rel_1", type: "predicate", probability: 0.017 },
                { name: "rel_0", type: "predicate", probability: 0.981 },
              ],
              model: "gemini-decision-2",
              usage: { input_tokens: 131, output_tokens: 0, total_tokens: 131 },
            }),
        };
      },
    },
  );
  assert.equal(decHeaders.Authorization, "Bearer optional-bearer");
  assert.ok(Array.isArray(decBody.questions));
  assert.equal(decBody.questions[0].name, "rel_0");
  assert.equal(decBody.questions[0].type, "predicate");
  assert.deepEqual(decRes.scores, [{ idx: 0, score: 0.981 }]);
  assert.equal(decRes.protocol, "decisions");

  assert.deepEqual(
    parseDecisionResponse(
      {
        answers: [
          { name: null, type: "predicate", probability: 0.1 },
          { name: null, type: "predicate", probability: 0.9 },
        ],
      },
      { protocol: "decisions", candidateCount: 2, maxSelected: 2, minScore: 0.25 },
    ),
    [{ idx: 1, score: 0.9 }],
  );

  // 3. Non-loopback endpoints require API key
  await assert.rejects(
    () => callDecisionEndpoint({ prompt: "q", candidates: [{ idx: 0, text: "a" }] }, { apiUrl: "https://remote.example/v1/systemone", model: "gemini-decision-2" }),
    /API key/,
  );
  await assert.rejects(
    () => callDecisionEndpoint({ prompt: "q", candidates: [{ idx: 0, text: "a" }] }, { apiUrl: "https://remote.example/v1/decisions", model: "gemini-decision-2" }),
    /API key/,
  );

  // 4. Decision endpoint failure in recommendContext falls back directly to heuristic (does NOT send decision model to top-level chat endpoint)
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    const calledUrls = [];
    const degraded = await recommendContext(
      {
        ...cfg,
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        recommender: {
          ...cfg.recommender,
          apiUrl: "http://127.0.0.1:3425/v1/systemone",
          model: "gemini-decision-2",
        },
      },
      {
        prompt: "valgrind sing-box",
        mode: "auto",
        fetchImpl: async (url) => {
          calledUrls.push(String(url));
          return { ok: false, status: 503, text: async () => "temporarily unavailable" };
        },
      },
    );
    assert.ok(calledUrls.every((u) => u.endsWith("/v1/systemone")), `unexpected chat endpoint call: ${calledUrls.join(", ")}`);
    assert.equal(degraded.mode, "heuristic");
    assert.equal(degraded.fallback, true);
    assert.match(degraded.fallbackReason, /Decision API HTTP 503/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // 5. callChatScore uses compact token budget without asking for summary/reason
  let capturedPayload = null;
  const chatRes = await callChatScore(
    {
      prompt: "valgrind",
      candidates: [{ idx: 0, source: "alma", text: "valgrind --leak-check=full" }],
      maxSelected: 3,
      language: "zh",
    },
    {
      apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
      model: "deepseek-flash",
      fetchImpl: async (_url, opts) => {
        capturedPayload = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ scores: [{ idx: 0, score: 0.95 }] }) } }],
            }),
        };
      },
    },
  );
  assert.ok(capturedPayload.max_tokens <= 320, `expected slim max_tokens <= 320, got ${capturedPayload.max_tokens}`);
  assert.match(capturedPayload.messages[0].content, /不要输出 summary 或 reason/);
  assert.deepEqual(chatRes.scores, [{ idx: 0, score: 0.95 }]);
  assert.equal(chatRes.protocol, "chat-score");

  // 6. Custom adapter contract
  const customRes = await scoreCandidates(
    { prompt: "q", candidates: [{ idx: 0, text: "a" }, { idx: 1, text: "b" }], maxSelected: 1 },
    { adapter: async () => [{ idx: 1, score: 0.77 }, { idx: 0, score: 0.22 }] },
  );
  assert.equal(customRes.protocol, "custom");
  assert.deepEqual(customRes.scores, [{ idx: 1, score: 0.77 }]);
});

test("recommendContext includes global explicit memories in CWD recall even with 3+ local sessions, while strict project filter excludes them", async () => {
  const { root, cfg } = makeFixture();
  try {
    const cwd = "/work/mature-repo";
    const otherProject = "/work/other-repo";
    const now = Date.now();

    // Seed 3+ matching local sessions in the active workspace so retrieveCandidates takes the early return
    const sessions = [];
    const messages = [];
    for (let i = 1; i <= 4; i += 1) {
      const tsMs = now - i * 60_000;
      const sessionId = `claude:mature-sess-${i}`;
      sessions.push({
        id: sessionId,
        source: "claude",
        title: `Workspace session ${i}`,
        project: cwd,
        created_at_ms: tsMs,
        updated_at_ms: tsMs,
      });
      messages.push({
        id: `m-mature-${i}`,
        session_id: sessionId,
        turn_index: 0,
        source: "claude",
        role: "user",
        content: `Session ${i} notes on nixos deploy pipeline`,
        created_at_ms: tsMs,
      });
    }
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, { sessions, messages });
    });

    const store = createStoreApi(cfg);
    const globalMem = store.saveExplicit({
      content: "Global pinned rule: always verify nixos deploy rollback checklist before switching generations",
      category: "rule",
      project: null,
    });
    const otherMem = store.saveExplicit({
      content: "Other repo pinned rule: nixos deploy rollback uses separate staging flake",
      category: "rule",
      project: otherProject,
    });

    // Spy on store.search to verify CWD recall performs only 1 search call (no extra round-trip)
    let searchCallCount = 0;
    const spiedStore = {
      ...store,
      search: (opts) => {
        searchCallCount += 1;
        return store.search(opts);
      },
    };

    // 1. CWD recall in heuristic mode returns global explicit memory alongside local hits in a single search pass
    const heurCwd = await recommendContext(cfg, {
      prompt: "nixos deploy rollback",
      cwd,
      mode: "heuristic",
      limit: 3,
      store: spiedStore,
    });
    assert.equal(searchCallCount, 1, "CWD recall with 3+ local sessions should not issue extra search round-trips");
    assert.ok(
      heurCwd.memories.some((m) => m.session_id === `explicit:${globalMem.id}`),
      "heuristic CWD recall should include matching global explicit memory",
    );
    assert.equal(
      heurCwd.memories.some((m) => m.session_id === `explicit:${otherMem.id}`),
      false,
      "heuristic CWD recall should omit unrelated project explicit memory",
    );

    // 2. CWD recall in raw mode also returns global explicit memory (ranked via RRF_EXPLICIT_WEIGHT)
    searchCallCount = 0;
    const rawCwd = await recommendContext(cfg, {
      prompt: "nixos deploy rollback",
      cwd,
      mode: "raw",
      limit: 3,
      store: spiedStore,
    });
    assert.equal(searchCallCount, 1, "raw CWD recall with 3+ local sessions should only run 1 search call");
    assert.ok(
      rawCwd.memories.some((m) => m.session_id === `explicit:${globalMem.id}`),
      "raw CWD recall should include matching global explicit memory",
    );
    assert.equal(
      rawCwd.memories.some((m) => m.session_id === `explicit:${otherMem.id}`),
      false,
      "raw CWD recall should omit unrelated project explicit memory",
    );

    // 3. CWD recall via read worker (useReadWorker: true) also returns global explicit memory
    const workerCwd = await recommendContext(cfg, {
      prompt: "nixos deploy rollback",
      cwd,
      mode: "raw",
      limit: 3,
      store,
      useReadWorker: true,
    });
    assert.ok(
      workerCwd.memories.some((m) => m.session_id === `explicit:${globalMem.id}`),
      "worker CWD recall should include matching global explicit memory",
    );

    // 4. Strict explicit project filter excludes global explicit memories in both heuristic and raw modes
    const heurProject = await recommendContext(cfg, {
      prompt: "nixos deploy rollback",
      project: cwd,
      mode: "heuristic",
      limit: 5,
      store,
    });
    assert.equal(
      heurProject.memories.some((m) => m.session_id === `explicit:${globalMem.id}`),
      false,
      "strict project filter in heuristic mode must exclude global explicit memories",
    );

    const rawProject = await recommendContext(cfg, {
      prompt: "nixos deploy rollback",
      project: cwd,
      mode: "raw",
      limit: 5,
      store,
    });
    assert.equal(
      rawProject.memories.some((m) => m.session_id === `explicit:${globalMem.id}`),
      false,
      "strict project filter in raw mode must exclude global explicit memories",
    );
  } finally {
    await shutdownReadWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommendContext prevents a chatty 25-turn session from starving other sessions in heuristic and LLM modes while keeping raw mode uncapped", async () => {
  const { root, cfg } = makeFixture();
  try {
    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    const sessions = [
      { id: "alma:chatty-loop", source: "alma", title: "Long ECONNRESET Debug", project: "/repo/net", created_at_ms: baseMs, updated_at_ms: baseMs + 30_000 },
      { id: "alma:fix-a", source: "alma", title: "Earlier ECONNRESET Fix A", project: "/repo/net", created_at_ms: baseMs - 86_400_000, updated_at_ms: baseMs - 86_400_000 },
      { id: "alma:fix-b", source: "alma", title: "Earlier ECONNRESET Fix B", project: "/repo/net", created_at_ms: baseMs - 172_800_000, updated_at_ms: baseMs - 172_800_000 },
    ];
    const messages = [];
    for (let i = 0; i < 25; i += 1) {
      messages.push({
        id: `m-chatty-${i}`,
        session_id: "alma:chatty-loop",
        source: "alma",
        role: "user",
        content: `econnreset proxy econnreset proxy retry attempt ${i}`,
        created_at_ms: baseMs + i * 1000,
      });
    }
    messages.push(
      {
        id: "m-fix-a",
        session_id: "alma:fix-a",
        source: "alma",
        role: "assistant",
        content: "Solved econnreset proxy error by enabling HTTP keepalive pooling",
        created_at_ms: baseMs - 86_400_000,
      },
      {
        id: "m-fix-b",
        session_id: "alma:fix-b",
        source: "alma",
        role: "assistant",
        content: "Avoided econnreset proxy disconnect by raising idle socket timeout",
        created_at_ms: baseMs - 172_800_000,
      },
    );

    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, { sessions, messages });
    });

    // 1. Heuristic mode surfaces all 3 distinct sessions
    const heurRes = await recommendContext(cfg, {
      prompt: "econnreset proxy",
      mode: "heuristic",
      limit: 3,
      explicit: true,
    });
    assert.equal(heurRes.mode, "heuristic");
    assert.equal(heurRes.memories.length, 3);
    assert.deepEqual(
      new Set(heurRes.memories.map((m) => m.session_id)),
      new Set(["alma:chatty-loop", "alma:fix-a", "alma:fix-b"]),
    );

    // 2. LLM manifest path receives all 3 distinct sessions in candidate manifest
    let seenCandidates = [];
    const llmRes = await recommendContext(cfg, {
      prompt: "econnreset proxy",
      mode: "llm",
      limit: 3,
      explicit: true,
      decisionAdapter: async ({ candidates }) => {
        seenCandidates = candidates;
        return candidates.map((c, idx) => ({ idx: c.idx, score: 0.9 - idx * 0.05 }));
      },
    });
    assert.equal(llmRes.mode, "llm");
    assert.equal(seenCandidates.length, 3, `expected 3 distinct session candidates in LLM manifest, got ${seenCandidates.length}`);
    assert.deepEqual(
      new Set(llmRes.memories.map((m) => m.session_id)),
      new Set(["alma:chatty-loop", "alma:fix-a", "alma:fix-b"]),
    );

    // 3. Raw mode leaves per-session capping disabled and returns multiple turns from the chatty session
    const rawRes = await recommendContext(cfg, {
      prompt: "econnreset proxy",
      mode: "raw",
      limit: 5,
      explicit: true,
    });
    assert.equal(rawRes.mode, "raw");
    assert.equal(rawRes.memories.length, 5);
    const chattyCount = rawRes.memories.filter((m) => m.session_id === "alma:chatty-loop").length;
    assert.ok(chattyCount >= 2, `expected raw mode to return multiple turns from chatty session, got ${chattyCount}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommendContext scores one-hit FTS5 + deduplicated INDEX.md in a single pass without reading MEMORY.md", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    fs.mkdirSync(path.dirname(cfg.indexMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "# Memory\nDo not read during recommendContext\n", "utf8");
    fs.writeFileSync(
      cfg.indexMdPath,
      [
        "- [2026-12-29 | alma | alma:t1] 代理内存泄露排查复现命令",
        "- [2026-12-29 | antigravity | agy:conv] 记忆模块接入本地网关",
      ].join("\n") + "\n",
      "utf8",
    );

    const readPaths = [];
    const origReadFileSync = fs.readFileSync;
    const readSpy = mock.method(fs, "readFileSync", (...args) => {
      readPaths.push(String(args[0]));
      return origReadFileSync(...args);
    });

    try {
      let adapterCalls = 0;
      let capturedCandidates = [];
      const res = await recommendContext(cfg, {
        prompt: "valgrind",
        mode: "auto",
        decisionAdapter: async ({ candidates }) => {
          adapterCalls += 1;
          capturedCandidates = candidates;
          // Rank the L1 INDEX.md candidate (idx 1) above the FTS5 hit (idx 0)
          return [
            { idx: 0, score: 0.81 },
            { idx: 1, score: 0.93 },
          ];
        },
      });

      assert.equal(adapterCalls, 1, "one-hit query must issue at most one scoreCandidates call");
      assert.equal(capturedCandidates.length, 2, "duplicate alma:t1 entry from INDEX.md must be excluded");
      assert.equal(capturedCandidates[1].title, "agy:conv");
      assert.equal(res.mode, "llm");
      assert.equal(res.l1Fallback, true);
      assert.equal(res.candidateCount, 2);
      assert.equal(res.memories.length, 2);
      assert.equal(res.memories[0].session_id, "agy:conv-1", "score order must be preserved");
      assert.equal(res.memories[1].session_id, "alma:t1");

      const indexReads = readPaths.filter((p) => p === cfg.indexMdPath).length;
      const memoryReads = readPaths.filter((p) => p === cfg.memoryMdPath).length;
      assert.equal(indexReads, 1, `expected INDEX.md to be read once, got ${indexReads}`);
      assert.equal(memoryReads, 0, `expected MEMORY.md not to be read, got ${memoryReads}`);
    } finally {
      readSpy.mock.restore();
    }

    // Project filter must still filter out resolved L1 entries from other projects
    let projectAdapterCalls = 0;
    const filteredRes = await recommendContext(cfg, {
      prompt: "valgrind",
      project: "/work/dotfiles",
      mode: "llm",
      decisionAdapter: async ({ candidates }) => {
        projectAdapterCalls += 1;
        return candidates.map((c) => ({ idx: c.idx, score: 0.9 }));
      },
    });
    assert.equal(projectAdapterCalls, 1);
    assert.ok(filteredRes.memories.every((m) => m.session_id === "alma:t1"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommendContext matches single-RTT latency on one-hit queries and enforces one timeoutMs budget in auto mode", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    fs.mkdirSync(path.dirname(cfg.indexMdPath), { recursive: true });
    fs.writeFileSync(
      cfg.indexMdPath,
      [
        "- [2026-12-29 | alma | alma:t1] 代理内存泄露排查复现命令",
        "- [2026-12-29 | antigravity | agy:conv] 记忆模块接入本地网关",
      ].join("\n") + "\n",
      "utf8",
    );

    const decisionCfg = {
      ...cfg,
      recommender: {
        ...cfg.recommender,
        apiUrl: "http://127.0.0.1:3425/v1/systemone",
        model: "gemini-decision-2",
        l1FallbackThreshold: 2,
      },
    };

    const makeDelayedFetch = (delayMs) => {
      let calls = 0;
      const fetchImpl = async (_url, opts) => {
        calls += 1;
        const body = JSON.parse(opts.body);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const answers = {};
        for (const key of Object.keys(body.questions || {})) {
          answers[key] = { type: "noul", noul: 0.9, confidence: 0.9 };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ answers, model: "gemini-decision-2" }),
        };
      };
      return { fetchImpl, getCalls: () => calls };
    };

    // 1. Simulated 300ms RTT: one-hit latency matches zero-hit latency (~300ms, not ~600ms)
    const zeroStub = makeDelayedFetch(300);
    const t0Zero = Date.now();
    const zeroRes = await recommendContext(decisionCfg, {
      prompt: "怎么定位网络组件 OOM",
      mode: "auto",
      fetchImpl: zeroStub.fetchImpl,
    });
    const zeroElapsedMs = Date.now() - t0Zero;

    const oneStub = makeDelayedFetch(300);
    const t0One = Date.now();
    const oneRes = await recommendContext(decisionCfg, {
      prompt: "valgrind",
      mode: "auto",
      fetchImpl: oneStub.fetchImpl,
    });
    const oneElapsedMs = Date.now() - t0One;

    assert.equal(zeroStub.getCalls(), 1);
    assert.equal(oneStub.getCalls(), 1);
    assert.equal(zeroRes.l1Fallback, true);
    assert.equal(oneRes.l1Fallback, true);
    assert.ok(oneElapsedMs < 550, `expected single-RTT one-hit latency < 550ms, got ${oneElapsedMs}ms`);
    assert.ok(
      Math.abs(oneElapsedMs - zeroElapsedMs) < 200,
      `expected one-hit (${oneElapsedMs}ms) to match zero-hit (${zeroElapsedMs}ms) latency`,
    );

    // 2. Unresponsive endpoint with timeoutMs=500 in auto mode returns in ~500ms (never ~1000ms)
    let hangCalls = 0;
    const hangingFetch = (_url, opts) => {
      hangCalls += 1;
      return new Promise((_resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(opts.signal.reason || new Error("aborted"));
          return;
        }
        // Keep the event loop ref'd like a real open socket until AbortSignal.timeout fires.
        const keepAlive = setTimeout(() => {}, 10_000);
        opts?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(keepAlive);
            reject(opts.signal.reason || new Error("aborted"));
          },
          { once: true },
        );
      });
    };

    const t0Hang = Date.now();
    const hangRes = await recommendContext(decisionCfg, {
      prompt: "valgrind",
      mode: "auto",
      timeoutMs: 500,
      fetchImpl: hangingFetch,
    });
    const hangElapsedMs = Date.now() - t0Hang;

    assert.equal(hangCalls, 1, "timeout fallback must not trigger a second scoreCandidates call");
    assert.ok(hangElapsedMs >= 450 && hangElapsedMs < 850, `expected ~500ms timeout budget, got ${hangElapsedMs}ms`);
    assert.equal(hangRes.mode, "heuristic");
    assert.equal(hangRes.fallback, true);
    assert.equal(hangRes.memories.length, 1);
    assert.equal(hangRes.memories[0].session_id, "alma:t1");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recommendContext resolves multiple short-ID L1 picks concurrently with a single cached sessions(limit=100) scan", async () => {
  const { root, cfg } = makeFixture();
  try {
    fs.mkdirSync(path.dirname(cfg.indexMdPath), { recursive: true });
    fs.writeFileSync(
      cfg.indexMdPath,
      [
        "- [2026-12-29 | antigravity | agy:shortA] Alpha gateway notes",
        "- [2026-12-29 | antigravity | agy:shortB] Beta deployment notes",
      ].join("\n") + "\n",
      "utf8",
    );

    const sessionsById = new Map([
      [
        "agy:shortA-full-1111",
        {
          session: {
            id: "agy:shortA-full-1111",
            title: "Alpha Session",
            project: "/work/alpha",
            source: "antigravity",
          },
          messages: [
            {
              id: "m-alpha-1",
              role: "assistant",
              content: "Alpha gateway setup complete",
              turn_index: 1,
              created_at: "2026-12-29T10:00:00.000Z",
            },
          ],
        },
      ],
      [
        "agy:shortB-full-2222",
        {
          session: {
            id: "agy:shortB-full-2222",
            title: "Beta Session",
            project: "/work/beta",
            source: "antigravity",
          },
          messages: [
            {
              id: "m-beta-1",
              role: "assistant",
              content: "Beta deployment checklist",
              turn_index: 1,
              created_at: "2026-12-29T11:00:00.000Z",
            },
          ],
        },
      ],
    ]);

    const runWithStore = async (useReadWorker) => {
      let sessionsCalls = 0;
      let inFlightTurns = 0;
      let maxConcurrentTurns = 0;

      const lookupTurns = async (sid) => {
        inFlightTurns += 1;
        if (inFlightTurns > maxConcurrentTurns) maxConcurrentTurns = inFlightTurns;
        await new Promise((resolve) => setTimeout(resolve, 40));
        inFlightTurns -= 1;
        return sessionsById.get(sid) || { session: null, messages: [] };
      };

      const lookupSessions = async (opts) => {
        assert.equal(opts.limit, 100);
        sessionsCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return [
          { id: "agy:shortA-full-1111" },
          { id: "agy:shortB-full-2222" },
        ];
      };

      const mockStore = {
        search: () => [],
        searchAsync: async () => [],
        turns: lookupTurns,
        turnsAsync: lookupTurns,
        sessions: lookupSessions,
        sessionsAsync: lookupSessions,
      };

      const res = await recommendContext(cfg, {
        prompt: "completely unrelated semantic prompt",
        mode: "llm",
        store: mockStore,
        useReadWorker,
        decisionAdapter: async ({ candidates }) => {
          assert.equal(candidates.length, 2);
          return [
            { idx: 1, score: 0.94 },
            { idx: 0, score: 0.82 },
          ];
        },
      });

      assert.equal(sessionsCalls, 1, `expected 1 sessions(limit=100) scan (useReadWorker=${useReadWorker}), got ${sessionsCalls}`);
      assert.ok(maxConcurrentTurns >= 2, `expected concurrent L1 turns resolution, maxConcurrentTurns=${maxConcurrentTurns}`);
      assert.equal(res.l1Fallback, true);
      assert.equal(res.candidateCount, 2);
      assert.equal(res.memories.length, 2);
      assert.equal(res.memories[0].session_id, "agy:shortB-full-2222", "must preserve score order");
      assert.equal(res.memories[1].session_id, "agy:shortA-full-1111");
    };

    await runWithStore(true);
    await runWithStore(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
