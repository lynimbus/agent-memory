import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateRequiredStringOption } from "./cli.mjs";
import { collectAll } from "./collectors.mjs";
import { isEnabled } from "./config.mjs";
import { formatConfigView, runDoctor } from "./doctor.mjs";
import {
  commitDreaming,
  getHeadCommit,
  getHistory,
  prepareDreaming,
  previewRollbackMemory,
  readCurrentMemory,
  rollbackMemory,
  synthesizeDreaming,
} from "./dreaming.mjs";
import { forgetExplicitMemoryAndRefresh, saveExplicitMemoryAndRefresh } from "./explicit.mjs";
import { readRecentConversations, refreshRecentConversations } from "./recent.mjs";
import { recommendContext } from "./recommender.mjs";
import { createStoreApi } from "./store.mjs";
import {
  KNOWN_TARGETS,
  injectTargets,
  installTargetIntegrations,
  normalizeTargetSelection,
  uninstallTargetIntegrations,
} from "./targets.mjs";
import { withLock } from "./utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PI_EXT = path.resolve(__dirname, "../extensions/pi-agent-memory.ts");

function optStr(flags, key, fallback = null) {
  const val = flags[key];
  if (Array.isArray(val)) {
    const last = val[val.length - 1];
    return last && last !== true ? String(last) : fallback;
  }
  return val ? String(val) : fallback;
}

function optNum(flags, key, fallback) {
  return flags[key] !== undefined ? Number(flags[key]) : fallback;
}

function optBool(flags, key) {
  return Boolean(flags[key]);
}

function parseProjectFlag(flags) {
  return validateRequiredStringOption("project", flags.project);
}

