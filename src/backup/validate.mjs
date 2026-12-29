/**
 * Snapshot resolution, manifest/checksum verification, payload integrity checks,
 * dual-path file discovery, and restore plan construction.
 */

import fs from "node:fs";
import path from "node:path";

import { expandHome } from "../config.mjs";
import {
  BUNDLE_FILENAME,
  MANIFEST_FILENAME,
  SQLITE_SIDECAR_SUFFIXES,
  resolveBackupDir,
  scanSnapshots,
  sha256File,
  verifyGitBundle,
  verifySqliteIntegrity,
} from "./common.mjs";

function resolveSnapshotPath(cfg, snapshotRef) {
  const raw = String(snapshotRef ?? "").trim();
  if (!raw) {
    throw new Error("Missing <snapshot> argument. Run `agent-memory backup list` to see available snapshots.");
  }

  const expanded = expandHome(raw);
  const direct = path.resolve(expanded);
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
    return direct;
  }

  const defaultDir = resolveBackupDir(cfg, null);
  const byName = path.join(defaultDir, raw);
  if (fs.existsSync(byName) && fs.statSync(byName).isDirectory()) {
    return byName;
  }

  if (raw === "latest") {
    const snapshots = scanSnapshots(defaultDir).filter((s) => !s.preRestore);
    if (snapshots.length > 0) {
      return snapshots[0].path;
    }
    throw new Error(`No snapshots found in ${defaultDir}. Run \`agent-memory backup run\` first.`);
  }

  throw new Error(`Backup snapshot not found: ${raw} (checked ${direct} and ${byName})`);
}

