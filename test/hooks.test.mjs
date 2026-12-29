import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatOutput } from "../bin/agent-memory.mjs";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.mjs";
import {
  HOOK_EVENTS,
  HOOK_TARGETS,
  formatHookResponse,
  normalizeHookEvent,
  normalizeHookTarget,
  parseHookPayload,
  runHookEvent,
} from "../src/hooks.mjs";
import { createStoreApi } from "../src/store.mjs";
import {
  MANAGED_HOOK_EVENTS,
  hasManagedTargetHooks,
  installTargetIntegrations,
  isManagedHookCommand,
  removeTargetHooks,
  uninstallTargetIntegrations,
  upsertTargetHooks,
} from "../src/targets.mjs";
import { makeTempDir, withLock } from "../src/utils.mjs";

const CLI_PATH = path.resolve("bin/agent-memory.mjs");

function makeHookTestEnv(prefix = "agent-memory-hooks-") {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, "state");
  const claudeDir = path.join(root, ".claude");
  const claudeMcpPath = path.join(root, ".claude.json");
  const claudeHooksPath = path.join(claudeDir, "settings.json");
  const codexDir = path.join(root, ".codex");
  const codexConfigPath = path.join(codexDir, "config.toml");
  const codexHooksPath = path.join(codexDir, "hooks.json");
  const cursorDir = path.join(root, ".cursor");
  const cursorMcpPath = path.join(cursorDir, "mcp.json");
  const cursorHooksPath = path.join(cursorDir, "hooks.json");
  const claudeProjectsDir = path.join(claudeDir, "projects");
  const codexSessionsDir = path.join(codexDir, "sessions");
  const cursorStorageDir = path.join(root, "cursor-storage");
  const cfgPath = path.join(root, "config.json");

  const configObj = {
    dataDir,
    language: "en",
    recommender: {
      enabled: true,
      mode: "heuristic",
      timeoutMs: 1000,
      maxSelected: 3,
    },
    sources: {
      alma: { enable: false, dbPath: path.join(root, "alma.db") },
      obelisk: { enable: false, dbPath: path.join(root, "obelisk.sqlite") },
      antigravity: { enable: false, brainDir: path.join(root, "agy-brain") },
      claude: { enable: true, projectsDir: claudeProjectsDir },
      codex: { enable: true, sessionsDir: codexSessionsDir },
      cursor: { enable: true, storageDir: cursorStorageDir },
    },
    targets: {
      alma: { enable: false, dir: path.join(root, "alma"), memoryFile: path.join(root, "alma", "MEMORY.md") },
      pi: { enable: false, dir: path.join(root, "pi"), agentsFile: path.join(root, "pi", "AGENTS.md") },
      antigravity: {
        enable: false,
        geminiFile: path.join(root, "gemini", "GEMINI.md"),
        mcpConfigPath: path.join(root, "gemini", "config", "mcp_config.json"),
      },
      claude: {
        enable: false,
        dir: claudeDir,
        claudeFile: path.join(claudeDir, "CLAUDE.md"),
        mcpConfigPath: claudeMcpPath,
        hooksConfigPath: claudeHooksPath,
      },
      codex: {
        enable: false,
        dir: codexDir,
        agentsFile: path.join(codexDir, "AGENTS.md"),
        configPath: codexConfigPath,
        hooksConfigPath: codexHooksPath,
      },
      cursor: {
        enable: false,
        dir: cursorDir,
        rulesFile: path.join(cursorDir, "rules", "agent-memory.mdc"),
        mcpConfigPath: cursorMcpPath,
        hooksConfigPath: cursorHooksPath,
      },
    },
  };

  fs.writeFileSync(cfgPath, `${JSON.stringify(configObj, null, 2)}\n`);
  const cfg = loadConfig({ configPath: cfgPath, strictConfig: true });

  return {
    root,
    cfgPath,
    cfg,
    dataDir,
    claudeDir,
    claudeMcpPath,
    claudeHooksPath,
    codexDir,
    codexConfigPath,
    codexHooksPath,
    cursorDir,
    cursorMcpPath,
    cursorHooksPath,
    claudeProjectsDir,
    codexSessionsDir,
    cursorStorageDir,
  };
}

