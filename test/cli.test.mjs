import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  COMMAND_HANDLERS,
  formatOutput,
  runArchiveCommand,
  runDreamCommand,
  runForgetCommand,
  runListCommand,
  runRecentCommand,
  runRememberCommand,
  runSyncCommand,
} from "../bin/agent-memory.mjs";
import {
  CLI_VERSION,
  COMMAND_ORDER,
  COMMAND_REGISTRY,
  parseCliArgs,
} from "../src/cli.mjs";
import { collectAll } from "../src/collectors.mjs";
import { loadConfig } from "../src/config.mjs";
import { formatConfigTty, formatConfigView } from "../src/doctor.mjs";
import { SERVER_INFO } from "../src/mcp.mjs";
import { SQL_LIMITS, createStoreApi } from "../src/store.mjs";
import { KNOWN_TARGETS } from "../src/targets.mjs";
import { canonicalSessionKey, makeTempDir, withLock } from "../src/utils.mjs";
import { makeFixture } from "./helpers.mjs";

test("canonicalSessionKey deduplicates agy and obelisk antigravity-cli IDs", () => {
  assert.equal(
    canonicalSessionKey("agy:ef0676a9-9dbf-4e96-a367-7992c507f7d3"),
    canonicalSessionKey("antigravity-cli:ef0676a9-9dbf-4e96-a367-7992c507f7d3"),
  );
});

