import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runRollbackCommand } from "../bin/agent-memory.mjs";
import { collectAll } from "../src/collectors.mjs";
import {
  DEFAULT_CONFIG,
  isEnabled,
  isProjectExcluded,
  loadConfig,
  normalizeExcludedProjects,
} from "../src/config.mjs";
import { formatConfigView } from "../src/doctor-format.mjs";
import { runDreaming, synthesizeDreaming } from "../src/dreaming.mjs";
import { handleMcpMessage } from "../src/mcp.mjs";
import { refreshRecentConversations } from "../src/recent.mjs";
import { recommendContext } from "../src/recommender.mjs";
import * as storeMod from "../src/store.mjs";
import {
  SQL_LIMITS,
  createStoreApi,
  withArchiveDb,
  withReadonlyDb,
} from "../src/store.mjs";
import { getSqlWorkerPid, setSqlWorkerIdleTimeoutMs, shutdownSqlWorker } from "../src/store/sql.mjs";
import * as obeliskStoreMod from "../src/store/obelisk.mjs";
import * as sqliteStoreMod from "../src/store/sqlite.mjs";
import { queryObeliskUserMessagesForSessions, queryObeliskUserSessionMetadata } from "../src/store/obelisk.mjs";
import { queryLocalUserMessagesForSessions, saveExplicitMemory } from "../src/store/sqlite.mjs";
import { buildSharedMemoryBlock, injectTargets } from "../src/targets.mjs";
import * as textSearch from "../src/text-search.mjs";
import {
  MARKER_BEGIN,
  MARKER_END,
  stripPrivateTags,
  upsertMarkerBlock,
  withLock,
} from "../src/utils.mjs";
import {
  makeFixture,
  withEnv,
  isProcessAlive,
  waitForCondition,
} from "./helpers.mjs";

test("upsertMarkerBlock is idempotent", () => {
  const base = "<!-- magpie:begin -->\nhello\n<!-- magpie:end -->\n";
  const once = upsertMarkerBlock(base, "v1");
  const twice = upsertMarkerBlock(once, "v2");
  assert.match(twice, /magpie:begin/);
  assert.match(twice, /v2/);
  assert.doesNotMatch(twice, /v1/);
});

test("store modules do not export removed conversation helpers or unused validateReadonlySql facade re-export", () => {
  assert.equal("queryLocalUserConversations" in sqliteStoreMod, false);
  assert.equal("queryObeliskUserConversations" in obeliskStoreMod, false);
  assert.equal("validateReadonlySql" in storeMod, false);

  assert.equal("SQL_LIMITS" in storeMod, true);
  assert.equal("executeReadonlySql" in storeMod, true);
  assert.equal("queryLocalUserSessionMetadata" in sqliteStoreMod, true);
  assert.equal("queryLocalUserMessagesForSessions" in sqliteStoreMod, true);
  assert.equal("queryObeliskUserSessionMetadata" in obeliskStoreMod, true);
  assert.equal("queryObeliskUserMessagesForSessions" in obeliskStoreMod, true);
});

test("upsertMarkerBlock neutralizes embedded markers in innerBody and repairs corrupted spans without disturbing surrounding content", () => {
  const header = "<!-- magpie:begin -->\n- User rule above\n<!-- magpie:end -->";
  const footer = "## User Footer\n- Keep this rule below.";
  const initial = `${header}\n\n${footer}\n`;

  const injected = upsertMarkerBlock(
    initial,
    "Line 1 <!-- agent-memory:end --> CANARY_OUTSIDE\nLine 2 <!--  AGENT-MEMORY:BEGIN  --> tail",
  );
  assert.equal(injected.match(/agent-memory:begin/gi)?.length, 1);
  assert.equal(injected.match(/agent-memory:end/gi)?.length, 1);
  assert.match(injected, /User rule above/);
  assert.match(injected, /Keep this rule below\./);

  // Idempotent on repeated call with same body
  const injectedAgain = upsertMarkerBlock(
    injected,
    "Line 1 <!-- agent-memory:end --> CANARY_OUTSIDE\nLine 2 <!--  AGENT-MEMORY:BEGIN  --> tail",
  );
  assert.equal(injectedAgain, injected);

  // Subsequent update removes previous canary completely
  const updated = upsertMarkerBlock(injected, "Clean updated body");
  assert.doesNotMatch(updated, /CANARY_OUTSIDE/);
  assert.match(updated, /User rule above/);
  assert.match(updated, /Keep this rule below\./);

  // Previously corrupted file with an injected inner end marker and orphaned begin marker
  const corrupted = [
    header,
    "",
    MARKER_BEGIN,
    "bad <!-- agent-memory:end --> ESCAPED_CANARY <!-- agent-memory:begin -->",
    MARKER_END,
    "",
    footer,
    "",
  ].join("\n");
  const repaired = upsertMarkerBlock(corrupted, "Benign replacement");
  assert.equal(repaired.match(/agent-memory:begin/gi)?.length, 1);
  assert.equal(repaired.match(/agent-memory:end/gi)?.length, 1);
  assert.doesNotMatch(repaired, /ESCAPED_CANARY/);
  assert.match(repaired, /User rule above/);
  assert.match(repaired, /Benign replacement/);
  assert.match(repaired, /Keep this rule below\./);
});

