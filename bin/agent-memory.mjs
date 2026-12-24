#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectAll } from "../src/collectors.mjs";
import { isEnabled, loadConfig } from "../src/config.mjs";
import {
  commitDreaming,
  getHeadCommit,
  getHistory,
  prepareDreaming,
  readCurrentMemory,
  rollbackMemory,
  synthesizeDreaming,
} from "../src/dreaming.mjs";
import { forgetExplicitMemoryAndRefresh, saveExplicitMemoryAndRefresh } from "../src/explicit.mjs";
import { readRecentConversations, refreshRecentConversations } from "../src/recent.mjs";
import { recommendContext } from "../src/recommender.mjs";
import { createStoreApi } from "../src/store.mjs";
import { injectTargets, installTargetIntegrations, uninstallTargetIntegrations } from "../src/targets.mjs";
import { withLock } from "../src/utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PI_EXT = path.resolve(__dirname, "../extensions/pi-agent-memory.ts");

const BOOLEAN_FLAGS = new Set([
  "full",
  "no-recent",
  "no-inject",
  "dry-run",
  "no-filter",
  "archive-only",
  "remove-legacy-alma-memory",
  "json",
]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd: positional[0] || "status", positional: positional.slice(1), flags };
}

function out(data) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function optStr(flags, key, fallback = null) {
  return flags[key] ? String(flags[key]) : fallback;
}

function optNum(flags, key, fallback) {
  return flags[key] ? Number(flags[key]) : fallback;
}

function optBool(flags, key) {
  return Boolean(flags[key]);
}

function parseProjectFlag(flags) {
  if (flags.project === undefined) return null;
  if (typeof flags.project !== "string" || !flags.project.trim()) {
    throw new Error("--project requires a non-empty project path or name");
  }
  return flags.project.trim();
}

export async function runArchiveCommand(cfg, { full = false, noRecent = false, noInject = false } = {}) {
  return await withLock(cfg.lockPath, () => {
    const archive = collectAll(cfg, { full });
    const recent = noRecent ? null : refreshRecentConversations(cfg);
    const inject = noInject ? null : injectTargets(cfg);
    return { archive, recent, inject };
  });
}

export async function runRecentCommand(
  cfg,
  {
    dryRun = false,
    noInject = false,
    maxSessions = cfg.recentConversations.maxSessions,
    maxMsgChars = cfg.recentConversations.maxMsgChars,
    maxTotalChars = cfg.recentConversations.maxTotalChars,
    filterNoise = cfg.recentConversations.filterNoise,
  } = {},
) {
  return await withLock(
    cfg.lockPath,
    () => {
      const recent = refreshRecentConversations(cfg, {
        dryRun,
        maxSessions,
        maxMsgChars,
        maxTotalChars,
        filterNoise,
      });
      const inject = dryRun || noInject || recent.skipped ? null : injectTargets(cfg);
      return { recent, inject };
    },
    { enabled: !dryRun },
  );
}

