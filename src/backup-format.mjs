import path from "node:path";

/**
 * Inspects any target result tree returned by `runTargetStep`, `injectTargets`,
 * `installTargetIntegrations`, or `uninstallTargetIntegrations` and returns
 * structured error records `{ target, path, message }`.
 *
 * Skipped targets (such as offline Alma settings `{ skipped: true, reason }`)
 * without an `.error` string are ignored.
 */
export function collectTargetErrors(resultTree, prefix = "") {
  const errors = [];
  const walk = (node, currentPrefix) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    if (typeof node.error === "string" && node.error.trim()) {
      errors.push({
        target: currentPrefix || null,
        path: typeof node.path === "string" && node.path ? node.path : null,
        message: node.error.trim(),
      });
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      if (key === "results" && !currentPrefix) {
        walk(val, "");
      } else {
        walk(val, currentPrefix ? `${currentPrefix}.${key}` : key);
      }
    }
  };
  walk(resultTree, prefix);
  return errors;
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatBackupTty(data) {
  if (data?.action === "run") {
    const s = data.snapshot || {};
    const lines = [
      "Backup complete",
      `  Snapshot: ${s.path || s.snapshotId || ""}`,
      `  Size: ${formatBytes(s.totalBytes)} (${s.fileCount ?? 0} file${s.fileCount === 1 ? "" : "s"})`,
      `  SQLite check: ${s.sqlite?.quickCheck || "skipped"}`,
      `  Git history: ${s.git?.present ? `bundled (${String(s.git.head || "").slice(0, 12)})` : "none"}`,
    ];
    if (Array.isArray(data.pruned) && data.pruned.length > 0) {
      lines.push(`  Pruned: ${data.pruned.length} old snapshot${data.pruned.length === 1 ? "" : "s"} (keep=${data.keep})`);
    }
    return `${lines.join("\n")}\n`;
  }

  if (data?.action === "list") {
    const snaps = Array.isArray(data.snapshots) ? data.snapshots : [];
    const lines = [`Backups in ${data.backupDir} (${snaps.length})`];
    if (snaps.length === 0) {
      lines.push("  (no snapshots found)");
    } else {
      for (const s of snaps) {
        const gitTag = s.hasGitBundle ? `git:${String(s.gitHead || "").slice(0, 7)}` : "no-git";
        lines.push(
          `  - ${s.id}  ${formatBytes(s.totalBytes)}  sqlite:${s.sqliteCheck}  ${gitTag}`,
        );
      }
    }
    if (data.preRestoreCount > 0) {
      lines.push(`  Pre-restore safety copies: ${data.preRestoreCount}`);
    }
    return `${lines.join("\n")}\n`;
  }

  // status
  const lines = [
    "Backup Status",
    `  Backup directory: ${data?.backupDir || ""}`,
    `  Snapshots: ${data?.snapshotCount ?? 0} (${formatBytes(data?.totalBytes)})`,
    `  Pre-restore copies: ${data?.preRestoreCount ?? 0}`,
    `  Retention (keep): ${data?.configuredKeep ?? "unlimited"}`,
  ];
  if (data?.latest) {
    lines.push(
      `  Latest snapshot: ${data.latest.id} (${formatBytes(data.latest.totalBytes)}, sqlite:${data.latest.sqliteCheck})`,
    );
  } else {
    lines.push("  Latest snapshot: none");
  }
  return `${lines.join("\n")}\n`;
}

export function formatRestoreTty(data) {
  if (data?.dryRun) {
    const lines = [
      "Restore preview (dry-run — no files modified)",
      `  Snapshot: ${data.snapshotDir || data.snapshotId}`,
      `  Manifest verified: ${data.manifestVerified ? "yes" : "no (--force)"}`,
      `  SQLite check: ${data.sqliteCheck || "skipped"}`,
      "  Planned changes:",
    ];
    const p = data.plan || {};
    const archiveSuffix = p.archiveSqlite?.compressed
      ? ` (from ${p.archiveSqlite.source || "archive.sqlite.zst"})`
      : "";
    lines.push(`    - archive.sqlite: ${p.archiveSqlite?.action || "none"}${archiveSuffix}`);
    lines.push(`    - memory/.git: ${p.memoryGit?.action || "none"}`);
    lines.push(`    - memory/MEMORY.md: ${p.memoryMd?.action || "none"}`);
    lines.push(`    - memory/INDEX.md: ${p.indexMd?.action || "none"}`);
    lines.push(`    - RECENT.md: ${p.recentMd?.action || "none"}`);
    lines.push(`    - state.json: ${p.stateJson?.action || "none"}`);
    if (Array.isArray(p.walSidecarsToClean) && p.walSidecarsToClean.length > 0) {
      lines.push(`    - remove stale sidecars: ${p.walSidecarsToClean.map((f) => path.basename(f)).join(", ")}`);
    }
    return `${lines.join("\n")}\n`;
  }

  const r = data?.restored || {};
  const lines = [
    "Restore complete",
    `  Snapshot: ${data?.snapshotDir || data?.snapshotId || ""}`,
    `  Pre-restore safety copy: ${data?.preRestore?.path || "none"}`,
    `  Archive database: ${r.archiveSqlite ? `restored (sqlite:${data?.sqliteCheck || "ok"})` : "unchanged"}`,
    `  Memory Git history: ${r.gitHistory ? `restored (${String(r.gitHead || "").slice(0, 12)})` : "none"}`,
  ];
  if (Array.isArray(data?.removedSidecars) && data.removedSidecars.length > 0) {
    lines.push(`  Removed WAL/SHM sidecars: ${data.removedSidecars.map((f) => path.basename(f)).join(", ")}`);
  }
  if (data?.inject) {
    const targetErrors = collectTargetErrors(data.inject.results ?? data.inject);
    if (targetErrors.length > 0) {
      lines.push("  Target refresh errors:");
      for (const err of targetErrors) {
        const targetLabel = err.target || "target";
        lines.push(`    - ${targetLabel}: error (${err.message})${err.path ? ` [${err.path}]` : ""}`);
      }
    } else {
      lines.push("  Targets refreshed.");
    }
  } else {
    lines.push("  Targets: skipped (--no-inject)");
  }
  return `${lines.join("\n")}\n`;
}