function isSafeRelativePath(snapshotDir, relPath) {
  if (!relPath || path.isAbsolute(relPath)) return false;
  const resolved = path.resolve(snapshotDir, relPath);
  const root = path.resolve(snapshotDir);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

/**
 * Step 1: Parse manifest.json and verify relative path safety, byte size, and SHA-256 checksums.
 */
function verifyManifestAndChecksums(snapshotDir, { force = false } = {}) {
  const manifestPath = path.join(snapshotDir, MANIFEST_FILENAME);
  const warnings = [];

  if (!fs.existsSync(manifestPath)) {
    if (!force) {
      throw new Error(
        `Snapshot is missing ${MANIFEST_FILENAME}: ${snapshotDir}. Pass --force to restore a manifest-less backup directory.`,
      );
    }
    warnings.push(`Snapshot is missing ${MANIFEST_FILENAME}; proceeding due to --force.`);
    return { manifest: null, warnings };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid manifest.json in snapshot ${snapshotDir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || !manifest.files || typeof manifest.files !== "object") {
    throw new Error(`Malformed manifest.json in snapshot ${snapshotDir}: missing "files" map.`);
  }

  for (const [relPath, expected] of Object.entries(manifest.files)) {
    if (!isSafeRelativePath(snapshotDir, relPath)) {
      throw new Error(`Unsafe path in manifest.json: "${relPath}"`);
    }
    const absPath = path.join(snapshotDir, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Snapshot file missing: ${relPath}`);
    }
    const actual = sha256File(absPath);
    if (typeof expected?.size === "number" && actual.size !== expected.size) {
      throw new Error(`Size mismatch for ${relPath}: expected ${expected.size} bytes, got ${actual.size} bytes`);
    }
    if (typeof expected?.sha256 === "string" && actual.sha256 !== expected.sha256) {
      throw new Error(`Checksum mismatch for ${relPath}: expected ${expected.sha256}, got ${actual.sha256}`);
    }
  }

  return { manifest, warnings };
}

/**
 * Step 2: Verify binary snapshot payloads (archive.sqlite via PRAGMA quick_check and memory.bundle refs).
 */
function verifySnapshotPayloads(snapshotDir) {
  const archivePath = path.join(snapshotDir, "archive.sqlite");
  const hasArchive = fs.existsSync(archivePath);
  let sqliteCheck = { ok: true, status: "skipped", details: [] };
  if (hasArchive) {
    sqliteCheck = verifySqliteIntegrity(archivePath);
    if (!sqliteCheck.ok) {
      throw new Error(`Snapshot archive.sqlite failed PRAGMA quick_check: ${sqliteCheck.details.join("; ")}`);
    }
  }

  const bundlePath = path.join(snapshotDir, BUNDLE_FILENAME);
  const hasBundle = fs.existsSync(bundlePath);
  let bundleCheck = { ok: true, error: null, heads: [] };
  if (hasBundle) {
    bundleCheck = verifyGitBundle(bundlePath);
    if (!bundleCheck.ok) {
      throw new Error(`Snapshot memory.bundle failed verification: ${bundleCheck.error}`);
    }
  }

  return {
    archivePath: hasArchive ? archivePath : null,
    bundlePath: hasBundle ? bundlePath : null,
    sqliteCheck,
    bundleCheck,
  };
}

/**
 * Step 3: Discover Markdown and state files inside the snapshot.
 *
 * Dual-path layout compatibility: native snapshots place L0/L1 Markdown under `memory/`
 * (`memory/MEMORY.md`, `memory/INDEX.md`), while older or manually assembled flat backup
 * directories used with `--force` may place them directly at the snapshot root.
 */
function discoverSnapshotFiles(snapshotDir) {
  const memoryMdSrc = fs.existsSync(path.join(snapshotDir, "memory", "MEMORY.md"))
    ? path.join(snapshotDir, "memory", "MEMORY.md")
    : fs.existsSync(path.join(snapshotDir, "MEMORY.md"))
      ? path.join(snapshotDir, "MEMORY.md")
      : null;
  const indexMdSrc = fs.existsSync(path.join(snapshotDir, "memory", "INDEX.md"))
    ? path.join(snapshotDir, "memory", "INDEX.md")
    : fs.existsSync(path.join(snapshotDir, "INDEX.md"))
      ? path.join(snapshotDir, "INDEX.md")
      : null;
  const recentMdSrc = fs.existsSync(path.join(snapshotDir, "RECENT.md"))
    ? path.join(snapshotDir, "RECENT.md")
    : null;
  const stateJsonSrc = fs.existsSync(path.join(snapshotDir, "state.json"))
    ? path.join(snapshotDir, "state.json")
    : null;

  return { memoryMdSrc, indexMdSrc, recentMdSrc, stateJsonSrc };
}

/**
 * Step 4: Build the restore plan from validated payloads and discovered files.
 *
 * Asymmetric removal invariant:
 *   - Core durable assets (`archive.sqlite`, `memory.bundle`, `MEMORY.md`, `INDEX.md`) stay
 *     `action: "none"` when absent from a snapshot so partial backups never wipe live data/history.
 *   - Derived/ephemeral runtime state (`RECENT.md`, `state.json`) is marked `action: "remove"`
 *     when absent from a snapshot (and present live) so stale live cursors/recent excerpts do not
 *     diverge from the restored archive and memory point-in-time.
 */
function buildRestorePlan(cfg, payloads, files) {
  const { archivePath, bundlePath, bundleCheck } = payloads;
  const { memoryMdSrc, indexMdSrc, recentMdSrc, stateJsonSrc } = files;

  return {
    archiveSqlite: archivePath
      ? { action: fs.existsSync(cfg.archiveDbPath) ? "replace" : "create", size: fs.statSync(archivePath).size }
      : { action: "none" },
    memoryGit: bundlePath
      ? { action: fs.existsSync(path.join(cfg.repoDir, ".git")) ? "replace" : "create", heads: bundleCheck.heads.length }
      : { action: "none" },
    memoryMd: memoryMdSrc
      ? { action: fs.existsSync(cfg.memoryMdPath) ? "replace" : "create" }
      : { action: "none" },
    indexMd: indexMdSrc
      ? { action: fs.existsSync(cfg.indexMdPath) ? "replace" : "create" }
      : { action: "none" },
    recentMd: recentMdSrc
      ? { action: fs.existsSync(cfg.recentMdPath) ? "replace" : "create" }
      : fs.existsSync(cfg.recentMdPath)
        ? { action: "remove" }
        : { action: "none" },
    stateJson: stateJsonSrc
      ? { action: fs.existsSync(cfg.statePath) ? "replace" : "create" }
      : fs.existsSync(cfg.statePath)
        ? { action: "remove" }
        : { action: "none" },
    walSidecarsToClean: SQLITE_SIDECAR_SUFFIXES
      .map((s) => `${cfg.archiveDbPath}${s}`)
      .filter((p) => fs.existsSync(p)),
  };
}

/**
 * Validate a backup snapshot directory and produce a dry-run / execution restore plan.
 */
export function validateBackupSnapshot(cfg, snapshotRef, { force = false } = {}) {
  const snapshotDir = resolveSnapshotPath(cfg, snapshotRef);
  const { manifest, warnings } = verifyManifestAndChecksums(snapshotDir, { force });
  const payloads = verifySnapshotPayloads(snapshotDir);
  const files = discoverSnapshotFiles(snapshotDir);

  if (
    !payloads.archivePath &&
    !payloads.bundlePath &&
    !files.memoryMdSrc &&
    !files.indexMdSrc &&
    !files.recentMdSrc &&
    !files.stateJsonSrc
  ) {
    throw new Error(`Snapshot directory contains no restorable agent-memory files: ${snapshotDir}`);
  }

  const plan = buildRestorePlan(cfg, payloads, files);

  return {
    snapshotId: manifest?.snapshotId || path.basename(snapshotDir),
    snapshotDir,
    createdAt: manifest?.createdAt ?? null,
    manifestVerified: Boolean(manifest),
    sqliteCheck: payloads.sqliteCheck,
    bundleCheck: payloads.bundleCheck,
    warnings,
    sources: {
      archivePath: payloads.archivePath,
      bundlePath: payloads.bundlePath,
      memoryMdSrc: files.memoryMdSrc,
      indexMdSrc: files.indexMdSrc,
      recentMdSrc: files.recentMdSrc,
      stateJsonSrc: files.stateJsonSrc,
    },
    plan,
  };
}