function pathExists(p) {
  return Boolean(p && fs.existsSync(p));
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

/**
 * Shared dreaming lock-and-commit orchestration used by both `dream` and `sync`.
 *
 * Execution sequence:
 *   dreamLockPath -> prepareDreaming -> synthesizeDreaming -> lockPath -> commitDreaming -> injectTargets
 */
async function runDreamingWithLocks(
  cfg,
  {
    lookbackHours = cfg.dreaming.lookbackHours,
    dryRun = false,
    now,
    callApi,
    fetchImpl,
    refreshRecent = false,
    onDreamError = null,
  } = {},
) {
  const finalizeWithoutSynthesis = async (dreamResult) => {
    if (dryRun) {
      return { dream: dreamResult, recent: null, inject: null };
    }
    return await withLock(cfg.lockPath, () => {
      const recent = refreshRecent ? refreshRecentConversations(cfg) : null;
      const shouldInject = !refreshRecent || Boolean(recent?.changed);
      const inject = shouldInject ? injectTargets(cfg) : null;
      return { dream: dreamResult, recent, inject };
    });
  };

  return await withLock(
    cfg.dreamLockPath,
    async () => {
      const prepared = prepareDreaming(cfg, { lookbackHours, ...(now ? { now } : {}) });
      if (prepared.skipped) {
        return await finalizeWithoutSynthesis(prepared);
      }

      let synthesized;
      try {
        synthesized = await synthesizeDreaming(cfg, prepared, {
          ...(callApi ? { callApi } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      } catch (err) {
        if (!onDreamError) throw err;
        const degraded = onDreamError(err, { messageCount: prepared.messageCount, dryRun });
        return await finalizeWithoutSynthesis(degraded);
      }

      if (dryRun) {
        try {
          const dream = commitDreaming(cfg, prepared, synthesized, { dryRun: true });
          return { dream, recent: null, inject: null };
        } catch (err) {
          if (!onDreamError) throw err;
          return {
            dream: onDreamError(err, { messageCount: prepared.messageCount, dryRun: true }),
            recent: null,
            inject: null,
          };
        }
      }

      return await withLock(cfg.lockPath, () => {
        let dream;
        try {
          dream = commitDreaming(cfg, prepared, synthesized, { dryRun: false });
        } catch (err) {
          if (!onDreamError) throw err;
          dream = onDreamError(err, { messageCount: prepared.messageCount, dryRun: false });
        }
        const recent = refreshRecent ? refreshRecentConversations(cfg) : null;
        const shouldInject = !refreshRecent || !dream?.skipped || Boolean(recent?.changed);
        const inject = shouldInject ? injectTargets(cfg) : null;
        return { dream, recent, inject };
      });
    },
    { enabled: !dryRun },
  );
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
  const { dream, recent, inject } = await runDreamingWithLocks(cfg, {
    lookbackHours,
    dryRun,
    now,
    callApi,
    fetchImpl,
    refreshRecent: true,
  });
  return { dreamed: dream, recent, injected: inject };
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

  const { dream, inject } = await runDreamingWithLocks(cfg, {
    lookbackHours,
    dryRun,
    now,
    callApi,
    fetchImpl,
    refreshRecent: false,
    onDreamError: formatDreamDegradedResult,
  });

  return { archive, recent, dream, inject };
}

export async function runRollbackCommand(cfg, ref, { dryRun = false } = {}) {
  const commitRef = String(ref || "").trim();
  if (!commitRef) {
    throw new Error("commit ref is required. Run `agent-memory history` to list available commits.");
  }
  if (dryRun) {
    const preview = previewRollbackMemory(cfg.repoDir, commitRef);
    const injected = injectTargets(cfg, {
      dryRun: true,
      memoryOverride: preview.restoredContent,
    });
    const targets = Object.entries(injected.results || {})
      .filter(([, res]) => Boolean(res?.changed))
      .map(([target, res]) => ({
        target,
        path: res.path,
        action: res.action || "update",
      }));
    return {
      dryRun: true,
      ref: preview.ref,
      commit: preview.commit,
      memory: preview.memory,
      targets,
      injected,
    };
  }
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
  const res = injectTargets(cfg, {
    dryRun: optBool(flags, "dry-run"),
    force: optBool(flags, "force"),
  });
  warnTargetErrors(res.results);
  return res;
}

function parseInstallTargetFlags(flags) {
  if (flags.target === undefined) return null;
  const rawList = Array.isArray(flags.target) ? flags.target : [flags.target];
  for (const item of rawList) {
    if (item === true || typeof item !== "string" || !item.trim()) {
      throw new Error(`--target requires a target name (${KNOWN_TARGETS.join(", ")})`);
    }
  }
  const normalized = normalizeTargetSelection(rawList);
  if (!normalized || normalized.length === 0) {
    throw new Error(`--target requires a target name (${KNOWN_TARGETS.join(", ")})`);
  }
  return normalized;
}

async function handleInstallTargets({ cfg, flags }) {
  const targets = parseInstallTargetFlags(flags);
  const res = await installTargetIntegrations(cfg, {
    mcpCommand: optStr(flags, "mcp-cmd", "agent-memory-mcp"),
    cliCommand: optStr(flags, "cli-cmd", "agent-memory"),
    piExtensionSrc: optStr(flags, "pi-ext", DEFAULT_PI_EXT),
    dryRun: optBool(flags, "dry-run"),
    force: optBool(flags, "force"),
    removeLegacyAlmaMemory: optBool(flags, "remove-legacy-alma-memory"),
    targets,
    detect: optBool(flags, "detect"),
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
  return runRollbackCommand(cfg, String(flags.commit || positional[0] || ""), {
    dryRun: optBool(flags, "dry-run"),
  });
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

/**
 * Declarative source summary descriptors aligned with DEFAULT_CONFIG.sources in src/config.mjs.
 */
const STATUS_SOURCE_SPECS = Object.freeze([
  Object.freeze({ name: "alma", pathKey: "dbPath" }),
  Object.freeze({ name: "obelisk", pathKey: "dbPath" }),
  Object.freeze({ name: "antigravity", pathKey: "brainDir" }),
]);

/**
 * Declarative target summary descriptors aligned with DEFAULT_CONFIG.targets in src/config.mjs.
 * Core auto-enabled targets (`alma`, `pi`, `antigravity`) are always reported to preserve the
 * existing status JSON schema; opt-in targets (`claude`, `codex`, `cursor`) are included when enabled.
 */
const STATUS_TARGET_SPECS = Object.freeze([
  Object.freeze({
    name: "alma",
    alwaysInclude: true,
    paths: Object.freeze([
      Object.freeze({ key: "dir", existsKey: "dirExists" }),
      Object.freeze({ key: "memoryFile", existsKey: "memoryFileExists" }),
    ]),
  }),
  Object.freeze({
    name: "pi",
    alwaysInclude: true,
    paths: Object.freeze([
      Object.freeze({ key: "dir", existsKey: "dirExists" }),
      Object.freeze({ key: "agentsFile", existsKey: "agentsFileExists" }),
    ]),
  }),
  Object.freeze({
    name: "antigravity",
    alwaysInclude: true,
    paths: Object.freeze([
      Object.freeze({ key: "geminiFile", existsKey: "geminiFileExists" }),
      Object.freeze({ key: "mcpConfigPath", existsKey: "mcpConfigExists" }),
    ]),
  }),
  Object.freeze({
    name: "claude",
    alwaysInclude: false,
    paths: Object.freeze([
      Object.freeze({ key: "dir", existsKey: "dirExists" }),
      Object.freeze({ key: "claudeFile", existsKey: "claudeFileExists" }),
      Object.freeze({ key: "mcpConfigPath", existsKey: "mcpConfigExists" }),
    ]),
  }),
  Object.freeze({
    name: "codex",
    alwaysInclude: false,
    paths: Object.freeze([
      Object.freeze({ key: "dir", existsKey: "dirExists" }),
      Object.freeze({ key: "agentsFile", existsKey: "agentsFileExists" }),
      Object.freeze({ key: "configPath", existsKey: "configPathExists" }),
    ]),
  }),
  Object.freeze({
    name: "cursor",
    alwaysInclude: false,
    paths: Object.freeze([
      Object.freeze({ key: "dir", existsKey: "dirExists" }),
      Object.freeze({ key: "mcpConfigPath", existsKey: "mcpConfigExists" }),
    ]),
  }),
]);

function buildStatusSources(cfg) {
  const sources = {};
  for (const spec of STATUS_SOURCE_SPECS) {
    const section = cfg.sources?.[spec.name];
    const loc = section?.[spec.pathKey] ?? null;
    sources[spec.name] = {
      enabled: isEnabled(section, false),
      path: loc,
      exists: pathExists(loc),
    };
  }
  return sources;
}

function buildStatusTargets(cfg) {
  const targets = {};
  for (const spec of STATUS_TARGET_SPECS) {
    const section = cfg.targets?.[spec.name];
    const enabled = isEnabled(section, false);
    if (!spec.alwaysInclude && !enabled) continue;
    const summary = { enabled };
    for (const { key, existsKey } of spec.paths) {
      const value = section?.[key] ?? null;
      summary[key] = value;
      summary[existsKey] = pathExists(value);
    }
    targets[spec.name] = summary;
  }
  return targets;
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
    language: cfg.language,
    apiKeyConfigured: Boolean(cfg.apiKey),
    apiKeySource: cfg.apiKeySource ?? null,
    warnings: cfg.configWarnings ?? [],
    sources: buildStatusSources(cfg),
    targets: buildStatusTargets(cfg),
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

function handleConfig({ cfg }) {
  return formatConfigView(cfg);
}

export function handleDoctor({ configPath, language = null, flags }) {
  return runDoctor({
    configPath,
    language,
    checkApi: optBool(flags, "check-api"),
  });
}

export const COMMAND_HANDLERS = Object.freeze({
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
  config: handleConfig,
  doctor: handleDoctor,
});