test("CLI bin/agent-memory.mjs serves status JSON and preserves unknown command error contract", () => {
  const { root, cfg } = makeFixture();
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );

    const cliPath = path.resolve("bin/agent-memory.mjs");
    const stdout = execFileSync(process.execPath, [cliPath, "status", "--config", cfgPath], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.dataDir, cfg.dataDir);
    assert.equal(typeof parsed.l0MemoryChars, "number");
    assert.equal(typeof parsed.l2, "object");

    let failed = false;
    try {
      execFileSync(process.execPath, [cliPath, "nonexistent-cmd", "--config", cfgPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      failed = true;
      assert.equal(err.status, 1);
      assert.match(
        err.stderr,
        /^agent-memory: Unknown command: nonexistent-cmd\. Use: sync \| archive \| recent \| dream \| recommend \| search \| sessions \| turns \| sql \| inject \| install-targets \| uninstall-targets \| status \| show \| history \| diff \| rollback \| remember \| edit \| forget \| unforget \| list \| config \| doctor \| backup \| restore \| serve\n$/,
      );
    }
    assert.equal(failed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI sql handler routes through sqlAsync, enforces restrictions, and times out slow queries", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);

    const rows = await COMMAND_HANDLERS.sql({
      cfg,
      positional: ["SELECT COUNT(*) AS c FROM messages"],
      flags: {},
    });
    assert.ok(Array.isArray(rows) && rows.length === 1);
    assert.ok(Number(rows[0].c) >= 1);

    await assert.rejects(
      () =>
        COMMAND_HANDLERS.sql({
          cfg,
          positional: ["WITH c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x < 10) SELECT count(*) AS n FROM c"],
          flags: {},
        }),
      /recursive cte/i,
    );

    await assert.rejects(
      () =>
        COMMAND_HANDLERS.sql({
          cfg,
          positional: ["SELECT length(printf('%.*c', 1000000, 'a')) AS len"],
          flags: {},
        }),
      /not allowed/i,
    );

    await assert.rejects(
      () =>
        COMMAND_HANDLERS.sql({
          cfg,
          positional: ["SELECT length(format('%.*c', 1000000, 'a')) AS len"],
          flags: {},
        }),
      /not allowed/i,
    );

    // Seed a table large enough that a 4-way cross-join exceeds SQL_LIMITS.timeoutMs (2000ms)
    const db = new DatabaseSync(cfg.archiveDbPath);
    db.exec("CREATE TABLE cli_spin (id INTEGER PRIMARY KEY)");
    const ins = db.prepare("INSERT INTO cli_spin VALUES (?)");
    for (let i = 1; i <= 200; i += 1) {
      ins.run(i);
    }
    db.close();

    await assert.rejects(
      () =>
        COMMAND_HANDLERS.sql({
          cfg,
          positional: ["SELECT COUNT(*) AS total FROM cli_spin a, cli_spin b, cli_spin c, cli_spin d"],
          flags: {},
        }),
      /timed out/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatOutput and CLI status render plain-language labels in TTY mode while preserving JSON in piped and --json modes", () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );
    const cliPath = path.resolve("bin/agent-memory.mjs");

    // 1. Piped stdout (non-TTY) preserves exact JSON contract
    const pipedOut = execFileSync(process.execPath, [cliPath, "status", "--config", cfgPath], {
      encoding: "utf8",
    });
    const statusData = JSON.parse(pipedOut);
    assert.equal(typeof statusData.l0MemoryChars, "number");
    assert.equal(typeof statusData.l1IndexChars, "number");
    assert.equal(typeof statusData.l2, "object");

    // 2. --json flag preserves exact JSON contract even when isTTY is true
    const explicitJsonOut = execFileSync(
      process.execPath,
      [cliPath, "status", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(explicitJsonOut), statusData);
    assert.deepEqual(
      JSON.parse(formatOutput("status", statusData, { isTTY: true, json: true })),
      statusData,
    );

    // 3. TTY mode prints plain-language labels without internal keys
    const ttyStatus = formatOutput("status", statusData, { isTTY: true, json: false });
    assert.match(ttyStatus, /Agent Memory Status/);
    assert.match(ttyStatus, /Core memory \(MEMORY\.md\):/);
    assert.match(ttyStatus, /Topic index \(INDEX\.md\):/);
    assert.match(ttyStatus, /Archive database:/);
    assert.match(ttyStatus, /Local archive:/);
    assert.doesNotMatch(ttyStatus, /\bl0MemoryChars\b/);
    assert.doesNotMatch(ttyStatus, /\bl1IndexChars\b/);
    assert.doesNotMatch(ttyStatus, /\bl2\b/);
    assert.doesNotMatch(ttyStatus, /\[object Object\]/);

    // 4. Rollback dry-run TTY summary is readable and human-friendly
    const ttyRollbackPreview = formatOutput(
      "rollback",
      {
        dryRun: true,
        ref: "HEAD~1",
        commit: { hash: "abcdef1234567", shortHash: "abcdef1", date: "2026-12-23T00:00:00Z", subject: "v1" },
        memory: {
          changed: true,
          files: {
            "MEMORY.md": { changed: true, currentChars: 120, targetChars: 100, charDelta: -20, addedLines: 2, removedLines: 3 },
            "INDEX.md": { changed: false, currentChars: 50, targetChars: 50, charDelta: 0, addedLines: 0, removedLines: 0 },
          },
        },
        targets: [{ target: "pi", path: "/tmp/AGENTS.md", action: "update" }],
      },
      { isTTY: true, json: false },
    );
    assert.match(ttyRollbackPreview, /Rollback preview \(dry-run/);
    assert.match(ttyRollbackPreview, /abcdef1/);
    assert.match(ttyRollbackPreview, /MEMORY\.md: update \(\+2\/-3 lines/);
    assert.match(ttyRollbackPreview, /pi: update \(\/tmp\/AGENTS\.md\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI declarative registry supports --help, -h, help, <command> --help, help <command>, and --version/-V without running status or loading config", () => {
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cleanEnv = {
    ...process.env,
    AGENT_MEMORY_CONFIG: "/nonexistent/agent-memory-should-not-load.json",
  };

  // Registry sanity: CLI_VERSION matches SERVER_INFO.version and COMMAND_ORDER matches COMMAND_REGISTRY keys
  assert.equal(CLI_VERSION, SERVER_INFO.version);
  assert.deepEqual([...COMMAND_ORDER].sort(), Object.keys(COMMAND_REGISTRY).sort());

  // 1. Top-level help via --help, -h, and help
  for (const args of [["--help"], ["-h"], ["help"], ["help", "help"]]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(res.status, 0, `expected exit 0 for ${args.join(" ")}, stderr: ${res.stderr}`);
    assert.ok(!res.stderr.includes("agent-memory:"), `unexpected CLI stderr: ${res.stderr}`);
    assert.match(res.stdout, /^Usage: agent-memory \[options\] \[command\] \[args\]/m);
    for (const cmdName of COMMAND_ORDER) {
      assert.ok(
        res.stdout.includes(`  ${cmdName}`),
        `expected top-level help (${args.join(" ")}) to include command '${cmdName}'`,
      );
    }
    assert.ok(res.stdout.includes("--config <path>"));
    assert.ok(res.stdout.includes("--language <lang>"));
    assert.ok(res.stdout.includes("--json"));
    assert.ok(res.stdout.includes("-h, --help"));
    assert.ok(res.stdout.includes("-V, --version"));
  }

  // 2. Per-command help via <cmd> --help, <cmd> -h, and help <cmd>
  for (const args of [
    ["search", "--help"],
    ["search", "-h"],
    ["help", "search"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(res.status, 0, `expected exit 0 for ${args.join(" ")}, stderr: ${res.stderr}`);
    assert.ok(!res.stderr.includes("agent-memory:"), `unexpected CLI stderr: ${res.stderr}`);
    assert.match(res.stdout, /^Usage: agent-memory search \[options\] \[query\.\.\.\]/m);
    assert.ok(res.stdout.includes("--query <text>"));
    assert.ok(res.stdout.includes("--limit <n>"));
    assert.ok(res.stdout.includes("default: 15"));
    assert.ok(res.stdout.includes("--project <name>"));
  }

  // Unknown command help fails with exit 1
  for (const args of [
    ["help", "no-such-command"],
    ["no-such-command", "--help"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Unknown command: no-such-command/);
  }

  // 3. Version via --version and -V
  for (const args of [["--version"], ["-V"]]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(res.status, 0, `expected exit 0 for ${args.join(" ")}, stderr: ${res.stderr}`);
    assert.ok(!res.stderr.includes("agent-memory:"), `unexpected CLI stderr: ${res.stderr}`);
    assert.equal(res.stdout, `agent-memory ${SERVER_INFO.version}\n`);
  }
});

test("CLI parseArgs supports --flag=value, boolean flag before subcommand, global flags before/after subcommand, bare status default, and strict validation", () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");

  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );

    // Seed two explicit memories matching "alpha" so search --limit=1 can be verified end-to-end
    const r1 = spawnSync(
      process.execPath,
      [cliPath, "--config", cfgPath, "remember", "alpha first note about nix"],
      { encoding: "utf8" },
    );
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = spawnSync(
      process.execPath,
      [cliPath, "remember", "alpha second note about sqlite", `--config=${cfgPath}`],
      { encoding: "utf8" },
    );
    assert.equal(r2.status, 0, r2.stderr);

    // 1. Bare `agent-memory` (no args) defaults to status using AGENT_MEMORY_CONFIG
    const bareRes = spawnSync(process.execPath, [cliPath], {
      encoding: "utf8",
      env: { ...process.env, AGENT_MEMORY_CONFIG: cfgPath },
    });
    assert.equal(bareRes.status, 0, bareRes.stderr);
    const bareStatus = JSON.parse(bareRes.stdout);
    assert.equal(bareStatus.dataDir, cfg.dataDir);
    assert.equal(bareStatus.configPath, cfgPath);

    // 2. --flag=value passes limit: 1 and query "alpha" without dropping the query
    const searchEqRes = spawnSync(
      process.execPath,
      [cliPath, "search", "--limit=1", "alpha", `--config=${cfgPath}`],
      { encoding: "utf8" },
    );
    assert.equal(searchEqRes.status, 0, searchEqRes.stderr);
    const searchEqHits = JSON.parse(searchEqRes.stdout);
    assert.equal(searchEqHits.length, 1);
    assert.match(searchEqHits[0].snippet || searchEqHits[0].content || "", /alpha/i);

    // 3. Global flags before and after subcommand without swallowing positionals
    const globalBeforeRes = spawnSync(
      process.execPath,
      [cliPath, "--config", cfgPath, "--json", "search", "alpha"],
      { encoding: "utf8" },
    );
    assert.equal(globalBeforeRes.status, 0, globalBeforeRes.stderr);
    const globalBeforeHits = JSON.parse(globalBeforeRes.stdout);
    assert.equal(globalBeforeHits.length, 2);

    const globalAfterRes = spawnSync(
      process.execPath,
      [cliPath, "search", "alpha", "--config", cfgPath, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(globalAfterRes.status, 0, globalAfterRes.stderr);
    assert.equal(JSON.parse(globalAfterRes.stdout).length, 2);

    // 4. Boolean flag before subcommand (`--dry-run sync`) runs sync in dry-run instead of status
    const drySyncRes = spawnSync(
      process.execPath,
      [cliPath, "--dry-run", "sync", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(drySyncRes.status, 0, drySyncRes.stderr);
    const drySync = JSON.parse(drySyncRes.stdout);
    assert.ok(Object.hasOwn(drySync, "archive"), "expected sync output with archive key");
    assert.ok(Object.hasOwn(drySync, "dream"), "expected sync output with dream key");
    assert.equal(drySync.recent, null);
    assert.equal(drySync.inject, null);

    // 5. Strict validation rejects unknown flags with exit 1
    const unknownFlagRes = spawnSync(
      process.execPath,
      [cliPath, "search", "--typo-flag", "alpha", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(unknownFlagRes.status, 1);
    assert.match(unknownFlagRes.stderr, /Unknown option '--typo-flag'/);

    // Command-mismatched flag (valid on search, invalid on status) rejected with exit 1
    const mismatchedFlagRes = spawnSync(
      process.execPath,
      [cliPath, "status", "--limit", "5", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(mismatchedFlagRes.status, 1);
    assert.match(mismatchedFlagRes.stderr, /Unknown option '--limit'/);

    // 6. Strict validation rejects invalid numeric flags with exit 1
    for (const args of [
      ["search", "--limit", "abc", "alpha", "--config", cfgPath],
      ["search", "--limit=NaN", "alpha", "--config", cfgPath],
      ["search", "--limit=", "alpha", "--config", cfgPath],
      ["dream", "--hours", "not-a-number", "--config", cfgPath],
      ["turns", "s1", "--offset", "Infinity", "--config", cfgPath],
    ]) {
      const res = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
      assert.equal(res.status, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, /Invalid value for --/);
    }

    // 7. Strict validation rejects missing flag values and swallowed known flags
    for (const [args, pattern] of [
      [["search", "alpha", "--limit"], /requires a value/],
      [["search", "--limit", "--json", "alpha", "--config", cfgPath], /requires a value/],
      [["status", "--config"], /--config requires a file path/],
      [["status", "--config", "--json"], /--config requires a file path/],
      [["status", "--config="], /--config requires a file path/],
      [["status", "--language"], /--language requires a non-empty language code/],
      [["status", "--language", "--json"], /--language requires a non-empty language code/],
      [["status", "--language="], /--language requires a non-empty language code/],
    ]) {
      const res = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
      assert.equal(res.status, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, pattern);
    }

    // 8. Unit checks on parseCliArgs for zero numeric values (e.g., --offset=0, --before 0)
    const parsedZero = parseCliArgs(["turns", "sess-1", "--before", "0", "--offset=0"]);
    assert.equal(parsedZero.action, "run");
    assert.equal(parsedZero.cmd, "turns");
    assert.deepEqual(parsedZero.positional, ["sess-1"]);
    assert.equal(parsedZero.flags.before, 0);
    assert.equal(parsedZero.flags.offset, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI --language flag overrides config language and modules/home-manager.nix exposes language option", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-i18n-cli-"));
  try {
    const cliPath = path.resolve("bin/agent-memory.mjs");
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: path.join(root, "state"),
        language: "zh",
        sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
      }),
      "utf8",
    );

    const enStatus = spawnSync(process.execPath, [cliPath, "status", "--config", cfgPath, "--language", "en-US", "--json"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_MEMORY_LANGUAGE: "" },
    });
    assert.equal(enStatus.status, 0, enStatus.stderr);
    assert.equal(JSON.parse(enStatus.stdout).language, "en");

    const jaStatus = spawnSync(process.execPath, [cliPath, "status", "--config", cfgPath, "--language", "ja", "--json"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_MEMORY_LANGUAGE: "" },
    });
    assert.equal(jaStatus.status, 0, jaStatus.stderr);
    assert.equal(JSON.parse(jaStatus.stdout).language, "ja");

    const missingVal = spawnSync(process.execPath, [cliPath, "status", "--config", cfgPath, "--language"], {
      encoding: "utf8",
    });
    assert.equal(missingVal.status, 1);
    assert.match(missingVal.stderr, /--language requires a non-empty language code/);

    const hmNixPath = path.resolve("modules/home-manager.nix");
    if (fs.existsSync(hmNixPath)) {
      const hmNix = fs.readFileSync(hmNixPath, "utf8");
      assert.match(hmNix, /language\s*=\s*cfg\.language;/);
      assert.match(hmNix, /language\s*=\s*lib\.mkOption\s*\{[\s\S]*default\s*=\s*"zh";/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI config subcommand outputs effective resolved config while strictly redacting raw API keys", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-config-cmd-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");

  try {
    const dataDir = path.join(root, "state");
    const cfgPath = path.join(root, "config.json");
    const keyFile = path.join(root, "secret.key");
    const secretFromFile = "sk-file-secret-value-xyz-111";
    const secretFromEnv = "sk-env-secret-value-abc-222";
    const secretFromConfig = "sk-cfg-secret-value-def-333";

    fs.writeFileSync(keyFile, `${secretFromFile}\n`);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        apiUrl: "https://example.invalid/v1/chat/completions",
        apiKey: secretFromConfig,
        apiKeyFile: keyFile,
        language: "en",
        dreaming: { model: "custom-dream-model" },
        recommender: { model: "custom-rec-model" },
        extraTypoKey: true,
      }),
    );

    const baseEnv = { ...process.env };
    delete baseEnv.AGENT_MEMORY_API_KEY;
    delete baseEnv.AGENT_MEMORY_API_KEY_FILE;
    delete baseEnv.OPENAI_API_KEY;
    delete baseEnv.AGENT_MEMORY_CONFIG;
    delete baseEnv.AGENT_MEMORY_LANGUAGE;

    // 1. Secret in config.json apiKey is redacted; all targets including claude/codex/cursor are preserved
    const res1 = spawnSync(process.execPath, [cliPath, "config", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: baseEnv,
    });
    assert.equal(res1.status, 0);
    assert.ok(!res1.stdout.includes(secretFromConfig), "config stdout must not leak config apiKey");
    assert.ok(!res1.stderr.includes(secretFromConfig), "config stderr must not leak config apiKey");
    const parsed1 = JSON.parse(res1.stdout);
    assert.equal(parsed1.apiKey, undefined);
    assert.equal(parsed1.apiKeyConfigured, true);
    assert.equal(parsed1.apiKeySource, "config:apiKey");
    assert.equal(parsed1.dataDir, dataDir);
    assert.equal(parsed1.configPath, cfgPath);
    assert.equal(parsed1.configLoaded, true);
    assert.equal(parsed1.language, "en");
    assert.equal(parsed1.dreaming.model, "custom-dream-model");
    assert.equal(parsed1.recommender.model, "custom-rec-model");
    assert.ok(parsed1.targets.claude, "config view must preserve claude target");
    assert.ok(parsed1.targets.codex, "config view must preserve codex target");
    assert.ok(parsed1.targets.cursor, "config view must preserve cursor target");
    assert.equal(parsed1.warnings.length, 1);
    assert.equal(parsed1.warnings[0].path, "extraTypoKey");

    // 2. Secret in AGENT_MEMORY_API_KEY env var is redacted and --language override is reflected
    const res2 = spawnSync(process.execPath, [cliPath, "config", "--config", cfgPath, "--language", "ja"], {
      encoding: "utf8",
      env: { ...baseEnv, AGENT_MEMORY_API_KEY: secretFromEnv },
    });
    assert.equal(res2.status, 0);
    assert.ok(!res2.stdout.includes(secretFromEnv));
    assert.ok(!res2.stderr.includes(secretFromEnv));
    const parsed2 = JSON.parse(res2.stdout);
    assert.equal(parsed2.apiKeyConfigured, true);
    assert.equal(parsed2.apiKeySource, "env:AGENT_MEMORY_API_KEY");
    assert.equal(parsed2.language, "ja");

    // 3. Secret in apiKeyFile is redacted when apiKey is omitted from config.json
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        apiKeyFile: keyFile,
      }),
    );
    const res3 = spawnSync(process.execPath, [cliPath, "config", "--config", cfgPath], {
      encoding: "utf8",
      env: baseEnv,
    });
    assert.equal(res3.status, 0);
    assert.ok(!res3.stdout.includes(secretFromFile));
    const parsed3 = JSON.parse(res3.stdout);
    assert.equal(parsed3.apiKeyConfigured, true);
    assert.equal(parsed3.apiKeySource, "config:apiKeyFile");
    assert.equal(parsed3.apiKeyFile, keyFile);

    // 4. TTY formatter renders readable sections (including new targets and language) without leaking secrets
    const cfgObj = loadConfig({ configPath: cfgPath, apiKey: "sk-direct-override-secret" });
    const view = formatConfigView(cfgObj);
    const ttyText = formatOutput("config", view, { isTTY: true, json: false });
    assert.equal(ttyText, formatConfigTty(view));
    assert.match(ttyText, /Agent Memory Effective Configuration/);
    assert.match(ttyText, /API key:\s+configured \(override\)/);
    assert.match(ttyText, /claude:/);
    assert.match(ttyText, /codex:/);
    assert.match(ttyText, /cursor:/);
    assert.ok(!ttyText.includes("sk-direct-override-secret"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatOutput formats search, sessions, turns, recommend, and sql for TTY while preserving exact JSON in non-TTY and --json modes", () => {
  // 1. search
  const searchHits = [
    {
      id: "msg-101",
      session_id: "sess-abc",
      turn_index: 4,
      source: "claude-code",
      role: "assistant",
      content: "Line one of answer\nLine two of answer\r\nLine three",
      created_at: "2026-12-20T14:30:00.000Z",
      session_title: "Refactor auth middleware",
      project: "/repo/webapp",
    },
    {
      id: "mem-42",
      session_id: "explicit:mem-42",
      turn_index: 0,
      source: "explicit",
      role: "explicit",
      content: "Always run migrations before deploying",
      created_at: "2026-12-21T09:00:00Z",
      session_title: "Pinned Memory (ops)",
      project: "/repo/webapp",
      category: "ops",
      explicit: true,
    },
  ];
  const ttySearch = formatOutput("search", searchHits, { isTTY: true, json: false });
  assert.match(ttySearch, /Search results \(2 matches\)/);
  assert.match(ttySearch, /claude-code \| 2026-12-20 14:30 \| assistant/);
  assert.match(ttySearch, /Refactor auth middleware/);
  assert.match(ttySearch, /Session: sess-abc/);
  assert.match(ttySearch, /Project: \/repo\/webapp/);
  assert.match(ttySearch, /Category: ops/);
  assert.match(ttySearch, /Line one of answer\n\s+Line two of answer\n\s+Line three/);
  assert.doesNotMatch(ttySearch, /\\n/);
  assert.doesNotMatch(ttySearch, /\[object Object\]/);
  assert.equal(formatOutput("search", [], { isTTY: true, json: false }), "No matching memories or messages found.\n");
  assert.doesNotMatch(formatOutput("search", [{}], { isTTY: true, json: false }), /\[object Object\]/);
  assert.equal(formatOutput("search", searchHits, { isTTY: false, json: false }), `${JSON.stringify(searchHits, null, 2)}\n`);
  assert.equal(formatOutput("search", searchHits, { isTTY: true, json: true }), `${JSON.stringify(searchHits, null, 2)}\n`);

  // 2. sessions
  const sessionRows = [
    {
      id: "sess-1",
      source: "codex",
      title: "Fix SQLite WAL locking",
      project: "/repo/agent-memory",
      updated_at: "2026-12-22T18:45:00Z",
      message_count: 12,
    },
    {
      id: "sess-2",
      source: "cursor",
      title: "",
      project: null,
      updated_at: "2026-12-21T08:00:00Z",
      message_count: 0,
    },
  ];
  const ttySessions = formatOutput("sessions", sessionRows, { isTTY: true, json: false });
  assert.match(ttySessions, /Sessions \(2\)/);
  assert.match(ttySessions, /sess-1/);
  assert.match(ttySessions, /codex \| 2026-12-22 18:45 \| 12 msgs \| project:\/repo\/agent-memory/);
  assert.match(ttySessions, /Fix SQLite WAL locking/);
  assert.match(ttySessions, /sess-2.*0 msgs.*\(untitled\)/);
  assert.doesNotMatch(ttySessions, /\[object Object\]/);
  assert.equal(formatOutput("sessions", [], { isTTY: true, json: false }), "No sessions found.\n");
  assert.equal(formatOutput("sessions", sessionRows, { isTTY: false, json: false }), `${JSON.stringify(sessionRows, null, 2)}\n`);
  assert.equal(formatOutput("sessions", sessionRows, { isTTY: true, json: true }), `${JSON.stringify(sessionRows, null, 2)}\n`);

  // 3. turns
  const turnsData = {
    session: {
      id: "sess-1",
      source: "claude-code",
      title: "Debug FTS5 tokenizer",
      project: "/repo/agent-memory",
    },
    messages: [
      {
        id: "m-1",
        turn_index: 1,
        role: "user",
        content: "Why does hyphenated search fail?\nHere is an example: foo-bar",
        created_at: "2026-12-22T10:00:00Z",
      },
      {
        id: "m-2",
        turn_index: 2,
        role: "assistant",
        content: "FTS5 treats hyphen as NOT unless quoted.\nWrap the token in double quotes.",
        created_at: "2026-12-22T10:01:00Z",
      },
    ],
    anchor_found: true,
    anchor_id: "m-2",
    total_messages: 10,
    has_more: true,
  };
  const ttyTurns = formatOutput("turns", turnsData, { isTTY: true, json: false });
  assert.match(ttyTurns, /Session: Debug FTS5 tokenizer/);
  assert.match(ttyTurns, /ID: sess-1 \| Source: claude-code \| Project: \/repo\/agent-memory/);
  assert.match(ttyTurns, /Messages: showing 2 of 10/);
  assert.match(ttyTurns, /Anchor: m-2/);
  assert.match(ttyTurns, /\[#1\] USER/);
  assert.match(ttyTurns, /\[#2\] ASSISTANT .* \[ANCHOR\]/);
  assert.match(ttyTurns, /Why does hyphenated search fail\?\n\s+Here is an example: foo-bar/);
  assert.match(ttyTurns, /More turns available/);
  assert.doesNotMatch(ttyTurns, /\\n/);
  assert.doesNotMatch(ttyTurns, /\[object Object\]/);

  const turnsAnchorMissing = {
    session: { id: "sess-1", source: "claude-code", title: "Debug FTS5 tokenizer" },
    messages: [],
    anchor_found: false,
    anchor_id: "m-999",
    total_messages: 10,
    has_more: true,
  };
  const ttyTurnsAnchorMissing = formatOutput("turns", turnsAnchorMissing, { isTTY: true, json: false });
  assert.match(ttyTurnsAnchorMissing, /Anchor message m-999 was not found in this session\./);

  assert.equal(formatOutput("turns", null, { isTTY: true, json: false }), "Session not found.\n");
  assert.equal(formatOutput("turns", null, { isTTY: false, json: false }), "null\n");
  assert.equal(formatOutput("turns", turnsData, { isTTY: false, json: false }), `${JSON.stringify(turnsData, null, 2)}\n`);
  assert.equal(formatOutput("turns", turnsData, { isTTY: true, json: true }), `${JSON.stringify(turnsData, null, 2)}\n`);

  // 4. recommend
  const recommendData = {
    memories: [
      {
        id: "cand-1",
        content: "[claude-code | 2026-12-20 | Deploy checklist] Run smoke tests\nVerify rollback script (session=sess-9)",
        source: "claude-code",
        session_id: "sess-9",
        message_id: "m-9",
        timestamp: "2026-12-20T12:00:00Z",
        score: 0.92,
        reason: "Directly matches deployment checklist query",
      },
    ],
    rendered: "Recalled:\n- ...",
    mode: "heuristic",
    fallback: true,
    fallbackReason: "llm timeout",
    candidateCount: 8,
    warnings: ["Obelisk DB unavailable"],
  };
  const ttyRecommend = formatOutput("recommend", recommendData, { isTTY: true, json: false });
  assert.match(ttyRecommend, /Recommended Memories/);
  assert.match(ttyRecommend, /Mode: heuristic \| Candidates: 8 \| Selected: 1/);
  assert.match(ttyRecommend, /Fallback: yes \(llm timeout\)/);
  assert.match(ttyRecommend, /Warnings:\n\s+- Obelisk DB unavailable/);
  assert.match(ttyRecommend, /claude-code \| 2026-12-20 12:00 \| score=0\.92 \| session=sess-9/);
  assert.match(ttyRecommend, /Reason: Directly matches deployment checklist query/);
  assert.match(ttyRecommend, /Run smoke tests\n\s+Verify rollback script/);
  assert.doesNotMatch(ttyRecommend, /\\n/);
  assert.doesNotMatch(ttyRecommend, /\[object Object\]/);

  const skippedRecommend = {
    memories: [],
    rendered: "",
    mode: "skipped",
    skipReason: "low_information",
    fallback: false,
    candidateCount: 0,
  };
  const ttySkippedRecommend = formatOutput("recommend", skippedRecommend, { isTTY: true, json: false });
  assert.match(ttySkippedRecommend, /Skipped: low_information/);
  assert.match(ttySkippedRecommend, /No recommended memories found\./);
  assert.equal(formatOutput("recommend", recommendData, { isTTY: false, json: false }), `${JSON.stringify(recommendData, null, 2)}\n`);
  assert.equal(formatOutput("recommend", recommendData, { isTTY: true, json: true }), `${JSON.stringify(recommendData, null, 2)}\n`);

  // 5. sql
  const sqlRows = [
    { id: 1, title: "First row", note: null, count: 0, active: false },
    { id: 2, title: "Second row", note: "Line A\nLine B", meta: { nested: true } },
  ];
  const ttySql = formatOutput("sql", sqlRows, { isTTY: true, json: false });
  assert.match(ttySql, /SQL Results \(2 rows\)/);
  assert.match(ttySql, /Row 1:/);
  assert.match(ttySql, /note: NULL/);
  assert.match(ttySql, /count: 0/);
  assert.match(ttySql, /active: false/);
  assert.match(ttySql, /Row 2:/);
  assert.match(ttySql, /note:\n\s+Line A\n\s+Line B/);
  assert.match(ttySql, /meta: \{"nested":true\}/);
  assert.doesNotMatch(ttySql, /\\n/);
  assert.doesNotMatch(ttySql, /\[object Object\]/);
  assert.equal(formatOutput("sql", [], { isTTY: true, json: false }), "Query returned 0 rows.\n");
  assert.equal(formatOutput("sql", sqlRows, { isTTY: false, json: false }), `${JSON.stringify(sqlRows, null, 2)}\n`);
  assert.equal(formatOutput("sql", sqlRows, { isTTY: true, json: true }), `${JSON.stringify(sqlRows, null, 2)}\n`);
});

test("formatOutput has an explicit TTY formatter case for every command in COMMAND_ORDER", () => {
  const cliSource = fs.readFileSync(path.resolve("bin/agent-memory.mjs"), "utf8");
  const formatOutputBlock = cliSource.slice(
    cliSource.indexOf("export function formatOutput"),
    cliSource.indexOf("function optBool"),
  );

  const samplePayloads = {
    sync: { archive: {}, recent: { sessionCount: 1, changed: false }, dream: { skipped: true, reason: "up to date" } },
    archive: { archive: {} },
    recent: { recent: { sessionCount: 2, changed: true } },
    dream: { dream: { skipped: true, reason: "no new messages" } },
    recommend: { memories: [], rendered: "", mode: "heuristic", fallback: false, candidateCount: 0 },
    search: [],
    sessions: [],
    turns: null,
    sql: [],
    inject: { results: {} },
    "install-targets": { markers: {} },
    "uninstall-targets": { markers: {} },
    status: { dataDir: "/tmp/data", apiUrl: "http://localhost", dreamingModel: "m", recommenderModel: "m" },
    show: { target: "memory", file: "MEMORY.md", path: "/tmp/MEMORY.md", exists: true, disabled: false, chars: 5, lines: 1, content: "hello" },
    history: [],
    diff: { mode: "commit", fromRef: "aaa1111", toRef: "bbb2222", commit: { shortHash: "bbb2222", subject: "update" }, changed: true, files: {}, diff: "@@ -1 +1 @@\n-old\n+new" },
    rollback: { git: { committed: false, head: "abc1234" }, injected: { results: {} } },
    remember: { id: "mem-1", memory: { content: "hello" } },
    edit: { id: "mem-1", memory: { content: "updated" } },
    forget: { count: 1, ids: ["mem-1"] },
    unforget: { count: 1, ids: ["mem-1"] },
    list: { count: 0, memories: [] },
    config: {
      configPath: "/tmp/config.json",
      configLoaded: false,
      configDir: "/tmp",
      dataDir: "/tmp/data",
      apiUrl: "http://localhost",
      apiKeyConfigured: false,
      apiKeySource: "none",
      sources: {},
      targets: {},
      warnings: [],
    },
    doctor: { ok: true, checks: [], summary: { pass: 0, warn: 0, fail: 0 } },
    backup: { action: "status", backupDir: "/tmp/backups", snapshotCount: 0, totalBytes: 0, preRestoreCount: 0 },
    restore: { snapshotId: "snap-1", restored: { archiveSqlite: true, gitHistory: false }, inject: true },
    serve: { url: "http://127.0.0.1:3777", host: "127.0.0.1", port: 3777, dataDir: "/tmp/data" },
  };

  for (const cmd of COMMAND_ORDER) {
    assert.ok(
      formatOutputBlock.includes(`case "${cmd}":`),
      `formatOutput switch must have an explicit case for "${cmd}"`,
    );
    assert.ok(
      Object.prototype.hasOwnProperty.call(samplePayloads, cmd),
      `samplePayloads in test must include "${cmd}"`,
    );

    const payload = samplePayloads[cmd];
    const expectedJson = `${JSON.stringify(payload, null, 2)}\n`;
    const ttyOut = formatOutput(cmd, payload, { isTTY: true, json: false });
    assert.notEqual(ttyOut, expectedJson, `TTY output for "${cmd}" must not fall through to raw JSON`);
    assert.doesNotMatch(ttyOut, /\[object Object\]/, `TTY output for "${cmd}" must not contain [object Object]`);
    assert.equal(formatOutput(cmd, payload, { isTTY: false, json: false }), expectedJson);
    assert.equal(formatOutput(cmd, payload, { isTTY: true, json: true }), expectedJson);
  }
});

test("Shared target flag validation and accurate help text across install-targets, inject, and uninstall-targets", () => {
  const cliPath = path.resolve(process.cwd(), "bin/agent-memory.mjs");
  const root = makeTempDir("agent-memory-flag-validation-");
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ dataDir: path.join(root, "state") }));

    const commands = ["install-targets", "inject", "uninstall-targets"];

    // 1. Unknown target name produces identical error across all 3 commands
    const unknownErrors = commands.map((cmd) => {
      const res = spawnSync(
        process.execPath,
        [cliPath, cmd, "--config", cfgPath, "--target", "bogus-client"],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 1, `${cmd} should exit 1 on unknown target`);
      return res.stderr.trim();
    });
    assert.match(unknownErrors[0], /Unknown target "bogus-client"/);
    assert.equal(unknownErrors[1], unknownErrors[0]);
    assert.equal(unknownErrors[2], unknownErrors[0]);

    // 2. Empty --target value produces identical error across all 3 commands
    const emptyErrors = commands.map((cmd) => {
      const res = spawnSync(
        process.execPath,
        [cliPath, cmd, "--config", cfgPath, "--target", ""],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 1, `${cmd} should exit 1 on empty --target`);
      return res.stderr.trim();
    });
    assert.match(emptyErrors[0], /--target requires a target name/);
    assert.equal(emptyErrors[1], emptyErrors[0]);
    assert.equal(emptyErrors[2], emptyErrors[0]);

    // 3. install-targets --help accurately describes MCP/Pi extension setup without claiming to write memory markers
    const installHelp = spawnSync(process.execPath, [cliPath, "install-targets", "--help"], { encoding: "utf8" });
    assert.equal(installHelp.status, 0);
    assert.match(installHelp.stdout, /Register MCP servers and install the Pi extension/);
    assert.match(installHelp.stdout, /agent-memory inject/);
    assert.doesNotMatch(installHelp.stdout, /Install MCP, extension, and memory markers/);

    // 4. inject --help and uninstall-targets --help document symmetric flags
    const injectHelp = spawnSync(process.execPath, [cliPath, "inject", "--help"], { encoding: "utf8" });
    assert.equal(injectHelp.status, 0);
    assert.match(injectHelp.stdout, /--target/);
    assert.match(injectHelp.stdout, /--detect/);

    const uninstallHelp = spawnSync(process.execPath, [cliPath, "uninstall-targets", "--help"], { encoding: "utf8" });
    assert.equal(uninstallHelp.status, 0);
    assert.match(uninstallHelp.stdout, /--target/);
    assert.match(uninstallHelp.stdout, /--detect/);
    assert.match(uninstallHelp.stdout, /--all/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI install-targets auto-resolves sibling bin/agent-memory-mcp.mjs when absent from PATH, keeps bare command when on PATH, and honors --mcp-cmd", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mcp-path-"));
  try {
    const cliBin = path.resolve("bin/agent-memory.mjs");
    const expectedSiblingMcp = path.resolve("bin/agent-memory-mcp.mjs");
    const claudeDir = path.join(root, ".claude");
    const claudeMcpPath = path.join(root, ".claude.json");
    const codexDir = path.join(root, ".codex");
    const codexConfigPath = path.join(root, ".codex", "config.toml");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: path.join(root, "state"),
        targets: {
          claude: {
            enable: true,
            dir: claudeDir,
            claudeFile: path.join(claudeDir, "CLAUDE.md"),
            mcpConfigPath: claudeMcpPath,
            injectPrompt: false,
          },
          codex: {
            enable: true,
            dir: codexDir,
            agentsFile: path.join(codexDir, "AGENTS.md"),
            configPath: codexConfigPath,
            injectPrompt: false,
          },
        },
      }),
      "utf8",
    );

    const runInstall = (extraArgs, envPath) => {
      const res = spawnSync(process.execPath, [cliBin, "--config", cfgPath, "install-targets", "--target", "claude,codex", ...extraArgs], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: envPath,
          HOME: root,
        },
      });
      assert.equal(res.status, 0, `install-targets failed: ${res.stderr}`);
      return res;
    };

    // 1. Absent from PATH (and non-executable decoy ignored) -> falls back to resolved sibling bin/agent-memory-mcp.mjs
    const nonExecDir = path.join(root, "non-exec-bin");
    fs.mkdirSync(nonExecDir, { recursive: true });
    const nonExecFile = path.join(nonExecDir, "agent-memory-mcp");
    fs.writeFileSync(nonExecFile, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(nonExecFile, 0o644);

    runInstall([], nonExecDir);
    const claudeFallback = JSON.parse(fs.readFileSync(claudeMcpPath, "utf8"));
    assert.deepEqual(claudeFallback.mcpServers["agent-memory"], { command: expectedSiblingMcp, args: [] });
    const codexFallback = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(codexFallback.includes(`command = "${expectedSiblingMcp}"`));

    // 2. Executable agent-memory-mcp on PATH -> keeps bare "agent-memory-mcp"
    const execDir = path.join(root, "exec-bin");
    fs.mkdirSync(execDir, { recursive: true });
    const execFile = path.join(execDir, "agent-memory-mcp");
    fs.writeFileSync(execFile, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(execFile, 0o755);

    runInstall([], execDir);
    const claudeOnPath = JSON.parse(fs.readFileSync(claudeMcpPath, "utf8"));
    assert.deepEqual(claudeOnPath.mcpServers["agent-memory"], { command: "agent-memory-mcp", args: [] });
    const codexOnPath = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(codexOnPath.includes('command = "agent-memory-mcp"'));

    // 3. Explicit --mcp-cmd always wins regardless of PATH
    runInstall(["--mcp-cmd", "/custom/bin/agent-memory-mcp"], execDir);
    const claudeExplicit = JSON.parse(fs.readFileSync(claudeMcpPath, "utf8"));
    assert.deepEqual(claudeExplicit.mcpServers["agent-memory"], { command: "/custom/bin/agent-memory-mcp", args: [] });
    const codexExplicit = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(codexExplicit.includes('command = "/custom/bin/agent-memory-mcp"'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI status and config unify six-target readiness reporting in TTY and JSON modes while staying read-only and redacted", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-readiness-cli-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const secretKey = "sk-status-config-readiness-secret-99999";

  try {
    const dataDir = path.join(root, "data-not-created");
    const almaSourceDb = path.join(root, "sources", "alma.db");
    fs.mkdirSync(path.dirname(almaSourceDb), { recursive: true });
    fs.writeFileSync(almaSourceDb, "");
    const missingSourceDir = path.join(root, "sources", "missing-claude");

    const almaDir = path.join(root, "targets", "alma");
    const almaMemory = path.join(almaDir, "MEMORY.md");
    fs.mkdirSync(almaDir, { recursive: true });
    fs.writeFileSync(almaMemory, "# Alma\n");

    const piDir = path.join(root, "targets", "pi-missing");
    const piAgents = path.join(piDir, "AGENTS.md");

    const antigravityDir = path.join(root, "targets", "gemini");
    fs.mkdirSync(path.join(antigravityDir, "config"), { recursive: true });
    const antigravityGemini = path.join(antigravityDir, "GEMINI.md");
    const antigravityMcp = path.join(antigravityDir, "config", "mcp_config.json");

    const claudeDir = path.join(root, "targets", "claude-missing");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const claudeMcp = path.join(root, "targets", "claude.json");

    const codexDir = path.join(root, "targets", "codex-present");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexAgents = path.join(codexDir, "AGENTS.md");
    const codexConfig = path.join(codexDir, "config.toml");

    const cursorDir = path.join(root, "targets", "cursor-missing");
    const cursorRules = path.join(cursorDir, "rules", "agent-memory.mdc");
    const cursorMcp = path.join(cursorDir, "mcp.json");

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        apiKey: secretKey,
        language: "en",
        unknownReadinessKey: "trigger-warning",
        sources: {
          alma: { enable: true, dbPath: almaSourceDb },
          claude: { enable: true, projectsDir: missingSourceDir },
          obelisk: { enable: false, dbPath: path.join(root, "sources", "obelisk.sqlite") },
        },
        targets: {
          alma: { enable: "auto", dir: almaDir, memoryFile: almaMemory },
          pi: { enable: "auto", dir: piDir, agentsFile: piAgents },
          antigravity: { enable: "auto", geminiFile: antigravityGemini, mcpConfigPath: antigravityMcp },
          claude: { enable: true, dir: claudeDir, claudeFile, mcpConfigPath: claudeMcp },
          codex: { enable: false, dir: codexDir, agentsFile: codexAgents, configPath: codexConfig },
          cursor: { enable: false, dir: cursorDir, rulesFile: cursorRules, mcpConfigPath: cursorMcp },
        },
      }),
    );

    const cleanEnv = { ...process.env };
    delete cleanEnv.AGENT_MEMORY_API_KEY;
    delete cleanEnv.AGENT_MEMORY_API_KEY_FILE;
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.AGENT_MEMORY_CONFIG;
    delete cleanEnv.AGENT_MEMORY_DATA_DIR;
    delete cleanEnv.AGENT_MEMORY_LANGUAGE;

    // 1. status --json reports all six targets with mode, enabled, detected, readiness, and path flags
    const statusRes = spawnSync(process.execPath, [cliPath, "status", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(statusRes.status, 0, `status --json failed: ${statusRes.stderr}`);
    assert.ok(!statusRes.stdout.includes(secretKey), "status --json stdout must not leak API key");
    assert.ok(!statusRes.stderr.includes(secretKey), "status --json stderr must not leak API key");

    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.configPath, cfgPath);
    assert.equal(statusJson.configLoaded, true);
    assert.equal(statusJson.language, "en");
    assert.equal(statusJson.apiKeyConfigured, true);
    assert.equal(statusJson.apiKeySource, "config:apiKey");
    assert.equal(statusJson.warnings.length, 1);
    assert.deepEqual(Object.keys(statusJson.targets), [...KNOWN_TARGETS]);

    assert.equal(statusJson.targets.alma.mode, "auto");
    assert.equal(statusJson.targets.alma.enabled, true);
    assert.equal(statusJson.targets.alma.detected, true);
    assert.equal(statusJson.targets.alma.memoryFile, almaMemory);
    assert.equal(statusJson.targets.alma.memoryFileExists, true);

    assert.equal(statusJson.targets.pi.mode, "auto");
    assert.equal(statusJson.targets.pi.enabled, true);
    assert.equal(statusJson.targets.pi.detected, false);
    assert.equal(statusJson.targets.pi.agentsFileExists, false);

    assert.equal(statusJson.targets.antigravity.mode, "auto");
    assert.equal(statusJson.targets.antigravity.enabled, true);
    assert.equal(statusJson.targets.antigravity.detected, true);
    assert.equal(statusJson.targets.antigravity.mcpConfigPath, antigravityMcp);

    assert.equal(statusJson.targets.claude.mode, true);
    assert.equal(statusJson.targets.claude.enabled, true);
    assert.equal(statusJson.targets.claude.detected, false);
    assert.equal(statusJson.targets.claude.claudeFile, claudeFile);

    assert.equal(statusJson.targets.codex.mode, false);
    assert.equal(statusJson.targets.codex.enabled, false);
    assert.equal(statusJson.targets.codex.detected, true);
    assert.equal(statusJson.targets.codex.configPath, codexConfig);

    assert.equal(statusJson.targets.cursor.mode, false);
    assert.equal(statusJson.targets.cursor.enabled, false);
    assert.equal(statusJson.targets.cursor.detected, false);
    assert.equal(statusJson.targets.cursor.rulesFile, cursorRules);

    // 2. status TTY displays full readiness diagnostics without leaking secrets or internal keys
    const statusTty = formatOutput("status", statusJson, { isTTY: true, json: false });
    assert.ok(!statusTty.includes(secretKey), "status TTY must not leak API key");
    assert.match(statusTty, new RegExp(`Config file: ${cfgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(loaded\\)`));
    assert.match(statusTty, /Language: en/);
    assert.match(statusTty, /API key: configured \(config:apiKey\)/);
    assert.match(statusTty, /Warnings:/);
    assert.match(statusTty, /unknownReadinessKey/);
    assert.match(statusTty, /Sources:/);
    assert.match(statusTty, /alma:\s+found/);
    assert.match(statusTty, /claude:\s+missing/);
    assert.match(statusTty, /obelisk:\s+disabled/);
    assert.match(statusTty, /Targets:/);
    assert.match(statusTty, /alma:\s+auto \(detected\)/);
    assert.match(statusTty, /pi:\s+auto \(not detected\)/);
    assert.match(statusTty, /antigravity:\s+auto \(detected\)/);
    assert.match(statusTty, /claude:\s+enabled \(not detected\)/);
    assert.match(statusTty, /codex:\s+disabled \(detected\)/);
    assert.match(statusTty, /cursor:\s+disabled \(not detected\)/);
    assert.doesNotMatch(statusTty, /\bl0MemoryChars\b/);
    assert.doesNotMatch(statusTty, /\bl1IndexChars\b/);
    assert.doesNotMatch(statusTty, /\bl2\b/);
    assert.doesNotMatch(statusTty, /\[object Object\]/);

    // 3. status TTY also formats missing config and unconfigured API key cleanly
    const missingStatusRes = spawnSync(
      process.execPath,
      [cliPath, "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...cleanEnv,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "xdg-config-missing"),
          AGENT_MEMORY_DATA_DIR: dataDir,
        },
      },
    );
    assert.equal(missingStatusRes.status, 0, `missing default config status failed: ${missingStatusRes.stderr}`);
    const missingStatusTty = formatOutput("status", JSON.parse(missingStatusRes.stdout), { isTTY: true, json: false });
    assert.match(missingStatusTty, /not found, using defaults/);
    assert.match(missingStatusTty, /API key: not configured \(none\)/);

    // 4. config --json preserves enabled and adds mode + detected while keeping apiKey absent
    const configRes = spawnSync(process.execPath, [cliPath, "config", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(configRes.status, 0, `config --json failed: ${configRes.stderr}`);
    assert.ok(!configRes.stdout.includes(secretKey), "config --json stdout must not leak API key");
    assert.ok(!configRes.stderr.includes(secretKey), "config --json stderr must not leak API key");

    const configJson = JSON.parse(configRes.stdout);
    assert.equal(configJson.apiKey, undefined);
    assert.equal(configJson.apiKeyConfigured, true);
    assert.equal(configJson.apiKeySource, "config:apiKey");
    for (const targetName of KNOWN_TARGETS) {
      assert.equal(configJson.targets[targetName].mode, statusJson.targets[targetName].mode);
      assert.equal(configJson.targets[targetName].enabled, statusJson.targets[targetName].enabled);
      assert.equal(configJson.targets[targetName].detected, statusJson.targets[targetName].detected);
    }

    // 5. config TTY distinguishes auto (detected), auto (not detected), enabled, and disabled
    const configTty = formatOutput("config", configJson, { isTTY: true, json: false });
    assert.equal(configTty, formatConfigTty(configJson));
    assert.ok(!configTty.includes(secretKey), "config TTY must not leak API key");
    assert.match(configTty, /alma:\s+auto \(detected\) \[full, max 12288 B\]/);
    assert.match(configTty, /pi:\s+auto \(not detected\) \[compact, max 10240 B\]/);
    assert.match(configTty, /antigravity:\s+auto \(detected\) \[compact, max 10240 B\]/);
    assert.match(configTty, /claude:\s+enabled \[compact, max 10240 B\] \(/);
    assert.match(configTty, /codex:\s+disabled \[compact, max 10240 B\] \(/);
    assert.match(configTty, /cursor:\s+disabled \[compact, max 10240 B\] \(/);

    // Also verify direct formatConfigView(cfg) from src/doctor.mjs matches CLI output
    const directView = formatConfigView(loadConfig({ configPath: cfgPath }));
    assert.equal(directView.apiKey, undefined);
    assert.equal(directView.targets.alma.mode, "auto");
    assert.equal(directView.targets.alma.detected, true);
    assert.equal(directView.targets.pi.mode, "auto");
    assert.equal(directView.targets.pi.detected, false);
    assert.equal(directView.targets.claude.mode, true);
    assert.equal(directView.targets.codex.mode, false);

    // 6. Strictly read-only: neither status nor config created any missing directories
    assert.equal(fs.existsSync(dataDir), false, "status/config must not create missing dataDir");
    assert.equal(fs.existsSync(piDir), false, "status/config must not create missing pi target dir");
    assert.equal(fs.existsSync(claudeDir), false, "status/config must not create missing claude target dir");
    assert.equal(fs.existsSync(cursorDir), false, "status/config must not create missing cursor target dir");
    assert.equal(fs.existsSync(missingSourceDir), false, "status/config must not create missing source dir");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatOutput TTY contract for runArchiveCommand reports true messagesInserted, sessionsUpserted, and collector errors", async () => {
  const { root, cfg } = makeFixture();
  try {
    // 1. Healthy archive run reports true messagesInserted and sessionsUpserted
    const archiveRes = await runArchiveCommand(cfg);
    assert.equal(archiveRes.archive.alma.messagesInserted, 2);
    assert.equal(archiveRes.archive.antigravity.messagesInserted, 2);

    const ttyHealthy = formatOutput("archive", archiveRes, { isTTY: true });
    assert.match(ttyHealthy, /^Archive complete\n/);
    assert.match(ttyHealthy, /Archive: 4 new messages ingested, 2 sessions upserted \(alma=\+2, antigravity=\+2\)/);
    assert.doesNotMatch(ttyHealthy, /\berror\b/i);

    // JSON parity in piped and --json modes
    assert.deepEqual(JSON.parse(formatOutput("archive", archiveRes, { isTTY: false })), archiveRes);
    assert.deepEqual(JSON.parse(formatOutput("archive", archiveRes, { isTTY: true, json: true })), archiveRes);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // 2. Partial failures: Alma DB error, Antigravity parseErrors, Claude ioErrors
  const fx2 = makeFixture();
  try {
    // Corrupt Alma DB -> collector error
    fs.writeFileSync(fx2.cfg.sources.alma.dbPath, "corrupted sqlite database");

    // Append malformed JSONL line to Antigravity transcript -> parseErrors
    const agyTranscript = path.join(
      fx2.cfg.sources.antigravity.brainDir,
      "conv-1",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.appendFileSync(agyTranscript, "{not-valid-json\n");

    // Enable Claude source with a broken symlink -> ioErrors
    const claudeProjectsDir = path.join(fx2.root, "claude-projects");
    fs.mkdirSync(claudeProjectsDir, { recursive: true });
    fs.symlinkSync(path.join(fx2.root, "missing-target.jsonl"), path.join(claudeProjectsDir, "broken.jsonl"));
    const cfgWithIssues = loadConfig({
      dataDir: fx2.cfg.dataDir,
      sources: {
        ...fx2.cfg.sources,
        claude: { enable: true, projectsDir: claudeProjectsDir },
      },
      targets: fx2.cfg.targets,
    });

    const partialRes = await runArchiveCommand(cfgWithIssues);
    assert.equal(partialRes.archive.alma.ok, false);
    assert.ok(partialRes.archive.alma.error);
    assert.equal(partialRes.archive.antigravity.messagesInserted, 2);
    assert.ok(partialRes.archive.antigravity.parseErrors >= 1);
    assert.ok(partialRes.archive.claude.ioErrors >= 1);

    const ttyPartial = formatOutput("archive", partialRes, { isTTY: true });
    assert.match(ttyPartial, /Archive: 2 new messages ingested, 1 session upserted \(alma=error, antigravity=\+2, claude=\+0\)/);
    assert.match(ttyPartial, /- alma: error \(/);
    assert.ok(ttyPartial.includes(partialRes.archive.alma.error), "TTY archive output must include Alma error message");
    assert.match(ttyPartial, /- antigravity: warning \(1 parse error\)/);
    assert.match(ttyPartial, /- claude: warning \(1 I\/O error\)/);
  } finally {
    fs.rmSync(fx2.root, { recursive: true, force: true });
  }
});

test("formatOutput TTY contract for runRecentCommand distinguishes dry-run previews from updated/unchanged runs", async () => {
  const { root, cfg } = makeFixture();
  try {
    await runArchiveCommand(cfg, { noRecent: true, noInject: true });

    // 1. Dry-run preview must not say (unchanged) and must print markdown preview
    const dryRes = await runRecentCommand(cfg, { dryRun: true });
    assert.equal(dryRes.recent.dryRun, true);
    assert.equal(dryRes.recent.skipped, false);
    assert.ok(dryRes.recent.sessionCount > 0);
    assert.ok(dryRes.recent.totalChars > 0);
    assert.ok(dryRes.recent.markdown.length > 0);

    const ttyDry = formatOutput("recent", dryRes, { isTTY: true });
    assert.match(ttyDry, /^Recent conversations refresh\n/);
    assert.match(
      ttyDry,
      new RegExp(`Recent conversations: preview \\(dry-run — ${dryRes.recent.sessionCount} sessions?, ${dryRes.recent.totalChars} chars\\)`),
    );
    assert.doesNotMatch(ttyDry, /\(unchanged\)/);
    assert.ok(ttyDry.includes(dryRes.recent.markdown), "TTY recent --dry-run output must include rendered markdown");

    // JSON parity preserved
    assert.deepEqual(JSON.parse(formatOutput("recent", dryRes, { isTTY: false })), dryRes);
    assert.deepEqual(JSON.parse(formatOutput("recent", dryRes, { isTTY: true, json: true })), dryRes);

    // 2. Real runs still show (updated) then (unchanged)
    const firstWrite = await runRecentCommand(cfg, { dryRun: false, noInject: true });
    assert.equal(firstWrite.recent.changed, true);
    assert.match(formatOutput("recent", firstWrite, { isTTY: true }), /Recent conversations: \d+ sessions \(updated\)/);

    const secondWrite = await runRecentCommand(cfg, { dryRun: false, noInject: true });
    assert.equal(secondWrite.recent.changed, false);
    assert.match(formatOutput("recent", secondWrite, { isTTY: true }), /Recent conversations: \d+ sessions \(unchanged\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatOutput TTY contract for runDreamCommand and runSyncCommand renders synthesis and degraded dream.recovery", async () => {
  const { root, cfg } = makeFixture();
  try {
    // 1. Degraded runSyncCommand prints true messagesInserted and dream.recovery below degraded status line
    const degradedSync = await runSyncCommand(cfg, {
      callApi: async () => {
        throw new Error("Dreaming API HTTP 503: upstream unavailable");
      },
    });
    assert.equal(degradedSync.dream.degraded, true);
    assert.ok(degradedSync.dream.recovery.length > 0);

    const ttySync = formatOutput("sync", degradedSync, { isTTY: true });
    assert.match(ttySync, /^Sync complete\n/);
    assert.match(ttySync, /Archive: 4 new messages ingested, 2 sessions upserted \(alma=\+2, antigravity=\+2\)/);
    assert.match(ttySync, /Dreaming: degraded \(Dreaming API HTTP 503: upstream unavailable\)/);
    const degradedIdx = ttySync.indexOf("Dreaming: degraded");
    const recoveryIdx = ttySync.indexOf(degradedSync.dream.recovery);
    assert.ok(recoveryIdx > degradedIdx, "dream.recovery must appear below the degraded dreaming status line");

    // Also verify degraded dream payload formatted via "dream" command prints dream.recovery
    const ttyDreamDegraded = formatOutput("dream", { dreamed: degradedSync.dream, recent: null, injected: null }, { isTTY: true });
    assert.match(ttyDreamDegraded, /Dreaming: degraded \(Dreaming API HTTP 503: upstream unavailable\)/);
    assert.ok(
      ttyDreamDegraded.indexOf(degradedSync.dream.recovery) > ttyDreamDegraded.indexOf("Dreaming: degraded"),
      "dream command TTY output must print dream.recovery below degraded status line",
    );

    // JSON parity preserved
    assert.deepEqual(JSON.parse(formatOutput("sync", degradedSync, { isTTY: false })), degradedSync);
    assert.deepEqual(JSON.parse(formatOutput("sync", degradedSync, { isTTY: true, json: true })), degradedSync);

    // 2. Successful runDreamCommand (dryRun and normal) renders summary and char counts
    const mockDreamApi = async () => ({
      summary: "Captured NixOS and Magpie notes",
      memory_md: "# Core Memory\n\n- Host runs NixOS with Magpie.\n",
      index_md: "# Topic Index\n\n- NixOS\n- Magpie\n",
    });

    const dryDream = await runDreamCommand(cfg, { dryRun: true, callApi: mockDreamApi });
    const ttyDryDream = formatOutput("dream", dryDream, { isTTY: true });
    assert.match(ttyDryDream, /^Dreaming synthesis\n/);
    assert.match(ttyDryDream, /Dreaming: preview — Captured NixOS and Magpie notes/);

    const realDream = await runDreamCommand(cfg, { dryRun: false, callApi: mockDreamApi });
    const ttyRealDream = formatOutput("dream", realDream, { isTTY: true });
    assert.match(ttyRealDream, /Dreaming: updated — Captured NixOS and Magpie notes/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatOutput TTY contract for runListCommand displays status tags for forgotten and mixed-status memories", async () => {
  const { root, cfg } = makeFixture();
  try {
    const activeMem = await runRememberCommand(cfg, {
      content: "Prefer strict TypeScript settings",
      category: "preference",
      project: "agent-memory",
    });
    const forgottenMem = await runRememberCommand(cfg, {
      content: "Legacy deployment command to retire",
      category: "workflow",
      project: "agent-memory",
    });
    await runForgetCommand(cfg, { id: forgottenMem.id });

    // 1. Active-only list stays concise without redundant active tag
    const activeList = runListCommand(cfg, { status: "active" });
    assert.equal(activeList.count, 1);
    const ttyActive = formatOutput("list", activeList, { isTTY: true });
    assert.match(ttyActive, /Explicit memories \(1\)/);
    assert.match(ttyActive, new RegExp(`\\[${activeMem.id} \\| preference \\| project:agent-memory\\]`));
    assert.doesNotMatch(ttyActive, /\bactive\b/);

    // 2. Forgotten-only list displays forgotten status tag
    const forgottenList = runListCommand(cfg, { status: "forgotten" });
    assert.equal(forgottenList.count, 1);
    const ttyForgotten = formatOutput("list", forgottenList, { isTTY: true });
    assert.match(ttyForgotten, /Explicit memories \(1\)/);
    assert.match(ttyForgotten, new RegExp(`\\[${forgottenMem.id} \\| forgotten \\| workflow \\| project:agent-memory\\]`));

    // 3. Mixed status=all list displays distinct status tags for both active and forgotten entries
    const allList = runListCommand(cfg, { status: "all" });
    assert.equal(allList.count, 2);
    const ttyAll = formatOutput("list", allList, { isTTY: true });
    assert.match(ttyAll, /Explicit memories \(2\)/);
    assert.match(ttyAll, new RegExp(`\\[${activeMem.id} \\| active \\| preference \\| project:agent-memory\\]`));
    assert.match(ttyAll, new RegExp(`\\[${forgottenMem.id} \\| forgotten \\| workflow \\| project:agent-memory\\]`));

    // JSON parity preserved
    assert.deepEqual(JSON.parse(formatOutput("list", allList, { isTTY: false })), allList);
    assert.deepEqual(JSON.parse(formatOutput("list", allList, { isTTY: true, json: true })), allList);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runSyncCommand dry-run skips archive ingestion, leaves archive.sqlite untouched/uncreated while locks are held, and formats preview TTY output", async () => {
  const { root, cfg } = makeFixture();
  try {
    // 1. Fresh fixture without archive.sqlite: neither default dry-run nor archiveOnly dry-run creates archive.sqlite
    assert.equal(fs.existsSync(cfg.archiveDbPath), false);

    await withLock(cfg.dreamLockPath, async () => {
      await withLock(cfg.lockPath, async () => {
        const dryArchiveOnly = await runSyncCommand(cfg, { dryRun: true, archiveOnly: true });
        assert.deepEqual(dryArchiveOnly, {
          dryRun: true,
          archive: { skipped: true, reason: "dry-run" },
          recent: null,
          dream: null,
          inject: null,
        });
        assert.equal(fs.existsSync(cfg.archiveDbPath), false, "sync --dry-run --archive-only must not create archive.sqlite");

        const dryDefault = await runSyncCommand(cfg, { dryRun: true });
        assert.equal(dryDefault.dryRun, true);
        assert.deepEqual(dryDefault.archive, { skipped: true, reason: "dry-run" });
        assert.equal(dryDefault.recent, null);
        assert.equal(dryDefault.inject, null);
        assert.equal(dryDefault.dream.skipped, true);
        assert.ok(Object.hasOwn(dryDefault, "archive"));
        assert.ok(Object.hasOwn(dryDefault, "recent"));
        assert.ok(Object.hasOwn(dryDefault, "dream"));
        assert.ok(Object.hasOwn(dryDefault, "inject"));
        assert.equal(fs.existsSync(cfg.archiveDbPath), false, "sync --dry-run must not create archive.sqlite");

        const ttyArchiveOnly = formatOutput("sync", dryArchiveOnly, { isTTY: true, json: false });
        assert.match(ttyArchiveOnly, /^Sync preview \(dry-run\)\n/);
        assert.doesNotMatch(ttyArchiveOnly, /Sync complete/);
        assert.match(ttyArchiveOnly, /  Archive: skipped \(dry-run\)\n/);

        const ttyDefault = formatOutput("sync", dryDefault, { isTTY: true, json: false });
        assert.match(ttyDefault, /^Sync preview \(dry-run\)\n/);
        assert.doesNotMatch(ttyDefault, /Sync complete/);
        assert.match(ttyDefault, /  Archive: skipped \(dry-run\)\n/);
      });
    });

    // 2. Existing archive.sqlite with new uncollected source messages: dry-run leaves archive.sqlite untouched
    collectAll(cfg);
    assert.equal(fs.existsSync(cfg.archiveDbPath), true);

    const storeBefore = createStoreApi(cfg);
    const countBefore = Number(storeBefore.sql("SELECT COUNT(*) AS c FROM messages")[0].c);
    const metaBefore = storeBefore.sql("SELECT key, value FROM ingest_meta ORDER BY key");

    // Insert a brand-new message into Alma source DB that collectAll would normally ingest
    const almaDb = new DatabaseSync(cfg.sources.alma.dbPath);
    try {
      const later = new Date(Date.now() + 60_000).toISOString();
      almaDb
        .prepare("INSERT INTO chat_messages (id, thread_id, message, created_at) VALUES (?, ?, ?, ?)")
        .run(
          "m-new-uncollected",
          "t1",
          JSON.stringify({ role: "user", parts: [{ type: "text", text: "uncollected dry-run sentinel message" }] }),
          later,
        );
    } finally {
      almaDb.close();
    }

    await withLock(cfg.dreamLockPath, async () => {
      await withLock(cfg.lockPath, async () => {
        const dryArchiveOnlyExisting = await runSyncCommand(cfg, { dryRun: true, archiveOnly: true });
        assert.equal(dryArchiveOnlyExisting.dryRun, true);
        assert.equal(dryArchiveOnlyExisting.archive.skipped, true);
        assert.equal(dryArchiveOnlyExisting.archive.reason, "dry-run");
        assert.equal(dryArchiveOnlyExisting.recent, null);
        assert.equal(dryArchiveOnlyExisting.dream, null);
        assert.equal(dryArchiveOnlyExisting.inject, null);

        const drySyncExisting = await runSyncCommand(cfg, {
          dryRun: true,
          callApi: async () => ({
            memory_md: "## 画像与技术栈\n- dry-run preview",
            index_md: "- [2026-12-23 | alma | alma:t1] dry-run preview",
            summary: "dry-run preview",
          }),
        });
        assert.equal(drySyncExisting.dryRun, true);
        assert.deepEqual(drySyncExisting.archive, { skipped: true, reason: "dry-run" });
        assert.equal(drySyncExisting.recent, null);
        assert.equal(drySyncExisting.inject, null);
        assert.equal(drySyncExisting.dream.dryRun, true);

        const ttyDryPreview = formatOutput("sync", drySyncExisting, { isTTY: true, json: false });
        assert.match(ttyDryPreview, /^Sync preview \(dry-run\)\n/);
        assert.match(ttyDryPreview, /  Archive: skipped \(dry-run\)\n/);
        assert.match(ttyDryPreview, /  Dreaming: preview — dry-run preview/);
      });
    });

    const storeAfter = createStoreApi(cfg);
    const countAfter = Number(storeAfter.sql("SELECT COUNT(*) AS c FROM messages")[0].c);
    const metaAfter = storeAfter.sql("SELECT key, value FROM ingest_meta ORDER BY key");
    assert.equal(countAfter, countBefore, "sync --dry-run must not ingest new messages into archive.sqlite");
    assert.deepEqual(metaAfter, metaBefore, "sync --dry-run must not update collector cursors in archive.sqlite");

    // 3. formatOutput detects dry-run from nested flags and preserves normal Sync complete output
    for (const payload of [
      { archive: { skipped: true, reason: "dry-run" }, dream: { dryRun: true, summary: "p" } },
      { archive: { skipped: true, reason: "dry-run" }, dreamed: { dryRun: true, summary: "p" } },
      { archive: { skipped: true, reason: "dry-run" }, recent: { dryRun: true, skipped: false, sessionCount: 1 } },
    ]) {
      const tty = formatOutput("sync", payload, { isTTY: true, json: false });
      assert.match(tty, /^Sync preview \(dry-run\)\n/);
      assert.match(tty, /  Archive: skipped \(dry-run\)\n/);
    }

    const normalTty = formatOutput(
      "sync",
      { archive: { alma: { messagesInserted: 1 } }, recent: null, dream: { skipped: true, reason: "no updates" }, inject: null },
      { isTTY: true, json: false },
    );
    assert.match(normalTty, /^Sync complete\n/);
    assert.match(normalTty, /  Archive: 1 new messages ingested \(alma=\+1\)\n/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI show reads MEMORY.md, INDEX.md, RECENT.md, explicit memories, and all in TTY and --json modes", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );

    // Before dreaming/recent: missing-file indicators work cleanly
    const missingMem = JSON.parse(
      execFileSync(process.execPath, [cliPath, "show", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(missingMem.target, "memory");
    assert.equal(missingMem.exists, false);
    assert.equal(missingMem.content, "");
    assert.match(formatOutput("show", missingMem, { isTTY: true, json: false }), /MEMORY\.md \(missing:/);

    // Populate archive, recent, explicit, and dreaming memory
    collectAll(cfg);
    await runRecentCommand(cfg);
    await runRememberCommand(cfg, { content: "Always verify with node:test", category: "testing", project: "agent-memory" });
    await runDreamCommand(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Uses NixOS and Node 24",
        index_md: "- [2026-12-23 | alma | alma:t1] sing-box memory check",
        summary: "initial show fixture",
      }),
    });

    // Default `show` -> MEMORY.md
    const memJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "show", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(memJson.file, "MEMORY.md");
    assert.equal(memJson.exists, true);
    assert.match(memJson.content, /Uses NixOS and Node 24/);
    assert.equal(formatOutput("show", memJson, { isTTY: true, json: false }), "## Profile\n- Uses NixOS and Node 24\n");

    // `show index`
    const idxJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "show", "index", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(idxJson.file, "INDEX.md");
    assert.equal(idxJson.exists, true);
    assert.match(idxJson.content, /sing-box memory check/);

    // `show recent`
    const recJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "show", "recent", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(recJson.file, "RECENT.md");
    assert.equal(recJson.exists, true);
    assert.match(recJson.content, /valgrind/);

    // `show explicit`
    const expJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "show", "explicit", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(expJson.file, "EXPLICIT.md");
    assert.equal(expJson.count, 1);
    assert.match(expJson.content, /Always verify with node:test/);

    // `show all`
    const allJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "show", "all", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(allJson.target, "all");
    assert.equal(allJson.initialized, true);
    assert.deepEqual(allJson.missingFiles, []);
    const allTty = formatOutput("show", allJson, { isTTY: true, json: false });
    assert.match(allTty, /# MEMORY\.md/);
    assert.match(allTty, /# INDEX\.md/);
    assert.match(allTty, /# RECENT\.md/);
    assert.match(allTty, /# EXPLICIT\.md/);

    // Unknown target fails cleanly
    const badTarget = spawnSync(process.execPath, [cliPath, "show", "bogus", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(badTarget.status, 1);
    assert.match(badTarget.stderr, /Unknown show target: bogus/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI diff inspects commit diffs, working tree changes, --against, --file, and rejects invalid refs", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: cfg.targets,
      }),
    );

    // Missing git history returns clear error
    const noHist = spawnSync(process.execPath, [cliPath, "diff", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(noHist.status, 1);
    assert.match(noHist.stderr, /No memory history found/);

    collectAll(cfg);
    const d1 = await runDreamCommand(cfg, {
      callApi: async () => ({
        memory_md: "## Notes\n- alpha line",
        index_md: "- [2026-12-23 | alma | alma:t1] alpha index",
        summary: "v1 alpha",
      }),
    });
    const d2 = await runDreamCommand(cfg, {
      callApi: async () => ({
        memory_md: "## Notes\n- alpha line\n- beta line",
        index_md: "- [2026-12-23 | alma | alma:t1] beta index",
        summary: "v2 beta",
      }),
    });

    // Default `diff` shows HEAD~1..HEAD
    const headDiff = JSON.parse(
      execFileSync(process.execPath, [cliPath, "diff", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(headDiff.mode, "commit");
    assert.equal(headDiff.changed, true);
    assert.equal(headDiff.toRef, d2.dreamed.git.head);
    assert.match(headDiff.diff, /\+.*beta line/);
    assert.match(headDiff.files["MEMORY.md"].diff, /\+.*beta line/);
    assert.match(headDiff.files["INDEX.md"].diff, /-.*alpha index/);
    assert.match(headDiff.files["INDEX.md"].diff, /\+.*beta index/);

    const headDiffTty = formatOutput("diff", headDiff, { isTTY: true, json: false });
    assert.match(headDiffTty, /Memory diff \(/);
    assert.match(headDiffTty, /\+.*beta line/);

    // `diff <firstCommit>` diffs against empty tree cleanly
    const firstDiff = JSON.parse(
      execFileSync(process.execPath, [cliPath, "diff", d1.dreamed.git.head, "--json", "--config", cfgPath], {
        encoding: "utf8",
      }),
    );
    assert.equal(firstDiff.changed, true);
    assert.equal(firstDiff.fromRef, null);
    assert.match(firstDiff.diff, /\+.*alpha line/);

    // `diff <c2> --against <c1> --file MEMORY.md` filters to MEMORY.md only
    const filteredDiff = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, "diff", d2.dreamed.git.head, "--against", d1.dreamed.git.head, "--file", "MEMORY.md", "--json", "--config", cfgPath],
        { encoding: "utf8" },
      ),
    );
    assert.equal(filteredDiff.mode, "range");
    assert.deepEqual(Object.keys(filteredDiff.files), ["MEMORY.md"]);
    assert.doesNotMatch(filteredDiff.diff, /INDEX\.md/);

    // Uncommitted working-tree edit is detected by default `diff`
    fs.appendFileSync(cfg.memoryMdPath, "- uncommitted line\n", "utf8");
    const wtDiff = JSON.parse(
      execFileSync(process.execPath, [cliPath, "diff", "--json", "--config", cfgPath], { encoding: "utf8" }),
    );
    assert.equal(wtDiff.mode, "working-tree");
    assert.equal(wtDiff.toRef, "WORKTREE");
    assert.match(wtDiff.diff, /\+.*uncommitted line/);

    // Invalid ref and flag-injection ref rejected cleanly
    const badRef = spawnSync(process.execPath, [cliPath, "diff", "nonexistent-sha-xyz", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(badRef.status, 1);
    assert.match(badRef.stderr, /Invalid diff commit reference/);

    const flagInj = spawnSync(process.execPath, [cliPath, "diff", "--against=-n", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(flagInj.status, 1);
    assert.match(flagInj.stderr, /Invalid diff base reference/);

    const badFile = spawnSync(process.execPath, [cliPath, "diff", "--file", "../secret.txt", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(badFile.status, 1);
    assert.match(badFile.stderr, /Invalid diff file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
