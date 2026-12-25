#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { COMMAND_ORDER, parseCliArgs } from "../src/cli.mjs";
import { formatConfigTty, formatConfigView, formatDoctorTty } from "../src/doctor-format.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PI_EXT = path.resolve(__dirname, "../extensions/pi-agent-memory.ts");

function formatSignedDelta(n) {
  if (!Number.isFinite(n) || n === 0) return "0";
  return n > 0 ? `+${n}` : String(n);
}

function formatTargetResultsTty(results) {
  const entries = Object.entries(results || {});
  if (entries.length === 0) return ["  (no enabled targets)"];
  const lines = [];
  for (const [name, res] of entries) {
    if (!res || typeof res !== "object" || Array.isArray(res)) continue;
    if (res.error) {
      lines.push(`  - ${name}: error (${res.error})${res.path ? ` [${res.path}]` : ""}`);
    } else if (res.skipped) {
      lines.push(`  - ${name}: skipped${res.reason ? ` (${res.reason})` : ""}`);
    } else if (res.changed) {
      const action = res.action || (res.removed ? "removed" : "updated");
      lines.push(`  - ${name}: ${action}${res.path ? ` (${res.path})` : ""}`);
    } else {
      lines.push(`  - ${name}: unchanged${res.path ? ` (${res.path})` : ""}`);
    }
  }
  return lines.length > 0 ? lines : ["  (no target changes)"];
}

