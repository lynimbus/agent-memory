import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test, { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { collectAll, collectAlma } from "../src/collectors.mjs";
import {
  DEFAULT_CONFIG,
  getTargetMode,
  isEnabled,
  loadConfig,
} from "../src/config.mjs";
import { createStoreApi } from "../src/store.mjs";
import {
  DEFAULT_TARGET_MAX_BYTES,
  DEFAULT_TARGET_PROFILES,
  KNOWN_TARGETS,
  TARGET_HOST_SAFETY_BYTES,
  buildSharedMemoryBlock,
  buildSharedMemoryBlockWithMeta,
  collectTargetErrors,
  formatTargetReadinessLabel,
  injectTargets,
  inspectTarget,
  inspectTargets,
  installTargetIntegrations,
  removeCodexMcpToml,
  resolveDefaultMcpCommand,
  resolveMarkerFilePath,
  uninstallTargetIntegrations,
  upsertCodexMcpToml,
} from "../src/targets.mjs";
import * as textSearch from "../src/text-search.mjs";
import * as utils from "../src/utils.mjs";
import { makeTempDir, upsertMarkerBlock } from "../src/utils.mjs";
import { execFileAsync, makeFixture } from "./helpers.mjs";

test("Pi extension handles malformed stdout, timeout fallback, and respawns after stuck worker", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-edge-"));
  const pidsFile = path.join(root, "edge-pids.log");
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
    const mockWorker = path.join(root, "edge-worker.mjs");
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
        "  const query = msg.params?.arguments?.query;",
        '  if (query === "HANG_ME") return;',
        '  process.stdout.write("not valid json line\\n");',
        '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99999, result: {} }) + "\\n");',
        "  process.stdout.write(JSON.stringify({",
        '    jsonrpc: "2.0",',
        "    id: msg.id,",
        '    result: { structuredContent: { rendered: "Recovered after noise" } },',
        '  }) + "\\n");',
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?edge=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    const handlers = new Map();
    agentMemoryExtension(
      {
        on(eventName, handler) {
          handlers.set(eventName, handler);
        },
      },
      { mcpBin: mockWorker, timeoutMs: 150 },
    );
    const beforeAgentStart = handlers.get("before_agent_start");

    // 1. Ignores malformed stdout lines and unknown response IDs
    const s1 = {};
    await beforeAgentStart(
      { messageType: "user", prompt: "MALFORMED_THEN_OK", systemPromptOptions: { sections: s1 } },
      { cwd: root },
    );
    assert.equal(s1.recalled_memory, "Recovered after noise");
    assert.equal(readPids().length, 1);

    // 2. Timeout clears recalled_memory and terminates the stuck worker
    const s2 = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "HANG_ME", systemPromptOptions: { sections: s2 } },
      { cwd: root },
    );
    assert.equal("recalled_memory" in s2, false);

    // 3. Subsequent turn respawns a fresh worker and succeeds
    const s3 = {};
    await beforeAgentStart(
      { messageType: "user", prompt: "MALFORMED_THEN_OK", systemPromptOptions: { sections: s3 } },
      { cwd: root },
    );
    assert.equal(s3.recalled_memory, "Recovered after noise");
    const pids = readPids();
    assert.equal(pids.length, 2);
    assert.notEqual(pids[1], pids[0]);
  } finally {
    for (const pid of readPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("injectTargets preserves Alma MEMORY.md user notes and mode 0o644, and clears stale blocks when shared memory is empty", () => {
  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();
  try {
    const almaMemoryPath = path.join(almaDir, "MEMORY.md");
    const piAgentsPath = path.join(piDir, "AGENTS.md");
    const agyGeminiPath = path.join(agyDir, "GEMINI.md");

    const almaUserNotes = "# My Alma Notes\n- Always explain NixOS options clearly.\n";
    fs.writeFileSync(almaMemoryPath, almaUserNotes);
    if (process.platform !== "win32") {
      fs.chmodSync(almaMemoryPath, 0o644);
      fs.chmodSync(piAgentsPath, 0o644);
      fs.chmodSync(agyGeminiPath, 0o644);
    }

    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Shared memory v1\n");

    const inj = injectTargets(cfg);
    assert.equal(inj.skipped, false);
    assert.equal(inj.results.alma.changed, true);
    assert.equal(inj.results.pi.changed, true);
    assert.equal(inj.results.antigravity.changed, true);

    const almaAfter = fs.readFileSync(almaMemoryPath, "utf8");
    assert.match(almaAfter, /Always explain NixOS options clearly\./);
    assert.match(almaAfter, /<!-- agent-memory:begin -->/);
    assert.match(almaAfter, /Shared memory v1/);
    assert.match(almaAfter, /<!-- agent-memory:end -->/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(almaMemoryPath).mode & 0o777, 0o644);
      assert.equal(fs.statSync(piAgentsPath).mode & 0o777, 0o644);
      assert.equal(fs.statSync(agyGeminiPath).mode & 0o777, 0o644);
    }

    // Remove all shared memory sources and re-run injectTargets: stale blocks must be cleared while user text remains
    fs.unlinkSync(cfg.memoryMdPath);
    const cleared = injectTargets(cfg);
    assert.equal(cleared.skipped, false);
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.results.alma.changed, true);
    assert.equal(cleared.results.pi.changed, true);
    assert.equal(cleared.results.antigravity.changed, true);

    const almaCleared = fs.readFileSync(almaMemoryPath, "utf8");
    assert.match(almaCleared, /Always explain NixOS options clearly\./);
    assert.doesNotMatch(almaCleared, /agent-memory:begin/);
    assert.doesNotMatch(almaCleared, /Shared memory v1/);

    const piCleared = fs.readFileSync(piAgentsPath, "utf8");
    assert.match(piCleared, /magpie:begin/);
    assert.doesNotMatch(piCleared, /agent-memory:begin/);

    const agyCleared = fs.readFileSync(agyGeminiPath, "utf8");
    assert.match(agyCleared, /magpie:begin/);
    assert.doesNotMatch(agyCleared, /agent-memory:begin/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(almaMemoryPath).mode & 0o777, 0o644);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("upsertMarkerBlock rejects unmatched begin marker without duplicating, and injectTargets isolates the error", () => {
  const broken = "# Header\n\n<!-- agent-memory:begin -->\nstale content without end marker\n";
  assert.throws(
    () => upsertMarkerBlock(broken, "new body"),
    (err) => {
      assert.match(err.message, /Unmatched marker block/i);
      assert.match(err.message, /agent-memory:begin/);
      assert.match(err.message, /agent-memory:end/);
      return true;
    },
  );

  // Even when an end marker appears BEFORE the begin marker, it is still unmatched
  const reversed = "<!-- agent-memory:end -->\n<!-- agent-memory:begin -->\norphan\n";
  assert.throws(() => upsertMarkerBlock(reversed, "new body"), /Unmatched marker block/i);

  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();
  try {
    const almaMemoryPath = path.join(almaDir, "MEMORY.md");
    fs.writeFileSync(almaMemoryPath, broken);
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Isolated sync check\n");

    const inj = injectTargets(cfg);
    assert.equal(inj.skipped, false);
    assert.equal(inj.results.alma.path, almaMemoryPath);
    assert.equal(inj.results.alma.changed, false);
    assert.match(inj.results.alma.error, /Unmatched marker block/i);
    // Alma file was not modified and has zero duplicate begin markers
    const almaAfter = fs.readFileSync(almaMemoryPath, "utf8");
    assert.equal(almaAfter, broken);
    assert.equal(almaAfter.match(/agent-memory:begin/gi)?.length, 1);

    // Remaining targets still synced successfully
    assert.equal(inj.results.pi.changed, true);
    assert.equal(inj.results.antigravity.changed, true);
    assert.match(fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8"), /Isolated sync check/);
    assert.match(fs.readFileSync(path.join(agyDir, "GEMINI.md"), "utf8"), /Isolated sync check/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI inject --dry-run, install-targets --dry-run, and uninstall-targets preview and reverse all target mutations including Alma settings snapshot", async () => {
  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();

  let almaSettingsState = {
    theme: "dark",
    memory: {
      enabled: false,
      source: "builtin",
      mcpServer: "legacy",
      autoRetrieve: false,
      autoSummarize: true,
      maxRetrievedMemories: 3,
    },
  };
  const httpLog = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      httpLog.push({ method: req.method, url: req.url, body: bodyStr ? JSON.parse(bodyStr) : null });
      if (req.url === "/api/settings" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(almaSettingsState));
        return;
      }
      if (req.url === "/api/settings" && req.method === "PUT") {
        almaSettingsState = JSON.parse(bodyStr);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(almaSettingsState));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const apiUrl = `http://127.0.0.1:${port}`;

  try {
    const almaMemoryPath = path.join(almaDir, "MEMORY.md");
    const piAgentsPath = path.join(piDir, "AGENTS.md");
    const agyGeminiPath = path.join(agyDir, "GEMINI.md");
    const almaMcpPath = path.join(almaDir, "mcp.json");
    const agyMcpPath = path.join(agyDir, "mcp_config.json");
    const piExtPath = path.join(piDir, "extensions", "agent-memory.ts");

    fs.writeFileSync(almaMemoryPath, "# Alma User Notes\n- Keep me safe\n");
    fs.writeFileSync(
      almaMcpPath,
      JSON.stringify({ mcpServers: { "other-server": { command: "other", args: [] } } }, null, 2) + "\n",
    );
    fs.writeFileSync(
      agyMcpPath,
      JSON.stringify({ mcpServers: { "keep-me": { command: "keep", args: [] } } }, null, 2) + "\n",
    );

    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Dry-run and uninstall test memory\n");

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: cfg.sources,
        targets: {
          ...cfg.targets,
          alma: { ...cfg.targets.alma, apiUrl },
        },
      }),
    );
    const cliPath = path.resolve("bin/agent-memory.mjs");

    // 1. inject --dry-run reports planned changes without touching target files
    const beforeAlmaMem = fs.readFileSync(almaMemoryPath, "utf8");
    const beforePiAgents = fs.readFileSync(piAgentsPath, "utf8");
    const beforeAgyGemini = fs.readFileSync(agyGeminiPath, "utf8");

    const { stdout: injectDryOut } = await execFileAsync(
      process.execPath,
      [cliPath, "inject", "--dry-run", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const injectDry = JSON.parse(injectDryOut);
    assert.equal(injectDry.dryRun, true);
    assert.equal(injectDry.results.alma.changed, true);
    assert.equal(injectDry.results.alma.action, "update");
    assert.equal(injectDry.results.pi.changed, true);
    assert.equal(injectDry.results.antigravity.changed, true);
    assert.equal(fs.readFileSync(almaMemoryPath, "utf8"), beforeAlmaMem);
    assert.equal(fs.readFileSync(piAgentsPath, "utf8"), beforePiAgents);
    assert.equal(fs.readFileSync(agyGeminiPath, "utf8"), beforeAgyGemini);

    // 2. install-targets --dry-run reports planned actions without writing files or calling PUT /api/settings
    const beforeAlmaMcp = fs.readFileSync(almaMcpPath, "utf8");
    const beforeAgyMcp = fs.readFileSync(agyMcpPath, "utf8");

    const { stdout: installDryOut } = await execFileAsync(
      process.execPath,
      [cliPath, "install-targets", "--dry-run", "--mcp-cmd", "/bin/mock-mcp", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const installDry = JSON.parse(installDryOut);
    assert.equal(installDry.dryRun, true);
    assert.equal(installDry.almaMcp.changed, true);
    assert.equal(installDry.almaMcp.action, "update");
    assert.equal(installDry.antigravityMcp.changed, true);
    assert.equal(installDry.piExtension.changed, true);
    assert.equal(installDry.piExtension.action, "create");
    assert.equal(installDry.almaSettings.changed, true);
    assert.equal(installDry.almaSettings.action, "update");
    assert.equal(fs.readFileSync(almaMcpPath, "utf8"), beforeAlmaMcp);
    assert.equal(fs.readFileSync(agyMcpPath, "utf8"), beforeAgyMcp);
    assert.equal(fs.existsSync(piExtPath), false);
    assert.equal(fs.existsSync(path.join(cfg.dataDir, "alma-settings-snapshot.json")), false);
    assert.equal(httpLog.filter((r) => r.method === "PUT").length, 0);

    // 3. Apply inject and install-targets for real
    await execFileAsync(process.execPath, [cliPath, "inject", "--config", cfgPath], { encoding: "utf8" });
    const { stdout: installedOut } = await execFileAsync(
      process.execPath,
      [cliPath, "install-targets", "--mcp-cmd", "/bin/mock-mcp", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const installed = JSON.parse(installedOut);
    assert.equal(installed.almaSettings.changed, true);
    assert.equal(installed.almaSettings.snapshotSaved, true);
    const snapshotPath = path.join(cfg.dataDir, "alma-settings-snapshot.json");
    assert.equal(fs.existsSync(snapshotPath), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o600);
    }
    assert.equal(almaSettingsState.memory.source, "mcp");
    assert.equal(almaSettingsState.memory.autoSummarize, false);
    assert.equal(fs.existsSync(piExtPath), true);

    // 4. uninstall-targets --dry-run previews removal without mutating anything
    const { stdout: uninstallDryOut } = await execFileAsync(
      process.execPath,
      [cliPath, "uninstall-targets", "--dry-run", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const uninstallDry = JSON.parse(uninstallDryOut);
    assert.equal(uninstallDry.dryRun, true);
    assert.equal(uninstallDry.markers.alma.action, "clear");
    assert.equal(uninstallDry.almaMcp.action, "remove");
    assert.equal(uninstallDry.antigravityMcp.action, "remove");
    assert.equal(uninstallDry.piExtension.action, "remove");
    assert.equal(uninstallDry.almaSettings.action, "restore");
    assert.equal(fs.existsSync(piExtPath), true);
    assert.equal(almaSettingsState.memory.source, "mcp");

    // 5. uninstall-targets removes marker blocks, agent-memory MCP entries, Pi extension, and restores Alma settings
    const { stdout: uninstalledOut } = await execFileAsync(
      process.execPath,
      [cliPath, "uninstall-targets", "--config", cfgPath],
      { encoding: "utf8" },
    );
    const uninstalled = JSON.parse(uninstalledOut);
    assert.equal(uninstalled.markers.alma.changed, true);
    assert.equal(uninstalled.markers.pi.changed, true);
    assert.equal(uninstalled.markers.antigravity.changed, true);
    assert.equal(uninstalled.almaMcp.removed, true);
    assert.equal(uninstalled.antigravityMcp.removed, true);
    assert.equal(uninstalled.piExtension.removed, true);
    assert.equal(uninstalled.almaSettings.restored, true);

    // User notes and third-party MCP servers are intact; managed content is gone
    const almaMemAfter = fs.readFileSync(almaMemoryPath, "utf8");
    assert.match(almaMemAfter, /Keep me safe/);
    assert.doesNotMatch(almaMemAfter, /agent-memory:begin/);
    assert.doesNotMatch(fs.readFileSync(piAgentsPath, "utf8"), /agent-memory:begin/);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /magpie:begin/);
    assert.doesNotMatch(fs.readFileSync(agyGeminiPath, "utf8"), /agent-memory:begin/);
    assert.match(fs.readFileSync(agyGeminiPath, "utf8"), /magpie:begin/);

    const almaMcpAfter = JSON.parse(fs.readFileSync(almaMcpPath, "utf8"));
    assert.equal("agent-memory" in almaMcpAfter.mcpServers, false);
    assert.deepEqual(almaMcpAfter.mcpServers["other-server"], { command: "other", args: [] });

    const agyMcpAfter = JSON.parse(fs.readFileSync(agyMcpPath, "utf8"));
    assert.equal("agent-memory" in agyMcpAfter.mcpServers, false);
    assert.deepEqual(agyMcpAfter.mcpServers["keep-me"], { command: "keep", args: [] });

    assert.equal(fs.existsSync(piExtPath), false);
    assert.equal(fs.existsSync(snapshotPath), false);
    assert.deepEqual(almaSettingsState.memory, {
      enabled: false,
      source: "builtin",
      mcpServer: "legacy",
      autoRetrieve: false,
      autoSummarize: true,
      maxRetrievedMemories: 3,
    });
    assert.equal(almaSettingsState.theme, "dark");

    // 6. Verify CLI surfaces malformed JSON error on stderr and exits 1 while still finishing other targets
    fs.writeFileSync(almaMcpPath, "{ broken json");
    const warnRun = spawnSync(
      process.execPath,
      [cliPath, "install-targets", "--mcp-cmd", "/bin/mock-mcp", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(warnRun.status, 1, `expected exit 1 on malformed MCP JSON, got ${warnRun.status}`);
    assert.match(warnRun.stderr, /agent-memory: warning:/);
    assert.ok(warnRun.stderr.includes(almaMcpPath));
    const warnOut = JSON.parse(warnRun.stdout);
    assert.ok(warnOut.almaMcp.error.includes(almaMcpPath));
    assert.equal(warnOut.antigravityMcp.changed, true);

    // 7. Verify Home Manager activation hook surfaces warnings on stderr instead of silent `|| true`
    const hmNixPath = path.resolve("modules/home-manager.nix");
    if (fs.existsSync(hmNixPath)) {
      const hmNix = fs.readFileSync(hmNixPath, "utf8");
      assert.doesNotMatch(hmNix, />\/dev\/null\s*\|\|\s*true/);
      assert.match(hmNix, />&2/);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Collectors extract and normalize project metadata from Alma and Antigravity while staying null-safe", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-proj-collect-"));
  try {
    const dataDir = path.join(root, "state");
    const almaLegacyDbPath = path.join(root, "alma-legacy.db");
    const almaModernDbPath = path.join(root, "alma-modern.db");
    const brainDir = path.join(root, "brain");

    // 1. Legacy Alma DB with NO workspace/project column (strictly backward-compatible, project stays null)
    const legacyDb = new DatabaseSync(almaLegacyDbPath);
    legacyDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);
    const now = "2026-12-23T10:00:00.000Z";
    legacyDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run("legacy-t1", "Legacy Thread", now, now);
    legacyDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "legacy-m1",
      "legacy-t1",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "Legacy message without workspace column" }] }),
      now,
    );
    legacyDb.close();

    const legacyCfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir: path.join(root, "state-legacy"),
      sources: {
        alma: { enable: true, dbPath: almaLegacyDbPath },
        obelisk: { enable: false, dbPath: path.join(root, "missing.sqlite") },
        antigravity: { enable: false, brainDir: path.join(root, "missing-brain") },
      },
    });
    const legacyRes = collectAlma(legacyCfg);
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.messagesInserted, 1);
    const legacySessions = createStoreApi(legacyCfg).sessions();
    assert.equal(legacySessions.length, 1);
    assert.equal(legacySessions[0].project, null);

    // 2. Modern Alma DB with workspace_path (including trailing slashes, repeated slashes, and NULL row)
    const modernDb = new DatabaseSync(almaModernDbPath);
    modernDb.exec(`
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, workspace_path TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
    `);
    modernDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?)").run(
      "mod-t1",
      "Normalized Repo Thread",
      "/work//repos/alpha///",
      now,
      now,
    );
    modernDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?, ?)").run(
      "mod-t2",
      "Null Project Thread",
      null,
      now,
      now,
    );
    modernDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "mod-m1",
      "mod-t1",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "Alma alpha repo message" }] }),
      now,
    );
    modernDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
      "mod-m2",
      "mod-t2",
      JSON.stringify({ role: "user", parts: [{ type: "text", text: "Alma null project message" }] }),
      now,
    );
    modernDb.close();

    // 3. Antigravity transcripts: top-level workspace_root, nested metadata.project_path, and absent metadata
    const convTop = path.join(brainDir, "conv-top", ".system_generated", "logs");
    const convNested = path.join(brainDir, "conv-nested", ".system_generated", "logs");
    const convNull = path.join(brainDir, "conv-null", ".system_generated", "logs");
    fs.mkdirSync(convTop, { recursive: true });
    fs.mkdirSync(convNested, { recursive: true });
    fs.mkdirSync(convNull, { recursive: true });

    fs.writeFileSync(
      path.join(convTop, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        workspace_root: "/work/repos/beta/",
        content: "<USER_REQUEST>\nCheck beta build\n</USER_REQUEST>",
      })}\n`,
    );
    fs.writeFileSync(
      path.join(convNested, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        metadata: { project_path: "/work/repos/gamma//sub/" },
        content: "<USER_REQUEST>\nCheck gamma nested metadata\n</USER_REQUEST>",
      })}\n`,
    );
    fs.writeFileSync(
      path.join(convNull, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        content: "<USER_REQUEST>\nGeneral host question without project\n</USER_REQUEST>",
      })}\n`,
    );

    const cfg = loadConfig({
      configPath: path.join(root, "none.json"),
      dataDir,
      sources: {
        alma: { enable: true, dbPath: almaModernDbPath },
        obelisk: { enable: false, dbPath: path.join(root, "missing.sqlite") },
        antigravity: { enable: true, brainDir },
      },
    });
    const res = collectAll(cfg);
    assert.equal(res.alma.messagesInserted, 2);
    assert.equal(res.antigravity.messagesInserted, 3);

    const sessions = createStoreApi(cfg).sessions({ limit: 20 });
    const byId = new Map(sessions.map((s) => [s.id, s]));
    assert.equal(byId.get("alma:mod-t1")?.project, "/work/repos/alpha");
    assert.equal(byId.get("alma:mod-t2")?.project, null);
    assert.equal(byId.get("agy:conv-top")?.project, "/work/repos/beta");
    assert.equal(byId.get("agy:conv-nested")?.project, "/work/repos/gamma/sub");
    assert.equal(byId.get("agy:conv-null")?.project, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension captures bounded stderr ring buffer and surfaces excerpts in diagnostics", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-stderr-"));
  try {
    const crashingWorker = path.join(root, "crash-worker.mjs");
    fs.writeFileSync(
      crashingWorker,
      [
        `#!${process.execPath}`,
        'for (let i = 0; i < 40; i += 1) {',
        '  process.stderr.write(`OLD_STDERR_LINE_${String(i).padStart(2, "0")} ${"x".repeat(200)}\\n`);',
        "}",
        'process.stderr.write("LATEST_STDERR_BOOM_99: database locked\\n");',
        "process.exit(1);",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?stderr=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    const handlers = new Map();
    const commands = new Map();
    const statuses = [];
    const notifications = [];
    const ui = {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
      notify(message, level) {
        notifications.push({ message, level });
      },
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
      {
        mcpBin: crashingWorker,
        timeoutMs: 1000,
        failureThreshold: 2,
        baseCooldownMs: 30_000,
        stderrMaxBytes: 1024,
        stderrMaxLines: 10,
      },
    );

    const beforeAgentStart = handlers.get("before_agent_start");
    const cmd = commands.get("memory-recall");
    assert.equal(typeof beforeAgentStart, "function");
    assert.equal(typeof cmd?.handler, "function");

    // Trigger 2 consecutive crashes so circuit breaker opens with stderr excerpt
    const s1 = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "check stderr capture one", systemPromptOptions: { sections: s1 } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in s1, false);

    const s2 = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "check stderr capture two", systemPromptOptions: { sections: s2 } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in s2, false);

    const warnings = notifications.filter((n) => n.level === "warning");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /LATEST_STDERR_BOOM_99: database locked/);
    assert.match(warnings[0].message, /\/memory-recall status/);
    assert.match(warnings[0].message, /\/memory-recall reset/);
    assert.doesNotMatch(warnings[0].message, /OLD_STDERR_LINE_00/);
    assert.doesNotMatch(warnings[0].message, /Circuit breaker|trips=|MCP worker/i);

    const statusOut = cmd.handler("status", { ui });
    assert.match(statusOut, /Memory recall status: cooldown/);
    assert.match(statusOut, /Error details:.*LATEST_STDERR_BOOM_99: database locked/);
    assert.match(statusOut, /\/memory-recall reset/);
    assert.doesNotMatch(statusOut, /OLD_STDERR_LINE_00/);
    assert.doesNotMatch(statusOut, /Circuit breaker|trips=|MCP worker/i);
    assert.equal(statuses.at(-1)?.text, "memory: cooldown");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension detects fatal config errors (unreplaced placeholder and ENOENT) and permanently opens circuit until reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-fatal-"));
  try {
    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?fatal=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    // 1. Unreplaced __AGENT_MEMORY_MCP__ placeholder
    const placeholderHandlers = new Map();
    const placeholderCommands = new Map();
    const placeholderWarnings = [];
    const placeholderStatuses = [];
    const placeholderUi = {
      setStatus(_key, text) {
        placeholderStatuses.push(text);
      },
      notify(message, level) {
        if (level === "warning") placeholderWarnings.push(message);
      },
    };
    agentMemoryExtension({
      ui: placeholderUi,
      on(eventName, handler) {
        placeholderHandlers.set(eventName, handler);
      },
      registerCommand(name, def) {
        placeholderCommands.set(name, def);
      },
    });
    const placeholderBefore = placeholderHandlers.get("before_agent_start");
    const placeholderCmd = placeholderCommands.get("memory-recall");

    const p1 = { recalled_memory: "stale" };
    await placeholderBefore(
      { messageType: "user", prompt: "how does recall work", systemPromptOptions: { sections: p1 } },
      { cwd: root, ui: placeholderUi },
    );
    assert.equal("recalled_memory" in p1, false);
    assert.equal(placeholderWarnings.length, 1);
    assert.match(placeholderWarnings[0], /placeholder/i);
    assert.match(placeholderWarnings[0], /\/memory-recall status/);
    assert.match(placeholderWarnings[0], /\/memory-recall reset/);
    assert.doesNotMatch(placeholderWarnings[0], /Circuit breaker|trips=|MCP worker/i);
    assert.equal(placeholderStatuses.at(-1), "memory: error");

    // Subsequent turns skip immediately with no duplicate warnings
    await placeholderBefore(
      { messageType: "user", prompt: "second turn after fatal", systemPromptOptions: { sections: {} } },
      { cwd: root, ui: placeholderUi },
    );
    assert.equal(placeholderWarnings.length, 1);
    const placeholderStatus = placeholderCmd.handler("status", { ui: placeholderUi });
    assert.match(placeholderStatus, /Memory recall status: fatal/);
    assert.match(placeholderStatus, /Problem:.*placeholder/i);
    assert.match(placeholderStatus, /\/memory-recall reset/);
    assert.doesNotMatch(placeholderStatus, /Circuit breaker|trips=|MCP worker/i);

    // 2. Missing executable (ENOENT)
    const missingBin = path.join(root, "does-not-exist-agent-memory-mcp");
    const enoentHandlers = new Map();
    const enoentCommands = new Map();
    const enoentWarnings = [];
    const enoentStatuses = [];
    const enoentUi = {
      setStatus(_key, text) {
        enoentStatuses.push(text);
      },
      notify(message, level) {
        if (level === "warning") enoentWarnings.push(message);
      },
    };
    agentMemoryExtension(
      {
        ui: enoentUi,
        on(eventName, handler) {
          enoentHandlers.set(eventName, handler);
        },
        registerCommand(name, def) {
          enoentCommands.set(name, def);
        },
      },
      { mcpBin: missingBin, timeoutMs: 500 },
    );
    const enoentBefore = enoentHandlers.get("before_agent_start");
    const enoentCmd = enoentCommands.get("memory-recall");

    await enoentBefore(
      { messageType: "user", prompt: "missing binary turn one", systemPromptOptions: { sections: {} } },
      { cwd: root, ui: enoentUi },
    );
    assert.equal(enoentWarnings.length, 1);
    assert.match(enoentWarnings[0], /ENOENT/);
    assert.equal(enoentStatuses.at(-1), "memory: error");

    // Subsequent turn does not warn again and stays permanently open
    await enoentBefore(
      { messageType: "user", prompt: "missing binary turn two", systemPromptOptions: { sections: {} } },
      { cwd: root, ui: enoentUi },
    );
    assert.equal(enoentWarnings.length, 1);
    assert.match(enoentCmd.handler("status", { ui: enoentUi }), /Memory recall status: fatal/);

    // Manual reset clears fatal state so next turn attempts retry and warns once for the new streak
    const resetMsg = enoentCmd.handler("reset", { ui: enoentUi });
    assert.match(resetMsg, /reset/i);
    assert.doesNotMatch(resetMsg, /Circuit breaker|MCP worker/i);
    assert.match(enoentCmd.handler("status", { ui: enoentUi }), /Memory recall status: idle/);

    await enoentBefore(
      { messageType: "user", prompt: "missing binary turn after reset", systemPromptOptions: { sections: {} } },
      { cwd: root, ui: enoentUi },
    );
    assert.equal(enoentWarnings.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension circuit breaker applies exponential cooldown after 2 timeouts and supports /memory-recall toggle and reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-cb-"));
  const pidsFile = path.join(root, "cb-pids.log");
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
    const mockWorker = path.join(root, "cb-worker.mjs");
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
        "  const query = msg.params?.arguments?.query;",
        '  if (query === "HANG_ME") return;',
        "  process.stdout.write(JSON.stringify({",
        '    jsonrpc: "2.0",',
        "    id: msg.id,",
        "    result: {",
        "      structuredContent: {",
        '        rendered: "Recovered snippet",',
        '        memories: [{ id: "m1", content: "Recovered snippet" }],',
        '        mode: "llm",',
        "        fallback: false,",
        "        candidateCount: 4,",
        "      },",
        "    },",
        '  }) + "\\n");',
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?cb=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    let fakeNow = 1_000_000;
    const handlers = new Map();
    const commands = new Map();
    const warnings = [];
    const statuses = [];
    const ui = {
      setStatus(_key, text) {
        statuses.push(text);
      },
      notify(message, level) {
        if (level === "warning") warnings.push(message);
      },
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
      {
        mcpBin: mockWorker,
        timeoutMs: 400,
        failureThreshold: 2,
        baseCooldownMs: 10_000,
        maxCooldownMs: 40_000,
        now: () => fakeNow,
      },
    );

    const beforeAgentStart = handlers.get("before_agent_start");
    const cmd = commands.get("memory-recall");

    // 1st timeout: kills worker, breaker remains closed
    await beforeAgentStart(
      { messageType: "user", prompt: "HANG_ME", systemPromptOptions: { sections: {} } },
      { cwd: root, ui },
    );
    assert.equal(readPids().length, 1);
    assert.equal(warnings.length, 0);

    // 2nd consecutive timeout: opens circuit for 10s with 1 warning
    await beforeAgentStart(
      { messageType: "user", prompt: "HANG_ME", systemPromptOptions: { sections: {} } },
      { cwd: root, ui },
    );
    assert.equal(readPids().length, 2);
    assert.equal(warnings.length, 1);
    assert.equal(statuses.at(-1), "memory: cooldown");

    // During cooldown (5s elapsed): returns immediately without spawning a worker
    fakeNow += 5_000;
    const sCooldown = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "OK_QUERY", systemPromptOptions: { sections: sCooldown } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sCooldown, false);
    assert.equal(readPids().length, 2);
    assert.equal(warnings.length, 1);

    // After 10s cooldown expires: half-open probe fails -> exponential cooldown doubles to 20s, no duplicate warning
    fakeNow += 5_001;
    await beforeAgentStart(
      { messageType: "user", prompt: "HANG_ME", systemPromptOptions: { sections: {} } },
      { cwd: root, ui },
    );
    assert.equal(readPids().length, 3);
    assert.equal(warnings.length, 1);

    // 15s into the 20s cooldown: still in cooldown, no spawn
    fakeNow += 15_000;
    await beforeAgentStart(
      { messageType: "user", prompt: "OK_QUERY", systemPromptOptions: { sections: {} } },
      { cwd: root, ui },
    );
    assert.equal(readPids().length, 3);

    // Manual reset via /memory-recall retry clears cooldown and allows immediate recovery
    cmd.handler("retry", { ui });
    const sRecovered = {};
    await beforeAgentStart(
      { messageType: "user", prompt: "OK_QUERY", systemPromptOptions: { sections: sRecovered } },
      { cwd: root, ui },
    );
    assert.equal(sRecovered.recalled_memory, "Recovered snippet");
    assert.equal(readPids().length, 4);
    assert.equal(statuses.at(-1), "memory: ok (1)");

    // Toggle recall off -> skips recall and deletes stale recalled_memory
    const offMsg = cmd.handler("toggle", { ui });
    assert.match(offMsg, /paused/i);
    assert.equal(statuses.at(-1), "memory: paused");

    const sPaused = { recalled_memory: "stale" };
    await beforeAgentStart(
      { messageType: "user", prompt: "OK_QUERY", systemPromptOptions: { sections: sPaused } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sPaused, false);

    // Toggle back on -> resumes recall
    const onMsg = cmd.handler("toggle", { ui });
    assert.match(onMsg, /enabled/i);
    const sResumed = {};
    await beforeAgentStart(
      { messageType: "user", prompt: "OK_QUERY", systemPromptOptions: { sections: sResumed } },
      { cwd: root, ui },
    );
    assert.equal(sResumed.recalled_memory, "Recovered snippet");
  } finally {
    for (const pid of readPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DEFAULT_CONFIG and loadConfig define opt-in claude, codex, and cursor targets with expanded paths and zero unknown-key warnings", () => {
  assert.equal(DEFAULT_CONFIG.targets.claude.enable, false);
  assert.equal(DEFAULT_CONFIG.targets.codex.enable, false);
  assert.equal(DEFAULT_CONFIG.targets.cursor.enable, false);

  const root = makeTempDir("agent-memory-new-targets-cfg-");
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        targets: {
          claude: {
            enable: true,
            dir: "~/.claude",
            claudeFile: "~/.claude/CLAUDE.md",
            mcpConfigPath: "~/.claude.json",
            mcpServerName: "agent-memory",
            injectPrompt: true,
          },
          codex: {
            enable: true,
            dir: "~/.codex",
            agentsFile: "~/.codex/AGENTS.md",
            configPath: "~/.codex/config.toml",
            mcpServerName: "agent-memory",
            injectPrompt: false,
          },
          cursor: {
            enable: true,
            dir: "~/.cursor",
            mcpConfigPath: "~/.cursor/mcp.json",
            mcpServerName: "agent-memory",
          },
        },
      }),
    );

    const loaded = loadConfig({ configPath: cfgPath, strictConfig: true });
    assert.deepEqual(loaded.configWarnings, []);
    const home = os.homedir();
    assert.equal(loaded.targets.claude.dir, path.join(home, ".claude"));
    assert.equal(loaded.targets.claude.claudeFile, path.join(home, ".claude", "CLAUDE.md"));
    assert.equal(loaded.targets.claude.mcpConfigPath, path.join(home, ".claude.json"));
    assert.equal(loaded.targets.codex.dir, path.join(home, ".codex"));
    assert.equal(loaded.targets.codex.agentsFile, path.join(home, ".codex", "AGENTS.md"));
    assert.equal(loaded.targets.codex.configPath, path.join(home, ".codex", "config.toml"));
    assert.equal(loaded.targets.codex.injectPrompt, false);
    assert.equal(loaded.targets.cursor.dir, path.join(home, ".cursor"));
    assert.equal(loaded.targets.cursor.mcpConfigPath, path.join(home, ".cursor", "mcp.json"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("getTargetMode and isEnabled handle auto, true, and false target modes compatibly", () => {
  assert.equal(DEFAULT_CONFIG.targets.alma.enable, "auto");
  assert.equal(DEFAULT_CONFIG.targets.pi.enable, "auto");
  assert.equal(DEFAULT_CONFIG.targets.antigravity.enable, "auto");

  assert.equal(getTargetMode(DEFAULT_CONFIG.targets.alma, false), "auto");
  assert.equal(getTargetMode({ enable: "auto" }, false), "auto");
  assert.equal(getTargetMode({ enable: true }, false), true);
  assert.equal(getTargetMode({ enable: false }, false), false);
  assert.equal(getTargetMode({ enable: "auto", enabled: false }, false), false);
  assert.equal(getTargetMode({ enable: "auto", enabled: true }, false), true);
  assert.equal(getTargetMode({ enable: false, enabled: "auto" }, false), false);
  assert.equal(getTargetMode({}, false), false);
  assert.equal(getTargetMode(null, "auto"), "auto");

  assert.equal(isEnabled({ enable: "auto" }, false), true);
  assert.equal(isEnabled({ enabled: "auto" }, false), true);
  assert.equal(isEnabled({ enable: "auto", enabled: false }, false), false);
  assert.equal(isEnabled({ enable: false, enabled: "auto" }, false), false);
});

test("CLI install-targets on clean HOME skips all uninstalled agents, installs selectively when ~/.pi/agent exists, and creates enabled targets with --force", () => {
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-clean-home-"));
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const baseEnv = {
    ...process.env,
    HOME: cleanHome,
    XDG_CONFIG_HOME: path.join(cleanHome, ".config"),
    XDG_STATE_HOME: path.join(cleanHome, ".local", "state"),
  };
  delete baseEnv.AGENT_MEMORY_CONFIG;
  delete baseEnv.AGENT_MEMORY_DATA_DIR;

  try {
    // 1. Clean HOME: exits 0, creates zero agent files/dirs, reports structured skipped: true
    const cleanRes = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "install-targets"],
      { encoding: "utf8", env: baseEnv },
    );
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    assert.doesNotMatch(cleanRes.stderr, /ExperimentalWarning: SQLite/);
    const cleanOut = JSON.parse(cleanRes.stdout);
    assert.equal(cleanOut.almaMcp.skipped, true);
    assert.equal(cleanOut.almaMcp.changed, false);
    assert.match(cleanOut.almaMcp.reason, /agent directory not found/);
    assert.equal(cleanOut.almaSettings.skipped, true);
    assert.match(cleanOut.almaSettings.reason, /agent directory not found/);
    assert.equal(cleanOut.antigravityMcp.skipped, true);
    assert.equal(cleanOut.antigravityMcp.changed, false);
    assert.match(cleanOut.antigravityMcp.reason, /agent directory not found/);
    assert.equal(cleanOut.piExtension.skipped, true);
    assert.equal(cleanOut.piExtension.changed, false);
    assert.match(cleanOut.piExtension.reason, /agent directory not found/);

    assert.equal(fs.existsSync(path.join(cleanHome, ".config", "alma")), false);
    assert.equal(fs.existsSync(path.join(cleanHome, ".gemini")), false);
    assert.equal(fs.existsSync(path.join(cleanHome, ".pi")), false);

    // 2. Selective install when only ~/.pi/agent exists
    fs.mkdirSync(path.join(cleanHome, ".pi", "agent"), { recursive: true });
    const selectiveRes = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "install-targets"],
      { encoding: "utf8", env: baseEnv },
    );
    assert.equal(selectiveRes.status, 0, selectiveRes.stderr);
    const selectiveOut = JSON.parse(selectiveRes.stdout);
    assert.equal(selectiveOut.piExtension.changed, true);
    assert.equal(selectiveOut.piExtension.skipped, undefined);
    assert.equal(fs.existsSync(path.join(cleanHome, ".pi", "agent", "extensions", "agent-memory.ts")), true);
    assert.equal(selectiveOut.almaMcp.skipped, true);
    assert.equal(selectiveOut.antigravityMcp.skipped, true);
    assert.equal(fs.existsSync(path.join(cleanHome, ".config", "alma")), false);
    assert.equal(fs.existsSync(path.join(cleanHome, ".gemini")), false);

    // 3. --force on a clean HOME creates all enabled targets
    const forceHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-force-home-"));
    try {
      const forceEnv = {
        ...baseEnv,
        HOME: forceHome,
        XDG_CONFIG_HOME: path.join(forceHome, ".config"),
        XDG_STATE_HOME: path.join(forceHome, ".local", "state"),
      };
      const forceRes = spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          cliPath,
          "install-targets",
          "--force",
          "--mcp-cmd",
          "/bin/mock-mcp",
        ],
        { encoding: "utf8", env: forceEnv },
      );
      assert.equal(forceRes.status, 0, forceRes.stderr);
      const forceOut = JSON.parse(forceRes.stdout);
      assert.equal(forceOut.almaMcp.changed, true);
      assert.equal(forceOut.antigravityMcp.changed, true);
      assert.equal(forceOut.piExtension.changed, true);
      assert.equal(fs.existsSync(path.join(forceHome, ".config", "alma", "mcp.json")), true);
      assert.equal(fs.existsSync(path.join(forceHome, ".gemini", "config", "mcp_config.json")), true);
      assert.equal(fs.existsSync(path.join(forceHome, ".pi", "agent", "extensions", "agent-memory.ts")), true);

      // 4. --force still respects explicit enable: false
      const cfgPath = path.join(forceHome, "disabled-agy.json");
      const disabledAgyMcp = path.join(forceHome, "disabled-gemini", "config", "mcp_config.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          targets: {
            antigravity: {
              enable: false,
              geminiFile: path.join(forceHome, "disabled-gemini", "GEMINI.md"),
              mcpConfigPath: disabledAgyMcp,
            },
          },
        }),
      );
      const forceDisabledRes = spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", cliPath, "install-targets", "--force", "--config", cfgPath],
        { encoding: "utf8", env: forceEnv },
      );
      assert.equal(forceDisabledRes.status, 0, forceDisabledRes.stderr);
      const forceDisabledOut = JSON.parse(forceDisabledRes.stdout);
      assert.equal(forceDisabledOut.antigravityMcp, undefined);
      assert.equal(fs.existsSync(disabledAgyMcp), false);
    } finally {
      fs.rmSync(forceHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(cleanHome, { recursive: true, force: true });
  }
});

