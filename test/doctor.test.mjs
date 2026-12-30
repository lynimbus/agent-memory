import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { mock } from "node:test";
import { COMMAND_HANDLERS, formatOutput } from "../bin/agent-memory.mjs";
import {
  COMMAND_ORDER,
  COMMAND_REGISTRY,
  formatCommandHelp,
  formatTopLevelHelp,
  parseCliArgs,
} from "../src/cli.mjs";
import { collectAll } from "../src/collectors.mjs";
import { buildConfigOverrides, getDefaultCursorStorageDir, loadConfig } from "../src/config.mjs";
import { formatConfigTty, formatConfigView, formatDoctorTty, runDoctor } from "../src/doctor.mjs";
import { runDreaming } from "../src/dreaming.mjs";
import { isLoopbackUrl } from "../src/llm.mjs";
import {
  forgetExplicitMemory,
  ingestBatch,
  rebuildArchiveFts,
  withArchiveDb,
  withReadonlyDb,
} from "../src/store.mjs";
import { saveExplicitMemory } from "../src/store/sqlite.mjs";
import {
  KNOWN_TARGETS,
  injectTargets,
  inspectCodexMcpToml,
  installTargetIntegrations,
  shouldSkipMissingTarget,
} from "../src/targets.mjs";
import {
  MARKER_BEGIN,
  MARKER_END,
  inspectMarkerBlock,
  makeTempDir,
} from "../src/utils.mjs";
import { makeFixture } from "./helpers.mjs";