function formatStatusTty(data) {
  const lines = [
    "Agent Memory Status",
    `  Data directory: ${data.dataDir}`,
    `  API endpoint: ${data.apiUrl}`,
    `  Dreaming model: ${data.dreamingModel}`,
    `  Recommender model: ${data.recommenderModel}`,
    `  Core memory (MEMORY.md): ${data.l0MemoryChars ?? 0} chars`,
    `  Recent conversations (RECENT.md): ${data.recentConversationsChars ?? 0} chars (${data.recentConversationsLines ?? 0} lines)`,
    `  Topic index (INDEX.md): ${data.l1IndexChars ?? 0} chars`,
    `  Memory history HEAD: ${data.gitHead ? String(data.gitHead).slice(0, 12) : "none"}`,
  ];

  const commits = Array.isArray(data.recentCommits) ? data.recentCommits : [];
  if (commits.length > 0) {
    lines.push("  Recent commits:");
    for (const c of commits) {
      lines.push(`    - ${c.shortHash || String(c.hash || "").slice(0, 7)}  ${c.date || ""}  ${c.subject || ""}`.trimEnd());
    }
  }

  const archive = data.l2;
  if (archive && typeof archive === "object") {
    lines.push("  Archive database:");
    if (archive.archiveDbPath) {
      lines.push(`    Path: ${archive.archiveDbPath}`);
    }
    const local = archive.local;
    if (local && typeof local === "object") {
      let sources = "";
      if (Array.isArray(local.bySource)) {
        sources = local.bySource
          .filter((entry) => entry && entry.source !== undefined)
          .map((entry) => `${entry.source}=${entry.count ?? 0}`)
          .join(", ");
      } else if (local.bySource && typeof local.bySource === "object") {
        sources = Object.entries(local.bySource)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
      }
      lines.push(
        `    Local archive: ${local.sessionCount ?? 0} sessions, ${local.messageCount ?? 0} messages${sources ? ` (${sources})` : ""}`,
      );
      if (local.earliestAt || local.latestAt) {
        lines.push(`    Date range: ${local.earliestAt || "?"} .. ${local.latestAt || "?"}`);
      }
    }
    const obelisk = archive.obelisk;
    if (obelisk && typeof obelisk === "object") {
      if (obelisk.available || obelisk.exists || (obelisk.sessionCount ?? 0) > 0) {
        lines.push(
          `    Obelisk archive: ${obelisk.sessionCount ?? 0} sessions, ${obelisk.messageCount ?? 0} messages`,
        );
      } else {
        lines.push("    Obelisk archive: not available");
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

function formatRollbackTty(data) {
  if (data?.dryRun) {
    const c = data.commit || {};
    const lines = [
      "Rollback preview (dry-run — no files modified)",
      `  Target commit: ${c.shortHash || c.hash || data.ref}${c.date ? ` (${c.date})` : ""}${c.subject ? ` — ${c.subject}` : ""}`,
      "  Memory files:",
    ];
    const files = data.memory?.files || {};
    for (const [name, diff] of Object.entries(files)) {
      if (diff.changed) {
        lines.push(
          `    - ${name}: update (+${diff.addedLines}/-${diff.removedLines} lines, ${diff.currentChars} -> ${diff.targetChars} chars, ${formatSignedDelta(diff.charDelta)})`,
        );
      } else {
        lines.push(`    - ${name}: unchanged (${diff.currentChars} chars)`);
      }
    }
    lines.push("  Target files:");
    const targets = Array.isArray(data.targets) ? data.targets : [];
    if (targets.length === 0) {
      lines.push("    (no target files would change)");
    } else {
      for (const t of targets) {
        lines.push(`    - ${t.target}: ${t.action || "update"} (${t.path})`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  const lines = [
    "Rollback complete",
    `  Memory commit: ${data?.git?.committed ? `created (${String(data.git.head || "").slice(0, 12)})` : `no changes (${String(data?.git?.head || "none").slice(0, 12)})`}`,
    "  Target sync:",
    ...formatTargetResultsTty(data?.injected?.results),
  ];
  return `${lines.join("\n")}\n`;
}

function formatHistoryTty(data) {
  if (!Array.isArray(data) || data.length === 0) {
    return "No memory history commits yet.\n";
  }
  const lines = [`Memory history (${data.length} commit${data.length === 1 ? "" : "s"})`];
  for (const c of data) {
    lines.push(`  ${c.shortHash || String(c.hash || "").slice(0, 7)}  ${c.date || ""}  ${c.subject || ""}`.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

function formatSyncLikeTty(cmd, data) {
  const titleMap = {
    archive: "Archive complete",
    recent: "Recent conversations refresh",
    dream: "Dreaming synthesis",
    sync: "Sync complete",
  };
  const lines = [titleMap[cmd] || `${cmd} complete`];
  if (data?.archive) {
    const a = data.archive;
    const totalAdded = Object.values(a).reduce(
      (sum, v) => sum + (typeof v?.messagesAdded === "number" ? v.messagesAdded : 0),
      0,
    );
    lines.push(`  Archive: ${totalAdded} new messages ingested`);
  }
  if (data?.recent) {
    const r = data.recent;
    lines.push(
      `  Recent conversations: ${r.skipped ? `skipped (${r.reason || "no changes"})` : `${r.sessionCount ?? 0} sessions${r.changed ? " (updated)" : " (unchanged)"}`}`,
    );
  }
  const dream = data?.dream ?? data?.dreamed;
  if (dream) {
    if (dream.degraded) {
      lines.push(`  Dreaming: degraded (${dream.error || dream.reason || "failed"})`);
    } else if (dream.skipped) {
      lines.push(`  Dreaming: skipped (${dream.reason || "no updates"})`);
    } else {
      lines.push(
        `  Dreaming: ${dream.dryRun ? "preview" : "updated"} — ${dream.summary || "synthesized"} (${dream.memoryChars ?? 0} memory chars, ${dream.indexChars ?? 0} index chars)`,
      );
    }
  }
  const inject = data?.inject ?? data?.injected;
  if (inject && typeof inject === "object") {
    lines.push("  Targets:");
    lines.push(...formatTargetResultsTty(inject.results));
  }
  return `${lines.join("\n")}\n`;
}

function formatExplicitTty(cmd, data) {
  if (cmd === "remember") {
    return `Saved explicit memory ${data?.id || ""}: ${data?.memory?.content || ""}\n`;
  }
  if (cmd === "forget") {
    const count = data?.forgottenCount ?? data?.forgotten?.length ?? 0;
    return `Forgot ${count} explicit memor${count === 1 ? "y" : "ies"}.\n`;
  }
  if (cmd === "list") {
    const items = Array.isArray(data?.memories) ? data.memories : [];
    if (items.length === 0) return "No explicit memories found.\n";
    const lines = [`Explicit memories (${items.length})`];
    for (const m of items) {
      const meta = [m.id, m.category, m.project ? `project:${m.project}` : null].filter(Boolean).join(" | ");
      lines.push(`  - [${meta}] ${m.content}`);
    }
    return `${lines.join("\n")}\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

function formatTargetsCommandTty(cmd, data) {
  const dryTag = data?.dryRun ? " (dry-run)" : "";
  if (cmd === "inject") {
    const lines = [`Target injection${dryTag}`];
    if (data?.skipped) {
      lines.push(`  Skipped: ${data.reason || "nothing to inject"}`);
    } else {
      lines.push(...formatTargetResultsTty(data?.results));
    }
    return `${lines.join("\n")}\n`;
  }
  const lines = [`${cmd === "install-targets" ? "Install" : "Uninstall"} targets${dryTag}`];
  if (data?.markers) {
    lines.push("  Markers:");
    lines.push(...formatTargetResultsTty(data.markers));
  }
  const rest = Object.fromEntries(
    Object.entries(data || {}).filter(([k]) => k !== "dryRun" && k !== "markers"),
  );
  if (Object.keys(rest).length > 0) {
    lines.push("  Integrations:");
    lines.push(...formatTargetResultsTty(rest));
  }
  return `${lines.join("\n")}\n`;
}

export function formatOutput(cmd, data, { isTTY = Boolean(process.stdout.isTTY), json = false } = {}) {
  if (json || !isTTY) {
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  switch (cmd) {
    case "status":
      return formatStatusTty(data);
    case "rollback":
      return formatRollbackTty(data);
    case "history":
      return formatHistoryTty(data);
    case "archive":
    case "recent":
    case "dream":
    case "sync":
      return formatSyncLikeTty(cmd, data);
    case "remember":
    case "forget":
    case "list":
      return formatExplicitTty(cmd, data);
    case "inject":
    case "install-targets":
    case "uninstall-targets":
      return formatTargetsCommandTty(cmd, data);
    case "config":
      return formatConfigTty(data);
    case "doctor":
      return formatDoctorTty(data);
    default:
      return `${JSON.stringify(data, null, 2)}\n`;
  }
}

function out(cmd, data, flags = {}) {
  process.stdout.write(
    formatOutput(cmd, data, {
      isTTY: Boolean(process.stdout.isTTY),
      json: optBool(flags, "json"),
    }),
  );
}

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
  if (flags.project === undefined) return null;
  if (typeof flags.project !== "string" || !flags.project.trim()) {
    throw new Error("--project requires a non-empty project path or name");
  }
  return flags.project.trim();
}

export async function runArchiveCommand(cfg, { full = false, noRecent = false, noInject = false } = {}) {
  const [{ collectAll }, { withLock }, recentMod, targetsMod] = await Promise.all([
    import("../src/collectors.mjs"),
    import("../src/utils.mjs"),
    noRecent ? null : import("../src/recent.mjs"),
    noInject ? null : import("../src/targets.mjs"),
  ]);
  return await withLock(cfg.lockPath, () => {
    const archive = collectAll(cfg, { full });
    const recent = noRecent ? null : recentMod.refreshRecentConversations(cfg);
    const inject = noInject ? null : targetsMod.injectTargets(cfg);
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
  const [{ refreshRecentConversations }, { withLock }, targetsMod] = await Promise.all([
    import("../src/recent.mjs"),
    import("../src/utils.mjs"),
    dryRun || noInject ? null : import("../src/targets.mjs"),
  ]);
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
      const inject = dryRun || noInject || recent.skipped ? null : targetsMod.injectTargets(cfg);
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
  const [{ commitDreaming, prepareDreaming, synthesizeDreaming }, { withLock }, recentMod, targetsMod] =
    await Promise.all([
      import("../src/dreaming.mjs"),
      import("../src/utils.mjs"),
      dryRun ? null : import("../src/recent.mjs"),
      dryRun ? null : import("../src/targets.mjs"),
    ]);
  return await withLock(
    cfg.dreamLockPath,
    async () => {
      const prepared = prepareDreaming(cfg, { lookbackHours, ...(now ? { now } : {}) });
      if (prepared.skipped) {
        if (dryRun) {
          return { dreamed: prepared, recent: null, injected: null };
        }
        return await withLock(cfg.lockPath, () => {
          const recent = recentMod.refreshRecentConversations(cfg);
          const injected = !recent?.changed ? null : targetsMod.injectTargets(cfg);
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
        const recent = recentMod.refreshRecentConversations(cfg);
        const injected = dreamed.skipped && !recent?.changed ? null : targetsMod.injectTargets(cfg);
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
  const [{ collectAll }, { withLock }, recentMod, targetsMod, dreamingMod] = await Promise.all([
    import("../src/collectors.mjs"),
    import("../src/utils.mjs"),
    dryRun ? null : import("../src/recent.mjs"),
    dryRun ? null : import("../src/targets.mjs"),
    archiveOnly ? null : import("../src/dreaming.mjs"),
  ]);

  if (archiveOnly) {
    return await withLock(
      cfg.lockPath,
      () => {
        const archive = collectAll(cfg, { full });
        const recent = dryRun ? null : recentMod.refreshRecentConversations(cfg);
        const inject = dryRun ? null : targetsMod.injectTargets(cfg);
        return { archive, recent, dream: null, inject };
      },
      { enabled: !dryRun },
    );
  }

  const { commitDreaming, prepareDreaming, synthesizeDreaming } = dreamingMod;

  const { archive, recent } = await withLock(
    cfg.lockPath,
    () => {
      const archiveRes = collectAll(cfg, { full });
      const recentRes = dryRun ? null : recentMod.refreshRecentConversations(cfg);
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
        const injectRes = await withLock(cfg.lockPath, () => targetsMod.injectTargets(cfg));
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
        const injectRes = await withLock(cfg.lockPath, () => targetsMod.injectTargets(cfg));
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
        const injectRes = targetsMod.injectTargets(cfg);
        return { dream: dreamRes, inject: injectRes };
      });
    },
    { enabled: !dryRun },
  );

  return { archive, recent, dream, inject };
}

export async function runRollbackCommand(cfg, ref, { dryRun = false } = {}) {
  const commitRef = String(ref || "").trim();
  if (!commitRef) {
    throw new Error("commit ref is required. Run `agent-memory history` to list available commits.");
  }
  const [{ previewRollbackMemory, rollbackMemory }, { injectTargets }, utilsMod] = await Promise.all([
    import("../src/dreaming.mjs"),
    import("../src/targets.mjs"),
    dryRun ? null : import("../src/utils.mjs"),
  ]);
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
  return await utilsMod.withLock(cfg.lockPath, () => {
    const git = rollbackMemory(cfg.repoDir, commitRef);
    const injected = injectTargets(cfg);
    return { git, injected };
  });
}

export async function runRememberCommand(cfg, { content, category = null, project = null } = {}) {
  const text = String(content ?? "").trim();
  if (!text) throw new Error("memory content is required");
  const { saveExplicitMemoryAndRefresh } = await import("../src/explicit.mjs");
  const { memory, inject } = await saveExplicitMemoryAndRefresh(cfg, {
    content: text,
    category,
    project,
    source: "cli",
  });
  return { id: memory.id, memory, inject };
}

export async function runForgetCommand(cfg, { id = null, query = null, category = null, project = null } = {}) {
  const { forgetExplicitMemoryAndRefresh } = await import("../src/explicit.mjs");
  return await forgetExplicitMemoryAndRefresh(cfg, { id, query, category, project });
}

export function runListCommand(cfg, { category = null, project = null, status = "active", limit = 100, offset = 0 } = {}) {
  const { createStoreApi } = createRequire(import.meta.url)("../src/store.mjs");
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

async function handleRecommend({ cfg, positional, flags }) {
  const { recommendContext } = await import("../src/recommender.mjs");
  const prompt = String(flags.prompt ?? positional.join(" "));
  return recommendContext(cfg, {
    prompt,
    cwd: optStr(flags, "cwd"),
    project: parseProjectFlag(flags),
    limit: optNum(flags, "limit", cfg.recommender.maxSelected),
    mode: optStr(flags, "mode", cfg.recommender.mode),
  });
}

async function handleSearch({ cfg, positional, flags }) {
  const { createStoreApi } = await import("../src/store.mjs");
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

async function handleSessions({ cfg, flags }) {
  const { createStoreApi } = await import("../src/store.mjs");
  const store = createStoreApi(cfg);
  return store.sessions({
    source: optStr(flags, "source"),
    project: parseProjectFlag(flags),
    since: optStr(flags, "since"),
    limit: optNum(flags, "limit", 25),
  });
}

async function handleTurns({ cfg, positional, flags }) {
  const sid = String(flags.session || positional[0] || "");
  if (!sid) throw new Error("session_id is required");
  const { createStoreApi } = await import("../src/store.mjs");
  const store = createStoreApi(cfg);
  return store.turns(sid, {
    messageId: optStr(flags, "message"),
    before: optNum(flags, "before", 3),
    after: optNum(flags, "after", 3),
    limit: optNum(flags, "limit", 30),
    offset: optNum(flags, "offset", 0),
  });
}

async function handleSql({ cfg, positional, flags }) {
  const { createStoreApi } = await import("../src/store.mjs");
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

async function handleInject({ cfg, flags }) {
  const { injectTargets } = await import("../src/targets.mjs");
  const res = injectTargets(cfg, {
    dryRun: optBool(flags, "dry-run"),
    force: optBool(flags, "force"),
  });
  warnTargetErrors(res.results);
  return res;
}

function parseInstallTargetFlags(flags, { KNOWN_TARGETS, normalizeTargetSelection }) {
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
  const { KNOWN_TARGETS, installTargetIntegrations, normalizeTargetSelection } = await import("../src/targets.mjs");
  const targets = parseInstallTargetFlags(flags, { KNOWN_TARGETS, normalizeTargetSelection });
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
  const { uninstallTargetIntegrations } = await import("../src/targets.mjs");
  const res = await uninstallTargetIntegrations(cfg, {
    dryRun: optBool(flags, "dry-run"),
  });
  warnTargetErrors(res);
  return res;
}

async function handleHistory({ cfg, flags }) {
  const { getHistory } = await import("../src/dreaming.mjs");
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

async function handleList({ cfg, flags }) {
  const { createStoreApi } = await import("../src/store.mjs");
  const store = createStoreApi(cfg);
  const memories = store.listExplicit({
    category: optStr(flags, "category"),
    project: optStr(flags, "project"),
    status: optStr(flags, "status", "active"),
    limit: optNum(flags, "limit", 100),
    offset: optNum(flags, "offset", 0),
  });
  return { count: memories.length, memories };
}

function pathExists(p) {
  return Boolean(p && fs.existsSync(p));
}

function emitConfigWarnings(cfg) {
  for (const w of cfg.configWarnings || []) {
    process.stderr.write(`agent-memory: warning: ${w.message}\n`);
  }
}

async function handleStatus({ cfg }) {
  const [
    { isEnabled },
    { getHeadCommit, getHistory, readCurrentMemory },
    { readRecentConversations },
    { createStoreApi },
  ] = await Promise.all([
    import("../src/config.mjs"),
    import("../src/dreaming.mjs"),
    import("../src/recent.mjs"),
    import("../src/store.mjs"),
  ]);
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

function handleConfig({ cfg }) {
  return formatConfigView(cfg);
}

async function handleDoctor({ configPath, language = null, flags }) {
  const { runDoctor } = await import("../src/doctor.mjs");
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

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.action === "help" || parsed.action === "version") {
    process.stdout.write(parsed.text);
    return;
  }
  const { cmd, positional, flags } = parsed;
  if (flags.language === true || (typeof flags.language === "string" && !flags.language.trim())) {
    throw new Error("--language requires a non-empty language code");
  }
  const configPath = typeof flags.config === "string" ? flags.config.trim() : null;
  const language = typeof flags.language === "string" ? flags.language.trim() : null;

  if (cmd === "doctor") {
    const report = await handleDoctor({ configPath, language, flags });
    out("doctor", report, flags);
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const overrides = {};
  if (configPath) {
    overrides.configPath = configPath;
    overrides.strictConfig = true;
  }
  if (language) {
    overrides.language = language;
  }
  const { loadConfig } = await import("../src/config.mjs");
  const cfg = loadConfig(overrides);
  const handler = Object.hasOwn(COMMAND_HANDLERS, cmd) ? COMMAND_HANDLERS[cmd] : null;
  if (!handler) {
    throw new Error(`Unknown command: ${cmd}. Use: ${COMMAND_ORDER.join(" | ")}`);
  }
  emitConfigWarnings(cfg);
  out(cmd, await handler({ cfg, positional, flags }), flags);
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
