import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import { callDreamingLlm, formatTranscriptForDreaming } from "../src/dreaming.mjs";
import { stripSystemWrappers } from "../src/message-clean.mjs";
import { buildRecentConversations } from "../src/recent.mjs";
import { recommendContext } from "../src/recommender.mjs";
import { compileRedactor, normalizeAutoRedactConfig, redactSecrets } from "../src/redact.mjs";
import {
  createStoreApi,
  editExplicitMemory,
  ingestBatch,
  saveExplicitMemory,
  withArchiveDb,
} from "../src/store.mjs";
import { redactSecret } from "../src/utils.mjs";
import { makeFixture, withEnv } from "./helpers.mjs";

// Build synthetic test fixtures dynamically so no real credentials appear in source.
const SYNTHETIC = {
  awsAccessKey: `AKIA${"1A2B3C4D5E6F7G8H"}`,
  awsSecretKey: `aws_secret_access_key = "${"AbCdEf0123456789+/".repeat(2)}AbCd"`,
  githubPat: `ghp_${"aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2"}`,
  githubFineGrained: `github_pat_${"11AAAAAA0".repeat(4)}`,
  openaiLegacy: `sk-${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
  openaiProj: `sk-proj-${"AbCdEf0123456789_-".repeat(2)}`,
  anthropicKey: `sk-ant-api03-${"AbCdEf0123456789_-".repeat(2)}`,
  stripeLive: `sk_live_${"1234567890abcdef12345678"}`,
  stripeWebhook: `whsec_${"abcdef0123456789abcdef0123456789"}`,
  slackToken: `xoxb-${"123456789012"}-${"1234567890123"}-${"AbCdEfGhIjKlMnOpQrStUvWx"}`,
  slackWebhook: `https://hooks.slack.com/services/T00000000/B00000000/${"XXXXXXXXXXXXXXXXXXXXXXXX"}`,
  discordWebhook: `https://discord.com/api/webhooks/123456789012345678/${"aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3aB4cD"}`,
  discordBot: `MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.${"mNoPqRsTuVwXyZ0123456789_-abc"}`,
  jwt: `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ.${"SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"}`,
  pemBlock: [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAtTestSyntheticKeyMaterialOnlyNotRealKeyData1234567890",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n"),
  urlCreds: "postgres://deploy_user:SuperSecretPass99!@db.example.internal:5432/app",
  googleKey: `AIza${"SyDummySyntheticKey0123456789abcdef"}`,
  npmToken: `npm_${"aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2"}`,
  gitlabPat: `glpat-${"AbCdEfGhIjKlMnOpQrStUvWx"}`,
};

test("redactSecrets redacts all built-in vendor patterns inline with typed placeholders", () => {
  const cases = [
    ["aws_access_key", `AWS key ${SYNTHETIC.awsAccessKey} used`, '<redacted type="aws_access_key"/>'],
    ["aws_secret_key", SYNTHETIC.awsSecretKey, '<redacted type="aws_secret_key"/>'],
    ["github_pat", `token=${SYNTHETIC.githubPat}`, '<redacted type="github_pat"/>'],
    ["github_fine_grained_pat", `token=${SYNTHETIC.githubFineGrained}`, '<redacted type="github_fine_grained_pat"/>'],
    ["openai_api_key (legacy)", `OPENAI=${SYNTHETIC.openaiLegacy}`, '<redacted type="openai_api_key"/>'],
    ["openai_api_key (proj)", `OPENAI=${SYNTHETIC.openaiProj}`, '<redacted type="openai_api_key"/>'],
    ["anthropic_api_key", `ANTHROPIC=${SYNTHETIC.anthropicKey}`, '<redacted type="anthropic_api_key"/>'],
    ["stripe_secret_key", `STRIPE=${SYNTHETIC.stripeLive}`, '<redacted type="stripe_secret_key"/>'],
    ["stripe_webhook_secret", `WH=${SYNTHETIC.stripeWebhook}`, '<redacted type="stripe_webhook_secret"/>'],
    ["slack_token", `SLACK=${SYNTHETIC.slackToken}`, '<redacted type="slack_token"/>'],
    ["slack_webhook", `HOOK=${SYNTHETIC.slackWebhook}`, '<redacted type="slack_webhook"/>'],
    ["discord_webhook", `DISCORD=${SYNTHETIC.discordWebhook}`, '<redacted type="discord_webhook"/>'],
    ["discord_bot_token", `BOT=${SYNTHETIC.discordBot}`, '<redacted type="discord_bot_token"/>'],
    ["jwt", `JWT=${SYNTHETIC.jwt}`, '<redacted type="jwt"/>'],
    ["pem_private_key", `Key:\n${SYNTHETIC.pemBlock}\nEnd`, '<redacted type="pem_private_key"/>'],
    ["url_credentials", `Connect to ${SYNTHETIC.urlCreds}`, 'postgres://<redacted type="url_credentials"/>@db.example.internal:5432/app'],
    ["google_api_key", `GOOGLE=${SYNTHETIC.googleKey}`, '<redacted type="google_api_key"/>'],
    ["npm_token", `NPM=${SYNTHETIC.npmToken}`, '<redacted type="npm_token"/>'],
    ["gitlab_pat", `GITLAB=${SYNTHETIC.gitlabPat}`, '<redacted type="gitlab_pat"/>'],
  ];

  for (const [label, input, expectedSubstring] of cases) {
    const out = redactSecrets(input);
    assert.ok(out.includes(expectedSubstring), `${label}: expected ${expectedSubstring}, got ${out}`);
    // Idempotency check
    assert.equal(redactSecrets(out), out, `${label}: redaction must be idempotent`);
  }

  // Verify Anthropic key is not misclassified as OpenAI
  const anthOut = redactSecrets(SYNTHETIC.anthropicKey);
  assert.equal(anthOut, '<redacted type="anthropic_api_key"/>');
});

