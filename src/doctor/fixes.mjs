/**
 * Opt-in safe remediation engine (`doctor --fix`).
 */

import fs from "node:fs";
import path from "node:path";

import { getTargetMode, isEnabled } from "../config.mjs";
import { rebuildArchiveFts } from "../store.mjs";
import { installTargetIntegrations, isTargetConfigDirDetected } from "../targets.mjs";
import { inspectLockFile, safeChmodSync } from "../utils.mjs";
import { inspectArchiveDb } from "./sqlite.mjs";
import { DOCTOR_TARGETS, runTargetMarkerCheck } from "./targets.mjs";

const DEFAULT_PI_EXT = path.resolve(import.meta.dirname, "../../extensions/pi-agent-memory.ts");

function fixMissingDataDir(cfg, applied, skipped) {
  if (!cfg.dataDir || fs.existsSync(cfg.dataDir)) return;
  try {
    fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    safeChmodSync(cfg.dataDir, 0o700);
    applied.push({
      id: "storage.dataDir",
      action: "create_data_dir",
      path: cfg.dataDir,
      message: `Created missing dataDir with mode 0700: ${cfg.dataDir}`,
    });
  } catch (err) {
    skipped.push({
      id: "storage.dataDir",
      action: "create_data_dir",
      path: cfg.dataDir,
      reason: err?.message || String(err),
      message: `Failed to create dataDir (${cfg.dataDir}): ${err?.message || err}`,
    });
  }
}

function fixStaleLocks(cfg, { killFn }, applied, skipped) {
  const lockSpecs = [
    { id: "storage.lock.main", label: "agent-memory.lock", lockPath: cfg.lockPath },
    { id: "storage.lock.dream", label: "dream.lock", lockPath: cfg.dreamLockPath },
  ];
  let hasActiveLock = false;

  for (const spec of lockSpecs) {
    const info = inspectLockFile(spec.lockPath, { killFn });
    if (!info.exists) continue;
    if (info.isStale) {
      try {
        fs.unlinkSync(spec.lockPath);
        applied.push({
          id: spec.id,
          action: "remove_stale_lock",
          path: spec.lockPath,
          message: `Removed stale lock file ${spec.label} (${spec.lockPath})`,
        });
      } catch (err) {
        hasActiveLock = true;
        skipped.push({
          id: spec.id,
          action: "remove_stale_lock",
          path: spec.lockPath,
          reason: err?.message || String(err),
          message: `Failed to remove stale lock file ${spec.label}: ${err?.message || err}`,
        });
      }
    } else {
      hasActiveLock = true;
      const reason = info.unreadable
        ? `lock file is unreadable (${info.error})`
        : `active lock held by PID ${info.pid ?? "unknown"}`;
      skipped.push({
        id: spec.id,
        action: "remove_stale_lock",
        path: spec.lockPath,
        reason,
        message: `Skipped ${spec.label}: ${reason}`,
      });
    }
  }

  return hasActiveLock;
}

function fixDriftedArchiveFts(cfg, { hasActiveLock }, applied, skipped) {
  if (!cfg.archiveDbPath || !fs.existsSync(cfg.archiveDbPath)) return;

  const archiveInfo = inspectArchiveDb(cfg.archiveDbPath);
  if (!archiveInfo.quickCheckOk) {
    skipped.push({
      id: "storage.archiveDb",
      action: "rebuild_fts5",
      path: cfg.archiveDbPath,
      reason: "PRAGMA quick_check failed",
      message: `Skipped FTS5 rebuild because archive.sqlite failed PRAGMA quick_check: ${archiveInfo.check.message}`,
    });
    return;
  }

  if (!archiveInfo.hasCoreTables || !archiveInfo.ftsDrifted) return;

  if (hasActiveLock) {
    skipped.push({
      id: "storage.archiveDb",
      action: "rebuild_fts5",
      path: cfg.archiveDbPath,
      reason: "active lock held",
      message: "Skipped FTS5 rebuild because an active lock file is held",
    });
    return;
  }

  try {
    const rebuilt = rebuildArchiveFts(cfg.archiveDbPath);
    applied.push({
      id: "storage.archiveDb",
      action: "rebuild_fts5",
      path: cfg.archiveDbPath,
      message: `Rebuilt FTS5 indexes (${rebuilt.messagesCount} messages, ${rebuilt.explicitMemoriesCount} active explicit memories)`,
    });
  } catch (err) {
    skipped.push({
      id: "storage.archiveDb",
      action: "rebuild_fts5",
      path: cfg.archiveDbPath,
      reason: err?.message || String(err),
      message: `Failed to rebuild FTS5 indexes: ${err?.message || err}`,
    });
  }
}

