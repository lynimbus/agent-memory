#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { formatBackupTty, formatRestoreTty } from "../src/backup-format.mjs";
import { COMMAND_ORDER, parseCliArgs } from "../src/cli.mjs";
import { formatConfigTty, formatConfigView, formatDoctorTty } from "../src/doctor-format.mjs";
import {
  formatRecommendTty,
  formatSearchTty,
  formatSessionsTty,
  formatSqlTty,
  formatTurnsTty,
} from "../src/query-format.mjs";

const DEFAULT_PI_EXT = path.resolve(import.meta.dirname, "../extensions/pi-agent-memory.ts");
const DEFAULT_MCP_BIN = path.resolve(import.meta.dirname, "agent-memory-mcp.mjs");

function isExecutableFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultMcpCommand({
  commandName = "agent-memory-mcp",
  envPath = process.env.PATH,
  fallbackPath = DEFAULT_MCP_BIN,
} = {}) {
  const dirs = typeof envPath === "string" ? envPath.split(path.delimiter) : [];
  for (const dir of dirs) {
    if (!dir) continue;
    if (isExecutableFile(path.join(dir, commandName))) {
      return commandName;
    }
  }
  return fallbackPath;
}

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

function formatStatusTargetReadiness(target) {
  const mode = target?.mode;
  const detected = target?.detected;
  if (mode === "auto") {
    if (detected === true) return "auto (detected)";
    if (detected === false) return "auto (not detected)";
    return "auto";
  }
  if (mode === true) {
    if (detected === true) return "enabled (detected)";
    if (detected === false) return "enabled (not detected)";
    return "enabled";
  }
  if (mode === false) {
    if (detected === true) return "disabled (detected)";
    if (detected === false) return "disabled (not detected)";
    return "disabled";
  }
  return target?.enabled ? "enabled" : "disabled";
}

function getStatusTargetPrimaryPath(target) {
  if (target?.memoryFile) return { path: target.memoryFile, exists: Boolean(target.memoryFileExists) };
  if (target?.agentsFile) return { path: target.agentsFile, exists: Boolean(target.agentsFileExists) };
  if (target?.geminiFile) return { path: target.geminiFile, exists: Boolean(target.geminiFileExists) };
  if (target?.claudeFile) return { path: target.claudeFile, exists: Boolean(target.claudeFileExists) };
  if (target?.rulesFile) return { path: target.rulesFile, exists: Boolean(target.rulesFileExists) };
  if (target?.mcpConfigPath) return { path: target.mcpConfigPath, exists: Boolean(target.mcpConfigExists) };
  if (target?.configPath) return { path: target.configPath, exists: Boolean(target.configExists) };
  if (target?.dir) return { path: target.dir, exists: Boolean(target.dirExists) };
  return { path: null, exists: false };
}

