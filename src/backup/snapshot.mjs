/**
 * Snapshot capture, retention pruning, listing, and status reporting.
 *
 * Existing JSON output contract (preserved for CLI `--json` and `src/backup-format.mjs`):
 *   - `backup run`:    `snapshot.snapshotId`, `snapshot.sqlite.quickCheck`, `snapshot.git.present`, `keep`
 *   - `backup list`:   `count`, `snapshots[].id`, `snapshots[].sqliteCheck`, `snapshots[].hasGitBundle`
 *   - `backup status`: `snapshotCount`, `configuredKeep`, `latest.id`, `latest.sqliteCheck`
 *   - `restore`:       `snapshotId`, `sqliteCheck`, `restored.gitHistory`
 * Do not rename these fields without a coordinated CLI contract migration.
 */

import fs from "node:fs";
import path from "node:path";

import { atomicWriteText, safeChmodSync } from "../utils.mjs";
import {
  BUNDLE_FILENAME,
  MANIFEST_FILENAME,
  MANIFEST_VERSION,
  PRE_RESTORE_SUFFIX,
  SQLITE_SIDECAR_SUFFIXES,
  copyPrivateFile,
  createGitBundle,
  createTempSuffix,
  ensurePrivateDir,
  formatTimestampId,
  hasGitCommits,
  resolveBackupDir,
  scanSnapshots,
  sha256File,
  snapshotSqliteDatabase,
  uniqueSnapshotId,
  validateKeepValue,
  verifyGitBundle,
} from "./common.mjs";