test("redactSecrets keeps opt-in generic patterns off by default and enables them with includeGeneric", () => {
  const sample = [
    "Authorization: Bearer abcdef0123456789ABCDEF",
    "Authorization: Basic dXNlcjpzZWNyZXRwYXNz",
    'password="mySecretPassword123"',
    "api_token=tok_9876543210abcdef",
  ].join("\n");

  const defaultOut = redactSecrets(sample);
  assert.equal(defaultOut, sample, "generic patterns must not trigger when includeGeneric is false");

  const genericOut = redactSecrets(sample, { enabled: true, includeGeneric: true });
  assert.ok(genericOut.includes('Bearer <redacted type="bearer"/>'));
  assert.ok(genericOut.includes('Basic <redacted type="basic_auth"/>'));
  assert.ok(genericOut.includes('password="<redacted type="password"/>"'));
  assert.ok(genericOut.includes('api_token=<redacted type="token"/>'));
  assert.equal(redactSecrets(genericOut, { enabled: true, includeGeneric: true }), genericOut);
});

test("redactSecrets supports disabledPatterns and customPatterns", () => {
  const text = `gh=${SYNTHETIC.githubPat} corp=ACME_SECRET_9876543210123456`;

  const disabledOut = redactSecrets(text, {
    enabled: true,
    disabledPatterns: ["github_pat"],
    customPatterns: [{ id: "acme_secret", pattern: "ACME_SECRET_[0-9]{16}" }],
  });
  assert.ok(disabledOut.includes(SYNTHETIC.githubPat), "disabled github_pat should remain unredacted");
  assert.ok(disabledOut.includes('<redacted type="acme_secret"/>'), "custom pattern should be redacted");

  const stringRuleOut = redactSecrets(text, {
    enabled: true,
    customPatterns: ["ACME_SECRET_[0-9]{16}"],
  });
  assert.ok(stringRuleOut.includes('<redacted type="github_pat"/>'));
  assert.ok(stringRuleOut.includes('<redacted type="custom_1"/>'));
});

test("redactSecrets avoids false positives on normal developer text", () => {
  const benignFixtures = [
    "https://example.com/api/v1/users?page=2&limit=50",
    "git@github.com:lynimbus/agent-memory.git",
    "Commit cfc64dd1234567890abcdef1234567890abcdef0 merged into main",
    "UUID 550e8400-e29b-41d4-a716-446655440000 and session agy:12345678",
    "const sk = 'short'; // sk-not-a-key and version 1.2.3.4",
    "File path /Users/dev/work/project/src/redact.mjs with <redacted type=\"jwt\"/> already masked",
  ];

  for (const fixture of benignFixtures) {
    assert.equal(redactSecrets(fixture), fixture, `false positive on: ${fixture}`);
  }
});