test("loadConfig loads apiKey from apiKeyFile with trimming, ~ expansion, precedence, and missing/empty handling", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-apikey-"));
  const savedEnv = {
    HOME: process.env.HOME,
    AGENT_MEMORY_API_KEY: process.env.AGENT_MEMORY_API_KEY,
    AGENT_MEMORY_API_KEY_FILE: process.env.AGENT_MEMORY_API_KEY_FILE,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    AGENT_MEMORY_CONFIG: process.env.AGENT_MEMORY_CONFIG,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    process.env.HOME = root;
    delete process.env.AGENT_MEMORY_API_KEY;
    delete process.env.AGENT_MEMORY_API_KEY_FILE;
    delete process.env.OPENAI_API_KEY;
    delete process.env.AGENT_MEMORY_CONFIG;

    const secretDir = path.join(root, "secrets");
    fs.mkdirSync(secretDir, { recursive: true });

    const keyFile = path.join(secretDir, "api-key");
    fs.writeFileSync(keyFile, "sk-from-file-123\r\n");

    const envKeyFile = path.join(secretDir, "env-api-key");
    fs.writeFileSync(envKeyFile, "sk-from-env-file-456\n  ");

    const emptyKeyFile = path.join(secretDir, "empty-key");
    fs.writeFileSync(emptyKeyFile, "   \n\t\r\n");

    const configPath = path.join(root, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({ apiKeyFile: "~/secrets/api-key" }));

    // 1. Loads apiKey from config.json apiKeyFile with ~ expansion and newline trimming
    const cfgFromFile = loadConfig({ configPath });
    assert.equal(cfgFromFile.apiKeyFile, keyFile);
    assert.equal(cfgFromFile.apiKey, "sk-from-file-123");

    // 2. apiKeyFile takes precedence over OPENAI_API_KEY
    process.env.OPENAI_API_KEY = "sk-openai-fallback";
    const cfgFileOverOpenAi = loadConfig({ configPath });
    assert.equal(cfgFileOverOpenAi.apiKey, "sk-from-file-123");

    // 3. AGENT_MEMORY_API_KEY_FILE takes precedence over config.json apiKeyFile
    process.env.AGENT_MEMORY_API_KEY_FILE = "~/secrets/env-api-key";
    const cfgEnvFile = loadConfig({ configPath });
    assert.equal(cfgEnvFile.apiKeyFile, envKeyFile);
    assert.equal(cfgEnvFile.apiKey, "sk-from-env-file-456");

    // 4. AGENT_MEMORY_API_KEY takes precedence over apiKeyFile and AGENT_MEMORY_API_KEY_FILE
    process.env.AGENT_MEMORY_API_KEY = "sk-env-override";
    const cfgEnvKey = loadConfig({ configPath });
    assert.equal(cfgEnvKey.apiKey, "sk-env-override");

    // 5. Explicit override apiKey takes precedence over AGENT_MEMORY_API_KEY and apiKeyFile
    const cfgExplicitOverride = loadConfig({ configPath, apiKey: "sk-explicit" });
    assert.equal(cfgExplicitOverride.apiKey, "sk-explicit");

    // 6. Missing apiKeyFile is handled cleanly without throwing
    delete process.env.AGENT_MEMORY_API_KEY;
    delete process.env.AGENT_MEMORY_API_KEY_FILE;
    delete process.env.OPENAI_API_KEY;
    const missingConfigPath = path.join(root, "missing-key-config.json");
    fs.writeFileSync(missingConfigPath, JSON.stringify({ apiKeyFile: "~/secrets/does-not-exist" }));
    const cfgMissing = loadConfig({ configPath: missingConfigPath });
    assert.equal(cfgMissing.apiKeyFile, path.join(root, "secrets", "does-not-exist"));
    assert.equal(cfgMissing.apiKey, null);

    // 7. Empty / whitespace-only apiKeyFile is handled cleanly without throwing
    const emptyConfigPath = path.join(root, "empty-key-config.json");
    fs.writeFileSync(emptyConfigPath, JSON.stringify({ apiKeyFile: emptyKeyFile }));
    const cfgEmpty = loadConfig({ configPath: emptyConfigPath });
    assert.equal(cfgEmpty.apiKey, null);

    // 8. Missing/empty apiKeyFile falls back to OPENAI_API_KEY when set
    process.env.OPENAI_API_KEY = "sk-openai-fallback";
    assert.equal(loadConfig({ configPath: missingConfigPath }).apiKey, "sk-openai-fallback");
    assert.equal(loadConfig({ configPath: emptyConfigPath }).apiKey, "sk-openai-fallback");
  } finally {
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig enforces precedence: overrides > env vars > config.json > defaults (with OPENAI_* fallback only)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-cfg-"));
  const missingCfgPath = path.join(root, "missing.json");
  const cfgPath = path.join(root, "config.json");
  const fileDataDir = path.join(root, "file-state");
  const envDataDir = path.join(root, "env-state");
  const overrideDataDir = path.join(root, "override-state");

  try {
    // 1. Defaults when no config.json, no env vars, no overrides
    const defaultsCfg = withEnv({}, () => loadConfig({ configPath: missingCfgPath }));
    assert.equal(defaultsCfg.apiUrl, DEFAULT_CONFIG.apiUrl);
    assert.equal(defaultsCfg.apiKey, DEFAULT_CONFIG.apiKey);
    assert.equal(defaultsCfg.dreaming.model, DEFAULT_CONFIG.dreaming.model);
    assert.equal(defaultsCfg.recommender.model, DEFAULT_CONFIG.recommender.model);

    // 2. OPENAI_BASE_URL and OPENAI_API_KEY work as fallbacks when neither config.json nor AGENT_MEMORY_* is set
    const fallbackCfg = withEnv(
      {
        OPENAI_BASE_URL: "https://fallback.example.com/v1///",
        OPENAI_API_KEY: "sk-openai-fallback",
      },
      () => loadConfig({ configPath: missingCfgPath }),
    );
    assert.equal(fallbackCfg.apiUrl, "https://fallback.example.com/v1/chat/completions");
    assert.equal(fallbackCfg.apiKey, "sk-openai-fallback");

    // 3. config.json overrides DEFAULT_CONFIG and prevents OPENAI_* fallback from overriding it
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: fileDataDir,
        apiUrl: "https://file.example.com/v1/chat/completions",
        apiKey: "sk-file",
        dreaming: { model: "file-dream-model" },
        recommender: { model: "file-rec-model" },
      }),
    );
    const fileCfg = withEnv(
      {
        OPENAI_BASE_URL: "https://fallback.example.com/v1",
        OPENAI_API_KEY: "sk-openai-fallback",
      },
      () => loadConfig({ configPath: cfgPath }),
    );
    assert.equal(fileCfg.dataDir, fileDataDir);
    assert.equal(fileCfg.apiUrl, "https://file.example.com/v1/chat/completions");
    assert.equal(fileCfg.apiKey, "sk-file");
    assert.equal(fileCfg.dreaming.model, "file-dream-model");
    assert.equal(fileCfg.recommender.model, "file-rec-model");

    // 4. AGENT_MEMORY_* env vars override config.json and OPENAI_* fallbacks
    const envCfg = withEnv(
      {
        AGENT_MEMORY_DATA_DIR: envDataDir,
        AGENT_MEMORY_API_URL: "https://env.example.com/v1/chat/completions",
        AGENT_MEMORY_API_KEY: "sk-env",
        AGENT_MEMORY_DREAM_MODEL: "env-dream-model",
        AGENT_MEMORY_REC_MODEL: "env-rec-model",
        OPENAI_BASE_URL: "https://fallback.example.com/v1",
        OPENAI_API_KEY: "sk-openai-fallback",
      },
      () => loadConfig({ configPath: cfgPath }),
    );
    assert.equal(envCfg.dataDir, envDataDir);
    assert.equal(envCfg.apiUrl, "https://env.example.com/v1/chat/completions");
    assert.equal(envCfg.apiKey, "sk-env");
    assert.equal(envCfg.dreaming.model, "env-dream-model");
    assert.equal(envCfg.recommender.model, "env-rec-model");

    // 5. Explicit overrides take highest precedence over AGENT_MEMORY_* and OPENAI_* env vars
    const overrideCfg = withEnv(
      {
        AGENT_MEMORY_DATA_DIR: envDataDir,
        AGENT_MEMORY_API_URL: "https://env.example.com/v1/chat/completions",
        AGENT_MEMORY_API_KEY: "sk-env",
        AGENT_MEMORY_DREAM_MODEL: "env-dream-model",
        AGENT_MEMORY_REC_MODEL: "env-rec-model",
        OPENAI_BASE_URL: "https://fallback.example.com/v1",
        OPENAI_API_KEY: "sk-openai-fallback",
      },
      () =>
        loadConfig({
          configPath: cfgPath,
          dataDir: overrideDataDir,
          apiUrl: "https://override.example.com/v1/chat/completions",
          apiKey: "sk-override",
          dreaming: { model: "override-dream-model" },
          recommender: { model: "override-rec-model" },
        }),
    );
    assert.equal(overrideCfg.dataDir, overrideDataDir);
    assert.equal(overrideCfg.apiUrl, "https://override.example.com/v1/chat/completions");
    assert.equal(overrideCfg.apiKey, "sk-override");
    assert.equal(overrideCfg.dreaming.model, "override-dream-model");
    assert.equal(overrideCfg.recommender.model, "override-rec-model");

    // 6. DEFAULT_CONFIG must remain unmutated after env/override loads
    assert.equal(DEFAULT_CONFIG.dreaming.model, "gpt-4o-mini");
    assert.equal(DEFAULT_CONFIG.recommender.model, "gpt-4o-mini");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isEnabled reads enable and enabled compatibly across config sections and modules", async () => {
  // Direct unit checks
  assert.equal(isEnabled(undefined), true);
  assert.equal(isEnabled(null, false), false);
  assert.equal(isEnabled({}), true);
  assert.equal(isEnabled({}, false), false);

  assert.equal(isEnabled({ enable: true }), true);
  assert.equal(isEnabled({ enabled: true }), true);
  assert.equal(isEnabled({ enable: false }), false);
  assert.equal(isEnabled({ enabled: false }), false);

  assert.equal(isEnabled({ enable: true, enabled: true }), true);
  assert.equal(isEnabled({ enable: false, enabled: false }), false);
  assert.equal(isEnabled({ enable: true, enabled: false }), false);
  assert.equal(isEnabled({ enable: false, enabled: true }), false);

  // Default behavior matches DEFAULT_CONFIG
  assert.equal(isEnabled(DEFAULT_CONFIG.recentConversations), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.recommender), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.sources.alma, false), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.sources.obelisk, false), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.sources.antigravity, false), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.targets.alma, false), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.targets.pi, false), true);
  assert.equal(isEnabled(DEFAULT_CONFIG.targets.antigravity, false), true);

  // Cross-module compatibility when using alternate key names (`enable` vs `enabled`)
  const { root, cfg } = makeFixture();
  try {
    const disabledViaAlternateKeys = loadConfig({
      configPath: path.join(root, "missing.json"),
      dataDir: cfg.dataDir,
      recentConversations: { enable: false },
      recommender: { enable: false },
      sources: {
        alma: { enabled: false, dbPath: cfg.sources.alma.dbPath },
        obelisk: { enabled: false, dbPath: cfg.sources.obelisk.dbPath },
        antigravity: { enabled: false, brainDir: cfg.sources.antigravity.brainDir },
      },
      targets: {
        alma: { enabled: false, dir: cfg.targets.alma.dir, memoryFile: cfg.targets.alma.memoryFile },
        pi: { enabled: false, dir: cfg.targets.pi.dir, agentsFile: cfg.targets.pi.agentsFile },
        antigravity: {
          enabled: false,
          geminiFile: cfg.targets.antigravity.geminiFile,
          mcpConfigPath: cfg.targets.antigravity.mcpConfigPath,
        },
      },
    });

    const collected = collectAll(disabledViaAlternateKeys);
    assert.equal(collected.alma.skipped, true);
    assert.equal(collected.alma.reason, "disabled");
    assert.equal(collected.antigravity.skipped, true);
    assert.equal(collected.antigravity.reason, "disabled");

    const recent = refreshRecentConversations(disabledViaAlternateKeys);
    assert.equal(recent.skipped, true);
    assert.equal(recent.reason, "disabled");

    const rec = await recommendContext(disabledViaAlternateKeys, {
      prompt: "上次 valgrind 复现 sing-box 内存泄漏的命令是什么",
      mode: "heuristic",
    });
    assert.equal(rec.mode, "skipped");
    assert.equal(rec.memories.length, 0);

    // Seed MEMORY.md + RECENT.md so injectTargets & buildSharedMemoryBlock exercise target/recent switches
    fs.mkdirSync(path.dirname(cfg.memoryMdPath), { recursive: true });
    fs.writeFileSync(cfg.memoryMdPath, "## 画像\n- test");
    fs.writeFileSync(cfg.recentMdPath, "- [2026-12-23 05:00 | alma] recent user turn");

    const sharedWithoutRecent = buildSharedMemoryBlock(disabledViaAlternateKeys);
    assert.doesNotMatch(sharedWithoutRecent, /近期会话原文|recent user turn/);

    const injectedNone = injectTargets(disabledViaAlternateKeys);
    assert.equal(injectedNone.skipped, false);
    assert.deepEqual(Object.keys(injectedNone.results), []);

    // Store obelisk switch works with `enabled: false`
    const store = createStoreApi(disabledViaAlternateKeys);
    assert.equal(store.overview().obelisk, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("withReadonlyDb does not snapshot-copy on SQL query errors, but still falls back and cleans up on open/WAL errors", async () => {
  const { root, cfg } = makeFixture();
  const createdRoDirs = [];
  let watcher = null;
  try {
    collectAll(cfg);

    watcher = fs.watch(os.tmpdir(), (_event, filename) => {
      if (typeof filename === "string" && filename.startsWith("agent-memory-ro-")) {
        createdRoDirs.push(filename);
      }
    });

    const store = createStoreApi(cfg);
    assert.throws(() => store.sql("SELECT * FROM nonexistent_table_canary"), /no such table/i);

    const mcpErr = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "memory_sql", arguments: { sql: "SELECT * FROM nonexistent_table_canary" } },
      },
      { cfg },
    );
    assert.equal(mcpErr.result.isError, true);
    assert.match(mcpErr.result.content[0].text, /no such table/i);

    // Allow any pending fs.watch events to flush
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(createdRoDirs, [], "Query errors must not create agent-memory-ro-* snapshot dirs");
    watcher.close();
    watcher = null;

    // Verify genuine WAL open failure still triggers snapshot fallback and cleans up tmpDir
    const roDir = path.join(root, "wal-ro-dir");
    fs.mkdirSync(roDir, { recursive: true });
    const walDbPath = path.join(roDir, "wal-test.sqlite");
    const wdb = new DatabaseSync(walDbPath);
    wdb.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO items VALUES (1, 'ok');");
    // Force an uncheckpointed WAL frame by keeping WAL file present, then remove -shm and make dir read-only
    wdb.close();
    // Re-open with WAL mode and write a frame, or simulate by removing -shm if present and chmod 0555 dir
    const wdb2 = new DatabaseSync(walDbPath);
    wdb2.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO items VALUES (2, 'wal-only');");
    // Copy the live -wal while open so an uncheckpointed WAL exists after close
    const savedWal = fs.existsSync(`${walDbPath}-wal`) ? fs.readFileSync(`${walDbPath}-wal`) : null;
    wdb2.close();
    if (savedWal && savedWal.length > 0) {
      fs.writeFileSync(`${walDbPath}-wal`, savedWal);
    }
    fs.rmSync(`${walDbPath}-shm`, { force: true });
    fs.chmodSync(roDir, 0o555);
    try {
      let fallbackDir = null;
      const rows = withReadonlyDb(
        walDbPath,
        (db) => db.prepare("SELECT COUNT(*) AS c FROM items").all(),
        { onTempDir: (d) => { fallbackDir = d; } },
      );
      assert.ok(Number(rows[0].c) >= 1);
      if (fallbackDir) {
        assert.equal(fs.existsSync(fallbackDir), false, "Snapshot temp dir must be removed in finally");
      }
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  } finally {
    if (watcher) watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("extractQueryTerms and buildSafeFtsQuery support AND/OR modes and optional CJK bigram omission", () => {
  // Default behavior remains backward compatible (mode: "or", includeCjkBigrams: true)
  const defaultTerms = textSearch.extractQueryTerms("记忆检索 sqlite");
  assert.deepEqual(defaultTerms, ["sqlite", "记忆检索", "记忆", "忆检", "检索"]);
  assert.equal(
    textSearch.buildSafeFtsQuery("记忆检索 sqlite"),
    '"sqlite" OR "记忆检索" OR "记忆" OR "忆检" OR "检索"',
  );
  assert.equal(
    textSearch.buildSafeFtsQuery("记忆检索 sqlite", { mode: "and" }),
    '"sqlite" AND "记忆检索" AND "记忆" AND "忆检" AND "检索"',
  );

  // includeCjkBigrams: false keeps Latin tokens and original CJK runs (even > 4 chars) without synthetic bigrams
  assert.deepEqual(
    textSearch.extractQueryTerms("记忆检索 sqlite", { includeCjkBigrams: false }),
    ["sqlite", "记忆检索"],
  );
  assert.deepEqual(
    textSearch.extractQueryTerms("内存检索优化方案 sqlite", { includeCjkBigrams: false }),
    ["sqlite", "内存检索优化方案"],
  );
  assert.equal(
    textSearch.buildSafeFtsQuery("内存检索优化方案 sqlite", { mode: "and", includeCjkBigrams: false }),
    '"sqlite" AND "内存检索优化方案"',
  );

  // Stopwords are still filtered when includeCjkBigrams: false
  assert.deepEqual(
    textSearch.extractQueryTerms("请问 sqlite 什么", { includeCjkBigrams: false }),
    ["sqlite"],
  );
  assert.equal(textSearch.formatFtsTerms(["alpha", 'beta"x'], "and"), '"alpha" AND "beta""x"');
  assert.equal(textSearch.formatFtsTerms([], "and"), "");
});

test("isLowInformationQuery and extractQueryTerms preserve short technical terms and symbol-bearing tokens", () => {
  // Short technical queries are NOT low-information
  for (const q of ["pi", "go", "db", "ci", "pr", "C#", "C++", "@scope", "$PATH"]) {
    assert.equal(textSearch.isLowInformationQuery(q), false, `expected '${q}' not to be low-information`);
  }
  // Empty strings and chatter remain low-information
  for (const q of ["", "   ", "hi", "ok", "OK", "yes", "no", "thanks", "好的", "好", "嗯", "继续"]) {
    assert.equal(textSearch.isLowInformationQuery(q), true, `expected '${q}' to be low-information`);
  }

  assert.deepEqual(textSearch.extractQueryTerms("pi go db ci pr"), ["pi", "go", "db", "ci", "pr"]);
  assert.deepEqual(textSearch.extractQueryTerms("C++"), ["c++"]);
  assert.deepEqual(textSearch.extractQueryTerms("C#"), ["c#"]);
  assert.deepEqual(textSearch.extractQueryTerms("@scope"), ["@scope"]);
  assert.deepEqual(textSearch.extractQueryTerms("@scope/pkg"), ["@scope/pkg"]);
  assert.deepEqual(textSearch.extractQueryTerms("$PATH"), ["$path"]);
  assert.deepEqual(
    textSearch.extractQueryTerms("Debug C++, C#, @scope, and $PATH."),
    ["debug", "c++", "c#", "@scope", "$path"],
  );
  assert.equal(textSearch.hasSymbolBearingTerms(["c++"]), true);
  assert.equal(textSearch.hasSymbolBearingTerms(["c#"]), true);
  assert.equal(textSearch.hasSymbolBearingTerms(["@scope"]), true);
  assert.equal(textSearch.hasSymbolBearingTerms(["$path"]), true);
  assert.equal(textSearch.hasSymbolBearingTerms(["sing-box", "sqlite"]), false);
  assert.equal(textSearch.isStopwordOnlyQuery("the and for"), true);
  assert.equal(textSearch.isStopwordOnlyQuery("请问 什么"), true);
  assert.equal(textSearch.isStopwordOnlyQuery("C++"), false);
  assert.equal(textSearch.isStopwordOnlyQuery("->"), false);
  assert.equal(textSearch.isStopwordOnlyQuery(""), false);
});

test("SQL worker reuses one persistent PID across sequential and concurrent queries until idle expiry", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    shutdownSqlWorker();
    const store = createStoreApi(cfg);

    const first = await store.sqlAsync("SELECT COUNT(*) AS c FROM sessions");
    assert.ok(Number(first.rows[0].c) >= 1);
    const pid1 = getSqlWorkerPid();
    assert.ok(Number.isInteger(pid1) && pid1 > 0, "Expected persistent SQL worker PID after first query");

    const second = await store.sqlAsync("SELECT COUNT(*) AS c FROM messages");
    assert.ok(Number(second.rows[0].c) >= 1);
    assert.equal(getSqlWorkerPid(), pid1, "Consecutive queries must reuse the same worker PID");

    // Normal SQL errors should reject the caller without killing the healthy worker
    await assert.rejects(
      () => store.sqlAsync("SELECT * FROM nonexistent_table_for_worker_test"),
      /no such table/i,
    );
    assert.equal(getSqlWorkerPid(), pid1, "SQL errors must keep the persistent worker alive");

    // Concurrent calls are serialized through FIFO queue with matching request IDs
    const concurrent = await Promise.all([
      store.sqlAsync("SELECT ? AS tag", ["q1"]),
      store.sqlAsync("SELECT ? AS tag", ["q2"]),
      store.sqlAsync("SELECT ? AS tag", ["q3"]),
      store.sqlAsync("SELECT ? AS tag", ["q4"]),
    ]);
    assert.deepEqual(
      concurrent.map((r) => r.rows[0].tag),
      ["q1", "q2", "q3", "q4"],
    );
    assert.equal(getSqlWorkerPid(), pid1, "Concurrent queued queries must reuse the same worker PID");

    // Idle expiry terminates the worker cleanly and next query spawns a fresh PID
    setSqlWorkerIdleTimeoutMs(100);
    const expired = await waitForCondition(() => getSqlWorkerPid() === null && !isProcessAlive(pid1), 2000);
    assert.equal(expired, true, "Idle SQL worker should exit after idle timeout");

    const afterIdle = await store.sqlAsync("SELECT 1 AS ok");
    assert.equal(Number(afterIdle.rows[0].ok), 1);
    const pid2 = getSqlWorkerPid();
    assert.ok(Number.isInteger(pid2) && pid2 > 0);
    assert.notEqual(pid2, pid1, "Query after idle expiry must spawn a new worker PID");
  } finally {
    setSqlWorkerIdleTimeoutMs(30_000);
    shutdownSqlWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SQL worker recovers from timeout on a newly spawned PID and cleans up snapshot temp dirs", async () => {
  const { root, cfg } = makeFixture();
  const roDir = path.join(root, "ro-timeout-db");
  fs.mkdirSync(roDir, { recursive: true });
  const roDbPath = path.join(roDir, "spin.sqlite");

  try {
    collectAll(cfg);
    shutdownSqlWorker();

    // Seed a WAL database with a spin table and an uncheckpointed WAL inside a 0555 dir
    // so withReadonlyDb uses snapshot fallback (creating an agent-memory-ro-* temp dir).
    const wdb = new DatabaseSync(roDbPath);
    wdb.exec("PRAGMA journal_mode = WAL; CREATE TABLE spin (id INTEGER PRIMARY KEY);");
    const ins = wdb.prepare("INSERT INTO spin VALUES (?)");
    for (let i = 1; i <= 120; i += 1) {
      ins.run(i);
    }
    wdb.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO spin VALUES (121);");
    const savedWal = fs.existsSync(`${roDbPath}-wal`) ? fs.readFileSync(`${roDbPath}-wal`) : null;
    wdb.close();
    if (savedWal && savedWal.length > 0) {
      fs.writeFileSync(`${roDbPath}-wal`, savedWal);
    }
    fs.rmSync(`${roDbPath}-shm`, { force: true });
    fs.chmodSync(roDir, 0o555);

    const store = createStoreApi({ ...cfg, archiveDbPath: roDbPath });

    const beforeDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("agent-memory-ro-")),
    );

    const warm = await store.sqlAsync("SELECT COUNT(*) AS c FROM spin");
    assert.ok(Number(warm.rows[0].c) >= 120);
    const pidBefore = getSqlWorkerPid();
    assert.ok(Number.isInteger(pidBefore) && pidBefore > 0);

    // Trigger a timeout while queuing a follow-up query behind it
    const heavyPromise = store.sqlAsync(
      "SELECT COUNT(*) AS total FROM spin a, spin b, spin c, spin d",
      [],
      { timeoutMs: 200 },
    );
    const followupPromise = store.sqlAsync("SELECT COUNT(*) AS c FROM spin");

    await assert.rejects(() => heavyPromise, /timed out/i);

    const followup = await followupPromise;
    assert.ok(Number(followup.rows[0].c) >= 120);
    const pidAfter = getSqlWorkerPid();
    assert.ok(Number.isInteger(pidAfter) && pidAfter > 0);
    assert.notEqual(pidAfter, pidBefore, "Query after timeout must run on a newly spawned worker PID");

    const oldExited = await waitForCondition(() => !isProcessAlive(pidBefore), 2000);
    assert.equal(oldExited, true, "Timed-out worker process must be terminated via SIGKILL");

    const leakedDirs = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("agent-memory-ro-") && !beforeDirs.has(name));
    assert.deepEqual(leakedDirs, [], "No leftover agent-memory-ro- temp directories should remain after timeout");
  } finally {
    fs.chmodSync(roDir, 0o755);
    shutdownSqlWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SQL worker allows parent process to exit cleanly without hanging or leaving orphaned worker", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    const storeUrl = pathToFileURL(path.resolve("src/store.mjs")).href;
    const sqlUrl = pathToFileURL(path.resolve("src/store/sql.mjs")).href;
    const script = `
      import { createStoreApi } from ${JSON.stringify(storeUrl)};
      import { getSqlWorkerPid } from ${JSON.stringify(sqlUrl)};
      const store = createStoreApi({ archiveDbPath: ${JSON.stringify(cfg.archiveDbPath)}, sources: {} });
      const res = await store.sqlAsync("SELECT COUNT(*) AS c FROM sessions");
      const workerPid = getSqlWorkerPid();
      process.stdout.write(JSON.stringify({ count: Number(res.rows[0].c), workerPid }));
    `;

    const startedAt = Date.now();
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 5000,
    });
    const elapsedMs = Date.now() - startedAt;

    const parsed = JSON.parse(stdout.trim());
    assert.ok(parsed.count >= 1);
    assert.ok(Number.isInteger(parsed.workerPid) && parsed.workerPid > 0);
    assert.ok(elapsedMs < 5000, `Parent process should exit promptly without waiting on idle worker (took ${elapsedMs}ms)`);

    const workerExited = await waitForCondition(() => !isProcessAlive(parsed.workerPid), 2000);
    assert.equal(workerExited, true, `Idle SQL worker (pid=${parsed.workerPid}) must exit when parent exits`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig privacy precedence (overrides > AGENT_MEMORY_EXCLUDED_PROJECTS > config.json > defaults) and project glob matching", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-privacy-cfg-"));
  const missingCfgPath = path.join(root, "missing.json");
  const cfgPath = path.join(root, "config.json");
  const legacyCfgPath = path.join(root, "legacy.json");
  const savedHome = process.env.HOME;

  try {
    process.env.HOME = root;

    // 1. Defaults
    const defaultsCfg = withEnv({}, () => loadConfig({ configPath: missingCfgPath }));
    assert.deepEqual(defaultsCfg.privacy, { stripPrivateTags: true, excludedProjects: [] });

    // 2. Backwards compatibility when privacy block is omitted from config.json
    fs.writeFileSync(legacyCfgPath, JSON.stringify({ dataDir: path.join(root, "state") }));
    const legacyCfg = withEnv({}, () => loadConfig({ configPath: legacyCfgPath }));
    assert.deepEqual(legacyCfg.privacy, { stripPrivateTags: true, excludedProjects: [] });

    // 3. config.json overrides defaults with ~ expansion
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        privacy: {
          stripPrivateTags: false,
          excludedProjects: ["~/work/secret-a/", "**/confidential/**"],
        },
      }),
    );
    const fileCfg = withEnv({}, () => loadConfig({ configPath: cfgPath }));
    assert.equal(fileCfg.privacy.stripPrivateTags, false);
    assert.deepEqual(fileCfg.privacy.excludedProjects, [
      path.join(root, "work", "secret-a"),
      "**/confidential/**",
    ]);

    // 4. AGENT_MEMORY_EXCLUDED_PROJECTS overrides config.json excludedProjects (preserving stripPrivateTags)
    const envCfg = withEnv(
      { AGENT_MEMORY_EXCLUDED_PROJECTS: " ~/env-secret , /srv/client-* , ~/env-secret/ " },
      () => loadConfig({ configPath: cfgPath }),
    );
    assert.equal(envCfg.privacy.stripPrivateTags, false);
    assert.deepEqual(envCfg.privacy.excludedProjects, [
      path.join(root, "env-secret"),
      "/srv/client-*",
    ]);

    // 5. Explicit/CLI overrides take highest precedence
    const overrideCfg = withEnv(
      { AGENT_MEMORY_EXCLUDED_PROJECTS: "~/env-secret" },
      () =>
        loadConfig({
          configPath: cfgPath,
          privacy: { stripPrivateTags: true, excludedProjects: ["~/cli-secret"] },
        }),
    );
    assert.equal(overrideCfg.privacy.stripPrivateTags, true);
    assert.deepEqual(overrideCfg.privacy.excludedProjects, [path.join(root, "cli-secret")]);

    // 6. DEFAULT_CONFIG remains unmutated
    assert.deepEqual(DEFAULT_CONFIG.privacy, { stripPrivateTags: true, excludedProjects: [] });

    // 7. isProjectExcluded matching rules
    const rules = normalizeExcludedProjects([
      "~/work/secret-repo",
      "/srv/clients/acme-*",
      "**/private-vault/**",
      "classified-app",
    ]);
    assert.equal(isProjectExcluded(path.join(root, "work", "secret-repo"), rules), true);
    assert.equal(isProjectExcluded(path.join(root, "work", "secret-repo", "packages", "api"), rules), true);
    assert.equal(isProjectExcluded(path.join(root, "work", "secret-repo-public"), rules), false);
    assert.equal(isProjectExcluded("/srv/clients/acme-payments/src", rules), true);
    assert.equal(isProjectExcluded("/srv/clients/other-payments", rules), false);
    assert.equal(isProjectExcluded("/opt/team/private-vault/notes", rules), true);
    assert.equal(isProjectExcluded("/home/dev/classified-app/sub", rules), true);
    assert.equal(isProjectExcluded("/home/dev/my-classified-app", rules), false);
    assert.equal(isProjectExcluded(null, rules), false);
    assert.equal(isProjectExcluded("", rules), false);

    // 8. Home Manager module exposes privacy options and serializes them
    const hmNixPath = path.resolve("modules/home-manager.nix");
    if (fs.existsSync(hmNixPath)) {
      const hmNix = fs.readFileSync(hmNixPath, "utf8");
      assert.match(hmNix, /stripPrivateTags\s*=\s*cfg\.privacy\.stripPrivateTags;/);
      assert.match(hmNix, /excludedProjects\s*=\s*cfg\.privacy\.excludedProjects;/);
      assert.match(hmNix, /excludedProjects\s*=\s*lib\.mkOption/);
    }
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("withLock recovers dead PIDs within staleMs, preserves EPERM cross-user locks, and reports holder PID, age, and path on live contention", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    const r1 = await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## 画像与技术栈\n- lock test",
        index_md: "- [2026-12-23 | alma | alma:t1] lock test",
        summary: "lock test",
      }),
    });

    // 1. Dead PID inside the 15-minute staleMs window is reclaimed automatically
    fs.mkdirSync(path.dirname(cfg.lockPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      cfg.lockPath,
      JSON.stringify({ pid: 999_999, at: new Date().toISOString() }),
      { mode: 0o600 },
    );
    let ranAfterDeadPid = false;
    await withLock(
      cfg.lockPath,
      () => {
        ranAfterDeadPid = true;
        const current = JSON.parse(fs.readFileSync(cfg.lockPath, "utf8"));
        assert.equal(current.pid, process.pid);
      },
      { staleMs: 15 * 60_000 },
    );
    assert.equal(ranAfterDeadPid, true);
    assert.equal(fs.existsSync(cfg.lockPath), false);

    // 2. EPERM from process.kill(pid, 0) is treated as a live process and NOT evicted
    fs.writeFileSync(
      cfg.lockPath,
      JSON.stringify({ pid: 424242, at: new Date(Date.now() - 5000).toISOString() }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        withLock(
          cfg.lockPath,
          () => {
            throw new Error("should not execute");
          },
          {
            staleMs: 15 * 60_000,
            killFn: () => {
              const e = new Error("Operation not permitted");
              e.code = "EPERM";
              throw e;
            },
          },
        ),
      (err) => {
        assert.match(err.message, /agent-memory lock is held/);
        assert.match(err.message, /PID 424242/);
        assert.match(err.message, /\d+[smh]/);
        assert.ok(err.message.includes(cfg.lockPath));
        return true;
      },
    );
    // Lock file is still intact on disk
    assert.equal(fs.existsSync(cfg.lockPath), true);
    fs.unlinkSync(cfg.lockPath);

    // 3. Stale lock exceeding staleMs is reclaimed even if PID check returns alive
    fs.writeFileSync(
      cfg.lockPath,
      JSON.stringify({ pid: process.pid, at: new Date(Date.now() - 20 * 60_000).toISOString() }),
      { mode: 0o600 },
    );
    let ranAfterStaleAge = false;
    await withLock(
      cfg.lockPath,
      () => {
        ranAfterStaleAge = true;
      },
      { staleMs: 15 * 60_000 },
    );
    assert.equal(ranAfterStaleAge, true);

    // 4. Holding cfg.lockPath with a live process rejects concurrent runRollbackCommand with PID, age, and path
    await withLock(cfg.lockPath, async () => {
      await assert.rejects(
        () => runRollbackCommand(cfg, r1.git.head),
        (err) => {
          assert.match(err.message, /agent-memory lock is held/);
          assert.match(err.message, new RegExp(`PID ${process.pid}`));
          assert.match(err.message, /\d+s/);
          assert.ok(err.message.includes(cfg.lockPath));
          return true;
        },
      );
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig resolves default configDir, configPath, and dataDir from XDG_CONFIG_HOME and XDG_STATE_HOME", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-xdg-"));
  const savedEnv = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    AGENT_MEMORY_CONFIG: process.env.AGENT_MEMORY_CONFIG,
    AGENT_MEMORY_DATA_DIR: process.env.AGENT_MEMORY_DATA_DIR,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    const fakeHome = path.join(root, "home");
    const xdgConfig = path.join(root, "custom-config");
    const xdgState = path.join(root, "custom-state");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(xdgConfig, "agent-memory"), { recursive: true });
    fs.mkdirSync(xdgState, { recursive: true });

    process.env.HOME = fakeHome;
    delete process.env.AGENT_MEMORY_CONFIG;
    delete process.env.AGENT_MEMORY_DATA_DIR;

    // 1. Custom XDG_CONFIG_HOME and XDG_STATE_HOME are honored and config.json is auto-loaded
    process.env.XDG_CONFIG_HOME = xdgConfig;
    process.env.XDG_STATE_HOME = xdgState;
    const xdgConfigPath = path.join(xdgConfig, "agent-memory", "config.json");
    fs.writeFileSync(
      xdgConfigPath,
      JSON.stringify({ dreaming: { model: "xdg-dream-model" } }),
    );

    const cfgXdg = loadConfig();
    assert.equal(cfgXdg.configDir, path.join(xdgConfig, "agent-memory"));
    assert.equal(cfgXdg.configPath, xdgConfigPath);
    assert.equal(cfgXdg.configLoaded, true);
    assert.equal(cfgXdg.dataDir, path.join(xdgState, "agent-memory"));
    assert.equal(cfgXdg.dreaming.model, "xdg-dream-model");
    assert.deepEqual(cfgXdg.configWarnings, []);

    // 2. AGENT_MEMORY_DATA_DIR still overrides XDG_STATE_HOME
    const explicitDataDir = path.join(root, "explicit-state");
    process.env.AGENT_MEMORY_DATA_DIR = explicitDataDir;
    const cfgEnvData = loadConfig();
    assert.equal(cfgEnvData.dataDir, explicitDataDir);
    delete process.env.AGENT_MEMORY_DATA_DIR;

    // 3. Empty or relative XDG env vars fall back to ~/.config and ~/.local/state
    process.env.XDG_CONFIG_HOME = "   ";
    process.env.XDG_STATE_HOME = "relative/state/path";
    const cfgFallback = loadConfig();
    assert.equal(cfgFallback.configDir, path.join(fakeHome, ".config", "agent-memory"));
    assert.equal(cfgFallback.configPath, path.join(fakeHome, ".config", "agent-memory", "config.json"));
    assert.equal(cfgFallback.configLoaded, false);
    assert.equal(cfgFallback.dataDir, path.join(fakeHome, ".local", "state", "agent-memory"));
  } finally {
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig records structured warnings for unknown/misspelled keys and missing/empty/unreadable apiKeyFile with OPENAI_API_KEY fallback", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-cfg-warn-"));
  const savedEnv = {
    AGENT_MEMORY_API_KEY: process.env.AGENT_MEMORY_API_KEY,
    AGENT_MEMORY_API_KEY_FILE: process.env.AGENT_MEMORY_API_KEY_FILE,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  let unreadableFile = null;
  try {
    delete process.env.AGENT_MEMORY_API_KEY;
    delete process.env.AGENT_MEMORY_API_KEY_FILE;
    delete process.env.OPENAI_API_KEY;

    // 1. Unknown top-level and nested keys warn; valid enable/enabled aliases do not warn
    const unknownCfgPath = path.join(root, "unknown-keys.json");
    fs.writeFileSync(
      unknownCfgPath,
      JSON.stringify({
        dream: { model: "typo-top" },
        dreaming: { modle: "typo-nested", model: "gpt-4o-mini" },
        recentConversations: { enable: false },
        sources: { alma: { enabled: false, wrongKey: 1 } },
      }),
    );
    const cfgUnknown = loadConfig({ configPath: unknownCfgPath });
    const unknownPaths = cfgUnknown.configWarnings
      .filter((w) => w.code === "unknown_config_key")
      .map((w) => w.path)
      .sort();
    assert.deepEqual(unknownPaths, ["dream", "dreaming.modle", "sources.alma.wrongKey"]);

    // 2. Missing apiKeyFile records api_key_file_missing warning and preserves OPENAI_API_KEY fallback
    const missingKeyPath = path.join(root, "no-such-secret");
    const missingKeyCfgPath = path.join(root, "missing-key.json");
    fs.writeFileSync(missingKeyCfgPath, JSON.stringify({ apiKeyFile: missingKeyPath }));

    const cfgMissingNoEnv = loadConfig({ configPath: missingKeyCfgPath });
    assert.equal(cfgMissingNoEnv.apiKey, null);
    assert.equal(cfgMissingNoEnv.apiKeySource, null);
    assert.equal(cfgMissingNoEnv.configWarnings.length, 1);
    assert.equal(cfgMissingNoEnv.configWarnings[0].code, "api_key_file_missing");
    assert.equal(cfgMissingNoEnv.configWarnings[0].path, missingKeyPath);

    process.env.OPENAI_API_KEY = "sk-fallback-secret-value";
    const cfgMissingFallback = loadConfig({ configPath: missingKeyCfgPath });
    assert.equal(cfgMissingFallback.apiKey, "sk-fallback-secret-value");
    assert.equal(cfgMissingFallback.apiKeySource, "env:OPENAI_API_KEY");
    assert.equal(cfgMissingFallback.configWarnings.length, 1);
    assert.equal(cfgMissingFallback.configWarnings[0].code, "api_key_file_missing");
    assert.ok(!cfgMissingFallback.configWarnings[0].message.includes("sk-fallback-secret-value"));

    // 3. Empty apiKeyFile records api_key_file_empty warning and falls back to OPENAI_API_KEY
    const emptyKeyFile = path.join(root, "empty-key");
    fs.writeFileSync(emptyKeyFile, "  \n\t ");
    const emptyKeyCfgPath = path.join(root, "empty-key.json");
    fs.writeFileSync(emptyKeyCfgPath, JSON.stringify({ apiKeyFile: emptyKeyFile }));
    const cfgEmptyFallback = loadConfig({ configPath: emptyKeyCfgPath });
    assert.equal(cfgEmptyFallback.apiKey, "sk-fallback-secret-value");
    assert.equal(cfgEmptyFallback.apiKeySource, "env:OPENAI_API_KEY");
    assert.equal(cfgEmptyFallback.configWarnings[0].code, "api_key_file_empty");

    // 4. Unreadable apiKeyFile (directory path and chmod 0o000 when non-root) records api_key_file_unreadable
    delete process.env.OPENAI_API_KEY;
    const dirAsKey = path.join(root, "dir-as-key");
    fs.mkdirSync(dirAsKey, { recursive: true });
    const dirKeyCfgPath = path.join(root, "dir-key.json");
    fs.writeFileSync(dirKeyCfgPath, JSON.stringify({ apiKeyFile: dirAsKey }));
    const cfgDirKey = loadConfig({ configPath: dirKeyCfgPath });
    assert.equal(cfgDirKey.apiKey, null);
    assert.equal(cfgDirKey.configWarnings[0].code, "api_key_file_unreadable");
    assert.equal(cfgDirKey.configWarnings[0].path, dirAsKey);

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      unreadableFile = path.join(root, "unreadable-key");
      fs.writeFileSync(unreadableFile, "sk-must-never-leak");
      fs.chmodSync(unreadableFile, 0o000);
      const unreadableCfgPath = path.join(root, "unreadable-key.json");
      fs.writeFileSync(unreadableCfgPath, JSON.stringify({ apiKeyFile: unreadableFile }));
      const cfgUnreadable = loadConfig({ configPath: unreadableCfgPath });
      assert.equal(cfgUnreadable.apiKey, null);
      assert.equal(cfgUnreadable.configWarnings[0].code, "api_key_file_unreadable");
      assert.ok(!cfgUnreadable.configWarnings[0].message.includes("sk-must-never-leak"));
    }
  } finally {
    if (unreadableFile) {
      try {
        fs.chmodSync(unreadableFile, 0o600);
      } catch {
        // ignore cleanup error
      }
    }
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig falls back across value candidates and skips lower-precedence key files when override or env apiKeyFile is missing/empty", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-apikey-fallback-"));
  const savedHome = process.env.HOME;
  const withKeyEnv = (vars, fn) => {
    const keys = ["AGENT_MEMORY_API_KEY", "AGENT_MEMORY_API_KEY_FILE", "OPENAI_API_KEY"];
    const saved = new Map();
    for (const k of keys) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    for (const [k, v] of Object.entries(vars)) {
      if (v !== undefined) process.env[k] = v;
    }
    try {
      return fn();
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  try {
    process.env.HOME = root;
    const secretDir = path.join(root, "secrets");
    fs.mkdirSync(secretDir, { recursive: true });

    const validOverrideFile = path.join(secretDir, "override.key");
    const validEnvFile = path.join(secretDir, "env.key");
    const validConfigFile = path.join(secretDir, "config.key");
    const emptyOverrideFile = path.join(secretDir, "empty-override.key");
    const emptyEnvFile = path.join(secretDir, "empty-env.key");
    const missingOverrideFile = path.join(secretDir, "missing-override.key");
    const missingEnvFile = path.join(secretDir, "missing-env.key");
    const missingConfigFile = path.join(secretDir, "missing-config.key");

    fs.writeFileSync(validOverrideFile, "sk-override-file\n");
    fs.writeFileSync(validEnvFile, "sk-env-file\n");
    fs.writeFileSync(validConfigFile, "sk-config-file\n");
    fs.writeFileSync(emptyOverrideFile, "  \n\t ");
    fs.writeFileSync(emptyEnvFile, "\r\n  ");

    const cfgWithValidFile = path.join(root, "cfg-with-valid-file.json");
    fs.writeFileSync(cfgWithValidFile, JSON.stringify({ apiKeyFile: validConfigFile }));

    const cfgWithMissingFile = path.join(root, "cfg-with-missing-file.json");
    fs.writeFileSync(cfgWithMissingFile, JSON.stringify({ apiKeyFile: missingConfigFile }));

    const cfgWithKeyAndFile = path.join(root, "cfg-with-key-and-file.json");
    fs.writeFileSync(
      cfgWithKeyAndFile,
      JSON.stringify({ apiKey: "sk-config-inline", apiKeyFile: validConfigFile }),
    );

    // 1. Valid override:apiKeyFile, env:AGENT_MEMORY_API_KEY_FILE, and config:apiKeyFile report exact apiKeySource labels
    const okOverrideFile = withKeyEnv({}, () =>
      loadConfig({ configPath: cfgWithValidFile, apiKeyFile: "~/secrets/override.key" }),
    );
    assert.equal(okOverrideFile.apiKey, "sk-override-file");
    assert.equal(okOverrideFile.apiKeySource, "override:apiKeyFile");
    assert.deepEqual(okOverrideFile.configWarnings, []);

    const okEnvFile = withKeyEnv({ AGENT_MEMORY_API_KEY_FILE: "~/secrets/env.key" }, () =>
      loadConfig({ configPath: cfgWithValidFile }),
    );
    assert.equal(okEnvFile.apiKey, "sk-env-file");
    assert.equal(okEnvFile.apiKeySource, "env:AGENT_MEMORY_API_KEY_FILE");
    assert.deepEqual(okEnvFile.configWarnings, []);

    const okConfigFile = withKeyEnv({}, () => loadConfig({ configPath: cfgWithValidFile }));
    assert.equal(okConfigFile.apiKey, "sk-config-file");
    assert.equal(okConfigFile.apiKeySource, "config:apiKeyFile");
    assert.deepEqual(okConfigFile.configWarnings, []);

    // 2. Missing restOverrides.apiKeyFile records one warning and skips AGENT_MEMORY_API_KEY_FILE and fileCfg.apiKeyFile
    const overrideMissingSkipFiles = withKeyEnv({ AGENT_MEMORY_API_KEY_FILE: validEnvFile }, () =>
      loadConfig({ configPath: cfgWithValidFile, apiKeyFile: "~/secrets/missing-override.key" }),
    );
    assert.equal(overrideMissingSkipFiles.apiKey, null);
    assert.equal(overrideMissingSkipFiles.apiKeySource, null);
    assert.equal(overrideMissingSkipFiles.apiKeyFile, missingOverrideFile);
    assert.equal(overrideMissingSkipFiles.configWarnings.length, 1);
    assert.equal(overrideMissingSkipFiles.configWarnings[0].code, "api_key_file_missing");
    assert.equal(overrideMissingSkipFiles.configWarnings[0].path, missingOverrideFile);

    // Also does not emit extra warnings when lower-precedence files are themselves missing
    const overrideMissingNoExtraWarns = withKeyEnv({ AGENT_MEMORY_API_KEY_FILE: missingEnvFile }, () =>
      loadConfig({ configPath: cfgWithMissingFile, apiKeyFile: missingOverrideFile }),
    );
    assert.equal(overrideMissingNoExtraWarns.configWarnings.length, 1);
    assert.equal(overrideMissingNoExtraWarns.configWarnings[0].path, missingOverrideFile);

    // Fallback precedence for missing restOverrides.apiKeyFile: AGENT_MEMORY_API_KEY > fileCfg.apiKey > OPENAI_API_KEY
    const overrideMissingToEnvKey = withKeyEnv(
      {
        AGENT_MEMORY_API_KEY: "sk-env-inline",
        AGENT_MEMORY_API_KEY_FILE: validEnvFile,
        OPENAI_API_KEY: "sk-openai-inline",
      },
      () => loadConfig({ configPath: cfgWithKeyAndFile, apiKeyFile: missingOverrideFile }),
    );
    assert.equal(overrideMissingToEnvKey.apiKey, "sk-env-inline");
    assert.equal(overrideMissingToEnvKey.apiKeySource, "env:AGENT_MEMORY_API_KEY");
    assert.equal(overrideMissingToEnvKey.configWarnings.length, 1);
    assert.equal(overrideMissingToEnvKey.configWarnings[0].code, "api_key_file_missing");

    const overrideMissingToCfgKey = withKeyEnv(
      {
        AGENT_MEMORY_API_KEY_FILE: validEnvFile,
        OPENAI_API_KEY: "sk-openai-inline",
      },
      () => loadConfig({ configPath: cfgWithKeyAndFile, apiKeyFile: missingOverrideFile }),
    );
    assert.equal(overrideMissingToCfgKey.apiKey, "sk-config-inline");
    assert.equal(overrideMissingToCfgKey.apiKeySource, "config:apiKey");
    assert.equal(overrideMissingToCfgKey.configWarnings.length, 1);
    assert.equal(overrideMissingToCfgKey.configWarnings[0].code, "api_key_file_missing");

    const overrideMissingToOpenAi = withKeyEnv(
      {
        AGENT_MEMORY_API_KEY_FILE: validEnvFile,
        OPENAI_API_KEY: "sk-openai-inline",
      },
      () => loadConfig({ configPath: cfgWithValidFile, apiKeyFile: missingOverrideFile }),
    );
    assert.equal(overrideMissingToOpenAi.apiKey, "sk-openai-inline");
    assert.equal(overrideMissingToOpenAi.apiKeySource, "env:OPENAI_API_KEY");
    assert.equal(overrideMissingToOpenAi.configWarnings.length, 1);
    assert.equal(overrideMissingToOpenAi.configWarnings[0].code, "api_key_file_missing");

    // 3. Empty restOverrides.apiKeyFile records api_key_file_empty, skips lower key files, and falls back to value candidates
    const overrideEmptySkipFiles = withKeyEnv({ AGENT_MEMORY_API_KEY_FILE: validEnvFile }, () =>
      loadConfig({ configPath: cfgWithValidFile, apiKeyFile: emptyOverrideFile }),
    );
    assert.equal(overrideEmptySkipFiles.apiKey, null);
    assert.equal(overrideEmptySkipFiles.apiKeySource, null);
    assert.equal(overrideEmptySkipFiles.configWarnings.length, 1);
    assert.equal(overrideEmptySkipFiles.configWarnings[0].code, "api_key_file_empty");
    assert.equal(overrideEmptySkipFiles.configWarnings[0].path, emptyOverrideFile);

    const overrideEmptyToEnvKey = withKeyEnv(
      { AGENT_MEMORY_API_KEY: "sk-env-inline", OPENAI_API_KEY: "sk-openai-inline" },
      () => loadConfig({ configPath: cfgWithKeyAndFile, apiKeyFile: emptyOverrideFile }),
    );
    assert.equal(overrideEmptyToEnvKey.apiKey, "sk-env-inline");
    assert.equal(overrideEmptyToEnvKey.apiKeySource, "env:AGENT_MEMORY_API_KEY");
    assert.equal(overrideEmptyToEnvKey.configWarnings.length, 1);
    assert.equal(overrideEmptyToEnvKey.configWarnings[0].code, "api_key_file_empty");

    // 4. Missing AGENT_MEMORY_API_KEY_FILE records one warning, skips fileCfg.apiKeyFile, and falls back to fileCfg.apiKey > OPENAI_API_KEY > null
    const envMissingSkipConfigFile = withKeyEnv(
      { AGENT_MEMORY_API_KEY_FILE: "~/secrets/missing-env.key" },
      () => loadConfig({ configPath: cfgWithValidFile }),
    );
    assert.equal(envMissingSkipConfigFile.apiKey, null);
    assert.equal(envMissingSkipConfigFile.apiKeySource, null);
    assert.equal(envMissingSkipConfigFile.apiKeyFile, missingEnvFile);
    assert.equal(envMissingSkipConfigFile.configWarnings.length, 1);
    assert.equal(envMissingSkipConfigFile.configWarnings[0].code, "api_key_file_missing");
    assert.equal(envMissingSkipConfigFile.configWarnings[0].path, missingEnvFile);

    const envMissingNoExtraWarns = withKeyEnv({ AGENT_MEMORY_API_KEY_FILE: missingEnvFile }, () =>
      loadConfig({ configPath: cfgWithMissingFile }),
    );
    assert.equal(envMissingNoExtraWarns.configWarnings.length, 1);
    assert.equal(envMissingNoExtraWarns.configWarnings[0].path, missingEnvFile);

    const envMissingToCfgKey = withKeyEnv(
      { AGENT_MEMORY_API_KEY_FILE: missingEnvFile, OPENAI_API_KEY: "sk-openai-inline" },
      () => loadConfig({ configPath: cfgWithKeyAndFile }),
    );
    assert.equal(envMissingToCfgKey.apiKey, "sk-config-inline");
    assert.equal(envMissingToCfgKey.apiKeySource, "config:apiKey");
    assert.equal(envMissingToCfgKey.configWarnings.length, 1);
    assert.equal(envMissingToCfgKey.configWarnings[0].code, "api_key_file_missing");

    const envMissingToOpenAi = withKeyEnv(
      { AGENT_MEMORY_API_KEY_FILE: missingEnvFile, OPENAI_API_KEY: "sk-openai-inline" },
      () => loadConfig({ configPath: cfgWithValidFile }),
    );
    assert.equal(envMissingToOpenAi.apiKey, "sk-openai-inline");
    assert.equal(envMissingToOpenAi.apiKeySource, "env:OPENAI_API_KEY");
    assert.equal(envMissingToOpenAi.configWarnings.length, 1);
    assert.equal(envMissingToOpenAi.configWarnings[0].code, "api_key_file_missing");

    // 5. Empty AGENT_MEMORY_API_KEY_FILE records api_key_file_empty, skips fileCfg.apiKeyFile, and falls back to fileCfg.apiKey > OPENAI_API_KEY > null
    const envEmptySkipConfigFile = withKeyEnv({ AGENT_MEMORY_API_KEY_FILE: emptyEnvFile }, () =>
      loadConfig({ configPath: cfgWithValidFile }),
    );
    assert.equal(envEmptySkipConfigFile.apiKey, null);
    assert.equal(envEmptySkipConfigFile.apiKeySource, null);
    assert.equal(envEmptySkipConfigFile.configWarnings.length, 1);
    assert.equal(envEmptySkipConfigFile.configWarnings[0].code, "api_key_file_empty");
    assert.equal(envEmptySkipConfigFile.configWarnings[0].path, emptyEnvFile);

    const envEmptyToCfgKey = withKeyEnv(
      { AGENT_MEMORY_API_KEY_FILE: emptyEnvFile, OPENAI_API_KEY: "sk-openai-inline" },
      () => loadConfig({ configPath: cfgWithKeyAndFile }),
    );
    assert.equal(envEmptyToCfgKey.apiKey, "sk-config-inline");
    assert.equal(envEmptyToCfgKey.apiKeySource, "config:apiKey");
    assert.equal(envEmptyToCfgKey.configWarnings.length, 1);
    assert.equal(envEmptyToCfgKey.configWarnings[0].code, "api_key_file_empty");

    const envEmptyToOpenAi = withKeyEnv(
      { AGENT_MEMORY_API_KEY_FILE: emptyEnvFile, OPENAI_API_KEY: "sk-openai-inline" },
      () => loadConfig({ configPath: cfgWithValidFile }),
    );
    assert.equal(envEmptyToOpenAi.apiKey, "sk-openai-inline");
    assert.equal(envEmptyToOpenAi.apiKeySource, "env:OPENAI_API_KEY");
    assert.equal(envEmptyToOpenAi.configWarnings.length, 1);
    assert.equal(envEmptyToOpenAi.configWarnings[0].code, "api_key_file_empty");
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig resolves language with precedence (override > env > config > default) and falls back to 'zh' on invalid values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-i18n-cfg-"));
  const prevEnvLang = process.env.AGENT_MEMORY_LANGUAGE;
  try {
    delete process.env.AGENT_MEMORY_LANGUAGE;
    const missingCfgPath = path.join(root, "nonexistent.json");

    // 1. Default is "zh" for both top-level language and inherited recommender.language
    assert.equal(DEFAULT_CONFIG.language, "zh");
    assert.equal(DEFAULT_CONFIG.recommender.language, null);
    const defCfg = loadConfig({ configPath: missingCfgPath, dataDir: path.join(root, "data") });
    assert.equal(defCfg.language, "zh");
    assert.equal(defCfg.recommender.language, "zh");

    // 2. Config file language sets both top-level and recommender.language without unknown-key warnings
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ language: "en-US" }), "utf8");
    const fileCfg = loadConfig({ configPath: cfgPath, dataDir: path.join(root, "data") });
    assert.equal(fileCfg.language, "en");
    assert.equal(fileCfg.recommender.language, "en");
    assert.equal(
      fileCfg.configWarnings.some((w) => w.path === "language"),
      false,
    );

    // 3. AGENT_MEMORY_LANGUAGE overrides config file
    process.env.AGENT_MEMORY_LANGUAGE = "zh_TW";
    const envCfg = loadConfig({ configPath: cfgPath, dataDir: path.join(root, "data") });
    assert.equal(envCfg.language, "zh");
    assert.equal(envCfg.recommender.language, "zh");

    // 4. Explicit override beats AGENT_MEMORY_LANGUAGE and config file
    const overrideCfg = loadConfig({ configPath: cfgPath, dataDir: path.join(root, "data"), language: "ja" });
    assert.equal(overrideCfg.language, "ja");
    assert.equal(overrideCfg.recommender.language, "ja");

    // 5. Empty, whitespace-only, or non-string language values fall back to "zh"
    delete process.env.AGENT_MEMORY_LANGUAGE;
    for (const invalid of ["", "   ", "\t\n", null, 123, false, {}]) {
      const fallbackCfg = loadConfig({ configPath: missingCfgPath, dataDir: path.join(root, "data"), language: invalid });
      assert.equal(fallbackCfg.language, "zh");
    }

    // Whitespace-only AGENT_MEMORY_LANGUAGE is ignored rather than overriding config file
    process.env.AGENT_MEMORY_LANGUAGE = "   ";
    const wsEnvCfg = loadConfig({ configPath: cfgPath, dataDir: path.join(root, "data") });
    assert.equal(wsEnvCfg.language, "en");
  } finally {
    if (prevEnvLang === undefined) {
      delete process.env.AGENT_MEMORY_LANGUAGE;
    } else {
      process.env.AGENT_MEMORY_LANGUAGE = prevEnvLang;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildSharedMemoryBlock localizes USAGE_NOTE and section headings for zh and en", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-i18n-targets-"));
  try {
    const baseCfg = loadConfig({
      dataDir: path.join(root, "data"),
      sources: { alma: { enable: false }, antigravity: { enable: false }, obelisk: { enable: false } },
    });
    fs.mkdirSync(baseCfg.repoDir, { recursive: true });
    fs.writeFileSync(baseCfg.memoryMdPath, "## Profile\n- Test user\n", "utf8");
    fs.writeFileSync(baseCfg.indexMdPath, "- [2026-12-24 | alma | s1] Topic\n", "utf8");
    fs.writeFileSync(baseCfg.recentMdPath, "- [2026-12-24 00:00 UTC | alma] Hello\n", "utf8");
    withArchiveDb(baseCfg.archiveDbPath, (db) => {
      saveExplicitMemory(db, { content: "Prefer concise replies", category: "preference" });
    });

    // Default ("zh") emits Chinese USAGE_NOTE and Chinese section headings
    const zhBlock = buildSharedMemoryBlock(baseCfg);
    assert.match(zhBlock, /跨 Agent 统一记忆（自动合成）/);
    assert.match(zhBlock, /## 置顶显式记忆 \(Pinned Explicit Memories\)/);
    assert.match(zhBlock, /## 近期会话原文 \(Recent Conversations · 仅用户消息，倒序，\|\|\|\| 分隔\)/);
    assert.match(zhBlock, /## 近期历史目录 \(L1 Index\)/);

    // "en" emits English USAGE_NOTE and English section headings
    const enCfg = { ...baseCfg, language: "en" };
    const enBlock = buildSharedMemoryBlock(enCfg);
    assert.match(enBlock, /Unified cross-agent memory \(auto-synthesized\)/);
    assert.match(enBlock, /## Pinned Explicit Memories/);
    assert.match(enBlock, /## Recent Conversations \(User messages only, reverse chronological, separated by \|\|\|\|\)/);
    assert.match(enBlock, /## Recent History Index \(L1 Index\)/);
    assert.doesNotMatch(enBlock, /跨 Agent 统一记忆/);

    // Omitted language on a minimal cfg object falls back to "zh"
    const { language: _omitted, ...noLangCfg } = baseCfg;
    const fallbackBlock = buildSharedMemoryBlock(noLangCfg);
    assert.equal(fallbackBlock, zhBlock);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dreaming and recommender share symmetric apiUrl/apiKeyFile/model overrides with top-level inheritance and redacted formatConfigView", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-symmetric-cfg-"));
  try {
    const topKeyFile = path.join(root, "top.key");
    const dreamKeyFile = path.join(root, "dream.key");
    const recKeyFile = path.join(root, "rec.key");
    fs.writeFileSync(topKeyFile, "sk-top-secret-111\n", { mode: 0o600 });
    fs.writeFileSync(dreamKeyFile, "sk-dream-secret-222\n", { mode: 0o600 });
    fs.writeFileSync(recKeyFile, "sk-rec-secret-333\n", { mode: 0o600 });

    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
        apiKeyFile: topKeyFile,
        dreaming: {
          apiUrl: "http://127.0.0.1:4001/v1/chat/completions",
          apiKeyFile: dreamKeyFile,
          model: "dream-model",
        },
        recommender: {
          apiUrl: "http://127.0.0.1:3425/v1/systemone",
          apiKeyFile: recKeyFile,
          model: "gemini-decision-2",
        },
      }),
    );

    const cfg = loadConfig({ configPath: cfgPath, dataDir: path.join(root, "data") });
    assert.deepEqual(cfg.configWarnings, []);
    assert.equal(cfg.dreaming.apiUrl, "http://127.0.0.1:4001/v1/chat/completions");
    assert.equal(cfg.dreaming.apiKey, "sk-dream-secret-222");
    assert.equal(cfg.dreaming.apiKeySource, "config:dreaming.apiKeyFile");
    assert.equal(cfg.recommender.apiUrl, "http://127.0.0.1:3425/v1/systemone");
    assert.equal(cfg.recommender.apiKey, "sk-rec-secret-333");
    assert.equal(cfg.recommender.apiKeySource, "config:recommender.apiKeyFile");

    // synthesizeDreaming forwards scoped dreaming.apiUrl and dreaming.apiKey
    let capturedDreamCall = null;
    await synthesizeDreaming(
      cfg,
      { memoryMd: "", indexMd: "", transcript: "t", nowIso: "2026-12-29T00:00:00.000Z" },
      {
        callApi: async (_payload, opts) => {
          capturedDreamCall = opts;
          return { memory_md: "", index_md: "", summary: "ok" };
        },
      },
    );
    assert.equal(capturedDreamCall.apiUrl, "http://127.0.0.1:4001/v1/chat/completions");
    assert.equal(capturedDreamCall.apiKey, "sk-dream-secret-222");

    // formatConfigView strictly redacts scoped apiKey on both dreaming and recommender
    const view = formatConfigView(cfg);
    const serialized = JSON.stringify(view);
    assert.ok(!serialized.includes("sk-top-secret-111"));
    assert.ok(!serialized.includes("sk-dream-secret-222"));
    assert.ok(!serialized.includes("sk-rec-secret-333"));
    assert.equal(view.dreaming.apiKey, undefined);
    assert.equal(view.dreaming.apiKeyConfigured, true);
    assert.equal(view.recommender.apiKey, undefined);
    assert.equal(view.recommender.apiKeyConfigured, true);

    // Unset scoped apiUrl/apiKeyFile inherit top-level values cleanly
    const inheritCfg = loadConfig({
      configPath: path.join(root, "missing.json"),
      dataDir: path.join(root, "data"),
      apiUrl: "http://127.0.0.1:3425/v1/chat/completions",
      apiKeyFile: topKeyFile,
    });
    assert.equal(inheritCfg.dreaming.apiUrl, null);
    assert.equal(inheritCfg.dreaming.apiKey, "sk-top-secret-111");
    assert.equal(inheritCfg.recommender.apiUrl, null);
    assert.equal(inheritCfg.recommender.apiKey, "sk-top-secret-111");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
