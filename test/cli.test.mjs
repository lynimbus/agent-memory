import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { COMMAND_HANDLERS, formatOutput } from "../bin/agent-memory.mjs";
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
import { SQL_LIMITS } from "../src/store.mjs";
import { canonicalSessionKey } from "../src/utils.mjs";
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
        /^agent-memory: Unknown command: nonexistent-cmd\. Use: sync \| archive \| recent \| dream \| recommend \| search \| sessions \| turns \| sql \| inject \| install-targets \| uninstall-targets \| status \| history \| rollback \| remember \| edit \| forget \| unforget \| list \| config \| doctor \| backup \| restore\n$/,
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