test("loadConfig validates privacy.autoRedact.customPatterns and emits clear configWarnings", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-redact-cfg-"));
  const cfgPath = path.join(root, "config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        privacy: {
          autoRedact: {
            enabled: true,
            includeGeneric: true,
            disabledPatterns: ["jwt", "jwt", "  "],
            customPatterns: [
              { id: "corp_token", pattern: "CORP_[A-Z0-9]{12}" },
              { id: "empty_rule", pattern: "   " },
              { id: "bad_syntax", pattern: "[unclosed" },
              { id: "zero_len", pattern: "a*" },
              { id: "bad_flags", pattern: "FOO_[0-9]+", flags: "z" },
            ],
          },
        },
      }),
    );

    const cfg = withEnv({}, () => loadConfig({ configPath: cfgPath }));
    assert.equal(cfg.privacy.autoRedact.enabled, true);
    assert.equal(cfg.privacy.autoRedact.includeGeneric, true);
    assert.deepEqual(cfg.privacy.autoRedact.disabledPatterns, ["jwt"]);
    assert.deepEqual(cfg.privacy.autoRedact.customPatterns, [
      { id: "corp_token", pattern: "CORP_[A-Z0-9]{12}", flags: "" },
    ]);

    const redactWarnings = cfg.configWarnings.filter((w) => w.code === "invalid_redact_pattern");
    assert.equal(redactWarnings.length, 4, `expected 4 invalid pattern warnings, got ${JSON.stringify(redactWarnings)}`);
    assert.ok(redactWarnings.some((w) => w.message.includes("non-empty")));
    assert.ok(redactWarnings.some((w) => w.message.includes("compile regex")));
    assert.ok(redactWarnings.some((w) => w.message.includes("empty strings")));
    assert.ok(redactWarnings.some((w) => w.message.includes("unsupported regex flag")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ingestBatch redacts secrets in messages and messages_fts, and respects autoRedact.enabled=false while keeping stripPrivateTags", () => {
  const { root, cfg } = makeFixture();
  try {
    const nowIso = "2026-12-29T10:00:00.000Z";
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(
        db,
        {
          sessions: [
            {
              id: "alma:s-redact",
              source: "alma",
              title: `Debug ${SYNTHETIC.githubPat}`,
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          messages: [
            {
              id: "alma:m1",
              session_id: "alma:s-redact",
              source: "alma",
              role: "user",
              content: `Deployed with ${SYNTHETIC.awsAccessKey} and ${SYNTHETIC.openaiProj} and ${SYNTHETIC.urlCreds}`,
              created_at: nowIso,
            },
            {
              id: "alma:m2",
              session_id: "alma:s-redact",
              source: "alma",
              role: "assistant",
              content: `Loaded key:\n${SYNTHETIC.pemBlock}\nJWT: ${SYNTHETIC.jwt}`,
              created_at: nowIso,
            },
          ],
        },
        { stripPrivateTags: true, autoRedact: cfg.privacy.autoRedact },
      );

      const sess = db.prepare("SELECT title FROM sessions WHERE id = ?").get("alma:s-redact");
      assert.ok(!sess.title.includes(SYNTHETIC.githubPat));
      assert.ok(sess.title.includes('<redacted type="github_pat"/>'));

      const m1 = db.prepare("SELECT content, search_text FROM messages WHERE id = ?").get("alma:m1");
      assert.ok(!m1.content.includes(SYNTHETIC.awsAccessKey));
      assert.ok(!m1.content.includes(SYNTHETIC.openaiProj));
      assert.ok(!m1.content.includes("SuperSecretPass99!"));
      assert.ok(m1.content.includes('<redacted type="aws_access_key"/>'));
      assert.ok(m1.content.includes('<redacted type="openai_api_key"/>'));
      assert.ok(m1.content.includes('<redacted type="url_credentials"/>'));
      assert.ok(!m1.search_text.includes(SYNTHETIC.awsAccessKey));

      const ftsRow = db.prepare("SELECT search_text FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id = ?)").get("alma:m1");
      assert.ok(!ftsRow.search_text.includes(SYNTHETIC.awsAccessKey));

      const m2 = db.prepare("SELECT content FROM messages WHERE id = ?").get("alma:m2");
      assert.ok(!m2.content.includes("MIIEowIBAAKCAQEAt"));
      assert.ok(!m2.content.includes(SYNTHETIC.jwt));
      assert.ok(m2.content.includes('<redacted type="pem_private_key"/>'));
      assert.ok(m2.content.includes('<redacted type="jwt"/>'));

      // Disable autoRedact while keeping stripPrivateTags active
      ingestBatch(
        db,
        {
          sessions: [
            {
              id: "alma:s-disabled",
              source: "alma",
              title: "Disabled AutoRedact",
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          messages: [
            {
              id: "alma:m3",
              session_id: "alma:s-disabled",
              source: "alma",
              role: "user",
              content: `Keep ${SYNTHETIC.githubPat} <private>HIDDEN_BLOCK</private>`,
              created_at: nowIso,
            },
          ],
        },
        { stripPrivateTags: true, autoRedact: { enabled: false } },
      );

      const m3 = db.prepare("SELECT content FROM messages WHERE id = ?").get("alma:m3");
      assert.ok(m3.content.includes(SYNTHETIC.githubPat), "secret should remain when autoRedact.enabled is false");
      assert.ok(!m3.content.includes("HIDDEN_BLOCK"), "stripPrivateTags must stay active when autoRedact is disabled");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("saveExplicitMemory and editExplicitMemory redact secrets across content, category, and project in DB and FTS", () => {
  const { root, cfg } = makeFixture();
  try {
    const store = createStoreApi(cfg);
    const saved = store.saveExplicit({
      content: `Use ${SYNTHETIC.stripeLive} for staging`,
      category: `ops-${SYNTHETIC.awsAccessKey}`,
      project: `proj-${SYNTHETIC.githubPat}`,
    });

    assert.ok(!saved.content.includes(SYNTHETIC.stripeLive));
    assert.ok(saved.content.includes('<redacted type="stripe_secret_key"/>'));
    assert.ok(!saved.category.includes(SYNTHETIC.awsAccessKey));
    assert.ok(saved.category.includes('<redacted type="aws_access_key"/>'));
    assert.ok(!saved.project.includes(SYNTHETIC.githubPat));
    assert.ok(saved.project.includes('<redacted type="github_pat"/>'));

    const edited = store.editExplicit({
      id: saved.id,
      content: `Rotated to ${SYNTHETIC.anthropicKey}`,
      category: `cat-${SYNTHETIC.slackToken}`,
      project: `repo-${SYNTHETIC.openaiProj}`,
    });
    assert.ok(!edited.content.includes(SYNTHETIC.anthropicKey));
    assert.ok(edited.content.includes('<redacted type="anthropic_api_key"/>'));
    assert.ok(!edited.category.includes(SYNTHETIC.slackToken));
    assert.ok(edited.category.includes('<redacted type="slack_token"/>'));
    assert.ok(!edited.project.includes(SYNTHETIC.openaiProj));
    assert.ok(edited.project.includes('<redacted type="openai_api_key"/>'));

    withArchiveDb(cfg.archiveDbPath, (db) => {
      const fts = db.prepare("SELECT content, category, project, search_text FROM explicit_memories_fts WHERE memory_id = ?").get(saved.id);
      assert.ok(!fts.content.includes(SYNTHETIC.anthropicKey));
      assert.ok(!fts.category.includes(SYNTHETIC.slackToken));
      assert.ok(!fts.project.includes(SYNTHETIC.openaiProj));
      assert.ok(!fts.search_text.includes(SYNTHETIC.anthropicKey));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("safety pass redacts unredacted inputs in formatTranscriptForDreaming, callDreamingLlm, recommendContext, and buildRecentConversations", async () => {
  const { root, cfg } = makeFixture();
  try {
    const nowIso = "2026-12-29T10:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    // Insert pre-existing unredacted record directly (bypassing ingestion redaction)
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(
        db,
        {
          sessions: [
            {
              id: "claude:legacy-1",
              source: "claude",
              title: `Legacy ${SYNTHETIC.githubPat}`,
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          messages: [
            {
              id: "claude:legacy-m1",
              session_id: "claude:legacy-1",
              source: "claude",
              role: "user",
              content: `Investigate deploy failure with ${SYNTHETIC.awsAccessKey} and ${SYNTHETIC.urlCreds}`,
              created_at: nowIso,
            },
          ],
        },
        { stripPrivateTags: true, autoRedact: { enabled: false }, alreadyCleaned: true },
      );
    });

    // 1. formatTranscriptForDreaming
    const formatted = formatTranscriptForDreaming(
      [
        {
          session_id: "claude:legacy-1",
          session_title: `Legacy ${SYNTHETIC.githubPat}`,
          source: "claude",
          role: "user",
          content: `Investigate deploy failure with ${SYNTHETIC.awsAccessKey}`,
          created_at: nowIso,
          created_at_ms: nowMs,
        },
      ],
      { autoRedact: cfg.privacy.autoRedact },
    );
    assert.ok(!formatted.transcript.includes(SYNTHETIC.githubPat));
    assert.ok(!formatted.transcript.includes(SYNTHETIC.awsAccessKey));
    assert.ok(formatted.transcript.includes('<redacted type="aws_access_key"/>'));

    // 2. callDreamingLlm
    let capturedDreamBody = "";
    await callDreamingLlm(
      {
        memoryMd: `Old note ${SYNTHETIC.stripeLive}`,
        indexMd: `- [2026-12-29 | claude | legacy-1] ${SYNTHETIC.openaiProj}`,
        transcript: `Unredacted ${SYNTHETIC.jwt}`,
        explicitMemories: [{ id: "mem_1", content: `Secret ${SYNTHETIC.anthropicKey}`, category: null, project: null }],
        forgottenMemories: [],
        nowIso,
        maxMemoryChars: 2000,
        maxIndexChars: 1600,
        autoRedact: cfg.privacy.autoRedact,
      },
      {
        apiUrl: "https://mock.local/v1/chat/completions",
        apiKey: "dummy-key",
        model: "gpt-4o-mini",
        fetchImpl: async (_url, init) => {
          capturedDreamBody = String(init?.body || "");
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      memory_md: "# Memory\n- clean",
                      index_md: "# Index\n- clean",
                      summary: "ok",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    assert.ok(!capturedDreamBody.includes(SYNTHETIC.stripeLive));
    assert.ok(!capturedDreamBody.includes(SYNTHETIC.openaiProj));
    assert.ok(!capturedDreamBody.includes(SYNTHETIC.jwt));
    assert.ok(!capturedDreamBody.includes(SYNTHETIC.anthropicKey));
    assert.ok(capturedDreamBody.includes("redacted"));

    // 3. recommendContext
    let capturedRecBody = "";
    await recommendContext(
      { ...cfg, apiKey: "dummy-key", apiUrl: "https://mock.local/v1/chat/completions" },
      {
        prompt: `How do I fix deploy failure with ${SYNTHETIC.slackToken}?`,
        mode: "llm",
        explicit: true,
        fetchImpl: async (_url, init) => {
          capturedRecBody = String(init?.body || "");
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ selected: [{ idx: 0, score: 0.9 }] }) } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    assert.ok(!capturedRecBody.includes(SYNTHETIC.slackToken));
    assert.ok(!capturedRecBody.includes(SYNTHETIC.awsAccessKey));
    assert.ok(!capturedRecBody.includes("SuperSecretPass99!"));
    assert.ok(capturedRecBody.includes("redacted"));

    // 4. buildRecentConversations
    const recent = buildRecentConversations(cfg);
    assert.ok(!recent.markdown.includes(SYNTHETIC.awsAccessKey));
    assert.ok(!recent.markdown.includes(SYNTHETIC.githubPat));
    assert.ok(!recent.markdown.includes("SuperSecretPass99!"));
    assert.ok(recent.markdown.includes('<redacted type="aws_access_key"/>'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("redactSecrets stays well under 5 ms per typical message turn and preserves utils.redactSecret", () => {
  const typicalTurn = `User asked about deploying the service.\n` +
    `Checked logs: ${"normal log line without secrets ".repeat(40)}\n` +
    `Found key ${SYNTHETIC.githubPat} and ${SYNTHETIC.urlCreds}\n` +
    `Stack trace: ${"at fn (/app/src/index.mjs:42:10) ".repeat(20)}`;

  // Warm up JIT / cache
  const redactor = compileRedactor();
  redactor.redact(typicalTurn);

  const iterations = 200;
  const start = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    redactSecrets(typicalTurn);
  }
  const avgMs = (performance.now() - start) / iterations;
  assert.ok(avgMs < 5, `expected < 5 ms per turn, got ${avgMs.toFixed(3)} ms`);

  // Adversarial long input must complete quickly without catastrophic backtracking
  const adversarial = `${"sk-".repeat(2000)} ${"-----BEGIN PRIVATE KEY-----".repeat(50)} ${"https://".repeat(500)}`;
  const advStart = performance.now();
  redactSecrets(adversarial);
  const advElapsed = performance.now() - advStart;
  assert.ok(advElapsed < 100, `adversarial input took too long: ${advElapsed.toFixed(2)} ms`);

  // Preserve existing redactSecret(text, apiKey) behavior in src/utils.mjs
  assert.equal(
    redactSecret("Bearer my+secret/key and my%2Bsecret%2Fkey", "my+secret/key"),
    "Bearer [REDACTED] and [REDACTED]",
  );
  // stripSystemWrappers strips wrappers and redacts secrets together
  const wrapped = `<USER_REQUEST>Use ${SYNTHETIC.awsAccessKey} <private>secret</private></USER_REQUEST>`;
  assert.equal(
    stripSystemWrappers(wrapped, { source: "antigravity", role: "user" }),
    'Use <redacted type="aws_access_key"/>',
  );
});
