/**
 * Lock-coordinated backup restore: pre-restore safety snapshot, atomic SQLite replacement,
 * two-phase memory/ directory swap, optional state synchronization, and target refresh.
 */

import fs from "node:fs";
import path from "node:path";

import { getHeadCommit } from "../dreaming.mjs";
import { injectTargets } from "../targets.mjs";
import { safeChmodSync, withLock } from "../utils.mjs";
import {
  SQLITE_SIDECAR_SUFFIXES,
  atomicCopyPrivateFile,
  copyPrivateFile,
  createTempSuffix,
  ensurePrivateDir,
  resolveBackupDir,
  runGit,
  verifySqliteIntegrity,
} from "./common.mjs";
import { captureSnapshot } from "./snapshot.mjs";
import { validateBackupSnapshot } from "./validate.mjs";

function removeWalSidecars(archiveDbPath) {
  const removed = [];
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecar = `${archiveDbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.rmSync(sidecar, { force: true });
      removed.push(sidecar);
    }
  }
  return removed;
}

function stageMemoryDirectory(stageDir, { bundlePath, memoryMdSrc, indexMdSrc }) {
  if (bundlePath) {
    runGit(["clone", "--quiet", bundlePath, stageDir]);
    try {
      runGit(["-C", stageDir, "remote", "remove", "origin"]);
    } catch {
      // Ignore if origin was not created
    }
    runGit(["-C", stageDir, "config", "user.name", "agent-memory"]);
    runGit(["-C", stageDir, "config", "user.email", "agent-memory@local"]);
  } else {
    ensurePrivateDir(stageDir);
  }

  if (memoryMdSrc) {
    copyPrivateFile(memoryMdSrc, path.join(stageDir, "MEMORY.md"));
  } else if (fs.existsSync(path.join(stageDir, "MEMORY.md"))) {
    safeChmodSync(path.join(stageDir, "MEMORY.md"), 0o600);
  }

  if (indexMdSrc) {
    copyPrivateFile(indexMdSrc, path.join(stageDir, "INDEX.md"));
  } else if (fs.existsSync(path.join(stageDir, "INDEX.md"))) {
    safeChmodSync(path.join(stageDir, "INDEX.md"), 0o600);
  }

  safeChmodSync(stageDir, 0o700);
  const gitDir = path.join(stageDir, ".git");
  if (fs.existsSync(gitDir)) {
    safeChmodSync(gitDir, 0o700);
  }
}

function swapDirectoryAtomic(stageDir, targetDir, backupOldDir) {
  const hadOld = fs.existsSync(targetDir);
  if (hadOld) {
    fs.renameSync(targetDir, backupOldDir);
  }
  try {
    fs.renameSync(stageDir, targetDir);
  } catch (swapErr) {
    if (hadOld && fs.existsSync(backupOldDir) && !fs.existsSync(targetDir)) {
      try { fs.renameSync(backupOldDir, targetDir); } catch {}
    }
    throw swapErr;
  }
  if (hadOld) {
    try { fs.rmSync(backupOldDir, { recursive: true, force: true }); } catch {}
  }
}

function restoreMemoryDirectory(cfg, sources) {
  const { bundlePath, memoryMdSrc, indexMdSrc } = sources;
  if (!bundlePath && !memoryMdSrc && !indexMdSrc) {
    return { restored: false, gitRestored: false, head: getHeadCommit(cfg.repoDir) };
  }

  ensurePrivateDir(cfg.dataDir);
  const suffix = createTempSuffix();
  const stageDir = path.join(cfg.dataDir, `.memory-restore-${suffix}`);
  const backupOldDir = path.join(cfg.dataDir, `.memory-old-${suffix}`);

  try {
    stageMemoryDirectory(stageDir, sources);
    swapDirectoryAtomic(stageDir, cfg.repoDir, backupOldDir);
    return {
      restored: true,
      gitRestored: Boolean(bundlePath),
      head: getHeadCommit(cfg.repoDir),
    };
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function restoreSqliteArchive(cfg, archivePath) {
  if (!archivePath) {
    return { archiveRestored: false, removedSidecars: [] };
  }
  atomicCopyPrivateFile(archivePath, cfg.archiveDbPath);
  const removedSidecars = removeWalSidecars(cfg.archiveDbPath);
  safeChmodSync(cfg.archiveDbPath, 0o600);
  const postCheck = verifySqliteIntegrity(cfg.archiveDbPath);
  if (!postCheck.ok) {
    throw new Error(`Restored archive.sqlite failed post-swap PRAGMA quick_check: ${postCheck.details.join("; ")}`);
  }
  return { archiveRestored: true, removedSidecars };
}

/**
 * Sync optional runtime state files (RECENT.md / state.json).
 * Mirrors buildRestorePlan's asymmetric removal invariant: when absent from the snapshot,
 * remove any stale live copy so runtime cursors and recent-message excerpts cannot diverge
 * from the restored archive.sqlite / memory/ state.
 */
function syncOptionalStateFile(srcPath, destPath) {
  if (srcPath) {
    atomicCopyPrivateFile(srcPath, destPath);
    return true;
  }
  if (fs.existsSync(destPath)) {
    fs.rmSync(destPath, { force: true });
  }
  return false;
}

/**
 * Execute live file swaps while holding dream.lock and agent-memory.lock.
 *
 * Partial-failure boundary & recovery contract:
 *   1. A byte-for-byte `preRestore` safety copy is captured BEFORE any live file is modified.
 *   2. `archive.sqlite` is atomically replaced and verified BEFORE `restoreMemoryDirectory` swaps
 *      `memory/` and before `RECENT.md` / `state.json` are synced.
 *   3. Because SQLite and directory swaps are separate filesystem operations, a failure after
 *      `archive.sqlite` replacement can leave live state partially updated. Recovery relies on
 *      restoring from the recorded `preRestore` safety snapshot rather than attempting an
 *      in-process multi-step rollback.
 */
function executeRestoreLocked(cfg, validated, { force, noInject, now }) {
  ensurePrivateDir(cfg.dataDir);

  const preRestoreDir = resolveBackupDir(cfg, null);
  const preRestore = captureSnapshot(cfg, {
    backupDir: preRestoreDir,
    preRestore: true,
    now,
  });

  const { archivePath, recentMdSrc, stateJsonSrc } = validated.sources;

  const { archiveRestored, removedSidecars } = restoreSqliteArchive(cfg, archivePath);
  const memoryResult = restoreMemoryDirectory(cfg, validated.sources);
  const recentRestored = syncOptionalStateFile(recentMdSrc, cfg.recentMdPath);
  const stateRestored = syncOptionalStateFile(stateJsonSrc, cfg.statePath);
  const inject = noInject ? null : injectTargets(cfg, { force });

  return {
    dryRun: false,
    snapshotId: validated.snapshotId,
    snapshotDir: validated.snapshotDir,
    createdAt: validated.createdAt,
    manifestVerified: validated.manifestVerified,
    sqliteCheck: validated.sqliteCheck.status,
    warnings: validated.warnings,
    preRestore: {
      snapshotId: preRestore.snapshotId,
      path: preRestore.path,
      totalBytes: preRestore.totalBytes,
    },
    restored: {
      archiveSqlite: archiveRestored,
      memory: memoryResult.restored,
      gitHistory: memoryResult.gitRestored,
      gitHead: memoryResult.head,
      recentMd: recentRestored,
      stateJson: stateRestored,
    },
    removedSidecars,
    inject,
  };
}

export async function restoreBackup(
  cfg,
  snapshotRef,
  { dryRun = false, force = false, noInject = false, now = new Date() } = {},
) {
  // Phase 1: Validate snapshot before acquiring locks or touching live files.
  const validated = validateBackupSnapshot(cfg, snapshotRef, { force });

  if (dryRun) {
    const injectPreview = noInject ? null : injectTargets(cfg, { dryRun: true, force });
    return {
      dryRun: true,
      snapshotId: validated.snapshotId,
      snapshotDir: validated.snapshotDir,
      createdAt: validated.createdAt,
      manifestVerified: validated.manifestVerified,
      sqliteCheck: validated.sqliteCheck.status,
      warnings: validated.warnings,
      plan: validated.plan,
      inject: injectPreview,
    };
  }

  // Phase 2: Acquire both dream.lock and agent-memory.lock (matching runDreamCommand lock order).
  return await withLock(cfg.dreamLockPath, async () => {
    return await withLock(cfg.lockPath, () => {
      return executeRestoreLocked(cfg, validated, { force, noInject, now });
    });
  });
}