test("DEFAULT_CONFIG and loadConfig define and expand hooksConfigPath for claude, codex, and cursor", () => {
  assert.equal(DEFAULT_CONFIG.targets.claude.hooksConfigPath, "~/.claude/settings.json");
  assert.equal(DEFAULT_CONFIG.targets.codex.hooksConfigPath, "~/.codex/hooks.json");
  assert.equal(DEFAULT_CONFIG.targets.cursor.hooksConfigPath, "~/.cursor/hooks.json");

  const root = makeTempDir("agent-memory-hooks-cfg-");
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        targets: {
          claude: { dir: path.join(root, "custom-claude") },
          codex: { dir: path.join(root, "custom-codex") },
          cursor: { dir: path.join(root, "custom-cursor") },
        },
      }),
    );
    const loaded = loadConfig({ configPath: cfgPath, strictConfig: true });
    assert.deepEqual(loaded.configWarnings, []);
    assert.equal(loaded.targets.claude.hooksConfigPath, path.join(root, "custom-claude", "settings.json"));
    assert.equal(loaded.targets.codex.hooksConfigPath, path.join(root, "custom-codex", "hooks.json"));
    assert.equal(loaded.targets.cursor.hooksConfigPath, path.join(root, "custom-cursor", "hooks.json"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Hook helpers normalize targets/events and identify managed hook commands accurately", () => {
  assert.deepEqual([...HOOK_TARGETS], ["claude", "cursor", "codex"]);
  assert.deepEqual([...HOOK_EVENTS], ["SessionStart", "UserPromptSubmit", "PreCompact", "Stop"]);
  assert.equal(normalizeHookTarget("Claude"), "claude");
  assert.equal(normalizeHookTarget("claude-code"), "claude");
  assert.equal(normalizeHookTarget("codex-cli"), "codex");
  assert.equal(normalizeHookTarget("cursor"), "cursor");
  assert.equal(normalizeHookTarget("unknown"), null);

  assert.equal(normalizeHookEvent("sessionStart"), "SessionStart");
  assert.equal(normalizeHookEvent("beforeSubmitPrompt"), "UserPromptSubmit");
  assert.equal(normalizeHookEvent("pre_compact"), "PreCompact");
  assert.equal(normalizeHookEvent("sessionEnd"), "Stop");
  assert.equal(normalizeHookEvent("PreToolUse"), null);

  assert.equal(isManagedHookCommand("agent-memory hook claude SessionStart", "claude"), true);
  assert.equal(isManagedHookCommand("/opt/bin/agent-memory.mjs hook cursor Stop", "cursor"), true);
  assert.equal(isManagedHookCommand('"/path with spaces/agent-memory.mjs" hook codex PreCompact', "codex"), true);
  assert.equal(isManagedHookCommand("agent-memory hook claude SessionStart", "cursor"), false);
  assert.equal(isManagedHookCommand("custom-tool hook claude SessionStart", "claude"), false);

  assert.deepEqual(parseHookPayload("{broken"), { payload: {}, valid: false });
  assert.deepEqual(parseHookPayload(""), { payload: {}, valid: true });
  assert.deepEqual(formatHookResponse("claude", "SessionStart", "hello"), {
    continue: true,
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "hello" },
  });
  assert.deepEqual(formatHookResponse("cursor", "UserPromptSubmit", "hello"), {
    continue: true,
    additional_context: "hello",
  });
  assert.deepEqual(formatHookResponse("codex", "Stop", ""), { continue: true });
});