test("installTargetIntegrations and injectTargets honor enable: true vs auto vs false and force overrides", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-target-modes-"));
  const piExtSrc = path.resolve("extensions/pi-agent-memory.ts");
  try {
    const dataDir = path.join(root, "state");
    const almaDir = path.join(root, "alma-missing");
    const piDir = path.join(root, "pi-missing");
    const agyDir = path.join(root, "agy-missing");

    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      targets: {
        alma: {
          enable: true,
          dir: almaDir,
          memoryFile: path.join(almaDir, "MEMORY.md"),
          apiUrl: "http://127.0.0.1:1",
        },
        pi: {
          enable: "auto",
          dir: piDir,
          agentsFile: path.join(piDir, "AGENTS.md"),
        },
        antigravity: {
          enable: false,
          geminiFile: path.join(agyDir, "GEMINI.md"),
          mcpConfigPath: path.join(agyDir, "config", "mcp_config.json"),
        },
      },
    });

    const installed = await installTargetIntegrations(cfg, {
      mcpCommand: "/bin/mock-mcp",
      piExtensionSrc: piExtSrc,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    // alma (enable: true) force-creates even though almaDir was absent
    assert.equal(installed.almaMcp.changed, true);
    assert.equal(fs.existsSync(path.join(almaDir, "mcp.json")), true);
    // pi (enable: "auto") skips because piDir is absent
    assert.equal(installed.piExtension.skipped, true);
    assert.equal(installed.piExtension.changed, false);
    assert.equal(fs.existsSync(piDir), false);
    // antigravity (enable: false) is omitted
    assert.equal(installed.antigravityMcp, undefined);
    assert.equal(fs.existsSync(agyDir), false);

    // Seed MEMORY.md so injectTargets has shared memory content to inject
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Runs NixOS and macOS\n");

    const injAuto = injectTargets(cfg);
    assert.equal(injAuto.skipped, false);
    assert.equal(injAuto.results.alma.changed, true);
    assert.equal(injAuto.results.pi.skipped, true);
    assert.equal(injAuto.results.pi.changed, false);
    assert.match(injAuto.results.pi.reason, /agent directory not found/);
    assert.equal(injAuto.results.antigravity, undefined);
    assert.equal(fs.existsSync(path.join(piDir, "AGENTS.md")), false);

    // Creating piDir makes auto-mode injectTargets succeed on Pi
    fs.mkdirSync(piDir, { recursive: true });
    const injPresent = injectTargets(cfg);
    assert.equal(injPresent.results.pi.changed, true);
    assert.equal(injPresent.results.pi.skipped, undefined);
    assert.equal(fs.existsSync(path.join(piDir, "AGENTS.md")), true);

    // force: true creates auto targets even when base directory does not exist yet
    const freshPiDir = path.join(root, "pi-force");
    const cfgForce = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir,
      targets: {
        alma: { enable: false, dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md") },
        pi: { enable: "auto", dir: freshPiDir, agentsFile: path.join(freshPiDir, "AGENTS.md") },
        antigravity: {
          enable: false,
          geminiFile: path.join(agyDir, "GEMINI.md"),
          mcpConfigPath: path.join(agyDir, "config", "mcp_config.json"),
        },
      },
    });
    const injForced = injectTargets(cfgForce, { force: true });
    assert.equal(injForced.results.pi.changed, true);
    assert.equal(fs.existsSync(path.join(freshPiDir, "AGENTS.md")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("upsertCodexMcpToml and removeCodexMcpToml handle comments, unrelated tables, quoted keys, multiline strings/arrays, permissions, and idempotency", () => {
  const root = makeTempDir("agent-memory-codex-toml-");
  try {
    const tomlPath = path.join(root, ".codex", "config.toml");

    // 1. Create new file from scratch
    const created = upsertCodexMcpToml(tomlPath, "agent-memory", {
      command: "/usr/local/bin/agent-memory-mcp",
      args: [],
    });
    assert.equal(created.changed, true);
    assert.equal(
      fs.readFileSync(tomlPath, "utf8"),
      '[mcp_servers.agent-memory]\ncommand = "/usr/local/bin/agent-memory-mcp"\nargs = []\n',
    );

    // Idempotent second run
    const second = upsertCodexMcpToml(tomlPath, "agent-memory", {
      command: "/usr/local/bin/agent-memory-mcp",
      args: [],
    });
    assert.equal(second.changed, false);

    // 2. Preserve comments, top-level keys, multiline strings containing fake headers, unrelated tables, and file mode
    const richToml = [
      "# Top-level Codex configuration",
      'model = "gpt-5-codex"',
      'system_prompt = """',
      "[mcp_servers.agent-memory]",
      'command = "fake-inside-multiline"',
      '"""',
      "",
      "[mcp_servers.other-tool] # unrelated server",
      'command = "other-mcp"',
      'args = ["--stdio"]',
      "",
      '[[projects]]',
      'path = "/tmp/demo"',
      "",
    ].join("\n");
    fs.writeFileSync(tomlPath, richToml, { mode: 0o644 });
    if (process.platform !== "win32") {
      fs.chmodSync(tomlPath, 0o644);
    }

    const dry = upsertCodexMcpToml(
      tomlPath,
      "agent-memory",
      { command: "agent-memory-mcp", args: [] },
      { dryRun: true },
    );
    assert.equal(dry.changed, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.action, "update");
    assert.equal(fs.readFileSync(tomlPath, "utf8"), richToml);

    const appended = upsertCodexMcpToml(tomlPath, "agent-memory", {
      command: "agent-memory-mcp",
      args: [],
    });
    assert.equal(appended.changed, true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(tomlPath).mode & 0o777, 0o644);
    }
    const afterAppend = fs.readFileSync(tomlPath, "utf8");
    assert.ok(afterAppend.includes("# Top-level Codex configuration"));
    assert.ok(afterAppend.includes('command = "fake-inside-multiline"'));
    assert.ok(afterAppend.includes("[mcp_servers.other-tool] # unrelated server"));
    assert.ok(afterAppend.includes("[[projects]]"));
    assert.ok(afterAppend.includes('[mcp_servers.agent-memory]\ncommand = "agent-memory-mcp"\nargs = []\n'));

    // 3. Update existing quoted header with multiline args, extra keys, inline comments, and subtable
    const existingQuoted = [
      "# Keep header comment",
      '[mcp_servers."agent-memory"] # existing section',
      "# Keep section comment",
      'command = "old-cmd"',
      "args = [",
      '  "--legacy",',
      "]",
      "startup_timeout_sec = 30",
      "",
      "[mcp_servers.agent-memory.env]",
      'AGENT_MEMORY_DATA_DIR = "/tmp/mem"',
      "",
      "[profiles.default]",
      'approval_policy = "on-request"',
      "",
    ].join("\n");
    fs.writeFileSync(tomlPath, existingQuoted);

    const updated = upsertCodexMcpToml(tomlPath, "agent-memory", {
      command: "/opt/agent-memory-mcp",
      args: [],
    });
    assert.equal(updated.changed, true);
    const afterUpdate = fs.readFileSync(tomlPath, "utf8");
    assert.ok(afterUpdate.includes('[mcp_servers."agent-memory"] # existing section'));
    assert.ok(afterUpdate.includes("# Keep section comment"));
    assert.ok(afterUpdate.includes('command = "/opt/agent-memory-mcp"'));
    assert.ok(afterUpdate.includes("args = []"));
    assert.ok(!afterUpdate.includes("--legacy"));
    assert.ok(afterUpdate.includes("startup_timeout_sec = 30"));
    assert.ok(afterUpdate.includes("[mcp_servers.agent-memory.env]"));
    assert.ok(afterUpdate.includes('AGENT_MEMORY_DATA_DIR = "/tmp/mem"'));
    assert.ok(afterUpdate.includes("[profiles.default]"));

    // Idempotent after update
    const updatedAgain = upsertCodexMcpToml(tomlPath, "agent-memory", {
      command: "/opt/agent-memory-mcp",
      args: [],
    });
    assert.equal(updatedAgain.changed, false);

    // 4. Single-quoted header update & removal
    const singleQuoted = [
      "[mcp_servers.'agent-memory']",
      'command = "stale"',
      "",
      "[other]",
      "enabled = true",
      "",
    ].join("\n");
    fs.writeFileSync(tomlPath, singleQuoted);
    const fixedSingle = upsertCodexMcpToml(tomlPath, "agent-memory", {
      command: "agent-memory-mcp",
      args: [],
    });
    assert.equal(fixedSingle.changed, true);
    assert.ok(fs.readFileSync(tomlPath, "utf8").includes('command = "agent-memory-mcp"\nargs = []\n'));

    const removed = removeCodexMcpToml(tomlPath, "agent-memory");
    assert.equal(removed.changed, true);
    assert.equal(removed.removed, true);
    assert.equal(fs.readFileSync(tomlPath, "utf8"), "[other]\nenabled = true\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI install-targets supports --target (single, comma-separated, repeatable), --detect, --dry-run, and preserves Claude/Cursor/Codex files & permissions", async () => {
  const root = makeTempDir("agent-memory-cli-targets-");
  try {
    const cliPath = path.resolve("bin/agent-memory.mjs");
    const dataDir = path.join(root, "state");
    const almaDir = path.join(root, "alma");
    const piDir = path.join(root, "pi");
    const agyDir = path.join(root, "gemini");
    const claudeDir = path.join(root, ".claude");
    const claudeMcpPath = path.join(root, ".claude.json");
    const codexDir = path.join(root, ".codex");
    const codexConfigPath = path.join(codexDir, "config.toml");
    const cursorDir = path.join(root, ".cursor");
    const cursorMcpPath = path.join(cursorDir, "mcp.json");

    // Pre-populate Claude ~/.claude.json with unrelated top-level keys & custom 0o644 mode
    const initialClaudeJson = {
      numStartups: 42,
      theme: "dark",
      projects: { "/workspace/app": { allowedTools: ["Read"] } },
      mcpServers: {
        existing: { command: "existing-mcp", args: ["--flag"] },
      },
    };
    fs.writeFileSync(claudeMcpPath, `${JSON.stringify(initialClaudeJson, null, 2)}\n`, { mode: 0o644 });
    if (process.platform !== "win32") {
      fs.chmodSync(claudeMcpPath, 0o644);
    }

    // Create only claudeDir and cursorDir (leave codexDir, almaDir, piDir, agyDir absent for --detect test)
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir,
        targets: {
          alma: { enable: true, dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md"), apiUrl: "http://127.0.0.1:1" },
          pi: { enable: true, dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
          antigravity: {
            enable: true,
            geminiFile: path.join(agyDir, "GEMINI.md"),
            mcpConfigPath: path.join(agyDir, "config", "mcp_config.json"),
          },
          claude: {
            enable: false,
            dir: claudeDir,
            claudeFile: path.join(claudeDir, "CLAUDE.md"),
            mcpConfigPath: claudeMcpPath,
            mcpServerName: "agent-memory",
            injectPrompt: true,
          },
          codex: {
            enable: false,
            dir: codexDir,
            agentsFile: path.join(codexDir, "AGENTS.md"),
            configPath: codexConfigPath,
            mcpServerName: "agent-memory",
            injectPrompt: true,
          },
          cursor: {
            enable: false,
            dir: cursorDir,
            mcpConfigPath: cursorMcpPath,
            mcpServerName: "agent-memory",
          },
        },
      }),
    );

    // 1. --dry-run with --target claude,codex,cursor reports planned changes without writing files
    const dryRun = await execFileAsync(
      process.execPath,
      [
        cliPath,
        "install-targets",
        "--target",
        "claude,codex,cursor",
        "--dry-run",
        "--mcp-cmd",
        "/bin/agent-memory-mcp",
        "--config",
        cfgPath,
      ],
      { encoding: "utf8" },
    );
    const dryJson = JSON.parse(dryRun.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.claudeMcp.changed, true);
    assert.equal(dryJson.claudeMcp.action, "update");
    assert.equal(dryJson.codexMcp.changed, true);
    assert.equal(dryJson.codexMcp.action, "create");
    assert.equal(dryJson.cursorMcp.changed, true);
    assert.equal(dryJson.cursorMcp.action, "create");
    assert.equal(dryJson.almaMcp, undefined);
    assert.equal(dryJson.antigravityMcp, undefined);
    assert.equal(dryJson.piExtension, undefined);
    assert.equal(fs.existsSync(codexConfigPath), false);
    assert.equal(fs.existsSync(cursorMcpPath), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(claudeMcpPath, "utf8")), initialClaudeJson);

    // 2. --detect configures only clients whose config dir exists (claude + cursor, NOT codex/alma/pi/antigravity)
    const detectRun = await execFileAsync(
      process.execPath,
      [
        cliPath,
        "install-targets",
        "--detect",
        "--mcp-cmd",
        "/bin/agent-memory-mcp",
        "--config",
        cfgPath,
      ],
      { encoding: "utf8" },
    );
    const detectJson = JSON.parse(detectRun.stdout);
    assert.equal(detectJson.claudeMcp.changed, true);
    assert.equal(detectJson.cursorMcp.changed, true);
    assert.equal(detectJson.codexMcp, undefined);
    assert.equal(detectJson.almaMcp, undefined);
    assert.equal(detectJson.piExtension, undefined);
    assert.equal(detectJson.antigravityMcp, undefined);

    // Verify Claude ~/.claude.json preserved unrelated top-level keys, other servers, and mode 0o644
    const claudeAfter = JSON.parse(fs.readFileSync(claudeMcpPath, "utf8"));
    assert.equal(claudeAfter.numStartups, 42);
    assert.equal(claudeAfter.theme, "dark");
    assert.deepEqual(claudeAfter.projects, initialClaudeJson.projects);
    assert.deepEqual(claudeAfter.mcpServers.existing, { command: "existing-mcp", args: ["--flag"] });
    assert.deepEqual(claudeAfter.mcpServers["agent-memory"], { command: "/bin/agent-memory-mcp", args: [] });
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(claudeMcpPath).mode & 0o777, 0o644);
    }

    // Verify Cursor ~/.cursor/mcp.json was written and is idempotent
    const cursorAfter = JSON.parse(fs.readFileSync(cursorMcpPath, "utf8"));
    assert.deepEqual(cursorAfter.mcpServers["agent-memory"], { command: "/bin/agent-memory-mcp", args: [] });

    // 3. Repeatable --target flags configure codex and re-check cursor idempotently
    const repeatRun = await execFileAsync(
      process.execPath,
      [
        cliPath,
        "install-targets",
        "--target",
        "codex",
        "--target",
        "cursor",
        "--mcp-cmd",
        "/bin/agent-memory-mcp",
        "--config",
        cfgPath,
      ],
      { encoding: "utf8" },
    );
    const repeatJson = JSON.parse(repeatRun.stdout);
    assert.equal(repeatJson.codexMcp.changed, true);
    assert.equal(repeatJson.cursorMcp.changed, false);
    assert.equal(
      fs.readFileSync(codexConfigPath, "utf8"),
      '[mcp_servers.agent-memory]\ncommand = "/bin/agent-memory-mcp"\nargs = []\n',
    );

    // 4. Unknown --target exits non-zero with clear error
    const badTarget = spawnSync(
      process.execPath,
      [cliPath, "install-targets", "--target", "vscode", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.notEqual(badTarget.status, 0);
    assert.match(badTarget.stderr, /Unknown target "vscode"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("injectTargets updates Claude CLAUDE.md and Codex AGENTS.md only when enabled and injectPrompt is not false", () => {
  const root = makeTempDir("agent-memory-inject-claude-codex-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, ".claude");
    const codexDir = path.join(root, ".codex");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const codexFile = path.join(codexDir, "AGENTS.md");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(claudeFile, "# My Claude Rules\n- Always run tests\n", { mode: 0o644 });
    fs.writeFileSync(codexFile, "# My Codex Rules\n- Keep diffs small\n", { mode: 0o644 });
    if (process.platform !== "win32") {
      fs.chmodSync(claudeFile, 0o644);
      fs.chmodSync(codexFile, 0o644);
    }

    const baseCfg = loadConfig({
      dataDir,
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false, dir: claudeDir, claudeFile, mcpConfigPath: path.join(root, ".claude.json") },
        codex: { enable: false, dir: codexDir, agentsFile: codexFile, configPath: path.join(codexDir, "config.toml") },
        cursor: { enable: false, dir: path.join(root, ".cursor"), mcpConfigPath: path.join(root, ".cursor", "mcp.json") },
      },
    });
    fs.mkdirSync(path.dirname(baseCfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(baseCfg.memoryMdPath, "## Profile\n- Prefers Node 24 zero-dependency tools\n");

    // 1. Disabled by default: neither file is modified
    const resDisabled = injectTargets(baseCfg);
    assert.deepEqual(resDisabled.results, {});
    assert.doesNotMatch(fs.readFileSync(claudeFile, "utf8"), /agent-memory:begin/);
    assert.doesNotMatch(fs.readFileSync(codexFile, "utf8"), /agent-memory:begin/);

    // 2. Enabled with injectPrompt: true (default) updates both files inside markers while preserving user rules & mode
    const enabledCfg = {
      ...baseCfg,
      targets: {
        ...baseCfg.targets,
        claude: { ...baseCfg.targets.claude, enable: true },
        codex: { ...baseCfg.targets.codex, enable: true },
      },
    };
    const resEnabled = injectTargets(enabledCfg);
    assert.equal(resEnabled.results.claude.changed, true);
    assert.equal(resEnabled.results.codex.changed, true);
    const claudeContent = fs.readFileSync(claudeFile, "utf8");
    const codexContent = fs.readFileSync(codexFile, "utf8");
    assert.match(claudeContent, /Always run tests/);
    assert.match(claudeContent, /agent-memory:begin/);
    assert.match(claudeContent, /Prefers Node 24 zero-dependency tools/);
    assert.match(codexContent, /Keep diffs small/);
    assert.match(codexContent, /agent-memory:begin/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(claudeFile).mode & 0o777, 0o644);
      assert.equal(fs.statSync(codexFile).mode & 0o777, 0o644);
    }

    // 3. injectPrompt: false skips injection even when target is enabled
    const noPromptCfg = {
      ...enabledCfg,
      targets: {
        ...enabledCfg.targets,
        claude: { ...enabledCfg.targets.claude, injectPrompt: false },
        codex: { ...enabledCfg.targets.codex, injectPrompt: false },
      },
    };
    const resNoPrompt = injectTargets(noPromptCfg);
    assert.deepEqual(resNoPrompt.results, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("installTargetIntegrations injects canonical prompt filter into standalone Pi extension with full parity and idempotency", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-filter-parity-"));
  const pidsFile = path.join(root, "worker-pids.log");
  const queriesFile = path.join(root, "worker-queries.log");
  const readPids = () =>
    fs.existsSync(pidsFile)
      ? fs
          .readFileSync(pidsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number)
      : [];
  const readQueries = () =>
    fs.existsSync(queriesFile)
      ? fs
          .readFileSync(queriesFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
      : [];

  try {
    // 1. Canonical exports in src/text-search.mjs and re-export in src/utils.mjs
    assert.ok(textSearch.LOW_INFO_EXACT instanceof Set);
    assert.equal(textSearch.LOW_INFO_EXACT.size, 27);
    assert.equal(typeof textSearch.renderStandalonePromptFilter, "function");
    assert.equal(utils.isLowInformationQuery, textSearch.isLowInformationQuery);

    // 2. Unrendered template has placeholder block (no hardcoded LOW_INFO_EXACT) and stays valid TypeScript
    const templatePath = path.resolve("extensions/pi-agent-memory.ts");
    const templateSrc = fs.readFileSync(templatePath, "utf8");
    assert.equal(templateSrc.includes("const LOW_INFO_EXACT"), false);
    assert.ok(templateSrc.includes("// __AGENT_MEMORY_PROMPT_FILTER_BEGIN__"));
    assert.ok(templateSrc.includes("// __AGENT_MEMORY_PROMPT_FILTER_END__"));
    const directMod = await import(`${pathToFileURL(templatePath).href}?template-check=${Date.now()}`);
    assert.equal(typeof directMod.default, "function");

    // 3. Install standalone Pi extension and verify placeholder replacement + no runtime import
    const mockWorker = path.join(root, "parity-worker.mjs");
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
        "  const query = msg.params?.arguments?.query ?? '';",
        `  fs.appendFileSync(${JSON.stringify(queriesFile)}, \`\${query}\\n\`);`,
        "  process.stdout.write(JSON.stringify({",
        '    jsonrpc: "2.0",',
        "    id: msg.id,",
        '    result: { structuredContent: { rendered: `recalled:${query}`, memories: [{ id: 1 }] } },',
        '  }) + "\\n");',
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const piDir = path.join(root, ".pi", "agent");
    const cfg = loadConfig({
      dataDir: path.join(root, "state"),
      sources: { alma: { enable: false }, obelisk: { enable: false }, antigravity: { enable: false } },
      targets: {
        alma: { enable: false },
        antigravity: { enable: false },
        pi: { enable: true, dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
      },
    });

    const installOpts = {
      mcpCommand: mockWorker,
      cliCommand: "/nix/store/fake/bin/agent-memory",
      piExtensionSrc: templatePath,
    };
    const firstInstall = await installTargetIntegrations(cfg, installOpts);
    assert.equal(firstInstall.piExtension.changed, true);

    const extDest = path.join(piDir, "extensions", "agent-memory.ts");
    const installedSrc = fs.readFileSync(extDest, "utf8");
    assert.equal(installedSrc.includes("__AGENT_MEMORY_PROMPT_FILTER_BEGIN__"), false);
    assert.equal(installedSrc.includes("__AGENT_MEMORY_PROMPT_FILTER_END__"), false);
    assert.equal(installedSrc.includes("__AGENT_MEMORY_MCP__"), false);
    assert.equal(installedSrc.includes("__AGENT_MEMORY_PI_TIMEOUT_MS__"), false);
    assert.equal(/text-search\.mjs/.test(installedSrc), false);
    assert.ok(installedSrc.includes(textSearch.renderStandalonePromptFilter()));

    // 4. Re-running installTargetIntegrations with unchanged inputs is idempotent
    const secondInstall = await installTargetIntegrations(cfg, installOpts);
    assert.equal(secondInstall.piExtension.changed, false);

    // 5. Standalone execution and full parity with src/text-search.mjs
    const { default: installedExt } = await import(`${pathToFileURL(extDest).href}?parity=${Date.now()}`);
    const handlers = new Map();
    installedExt({
      on(eventName, handler) {
        handlers.set(eventName, handler);
      },
    });
    const beforeAgentStart = handlers.get("before_agent_start");
    assert.equal(typeof beforeAgentStart, "function");

    const lowInfoPrompts = [
      ...textSearch.LOW_INFO_EXACT,
      "",
      "   ",
      "  HI  ",
      "  OK  ",
      "  好的  ",
      "\t谢谢\n",
    ];
    for (const prompt of lowInfoPrompts) {
      assert.equal(
        textSearch.isLowInformationQuery(prompt),
        true,
        `expected canonical isLowInformationQuery(${JSON.stringify(prompt)}) to be true`,
      );
      const sections = { recalled_memory: "stale" };
      await beforeAgentStart(
        { messageType: "user", prompt, systemPromptOptions: { sections } },
        { cwd: root },
      );
      assert.equal(
        "recalled_memory" in sections,
        false,
        `expected installed extension to clear recalled_memory for ${JSON.stringify(prompt)}`,
      );
    }
    assert.deepEqual(readPids(), [], "low-information prompts must never spawn the MCP worker");
    assert.deepEqual(readQueries(), []);

    const substantivePrompts = ["pi", "go", "db", "C++", "a", "valgrind sing-box memory leak"];
    for (const prompt of substantivePrompts) {
      assert.equal(
        textSearch.isLowInformationQuery(prompt),
        false,
        `expected canonical isLowInformationQuery(${JSON.stringify(prompt)}) to be false`,
      );
      const sections = {};
      await beforeAgentStart(
        { messageType: "user", prompt, systemPromptOptions: { sections } },
        { cwd: root },
      );
      assert.equal(sections.recalled_memory, `recalled:${prompt}`);
    }
    assert.equal(readPids().length, 1, "substantive prompts should share one persistent MCP worker");
    assert.deepEqual(readQueries(), substantivePrompts);
  } finally {
    for (const pid of readPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension bounds recalled summaries and rendered block, supports /memory-recall last, unifies on/toggle health, and warns once on missing sections", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-ux-"));
  const pidsFile = path.join(root, "ux-pids.log");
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
    const longItem = "First\nline\twith   extra whitespace " + "A".repeat(260);
    const longRendered = "Recalled header\n" + "R".repeat(3200);
    const mockWorker = path.join(root, "ux-worker.mjs");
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
        "  const query = msg.params?.arguments?.query;",
        "  let sc;",
        '  if (query === "MANY_LONG") {',
        "    sc = {",
        `      rendered: ${JSON.stringify(longRendered)},`,
        "      memories: [",
        `        { id: "m1", content: ${JSON.stringify(longItem)} },`,
        '        { id: "m2", content: "Second recalled item" },',
        '        { id: "m3", content: "Third recalled item" },',
        '        { id: "m4", content: "Fourth item should be dropped from summaries" },',
        '        { id: "m5", content: "Fifth item should be dropped from summaries" },',
        "      ],",
        '      mode: "llm",',
        "      fallback: false,",
        "      candidateCount: 12,",
        "    };",
        '  } else if (query === "FALLBACK_ONE") {',
        "    sc = {",
        '      rendered: "- fallback snippet",',
        '      memories: [{ id: "f1", content: "fallback snippet" }],',
        '      mode: "heuristic",',
        "      fallback: true,",
        '      fallbackReason: "API offline",',
        "      candidateCount: 3,",
        "    };",
        "  } else {",
        "    sc = {",
        '      rendered: "",',
        "      memories: [],",
        '      mode: "llm",',
        "      fallback: false,",
        '      skipReason: "no_candidates",',
        "      candidateCount: 0,",
        "    };",
        "  }",
        "  process.stdout.write(JSON.stringify({",
        '    jsonrpc: "2.0",',
        "    id: msg.id,",
        "    result: { structuredContent: sc },",
        '  }) + "\\n");',
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?ux=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    const createHost = () => {
      const handlers = new Map();
      const commands = new Map();
      const statuses = [];
      const warnings = [];
      const ui = {
        setStatus(_key, text) {
          statuses.push(text);
        },
        notify(message, level) {
          if (level === "warning") warnings.push(message);
        },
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
      return {
        before: handlers.get("before_agent_start"),
        cmd: commands.get("memory-recall"),
        statuses,
        warnings,
        ui,
      };
    };

    // 1. Idle state: /memory-recall last reports nothing injected yet; on & toggle both restore idle
    const idleHost = createHost();
    assert.match(idleHost.cmd.handler("last", { ui: idleHost.ui }), /No memories have been injected/i);

    idleHost.cmd.handler("off", { ui: idleHost.ui });
    assert.equal(idleHost.statuses.at(-1), "memory: paused");
    const onIdleReport = idleHost.cmd.handler("on", { ui: idleHost.ui });
    assert.match(onIdleReport, /Memory recall status: idle/);
    assert.equal(idleHost.statuses.at(-1), "memory: idle");

    idleHost.cmd.handler("toggle", { ui: idleHost.ui });
    assert.equal(idleHost.statuses.at(-1), "memory: paused");
    idleHost.cmd.handler("toggle", { ui: idleHost.ui });
    assert.match(idleHost.cmd.handler("status", { ui: idleHost.ui }), /Memory recall status: idle/);
    assert.equal(idleHost.statuses.at(-1), "memory: idle");

    // 2. Bounded recalled summaries (max 3, single-line, char-capped) & bounded rendered block
    const sMany = {};
    await idleHost.before(
      { messageType: "user", prompt: "MANY_LONG", systemPromptOptions: { sections: sMany } },
      { cwd: root, ui: idleHost.ui },
    );
    assert.equal(sMany.recalled_memory, longRendered);

    const manyStatus = idleHost.cmd.handler("status", { ui: idleHost.ui });
    assert.match(manyStatus, /Memory recall status: healthy/);
    const summaryLines = manyStatus.split("\n").filter((line) => line.startsWith("  - "));
    assert.equal(summaryLines.length, 3);
    assert.ok(summaryLines[0].includes("First line with extra whitespace"));
    assert.ok(summaryLines[0].length <= 164); // "  - " (4) + 160 char cap
    assert.ok(summaryLines[0].endsWith("…"));
    assert.doesNotMatch(manyStatus, /Fourth item should be dropped/);
    assert.doesNotMatch(manyStatus, /Fifth item should be dropped/);

    const manyLast = idleHost.cmd.handler("last", { ui: idleHost.ui });
    assert.match(manyLast, /Last recalled context \(5 memories\):/);
    assert.match(manyLast, /… \(truncated\)$/);
    assert.ok(manyLast.length < longRendered.length);

    // 3. Healthy state: on & toggle both restore healthy (and memory: ok (5))
    idleHost.cmd.handler("off", { ui: idleHost.ui });
    assert.equal(idleHost.statuses.at(-1), "memory: paused");
    const onHealthyReport = idleHost.cmd.handler("on", { ui: idleHost.ui });
    assert.match(onHealthyReport, /Memory recall status: healthy/);
    assert.equal(idleHost.statuses.at(-1), "memory: ok (5)");

    idleHost.cmd.handler("toggle", { ui: idleHost.ui });
    assert.equal(idleHost.statuses.at(-1), "memory: paused");
    idleHost.cmd.handler("toggle", { ui: idleHost.ui });
    assert.match(idleHost.cmd.handler("status", { ui: idleHost.ui }), /Memory recall status: healthy/);
    assert.equal(idleHost.statuses.at(-1), "memory: ok (5)");

    // 4. Degraded state: on & toggle both restore degraded (and memory: fallback (1))
    const sFallback = {};
    await idleHost.before(
      { messageType: "user", prompt: "FALLBACK_ONE", systemPromptOptions: { sections: sFallback } },
      { cwd: root, ui: idleHost.ui },
    );
    assert.equal(idleHost.statuses.at(-1), "memory: fallback (1)");

    idleHost.cmd.handler("off", { ui: idleHost.ui });
    assert.equal(idleHost.statuses.at(-1), "memory: paused");
    const onDegradedReport = idleHost.cmd.handler("on", { ui: idleHost.ui });
    assert.match(onDegradedReport, /Memory recall status: degraded/);
    assert.equal(idleHost.statuses.at(-1), "memory: fallback (1)");

    idleHost.cmd.handler("toggle", { ui: idleHost.ui });
    assert.equal(idleHost.statuses.at(-1), "memory: paused");
    idleHost.cmd.handler("toggle", { ui: idleHost.ui });
    assert.match(idleHost.cmd.handler("status", { ui: idleHost.ui }), /Memory recall status: degraded/);
    assert.equal(idleHost.statuses.at(-1), "memory: fallback (1)");

    // 5. Empty recall turn -> /memory-recall last clearly states no memories were injected
    const sEmpty = { recalled_memory: "stale" };
    await idleHost.before(
      { messageType: "user", prompt: "EMPTY_TURN", systemPromptOptions: { sections: sEmpty } },
      { cwd: root, ui: idleHost.ui },
    );
    assert.equal("recalled_memory" in sEmpty, false);
    const emptyLast = idleHost.cmd.handler("last", { ui: idleHost.ui });
    assert.match(emptyLast, /No memories were injected on the last turn/i);
    assert.match(emptyLast, /no_candidates/);

    // 6. Missing event.systemPromptOptions.sections -> unsupported status & single warning per session
    const unsupportedHost = createHost();
    await unsupportedHost.before(
      { messageType: "user", prompt: "missing sections turn 1", systemPromptOptions: {} },
      { cwd: root, ui: unsupportedHost.ui },
    );
    assert.equal(unsupportedHost.statuses.at(-1), "memory: unsupported");
    assert.equal(unsupportedHost.warnings.length, 1);
    assert.match(unsupportedHost.warnings[0], /systemPromptOptions\.sections/);
    assert.match(unsupportedHost.warnings[0], /\/memory-recall status/);

    await unsupportedHost.before(
      { messageType: "user", prompt: "missing sections turn 2" },
      { cwd: root, ui: unsupportedHost.ui },
    );
    assert.equal(unsupportedHost.warnings.length, 1);
    const unsupportedStatus = unsupportedHost.cmd.handler("status", { ui: unsupportedHost.ui });
    assert.match(unsupportedStatus, /Memory recall status: unsupported/);
    assert.match(unsupportedStatus, /systemPromptOptions\.sections/);

    // 7. Minimal pi.on-only host with missing sections does not throw
    const minimalHandlers = new Map();
    agentMemoryExtension(
      {
        on(eventName, handler) {
          minimalHandlers.set(eventName, handler);
        },
      },
      { mcpBin: mockWorker, timeoutMs: 2000 },
    );
    await minimalHandlers.get("before_agent_start")(
      { messageType: "user", prompt: "minimal missing sections" },
      { cwd: root },
    );
  } finally {
    for (const pid of readPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Symmetric target flags: inject --target/--detect/--dry-run and skipped reasons for injectPrompt:false or missing marker file", async () => {
  const root = makeTempDir("agent-memory-symmetric-inject-");
  try {
    const dataDir = path.join(root, "state");
    const claudeDir = path.join(root, ".claude");
    const codexDir = path.join(root, ".codex");
    const cursorDir = path.join(root, ".cursor");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const codexFile = path.join(codexDir, "AGENTS.md");
    const cursorRulesFile = path.join(cursorDir, "rules", "agent-memory.mdc");

    // Only claudeDir exists initially (for --detect)
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(claudeFile, "# Claude User Rules\n- Keep it simple\n");

    const cfgPath = path.join(root, "config.json");
    const rawConfig = JSON.stringify({
      dataDir,
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false, dir: claudeDir, claudeFile, mcpConfigPath: path.join(root, ".claude.json") },
        codex: { enable: false, dir: codexDir, agentsFile: codexFile, configPath: path.join(codexDir, "config.toml") },
        cursor: {
          enable: false,
          dir: cursorDir,
          rulesFile: null,
          mcpConfigPath: path.join(cursorDir, "mcp.json"),
        },
      },
    });
    fs.writeFileSync(cfgPath, rawConfig);

    const cfg = loadConfig({ configPath: cfgPath });
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Prefers symmetric CLI flags\n");

    const cliPath = path.resolve(process.cwd(), "bin/agent-memory.mjs");

    // 1. inject --dry-run --target claude,codex previews without writing to disk
    const dryRes = spawnSync(
      process.execPath,
      [cliPath, "inject", "--json", "--config", cfgPath, "--target", "claude,codex", "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(dryRes.status, 0, `inject --dry-run failed: ${dryRes.stderr}`);
    const dryOut = JSON.parse(dryRes.stdout);
    assert.equal(dryOut.dryRun, true);
    assert.equal(dryOut.results.claude.changed, true);
    assert.equal(dryOut.results.claude.action, "update");
    assert.equal(dryOut.results.codex.changed, true);
    assert.equal(dryOut.results.codex.action, "create");
    assert.doesNotMatch(fs.readFileSync(claudeFile, "utf8"), /agent-memory:begin/);
    assert.equal(fs.existsSync(codexFile), false);

    // 2. inject --detect injects only detected targets (claude) even when enable: false
    const detectRes = spawnSync(
      process.execPath,
      [cliPath, "inject", "--json", "--config", cfgPath, "--detect"],
      { encoding: "utf8" },
    );
    assert.equal(detectRes.status, 0, `inject --detect failed: ${detectRes.stderr}`);
    const detectOut = JSON.parse(detectRes.stdout);
    assert.equal(detectOut.results.claude.changed, true);
    assert.equal(detectOut.results.codex, undefined);
    assert.match(fs.readFileSync(claudeFile, "utf8"), /Keep it simple/);
    assert.match(fs.readFileSync(claudeFile, "utf8"), /Prefers symmetric CLI flags/);

    // 3. inject --target claude,codex writes memory markers into both even when enable: false
    const targetRes = spawnSync(
      process.execPath,
      [cliPath, "inject", "--json", "--config", cfgPath, "--target", "claude,codex"],
      { encoding: "utf8" },
    );
    assert.equal(targetRes.status, 0, `inject --target failed: ${targetRes.stderr}`);
    const targetOut = JSON.parse(targetRes.stdout);
    assert.equal(targetOut.results.claude.changed, false); // already up to date
    assert.equal(targetOut.results.codex.changed, true);
    assert.match(fs.readFileSync(codexFile, "utf8"), /Prefers symmetric CLI flags/);

    // 4. inject --target cursor when cursor has no marker file reports skipped without error
    const cursorNoFileRes = spawnSync(
      process.execPath,
      [cliPath, "inject", "--json", "--config", cfgPath, "--target", "cursor"],
      { encoding: "utf8" },
    );
    assert.equal(cursorNoFileRes.status, 0, `inject --target cursor failed: ${cursorNoFileRes.stderr}`);
    const cursorNoFileOut = JSON.parse(cursorNoFileRes.stdout);
    assert.equal(cursorNoFileOut.results.cursor.skipped, true);
    assert.match(cursorNoFileOut.results.cursor.reason, /no configured marker file/i);

    // 5. injectTargets with injectPrompt: false reports skipped when explicitly selected
    const noPromptCfg = {
      ...cfg,
      targets: {
        ...cfg.targets,
        cursor: { ...cfg.targets.cursor, rulesFile: cursorRulesFile, injectPrompt: false },
      },
    };
    const noPromptOut = injectTargets(noPromptCfg, { targets: ["cursor"] });
    assert.equal(noPromptOut.results.cursor.skipped, true);
    assert.match(noPromptOut.results.cursor.reason, /injectPrompt: false/);
    assert.equal(fs.existsSync(cursorRulesFile), false);

    // 6. config.json must remain completely untouched
    assert.equal(fs.readFileSync(cfgPath, "utf8"), rawConfig);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Symmetric target flags: uninstall-targets --target, --detect, --all, --dry-run, and bare orphan warnings", async () => {
  const root = makeTempDir("agent-memory-symmetric-uninstall-");
  try {
    const dataDir = path.join(root, "state");
    const almaDir = path.join(root, ".config", "alma");
    const piDir = path.join(root, ".pi", "agent");
    const agyDir = path.join(root, ".gemini");
    const claudeDir = path.join(root, ".claude");
    const codexDir = path.join(root, ".codex");
    const cursorDir = path.join(root, ".cursor");

    const almaMem = path.join(almaDir, "MEMORY.md");
    const almaMcp = path.join(almaDir, "mcp.json");
    const piAgents = path.join(piDir, "AGENTS.md");
    const piExt = path.join(piDir, "extensions", "agent-memory.ts");
    const agyGemini = path.join(agyDir, "GEMINI.md");
    const agyMcp = path.join(agyDir, "config", "mcp_config.json");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const claudeMcp = path.join(root, ".claude.json");
    const codexFile = path.join(codexDir, "AGENTS.md");
    const codexToml = path.join(codexDir, "config.toml");
    const cursorRules = path.join(cursorDir, "rules", "agent-memory.mdc");
    const cursorMcp = path.join(cursorDir, "mcp.json");

    const cfgPath = path.join(root, "config.json");
    const rawConfig = JSON.stringify({
      dataDir,
      targets: {
        alma: { enable: true, dir: almaDir, memoryFile: almaMem },
        pi: { enable: false, dir: piDir, agentsFile: piAgents },
        antigravity: { enable: false, geminiFile: agyGemini, mcpConfigPath: agyMcp },
        claude: { enable: false, dir: claudeDir, claudeFile, mcpConfigPath: claudeMcp },
        codex: { enable: false, dir: codexDir, agentsFile: codexFile, configPath: codexToml },
        cursor: { enable: false, dir: cursorDir, rulesFile: cursorRules, mcpConfigPath: cursorMcp },
      },
    });
    fs.writeFileSync(cfgPath, rawConfig);

    const cfg = loadConfig({ configPath: cfgPath });
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Notes\n- Keep user configs safe\n");

    const cliPath = path.resolve(process.cwd(), "bin/agent-memory.mjs");

    // Seed user-authored MCP entries and notes alongside agent-memory entries across all 6 targets
    fs.mkdirSync(almaDir, { recursive: true });
    fs.writeFileSync(almaMcp, JSON.stringify({ mcpServers: { "user-alma": { command: "x", args: [] } } }, null, 2));
    fs.writeFileSync(almaMem, "Alma user note\n");
    fs.writeFileSync(claudeMcp, JSON.stringify({ mcpServers: { "user-claude": { command: "y", args: [] } } }, null, 2));
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(codexToml, '[mcp_servers.user-codex]\ncommand = "z"\nargs = []\n');

    // Install all 6 targets via CLI --target
    const installRes = spawnSync(
      process.execPath,
      [
        cliPath,
        "install-targets",
        "--json",
        "--config",
        cfgPath,
        "--target",
        "alma,pi,antigravity,claude,codex,cursor",
        "--mcp-cmd",
        "/bin/mock-mcp",
      ],
      { encoding: "utf8" },
    );
    assert.equal(installRes.status, 0, `install-targets failed: ${installRes.stderr}`);
    assert.equal(fs.existsSync(piExt), true);

    // Inject markers into all 6 targets via CLI --target
    const injectRes = spawnSync(
      process.execPath,
      [cliPath, "inject", "--json", "--config", cfgPath, "--target", "alma,pi,antigravity,claude,codex,cursor"],
      { encoding: "utf8" },
    );
    assert.equal(injectRes.status, 0, `inject failed: ${injectRes.stderr}`);

    // 1. Bare uninstall-targets --dry-run cleans enabled (alma) in preview and warns about disabled orphans
    const bareDryRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath, "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(bareDryRes.status, 0, `bare uninstall --dry-run failed: ${bareDryRes.stderr}`);
    const bareDryOut = JSON.parse(bareDryRes.stdout);
    assert.equal(bareDryOut.dryRun, true);
    assert.equal(bareDryOut.almaMcp.action, "remove");
    assert.equal(bareDryOut.markers.alma.action, "clear");
    assert.equal(bareDryOut.claudeMcp, undefined);
    assert.ok(Array.isArray(bareDryOut.warnings) && bareDryOut.warnings.length === 5);
    assert.match(bareDryRes.stderr, /Disabled target "claude".*--target claude.*--all/);
    assert.match(bareDryRes.stderr, /Disabled target "pi".*Pi extension/);
    // Dry run must not mutate disk
    assert.equal(JSON.parse(fs.readFileSync(almaMcp, "utf8")).mcpServers["agent-memory"].command, "/bin/mock-mcp");

    // 2. Bare uninstall-targets cleans enabled alma and warns about disabled targets (non-fatal exit 0)
    const bareRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(bareRes.status, 0, `bare uninstall failed: ${bareRes.stderr}`);
    const bareOut = JSON.parse(bareRes.stdout);
    assert.equal(bareOut.almaMcp.removed, true);
    assert.equal(bareOut.markers.alma.changed, true);
    assert.ok(Array.isArray(bareOut.warnings) && bareOut.warnings.length === 5);
    assert.equal(JSON.parse(fs.readFileSync(almaMcp, "utf8")).mcpServers["agent-memory"], undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(almaMcp, "utf8")).mcpServers["user-alma"], { command: "x", args: [] });
    assert.match(fs.readFileSync(almaMem, "utf8"), /Alma user note/);

    // 3. uninstall-targets --target claude removes claude MCP entry and markers while targets.claude.enable stays false
    const claudeUninstRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath, "--target", "claude"],
      { encoding: "utf8" },
    );
    assert.equal(claudeUninstRes.status, 0, `uninstall --target claude failed: ${claudeUninstRes.stderr}`);
    const claudeUninstOut = JSON.parse(claudeUninstRes.stdout);
    assert.equal(claudeUninstOut.claudeMcp.removed, true);
    assert.equal(claudeUninstOut.markers.claude.changed, true);
    assert.equal(claudeUninstOut.warnings, undefined);
    assert.equal(JSON.parse(fs.readFileSync(claudeMcp, "utf8")).mcpServers["agent-memory"], undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(claudeMcp, "utf8")).mcpServers["user-claude"], { command: "y", args: [] });

    // 4. uninstall-targets --detect --target codex,cursor removes detected targets (both dirs exist)
    const detectDryRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath, "--detect", "--target", "codex", "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(detectDryRes.status, 0);
    const detectDryOut = JSON.parse(detectDryRes.stdout);
    assert.equal(detectDryOut.codexMcp.action, "remove");
    assert.equal(detectDryOut.markers.codex.action, "clear");
    assert.equal(detectDryOut.cursorMcp, undefined);

    // 5. uninstall-targets --all --dry-run previews all 6 targets without writing
    const allDryRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath, "--all", "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(allDryRes.status, 0);
    const allDryOut = JSON.parse(allDryRes.stdout);
    assert.equal(allDryOut.dryRun, true);
    assert.equal(allDryOut.piExtension.action, "remove");
    assert.equal(allDryOut.codexMcp.action, "remove");
    assert.equal(allDryOut.cursorMcp.action, "remove");
    assert.equal(allDryOut.markers.cursor.action, "clear");
    assert.equal(fs.existsSync(piExt), true);

    // 6. uninstall-targets --all cleans remaining managed entries, Pi extension, and markers across all 6 targets
    const allRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath, "--all"],
      { encoding: "utf8" },
    );
    assert.equal(allRes.status, 0, `uninstall --all failed: ${allRes.stderr}`);
    const allOut = JSON.parse(allRes.stdout);
    assert.equal(allOut.piExtension.removed, true);
    assert.equal(allOut.antigravityMcp.removed, true);
    assert.equal(allOut.codexMcp.removed, true);
    assert.equal(allOut.cursorMcp.removed, true);
    assert.equal(allOut.markers.pi.changed, true);
    assert.equal(allOut.markers.antigravity.changed, true);
    assert.equal(allOut.markers.codex.changed, true);
    assert.equal(allOut.markers.cursor.changed, true);
    assert.equal(allOut.warnings, undefined);
    assert.equal(fs.existsSync(piExt), false);
    assert.match(fs.readFileSync(codexToml, "utf8"), /\[mcp_servers\.user-codex\]/);
    assert.doesNotMatch(fs.readFileSync(codexToml, "utf8"), /agent-memory/);
    assert.doesNotMatch(fs.readFileSync(cursorRules, "utf8"), /agent-memory:begin/);

    // 7. Re-running bare uninstall-targets now reports zero orphan warnings
    const cleanBareRes = spawnSync(
      process.execPath,
      [cliPath, "uninstall-targets", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(cleanBareRes.status, 0);
    const cleanBareOut = JSON.parse(cleanBareRes.stdout);
    assert.equal(cleanBareOut.warnings, undefined);

    // 8. config.json must remain completely untouched
    assert.equal(fs.readFileSync(cfgPath, "utf8"), rawConfig);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("inspectTargets reports unified read-only readiness for all six targets without mutating disk", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-target-readiness-"));
  try {
    const almaDir = path.join(root, "alma");
    const almaMemory = path.join(almaDir, "MEMORY.md");
    fs.mkdirSync(almaDir, { recursive: true });
    fs.writeFileSync(almaMemory, "# Alma\n");

    const piDir = path.join(root, "pi-missing");
    const piAgents = path.join(piDir, "AGENTS.md");

    const antigravityMcpDir = path.join(root, "gemini", "config");
    fs.mkdirSync(antigravityMcpDir, { recursive: true });
    const antigravityMcp = path.join(antigravityMcpDir, "mcp_config.json");
    const antigravityGemini = path.join(root, "gemini-missing", "GEMINI.md");

    const claudeDir = path.join(root, "claude-missing");
    const claudeFile = path.join(claudeDir, "CLAUDE.md");
    const claudeMcp = path.join(root, "claude.json");

    const codexDir = path.join(root, "codex-present");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexAgents = path.join(codexDir, "AGENTS.md");
    const codexConfig = path.join(codexDir, "config.toml");

    const cursorDir = path.join(root, "cursor-missing");
    const cursorRules = path.join(cursorDir, "rules", "agent-memory.mdc");
    const cursorMcp = path.join(cursorDir, "mcp.json");

    const cfg = {
      targets: {
        alma: { enable: "auto", dir: almaDir, memoryFile: almaMemory },
        pi: { enable: "auto", dir: piDir, agentsFile: piAgents },
        antigravity: { enable: "auto", geminiFile: antigravityGemini, mcpConfigPath: antigravityMcp },
        claude: { enable: true, dir: claudeDir, claudeFile, mcpConfigPath: claudeMcp },
        codex: { enable: false, dir: codexDir, agentsFile: codexAgents, configPath: codexConfig },
        cursor: { enable: false, dir: cursorDir, rulesFile: cursorRules, mcpConfigPath: cursorMcp },
      },
    };

    const inspected = inspectTargets(cfg);
    assert.deepEqual(Object.keys(inspected), [...KNOWN_TARGETS]);

    assert.deepEqual(inspected.alma, {
      mode: "auto",
      enabled: true,
      detected: true,
      readiness: "auto (detected)",
      dir: almaDir,
      dirExists: true,
      memoryFile: almaMemory,
      memoryFileExists: true,
    });
    assert.deepEqual(inspected.pi, {
      mode: "auto",
      enabled: true,
      detected: false,
      readiness: "auto (not detected)",
      dir: piDir,
      dirExists: false,
      agentsFile: piAgents,
      agentsFileExists: false,
    });
    assert.deepEqual(inspected.antigravity, {
      mode: "auto",
      enabled: true,
      detected: true,
      readiness: "auto (detected)",
      geminiFile: antigravityGemini,
      geminiFileExists: false,
      mcpConfigPath: antigravityMcp,
      mcpConfigExists: false,
    });
    assert.deepEqual(inspected.claude, {
      mode: true,
      enabled: true,
      detected: false,
      readiness: "enabled",
      dir: claudeDir,
      dirExists: false,
      claudeFile,
      claudeFileExists: false,
      mcpConfigPath: claudeMcp,
      mcpConfigExists: false,
    });
    assert.deepEqual(inspected.codex, {
      mode: false,
      enabled: false,
      detected: true,
      readiness: "disabled",
      dir: codexDir,
      dirExists: true,
      agentsFile: codexAgents,
      agentsFileExists: false,
      configPath: codexConfig,
      configExists: false,
    });
    assert.deepEqual(inspected.cursor, {
      mode: false,
      enabled: false,
      detected: false,
      readiness: "disabled",
      dir: cursorDir,
      dirExists: false,
      rulesFile: cursorRules,
      rulesFileExists: false,
      mcpConfigPath: cursorMcp,
      mcpConfigExists: false,
    });

    assert.equal(formatTargetReadinessLabel("auto", true), "auto (detected)");
    assert.equal(formatTargetReadinessLabel("auto", false), "auto (not detected)");
    assert.equal(formatTargetReadinessLabel(true, false), "enabled");
    assert.equal(formatTargetReadinessLabel(false, true), "disabled");
    assert.deepEqual(inspectTarget(cfg, "alma"), inspected.alma);

    // Strictly read-only: missing directories and files must not be created
    assert.equal(fs.existsSync(piDir), false);
    assert.equal(fs.existsSync(claudeDir), false);
    assert.equal(fs.existsSync(cursorDir), false);
    assert.equal(fs.existsSync(antigravityMcp), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tiered target profiles place L1 Index before Recent Conversations, omit Recent on compact, and enforce priority-safe maxBytes trimming", () => {
  const { root, cfg, almaDir, piDir, agyDir } = makeFixture();
  try {
    // 1. Default profile & safety budget invariants
    assert.equal(DEFAULT_TARGET_PROFILES.alma, "full");
    assert.equal(DEFAULT_TARGET_PROFILES.antigravity, "compact");
    assert.equal(DEFAULT_TARGET_PROFILES.pi, "compact");
    assert.equal(DEFAULT_TARGET_PROFILES.claude, "compact");
    assert.equal(DEFAULT_TARGET_PROFILES.codex, "compact");
    assert.equal(DEFAULT_TARGET_PROFILES.cursor, "compact");
    assert.ok(DEFAULT_TARGET_MAX_BYTES.antigravity < TARGET_HOST_SAFETY_BYTES.antigravity);
    assert.equal(cfg.targets.alma.profile, "full");
    assert.equal(cfg.targets.antigravity.profile, "compact");
    assert.equal(cfg.recentConversations.maxMsgsPerSession, 5);
    assert.equal(cfg.recentConversations.maxTotalChars, 4500);
    assert.equal(cfg.dreaming.maxMemoryChars, 2000);

    // Seed explicit memories, L0, L1, and large multi-byte Recent Conversations
    fs.mkdirSync(cfg.repoDir, { recursive: true });
    fs.writeFileSync(
      cfg.memoryMdPath,
      [
        "## 活跃项目",
        ...Array.from({ length: 18 }, (_, i) => `- 项目状态第 ${i} 行：持续推进 NixOS 和 agent-memory 架构瘦身与优化`),
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      cfg.indexMdPath,
      [
        "- [2026-12-20 | alma | alma:keep-1] 关键历史索引指针 KEEP_L1_ONE",
        "- [2026-12-21 | agy | agy:keep-2] 关键历史索引指针 KEEP_L1_TWO",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      cfg.recentMdPath,
      Array.from({ length: 30 }, (_, i) => `- [2026-12-27 0${i % 10}:00 UTC | alma] 近期会话第 ${i} 条：验证中文多字节裁剪安全性`).join("\n"),
      "utf8",
    );
    const store = createStoreApi(cfg);
    store.saveExplicit({ content: "PINNED_HARD_RULE_ALWAYS_KEEP 必须优先保留置顶规则", category: "preference" });

    // 2. Full profile places L1 Index BEFORE Recent Conversations
    const fullBlock = buildSharedMemoryBlock(cfg, { profile: "full" });
    const l1Pos = fullBlock.indexOf("## 近期历史目录 (L1 Index)");
    const recentPos = fullBlock.indexOf("## 近期会话原文");
    assert.ok(l1Pos > 0 && recentPos > l1Pos, "L1 Index must precede Recent Conversations");

    // 3. Compact profile omits Recent Conversations and guides on-demand lookup
    const compactMeta = buildSharedMemoryBlockWithMeta(cfg, { profile: "compact" });
    assert.doesNotMatch(compactMeta.text, /近期会话原文/);
    assert.match(compactMeta.text, /memory_read/);
    assert.match(compactMeta.text, /KEEP_L1_ONE/);
    assert.match(compactMeta.text, /PINNED_HARD_RULE_ALWAYS_KEEP/);

    // 4. Priority-safe maxBytes trimming drops/trims Recent first while preserving explicit & L1 Index
    const tightCfg = {
      ...cfg,
      targets: {
        ...cfg.targets,
        alma: { ...cfg.targets.alma, profile: "full", maxBytes: 1800 },
        antigravity: { ...cfg.targets.antigravity, profile: "compact", maxBytes: 1800 },
        pi: { ...cfg.targets.pi, profile: "compact", maxBytes: 1800 },
      },
    };
    const inj = injectTargets(tightCfg);
    assert.equal(inj.skipped, false);
    assert.ok(Array.isArray(inj.warnings) && inj.warnings.length > 0);
    assert.equal(inj.results.alma.trimmed, true);
    assert.ok(inj.results.alma.trimmedSections.includes("recent") || inj.results.alma.droppedSections.includes("recent"));

    const almaText = fs.readFileSync(path.join(almaDir, "MEMORY.md"), "utf8");
    const agyText = fs.readFileSync(path.join(agyDir, "GEMINI.md"), "utf8");
    const piText = fs.readFileSync(path.join(piDir, "AGENTS.md"), "utf8");
    const almaInsp = utils.inspectMarkerBlock(almaText);
    const agyInsp = utils.inspectMarkerBlock(agyText);
    assert.equal(almaInsp.status, "valid");
    assert.equal(agyInsp.status, "valid");
    const almaBlockBytes = Buffer.byteLength(almaText.slice(almaInsp.beginIndex, almaInsp.endEnd), "utf8");
    const agyBlockBytes = Buffer.byteLength(agyText.slice(agyInsp.beginIndex, agyInsp.endEnd), "utf8");
    assert.ok(almaBlockBytes <= 1800, `alma block bytes ${almaBlockBytes} exceeded 1800`);
    assert.ok(agyBlockBytes <= 1800, `antigravity block bytes ${agyBlockBytes} exceeded 1800`);
    assert.ok(inj.results.alma.bytes <= 1800);
    assert.ok(inj.results.antigravity.bytes <= 1800);
    assert.match(agyText, /PINNED_HARD_RULE_ALWAYS_KEEP/);
    assert.match(agyText, /KEEP_L1_ONE/);
    assert.doesNotMatch(agyText, /近期会话原文/);
    assert.match(piText, /PINNED_HARD_RULE_ALWAYS_KEEP/);
    assert.doesNotMatch(piText, /近期会话原文/);

    // 5. Explicit memory overflow warning surfaced via injectTargets
    const overflowCfg = {
      ...cfg,
      explicitMemories: { ...cfg.explicitMemories, maxTotalChars: 100, maxEntryChars: 80 },
    };
    store.saveExplicit({ content: "SECOND_PINNED_ENTRY " + "x".repeat(60), category: "rule" });
    store.saveExplicit({ content: "THIRD_PINNED_ENTRY " + "y".repeat(60), category: "rule" });
    const overflowInj = injectTargets(overflowCfg);
    assert.ok(
      overflowInj.warnings?.some((w) => /explicitMemories\.maxTotalChars/.test(w)),
      `expected explicit overflow warning, got: ${JSON.stringify(overflowInj.warnings)}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi extension sends automatic: true, surfaces bounded MCP tool error text, and clears stale state on skipped/disabled turns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pi-turn-state-"));
  const callsFile = path.join(root, "calls.jsonl");
  const readCalls = () =>
    fs.existsSync(callsFile)
      ? fs
          .readFileSync(callsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];

  try {
    const mockWorker = path.join(root, "turn-state-worker.mjs");
    fs.writeFileSync(
      mockWorker,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        "  const args = msg.params?.arguments || {};",
        `  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");`,
        "  let result;",
        '  if (args.query === "RECALL_OK") {',
        "    result = {",
        "      structuredContent: {",
        '        rendered: "- Memory A\\n- Memory B",',
        '        memories: [{ id: "m1", content: "Memory A" }, { id: "m2", content: "Memory B" }],',
        '        mode: "llm",',
        "        fallback: false,",
        "        candidateCount: 5,",
        "      },",
        "    };",
        '  } else if (args.query === "DISABLED_TURN") {',
        "    result = {",
        "      structuredContent: {",
        '        rendered: "",',
        "        memories: [],",
        '        mode: "skipped",',
        '        skipReason: "disabled",',
        "        fallback: false,",
        "        candidateCount: 0,",
        "      },",
        "    };",
        '  } else if (args.query === "TOOL_ERR_TEXT") {',
        "    result = {",
        "      isError: true,",
        "      content: [",
        '        { type: "text", text: "Error: Invalid parameter \'mode\': must be one of auto, llm" },',
        "      ],",
        "    };",
        '  } else if (args.query === "TOOL_ERR_LONG") {',
        "    result = {",
        "      isError: true,",
        "      content: [",
        '        { type: "text", text: "Error: " + "X".repeat(500) },',
        '        { type: "text", text: "tail detail" },',
        "      ],",
        "    };",
        '  } else if (args.query === "TOOL_ERR_EMPTY") {',
        "    result = { isError: true, content: [] };",
        "  } else {",
        '    result = { structuredContent: { rendered: "", memories: [], mode: "llm", fallback: false, candidateCount: 0 } };',
        "  }",
        '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
        "});",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const extUrl = `${pathToFileURL(path.resolve("extensions/pi-agent-memory.ts")).href}?turnstate=${Date.now()}`;
    const { default: agentMemoryExtension } = await import(extUrl);

    let fakeNow = 2_000_000;
    const handlers = new Map();
    const commands = new Map();
    const statuses = [];
    const warnings = [];
    const ui = {
      setStatus(_key, text) {
        statuses.push(text);
      },
      notify(message, level) {
        if (level === "warning") warnings.push(message);
      },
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
      {
        mcpBin: mockWorker,
        timeoutMs: 2000,
        failureThreshold: 2,
        baseCooldownMs: 10_000,
        maxCooldownMs: 40_000,
        now: () => fakeNow,
      },
    );

    const before = handlers.get("before_agent_start");
    const cmd = commands.get("memory-recall");

    // 1. Successful recall sends automatic: true and populates status + last
    const s1 = {};
    await before({ messageType: "user", prompt: "RECALL_OK", systemPromptOptions: { sections: s1 } }, { cwd: root, ui });
    assert.equal(s1.recalled_memory, "- Memory A\n- Memory B");
    assert.equal(statuses.at(-1), "memory: ok (2)");
    assert.equal(readCalls()[0].automatic, true);
    assert.match(cmd.handler("last", { ui }), /Last recalled context \(2 memories\):/);

    // 2. Non-user hook event clears recalled_memory without overwriting user-turn recall summary or status
    const statusCountBeforeNonUser = statuses.length;
    const sNonUser = { recalled_memory: "stale" };
    await before(
      { messageType: "assistant", prompt: "assistant internal turn", systemPromptOptions: { sections: sNonUser } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sNonUser, false);
    assert.equal(statuses.length, statusCountBeforeNonUser);
    assert.match(cmd.handler("last", { ui }), /Last recalled context \(2 memories\):/);

    // 3. Low-information user turn clears previous count from status bar and updates /memory-recall last
    const sLowInfo = { recalled_memory: "stale" };
    await before({ messageType: "user", prompt: "   ", systemPromptOptions: { sections: sLowInfo } }, { cwd: root, ui });
    assert.equal("recalled_memory" in sLowInfo, false);
    assert.equal(statuses.at(-1), "memory: idle");
    assert.match(cmd.handler("last", { ui }), /No memories were injected on the last turn \(low_information\)\./);
    const lowInfoStatus = cmd.handler("status", { ui });
    assert.match(lowInfoStatus, /Last recall: skipped \(low_information\)/);
    assert.match(lowInfoStatus, /Skip reason: low_information/);

    // 4. Server-reported disabled turn sets disabled status and clears prior recall count
    await before({ messageType: "user", prompt: "RECALL_OK", systemPromptOptions: { sections: {} } }, { cwd: root, ui });
    assert.equal(statuses.at(-1), "memory: ok (2)");
    const sDisabled = { recalled_memory: "stale" };
    await before(
      { messageType: "user", prompt: "DISABLED_TURN", systemPromptOptions: { sections: sDisabled } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sDisabled, false);
    assert.equal(statuses.at(-1), "memory: disabled");
    const disabledStatus = cmd.handler("status", { ui });
    assert.match(disabledStatus, /Memory recall status: disabled/);
    assert.match(disabledStatus, /recommender\.enabled: false/);
    assert.match(disabledStatus, /Last recall: skipped \(disabled\)/);
    assert.match(cmd.handler("last", { ui }), /No memories were injected on the last turn \(disabled\)\./);

    // 5. Paused user turn clears prior recall count and /memory-recall last reports paused
    await before({ messageType: "user", prompt: "RECALL_OK", systemPromptOptions: { sections: {} } }, { cwd: root, ui });
    assert.equal(statuses.at(-1), "memory: ok (2)");
    cmd.handler("off", { ui });
    assert.equal(statuses.at(-1), "memory: paused");
    const sPaused = { recalled_memory: "stale" };
    await before({ messageType: "user", prompt: "RECALL_OK", systemPromptOptions: { sections: sPaused } }, { cwd: root, ui });
    assert.equal("recalled_memory" in sPaused, false);
    assert.equal(statuses.at(-1), "memory: paused");
    assert.match(cmd.handler("last", { ui }), /No memories were injected on the last turn \(paused\)\./);
    // Re-enabling does not restore stale (2) count
    cmd.handler("on", { ui });
    assert.equal(statuses.at(-1), "memory: idle");

    // 6. MCP isError text propagation (single message, bounded long message, cooldown skip, empty fallback)
    await before({ messageType: "user", prompt: "RECALL_OK", systemPromptOptions: { sections: {} } }, { cwd: root, ui });
    assert.equal(statuses.at(-1), "memory: ok (2)");

    const sErr1 = { recalled_memory: "stale" };
    await before(
      { messageType: "user", prompt: "TOOL_ERR_TEXT", systemPromptOptions: { sections: sErr1 } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sErr1, false);
    assert.equal(statuses.at(-1), "memory: idle");
    const err1Status = cmd.handler("status", { ui });
    assert.match(err1Status, /Last error: Error: Invalid parameter 'mode': must be one of auto, llm/);
    assert.match(cmd.handler("last", { ui }), /No memories were injected on the last turn \(error\)\./);

    const sErr2 = { recalled_memory: "stale" };
    await before(
      { messageType: "user", prompt: "TOOL_ERR_LONG", systemPromptOptions: { sections: sErr2 } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sErr2, false);
    assert.equal(statuses.at(-1), "memory: cooldown");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Error: X+…/);
    const err2Status = cmd.handler("status", { ui });
    const lastErrorLine = err2Status.split("\n").find((line) => line.startsWith("Last error: "));
    assert.ok(lastErrorLine);
    assert.ok(lastErrorLine.length <= "Last error: ".length + 300);
    assert.ok(lastErrorLine.endsWith("…"));

    // Cooldown skipped user turn reports cooldown skipReason
    fakeNow += 1_000;
    const sCooldown = { recalled_memory: "stale" };
    await before(
      { messageType: "user", prompt: "RECALL_OK", systemPromptOptions: { sections: sCooldown } },
      { cwd: root, ui },
    );
    assert.equal("recalled_memory" in sCooldown, false);
    assert.equal(statuses.at(-1), "memory: cooldown");
    assert.match(cmd.handler("last", { ui }), /No memories were injected on the last turn \(cooldown\)\./);

    // Empty isError content falls back to "Memory recall tool error"
    cmd.handler("reset", { ui });
    await before(
      { messageType: "user", prompt: "TOOL_ERR_EMPTY", systemPromptOptions: { sections: {} } },
      { cwd: root, ui },
    );
    assert.match(cmd.handler("status", { ui }), /Last error: Memory recall tool error/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveDefaultMcpCommand, resolveMarkerFilePath, and installTargetIntegrations centralize MCP command fallback and marker metadata", async () => {
  const root = makeTempDir("agent-memory-mcp-cmd-resolve-");
  const expectedFallback = path.resolve("bin/agent-memory-mcp.mjs");
  const prevPath = process.env.PATH;

  try {
    // 1. resolveMarkerFilePath maps every known target including Cursor rulesFile
    assert.equal(resolveMarkerFilePath("alma", { memoryFile: "/a/MEMORY.md" }), "/a/MEMORY.md");
    assert.equal(resolveMarkerFilePath("pi", { agentsFile: "/p/AGENTS.md" }), "/p/AGENTS.md");
    assert.equal(resolveMarkerFilePath("antigravity", { geminiFile: "/g/GEMINI.md" }), "/g/GEMINI.md");
    assert.equal(resolveMarkerFilePath("claude", { claudeFile: "/c/CLAUDE.md" }), "/c/CLAUDE.md");
    assert.equal(resolveMarkerFilePath("codex", { agentsFile: "/x/AGENTS.md" }), "/x/AGENTS.md");
    assert.equal(resolveMarkerFilePath("cursor", { rulesFile: "/u/agent-memory.mdc" }), "/u/agent-memory.mdc");
    assert.equal(resolveMarkerFilePath("cursor", {}), null);
    assert.equal(resolveMarkerFilePath("unknown", { rulesFile: "/u/agent-memory.mdc" }), null);
    assert.equal(resolveMarkerFilePath("alma", null), null);

    // 2. resolveDefaultMcpCommand checks executable on PATH and falls back to local bin/agent-memory-mcp.mjs
    const emptyBinDir = path.join(root, "empty-bin");
    const nonExecBinDir = path.join(root, "nonexec-bin");
    const execBinDir = path.join(root, "exec-bin");
    fs.mkdirSync(emptyBinDir, { recursive: true });
    fs.mkdirSync(nonExecBinDir, { recursive: true });
    fs.mkdirSync(execBinDir, { recursive: true });
    fs.writeFileSync(path.join(nonExecBinDir, "agent-memory-mcp"), "#!/bin/sh\n", { mode: 0o644 });
    fs.writeFileSync(path.join(execBinDir, "agent-memory-mcp"), "#!/bin/sh\n", { mode: 0o755 });

    assert.equal(resolveDefaultMcpCommand({ envPath: emptyBinDir }), expectedFallback);
    assert.equal(resolveDefaultMcpCommand({ envPath: nonExecBinDir }), expectedFallback);
    assert.equal(resolveDefaultMcpCommand({ envPath: `${emptyBinDir}${path.delimiter}${execBinDir}` }), "agent-memory-mcp");

    // 3. installTargetIntegrations defaults omitted/null mcpCommand via resolveDefaultMcpCommand()
    const cursorDir = path.join(root, ".cursor");
    const cursorMcp = path.join(cursorDir, "mcp.json");
    const cfg = loadConfig({
      configPath: path.join(root, "nonexistent.json"),
      dataDir: path.join(root, "state"),
      targets: {
        alma: { enable: false },
        pi: { enable: false },
        antigravity: { enable: false },
        claude: { enable: false },
        codex: { enable: false },
        cursor: {
          enable: true,
          dir: cursorDir,
          rulesFile: path.join(cursorDir, "rules", "agent-memory.mdc"),
          mcpConfigPath: cursorMcp,
        },
      },
    });

    // 3a. Standalone (not on PATH): omitted mcpCommand writes absolute bin/agent-memory-mcp.mjs
    process.env.PATH = emptyBinDir;
    await installTargetIntegrations(cfg);
    assert.equal(
      JSON.parse(fs.readFileSync(cursorMcp, "utf8")).mcpServers["agent-memory"].command,
      expectedFallback,
    );

    // 3b. Null mcpCommand also resolves via resolveDefaultMcpCommand()
    process.env.PATH = execBinDir;
    await installTargetIntegrations(cfg, { mcpCommand: null });
    assert.equal(
      JSON.parse(fs.readFileSync(cursorMcp, "utf8")).mcpServers["agent-memory"].command,
      "agent-memory-mcp",
    );

    // 3c. Explicit mcpCommand override is preserved regardless of PATH
    await installTargetIntegrations(cfg, { mcpCommand: "/custom/bin/agent-memory-mcp" });
    assert.equal(
      JSON.parse(fs.readFileSync(cursorMcp, "utf8")).mcpServers["agent-memory"].command,
      "/custom/bin/agent-memory-mcp",
    );
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectTargetErrors extracts structured errors, ignores skipped targets, and CLI inject/install-targets/uninstall-targets/archive exit 1 on target failures", () => {
  // 1. Unit tests for collectTargetErrors across all result tree shapes
  assert.deepEqual(collectTargetErrors(null), []);
  assert.deepEqual(collectTargetErrors(undefined), []);
  assert.deepEqual(collectTargetErrors({}), []);
  assert.deepEqual(
    collectTargetErrors({
      almaMcp: { path: "/tmp/alma/mcp.json", changed: true },
      almaSettings: { skipped: true, reason: "Alma offline (ECONNREFUSED)" },
      piExtension: { path: "/tmp/pi/ext.ts", changed: false, skipped: true, reason: "agent directory not found" },
    }),
    [],
  );

  assert.deepEqual(
    collectTargetErrors({
      skipped: false,
      warnings: ["non-fatal warning"],
      results: {
        alma: { path: "/tmp/alma/MEMORY.md", changed: false, error: "EACCES: permission denied" },
        pi: { path: "/tmp/pi/AGENTS.md", changed: true },
        cursor: { path: "/tmp/cursor/rules.mdc", changed: false, skipped: true, reason: "disabled" },
      },
    }),
    [{ target: "alma", path: "/tmp/alma/MEMORY.md", message: "EACCES: permission denied" }],
  );

  assert.deepEqual(
    collectTargetErrors({
      markers: {
        alma: { path: "/tmp/alma/MEMORY.md", changed: false, error: "Unmatched begin marker" },
      },
      almaMcp: { path: "/tmp/alma/mcp.json", changed: false, error: "Failed to parse MCP JSON" },
      almaSettings: { skipped: true, reason: "Alma offline (fetch failed)" },
      warnings: ["orphan warning"],
    }),
    [
      { target: "markers.alma", path: "/tmp/alma/MEMORY.md", message: "Unmatched begin marker" },
      { target: "almaMcp", path: "/tmp/alma/mcp.json", message: "Failed to parse MCP JSON" },
    ],
  );

  // 2. End-to-end CLI exit codes for inject, install-targets, uninstall-targets, and archive
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "target-err-config.json");
  const almaDir = cfg.targets.alma.dir;
  const almaMemoryPath = cfg.targets.alma.memoryFile;
  const almaMcpPath = path.join(almaDir, "mcp.json");
  const piAgentsPath = cfg.targets.pi.agentsFile;

  try {
    fs.mkdirSync(almaDir, { recursive: true });
    fs.mkdirSync(cfg.targets.pi.dir, { recursive: true });
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## Core\n- Test memory entry\n", "utf8");

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: true, dir: almaDir, memoryFile: almaMemoryPath, apiUrl: "http://127.0.0.1:1" },
          pi: { enable: true, dir: cfg.targets.pi.dir, agentsFile: piAgentsPath },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    // 2a. Clean install-targets with offline Alma settings (skipped, not an error) exits 0
    const cleanInstall = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "install-targets", "--mcp-cmd", "/bin/mock-mcp", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(cleanInstall.status, 0, cleanInstall.stderr);
    const cleanInstallJson = JSON.parse(cleanInstall.stdout);
    assert.equal(cleanInstallJson.almaSettings.skipped, true);
    assert.equal(cleanInstallJson.almaMcp.changed, true);

    // 2b. inject with unmatched begin marker in Alma MEMORY.md exits 1, logs stderr, still updates healthy Pi target
    fs.writeFileSync(almaMemoryPath, "<!-- agent-memory:begin -->\ncorrupted\n", "utf8");
    const badInject = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "inject", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(badInject.status, 1);
    assert.ok(badInject.stderr.includes(almaMemoryPath), `expected stderr to include ${almaMemoryPath}, got: ${badInject.stderr}`);
    const badInjectJson = JSON.parse(badInject.stdout);
    assert.ok(badInjectJson.results.alma.error);
    assert.equal(badInjectJson.results.pi.changed, true);

    // 2c. archive (sync-like handler) with failing target refresh exits 1 and logs stderr
    const badArchive = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "archive", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(badArchive.status, 1);
    assert.ok(badArchive.stderr.includes(almaMemoryPath), `expected stderr to include ${almaMemoryPath}, got: ${badArchive.stderr}`);
    const badArchiveJson = JSON.parse(badArchive.stdout);
    assert.ok(badArchiveJson.inject.results.alma.error);

    // 2d. uninstall-targets with malformed JSON MCP config exits 1 and logs stderr
    fs.writeFileSync(almaMemoryPath, "", "utf8");
    fs.writeFileSync(almaMcpPath, "{ malformed json", "utf8");
    const badUninstall = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "uninstall-targets", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(badUninstall.status, 1);
    assert.ok(badUninstall.stderr.includes(almaMcpPath), `expected stderr to include ${almaMcpPath}, got: ${badUninstall.stderr}`);
    const badUninstallJson = JSON.parse(badUninstall.stdout);
    assert.ok(badUninstallJson.almaMcp.error);

    // 2e. Repairing Alma MCP JSON makes uninstall-targets and inject exit 0
    fs.writeFileSync(almaMcpPath, JSON.stringify({ mcpServers: {} }), "utf8");
    const cleanUninstall = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "uninstall-targets", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(cleanUninstall.status, 0, cleanUninstall.stderr);

    const cleanInject = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "inject", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(cleanInject.status, 0, cleanInject.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