async function fixEnabledTargets(cfg, { fetchImpl, piExtensionSrc }, applied, skipped) {
  const targetsToInstall = [];

  for (const def of DOCTOR_TARGETS) {
    const targetCfg = cfg.targets?.[def.name];
    if (!isEnabled(targetCfg, false)) continue;

    const primary = def.getPrimaryCheck(targetCfg);
    const marker = runTargetMarkerCheck(def, targetCfg);

    if (primary.status === "fail") {
      skipped.push({
        id: primary.id,
        action: "install_target",
        target: def.name,
        path: primary.path,
        reason: "corrupt or unreadable target config",
        message: `Skipped ${def.name} repair to avoid overwriting corrupt/unreadable config: ${primary.message}`,
      });
      continue;
    }

    if (marker && marker.status === "fail") {
      skipped.push({
        id: marker.id,
        action: "install_target",
        target: def.name,
        path: marker.path,
        reason: "corrupt or unreadable marker file",
        message: `Skipped ${def.name} repair because marker file is corrupt/unreadable: ${marker.message}`,
      });
      continue;
    }

    if (primary.status === "warn") {
      if (getTargetMode(targetCfg, false) === "auto" && !isTargetConfigDirDetected(cfg, def.name)) {
        skipped.push({
          id: primary.id,
          action: "install_target",
          target: def.name,
          path: primary.path,
          reason: "auto-mode target directory does not exist",
          message: `Skipped ${def.name} repair because auto-mode target directory does not exist`,
        });
        continue;
      }
      targetsToInstall.push(def);
    }
  }

  if (targetsToInstall.length === 0) return;

  const res = await installTargetIntegrations(cfg, {
    targets: targetsToInstall.map((d) => d.name),
    piExtensionSrc,
    fetchImpl,
  });

  for (const def of targetsToInstall) {
    const step = res?.[def.resultKey];
    const checkId = def.primaryCheckId;
    if (step?.error) {
      skipped.push({
        id: checkId,
        action: "install_target",
        target: def.name,
        path: step.path,
        reason: step.error,
        message: `Failed to repair ${def.name}: ${step.error}`,
      });
    } else if (step?.changed) {
      applied.push({
        id: checkId,
        action: "install_target",
        target: def.name,
        path: step.path,
        message: `Installed missing ${def.name} integration (${step.path})`,
      });
    }
  }
}

export async function applyDoctorFixes(
  cfg,
  { killFn = process.kill, fetchImpl = fetch, piExtensionSrc = DEFAULT_PI_EXT } = {},
) {
  const applied = [];
  const skipped = [];

  // 1. Create missing dataDir with mode 0o700
  fixMissingDataDir(cfg, applied, skipped);

  // 2. Remove stale lock files where isStale is true (never remove active locks)
  const hasActiveLock = fixStaleLocks(cfg, { killFn }, applied, skipped);

  // 3. Rebuild drifted FTS5 indexes when PRAGMA quick_check passes and no active lock is held
  fixDriftedArchiveFts(cfg, { hasActiveLock }, applied, skipped);

  // 4. Repair enabled targets missing MCP or Pi extension registrations,
  //    skipping targets with syntactically corrupt JSON, TOML, or marker files.
  await fixEnabledTargets(cfg, { fetchImpl, piExtensionSrc }, applied, skipped);

  return { applied, skipped };
}