function captureSqliteArchive(cfg, stageDir, recordFile, preRestore) {
  if (!cfg.archiveDbPath || !fs.existsSync(cfg.archiveDbPath)) {
    return { present: false, quickCheck: "skipped", size: 0 };
  }

  const destDb = path.join(stageDir, "archive.sqlite");
  if (preRestore) {
    // Preserve exact byte-for-byte pre-restore state (including WAL/SHM sidecars)
    // without opening a potentially corrupted live DB or altering its sidecars.
    copyPrivateFile(cfg.archiveDbPath, destDb);
    const stat = recordFile("archive.sqlite");
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecar = `${cfg.archiveDbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        const rel = `archive.sqlite${suffix}`;
        copyPrivateFile(sidecar, path.join(stageDir, rel));
        recordFile(rel);
      }
    }
    return {
      present: true,
      quickCheck: "pre-restore-raw-copy",
      size: stat.size,
    };
  }

  snapshotSqliteDatabase(cfg.archiveDbPath, destDb);
  const stat = recordFile("archive.sqlite");
  return { present: true, quickCheck: "ok", size: stat.size };
}

function captureMarkdownFiles(cfg, stageDir, recordFile) {
  if (cfg.memoryMdPath && fs.existsSync(cfg.memoryMdPath)) {
    copyPrivateFile(cfg.memoryMdPath, path.join(stageDir, "memory", "MEMORY.md"));
    recordFile("memory/MEMORY.md");
  }
  if (cfg.indexMdPath && fs.existsSync(cfg.indexMdPath)) {
    copyPrivateFile(cfg.indexMdPath, path.join(stageDir, "memory", "INDEX.md"));
    recordFile("memory/INDEX.md");
  }
}

function captureGitBundle(cfg, stageDir, recordFile, preRestore) {
  if (!cfg.repoDir || !hasGitCommits(cfg.repoDir)) {
    return { present: false, bundle: null, head: null };
  }

  const bundlePath = path.join(stageDir, BUNDLE_FILENAME);
  try {
    const head = createGitBundle(cfg.repoDir, bundlePath);
    const verify = verifyGitBundle(bundlePath);
    if (!verify.ok) {
      throw new Error(`Created memory.bundle failed verification: ${verify.error}`);
    }
    recordFile(BUNDLE_FILENAME);
    return { present: true, bundle: BUNDLE_FILENAME, head };
  } catch (err) {
    if (!preRestore) throw err;
    // During pre-restore safety copy, do not abort if live .git is damaged
    try { fs.rmSync(bundlePath, { force: true }); } catch {}
    return {
      present: false,
      bundle: null,
      head: null,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

function captureStateFiles(cfg, stageDir, recordFile) {
  if (cfg.recentMdPath && fs.existsSync(cfg.recentMdPath)) {
    copyPrivateFile(cfg.recentMdPath, path.join(stageDir, "RECENT.md"));
    recordFile("RECENT.md");
  }
  if (cfg.statePath && fs.existsSync(cfg.statePath)) {
    copyPrivateFile(cfg.statePath, path.join(stageDir, "state.json"));
    recordFile("state.json");
  }
}

function publishSnapshotManifest(stageDir, finalDir, manifest) {
  const manifestPath = path.join(stageDir, MANIFEST_FILENAME);
  atomicWriteText(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  });

  // Atomically publish staged snapshot
  fs.renameSync(stageDir, finalDir);
  safeChmodSync(finalDir, 0o700);
  if (fs.existsSync(path.join(finalDir, "memory"))) {
    safeChmodSync(path.join(finalDir, "memory"), 0o700);
  }
}

/**
 * Capture a snapshot of cfg.dataDir into backupDir.
 * When `preRestore` is true, tolerates a corrupted live SQLite database by falling back to raw copy.
 */
export function captureSnapshot(cfg, { backupDir, preRestore = false, now = new Date() } = {}) {
  ensurePrivateDir(backupDir);
  const baseId = preRestore
    ? `${formatTimestampId(now)}${PRE_RESTORE_SUFFIX}`
    : formatTimestampId(now);
  const snapshotId = uniqueSnapshotId(backupDir, baseId);
  const finalDir = path.join(backupDir, snapshotId);
  const stageDir = path.join(backupDir, `.tmp-${snapshotId}-${createTempSuffix()}`);

  ensurePrivateDir(stageDir);
  const files = {};
  let totalBytes = 0;

  const recordFile = (relPath) => {
    const absPath = path.join(stageDir, relPath);
    safeChmodSync(absPath, 0o600);
    const meta = sha256File(absPath);
    files[relPath] = meta;
    totalBytes += meta.size;
    return meta;
  };

  try {
    const sqliteMeta = captureSqliteArchive(cfg, stageDir, recordFile, preRestore);
    captureMarkdownFiles(cfg, stageDir, recordFile);
    const gitMeta = captureGitBundle(cfg, stageDir, recordFile, preRestore);
    captureStateFiles(cfg, stageDir, recordFile);

    const createdAt = now.toISOString();
    const manifest = {
      version: MANIFEST_VERSION,
      snapshotId,
      createdAt,
      ...(preRestore ? { preRestore: true } : {}),
      sourceDataDir: cfg.dataDir,
      sqlite: sqliteMeta,
      git: gitMeta,
      files,
      totalBytes,
    };
    publishSnapshotManifest(stageDir, finalDir, manifest);

    return {
      snapshotId,
      path: finalDir,
      createdAt,
      preRestore,
      sqlite: sqliteMeta,
      git: gitMeta,
      files,
      fileCount: Object.keys(files).length,
      totalBytes,
    };
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

export function pruneOldSnapshots(backupDir, keep) {
  const retention = validateKeepValue(keep);
  if (retention === null) return [];
  const normalSnapshots = scanSnapshots(backupDir).filter((s) => !s.preRestore);
  if (normalSnapshots.length <= retention) return [];
  const toRemove = normalSnapshots.slice(retention);
  const pruned = [];
  for (const snap of toRemove) {
    fs.rmSync(snap.path, { recursive: true, force: true });
    pruned.push({ id: snap.id, path: snap.path, createdAt: snap.createdAt });
  }
  return pruned;
}

export function runBackup(cfg, { outDir = null, keep = null, now = new Date() } = {}) {
  const backupDir = resolveBackupDir(cfg, outDir);
  const effectiveKeep = keep !== null && keep !== undefined ? keep : (cfg?.backup?.keep ?? null);
  const retention = validateKeepValue(effectiveKeep);

  const snapshot = captureSnapshot(cfg, { backupDir, preRestore: false, now });
  const pruned = retention !== null ? pruneOldSnapshots(backupDir, retention) : [];

  return {
    action: "run",
    backupDir,
    snapshot,
    keep: retention,
    pruned,
  };
}

export function listBackups(cfg, { outDir = null } = {}) {
  const backupDir = resolveBackupDir(cfg, outDir);
  const all = scanSnapshots(backupDir);
  const snapshots = all.filter((s) => !s.preRestore);
  const preRestoreCopies = all.filter((s) => s.preRestore);
  return {
    action: "list",
    backupDir,
    exists: fs.existsSync(backupDir),
    count: snapshots.length,
    preRestoreCount: preRestoreCopies.length,
    snapshots,
    preRestoreCopies,
  };
}

export function getBackupStatus(cfg, { outDir = null } = {}) {
  const backupDir = resolveBackupDir(cfg, outDir);
  const all = scanSnapshots(backupDir);
  const snapshots = all.filter((s) => !s.preRestore);
  const preRestoreCopies = all.filter((s) => s.preRestore);
  const totalBytes = snapshots.reduce((sum, s) => sum + (s.totalBytes || 0), 0);
  const latest = snapshots[0] ?? null;
  const latestPreRestore = preRestoreCopies[0] ?? null;

  return {
    action: "status",
    backupDir,
    exists: fs.existsSync(backupDir),
    configuredKeep: cfg?.backup?.keep ?? null,
    snapshotCount: snapshots.length,
    preRestoreCount: preRestoreCopies.length,
    totalBytes,
    latest,
    latestPreRestore,
  };
}
