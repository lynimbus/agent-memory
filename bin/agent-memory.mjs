#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectAll } from "../src/collectors.mjs";
import { loadConfig } from "../src/config.mjs";
import {
  commitDreaming,
  getHeadCommit,
  getHistory,
  prepareDreaming,
  readCurrentMemory,
  rollbackMemory,
  synthesizeDreaming,
} from "../src/dreaming.mjs";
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

      const synthesized = await synthesizeDreaming(cfg, prepared, {
        ...(callApi ? { callApi } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });

      if (dryRun) {
        const dreamRes = commitDreaming(cfg, prepared, synthesized, { dryRun: true });
        return { dream: dreamRes, inject: null };
      }

      return await withLock(cfg.lockPath, () => {
        const dreamRes = commitDreaming(cfg, prepared, synthesized, { dryRun: false });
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

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
  const cfg = loadConfig(flags.config ? { configPath: String(flags.config) } : {});

  switch (cmd) {
    case "archive": {
      const res = await runArchiveCommand(cfg, {
        full: Boolean(flags.full),
        noRecent: Boolean(flags["no-recent"]),
        noInject: Boolean(flags["no-inject"]),
      });
      out(res);
      return;
    }

    case "recent": {
      const res = await runRecentCommand(cfg, {
        dryRun: Boolean(flags["dry-run"]),
        noInject: Boolean(flags["no-inject"]),
        maxSessions: flags.limit ? Number(flags.limit) : cfg.recentConversations.maxSessions,
        maxMsgChars: flags["max-chars"] ? Number(flags["max-chars"]) : cfg.recentConversations.maxMsgChars,
        maxTotalChars: flags["max-total-chars"]
          ? Number(flags["max-total-chars"])
          : cfg.recentConversations.maxTotalChars,
        filterNoise: flags["no-filter"] ? false : cfg.recentConversations.filterNoise,
      });
      out(res);
      return;
    }

    case "dream": {
      const res = await runDreamCommand(cfg, {
        lookbackHours: flags.hours ? Number(flags.hours) : cfg.dreaming.lookbackHours,
        dryRun: Boolean(flags["dry-run"]),
      });
      out(res);
      return;
    }

    case "sync": {
      const res = await runSyncCommand(cfg, {
        full: Boolean(flags.full),
        archiveOnly: Boolean(flags["archive-only"]),
        lookbackHours: flags.hours ? Number(flags.hours) : cfg.dreaming.lookbackHours,
        dryRun: Boolean(flags["dry-run"]),
      });
      out(res);
      return;
    }

    case "recommend": {
      const prompt = String(flags.prompt ?? positional.join(" "));
      const res = await recommendContext(cfg, {
        prompt,
        cwd: flags.cwd ? String(flags.cwd) : null,
        limit: flags.limit ? Number(flags.limit) : cfg.recommender.maxSelected,
        mode: flags.mode ? String(flags.mode) : cfg.recommender.mode,
      });
      out(res);
      return;
    }

    case "search": {
      const store = createStoreApi(cfg);
      const query = String(flags.query ?? positional.join(" "));
      out(
        store.search({
          query,
          source: flags.source ? String(flags.source) : null,
          since: flags.since ? String(flags.since) : null,
          until: flags.until ? String(flags.until) : null,
          limit: flags.limit ? Number(flags.limit) : 15,
        }),
      );
      return;
    }

    case "sessions": {
      const store = createStoreApi(cfg);
      out(
        store.sessions({
          source: flags.source ? String(flags.source) : null,
          since: flags.since ? String(flags.since) : null,
          limit: flags.limit ? Number(flags.limit) : 25,
        }),
      );
      return;
    }

    case "turns": {
      const store = createStoreApi(cfg);
      const sid = String(flags.session || positional[0] || "");
      if (!sid) throw new Error("session_id is required");
      out(
        store.turns(sid, {
          messageId: flags.message ? String(flags.message) : null,
          before: flags.before ? Number(flags.before) : 3,
          after: flags.after ? Number(flags.after) : 3,
          limit: flags.limit ? Number(flags.limit) : 30,
          offset: flags.offset ? Number(flags.offset) : 0,
        }),
      );
      return;
    }

    case "sql": {
      const store = createStoreApi(cfg);
      const stmt = String(flags.sql ?? positional.join(" "));
      out(store.sql(stmt, [], { target: flags.target ? String(flags.target) : "local" }));
      return;
    }

    case "inject": {
      out(injectTargets(cfg));
      return;
    }

    case "install-targets": {
      out(
        await installTargetIntegrations(cfg, {
          mcpCommand: flags["mcp-cmd"] ? String(flags["mcp-cmd"]) : "agent-memory-mcp",
          cliCommand: flags["cli-cmd"] ? String(flags["cli-cmd"]) : "agent-memory",
          piExtensionSrc: flags["pi-ext"] ? String(flags["pi-ext"]) : DEFAULT_PI_EXT,
        }),
      );
      return;
    }

    case "history": {
      out(getHistory(cfg.repoDir, { limit: flags.limit ? Number(flags.limit) : 15 }));
      return;
    }

    case "rollback": {
      const ref = String(flags.commit || positional[0] || "");
      out(await runRollbackCommand(cfg, ref));
      return;
    }

    case "status": {
      const store = createStoreApi(cfg);
      const cur = readCurrentMemory(cfg);
      const recentMd = readRecentConversations(cfg);
      out({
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
      });
      return;
    }

    default:
      throw new Error(
        `Unknown command: ${cmd}. Use: sync | archive | recent | dream | recommend | search | sessions | turns | sql | inject | install-targets | status | history | rollback`,
      );
  }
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
