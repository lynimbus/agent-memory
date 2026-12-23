#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectAll } from "../src/collectors.mjs";
import { loadConfig } from "../src/config.mjs";
import { getHeadCommit, getHistory, readCurrentMemory, rollbackMemory, runDreaming } from "../src/dreaming.mjs";
import { readRecentConversations, refreshRecentConversations } from "../src/recent.mjs";
import { recommendContext } from "../src/recommender.mjs";
import { createStoreApi } from "../src/store.mjs";
import { injectTargets, installTargetIntegrations } from "../src/targets.mjs";
import { withLock } from "../src/utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PI_EXT = path.resolve(__dirname, "../extensions/pi-agent-memory.ts");

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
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

function runWriteLocked(cfg, fn, { dryRun = false } = {}) {
  return withLock(cfg.lockPath, fn, { enabled: !dryRun });
}

function handleArchive({ cfg, flags }) {
  return runWriteLocked(cfg, () => {
    const archive = collectAll(cfg, { full: optBool(flags, "full") });
    const recent = optBool(flags, "no-recent") ? null : refreshRecentConversations(cfg);
    const inject = optBool(flags, "no-inject") ? null : injectTargets(cfg);
    return { archive, recent, inject };
  });
}

function handleRecent({ cfg, flags }) {
  const dryRun = optBool(flags, "dry-run");
  return runWriteLocked(
    cfg,
    () => {
      const recent = refreshRecentConversations(cfg, {
        dryRun,
        maxSessions: optNum(flags, "limit", cfg.recentConversations.maxSessions),
        maxMsgChars: optNum(flags, "max-chars", cfg.recentConversations.maxMsgChars),
        maxTotalChars: optNum(flags, "max-total-chars", cfg.recentConversations.maxTotalChars),
        filterNoise: optBool(flags, "no-filter") ? false : cfg.recentConversations.filterNoise,
      });
      const inject = dryRun || optBool(flags, "no-inject") || recent.skipped ? null : injectTargets(cfg);
      return { recent, inject };
    },
    { dryRun },
  );
}

function handleDream({ cfg, flags }) {
  const dryRun = optBool(flags, "dry-run");
  return runWriteLocked(
    cfg,
    async () => {
      const dreamed = await runDreaming(cfg, {
        lookbackHours: optNum(flags, "hours", cfg.dreaming.lookbackHours),
        dryRun,
      });
      const recent = dryRun ? null : refreshRecentConversations(cfg);
      const injected = dryRun || (dreamed.skipped && !recent?.changed) ? null : injectTargets(cfg);
      return { dreamed, recent, injected };
    },
    { dryRun },
  );
}

function handleSync({ cfg, flags }) {
  const dryRun = optBool(flags, "dry-run");
  return runWriteLocked(
    cfg,
    async () => {
      const archive = collectAll(cfg, { full: optBool(flags, "full") });
      const recent = dryRun ? null : refreshRecentConversations(cfg);
      const dream = optBool(flags, "archive-only")
        ? null
        : await runDreaming(cfg, {
            lookbackHours: optNum(flags, "hours", cfg.dreaming.lookbackHours),
            dryRun,
          });
      const inject = dryRun ? null : injectTargets(cfg);
      return { archive, recent, dream, inject };
    },
    { dryRun },
  );
}

function handleRecommend({ cfg, positional, flags }) {
  const prompt = String(flags.prompt ?? positional.join(" "));
  return recommendContext(cfg, {
    prompt,
    cwd: optStr(flags, "cwd"),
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
    since: optStr(flags, "since"),
    until: optStr(flags, "until"),
    limit: optNum(flags, "limit", 15),
  });
}

function handleSessions({ cfg, flags }) {
  const store = createStoreApi(cfg);
  return store.sessions({
    source: optStr(flags, "source"),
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

function handleInject({ cfg }) {
  return injectTargets(cfg);
}

function handleInstallTargets({ cfg, flags }) {
  return installTargetIntegrations(cfg, {
    mcpCommand: optStr(flags, "mcp-cmd", "agent-memory-mcp"),
    cliCommand: optStr(flags, "cli-cmd", "agent-memory"),
    piExtensionSrc: optStr(flags, "pi-ext", DEFAULT_PI_EXT),
  });
}

function handleHistory({ cfg, flags }) {
  return getHistory(cfg.repoDir, { limit: optNum(flags, "limit", 15) });
}

function handleRollback({ cfg, positional, flags }) {
  const ref = String(flags.commit || positional[0] || "");
  if (!ref) throw new Error("commit ref is required");
  const git = rollbackMemory(cfg.repoDir, ref);
  const injected = injectTargets(cfg);
  return { git, injected };
}

function handleStatus({ cfg }) {
  const store = createStoreApi(cfg);
  const cur = readCurrentMemory(cfg);
  const recentMd = readRecentConversations(cfg);
  return {
    dataDir: cfg.dataDir,
    apiUrl: cfg.apiUrl,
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
  history: handleHistory,
  rollback: handleRollback,
  status: handleStatus,
});

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
  const configPath = optStr(flags, "config");
  const cfg = loadConfig(configPath ? { configPath } : {});
  const handler = Object.hasOwn(COMMAND_HANDLERS, cmd) ? COMMAND_HANDLERS[cmd] : null;
  if (!handler) {
    throw new Error(
      `Unknown command: ${cmd}. Use: sync | archive | recent | dream | recommend | search | sessions | turns | sql | inject | install-targets | status | history | rollback`,
    );
  }
  out(await handler({ cfg, positional, flags }));
}

main().catch((err) => {
  process.stderr.write(`agent-memory: ${err?.message || err}\n`);
  process.exit(1);
});