function formatStatusTty(data) {
  const lines = ["Agent Memory Status"];

  if (data.configPath) {
    lines.push(
      `  Config file: ${data.configPath} (${data.configLoaded ? "loaded" : "not found, using defaults"})`,
    );
  }
  lines.push(`  Data directory: ${data.dataDir}`);
  if (data.logPath) {
    lines.push(`  Log file: ${data.logPath}`);
  }
  if (data.language) {
    lines.push(`  Language: ${data.language}`);
  }
  lines.push(`  API endpoint: ${data.apiUrl}`);
  if (data.apiKeyConfigured !== undefined || data.apiKeySource !== undefined) {
    const keySource = data.apiKeySource || (data.apiKeyConfigured ? "configured" : "none");
    lines.push(
      `  API key: ${data.apiKeyConfigured ? `configured (${keySource})` : `not configured (${keySource})`}`,
    );
  }
  lines.push(
    `  Dreaming model: ${data.dreamingModel}`,
    `  Recommender model: ${data.recommenderModel}`,
    `  Core memory (MEMORY.md): ${data.l0MemoryChars ?? 0} chars`,
    `  Recent conversations (RECENT.md): ${data.recentConversationsChars ?? 0} chars (${data.recentConversationsLines ?? 0} lines)`,
    `  Topic index (INDEX.md): ${data.l1IndexChars ?? 0} chars`,
    `  Memory history HEAD: ${data.gitHead ? String(data.gitHead).slice(0, 12) : "none"}`,
  );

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
          `    Obelisk archive (optional): ${obelisk.sessionCount ?? 0} sessions, ${obelisk.messageCount ?? 0} messages`,
        );
      } else {
        lines.push("    Obelisk archive (optional): not available");
      }
    }
  }

  if (data.sources && typeof data.sources === "object") {
    const entries = Object.entries(data.sources).filter(([, s]) => s && typeof s === "object");
    if (entries.length > 0) {
      lines.push("  Sources:");
      for (const [name, s] of entries) {
        const label = `${name}:`.padEnd(12);
        const state = s.enabled ? (s.exists ? "found" : "missing") : "disabled";
        const loc = s.path ? ` (${s.path})` : "";
        lines.push(`    ${label} ${state}${loc}`);
      }
    }
  }

  if (data.targets && typeof data.targets === "object") {
    const entries = Object.entries(data.targets).filter(([, t]) => t && typeof t === "object");
    if (entries.length > 0) {
      lines.push("  Targets:");
      for (const [name, t] of entries) {
        const label = `${name}:`.padEnd(12);
        const readiness = formatStatusTargetReadiness(t);
        const primary = getStatusTargetPrimaryPath(t);
        const pathInfo = primary.path
          ? ` (${primary.path}, ${primary.exists ? "found" : "missing"})`
          : "";
        lines.push(`    ${label} ${readiness}${pathInfo}`);
      }
    }
  }

  if (data.lastRuns && typeof data.lastRuns === "object") {
    const preferredOrder = ["archive", "dream", "sync", "backup"];
    const extraKeys = Object.keys(data.lastRuns).filter((k) => !preferredOrder.includes(k));
    const orderedKeys = [...preferredOrder, ...extraKeys].filter(
      (k) => data.lastRuns[k] && typeof data.lastRuns[k] === "object",
    );
    if (orderedKeys.length > 0) {
      lines.push("  Last runs:");
      for (const name of orderedKeys) {
        const run = data.lastRuns[name];
        const label = `${name}:`.padEnd(12);
        const status = run.status || "unknown";
        const tsPart = run.ts ? ` ${run.ts}` : "";
        const durPart = Number.isFinite(run.durationMs) ? ` (${run.durationMs}ms)` : "";
        const errPart = run.error ? ` — ${run.error}` : "";
        lines.push(`    ${label} ${status}${tsPart}${durPart}${errPart}`);
      }
    }
  }

  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  if (warnings.length > 0) {
    lines.push("  Warnings:");
    for (const w of warnings) {
      lines.push(`    - ${w?.message || String(w)}`);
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
  const isDryRun = Boolean(
    data?.dryRun || data?.dream?.dryRun || data?.dreamed?.dryRun || data?.recent?.dryRun,
  );
  const titleMap = {
    archive: "Archive complete",
    recent: "Recent conversations refresh",
    dream: "Dreaming synthesis",
    sync: isDryRun ? "Sync preview (dry-run)" : "Sync complete",
  };
  const lines = [titleMap[cmd] || `${cmd} complete`];
  if (data?.archive) {
    const a = data.archive;
    if (a.skipped) {
      lines.push(`  Archive: skipped (${a.reason || (isDryRun ? "dry-run" : "skipped")})`);
    } else {
      const entries = Object.entries(a).filter(([, v]) => v && typeof v === "object");
      const totalAdded = entries.reduce(
        (sum, [, v]) =>
          sum +
          (typeof v.messagesInserted === "number"
            ? v.messagesInserted
            : typeof v.messagesAdded === "number"
              ? v.messagesAdded
              : 0),
        0,
      );
      const totalSessions = entries.reduce(
        (sum, [, v]) => sum + (typeof v.sessionsUpserted === "number" ? v.sessionsUpserted : 0),
        0,
      );
      const sourceParts = entries
        .filter(([, v]) => !v.skipped)
        .map(([name, v]) => {
          if (typeof v.error === "string" && v.error.trim()) {
            return `${name}=error`;
          }
          return `${name}=+${v.messagesInserted ?? v.messagesAdded ?? 0}`;
        });
      const sessionsSuffix =
        totalSessions > 0 ? `, ${totalSessions} session${totalSessions === 1 ? "" : "s"} upserted` : "";
      lines.push(
        `  Archive: ${totalAdded} new messages ingested${sessionsSuffix}${sourceParts.length > 0 ? ` (${sourceParts.join(", ")})` : ""}`,
      );
      for (const [name, v] of entries) {
        const errorText = typeof v.error === "string" && v.error.trim() ? v.error.trim() : null;
        const issueCounts = [];
        if (typeof v.parseErrors === "number" && v.parseErrors > 0) {
          issueCounts.push(`${v.parseErrors} parse error${v.parseErrors === 1 ? "" : "s"}`);
        }
        if (typeof v.ioErrors === "number" && v.ioErrors > 0) {
          issueCounts.push(`${v.ioErrors} I/O error${v.ioErrors === 1 ? "" : "s"}`);
        }
        if (errorText) {
          lines.push(
            `    - ${name}: error (${errorText})${issueCounts.length > 0 ? ` [${issueCounts.join(", ")}]` : ""}`,
          );
        } else if (issueCounts.length > 0) {
          lines.push(`    - ${name}: warning (${issueCounts.join(", ")})`);
        }
      }
    }
  }
  if (data?.recent) {
    const r = data.recent;
    if (r.skipped) {
      lines.push(`  Recent conversations: skipped (${r.reason || "no changes"})`);
    } else if (r.dryRun) {
      const sessions = r.sessionCount ?? 0;
      const chars = r.totalChars ?? (typeof r.markdown === "string" ? r.markdown.length : 0);
      lines.push(
        `  Recent conversations: preview (dry-run — ${sessions} session${sessions === 1 ? "" : "s"}, ${chars} chars)`,
      );
      if (typeof r.markdown === "string" && r.markdown.trim()) {
        lines.push("");
        lines.push(r.markdown.replace(/\n+$/, ""));
      }
    } else {
      lines.push(
        `  Recent conversations: ${r.sessionCount ?? 0} sessions${r.changed ? " (updated)" : " (unchanged)"}`,
      );
    }
  }
  const dream = data?.dream ?? data?.dreamed;
  if (dream) {
    if (dream.degraded) {
      lines.push(`  Dreaming: degraded (${dream.error || dream.reason || "failed"})`);
      if (typeof dream.recovery === "string" && dream.recovery.trim()) {
        lines.push(`    Recovery: ${dream.recovery.trim()}`);
      }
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
  if (cmd === "edit") {
    return `Updated explicit memory ${data?.id || ""}: ${data?.memory?.content || ""}\n`;
  }
  if (cmd === "forget") {
    const count = data?.count ?? data?.forgottenCount ?? data?.ids?.length ?? 0;
    if (data?.dryRun) {
      const items = Array.isArray(data?.memories) ? data.memories : [];
      if (items.length === 0) return "Dry-run: would forget 0 explicit memories.\n";
      const lines = [`Dry-run: would forget ${count} explicit memor${count === 1 ? "y" : "ies"}:`];
      for (const m of items) {
        const meta = [m.id, m.category, m.project ? `project:${m.project}` : null].filter(Boolean).join(" | ");
        lines.push(`  - [${meta}] ${m.content}`);
      }
      return `${lines.join("\n")}\n`;
    }
    return `Forgot ${count} explicit memor${count === 1 ? "y" : "ies"}.\n`;
  }
  if (cmd === "unforget") {
    const count = data?.count ?? data?.ids?.length ?? 0;
    return `Restored ${count} explicit memor${count === 1 ? "y" : "ies"}.\n`;
  }
  if (cmd === "list") {
    const items = Array.isArray(data?.memories) ? data.memories : [];
    if (items.length === 0) return "No explicit memories found.\n";
    const statuses = new Set(items.map((m) => m?.status).filter(Boolean));
    const showStatusForAll = statuses.size > 1;
    const lines = [`Explicit memories (${items.length})`];
    for (const m of items) {
      const statusTag = m.status && (showStatusForAll || m.status !== "active") ? m.status : null;
      const meta = [m.id, statusTag, m.category, m.project ? `project:${m.project}` : null]
        .filter(Boolean)
        .join(" | ");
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
    Object.entries(data || {}).filter(([k]) => k !== "dryRun" && k !== "markers" && k !== "warnings"),
  );
  if (Object.keys(rest).length > 0) {
    lines.push("  Integrations:");
    lines.push(...formatTargetResultsTty(rest));
  }
  if (Array.isArray(data?.warnings) && data.warnings.length > 0) {
    lines.push("  Warnings:");
    for (const warning of data.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatLogsTty(data) {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  if (entries.length === 0) {
    return `No matching log entries found${data?.logPath ? ` (${data.logPath})` : ""}.\n`;
  }
  const lines = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      lines.push(String(entry ?? ""));
      continue;
    }
    const ts = entry.ts || "";
    const level = String(entry.level || "info").toUpperCase();
    const component = entry.component || "unknown";
    const event = entry.event || "log";
    const message = entry.message || "";
    const extra = [];
    for (const [k, v] of Object.entries(entry)) {
      if (k === "ts" || k === "level" || k === "component" || k === "event" || k === "message" || v === undefined || v === null) {
        continue;
      }
      extra.push(`${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
    }
    const extraPart = extra.length > 0 ? ` (${extra.join(", ")})` : "";
    lines.push(`${ts} [${level}] ${component} ${event}: ${message}${extraPart}`);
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
    case "edit":
    case "forget":
    case "unforget":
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
    case "backup":
      return formatBackupTty(data);
    case "restore":
      return formatRestoreTty(data);
    case "recommend":
      return formatRecommendTty(data);
    case "search":
      return formatSearchTty(data);
    case "sessions":
      return formatSessionsTty(data);
    case "turns":
      return formatTurnsTty(data);
    case "sql":
      return formatSqlTty(data);
    case "logs":
      return formatLogsTty(data);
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

const loggedCliErrors = new WeakSet();

function markLoggedError(err) {
  if (err && typeof err === "object") {
    loggedCliErrors.add(err);
  }
}

function collectArchiveSourceErrors(archive) {
  const errors = [];
  if (!archive || typeof archive !== "object") return errors;
  for (const [source, res] of Object.entries(archive)) {
    if (res && typeof res === "object" && typeof res.error === "string" && res.error.trim()) {
      errors.push({ source, error: res.error.trim() });
    }
  }
  return errors;
}

export async function runArchiveCommand(cfg, { full = false, noRecent = false, noInject = false } = {}) {
  const startedAt = Date.now();
  const [{ collectAll }, { withLock }, { appendLogEntry, recordLastRun }, recentMod, targetsMod] = await Promise.all([
    import("../src/collectors.mjs"),
    import("../src/utils.mjs"),
    import("../src/logger.mjs"),
    noRecent ? null : import("../src/recent.mjs"),
    noInject ? null : import("../src/targets.mjs"),
  ]);
  try {
    const result = await withLock(cfg.lockPath, () => {
      const archive = collectAll(cfg, { full });
      const recent = noRecent ? null : recentMod.refreshRecentConversations(cfg);
      const inject = noInject ? null : targetsMod.injectTargets(cfg);
      return { archive, recent, inject };
    });
    const durationMs = Date.now() - startedAt;
    const sourceErrors = collectArchiveSourceErrors(result.archive);
    for (const se of sourceErrors) {
      appendLogEntry(cfg, {
        level: "warn",
        component: "archive",
        event: "archive.source_error",
        message: `${se.source}: ${se.error}`,
        meta: { source: se.source },
      });
    }
    const status = sourceErrors.length > 0 ? "degraded" : "ok";
    const errorSummary =
      sourceErrors.length > 0 ? sourceErrors.map((se) => `${se.source}: ${se.error}`).join("; ") : null;
    appendLogEntry(cfg, {
      level: sourceErrors.length > 0 ? "warn" : "info",
      component: "archive",
      event: "archive.completed",
      message: sourceErrors.length > 0 ? `Archive completed with source errors: ${errorSummary}` : "Archive completed",
      meta: { status, durationMs, full },
    });
    recordLastRun(cfg, "archive", { status, durationMs, error: errorSummary });
    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    appendLogEntry(cfg, {
      level: "error",
      component: "archive",
      event: "archive.failed",
      message,
      meta: { durationMs, full },
    });
    recordLastRun(cfg, "archive", { status: "error", durationMs, error: message });
    markLoggedError(err);
    throw err;
  }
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

async function runDreamingPipeline(
  cfg,
  { lookbackHours = cfg.dreaming.lookbackHours, dryRun = false, now, callApi, fetchImpl, degradeOnError = false, finalize },
) {
  const [{ commitDreaming, prepareDreaming, synthesizeDreaming }, { withLock }] = await Promise.all([
    import("../src/dreaming.mjs"),
    import("../src/utils.mjs"),
  ]);
  const commit = (prepared, synthesized) => {
    try {
      return commitDreaming(cfg, prepared, synthesized, { dryRun });
    } catch (err) {
      if (!degradeOnError) throw err;
      return formatDreamDegradedResult(err, { messageCount: prepared.messageCount, dryRun });
    }
  };

  return await withLock(
    cfg.dreamLockPath,
    async () => {
      const prepared = prepareDreaming(cfg, { lookbackHours, ...(now ? { now } : {}) });
      let dream = prepared.skipped ? prepared : null;
      let synthesized = null;

      if (!dream) {
        try {
          synthesized = await synthesizeDreaming(cfg, prepared, {
            ...(callApi ? { callApi } : {}),
            ...(fetchImpl ? { fetchImpl } : {}),
          });
        } catch (err) {
          if (!degradeOnError) throw err;
          dream = formatDreamDegradedResult(err, { messageCount: prepared.messageCount, dryRun });
        }
      }

      if (dryRun) {
        return finalize(dream ?? commit(prepared, synthesized), { dryRun: true });
      }

      return await withLock(cfg.lockPath, () =>
        finalize(dream ?? commit(prepared, synthesized), { dryRun: false }),
      );
    },
    { enabled: !dryRun },
  );
}

export async function runDreamCommand(
  cfg,
  { lookbackHours = cfg.dreaming.lookbackHours, dryRun = false, now, callApi, fetchImpl } = {},
) {
  const startedAt = Date.now();
  const [{ refreshRecentConversations }, { injectTargets }, { appendLogEntry, recordLastRun }] = await Promise.all([
    import("../src/recent.mjs"),
    import("../src/targets.mjs"),
    import("../src/logger.mjs"),
  ]);
  try {
    const result = await runDreamingPipeline(cfg, {
      lookbackHours, dryRun, now, callApi, fetchImpl,
      finalize: (dreamed, { dryRun: isDryRun }) => {
        if (isDryRun) return { dreamed, recent: null, injected: null };
        const recent = refreshRecentConversations(cfg);
        const injected = dreamed.skipped && !recent?.changed ? null : injectTargets(cfg);
        return { dreamed, recent, injected };
      },
    });
    if (!dryRun) {
      const durationMs = Date.now() - startedAt;
      appendLogEntry(cfg, {
        level: "info",
        component: "dream",
        event: "dream.completed",
        message: result.dreamed?.skipped
          ? `Dreaming skipped (${result.dreamed.reason || "no updates"})`
          : "Dreaming synthesis completed",
        meta: {
          status: "ok",
          durationMs,
          skipped: Boolean(result.dreamed?.skipped),
        },
      });
      recordLastRun(cfg, "dream", { status: "ok", durationMs, error: null });
    }
    return result;
  } catch (err) {
    if (!dryRun) {
      const durationMs = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      appendLogEntry(cfg, {
        level: "error",
        component: "dream",
        event: "dream.failed",
        message,
        meta: { durationMs },
      });
      recordLastRun(cfg, "dream", { status: "error", durationMs, error: message });
      markLoggedError(err);
    }
    throw err;
  }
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
  if (dryRun) {
    const archive = { skipped: true, reason: "dry-run" };
    if (archiveOnly) {
      return { dryRun: true, archive, recent: null, dream: null, inject: null };
    }
    const { dream, inject } = await runDreamingPipeline(cfg, {
      lookbackHours,
      dryRun: true,
      now,
      callApi,
      fetchImpl,
      degradeOnError: true,
      finalize: (dreamRes) => ({
        dream: dreamRes,
        inject: null,
      }),
    });
    return { dryRun: true, archive, recent: null, dream, inject };
  }

  const startedAt = Date.now();
  const [{ collectAll }, { withLock }, { refreshRecentConversations }, { injectTargets }, { appendLogEntry, recordLastRun }] = await Promise.all([
    import("../src/collectors.mjs"),
    import("../src/utils.mjs"),
    import("../src/recent.mjs"),
    import("../src/targets.mjs"),
    import("../src/logger.mjs"),
  ]);
  try {
    const { archive, recent, inject: archiveInject } = await withLock(
      cfg.lockPath,
      () => {
        const archiveRes = collectAll(cfg, { full });
        const recentRes = refreshRecentConversations(cfg);
        const injectRes = archiveOnly ? injectTargets(cfg) : null;
        return { archive: archiveRes, recent: recentRes, inject: injectRes };
      },
    );

    const sourceErrors = collectArchiveSourceErrors(archive);
    for (const se of sourceErrors) {
      appendLogEntry(cfg, {
        level: "warn",
        component: "sync",
        event: "sync.source_error",
        message: `${se.source}: ${se.error}`,
        meta: { source: se.source },
      });
    }

    if (archiveOnly) {
      const durationMs = Date.now() - startedAt;
      const status = sourceErrors.length > 0 ? "degraded" : "ok";
      const errorSummary =
        sourceErrors.length > 0 ? sourceErrors.map((se) => `${se.source}: ${se.error}`).join("; ") : null;
      appendLogEntry(cfg, {
        level: sourceErrors.length > 0 ? "warn" : "info",
        component: "sync",
        event: "sync.completed",
        message: errorSummary ? `Sync (archive-only) completed with errors: ${errorSummary}` : "Sync (archive-only) completed",
        meta: { status, durationMs, archiveOnly: true },
      });
      recordLastRun(cfg, "sync", { status, durationMs, error: errorSummary });
      return { archive, recent, dream: null, inject: archiveInject };
    }

    const { dream, inject } = await runDreamingPipeline(cfg, {
      lookbackHours,
      dryRun: false,
      now,
      callApi,
      fetchImpl,
      degradeOnError: true,
      finalize: (dreamRes) => ({
        dream: dreamRes,
        inject: injectTargets(cfg),
      }),
    });

    const durationMs = Date.now() - startedAt;
    if (dream?.degraded) {
      const dreamError = dream.error || dream.reason || "Dreaming failed";
      appendLogEntry(cfg, {
        level: "error",
        component: "sync",
        event: "dream.degraded",
        message: dreamError,
        meta: {
          status: "degraded",
          durationMs,
          messageCount: dream.messageCount ?? 0,
        },
      });
      recordLastRun(cfg, "sync", { status: "degraded", durationMs, error: dreamError });
    } else if (sourceErrors.length > 0) {
      const errorSummary = sourceErrors.map((se) => `${se.source}: ${se.error}`).join("; ");
      appendLogEntry(cfg, {
        level: "warn",
        component: "sync",
        event: "sync.completed",
        message: `Sync completed with source errors: ${errorSummary}`,
        meta: { status: "degraded", durationMs },
      });
      recordLastRun(cfg, "sync", { status: "degraded", durationMs, error: errorSummary });
    } else {
      appendLogEntry(cfg, {
        level: "info",
        component: "sync",
        event: "sync.completed",
        message: "Sync completed",
        meta: {
          status: "ok",
          durationMs,
          dreamSkipped: Boolean(dream?.skipped),
        },
      });
      recordLastRun(cfg, "sync", { status: "ok", durationMs, error: null });
    }

    return { archive, recent, dream, inject };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    appendLogEntry(cfg, {
      level: "error",
      component: "sync",
      event: "sync.failed",
      message,
      meta: { durationMs, archiveOnly },
    });
    recordLastRun(cfg, "sync", { status: "error", durationMs, error: message });
    markLoggedError(err);
    throw err;
  }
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

export async function runEditCommand(
  cfg,
  {
    id,
    content = undefined,
    category = undefined,
    project = undefined,
    expectedUpdatedAt = null,
    clearCategory = false,
    clearProject = false,
  } = {},
) {
  const { editExplicitMemoryAndRefresh } = await import("../src/explicit.mjs");
  const { memory, inject } = await editExplicitMemoryAndRefresh(cfg, {
    id,
    content,
    category,
    project,
    expectedUpdatedAt,
    clearCategory,
    clearProject,
  });
  return { id: memory.id, memory, inject };
}

export async function runForgetCommand(
  cfg,
  { id = null, query = null, category = null, project = null, dryRun = false } = {},
) {
  const { forgetExplicitMemoryAndRefresh } = await import("../src/explicit.mjs");
  return await forgetExplicitMemoryAndRefresh(cfg, { id, query, category, project, dryRun });
}

export async function runRestoreCommand(cfg, { id = null, query = null, category = null, project = null } = {}) {
  const { restoreExplicitMemoryAndRefresh } = await import("../src/explicit.mjs");
  return await restoreExplicitMemoryAndRefresh(cfg, { id, query, category, project });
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
  const { SQL_LIMITS, createStoreApi } = await import("../src/store.mjs");
  const store = createStoreApi(cfg);
  const stmt = String(flags.sql ?? positional.join(" "));
  const { rows } = await store.sqlAsync(stmt, [], {
    target: optStr(flags, "target", "local"),
    timeoutMs: SQL_LIMITS.timeoutMs,
  });
  return rows;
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

function parseTargetSelectionFlags(flags, { KNOWN_TARGETS, normalizeTargetSelection }) {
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

async function handleInject({ cfg, flags }) {
  const targetsMod = await import("../src/targets.mjs");
  const targets = parseTargetSelectionFlags(flags, targetsMod);
  const res = targetsMod.injectTargets(cfg, {
    dryRun: optBool(flags, "dry-run"),
    force: optBool(flags, "force"),
    targets,
    detect: optBool(flags, "detect"),
  });
  warnTargetErrors(res.results);
  return res;
}

async function handleInstallTargets({ cfg, flags }) {
  const targetsMod = await import("../src/targets.mjs");
  const targets = parseTargetSelectionFlags(flags, targetsMod);
  const explicitMcpCmd = optStr(flags, "mcp-cmd");
  const res = await targetsMod.installTargetIntegrations(cfg, {
    mcpCommand: explicitMcpCmd || resolveDefaultMcpCommand(),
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
  const targetsMod = await import("../src/targets.mjs");
  const targets = parseTargetSelectionFlags(flags, targetsMod);
  const res = await targetsMod.uninstallTargetIntegrations(cfg, {
    dryRun: optBool(flags, "dry-run"),
    targets,
    detect: optBool(flags, "detect"),
    all: optBool(flags, "all"),
  });
  warnTargetErrors(res);
  if (Array.isArray(res.warnings)) {
    for (const warning of res.warnings) {
      process.stderr.write(`agent-memory: warning: ${warning}\n`);
    }
  }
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

function handleEdit({ cfg, positional, flags }) {
  const id = optStr(flags, "id") || (positional[0] ? String(positional[0]).trim() : null);
  return runEditCommand(cfg, {
    id,
    content: Object.hasOwn(flags, "content") ? String(flags.content) : undefined,
    category: Object.hasOwn(flags, "category") ? String(flags.category) : undefined,
    project: Object.hasOwn(flags, "project") ? String(flags.project) : undefined,
    clearCategory: optBool(flags, "clear-category"),
    clearProject: optBool(flags, "clear-project"),
    expectedUpdatedAt: optStr(flags, "expected-updated-at"),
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
    dryRun: optBool(flags, "dry-run"),
  });
}

function handleUnforget({ cfg, positional, flags }) {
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
  return runRestoreCommand(cfg, {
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
    { getTargetMode, isEnabled },
    { getHeadCommit, getHistory, readCurrentMemory },
    { readRecentConversations },
    { createStoreApi },
    { inspectTargets },
    { readLastRuns },
  ] = await Promise.all([
    import("../src/config.mjs"),
    import("../src/dreaming.mjs"),
    import("../src/recent.mjs"),
    import("../src/store.mjs"),
    import("../src/target-readiness.mjs"),
    import("../src/logger.mjs"),
  ]);
  const store = createStoreApi(cfg);
  const cur = readCurrentMemory(cfg);
  const recentMd = readRecentConversations(cfg);
  const antigravityDir =
    cfg.targets?.antigravity?.dir ??
    (cfg.targets?.antigravity?.geminiFile
      ? path.dirname(cfg.targets.antigravity.geminiFile)
      : cfg.targets?.antigravity?.mcpConfigPath
        ? (() => {
            const parent = path.dirname(cfg.targets.antigravity.mcpConfigPath);
            return path.basename(parent) === "config" ? path.dirname(parent) : parent;
          })()
        : null);
  return {
    configPath: cfg.configPath,
    configLoaded: Boolean(cfg.configLoaded),
    dataDir: cfg.dataDir,
    logPath: cfg.logPath ?? null,
    lastRuns: readLastRuns(cfg),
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
      claude: {
        enabled: isEnabled(cfg.sources?.claude, false),
        path: cfg.sources?.claude?.projectsDir ?? null,
        exists: pathExists(cfg.sources?.claude?.projectsDir),
      },
      codex: {
        enabled: isEnabled(cfg.sources?.codex, false),
        path: cfg.sources?.codex?.sessionsDir ?? null,
        exists: pathExists(cfg.sources?.codex?.sessionsDir),
      },
      cursor: {
        enabled: isEnabled(cfg.sources?.cursor, false),
        path: cfg.sources?.cursor?.storageDir ?? null,
        exists: pathExists(cfg.sources?.cursor?.storageDir),
      },
    },
    targets: inspectTargets(cfg),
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

async function handleConfig({ cfg }) {
  const { inspectTargets } = await import("../src/target-readiness.mjs");
  return formatConfigView(cfg, { targetInspection: inspectTargets(cfg) });
}

async function handleDoctor({ configPath, language = null, flags }) {
  const { runDoctor } = await import("../src/doctor.mjs");
  return runDoctor({
    configPath,
    language,
    checkApi: optBool(flags, "check-api"),
    fix: optBool(flags, "fix"),
    piExtensionSrc: DEFAULT_PI_EXT,
  });
}

async function handleBackup({ cfg, positional, flags }) {
  const [{ getBackupStatus, listBackups, runBackup }, { appendLogEntry, recordLastRun }] = await Promise.all([
    import("../src/backup.mjs"),
    import("../src/logger.mjs"),
  ]);
  const action = (positional[0] || "status").trim();
  const outDir = optStr(flags, "out");
  const keep = flags.keep !== undefined ? optNum(flags, "keep", null) : null;

  if (action === "run") {
    const startedAt = Date.now();
    try {
      const result = await runBackup(cfg, { outDir, keep });
      const durationMs = Date.now() - startedAt;
      appendLogEntry(cfg, {
        level: "info",
        component: "backup",
        event: "backup.completed",
        message: `Backup snapshot ${result.snapshotId} created`,
        meta: { status: "ok", durationMs, snapshotId: result.snapshotId },
      });
      recordLastRun(cfg, "backup", { status: "ok", durationMs, error: null });
      return result;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      appendLogEntry(cfg, {
        level: "error",
        component: "backup",
        event: "backup.failed",
        message,
        meta: { durationMs },
      });
      recordLastRun(cfg, "backup", { status: "error", durationMs, error: message });
      markLoggedError(err);
      throw err;
    }
  }
  if (action === "list") {
    return listBackups(cfg, { outDir });
  }
  if (action === "status") {
    return getBackupStatus(cfg, { outDir });
  }
  throw new Error(`Unknown backup action: ${action}. Use: run | list | status`);
}

async function handleRestore({ cfg, positional, flags }) {
  const [{ restoreBackup }, { appendLogEntry }] = await Promise.all([
    import("../src/backup.mjs"),
    import("../src/logger.mjs"),
  ]);
  const snapshotRef = positional[0];
  const dryRun = optBool(flags, "dry-run");
  const startedAt = Date.now();
  try {
    const result = await restoreBackup(cfg, snapshotRef, {
      dryRun,
      force: optBool(flags, "force"),
      noInject: optBool(flags, "no-inject"),
    });
    if (!dryRun) {
      const durationMs = Date.now() - startedAt;
      appendLogEntry(cfg, {
        level: "info",
        component: "restore",
        event: "restore.completed",
        message: `Restored backup snapshot ${result.snapshotId || snapshotRef}`,
        meta: { status: "ok", durationMs, snapshotId: result.snapshotId || snapshotRef },
      });
    }
    return result;
  } catch (err) {
    if (!dryRun) {
      const durationMs = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      appendLogEntry(cfg, {
        level: "error",
        component: "restore",
        event: "restore.failed",
        message,
        meta: { durationMs, snapshot: snapshotRef || null },
      });
      markLoggedError(err);
    }
    throw err;
  }
}

function parseLogsFlags(flags) {
  const tailRaw = flags.tail !== undefined ? Number(flags.tail) : 50;
  if (!Number.isInteger(tailRaw) || tailRaw < 1) {
    throw new Error("--tail must be a positive integer");
  }
  let level = null;
  if (flags.level !== undefined) {
    const rawLevel = String(flags.level).trim().toLowerCase();
    if (!["info", "warn", "error"].includes(rawLevel)) {
      throw new Error(`Invalid --level "${flags.level}". Use: info | warn | error`);
    }
    level = rawLevel;
  }
  let component = null;
  if (flags.component !== undefined) {
    const rawComponent = String(flags.component).trim();
    if (!rawComponent) {
      throw new Error("--component requires a non-empty component name");
    }
    component = rawComponent;
  }
  return {
    tail: tailRaw,
    level,
    component,
    follow: optBool(flags, "follow"),
  };
}

async function handleLogs({ cfg, flags }) {
  const { readLogEntries } = await import("../src/logger.mjs");
  const { tail, level, component } = parseLogsFlags(flags);
  return readLogEntries(cfg, { tail, level, component });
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
  edit: handleEdit,
  forget: handleForget,
  unforget: handleUnforget,
  list: handleList,
  status: handleStatus,
  config: handleConfig,
  doctor: handleDoctor,
  backup: handleBackup,
  restore: handleRestore,
  logs: handleLogs,
});

let activeCliCfg = null;
let activeCliCmd = null;

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.action === "help" || parsed.action === "version") {
    process.stdout.write(parsed.text);
    return;
  }
  const { cmd, positional, flags } = parsed;
  activeCliCmd = cmd;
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

  const { buildConfigOverrides, loadConfig } = await import("../src/config.mjs");
  const cfg = loadConfig(buildConfigOverrides({ configPath, language }));
  activeCliCfg = cfg;
  const handler = Object.hasOwn(COMMAND_HANDLERS, cmd) ? COMMAND_HANDLERS[cmd] : null;
  if (!handler) {
    throw new Error(`Unknown command: ${cmd}. Use: ${COMMAND_ORDER.join(" | ")}`);
  }
  emitConfigWarnings(cfg);

  if (cmd === "logs" && optBool(flags, "follow")) {
    const { followLogEntries, formatLogEntryLine } = await import("../src/logger.mjs");
    const { tail, level, component } = parseLogsFlags(flags);
    const asJson = optBool(flags, "json") || !Boolean(process.stdout.isTTY);
    const ac = new AbortController();
    const stop = () => ac.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      await followLogEntries(cfg, {
        tail,
        level,
        component,
        signal: ac.signal,
        onEntry: (entry) => {
          process.stdout.write(asJson ? `${JSON.stringify(entry)}\n` : `${formatLogEntryLine(entry)}\n`);
        },
      });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    return;
  }

  out(cmd, await handler({ cfg, positional, flags }), flags);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch(async (err) => {
    const message = err?.message || String(err);
    if (activeCliCfg && !(err && typeof err === "object" && loggedCliErrors.has(err))) {
      try {
        const { appendLogEntry } = await import("../src/logger.mjs");
        appendLogEntry(activeCliCfg, {
          level: "error",
          component: "cli",
          event: "cli.error",
          message,
          meta: { command: activeCliCmd || null },
        });
      } catch {
        // Never mask the original CLI error
      }
    }
    process.stderr.write(`agent-memory: ${message}\n`);
    process.exit(1);
  });
}