export async function runDreamCommand(
  cfg,
  {
    lookbackHours = cfg.dreaming.lookbackHours,
    dryRun = false,
    now,
    callApi,
    fetchImpl,
  } = {},
) {
  return await withLock(
    cfg.dreamLockPath,
    async () => {
      const prepared = prepareDreaming(cfg, { lookbackHours, ...(now ? { now } : {}) });
      if (prepared.skipped) {
        if (dryRun) {
          return { dreamed: prepared, recent: null, injected: null };
        }
        return await withLock(cfg.lockPath, () => {
          const recent = refreshRecentConversations(cfg);
          const injected = !recent?.changed ? null : injectTargets(cfg);
          return { dreamed: prepared, recent, injected };
        });
      }

      const synthesized = await synthesizeDreaming(cfg, prepared, {
        ...(callApi ? { callApi } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });

      if (dryRun) {
        const dreamed = commitDreaming(cfg, prepared, synthesized, { dryRun: true });
        return { dreamed, recent: null, injected: null };
      }

      return await withLock(cfg.lockPath, () => {
        const dreamed = commitDreaming(cfg, prepared, synthesized, { dryRun: false });
        const recent = refreshRecentConversations(cfg);
        const injected = dreamed.skipped && !recent?.changed ? null : injectTargets(cfg);
        return { dreamed, recent, injected };
      });
    },
    { enabled: !dryRun },
  );
}

function formatDreamDegradedResult(err, { messageCount = 0, dryRun = false } = {}) {
  const message = err instanceof Error ? err.message : String(err || "Unknown dreaming error");
  return {
    skipped: true,
    degraded: true,
    ...(dryRun ? { dryRun: true } : {}),
    reason: "dreaming failed; continued with archive, recent, and target injection",
    messageCount,
    error: message,
    recovery:
      "Existing MEMORY.md and INDEX.md were preserved and RECENT.md was still injected. " +
      "Fix the dreaming API/configuration issue and run `agent-memory dream` to retry.",
  };
}

export async function runSyncCommand(
  cfg,
  {
    full = false,
    archiveOnly = false,
    lookbackHours = cfg.dreaming.lookbackHours,
    dryRun = false,
    now,
    callApi,
    fetchImpl,
  } = {},
) {
  if (archiveOnly) {
    return await withLock(
      cfg.lockPath,
      () => {
        const archive = collectAll(cfg, { full });
        const recent = dryRun ? null : refreshRecentConversations(cfg);
        const inject = dryRun ? null : injectTargets(cfg);
        return { archive, recent, dream: null, inject };
      },
      { enabled: !dryRun },
    );
  }

  const { archive, recent } = await withLock(
    cfg.lockPath,
    () => {
      const archiveRes = collectAll(cfg, { full });
      const recentRes = dryRun ? null : refreshRecentConversations(cfg);
      return { archive: archiveRes, recent: recentRes };
    },
    { enabled: !dryRun },
  );

  const { dream, inject } = await withLock(
    cfg.dreamLockPath,
    async () => {
      const prepared = prepareDreaming(cfg, { lookbackHours, ...(now ? { now } : {}) });
      if (prepared.skipped) {
        if (dryRun) {
          return { dream: prepared, inject: null };
        }
        const injectRes = await withLock(cfg.lockPath, () => injectTargets(cfg));
        return { dream: prepared, inject: injectRes };
      }

      let synthesized;
      try {
        synthesized = await synthesizeDreaming(cfg, prepared, {
          ...(callApi ? { callApi } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      } catch (err) {
        const dreamErr = formatDreamDegradedResult(err, { messageCount: prepared.messageCount, dryRun });
        if (dryRun) {
          return { dream: dreamErr, inject: null };
        }
        const injectRes = await withLock(cfg.lockPath, () => injectTargets(cfg));
        return { dream: dreamErr, inject: injectRes };
      }

      if (dryRun) {
        try {
          const dreamRes = commitDreaming(cfg, prepared, synthesized, { dryRun: true });
          return { dream: dreamRes, inject: null };
        } catch (err) {
          return {
            dream: formatDreamDegradedResult(err, { messageCount: prepared.messageCount, dryRun: true }),
            inject: null,
          };
        }
      }

      return await withLock(cfg.lockPath, () => {
        let dreamRes;
        try {
          dreamRes = commitDreaming(cfg, prepared, synthesized, { dryRun: false });
        } catch (err) {
          dreamRes = formatDreamDegradedResult(err, { messageCount: prepared.messageCount, dryRun: false });
        }
        const injectRes = injectTargets(cfg);
        return { dream: dreamRes, inject: injectRes };
      });
    },
    { enabled: !dryRun },
  );

  return { archive, recent, dream, inject };
}

export async function runRollbackCommand(cfg, ref) {
  const commitRef = String(ref || "");
  if (!commitRef) throw new Error("commit ref is required");
  return await withLock(cfg.lockPath, () => {
    const git = rollbackMemory(cfg.repoDir, commitRef);
    const injected = injectTargets(cfg);
    return { git, injected };
  });
}

export async function runRememberCommand(cfg, { content, category = null, project = null } = {}) {
  const text = String(content ?? "").trim();
  if (!text) throw new Error("memory content is required");
  const { memory, inject } = await saveExplicitMemoryAndRefresh(cfg, {
    content: text,
    category,
    project,
    source: "cli",
  });
  return { id: memory.id, memory, inject };
}

export async function runForgetCommand(cfg, { id = null, query = null, category = null, project = null } = {}) {
  return await forgetExplicitMemoryAndRefresh(cfg, { id, query, category, project });
}

export function runListCommand(cfg, { category = null, project = null, status = "active", limit = 100, offset = 0 } = {}) {
  const store = createStoreApi(cfg);
  const memories = store.listExplicit({ category, project, status, limit, offset });
  return { count: memories.length, memories };
}

function handleArchive({ cfg, flags }) {
  return runArchiveCommand(cfg, {
    full: optBool(flags, "full"),
    noRecent: optBool(flags, "no-recent"),
    noInject: optBool(flags, "no-inject"),
  });
}

function handleRecent({ cfg, flags }) {
  return runRecentCommand(cfg, {
    dryRun: optBool(flags, "dry-run"),
    noInject: optBool(flags, "no-inject"),
    maxSessions: optNum(flags, "limit", cfg.recentConversations.maxSessions),
    maxMsgChars: optNum(flags, "max-chars", cfg.recentConversations.maxMsgChars),
    maxTotalChars: optNum(flags, "max-total-chars", cfg.recentConversations.maxTotalChars),
    filterNoise: optBool(flags, "no-filter") ? false : cfg.recentConversations.filterNoise,
  });
}

function handleDream({ cfg, flags }) {
  return runDreamCommand(cfg, {
    lookbackHours: optNum(flags, "hours", cfg.dreaming.lookbackHours),
    dryRun: optBool(flags, "dry-run"),
  });
}

function handleSync({ cfg, flags }) {
  return runSyncCommand(cfg, {
    full: optBool(flags, "full"),
    archiveOnly: optBool(flags, "archive-only"),
    lookbackHours: optNum(flags, "hours", cfg.dreaming.lookbackHours),
    dryRun: optBool(flags, "dry-run"),
  });
}

function handleRecommend({ cfg, positional, flags }) {
  const prompt = String(flags.prompt ?? positional.join(" "));
  return recommendContext(cfg, {
    prompt,
    cwd: optStr(flags, "cwd"),
    project: parseProjectFlag(flags),
    limit: optNum(flags, "limit", cfg.recommender.maxSelected),
    mode: optStr(flags, "mode", cfg.recommender.mode),
  });
}

function handleSearch({ cfg, positional, flags }) {
  const store = createStoreApi(cfg);
  const query = String(flags.query ?? positional.join(" "));
  return store.search({
    query,
    source: optStr(flags, "source"),
    project: parseProjectFlag(flags),
    since: optStr(flags, "since"),
    until: optStr(flags, "until"),
    limit: optNum(flags, "limit", 15),
  });
}

function handleSessions({ cfg, flags }) {
  const store = createStoreApi(cfg);
  return store.sessions({
    source: optStr(flags, "source"),
    project: parseProjectFlag(flags),
    since: optStr(flags, "since"),
    limit: optNum(flags, "limit", 25),
  });
}

function handleTurns({ cfg, positional, flags }) {
  const store = createStoreApi(cfg);
  const sid = String(flags.session || positional[0] || "");
  if (!sid) throw new Error("session_id is required");
  return store.turns(sid, {
    messageId: optStr(flags, "message"),
    before: optNum(flags, "before", 3),
    after: optNum(flags, "after", 3),
    limit: optNum(flags, "limit", 30),
    offset: optNum(flags, "offset", 0),
  });
}

function handleSql({ cfg, positional, flags }) {
  const store = createStoreApi(cfg);
  const stmt = String(flags.sql ?? positional.join(" "));
  return store.sql(stmt, [], { target: optStr(flags, "target", "local") });
}

function warnTargetErrors(obj, prefix = "") {
  if (!obj || typeof obj !== "object") return;
  if (typeof obj.error === "string" && obj.error) {
    const loc = obj.path ? ` (${obj.path})` : "";
    const label = prefix ? `${prefix}${loc}` : loc.trim();
    process.stderr.write(`agent-memory: warning: ${label ? `${label}: ` : ""}${obj.error}\n`);
    return;
  }
  for (const [key, val] of Object.entries(obj)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      warnTargetErrors(val, prefix ? `${prefix}.${key}` : key);
    }
  }
}

function handleInject({ cfg, flags }) {
  const res = injectTargets(cfg, { dryRun: optBool(flags, "dry-run") });
  warnTargetErrors(res.results);
  return res;
}

async function handleInstallTargets({ cfg, flags }) {
  const res = await installTargetIntegrations(cfg, {
    mcpCommand: optStr(flags, "mcp-cmd", "agent-memory-mcp"),
    cliCommand: optStr(flags, "cli-cmd", "agent-memory"),
    piExtensionSrc: optStr(flags, "pi-ext", DEFAULT_PI_EXT),
    dryRun: optBool(flags, "dry-run"),
    removeLegacyAlmaMemory: optBool(flags, "remove-legacy-alma-memory"),
  });
  warnTargetErrors(res);
  return res;
}

async function handleUninstallTargets({ cfg, flags }) {
  const res = await uninstallTargetIntegrations(cfg, {
    dryRun: optBool(flags, "dry-run"),
  });
  warnTargetErrors(res);
  return res;
}

function handleHistory({ cfg, flags }) {
  return getHistory(cfg.repoDir, { limit: optNum(flags, "limit", 15) });
}

function handleRollback({ cfg, positional, flags }) {
  return runRollbackCommand(cfg, String(flags.commit || positional[0] || ""));
}

function handleRemember({ cfg, positional, flags }) {
  const content = String(flags.content ?? positional.join(" "));
  return runRememberCommand(cfg, {
    content,
    category: optStr(flags, "category"),
    project: optStr(flags, "project"),
  });
}

function handleForget({ cfg, positional, flags }) {
  let id = optStr(flags, "id");
  let query = optStr(flags, "query");
  if (!id && !query && positional.length > 0) {
    const joined = positional.join(" ").trim();
    if (positional.length === 1 && /^mem_[0-9a-f]+$/i.test(joined)) {
      id = joined;
    } else {
      query = joined;
    }
  }
  return runForgetCommand(cfg, {
    id,
    query,
    category: optStr(flags, "category"),
    project: optStr(flags, "project"),
  });
}

function handleList({ cfg, flags }) {
  return runListCommand(cfg, {
    category: optStr(flags, "category"),
    project: optStr(flags, "project"),
    status: optStr(flags, "status", "active"),
    limit: optNum(flags, "limit", 100),
    offset: optNum(flags, "offset", 0),
  });
}

function pathExists(p) {
  return Boolean(p && fs.existsSync(p));
}

function emitConfigWarnings(cfg) {
  for (const w of cfg.configWarnings || []) {
    process.stderr.write(`agent-memory: warning: ${w.message}\n`);
  }
}

function handleStatus({ cfg }) {
  const store = createStoreApi(cfg);
  const cur = readCurrentMemory(cfg);
  const recentMd = readRecentConversations(cfg);
  return {
    configPath: cfg.configPath,
    configLoaded: Boolean(cfg.configLoaded),
    dataDir: cfg.dataDir,
    apiUrl: cfg.apiUrl,
    apiKeyConfigured: Boolean(cfg.apiKey),
    apiKeySource: cfg.apiKeySource ?? null,
    warnings: cfg.configWarnings ?? [],
    sources: {
      alma: {
        enabled: isEnabled(cfg.sources?.alma, false),
        path: cfg.sources?.alma?.dbPath ?? null,
        exists: pathExists(cfg.sources?.alma?.dbPath),
      },
      obelisk: {
        enabled: isEnabled(cfg.sources?.obelisk, false),
        path: cfg.sources?.obelisk?.dbPath ?? null,
        exists: pathExists(cfg.sources?.obelisk?.dbPath),
      },
      antigravity: {
        enabled: isEnabled(cfg.sources?.antigravity, false),
        path: cfg.sources?.antigravity?.brainDir ?? null,
        exists: pathExists(cfg.sources?.antigravity?.brainDir),
      },
    },
    targets: {
      alma: {
        enabled: isEnabled(cfg.targets?.alma, false),
        dir: cfg.targets?.alma?.dir ?? null,
        dirExists: pathExists(cfg.targets?.alma?.dir),
        memoryFile: cfg.targets?.alma?.memoryFile ?? null,
        memoryFileExists: pathExists(cfg.targets?.alma?.memoryFile),
      },
      pi: {
        enabled: isEnabled(cfg.targets?.pi, false),
        dir: cfg.targets?.pi?.dir ?? null,
        dirExists: pathExists(cfg.targets?.pi?.dir),
        agentsFile: cfg.targets?.pi?.agentsFile ?? null,
        agentsFileExists: pathExists(cfg.targets?.pi?.agentsFile),
      },
      antigravity: {
        enabled: isEnabled(cfg.targets?.antigravity, false),
        geminiFile: cfg.targets?.antigravity?.geminiFile ?? null,
        geminiFileExists: pathExists(cfg.targets?.antigravity?.geminiFile),
        mcpConfigPath: cfg.targets?.antigravity?.mcpConfigPath ?? null,
        mcpConfigExists: pathExists(cfg.targets?.antigravity?.mcpConfigPath),
      },
    },
    dreamingModel: cfg.dreaming.model,
    recommenderModel: cfg.recommender.model,
    l0MemoryChars: cur.memoryMd.length,
    recentConversationsChars: recentMd.length,
    recentConversationsLines: recentMd ? recentMd.split("\n").length : 0,
    l1IndexChars: cur.indexMd.length,
    gitHead: getHeadCommit(cfg.repoDir),
    recentCommits: getHistory(cfg.repoDir, { limit: 5 }),
    l2: store.overview(),
  };
}

const COMMAND_HANDLERS = Object.freeze({
  archive: handleArchive,
  recent: handleRecent,
  dream: handleDream,
  sync: handleSync,
  recommend: handleRecommend,
  search: handleSearch,
  sessions: handleSessions,
  turns: handleTurns,
  sql: handleSql,
  inject: handleInject,
  "install-targets": handleInstallTargets,
  "uninstall-targets": handleUninstallTargets,
  history: handleHistory,
  rollback: handleRollback,
  remember: handleRemember,
  forget: handleForget,
  list: handleList,
  status: handleStatus,
});

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.config === true || (typeof flags.config === "string" && !flags.config.trim())) {
    throw new Error("--config requires a file path");
  }
  const configPath = typeof flags.config === "string" ? flags.config.trim() : null;
  const cfg = loadConfig(configPath ? { configPath, strictConfig: true } : {});
  const handler = Object.hasOwn(COMMAND_HANDLERS, cmd) ? COMMAND_HANDLERS[cmd] : null;
  if (!handler) {
    throw new Error(
      `Unknown command: ${cmd}. Use: sync | archive | recent | dream | recommend | search | sessions | turns | sql | inject | install-targets | uninstall-targets | status | history | rollback | remember | forget | list`,
    );
  }
  emitConfigWarnings(cfg);
  out(await handler({ cfg, positional, flags }));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(`agent-memory: ${err?.message || err}\n`);
    process.exit(1);
  });
}