test("Unified src/cli.mjs registry stays in parity with COMMAND_HANDLERS and powers config/doctor help", () => {
  const cliPath = path.resolve("bin/agent-memory.mjs");

  // 1. Registry parity with COMMAND_HANDLERS
  const registered = new Set(Object.keys(COMMAND_REGISTRY));
  const ordered = new Set(COMMAND_ORDER);
  const handled = new Set(Object.keys(COMMAND_HANDLERS));
  assert.deepEqual(registered, handled);
  assert.deepEqual(ordered, handled);
  assert.ok(registered.has("config"));
  assert.ok(registered.has("doctor"));

  // Every registered command has non-empty summary and renders valid help text
  for (const name of COMMAND_ORDER) {
    const spec = COMMAND_REGISTRY[name];
    assert.ok(spec && spec.summary, `Missing spec summary for ${name}`);
    const help = formatCommandHelp(name);
    assert.ok(help && help.includes(`agent-memory ${name}`));
  }

  // 2. parseCliArgs handles --help, -h, help, config, and doctor --check-api --json
  assert.equal(parseCliArgs(["-h"]).action, "help");
  assert.equal(parseCliArgs(["--help"]).action, "help");
  assert.equal(parseCliArgs(["help"]).text, formatTopLevelHelp());
  assert.equal(parseCliArgs(["doctor", "--help"]).text, formatCommandHelp("doctor"));
  assert.equal(parseCliArgs(["--help", "doctor"]).text, formatCommandHelp("doctor"));
  const parsedDoctor = parseCliArgs(["doctor", "--check-api", "--json"]);
  assert.equal(parsedDoctor.action, "run");
  assert.equal(parsedDoctor.cmd, "doctor");
  assert.equal(parsedDoctor.flags["check-api"], true);
  assert.equal(parsedDoctor.flags.json, true);

  // 3. Per-command help for doctor lists --check-api and global options
  for (const args of [
    ["doctor", "--help"],
    ["doctor", "-h"],
    ["help", "doctor"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
    assert.equal(res.status, 0, `Expected exit 0 for ${args.join(" ")}`);
    assert.ok(res.stdout.includes("--check-api"), `doctor help missing --check-api`);
    assert.ok(res.stdout.includes("--json"), `doctor help missing --json`);
    assert.ok(res.stdout.includes("--language <lang>"), `doctor help missing --language`);
  }
});

test("CLI doctor runs strictly read-only diagnostics with pass, warn, fail, --json, --check-api, and exit codes", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");

  try {
    // Prepare a fully healthy setup: archive, git repo commit, installed targets, injected markers, API key
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## 画像与技术栈\n- Healthy test memory",
        index_md: "- [2026-12-23 | alma | alma:t1] test",
        summary: "initial healthy commit",
      }),
    });
    await installTargetIntegrations(cfg, {
      piExtensionSrc: path.resolve("extensions/pi-agent-memory.ts"),
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    injectTargets(cfg);

    const cfgPath = path.join(root, "healthy-config.json");
    const obeliskDbPath = path.join(root, "obelisk-healthy.sqlite");
    const obDb = new DatabaseSync(obeliskDbPath);
    obDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY);");
    obDb.close();
    const secretVal = "sk-doctor-secret-never-print-456";
    const keyFile = path.join(root, "doctor.key");
    fs.writeFileSync(keyFile, `${secretVal}\n`);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        apiUrl: "https://api.openai.com/v1/chat/completions",
        apiKeyFile: keyFile,
        sources: {
          ...cfg.sources,
          obelisk: { enable: true, dbPath: obeliskDbPath },
        },
        targets: cfg.targets,
      }),
    );

    const cleanEnv = { ...process.env };
    delete cleanEnv.AGENT_MEMORY_API_KEY;
    delete cleanEnv.AGENT_MEMORY_API_KEY_FILE;
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.AGENT_MEMORY_CONFIG;

    // 1. Healthy doctor run exits 0, produces valid JSON, and does not leak secrets or create files
    const beforeFiles = fs.readdirSync(cfg.dataDir).sort();
    const healthyRes = spawnSync(process.execPath, [cliPath, "doctor", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(healthyRes.status, 0, `Expected exit 0, stdout=${healthyRes.stdout}, stderr=${healthyRes.stderr}`);
    assert.ok(!healthyRes.stdout.includes(secretVal));
    assert.ok(!healthyRes.stderr.includes(secretVal));
    const healthyReport = JSON.parse(healthyRes.stdout);
    assert.equal(healthyReport.ok, true);
    assert.equal(healthyReport.summary.fail, 0);
    assert.ok(healthyReport.checks.some((c) => c.id === "runtime.sqlite" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "runtime.git" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "api.credentials" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "storage.archiveDb" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "storage.memoryRepo" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "source.alma" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "source.obelisk" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "source.antigravity" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "target.alma.mcp" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "target.alma.markers" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "target.antigravity.mcp" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "target.antigravity.markers" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "target.pi.extension" && c.status === "pass"));
    assert.ok(healthyReport.checks.some((c) => c.id === "target.pi.markers" && c.status === "pass"));
    assert.deepEqual(fs.readdirSync(cfg.dataDir).sort(), beforeFiles, "doctor must remain strictly read-only");

    // 2. Warning case: stale lock file (dead PID) produces warn with remediation, keeps lock untouched, exits 0
    fs.writeFileSync(
      cfg.lockPath,
      JSON.stringify({ pid: 999999, at: new Date(Date.now() - 3600_000).toISOString() }),
    );
    const staleLockRes = spawnSync(process.execPath, [cliPath, "doctor", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(staleLockRes.status, 0);
    const staleReport = JSON.parse(staleLockRes.stdout);
    const lockCheck = staleReport.checks.find((c) => c.id === "storage.lock.main");
    assert.equal(lockCheck.status, "warn");
    assert.match(lockCheck.message, /Stale lock file/);
    assert.ok(lockCheck.remediation && lockCheck.remediation.includes("rm -f"));
    assert.equal(fs.existsSync(cfg.lockPath), true, "doctor must NOT delete stale lock files");
    fs.unlinkSync(cfg.lockPath);

    // 3. Failure cases: missing API key, broken MCP JSON, corrupt source DB, unmatched marker block -> exit 1
    const brokenDir = path.join(root, "broken");
    fs.mkdirSync(brokenDir, { recursive: true });
    const corruptAlmaDb = path.join(brokenDir, "corrupt-alma.db");
    fs.writeFileSync(corruptAlmaDb, "not a sqlite file at all");
    const brokenAlmaDir = path.join(brokenDir, "alma");
    fs.mkdirSync(brokenAlmaDir, { recursive: true });
    fs.writeFileSync(path.join(brokenAlmaDir, "mcp.json"), "{ invalid json");
    const brokenMemoryFile = path.join(brokenAlmaDir, "MEMORY.md");
    fs.writeFileSync(brokenMemoryFile, "<!-- agent-memory:begin -->\nunclosed marker\n");

    const brokenCfgPath = path.join(brokenDir, "config.json");
    fs.writeFileSync(
      brokenCfgPath,
      JSON.stringify({
        dataDir: path.join(brokenDir, "new-state"),
        apiUrl: "https://api.openai.com/v1/chat/completions",
        sources: {
          alma: { enable: true, dbPath: corruptAlmaDb },
          obelisk: { enable: false },
          antigravity: { enable: false },
        },
        targets: {
          alma: { enable: true, dir: brokenAlmaDir, memoryFile: brokenMemoryFile },
          pi: { enable: false },
          antigravity: { enable: false },
        },
      }),
    );

    const failRes = spawnSync(process.execPath, [cliPath, "doctor", "--json", "--config", brokenCfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(failRes.status, 1, "doctor must exit 1 when critical checks fail");
    const failReport = JSON.parse(failRes.stdout);
    assert.equal(failReport.ok, false);
    assert.ok(failReport.summary.fail >= 3);
    assert.equal(failReport.checks.find((c) => c.id === "api.credentials")?.status, "warn");
    assert.equal(failReport.checks.find((c) => c.id === "source.alma")?.status, "fail");
    assert.equal(failReport.checks.find((c) => c.id === "target.alma.mcp")?.status, "fail");
    assert.equal(failReport.checks.find((c) => c.id === "target.alma.markers")?.status, "fail");
    // Ensure non-existent dataDir was NOT created by doctor
    assert.equal(fs.existsSync(path.join(brokenDir, "new-state")), false);
    for (const c of failReport.checks.filter((x) => x.status === "fail")) {
      assert.ok(c.remediation && c.remediation.length > 0, `Failed check ${c.id} missing remediation`);
    }

    // 4. Malformed config.json is reported as structured JSON fail with exit 1
    const badJsonCfg = path.join(brokenDir, "bad.json");
    fs.writeFileSync(badJsonCfg, "{bad");
    const badCfgRes = spawnSync(process.execPath, [cliPath, "doctor", "--json", "--config", badJsonCfg], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(badCfgRes.status, 1);
    const badCfgReport = JSON.parse(badCfgRes.stdout);
    assert.equal(badCfgReport.ok, false);
    assert.equal(badCfgReport.checks.find((c) => c.id === "config.file")?.status, "fail");

    // 5. Default runDoctor makes 0 network calls; --check-api probes /models and handles 200 / 401 / network error
    let fetchCalls = 0;
    const offlineReport = await runDoctor({
      cfg: loadConfig({ configPath: cfgPath }),
      checkApi: false,
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200 };
      },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(offlineReport.checks.some((c) => c.id === "api.endpoint"), false);

    let probedUrl = "";
    const onlineOk = await runDoctor({
      cfg: loadConfig({ configPath: cfgPath }),
      checkApi: true,
      fetchImpl: async (url) => {
        probedUrl = url;
        return { ok: true, status: 200 };
      },
    });
    assert.equal(probedUrl, "https://api.openai.com/v1/models");
    assert.equal(onlineOk.checks.find((c) => c.id === "api.endpoint")?.status, "pass");

    const onlineAuthFail = await runDoctor({
      cfg: loadConfig({ configPath: cfgPath }),
      checkApi: true,
      fetchImpl: async () => ({ ok: false, status: 401 }),
    });
    assert.equal(onlineAuthFail.ok, false);
    assert.equal(onlineAuthFail.checks.find((c) => c.id === "api.endpoint")?.status, "fail");

    const onlineNetErr = await runDoctor({
      cfg: loadConfig({ configPath: cfgPath }),
      checkApi: true,
      fetchImpl: async () => {
        throw new Error(`connect ECONNREFUSED using ${secretVal}`);
      },
    });
    const netCheck = onlineNetErr.checks.find((c) => c.id === "api.endpoint");
    assert.equal(netCheck?.status, "fail");
    assert.ok(!netCheck.message.includes(secretVal), "doctor must redact secrets from network error messages");

    // 6. Enabled claude, codex, and cursor targets are checked cleanly by doctor
    const newTargetsDir = path.join(root, "new-targets");
    const claudeDir = path.join(newTargetsDir, ".claude");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const claudeMcp = path.join(newTargetsDir, ".claude.json");
    const codexDir = path.join(newTargetsDir, ".codex");
    const codexFile = path.join(codexDir, "AGENTS.md");
    const codexToml = path.join(codexDir, "config.toml");
    const cursorDir = path.join(newTargetsDir, ".cursor");
    const cursorMcp = path.join(cursorDir, "mcp.json");
    const newTargetsCfg = loadConfig({
      configPath: path.join(newTargetsDir, "nonexistent.json"),
      dataDir: cfg.dataDir,
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: true, dir: claudeDir, claudeFile, mcpConfigPath: claudeMcp },
        codex: { enable: true, dir: codexDir, agentsFile: codexFile, configPath: codexToml },
        cursor: { enable: true, dir: cursorDir, mcpConfigPath: cursorMcp },
      },
    });
    await installTargetIntegrations(newTargetsCfg, { mcpCommand: "/bin/mock-mcp" });
    injectTargets(newTargetsCfg);
    const newTargetsReport = await runDoctor({ cfg: newTargetsCfg });
    assert.equal(newTargetsReport.ok, true);
    assert.equal(newTargetsReport.checks.find((c) => c.id === "target.claude.mcp")?.status, "pass");
    assert.equal(newTargetsReport.checks.find((c) => c.id === "target.claude.markers")?.status, "pass");
    assert.equal(newTargetsReport.checks.find((c) => c.id === "target.codex.mcp")?.status, "pass");
    assert.equal(newTargetsReport.checks.find((c) => c.id === "target.codex.markers")?.status, "pass");
    assert.equal(newTargetsReport.checks.find((c) => c.id === "target.cursor.mcp")?.status, "pass");

    // 7. TTY formatter renders [PASS]/[WARN]/[FAIL] and Fix: lines cleanly
    const ttyDoctor = formatOutput("doctor", failReport, { isTTY: true, json: false });
    assert.equal(ttyDoctor, formatDoctorTty(failReport));
    assert.match(ttyDoctor, /Agent Memory Doctor/);
    assert.match(ttyDoctor, /\[WARN\] api\.credentials:/);
    assert.match(ttyDoctor, /\[FAIL\] source\.alma:/);
    assert.match(ttyDoctor, /Fix:/);
    assert.match(ttyDoctor, /Summary:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Shared canonical helpers (isLoopbackUrl, buildConfigOverrides, inspectMarkerBlock, inspectCodexMcpToml) and doctor edge cases", async () => {
  // 1. isLoopbackUrl
  assert.equal(isLoopbackUrl("http://localhost:11434/v1/chat/completions"), true);
  assert.equal(isLoopbackUrl("http://127.0.0.1:8080/v1/chat/completions"), true);
  assert.equal(isLoopbackUrl("http://127.0.1.1:8080/v1/chat/completions"), true);
  assert.equal(isLoopbackUrl("http://[::1]:11434/v1/chat/completions"), true);
  assert.equal(isLoopbackUrl("https://api.openai.com/v1/chat/completions"), false);
  assert.equal(isLoopbackUrl("http://192.168.1.10:11434/v1"), false);
  assert.equal(isLoopbackUrl("not-a-url"), false);
  assert.equal(isLoopbackUrl(""), false);

  // 2. buildConfigOverrides
  assert.deepEqual(buildConfigOverrides(), {});
  assert.deepEqual(buildConfigOverrides({ configPath: "/tmp/cfg.json" }), {
    configPath: "/tmp/cfg.json",
    strictConfig: true,
  });
  assert.deepEqual(buildConfigOverrides({ language: "en" }), { language: "en" });
  assert.deepEqual(buildConfigOverrides({ configPath: "/tmp/cfg.json", language: "ja" }), {
    configPath: "/tmp/cfg.json",
    strictConfig: true,
    language: "ja",
  });

  // 3. inspectMarkerBlock covers all five canonical states
  assert.equal(inspectMarkerBlock("# Plain markdown\n").status, "missing");
  assert.equal(inspectMarkerBlock(`${MARKER_BEGIN}\nbody without end\n`).status, "unmatched_begin");
  assert.equal(inspectMarkerBlock(`stray tail\n${MARKER_END}\n`).status, "stray_end");
  assert.equal(inspectMarkerBlock(`${MARKER_END}\nmiddle\n${MARKER_BEGIN}\n`).status, "reversed");

  const validText = `top\n<!--  AGENT-MEMORY : BEGIN  -->\nbody\n${MARKER_END}\nmore\n${MARKER_END}\nbottom`;
  const validInspection = inspectMarkerBlock(validText);
  assert.equal(validInspection.status, "valid");
  assert.equal(validText.slice(0, validInspection.beginIndex), "top\n");
  assert.equal(validText.slice(validInspection.endEnd), "\nbottom");

  // 4. inspectCodexMcpToml handles quoted server names, multiline values with '[', and fake headers
  const complexToml = [
    'system_prompt = """',
    '[mcp_servers."my.server"]',
    'command = "fake-inside-multiline"',
    '"""',
    "",
    '[mcp_servers."my.server"] # quoted dotted server name',
    'description = """',
    "[not_a_table_header]",
    'command = "fake-inside-section-multiline"',
    '"""',
    "args = [",
    '  "--flag",',
    '  ["nested-bracket-line"]',
    "]",
    'command = "/opt/bin/agent-memory-mcp" # inline comment',
    "",
    "[mcp_servers.'literal.server']",
    "command = '/usr/local/bin/literal-mcp'",
    "",
    '[mcp_servers."escaped\\"name"]',
    'command = """',
    '/opt/multiline/mcp"""',
    "",
    "[mcp_servers.no-command]",
    'args = ["--stdio"]',
    "",
    "[mcp_servers.empty-command]",
    'command = ""',
    "",
  ].join("\n");

  assert.deepEqual(inspectCodexMcpToml(complexToml, "my.server"), {
    found: true,
    command: "/opt/bin/agent-memory-mcp",
  });
  assert.deepEqual(inspectCodexMcpToml(complexToml, "literal.server"), {
    found: true,
    command: "/usr/local/bin/literal-mcp",
  });
  assert.deepEqual(inspectCodexMcpToml(complexToml, 'escaped"name'), {
    found: true,
    command: "/opt/multiline/mcp",
  });
  assert.deepEqual(inspectCodexMcpToml(complexToml, "no-command"), {
    found: true,
    command: null,
  });
  assert.deepEqual(inspectCodexMcpToml(complexToml, "empty-command"), {
    found: true,
    command: "",
  });
  assert.deepEqual(inspectCodexMcpToml(complexToml, "missing-server"), {
    found: false,
    command: null,
  });

  // 5. runDoctor exercises shared marker & Codex TOML helpers end-to-end (strictly read-only)
  const root = makeTempDir("agent-memory-doctor-helpers-");
  try {
    const codexDir = path.join(root, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexToml, complexToml);
    const agentsFile = path.join(codexDir, "AGENTS.md");

    const makeDoctorCfg = (serverName) =>
      loadConfig({
        configPath: path.join(root, "nonexistent.json"),
        dataDir: path.join(root, "state"),
        apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: false },
          pi: { enable: false },
          antigravity: { enable: false },
          codex: {
            enable: true,
            dir: codexDir,
            agentsFile,
            configPath: codexToml,
            mcpServerName: serverName,
          },
        },
      });

    // Quoted server name + multiline values with '[' pass in doctor without modifying config.toml
    fs.writeFileSync(agentsFile, `${MARKER_BEGIN}\nhello\n${MARKER_END}\n`);
    const codexPassReport = await runDoctor({ cfg: makeDoctorCfg("my.server") });
    const codexMcpCheck = codexPassReport.checks.find((c) => c.id === "target.codex.mcp");
    assert.equal(codexMcpCheck?.status, "pass");
    assert.match(codexMcpCheck?.message, /\/opt\/bin\/agent-memory-mcp/);
    assert.equal(fs.readFileSync(codexToml, "utf8"), complexToml);

    // Missing/empty command in Codex TOML produces warn
    const codexEmptyCmdReport = await runDoctor({ cfg: makeDoctorCfg("empty-command") });
    assert.equal(codexEmptyCmdReport.checks.find((c) => c.id === "target.codex.mcp")?.status, "warn");

    // All five marker outcomes in checkMarkerFile
    const markerCases = [
      { content: "# No markers yet\n", status: "warn", pattern: /without an agent-memory marker block/ },
      { content: `${MARKER_BEGIN}\nunclosed\n`, status: "fail", pattern: /unmatched/ },
      { content: `stray\n${MARKER_END}\n`, status: "fail", pattern: /stray/ },
      { content: `${MARKER_END}\n${MARKER_BEGIN}\n`, status: "fail", pattern: /before/ },
      { content: `${MARKER_BEGIN}\nok\n${MARKER_END}\n`, status: "pass", pattern: /marker block is valid/ },
    ];
    for (const tc of markerCases) {
      fs.writeFileSync(agentsFile, tc.content);
      const report = await runDoctor({ cfg: makeDoctorCfg("my.server") });
      const check = report.checks.find((c) => c.id === "target.codex.markers");
      assert.equal(check?.status, tc.status, `Expected ${tc.status} for marker case: ${tc.pattern}`);
      assert.match(check?.message, tc.pattern);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runDoctor handles memoryRepo states (clean, dirty, unborn, corrupt, bare), ordering, and concurrent API overlap", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-doctor-concurrent-"));
  try {
    const makeBaseCfg = (dataDir) =>
      loadConfig({
        configPath: path.join(root, "nonexistent.json"),
        dataDir,
        apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: { alma: { enable: false }, pi: { enable: false }, antigravity: { enable: false } },
      });

    // 1. Clean repository -> pass with 7-char short HEAD
    const cleanDataDir = path.join(root, "clean-data");
    const cleanCfg = makeBaseCfg(cleanDataDir);
    fs.mkdirSync(cleanCfg.repoDir, { recursive: true });
    execFileSync("git", ["-C", cleanCfg.repoDir, "init", "-q"]);
    execFileSync("git", ["-C", cleanCfg.repoDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", cleanCfg.repoDir, "config", "user.name", "Test"]);
    fs.writeFileSync(path.join(cleanCfg.repoDir, "MEMORY.md"), "# Memory\n");
    execFileSync("git", ["-C", cleanCfg.repoDir, "add", "MEMORY.md"]);
    execFileSync("git", ["-C", cleanCfg.repoDir, "commit", "-q", "-m", "initial"]);
    const expectedHead = execFileSync("git", ["-C", cleanCfg.repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    })
      .trim()
      .slice(0, 7);

    const cleanReport = await runDoctor({ cfg: cleanCfg });
    const cleanRepoCheck = cleanReport.checks.find((c) => c.id === "storage.memoryRepo");
    assert.equal(cleanRepoCheck?.status, "pass");
    assert.equal(cleanRepoCheck?.message, `memory Git repository is clean (HEAD ${expectedHead})`);

    // Verify exact check ordering (offline)
    assert.deepEqual(
      cleanReport.checks.map((c) => c.id),
      [
        "runtime.sqlite",
        "runtime.git",
        "config.file",
        "config.warnings",
        "api.credentials",
        "storage.dataDir",
        "storage.archiveDb",
        "storage.memoryRepo",
        "storage.lock.main",
        "storage.lock.dream",
      ],
    );

    // 2. Dirty repository (1 path and 2 paths) -> warn with exact path count and 7-char HEAD
    fs.writeFileSync(path.join(cleanCfg.repoDir, "untracked1.md"), "draft\n");
    const dirty1Report = await runDoctor({ cfg: cleanCfg });
    const dirty1Check = dirty1Report.checks.find((c) => c.id === "storage.memoryRepo");
    assert.equal(dirty1Check?.status, "warn");
    assert.equal(
      dirty1Check?.message,
      `memory Git repository has uncommitted changes (1 path, HEAD ${expectedHead})`,
    );

    fs.writeFileSync(path.join(cleanCfg.repoDir, "MEMORY.md"), "# Memory updated\n");
    const dirty2Report = await runDoctor({ cfg: cleanCfg });
    const dirty2Check = dirty2Report.checks.find((c) => c.id === "storage.memoryRepo");
    assert.equal(dirty2Check?.status, "warn");
    assert.equal(
      dirty2Check?.message,
      `memory Git repository has uncommitted changes (2 paths, HEAD ${expectedHead})`,
    );

    // 3. Unborn repository (git init, no commits -> # branch.oid (initial)) -> warn
    const unbornDataDir = path.join(root, "unborn-data");
    const unbornCfg = makeBaseCfg(unbornDataDir);
    fs.mkdirSync(unbornCfg.repoDir, { recursive: true });
    execFileSync("git", ["-C", unbornCfg.repoDir, "init", "-q"]);
    const unbornReport = await runDoctor({ cfg: unbornCfg });
    const unbornCheck = unbornReport.checks.find((c) => c.id === "storage.memoryRepo");
    assert.equal(unbornCheck?.status, "warn");
    assert.match(unbornCheck?.message, /exists but has no commits yet/);
    assert.equal(unbornCheck?.remediation, "agent-memory dream");

    // 4. Corrupt repository (broken .git file) -> fail
    const corruptDataDir = path.join(root, "corrupt-data");
    const corruptCfg = makeBaseCfg(corruptDataDir);
    fs.mkdirSync(corruptCfg.repoDir, { recursive: true });
    fs.writeFileSync(path.join(corruptCfg.repoDir, ".git"), "gitdir: /nonexistent/corrupt/path\n");
    const corruptReport = await runDoctor({ cfg: corruptCfg });
    const corruptCheck = corruptReport.checks.find((c) => c.id === "storage.memoryRepo");
    assert.equal(corruptReport.ok, false);
    assert.equal(corruptCheck?.status, "fail");
    assert.match(corruptCheck?.message, /invalid or corrupt/);

    // 5. Bare repository (core.bare = true inside .git/config) -> fail
    const bareDataDir = path.join(root, "bare-data");
    const bareCfg = makeBaseCfg(bareDataDir);
    fs.mkdirSync(bareCfg.repoDir, { recursive: true });
    execFileSync("git", ["-C", bareCfg.repoDir, "init", "-q"]);
    execFileSync("git", ["-C", bareCfg.repoDir, "config", "core.bare", "true"]);
    const bareReport = await runDoctor({ cfg: bareCfg });
    const bareCheck = bareReport.checks.find((c) => c.id === "storage.memoryRepo");
    assert.equal(bareReport.ok, false);
    assert.equal(bareCheck?.status, "fail");
    assert.match(bareCheck?.message, /invalid or corrupt/);

    // 6. Early return on invalid config still awaits runtime.git and preserves check ordering
    const invalidCfgPath = path.join(root, "invalid-config.json");
    fs.writeFileSync(invalidCfgPath, "{ not valid json");
    const invalidCfgReport = await runDoctor({ configPath: invalidCfgPath });
    assert.equal(invalidCfgReport.ok, false);
    assert.deepEqual(
      invalidCfgReport.checks.map((c) => c.id),
      ["runtime.sqlite", "runtime.git", "config.file"],
    );
    assert.equal(invalidCfgReport.checks[1].status, "pass");
    assert.equal(invalidCfgReport.checks[2].status, "fail");

    // 7. Concurrent overlap with delayed fetchImpl and exact check ordering with checkApi: true
    fs.writeFileSync(
      cleanCfg.lockPath,
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
    );
    const events = [];
    const overlapReport = await runDoctor({
      cfg: cleanCfg,
      checkApi: true,
      fetchImpl: async () => {
        events.push("fetch:start");
        await new Promise((resolve) => setTimeout(resolve, 100));
        events.push("fetch:end");
        return { ok: true, status: 200 };
      },
      killFn: () => {
        events.push("lock:check");
        return true;
      },
    });
    fs.unlinkSync(cleanCfg.lockPath);

    assert.deepEqual(
      events,
      ["fetch:start", "lock:check", "fetch:end"],
      "local checks must run concurrently while checkApiEndpoint is awaiting fetchImpl",
    );
    assert.deepEqual(
      overlapReport.checks.map((c) => c.id),
      [
        "runtime.sqlite",
        "runtime.git",
        "config.file",
        "config.warnings",
        "api.credentials",
        "api.endpoint",
        "storage.dataDir",
        "storage.archiveDb",
        "storage.memoryRepo",
        "storage.lock.main",
        "storage.lock.dream",
      ],
    );
    assert.equal(overlapReport.checks.find((c) => c.id === "api.endpoint")?.status, "pass");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor local-mode keyless warning vs --check-api fail, PRAGMA quick_check, and FTS5 drift + rebuild", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-doctor-integrity-"));
  try {
    const dataDir = path.join(root, "state");
    fs.mkdirSync(dataDir, { recursive: true });
    const almaDbPath = path.join(root, "alma.db");
    const obeliskDbPath = path.join(root, "obelisk.db");

    // Create valid Alma and Obelisk SQLite DBs
    const almaDb = new DatabaseSync(almaDbPath);
    almaDb.exec("CREATE TABLE chat_threads (id TEXT PRIMARY KEY);");
    almaDb.close();
    const obeliskDb = new DatabaseSync(obeliskDbPath);
    obeliskDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY);");
    obeliskDb.close();

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        apiUrl: "https://api.openai.com/v1/chat/completions",
        sources: {
          alma: { enable: true, dbPath: almaDbPath },
          obelisk: { enable: true, dbPath: obeliskDbPath },
          antigravity: { enable: false },
        },
        targets: {
          alma: { enable: false },
          pi: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    const cfg = loadConfig({ configPath: cfgPath, apiKey: "" });
    const cleanEnv = { ...process.env };
    delete cleanEnv.AGENT_MEMORY_API_KEY;
    delete cleanEnv.AGENT_MEMORY_API_KEY_FILE;
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.AGENT_MEMORY_CONFIG;

    // Seed archive.sqlite with messages + active & forgotten explicit memories
    withArchiveDb(cfg.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          {
            id: "sess-1",
            source: "pi",
            title: "Integrity Test",
            project: "/tmp/proj",
            created_at_ms: 1700000000000,
            updated_at_ms: 1700000001000,
          },
        ],
        messages: [
          {
            id: "msg-1",
            session_id: "sess-1",
            source: "pi",
            role: "user",
            content: "Check SQLite quick_check and FTS5 parity",
            created_at_ms: 1700000000500,
          },
          {
            id: "msg-2",
            session_id: "sess-1",
            source: "pi",
            role: "assistant",
            content: "Verified FTS5 search index integrity",
            created_at_ms: 1700000001000,
          },
        ],
      });
      saveExplicitMemory(db, { content: "Always use Nix flakes", category: "tooling" });
      const doomed = saveExplicitMemory(db, { content: "Temporary note to forget", category: "temp" });
      forgetExplicitMemory(db, { id: doomed.id });
    });

    // 1. Keyless local-mode doctor exits 0 with api.credentials = warn, storage.archiveDb = pass
    const cliPath = path.resolve(process.cwd(), "bin/agent-memory.mjs");
    const localRes = spawnSync(process.execPath, [cliPath, "doctor", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.equal(localRes.status, 0, `Expected exit 0 in keyless local mode: ${localRes.stdout}`);
    const localReport = JSON.parse(localRes.stdout);
    assert.equal(localReport.ok, true);
    assert.equal(localReport.checks.find((c) => c.id === "api.credentials")?.status, "warn");
    assert.equal(localReport.checks.find((c) => c.id === "storage.archiveDb")?.status, "pass");
    assert.match(localReport.checks.find((c) => c.id === "storage.archiveDb")?.message || "", /quick_check ok, FTS5 ok/);
    assert.equal(localReport.checks.find((c) => c.id === "source.alma")?.status, "pass");
    assert.equal(localReport.checks.find((c) => c.id === "source.obelisk")?.status, "pass");

    // 2. --check-api without credentials keeps api.credentials = fail (and HTTP 403 fails api.endpoint)
    const checkApiNoKey = await runDoctor({
      cfg: loadConfig({ configPath: cfgPath, apiKey: "" }),
      checkApi: true,
      fetchImpl: async () => ({ ok: false, status: 403 }),
    });
    assert.equal(checkApiNoKey.ok, false);
    assert.equal(checkApiNoKey.checks.find((c) => c.id === "api.credentials")?.status, "fail");
    assert.equal(checkApiNoKey.checks.find((c) => c.id === "api.endpoint")?.status, "fail");

    // 3. Introduce FTS5 drift in both messages_fts and explicit_memories_fts
    withArchiveDb(cfg.archiveDbPath, (db) => {
      db.prepare(
        `INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, created_at, created_at_ms)
         VALUES ('msg-drifted', 'sess-1', 2, 'pi', 'user', 'Unindexed message', 'unindexed message', '2026-01-01T00:00:00.000Z', 1700000002000)`,
      ).run();
      db.exec("DELETE FROM explicit_memories_fts;");
    });

    const driftedReport = await runDoctor({ cfg: loadConfig({ configPath: cfgPath, apiKey: "" }) });
    assert.equal(driftedReport.ok, false);
    const driftedCheck = driftedReport.checks.find((c) => c.id === "storage.archiveDb");
    assert.equal(driftedCheck?.status, "fail");
    assert.match(driftedCheck?.message || "", /messages_fts row count mismatch/);
    assert.match(driftedCheck?.message || "", /explicit_memories_fts row count mismatch/);
    assert.equal(driftedCheck?.remediation, "agent-memory doctor --fix");

    // 4. Rebuild via doctor --fix and verify both FTS5 indexes recover cleanly
    const fixedReport = await runDoctor({
      cfg: loadConfig({ configPath: cfgPath, apiKey: "" }),
      fix: true,
    });
    assert.equal(fixedReport.ok, true);
    assert.equal(fixedReport.checks.find((c) => c.id === "storage.archiveDb")?.status, "pass");
    assert.ok(fixedReport.fixes.applied.some((f) => f.id === "storage.archiveDb" && f.action === "rebuild_fts5"));
    withReadonlyDb(cfg.archiveDbPath, (db) => {
      const m = db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'unindexed'").all();
      assert.equal(m.length, 1);
      const e = db.prepare("SELECT memory_id FROM explicit_memories_fts WHERE explicit_memories_fts MATCH 'flakes'").all();
      assert.equal(e.length, 1);
      const forgotten = db.prepare("SELECT memory_id FROM explicit_memories_fts WHERE explicit_memories_fts MATCH 'Temporary'").all();
      assert.equal(forgotten.length, 0);
    });

    // 5. Corrupt SQLite page fails PRAGMA quick_check on archive.sqlite and Obelisk source
    // Create a multi-page DB and corrupt a payload page so quick_check fails
    const corruptObeliskDb = path.join(root, "corrupt-obelisk.db");
    const cdb = new DatabaseSync(corruptObeliskDb);
    cdb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
    const ins = cdb.prepare("INSERT INTO items (body) VALUES (?)");
    for (let i = 0; i < 80; i += 1) {
      ins.run(`payload-${i}-${"x".repeat(200)}`);
    }
    cdb.close();
    const buf = fs.readFileSync(corruptObeliskDb);
    // Corrupt bytes in the last page so header/sqlite_master remain readable but quick_check fails
    for (let i = buf.length - 512; i < buf.length; i += 1) {
      buf[i] = 0xff;
    }
    fs.writeFileSync(corruptObeliskDb, buf);

    const corruptCfg = loadConfig({
      configPath: cfgPath,
      apiKey: "",
      sources: {
        alma: { enable: true, dbPath: corruptObeliskDb },
        obelisk: { enable: true, dbPath: corruptObeliskDb },
        antigravity: { enable: false },
      },
    });
    const corruptSourceReport = await runDoctor({ cfg: corruptCfg });
    assert.equal(corruptSourceReport.ok, false);
    assert.equal(corruptSourceReport.checks.find((c) => c.id === "source.alma")?.status, "fail");
    assert.equal(corruptSourceReport.checks.find((c) => c.id === "source.obelisk")?.status, "fail");

    // Also verify rebuildArchiveFts helper directly
    const rebuildStats = rebuildArchiveFts(cfg.archiveDbPath);
    assert.equal(rebuildStats.messagesCount, 3);
    assert.equal(rebuildStats.explicitMemoriesCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor detects unmanaged disabled targets and uninstall-targets --target removes them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-unmanaged-targets-"));
  try {
    const dataDir = path.join(root, "state");
    fs.mkdirSync(dataDir, { recursive: true });
    const claudeDir = path.join(root, ".claude");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const claudeMcp = path.join(root, ".claude.json");
    const codexDir = path.join(root, ".codex");
    const codexFile = path.join(codexDir, "AGENTS.md");
    const codexToml = path.join(codexDir, "config.toml");
    const cursorDir = path.join(root, ".cursor");
    const cursorMcp = path.join(cursorDir, "mcp.json");

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: false },
          pi: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false, dir: claudeDir, claudeFile, mcpConfigPath: claudeMcp },
          codex: { enable: false, dir: codexDir, agentsFile: codexFile, configPath: codexToml },
          cursor: { enable: false, dir: cursorDir, mcpConfigPath: cursorMcp },
        },
      }),
    );

    const cfg = loadConfig({ configPath: cfgPath });

    // Install claude, codex, cursor via --target even though all have enable: false
    await installTargetIntegrations(cfg, {
      targets: ["claude", "codex", "cursor"],
      mcpCommand: "/bin/mock-mcp",
    });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claudeFile, "User notes\n<!-- agent-memory:begin -->\nhello\n<!-- agent-memory:end -->\n");

    // doctor should warn about unmanaged disabled targets with remediation pointing to uninstall-targets --target
    const report = await runDoctor({ cfg });
    assert.equal(report.ok, true);
    const claudeMcpCheck = report.checks.find((c) => c.id === "target.claude.mcp");
    const claudeMarkersCheck = report.checks.find((c) => c.id === "target.claude.markers");
    const codexMcpCheck = report.checks.find((c) => c.id === "target.codex.mcp");
    const cursorMcpCheck = report.checks.find((c) => c.id === "target.cursor.mcp");
    assert.equal(claudeMcpCheck?.status, "warn");
    assert.equal(claudeMcpCheck?.unmanaged, true);
    assert.match(claudeMcpCheck?.remediation || "", /uninstall-targets --target claude/);
    assert.equal(claudeMarkersCheck?.status, "warn");
    assert.match(claudeMarkersCheck?.remediation || "", /uninstall-targets --target claude/);
    assert.equal(codexMcpCheck?.status, "warn");
    assert.match(codexMcpCheck?.remediation || "", /uninstall-targets --target codex/);
    assert.equal(cursorMcpCheck?.status, "warn");
    assert.match(cursorMcpCheck?.remediation || "", /uninstall-targets --target cursor/);

    // Uninstall claude and codex via CLI `uninstall-targets --target claude --target codex`
    const cliPath = path.resolve(process.cwd(), "bin/agent-memory.mjs");
    const uninstallRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath, "--target", "claude", "--target", "codex"],
      { encoding: "utf8" },
    );
    assert.equal(uninstallRes.status, 0, `uninstall-targets failed: ${uninstallRes.stderr}`);
    const uninstallOut = JSON.parse(uninstallRes.stdout);
    assert.equal(uninstallOut.claudeMcp?.changed, true);
    assert.equal(uninstallOut.markers?.claude?.changed, true);
    assert.equal(uninstallOut.codexMcp?.changed, true);
    assert.equal(uninstallOut.cursorMcp, undefined, "unselected cursor target must not be touched");

    // Re-run doctor: claude & codex unmanaged warnings are gone, cursor warning remains
    const afterReport = await runDoctor({ cfg });
    assert.equal(afterReport.checks.some((c) => c.id === "target.claude.mcp"), false);
    assert.equal(afterReport.checks.some((c) => c.id === "target.claude.markers"), false);
    assert.equal(afterReport.checks.some((c) => c.id === "target.codex.mcp"), false);
    assert.equal(afterReport.checks.find((c) => c.id === "target.cursor.mcp")?.status, "warn");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor --fix applies safe repairs and respects all safety guardrails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-doctor-fix-"));
  try {
    // Part A: Safe repairs (missing dataDir, stale lock, missing enabled targets including Pi extension)
    const missingDataDir = path.join(root, "new-state");
    const piDir = path.join(root, ".pi");
    const claudeDir = path.join(root, ".claude");
    const claudeMcp = path.join(root, ".claude.json");
    const codexDir = path.join(root, ".codex");
    const codexToml = path.join(codexDir, "config.toml");

    const cfgA = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir: missingDataDir,
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        antigravity: { enable: false },
        pi: { enable: true, dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
        claude: { enable: true, dir: claudeDir, claudeFile: path.join(claudeDir, "CLAUDE.md"), mcpConfigPath: claudeMcp },
        codex: { enable: true, dir: codexDir, agentsFile: path.join(codexDir, "AGENTS.md"), configPath: codexToml },
        cursor: { enable: false },
      },
    });

    // Default doctor (fix: false) must remain strictly read-only
    const readonlyReport = await runDoctor({ cfg: cfgA });
    assert.equal(fs.existsSync(missingDataDir), false, "default doctor must not create dataDir");
    assert.equal(fs.existsSync(claudeMcp), false, "default doctor must not create target configs");
    assert.equal(readonlyReport.fixes, undefined);

    // Run doctor --fix
    const fixReportA = await runDoctor({ cfg: cfgA, fix: true });
    assert.equal(fs.existsSync(missingDataDir), true, "doctor --fix must create missing dataDir");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(missingDataDir).mode & 0o777, 0o700, "dataDir must have mode 0700");
    }
    assert.equal(fixReportA.checks.find((c) => c.id === "storage.dataDir")?.status, "pass");
    assert.equal(fixReportA.checks.find((c) => c.id === "target.pi.extension")?.status, "pass");
    assert.equal(fixReportA.checks.find((c) => c.id === "target.claude.mcp")?.status, "pass");
    assert.equal(fixReportA.checks.find((c) => c.id === "target.codex.mcp")?.status, "pass");
    assert.ok(fixReportA.fixes.applied.some((f) => f.id === "storage.dataDir"));
    assert.ok(fixReportA.fixes.applied.some((f) => f.id === "target.pi.extension"));
    assert.ok(fixReportA.fixes.applied.some((f) => f.id === "target.claude.mcp"));
    assert.ok(fixReportA.fixes.applied.some((f) => f.id === "target.codex.mcp"));

    // Verify stale lock is removed by --fix
    fs.writeFileSync(
      cfgA.lockPath,
      JSON.stringify({ pid: 999999, at: new Date(Date.now() - 3600_000).toISOString() }),
    );
    const staleFixReport = await runDoctor({ cfg: cfgA, fix: true });
    assert.equal(fs.existsSync(cfgA.lockPath), false, "doctor --fix must remove stale lock");
    assert.ok(staleFixReport.fixes.applied.some((f) => f.id === "storage.lock.main"));
    const ttyFixOut = formatDoctorTty(staleFixReport);
    assert.match(ttyFixOut, /Fixes:/);
    assert.match(ttyFixOut, /\[FIXED\] storage\.lock\.main:/);

    // Part B: Safety guardrails — active lock, corrupt SQLite, corrupt JSON/TOML/marker files
    const guardDir = path.join(root, "guard");
    const guardState = path.join(guardDir, "state");
    fs.mkdirSync(guardState, { recursive: true });
    const badClaudeMcp = path.join(guardDir, ".claude.json");
    const badCodexDir = path.join(guardDir, ".codex");
    const badCodexToml = path.join(badCodexDir, "config.toml");
    const badAlmaDir = path.join(guardDir, ".alma");
    const badAlmaMarkers = path.join(badAlmaDir, "MEMORY.md");
    fs.mkdirSync(badCodexDir, { recursive: true });
    fs.mkdirSync(badAlmaDir, { recursive: true });
    const rawBadJson = "{ broken json";
    const rawBadToml = "[mcp_servers.agent-memory\ncommand = \"unclosed";
    const rawBadMarker = "user text\n<!-- agent-memory:begin -->\nunclosed block\n";
    fs.writeFileSync(badClaudeMcp, rawBadJson);
    fs.writeFileSync(badCodexToml, rawBadToml);
    fs.writeFileSync(badAlmaMarkers, rawBadMarker);

    const cfgGuard = loadConfig({
      configPath: path.join(guardDir, "nonexistent.json"),
      dataDir: guardState,
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: true, dir: badAlmaDir, memoryFile: badAlmaMarkers },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: true, dir: path.join(guardDir, ".claude"), mcpConfigPath: badClaudeMcp },
        codex: { enable: true, dir: badCodexDir, configPath: badCodexToml },
        cursor: { enable: false },
      },
    });

    // Seed drifted FTS5 + active lock held by current PID
    withArchiveDb(cfgGuard.archiveDbPath, (db) => {
      ingestBatch(db, {
        sessions: [
          { id: "s1", source: "pi", title: "Guard", created_at_ms: 1700000000000, updated_at_ms: 1700000000000 },
        ],
        messages: [
          { id: "m1", session_id: "s1", source: "pi", role: "user", content: "hello", created_at_ms: 1700000000000 },
        ],
      });
      db.prepare(
        `INSERT INTO messages (id, session_id, turn_index, source, role, content, search_text, created_at, created_at_ms)
         VALUES ('m2', 's1', 1, 'pi', 'user', 'drifted', 'drifted', '2026-01-01T00:00:00.000Z', 1700000001000)`,
      ).run();
    });
    fs.writeFileSync(
      cfgGuard.lockPath,
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
    );

    const guardReport = await runDoctor({ cfg: cfgGuard, fix: true });
    // Active lock must NOT be removed and must prevent FTS5 rebuild
    assert.equal(fs.existsSync(cfgGuard.lockPath), true, "doctor --fix must NEVER delete an active lock");
    assert.ok(guardReport.fixes.skipped.some((s) => s.id === "storage.lock.main"));
    assert.ok(guardReport.fixes.skipped.some((s) => s.id === "storage.archiveDb" && /active lock/i.test(s.message)));
    // Corrupt JSON, TOML, and marker files must NEVER be overwritten
    assert.equal(fs.readFileSync(badClaudeMcp, "utf8"), rawBadJson);
    assert.equal(fs.readFileSync(badCodexToml, "utf8"), rawBadToml);
    assert.equal(fs.readFileSync(badAlmaMarkers, "utf8"), rawBadMarker);
    assert.ok(guardReport.fixes.skipped.some((s) => s.id === "target.claude.mcp"));
    assert.ok(guardReport.fixes.skipped.some((s) => s.id === "target.codex.mcp"));
    assert.ok(guardReport.fixes.skipped.some((s) => s.id === "target.alma.markers"));
    assert.match(formatDoctorTty(guardReport), /\[SKIPPED\] storage\.lock\.main:/);

    // Corrupt SQLite file must skip FTS5 rebuild even with no lock
    fs.unlinkSync(cfgGuard.lockPath);
    fs.writeFileSync(cfgGuard.archiveDbPath, "corrupt sqlite bytes");
    const corruptFixReport = await runDoctor({ cfg: cfgGuard, fix: true });
    assert.ok(
      corruptFixReport.fixes.skipped.some(
        (s) => s.id === "storage.archiveDb" && /quick_check/i.test(s.message),
      ),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor reports claude, codex, and cursor sources read-only without creating missing directories", async () => {
  assert.equal(getDefaultCursorStorageDir("darwin", {}), "~/Library/Application Support/Cursor/User");
  assert.equal(
    getDefaultCursorStorageDir("linux", { XDG_CONFIG_HOME: "/tmp/xdg-cfg" }),
    path.join("/tmp/xdg-cfg", "Cursor", "User"),
  );
  assert.equal(
    getDefaultCursorStorageDir("win32", { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }),
    path.join("C:\\Users\\dev\\AppData\\Roaming", "Cursor", "User"),
  );

  const root = makeTempDir("agent-memory-doctor-native-");
  try {
    const missingClaude = path.join(root, "missing-claude");
    const missingCodex = path.join(root, "missing-codex");
    const missingCursor = path.join(root, "missing-cursor");

    const missingCfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir: path.join(root, "state"),
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
        claude: { enable: true, projectsDir: missingClaude },
        codex: { enable: true, sessionsDir: missingCodex },
        cursor: { enable: true, storageDir: missingCursor },
      },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: { enable: false },
      },
    });

    const warnReport = await runDoctor({ cfg: missingCfg });
    assert.equal(warnReport.ok, true);
    assert.equal(warnReport.checks.find((c) => c.id === "source.claude")?.status, "warn");
    assert.equal(warnReport.checks.find((c) => c.id === "source.codex")?.status, "warn");
    assert.equal(warnReport.checks.find((c) => c.id === "source.cursor")?.status, "warn");
    assert.equal(fs.existsSync(missingClaude), false, "doctor must not create missing Claude directory");
    assert.equal(fs.existsSync(missingCodex), false, "doctor must not create missing Codex directory");
    assert.equal(fs.existsSync(missingCursor), false, "doctor must not create missing Cursor directory");

    // Now create valid readable source fixtures and verify doctor reports pass
    fs.mkdirSync(missingClaude, { recursive: true });
    fs.mkdirSync(missingCodex, { recursive: true });
    fs.mkdirSync(path.join(missingCursor, "globalStorage"), { recursive: true });
    const cursorDb = new DatabaseSync(path.join(missingCursor, "globalStorage", "state.vscdb"));
    cursorDb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
    cursorDb.close();

    const passReport = await runDoctor({ cfg: missingCfg });
    assert.equal(passReport.ok, true);
    assert.equal(passReport.checks.find((c) => c.id === "source.claude")?.status, "pass");
    assert.equal(passReport.checks.find((c) => c.id === "source.codex")?.status, "pass");
    assert.equal(passReport.checks.find((c) => c.id === "source.cursor")?.status, "pass");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor skips uninstalled auto targets, warns on missing enable:true targets, and checks installed auto targets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-doctor-auto-targets-"));
  try {
    const dataDir = path.join(root, "state");
    const almaDir = path.join(root, ".config", "alma");
    const piDir = path.join(root, ".pi", "agent");
    const geminiDir = path.join(root, ".gemini");
    const claudeDir = path.join(root, ".claude");
    const codexDir = path.join(root, ".codex");
    const cursorDir = path.join(root, ".cursor");

    const baseTargets = {
      alma: { enable: "auto", dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md") },
      pi: { enable: "auto", dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
      antigravity: {
        enable: "auto",
        geminiFile: path.join(geminiDir, "GEMINI.md"),
        mcpConfigPath: path.join(geminiDir, "config", "mcp_config.json"),
      },
      claude: {
        enable: "auto",
        dir: claudeDir,
        claudeFile: path.join(claudeDir, "CLAUDE.md"),
        mcpConfigPath: path.join(root, ".claude.json"),
      },
      codex: {
        enable: "auto",
        dir: codexDir,
        agentsFile: path.join(codexDir, "AGENTS.md"),
        configPath: path.join(codexDir, "config.toml"),
      },
      cursor: {
        enable: "auto",
        dir: cursorDir,
        rulesFile: path.join(cursorDir, "rules", "agent-memory.mdc"),
        mcpConfigPath: path.join(cursorDir, "mcp.json"),
      },
    };

    // 1. shouldSkipMissingTarget is exported and skips missing auto targets
    assert.equal(shouldSkipMissingTarget("alma", baseTargets.alma).skip, true);
    assert.equal(shouldSkipMissingTarget("alma", baseTargets.alma).disabled, false);
    assert.equal(shouldSkipMissingTarget("alma", { ...baseTargets.alma, enable: true }).skip, false);
    assert.equal(shouldSkipMissingTarget("alma", { ...baseTargets.alma, enable: false }).disabled, true);

    // 2. Clean home directory: uninstalled "auto" targets emit zero target warnings/checks
    const cleanCfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: { enable: false },
      },
      targets: baseTargets,
    });
    const cleanReport = await runDoctor({ cfg: cleanCfg });
    assert.equal(cleanReport.ok, true);
    const cleanTargetChecks = cleanReport.checks.filter((c) => c.category === "targets");
    assert.deepEqual(cleanTargetChecks, [], "uninstalled auto targets must not emit doctor checks or warnings");

    // 3. Explicit enable: true with missing directory still warns
    const forcedCfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: {
        alma: { enable: false },
        obelisk: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: { enable: false },
      },
      targets: {
        ...baseTargets,
        alma: { ...baseTargets.alma, enable: true },
        claude: { ...baseTargets.claude, enable: true },
      },
    });
    const forcedReport = await runDoctor({ cfg: forcedCfg });
    assert.equal(forcedReport.checks.find((c) => c.id === "target.alma.mcp")?.status, "warn");
    assert.equal(forcedReport.checks.find((c) => c.id === "target.alma.markers")?.status, "warn");
    assert.equal(forcedReport.checks.find((c) => c.id === "target.claude.mcp")?.status, "warn");
    assert.equal(forcedReport.checks.find((c) => c.id === "target.claude.markers")?.status, "warn");
    assert.equal(forcedReport.checks.find((c) => c.id === "target.pi.extension"), undefined);
    assert.equal(forcedReport.checks.find((c) => c.id === "target.antigravity.mcp"), undefined);

    // 4. Installed "auto" target (base dir exists) is checked and warns until configured
    fs.mkdirSync(piDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });
    const installedAutoReport = await runDoctor({ cfg: cleanCfg });
    assert.equal(installedAutoReport.checks.find((c) => c.id === "target.pi.extension")?.status, "warn");
    assert.equal(installedAutoReport.checks.find((c) => c.id === "target.pi.markers")?.status, "warn");
    assert.equal(installedAutoReport.checks.find((c) => c.id === "target.antigravity.mcp")?.status, "warn");
    assert.equal(installedAutoReport.checks.find((c) => c.id === "target.antigravity.markers")?.status, "warn");
    assert.equal(installedAutoReport.checks.find((c) => c.id === "target.alma.mcp"), undefined);
    assert.equal(installedAutoReport.checks.find((c) => c.id === "target.claude.mcp"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("config preserves target mode in JSON and TTY while status reports all six targets, API key readiness, warnings, and sources", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-config-status-align-"));
  try {
    const dataDir = path.join(root, "state");
    const almaDir = path.join(root, ".config", "alma");
    const piDir = path.join(root, ".pi", "agent");
    const geminiDir = path.join(root, ".gemini");
    const claudeDir = path.join(root, ".claude");
    const codexDir = path.join(root, ".codex");
    const cursorDir = path.join(root, ".cursor");
    fs.mkdirSync(almaDir, { recursive: true });
    fs.writeFileSync(path.join(almaDir, "MEMORY.md"), "# Alma\n");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, "CLAUDE.md"), "# Claude\n");

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        unknownStatusTestKey: true,
        sources: {
          alma: { enable: true, dbPath: path.join(root, "missing-alma.db") },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: true, projectsDir: claudeDir },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: "auto", dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md") },
          pi: { enable: "auto", dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
          antigravity: {
            enable: "auto",
            geminiFile: path.join(geminiDir, "GEMINI.md"),
            mcpConfigPath: path.join(geminiDir, "config", "mcp_config.json"),
          },
          claude: {
            enable: true,
            dir: claudeDir,
            claudeFile: path.join(claudeDir, "CLAUDE.md"),
            mcpConfigPath: path.join(root, ".claude.json"),
          },
          codex: {
            enable: false,
            dir: codexDir,
            agentsFile: path.join(codexDir, "AGENTS.md"),
            configPath: path.join(codexDir, "config.toml"),
          },
          cursor: {
            enable: false,
            dir: cursorDir,
            rulesFile: path.join(cursorDir, "rules", "agent-memory.mdc"),
            mcpConfigPath: path.join(cursorDir, "mcp.json"),
          },
        },
      }),
    );

    // 1. formatConfigView preserves mode alongside backward-compatible enabled, and formatConfigTty prints auto/enabled/disabled
    const cfgObj = loadConfig({ configPath: cfgPath, apiKey: "sk-test-config-status-key" });
    const view = formatConfigView(cfgObj);
    assert.equal(view.targets.alma.mode, "auto");
    assert.equal(view.targets.alma.enabled, true);
    assert.equal(view.targets.pi.mode, "auto");
    assert.equal(view.targets.pi.enabled, true);
    assert.equal(view.targets.antigravity.mode, "auto");
    assert.equal(view.targets.antigravity.enabled, true);
    assert.equal(view.targets.claude.mode, true);
    assert.equal(view.targets.claude.enabled, true);
    assert.equal(view.targets.codex.mode, false);
    assert.equal(view.targets.codex.enabled, false);
    assert.equal(view.targets.cursor.mode, false);
    assert.equal(view.targets.cursor.enabled, false);

    const configTty = formatConfigTty(view);
    assert.match(configTty, /alma:\s+auto \(/);
    assert.match(configTty, /pi:\s+auto \(/);
    assert.match(configTty, /antigravity:\s+auto \(/);
    assert.match(configTty, /claude:\s+enabled \(/);
    assert.match(configTty, /codex:\s+disabled \(/);
    assert.match(configTty, /cursor:\s+disabled \(/);

    // 2. CLI status JSON includes all six targets with mode, enabled, dir/file existence, API key readiness, warnings, and sources
    const cliPath = path.resolve("bin/agent-memory.mjs");
    const statusRes = spawnSync(process.execPath, [cliPath, "status", "--json", "--config", cfgPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_MEMORY_API_KEY: "sk-status-env-secret",
        OPENAI_API_KEY: "",
      },
    });
    assert.equal(statusRes.status, 0, `status failed: ${statusRes.stderr}`);
    const statusData = JSON.parse(statusRes.stdout);

    assert.equal(statusData.apiKeyConfigured, true);
    assert.equal(statusData.apiKeySource, "env:AGENT_MEMORY_API_KEY");
    assert.ok(Array.isArray(statusData.warnings) && statusData.warnings.length >= 1);
    assert.ok(statusData.warnings.some((w) => w.path === "unknownStatusTestKey"));

    for (const targetName of KNOWN_TARGETS) {
      assert.ok(statusData.targets[targetName], `status.targets must include ${targetName}`);
      assert.equal(typeof statusData.targets[targetName].enabled, "boolean");
      assert.equal(typeof statusData.targets[targetName].detected, "boolean");
    }
    assert.equal(statusData.targets.alma.mode, "auto");
    assert.equal(statusData.targets.alma.dirExists, true);
    assert.equal(statusData.targets.alma.memoryFileExists, true);
    assert.equal(statusData.targets.pi.mode, "auto");
    assert.equal(statusData.targets.pi.dirExists, false);
    assert.equal(statusData.targets.antigravity.mode, "auto");
    assert.equal(statusData.targets.antigravity.detected, false);
    assert.equal(statusData.targets.claude.mode, true);
    assert.equal(statusData.targets.claude.dirExists, true);
    assert.equal(statusData.targets.claude.claudeFileExists, true);
    assert.equal(statusData.targets.claude.mcpConfigExists, false);
    assert.equal(statusData.targets.codex.mode, false);
    assert.equal(statusData.targets.codex.configExists, false);
    assert.equal(statusData.targets.cursor.mode, false);
    assert.equal(statusData.targets.cursor.rulesFileExists, false);
    assert.equal(statusData.targets.cursor.mcpConfigExists, false);

    // 3. Status TTY renders API key readiness, warnings, sources, and all six targets without leaking secrets
    const statusTty = formatOutput("status", statusData, { isTTY: true, json: false });
    assert.match(statusTty, /API key:\s+configured \(env:AGENT_MEMORY_API_KEY\)/);
    assert.match(statusTty, /Sources:/);
    assert.match(statusTty, /alma:\s+missing/);
    assert.match(statusTty, /claude:\s+found/);
    assert.match(statusTty, /Targets:/);
    assert.match(statusTty, /alma:\s+auto \(detected\)/);
    assert.match(statusTty, /pi:\s+auto \(not detected\)/);
    assert.match(statusTty, /antigravity:\s+auto \(not detected\)/);
    assert.match(statusTty, /claude:\s+enabled/);
    assert.match(statusTty, /codex:\s+disabled/);
    assert.match(statusTty, /cursor:\s+disabled/);
    assert.match(statusTty, /Warnings:/);
    assert.match(statusTty, /unknownStatusTestKey/);
    assert.ok(!statusTty.includes("sk-status-env-secret"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runDoctor reports target profile, bytes/chars/tokens, maxBytes overflow, Antigravity host safety threshold, and explicit memory budget overflow", async () => {
  const { root, cfg, almaDir, agyDir, piDir } = makeFixture();
  try {
    // 1. Seed marker files: Alma within budget, Pi over maxBytes, Antigravity over host safety wall (23500 B)
    const almaMem = path.join(almaDir, "MEMORY.md");
    const piAgents = path.join(piDir, "AGENTS.md");
    const agyGemini = path.join(agyDir, "GEMINI.md");
    fs.writeFileSync(almaMem, `${MARKER_BEGIN}\n## Ok\n- 简洁记忆\n${MARKER_END}\n`, "utf8");
    fs.writeFileSync(piAgents, `${MARKER_BEGIN}\n${"a".repeat(250)}\n${MARKER_END}\n`, "utf8");
    fs.writeFileSync(agyGemini, `${MARKER_BEGIN}\n${"b".repeat(24_000)}\n${MARKER_END}\n`, "utf8");

    // 2. Seed explicit memories overflowing explicitMemories.maxTotalChars
    withArchiveDb(cfg.archiveDbPath, (db) => {
      saveExplicitMemory(db, { content: "Rule one " + "x".repeat(90), category: "preference" });
      saveExplicitMemory(db, { content: "Rule two " + "y".repeat(90), category: "preference" });
    });

    const testCfg = {
      ...cfg,
      explicitMemories: { ...cfg.explicitMemories, maxTotalChars: 160, maxEntryChars: 120 },
      targets: {
        ...cfg.targets,
        alma: { ...cfg.targets.alma, profile: "full", maxBytes: 12_288 },
        pi: { ...cfg.targets.pi, profile: "compact", maxBytes: 150 },
        antigravity: { ...cfg.targets.antigravity, profile: "compact", maxBytes: 10_240 },
      },
    };

    const report = await runDoctor({ cfg: testCfg });

    const almaBudget = report.checks.find((c) => c.id === "target.alma.budget");
    assert.equal(almaBudget?.status, "pass");
    assert.equal(almaBudget?.profile, "full");
    assert.equal(almaBudget?.maxBytes, 12_288);
    assert.ok(almaBudget?.bytes > 0 && almaBudget?.chars > 0 && almaBudget?.estimatedTokens > 0);
    assert.match(almaBudget?.message || "", /\[full\].*tok.*within budget/);

    const piBudget = report.checks.find((c) => c.id === "target.pi.budget");
    assert.equal(piBudget?.status, "warn");
    assert.equal(piBudget?.profile, "compact");
    assert.match(piBudget?.message || "", /exceeds maxBytes budget 150 B/);

    const agyBudget = report.checks.find((c) => c.id === "target.antigravity.budget");
    assert.equal(agyBudget?.status, "warn");
    assert.equal(agyBudget?.hostSafetyMaxBytes, 23_500);
    assert.match(agyBudget?.message || "", /exceeds host safety threshold 23500 B/);

    const explicitBudget = report.checks.find((c) => c.id === "explicit.budget");
    assert.equal(explicitBudget?.status, "warn");
    assert.equal(explicitBudget?.omittedCount, 1);
    assert.match(explicitBudget?.message || "", /overflowed explicitMemories\.maxTotalChars/);

    const tty = formatDoctorTty(report);
    assert.match(tty, /\[PASS\] target\.alma\.budget:/);
    assert.match(tty, /\[WARN\] target\.pi\.budget:/);
    assert.match(tty, /\[WARN\] target\.antigravity\.budget:/);
    assert.match(tty, /\[WARN\] explicit\.budget:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor --fix resolves standalone vs PATH MCP command, preserves mcpCommand override, and gates Cursor on rulesFile markers", async () => {
  const root = makeTempDir("agent-memory-doctor-mcp-cursor-");
  const expectedFallback = path.resolve("bin/agent-memory-mcp.mjs");
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const prevPath = process.env.PATH;

  try {
    const emptyBinDir = path.join(root, "empty-bin");
    const execBinDir = path.join(root, "exec-bin");
    fs.mkdirSync(emptyBinDir, { recursive: true });
    const gitBin = (prevPath || "")
      .split(path.delimiter)
      .map((dir) => (dir ? path.join(dir, process.platform === "win32" ? "git.exe" : "git") : ""))
      .find((candidate) => candidate && fs.existsSync(candidate));
    if (gitBin) fs.symlinkSync(gitBin, path.join(emptyBinDir, path.basename(gitBin)));
    fs.mkdirSync(execBinDir, { recursive: true });
    fs.writeFileSync(path.join(execBinDir, "agent-memory-mcp"), "#!/bin/sh\n", { mode: 0o755 });

    // 1. Standalone CLI `doctor --fix` without agent-memory-mcp on PATH writes absolute bin/agent-memory-mcp.mjs
    const standaloneRoot = path.join(root, "standalone");
    const standaloneClaudeDir = path.join(standaloneRoot, ".claude");
    const standaloneClaudeMcp = path.join(standaloneRoot, ".claude.json");
    const standaloneCfgPath = path.join(standaloneRoot, "config.json");
    fs.mkdirSync(standaloneRoot, { recursive: true });
    fs.writeFileSync(
      standaloneCfgPath,
      JSON.stringify({
        dataDir: path.join(standaloneRoot, "state"),
        apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
        sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
        targets: {
          alma: { enable: false },
          pi: { enable: false },
          antigravity: { enable: false },
          claude: {
            enable: true,
            dir: standaloneClaudeDir,
            claudeFile: path.join(standaloneClaudeDir, "CLAUDE.md"),
            mcpConfigPath: standaloneClaudeMcp,
          },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    const standalonePath = [
      emptyBinDir,
      ...(prevPath ? prevPath.split(path.delimiter) : []).filter(
        (dir) => dir && !fs.existsSync(path.join(dir, "agent-memory-mcp")),
      ),
    ].join(path.delimiter);
    const standaloneRes = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "doctor", "--fix", "--json", "--config", standaloneCfgPath],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: standalonePath,
          HOME: standaloneRoot,
          XDG_CONFIG_HOME: path.join(standaloneRoot, ".config"),
          XDG_STATE_HOME: path.join(standaloneRoot, ".local", "state"),
        },
      },
    );
    assert.equal(standaloneRes.status, 0, `standalone doctor --fix failed: ${standaloneRes.stderr}\n${standaloneRes.stdout}`);
    const standaloneReport = JSON.parse(standaloneRes.stdout);
    assert.ok(standaloneReport.fixes.applied.some((f) => f.id === "target.claude.mcp"));
    assert.equal(
      JSON.parse(fs.readFileSync(standaloneClaudeMcp, "utf8")).mcpServers["agent-memory"].command,
      expectedFallback,
    );

    // 2. `doctor --fix` with executable agent-memory-mcp on PATH writes bare "agent-memory-mcp"
    const pathRoot = path.join(root, "on-path");
    const pathClaudeDir = path.join(pathRoot, ".claude");
    const pathClaudeMcp = path.join(pathRoot, ".claude.json");
    const pathCfg = loadConfig({
      configPath: path.join(pathRoot, "nonexistent.json"),
      dataDir: path.join(pathRoot, "state"),
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: {
          enable: true,
          dir: pathClaudeDir,
          claudeFile: path.join(pathClaudeDir, "CLAUDE.md"),
          mcpConfigPath: pathClaudeMcp,
        },
        codex: { enable: false },
        cursor: { enable: false },
      },
    });
    process.env.PATH = `${execBinDir}${path.delimiter}${prevPath || ""}`;
    const pathReport = await runDoctor({ cfg: pathCfg, fix: true });
    assert.ok(pathReport.fixes.applied.some((f) => f.id === "target.claude.mcp"));
    assert.equal(
      JSON.parse(fs.readFileSync(pathClaudeMcp, "utf8")).mcpServers["agent-memory"].command,
      "agent-memory-mcp",
    );

    // 3. Explicit mcpCommand override passed to runDoctor is preserved
    const overrideRoot = path.join(root, "override");
    const overrideClaudeDir = path.join(overrideRoot, ".claude");
    const overrideClaudeMcp = path.join(overrideRoot, ".claude.json");
    const overrideCfg = loadConfig({
      configPath: path.join(overrideRoot, "nonexistent.json"),
      dataDir: path.join(overrideRoot, "state"),
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: {
          enable: true,
          dir: overrideClaudeDir,
          claudeFile: path.join(overrideClaudeDir, "CLAUDE.md"),
          mcpConfigPath: overrideClaudeMcp,
        },
        codex: { enable: false },
        cursor: { enable: false },
      },
    });
    const overrideReport = await runDoctor({
      cfg: overrideCfg,
      fix: true,
      mcpCommand: "/opt/custom/agent-memory-mcp",
    });
    assert.ok(overrideReport.fixes.applied.some((f) => f.id === "target.claude.mcp"));
    assert.equal(
      JSON.parse(fs.readFileSync(overrideClaudeMcp, "utf8")).mcpServers["agent-memory"].command,
      "/opt/custom/agent-memory-mcp",
    );

    // 4. Cursor with corrupt marker block in rulesFile skips repair and records skipped reason
    const cursorRoot = path.join(root, "cursor-corrupt");
    const cursorDir = path.join(cursorRoot, ".cursor");
    const cursorRules = path.join(cursorDir, "rules", "agent-memory.mdc");
    const cursorMcp = path.join(cursorDir, "mcp.json");
    fs.mkdirSync(path.dirname(cursorRules), { recursive: true });
    const rawCorruptRules = "---\ndescription: User rule\n---\n<!-- agent-memory:begin -->\nunclosed marker\n";
    fs.writeFileSync(cursorRules, rawCorruptRules, "utf8");

    const cursorCorruptCfg = loadConfig({
      configPath: path.join(cursorRoot, "nonexistent.json"),
      dataDir: path.join(cursorRoot, "state"),
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: {
          enable: true,
          dir: cursorDir,
          rulesFile: cursorRules,
          mcpConfigPath: cursorMcp,
        },
      },
    });

    process.env.PATH = standalonePath;
    const cursorCorruptReport = await runDoctor({ cfg: cursorCorruptCfg, fix: true });
    assert.equal(fs.readFileSync(cursorRules, "utf8"), rawCorruptRules, "corrupt Cursor rulesFile must not be overwritten");
    assert.equal(fs.existsSync(cursorMcp), false, "Cursor mcp.json must not be created when rulesFile markers are corrupt");
    const cursorSkip = cursorCorruptReport.fixes.skipped.find(
      (s) => s.id === "target.cursor.markers" && s.target === "cursor",
    );
    assert.ok(cursorSkip, `expected skipped entry for target.cursor.markers, got: ${JSON.stringify(cursorCorruptReport.fixes.skipped)}`);
    assert.equal(cursorSkip.reason, "corrupt or unreadable marker file");

    // 5. Cursor with injectPrompt: false does not block MCP repair on corrupt rulesFile markers
    const cursorNoPromptCfg = loadConfig({
      configPath: path.join(cursorRoot, "nonexistent.json"),
      dataDir: path.join(cursorRoot, "state"),
      apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: {
          enable: true,
          dir: cursorDir,
          rulesFile: cursorRules,
          mcpConfigPath: cursorMcp,
          injectPrompt: false,
        },
      },
    });

    const cursorNoPromptReport = await runDoctor({ cfg: cursorNoPromptCfg, fix: true });
    assert.equal(fs.readFileSync(cursorRules, "utf8"), rawCorruptRules, "rulesFile must remain untouched");
    assert.ok(cursorNoPromptReport.fixes.applied.some((f) => f.id === "target.cursor.mcp"));
    assert.equal(
      JSON.parse(fs.readFileSync(cursorMcp, "utf8")).mcpServers["agent-memory"].command,
      expectedFallback,
    );
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