test("install-targets --target claude,cursor,codex --dry-run previews MCP and hook changes without mutating disk, then installs idempotently and uninstalls cleanly while preserving user hooks", async () => {
  const env = makeHookTestEnv("agent-memory-hooks-install-");
  try {
    // Seed pre-existing user hooks and unrelated settings across all 3 editors
    fs.mkdirSync(env.claudeDir, { recursive: true });
    const initialClaudeSettings = {
      permissions: { allow: ["Read"] },
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [{ type: "command", command: "echo user-claude-start" }],
          },
        ],
        PostToolUse: [
          {
            matcher: "Write",
            hooks: [{ type: "command", command: "echo user-post-tool" }],
          },
        ],
      },
    };
    fs.writeFileSync(env.claudeHooksPath, `${JSON.stringify(initialClaudeSettings, null, 2)}\n`, { mode: 0o644 });
    if (process.platform !== "win32") fs.chmodSync(env.claudeHooksPath, 0o644);

    fs.mkdirSync(env.cursorDir, { recursive: true });
    const initialCursorHooks = {
      version: 1,
      hooks: {
        beforeSubmitPrompt: [{ command: "echo user-cursor-prompt" }],
        afterFileEdit: [{ command: "echo user-cursor-edit" }],
      },
    };
    fs.writeFileSync(env.cursorHooksPath, `${JSON.stringify(initialCursorHooks, null, 2)}\n`, { mode: 0o644 });
    if (process.platform !== "win32") fs.chmodSync(env.cursorHooksPath, 0o644);

    fs.mkdirSync(env.codexDir, { recursive: true });
    const initialCodexHooks = {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "echo user-codex-stop" }] }],
      },
    };
    fs.writeFileSync(env.codexHooksPath, `${JSON.stringify(initialCodexHooks, null, 2)}\n`, { mode: 0o644 });
    if (process.platform !== "win32") fs.chmodSync(env.codexHooksPath, 0o644);

    // 1. Dry-run previews MCP + hooks without modifying any file
    const dryRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "install-targets",
        "--target",
        "claude,cursor,codex",
        "--dry-run",
        "--mcp-cmd",
        "/bin/agent-memory-mcp",
        "--config",
        env.cfgPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.claudeMcp.changed, true);
    assert.equal(dryJson.claudeHooks.changed, true);
    assert.equal(dryJson.claudeHooks.action, "update");
    assert.equal(dryJson.cursorMcp.changed, true);
    assert.equal(dryJson.cursorHooks.changed, true);
    assert.equal(dryJson.cursorHooks.action, "update");
    assert.equal(dryJson.codexMcp.changed, true);
    assert.equal(dryJson.codexHooks.changed, true);
    assert.equal(dryJson.codexHooks.action, "update");

    // Verify dry-run TTY output includes hook installation status per target
    const dryTty = formatOutput("install-targets", dryJson, { isTTY: true, json: false });
    assert.match(dryTty, /claudeHooks: update/);
    assert.match(dryTty, /cursorHooks: update/);
    assert.match(dryTty, /codexHooks: update/);

    // Verify disk was untouched by dry-run
    assert.deepEqual(JSON.parse(fs.readFileSync(env.claudeHooksPath, "utf8")), initialClaudeSettings);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.cursorHooksPath, "utf8")), initialCursorHooks);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.codexHooksPath, "utf8")), initialCodexHooks);
    assert.equal(fs.existsSync(env.claudeMcpPath), false);
    assert.equal(fs.existsSync(env.codexConfigPath), false);
    assert.equal(fs.existsSync(env.cursorMcpPath), false);

    // 2. Real install writes valid, merged hooks and preserves user hooks & file permissions
    const installRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "install-targets",
        "--target",
        "claude,cursor,codex",
        "--mcp-cmd",
        "/bin/agent-memory-mcp",
        "--config",
        env.cfgPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(installRes.status, 0, installRes.stderr);
    const installJson = JSON.parse(installRes.stdout);
    assert.equal(installJson.claudeHooks.changed, true);
    assert.equal(installJson.cursorHooks.changed, true);
    assert.equal(installJson.codexHooks.changed, true);

    const claudeSettings = JSON.parse(fs.readFileSync(env.claudeHooksPath, "utf8"));
    assert.deepEqual(claudeSettings.permissions, { allow: ["Read"] });
    assert.equal(claudeSettings.hooks.SessionStart.length, 2);
    assert.equal(claudeSettings.hooks.SessionStart[0].hooks[0].command, "echo user-claude-start");
    assert.match(claudeSettings.hooks.SessionStart[1].hooks[0].command, /hook claude SessionStart$/);
    assert.match(claudeSettings.hooks.UserPromptSubmit[0].hooks[0].command, /hook claude UserPromptSubmit$/);
    assert.match(claudeSettings.hooks.PreCompact[0].hooks[0].command, /hook claude PreCompact$/);
    assert.match(claudeSettings.hooks.Stop[0].hooks[0].command, /hook claude Stop$/);
    assert.equal(claudeSettings.hooks.PostToolUse[0].hooks[0].command, "echo user-post-tool");

    const cursorHooks = JSON.parse(fs.readFileSync(env.cursorHooksPath, "utf8"));
    assert.equal(cursorHooks.version, 1);
    assert.equal(cursorHooks.hooks.beforeSubmitPrompt.length, 2);
    assert.equal(cursorHooks.hooks.beforeSubmitPrompt[0].command, "echo user-cursor-prompt");
    assert.match(cursorHooks.hooks.beforeSubmitPrompt[1].command, /hook cursor UserPromptSubmit$/);
    assert.match(cursorHooks.hooks.sessionStart[0].command, /hook cursor SessionStart$/);
    assert.match(cursorHooks.hooks.preCompact[0].command, /hook cursor PreCompact$/);
    assert.match(cursorHooks.hooks.stop[0].command, /hook cursor Stop$/);
    assert.equal(cursorHooks.hooks.afterFileEdit[0].command, "echo user-cursor-edit");

    const codexHooks = JSON.parse(fs.readFileSync(env.codexHooksPath, "utf8"));
    assert.equal(codexHooks.hooks.Stop.length, 2);
    assert.equal(codexHooks.hooks.Stop[0].hooks[0].command, "echo user-codex-stop");
    assert.match(codexHooks.hooks.Stop[1].hooks[0].command, /hook codex Stop$/);
    assert.match(codexHooks.hooks.SessionStart[0].hooks[0].command, /hook codex SessionStart$/);

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(env.claudeHooksPath).mode & 0o777, 0o644);
      assert.equal(fs.statSync(env.cursorHooksPath).mode & 0o777, 0o644);
      assert.equal(fs.statSync(env.codexHooksPath).mode & 0o777, 0o644);
    }

    // 3. Second install is strictly idempotent (no duplicates, changed: false)
    const secondRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "install-targets",
        "--target",
        "claude,cursor,codex",
        "--mcp-cmd",
        "/bin/agent-memory-mcp",
        "--config",
        env.cfgPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(secondRes.status, 0, secondRes.stderr);
    const secondJson = JSON.parse(secondRes.stdout);
    assert.equal(secondJson.claudeHooks.changed, false);
    assert.equal(secondJson.cursorHooks.changed, false);
    assert.equal(secondJson.codexHooks.changed, false);
    assert.equal(JSON.parse(fs.readFileSync(env.claudeHooksPath, "utf8")).hooks.SessionStart.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(env.cursorHooksPath, "utf8")).hooks.beforeSubmitPrompt.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(env.codexHooksPath, "utf8")).hooks.Stop.length, 2);

    // 4. Uninstall removes ONLY agent-memory hook entries and preserves all user hooks
    const uninstallRes = spawnSync(
      process.execPath,
      [CLI_PATH, "uninstall-targets", "--target", "claude,cursor,codex", "--config", env.cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
    const uninstallJson = JSON.parse(uninstallRes.stdout);
    assert.equal(uninstallJson.claudeHooks.changed, true);
    assert.equal(uninstallJson.claudeHooks.removed, true);
    assert.equal(uninstallJson.cursorHooks.changed, true);
    assert.equal(uninstallJson.cursorHooks.removed, true);
    assert.equal(uninstallJson.codexHooks.changed, true);
    assert.equal(uninstallJson.codexHooks.removed, true);

    assert.deepEqual(JSON.parse(fs.readFileSync(env.claudeHooksPath, "utf8")), initialClaudeSettings);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.cursorHooksPath, "utf8")), initialCursorHooks);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.codexHooksPath, "utf8")), initialCodexHooks);
    assert.equal(hasManagedTargetHooks("claude", env.claudeHooksPath), false);
    assert.equal(hasManagedTargetHooks("cursor", env.cursorHooksPath), false);
    assert.equal(hasManagedTargetHooks("codex", env.codexHooksPath), false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("CLI hook SessionStart and UserPromptSubmit emit editor-compatible context, skip low-information prompts, respect privacy rules, and fail open on malformed stdin", () => {
  const env = makeHookTestEnv("agent-memory-hooks-recall-");
  try {
    // Seed MEMORY.md and an archived conversation + explicit memory
    fs.mkdirSync(env.cfg.repoDir, { recursive: true });
    fs.writeFileSync(
      env.cfg.memoryMdPath,
      "## Workspace Conventions\n- Always deploy NixOS hosts with flake lock pins.\n",
    );
    const store = createStoreApi(env.cfg);
    store.saveExplicit({
      content: "Use Redis Sentinel quorum 2 for production cache failover",
      category: "architecture",
    });

    // 1. Claude SessionStart returns startup briefing in hookSpecificOutput.additionalContext
    const startRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "claude", "SessionStart", "--config", env.cfgPath],
      { input: JSON.stringify({ cwd: "/workspace/app", session_id: "s1" }), encoding: "utf8" },
    );
    assert.equal(startRes.status, 0, startRes.stderr);
    const startJson = JSON.parse(startRes.stdout);
    assert.equal(startJson.continue, true);
    assert.equal(startJson.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(startJson.hookSpecificOutput.additionalContext, /Redis Sentinel quorum 2/);
    assert.match(startJson.hookSpecificOutput.additionalContext, /NixOS hosts/);

    // 2. Cursor SessionStart returns additional_context
    const cursorStartRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "cursor", "SessionStart", "--config", env.cfgPath],
      { input: JSON.stringify({ workspace_roots: ["/workspace/app"] }), encoding: "utf8" },
    );
    assert.equal(cursorStartRes.status, 0, cursorStartRes.stderr);
    const cursorStartJson = JSON.parse(cursorStartRes.stdout);
    assert.equal(cursorStartJson.continue, true);
    assert.match(cursorStartJson.additional_context, /Redis Sentinel quorum 2/);

    // 3. Claude UserPromptSubmit recalls relevant memory for substantive prompt
    const promptRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "claude", "UserPromptSubmit", "--config", env.cfgPath],
      {
        input: JSON.stringify({
          prompt: "How should we configure Redis Sentinel failover quorum?",
          cwd: "/workspace/app",
        }),
        encoding: "utf8",
      },
    );
    assert.equal(promptRes.status, 0, promptRes.stderr);
    const promptJson = JSON.parse(promptRes.stdout);
    assert.equal(promptJson.continue, true);
    assert.equal(promptJson.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(promptJson.hookSpecificOutput.additionalContext, /Redis Sentinel quorum 2/);

    // 4. Low-information chit-chat prompt is skipped (empty context, continue: true)
    const chitchatRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "claude", "UserPromptSubmit", "--config", env.cfgPath],
      { input: JSON.stringify({ prompt: "ok thanks" }), encoding: "utf8" },
    );
    assert.equal(chitchatRes.status, 0, chitchatRes.stderr);
    assert.deepEqual(JSON.parse(chitchatRes.stdout), { continue: true });

    // 5. Private tags are stripped so secret-only prompt produces empty context
    const privateRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "claude", "UserPromptSubmit", "--config", env.cfgPath],
      {
        input: JSON.stringify({
          prompt: "<private>Redis Sentinel failover quorum secret</private>",
        }),
        encoding: "utf8",
      },
    );
    assert.equal(privateRes.status, 0, privateRes.stderr);
    assert.deepEqual(JSON.parse(privateRes.stdout), { continue: true });

    // 6. Malformed stdin JSON fails open with exit code 0 and { continue: true }
    const malformedRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "claude", "UserPromptSubmit", "--config", env.cfgPath],
      { input: "{not valid json!!!", encoding: "utf8" },
    );
    assert.equal(malformedRes.status, 0, malformedRes.stderr);
    assert.deepEqual(JSON.parse(malformedRes.stdout), { continue: true });
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("UserPromptSubmit enforces timeout budget with heuristic fallback and respects excludedProjects", async () => {
  const env = makeHookTestEnv("agent-memory-hooks-timeout-");
  try {
    const store = createStoreApi(env.cfg);
    store.saveExplicit({
      content: "Postgres connection pool uses PgBouncer transaction pooling",
      category: "database",
    });

    // 1. Slow/hanging LLM recommender times out and falls back to heuristic ranking
    const llmCfg = {
      ...env.cfg,
      recommender: {
        ...env.cfg.recommender,
        mode: "llm",
        timeoutMs: 120,
      },
    };
    const fallbackOut = await runHookEvent(llmCfg, {
      target: "codex",
      event: "UserPromptSubmit",
      payload: { prompt: "How is PgBouncer transaction pooling configured?" },
      recommendFn: async (cfg, opts) => {
        if (opts.mode === "llm") {
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
        return {
          rendered: "Recalled: Postgres connection pool uses PgBouncer transaction pooling",
        };
      },
      timeoutMs: 80,
    });
    assert.equal(fallbackOut.continue, true);
    assert.equal(fallbackOut.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(fallbackOut.hookSpecificOutput.additionalContext, /PgBouncer/);

    // 2. Excluded project skips both SessionStart and UserPromptSubmit
    const excludedCfg = {
      ...env.cfg,
      privacy: {
        ...env.cfg.privacy,
        excludedProjects: ["/secret/repo"],
      },
    };
    fs.mkdirSync(excludedCfg.repoDir, { recursive: true });
    fs.writeFileSync(excludedCfg.memoryMdPath, "## Notes\n- Shared memory\n");

    const excludedStart = await runHookEvent(excludedCfg, {
      target: "claude",
      event: "SessionStart",
      payload: { cwd: "/secret/repo/sub" },
    });
    assert.deepEqual(excludedStart, { continue: true });

    const excludedPrompt = await runHookEvent(excludedCfg, {
      target: "claude",
      event: "UserPromptSubmit",
      payload: { cwd: "/secret/repo/sub", prompt: "How is PgBouncer configured?" },
    });
    assert.deepEqual(excludedPrompt, { continue: true });
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("CLI hook Stop and PreCompact trigger single-source incremental capture and fail open when lock file is busy", async () => {
  const env = makeHookTestEnv("agent-memory-hooks-capture-");
  try {
    // Seed a Claude Code JSONL transcript under sources.claude.projectsDir
    const projDir = path.join(env.claudeProjectsDir, "-workspace-demo");
    fs.mkdirSync(projDir, { recursive: true });
    const sessionFile = path.join(projDir, "sess-hook-001.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        sessionId: "sess-hook-001",
        cwd: "/workspace/demo",
        timestamp: "2026-12-28T10:00:00.000Z",
        uuid: "u1",
        message: { role: "user", content: "Investigate Kafka consumer lag on order-events" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-hook-001",
        cwd: "/workspace/demo",
        timestamp: "2026-12-28T10:00:05.000Z",
        uuid: "a1",
        message: { role: "assistant", content: "Checked partition offsets and increased max.poll.records." },
      }),
    ];
    fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`);

    // 1. Run `hook claude Stop` via CLI -> ingests Claude session incrementally
    const stopRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hook", "claude", "Stop", "--config", env.cfgPath],
      { input: JSON.stringify({ cwd: "/workspace/demo", session_id: "sess-hook-001" }), encoding: "utf8" },
    );
    assert.equal(stopRes.status, 0, stopRes.stderr);
    assert.deepEqual(JSON.parse(stopRes.stdout), { continue: true });

    const store = createStoreApi(env.cfg);
    const hits = store.search({ query: "Kafka consumer lag", source: "claude", limit: 5 });
    assert.ok(hits.length >= 1, "expected Claude Stop hook to ingest transcript into local archive");

    // 2. Verify PreCompact calls ONLY the active target collector (no cross-source scan)
    const called = [];
    const preCompactOut = await runHookEvent(env.cfg, {
      target: "codex",
      event: "PreCompact",
      payload: { cwd: "/workspace/demo" },
      collectors: {
        claude: () => called.push("claude"),
        codex: () => called.push("codex"),
        cursor: () => called.push("cursor"),
      },
    });
    assert.deepEqual(preCompactOut, { continue: true });
    assert.deepEqual(called, ["codex"]);

    // 3. When lock file is actively held by current live PID, Stop/PreCompact still exit 0 and emit { continue: true }
    await withLock(env.cfg.lockPath, async () => {
      const busyStop = spawnSync(
        process.execPath,
        [CLI_PATH, "hook", "claude", "Stop", "--config", env.cfgPath],
        { input: JSON.stringify({ cwd: "/workspace/demo" }), encoding: "utf8" },
      );
      assert.equal(busyStop.status, 0, `expected exit 0 when lock is busy, stderr: ${busyStop.stderr}`);
      assert.deepEqual(JSON.parse(busyStop.stdout), { continue: true });

      const busyCompact = spawnSync(
        process.execPath,
        [CLI_PATH, "hook", "claude", "PreCompact", "--config", env.cfgPath],
        { input: JSON.stringify({ cwd: "/workspace/demo" }), encoding: "utf8" },
      );
      assert.equal(busyCompact.status, 0, `expected exit 0 when lock is busy, stderr: ${busyCompact.stderr}`);
      assert.deepEqual(JSON.parse(busyCompact.stdout), { continue: true });
    });
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("upsertTargetHooks and removeTargetHooks handle mixed user+managed hook groups and --detect flag cleanly", async () => {
  const env = makeHookTestEnv("agent-memory-hooks-mixed-");
  try {
    // Seed a mixed group containing both a user hook and a stale agent-memory hook
    fs.mkdirSync(env.claudeDir, { recursive: true });
    fs.writeFileSync(
      env.claudeHooksPath,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  { type: "command", command: "echo keep-user-hook" },
                  { type: "command", command: "/old/path/agent-memory.mjs hook claude UserPromptSubmit" },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const up = upsertTargetHooks("claude", env.claudeHooksPath, "agent-memory");
    assert.equal(up.changed, true);
    assert.deepEqual(up.events, [...MANAGED_HOOK_EVENTS]);

    const afterUp = JSON.parse(fs.readFileSync(env.claudeHooksPath, "utf8"));
    assert.equal(afterUp.hooks.UserPromptSubmit.length, 2);
    assert.deepEqual(afterUp.hooks.UserPromptSubmit[0].hooks, [{ type: "command", command: "echo keep-user-hook" }]);
    assert.equal(afterUp.hooks.UserPromptSubmit[1].hooks[0].command, "agent-memory hook claude UserPromptSubmit");

    const rm = removeTargetHooks("claude", env.claudeHooksPath);
    assert.equal(rm.changed, true);
    assert.equal(rm.removed, true);
    const afterRm = JSON.parse(fs.readFileSync(env.claudeHooksPath, "utf8"));
    assert.deepEqual(afterRm, {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: "command", command: "echo keep-user-hook" }],
          },
        ],
      },
    });

    // Verify --detect installs hooks only for detected targets (claudeDir exists, cursorDir/codexDir do not)
    const detectedInstall = await installTargetIntegrations(env.cfg, {
      mcpCommand: "/bin/agent-memory-mcp",
      cliCommand: "agent-memory",
      detect: true,
    });
    assert.equal(detectedInstall.claudeHooks.changed, true);
    assert.equal(detectedInstall.cursorHooks, undefined);
    assert.equal(detectedInstall.codexHooks, undefined);

    const detectedUninstall = await uninstallTargetIntegrations(env.cfg, { detect: true });
    assert.equal(detectedUninstall.claudeHooks.removed, true);
    assert.equal(detectedUninstall.cursorHooks, undefined);
    assert.equal(detectedUninstall.codexHooks, undefined);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
