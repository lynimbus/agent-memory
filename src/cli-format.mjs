function formatSignedDelta(n) {
  if (!Number.isFinite(n) || n === 0) return "0";
  return n > 0 ? `+${n}` : String(n);
}

export function formatTargetResultsTty(results) {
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

export function formatStatusTty(data) {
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

export function formatRollbackTty(data) {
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

export function formatHistoryTty(data) {
  if (!Array.isArray(data) || data.length === 0) {
    return "No memory history commits yet.\n";
  }
  const lines = [`Memory history (${data.length} commit${data.length === 1 ? "" : "s"})`];
  for (const c of data) {
    lines.push(`  ${c.shortHash || String(c.hash || "").slice(0, 7)}  ${c.date || ""}  ${c.subject || ""}`.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

export function formatSyncLikeTty(cmd, data) {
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

export function formatExplicitTty(cmd, data) {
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

export function formatTargetsCommandTty(cmd, data) {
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

export function formatConfigTty(data) {
  const lines = [
    "Agent Memory Effective Configuration",
    `  Config file: ${data.configPath} (${data.configLoaded ? "loaded" : "not found, using defaults"})`,
    `  Config dir:  ${data.configDir}`,
    `  Data dir:    ${data.dataDir}`,
    ...(data.language ? [`  Language:    ${data.language}`] : []),
    "",
    "API & Models:",
    `  Endpoint:          ${data.apiUrl}`,
    `  API key:           ${data.apiKeyConfigured ? `configured (${data.apiKeySource})` : "not configured (none)"}`,
    ...(data.apiKeyFile ? [`  API key file:      ${data.apiKeyFile}`] : []),
    `  Dreaming model:    ${data.dreaming?.model ?? "unset"} (lookback: ${data.dreaming?.lookbackHours ?? "?"}h)`,
    `  Recommender model: ${data.recommender?.model ?? "unset"} (mode: ${data.recommender?.mode ?? "?"}, language: ${data.recommender?.language ?? "en"})`,
    "",
    "Sources:",
    ...Object.entries(data.sources || {}).map(([name, src]) => {
      const label = `${name}:`.padEnd(12);
      const loc = src?.dbPath ?? src?.brainDir ?? "unset";
      return `  ${label} ${src?.enabled ? "enabled" : "disabled"} (${loc})`;
    }),
    "",
    "Targets:",
    ...Object.entries(data.targets || {}).map(([name, tgt]) => {
      const label = `${name}:`.padEnd(12);
      const loc =
        tgt?.memoryFile ??
        tgt?.agentsFile ??
        tgt?.claudeFile ??
        tgt?.geminiFile ??
        tgt?.mcpConfigPath ??
        tgt?.configPath ??
        tgt?.dir ??
        "unset";
      return `  ${label} ${tgt?.enabled ? "enabled" : "disabled"} (${loc})`;
    }),
  ];

  const excluded = data.privacy?.excludedProjects || [];
  lines.push(
    "",
    "Privacy:",
    `  stripPrivateTags: ${data.privacy?.stripPrivateTags !== false ? "true" : "false"}`,
    `  excludedProjects: ${excluded.length > 0 ? excluded.join(", ") : "(none)"}`,
  );

  if (Array.isArray(data.warnings) && data.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const w of data.warnings) {
      lines.push(`  - ${w.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatDoctorTty(report) {
  const lines = ["Agent Memory Doctor"];
  const tagMap = { pass: "PASS", warn: "WARN", fail: "FAIL" };

  for (const check of report.checks || []) {
    const tag = tagMap[check.status] || String(check.status || "INFO").toUpperCase();
    lines.push(`  [${tag}] ${check.id}: ${check.message}`);
    if (check.remediation && check.status !== "pass") {
      lines.push(`         Fix: ${check.remediation}`);
    }
  }

  const s = report.summary || { total: 0, pass: 0, warn: 0, fail: 0 };
  lines.push(
    "",
    `Summary: ${s.pass} passed, ${s.warn} warning${s.warn === 1 ? "" : "s"}, ${s.fail} failed (${s.total} total)`,
  );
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
