/**
 * Native crash-safe local backup and restore for agent-memory.
 * Uses built-in node:sqlite (DatabaseSync) and the git CLI with zero external npm dependencies.
 *
 * Snapshot layout (<backupsDir>/<snapshotId>/):
 *   - archive.sqlite       (created via VACUUM INTO and verified with PRAGMA quick_check)
 *   - memory/MEMORY.md     (when present)
 *   - memory/INDEX.md      (when present)
 *   - memory.bundle        (Git bundle of memory/.git when commits exist)
 *   - RECENT.md            (when present)
 *   - state.json           (when present)
 *   - manifest.json        (metadata, timestamps, SHA-256 checksums, byte sizes)
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

import { expandHome } from "./config.mjs";
import { getHeadCommit } from "./dreaming.mjs";
import { injectTargets } from "./targets.mjs";
import { atomicWriteText, safeChmodSync, withLock } from "./utils.mjs";

const MANIFEST_VERSION = 1;
const MANIFEST_FILENAME = "manifest.json";
const ARCHIVE_FILENAME = "archive.sqlite";
const ARCHIVE_ZST_FILENAME = "archive.sqlite.zst";
const LIFELOG_FILENAME = "lifelog.sqlite";
const LIFELOG_ZST_FILENAME = "lifelog.sqlite.zst";
const BUNDLE_FILENAME = "memory.bundle";
const PRE_RESTORE_SUFFIX = "-pre-restore";
const IO_CHUNK_BYTES = 64 * 1024;

function formatTimestampId(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function uniqueSnapshotId(baseDir, baseId) {
  let candidate = baseId;
  let counter = 1;
  while (fs.existsSync(path.join(baseDir, candidate))) {
    candidate = `${baseId}-${counter}`;
    counter += 1;
  }
  return candidate;
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(IO_CHUNK_BYTES);
  const fd = fs.openSync(filePath, "r");
  let size = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      size += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    sha256: hash.digest("hex"),
    size,
  };
}

function copyFileChunkedAndHash(srcPath, destPath) {
  const hash = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(IO_CHUNK_BYTES);
  let srcFd = null;
  let destFd = null;
  let size = 0;
  assertRegularSourceFile(srcPath);
  try {
    srcFd = fs.openSync(srcPath, "r");
    destFd = fs.openSync(destPath, "wx", 0o600);
    while (true) {
      const bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const bytesWritten = fs.writeSync(destFd, buf, offset, bytesRead - offset);
        if (bytesWritten === 0) {
          throw new Error(`Short write while staging ${destPath}`);
        }
        offset += bytesWritten;
      }
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      size += bytesRead;
    }
    fs.fsyncSync(destFd);
  } finally {
    if (destFd !== null) {
      try { fs.closeSync(destFd); } catch {}
    }
    if (srcFd !== null) {
      try { fs.closeSync(srcFd); } catch {}
    }
  }
  safeChmodSync(destPath, 0o600);
  return {
    sha256: hash.digest("hex"),
    size,
  };
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  safeChmodSync(dirPath, 0o700);
}

function assertRegularSourceFile(srcPath) {
  const st = fs.lstatSync(srcPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to copy non-regular or symlink file: ${srcPath}`);
  }
}

function copyPrivateFile(srcPath, destPath) {
  assertRegularSourceFile(srcPath);
  ensurePrivateDir(path.dirname(destPath));
  fs.copyFileSync(srcPath, destPath);
  safeChmodSync(destPath, 0o600);
}

function atomicCopyPrivateFile(srcPath, destPath) {
  assertRegularSourceFile(srcPath);
  ensurePrivateDir(path.dirname(destPath));
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    safeChmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, destPath);
    safeChmodSync(destPath, 0o600);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function escapeSqliteString(str) {
  return String(str).replace(/'/g, "''");
}

/**
 * Snapshot a SQLite database using VACUUM INTO and verify with PRAGMA quick_check.
 */
export function snapshotSqliteDatabase(srcDbPath, destDbPath) {
  ensurePrivateDir(path.dirname(destDbPath));
  if (fs.existsSync(destDbPath)) {
    fs.rmSync(destDbPath, { force: true });
  }
  const srcDb = new DatabaseSync(srcDbPath, { timeout: 10_000 });
  try {
    srcDb.exec("PRAGMA busy_timeout = 10000;");
    srcDb.exec(`VACUUM INTO '${escapeSqliteString(destDbPath)}';`);
  } finally {
    try { srcDb.close(); } catch {}
  }
  safeChmodSync(destDbPath, 0o600);
  const check = verifySqliteIntegrity(destDbPath);
  if (!check.ok) {
    try { fs.rmSync(destDbPath, { force: true }); } catch {}
    throw new Error(`SQLite snapshot failed PRAGMA quick_check: ${check.details.join("; ")}`);
  }
  return check;
}

/**
 * Decompress a zstd-compressed SQLite archive into a private temporary file (0o700 dir, 0o600 file).
 * Callers must invoke `cleanup()` in a `finally` block.
 */
function decompressZstArchive(zstPath) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error(
      "Cannot decompress archive.sqlite.zst: current Node.js runtime does not support node:zlib zstd decompression.",
    );
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-restore-"));
  const tmpArchivePath = path.join(tmpDir, ARCHIVE_FILENAME);
  const cleanup = () => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  };

  try {
    safeChmodSync(tmpDir, 0o700);
    const compressed = fs.readFileSync(zstPath);
    let decompressed;
    try {
      decompressed = zlib.zstdDecompressSync(compressed);
    } catch (err) {
      throw new Error(
        `Failed to decompress ${ARCHIVE_ZST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    fs.writeFileSync(tmpArchivePath, decompressed, { mode: 0o600 });
    safeChmodSync(tmpArchivePath, 0o600);
    return {
      tmpDir,
      archivePath: tmpArchivePath,
      size: decompressed.length,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Run PRAGMA quick_check on a SQLite database in read-only mode.
 */
export function verifySqliteIntegrity(dbPath) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    const rows = db.prepare("PRAGMA quick_check;").all();
    const details = rows.map((row) => String(Object.values(row)[0] ?? ""));
    const ok = details.length === 1 && details[0].toLowerCase() === "ok";
    return { ok, status: ok ? "ok" : "failed", details };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: "failed", details: [msg] };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function runGit(args, { cwd } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasGitCommits(repoDir) {
  if (!repoDir || !fs.existsSync(path.join(repoDir, ".git"))) return false;
  try {
    runGit(["-C", repoDir, "rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function createGitBundle(repoDir, bundlePath) {
  ensurePrivateDir(path.dirname(bundlePath));
  if (fs.existsSync(bundlePath)) {
    fs.rmSync(bundlePath, { force: true });
  }
  runGit(["-C", repoDir, "bundle", "create", bundlePath, "HEAD", "--all"]);
  safeChmodSync(bundlePath, 0o600);
  return getHeadCommit(repoDir);
}

function verifyGitBundle(bundlePath) {
  try {
    const out = runGit(["bundle", "list-heads", bundlePath]);
    const heads = out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (heads.length === 0) {
      return { ok: false, error: "Git bundle contains no refs", heads: [] };
    }
    return { ok: true, error: null, heads };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      heads: [],
    };
  }
}

export function resolveBackupDir(cfg, outDir = null) {
  if (outDir && String(outDir).trim()) {
    return path.resolve(expandHome(String(outDir).trim()));
  }
  if (cfg?.backupsDir) {
    return path.resolve(expandHome(cfg.backupsDir));
  }
  if (cfg?.backup?.dir) {
    return path.resolve(expandHome(cfg.backup.dir));
  }
  return path.join(cfg.dataDir, "backups");
}

function validateKeepValue(keep) {
  if (keep === null || keep === undefined) return null;
  const n = Number(keep);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid --keep value "${keep}": must be an integer >= 1.`);
  }
  return n;
}

function readManifestSafe(snapshotDir) {
  const manifestPath = path.join(snapshotDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isPreRestoreSnapshot(snapshotId, manifest) {
  return Boolean(manifest?.preRestore) || String(snapshotId).endsWith(PRE_RESTORE_SUFFIX);
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function scanSnapshots(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  const entries = fs.readdirSync(backupDir, { withFileTypes: true });
  const snapshots = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".tmp-")) continue;
    const fullPath = path.join(backupDir, entry.name);
    const manifest = readManifestSafe(fullPath);
    if (!manifest) continue;
    const createdAt = typeof manifest.createdAt === "string" ? manifest.createdAt : null;
    const createdAtMs = createdAt ? Date.parse(createdAt) : Number.NaN;
    const preRestore = isPreRestoreSnapshot(entry.name, manifest);
    snapshots.push({
      id: manifest.snapshotId || entry.name,
      name: entry.name,
      path: fullPath,
      createdAt,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : fs.statSync(fullPath).mtimeMs,
      preRestore,
      totalBytes: typeof manifest.totalBytes === "number" ? manifest.totalBytes : 0,
      fileCount: manifest.files && typeof manifest.files === "object" ? Object.keys(manifest.files).length : 0,
      sqliteCheck: manifest.sqlite?.quickCheck ?? (manifest.sqlite?.present ? "unknown" : "skipped"),
      hasSqlite: Boolean(manifest.sqlite?.present),
      hasGitBundle: Boolean(manifest.git?.present),
      gitHead: manifest.git?.head ?? null,
    });
  }
  snapshots.sort((a, b) => {
    if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
    return b.name.localeCompare(a.name);
  });
  return snapshots;
}

function pruneOldSnapshots(backupDir, keep) {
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

/**
 * Capture a snapshot of cfg.dataDir into backupDir.
 * When `preRestore` is true, tolerates a corrupted live SQLite database by falling back to raw copy.
 */
function captureSnapshot(cfg, { backupDir, preRestore = false, now = new Date() } = {}) {
  ensurePrivateDir(backupDir);
  const baseId = preRestore
    ? `${formatTimestampId(now)}${PRE_RESTORE_SUFFIX}`
    : formatTimestampId(now);
  const snapshotId = uniqueSnapshotId(backupDir, baseId);
  const finalDir = path.join(backupDir, snapshotId);
  const stageDir = path.join(
    backupDir,
    `.tmp-${snapshotId}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
  );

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
    // 1. SQLite archive
    let sqliteMeta = { present: false, quickCheck: "skipped", size: 0 };
    if (cfg.archiveDbPath && fs.existsSync(cfg.archiveDbPath)) {
      const destDb = path.join(stageDir, "archive.sqlite");
      if (preRestore) {
        // Preserve exact byte-for-byte pre-restore state (including WAL/SHM sidecars)
        // without opening a potentially corrupted live DB or altering its sidecars.
        copyPrivateFile(cfg.archiveDbPath, destDb);
        const stat = recordFile("archive.sqlite");
        for (const suffix of ["-wal", "-shm"]) {
          const sidecar = `${cfg.archiveDbPath}${suffix}`;
          if (fs.existsSync(sidecar)) {
            const rel = `archive.sqlite${suffix}`;
            copyPrivateFile(sidecar, path.join(stageDir, rel));
            recordFile(rel);
          }
        }
        sqliteMeta = {
          present: true,
          quickCheck: "pre-restore-raw-copy",
          size: stat.size,
        };
      } else {
        snapshotSqliteDatabase(cfg.archiveDbPath, destDb);
        const stat = recordFile("archive.sqlite");
        sqliteMeta = { present: true, quickCheck: "ok", size: stat.size };
      }
    }

    // 1b. Optional lifelog.sqlite (isolated personal lifelog; credentials are never in dataDir)
    let lifelogMeta = { present: false, quickCheck: "skipped", size: 0 };
    const shouldBackupLifelog = preRestore || cfg.lifelog?.backup !== false;
    if (shouldBackupLifelog && cfg.lifelogDbPath && fs.existsSync(cfg.lifelogDbPath)) {
      const destLifelog = path.join(stageDir, LIFELOG_FILENAME);
      if (preRestore) {
        copyPrivateFile(cfg.lifelogDbPath, destLifelog);
        const stat = recordFile(LIFELOG_FILENAME);
        for (const suffix of ["-wal", "-shm"]) {
          const sidecar = `${cfg.lifelogDbPath}${suffix}`;
          if (fs.existsSync(sidecar)) {
            const rel = `${LIFELOG_FILENAME}${suffix}`;
            copyPrivateFile(sidecar, path.join(stageDir, rel));
            recordFile(rel);
          }
        }
        lifelogMeta = { present: true, quickCheck: "pre-restore-raw-copy", size: stat.size };
      } else {
        snapshotSqliteDatabase(cfg.lifelogDbPath, destLifelog);
        const stat = recordFile(LIFELOG_FILENAME);
        lifelogMeta = { present: true, quickCheck: "ok", size: stat.size };
      }
    }

    // 2. L0/L1 Markdown files (MEMORY.md, INDEX.md)
    if (cfg.memoryMdPath && fs.existsSync(cfg.memoryMdPath)) {
      copyPrivateFile(cfg.memoryMdPath, path.join(stageDir, "memory", "MEMORY.md"));
      recordFile("memory/MEMORY.md");
    }
    if (cfg.indexMdPath && fs.existsSync(cfg.indexMdPath)) {
      copyPrivateFile(cfg.indexMdPath, path.join(stageDir, "memory", "INDEX.md"));
      recordFile("memory/INDEX.md");
    }

    // 3. Git bundle of memory/.git (when commits exist)
    let gitMeta = { present: false, bundle: null, head: null };
    if (cfg.repoDir && hasGitCommits(cfg.repoDir)) {
      const bundlePath = path.join(stageDir, BUNDLE_FILENAME);
      try {
        const head = createGitBundle(cfg.repoDir, bundlePath);
        const verify = verifyGitBundle(bundlePath);
        if (!verify.ok) {
          throw new Error(`Created memory.bundle failed verification: ${verify.error}`);
        }
        recordFile(BUNDLE_FILENAME);
        gitMeta = { present: true, bundle: BUNDLE_FILENAME, head };
      } catch (err) {
        if (!preRestore) throw err;
        // During pre-restore safety copy, do not abort if live .git is damaged
        try { fs.rmSync(bundlePath, { force: true }); } catch {}
        gitMeta = {
          present: false,
          bundle: null,
          head: null,
          warning: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 4. RECENT.md and state.json
    if (cfg.recentMdPath && fs.existsSync(cfg.recentMdPath)) {
      copyPrivateFile(cfg.recentMdPath, path.join(stageDir, "RECENT.md"));
      recordFile("RECENT.md");
    }
    if (cfg.statePath && fs.existsSync(cfg.statePath)) {
      copyPrivateFile(cfg.statePath, path.join(stageDir, "state.json"));
      recordFile("state.json");
    }

    // 5. Manifest with checksums & timestamps
    const createdAt = now.toISOString();
    const manifest = {
      version: MANIFEST_VERSION,
      snapshotId,
      createdAt,
      ...(preRestore ? { preRestore: true } : {}),
      sourceDataDir: cfg.dataDir,
      sqlite: sqliteMeta,
      ...(lifelogMeta.present ? { lifelog: lifelogMeta } : {}),
      git: gitMeta,
      files,
      totalBytes,
    };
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

    return {
      snapshotId,
      path: finalDir,
      createdAt,
      preRestore,
      sqlite: sqliteMeta,
      lifelog: lifelogMeta,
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

export async function runBackup(cfg, { outDir = null, keep = null, now = new Date() } = {}) {
  const backupDir = resolveBackupDir(cfg, outDir);
  const effectiveKeep = keep !== null && keep !== undefined ? keep : (cfg?.backup?.keep ?? null);
  const retention = validateKeepValue(effectiveKeep);

  return await withLock(cfg.dreamLockPath, async () => {
    return await withLock(cfg.lockPath, () => {
      const snapshot = captureSnapshot(cfg, { backupDir, preRestore: false, now });
      const pruned = retention !== null ? pruneOldSnapshots(backupDir, retention) : [];

      return {
        action: "run",
        backupDir,
        snapshot,
        keep: retention,
        pruned,
      };
    });
  });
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

function resolveSnapshotPath(cfg, snapshotRef, { outDir = null } = {}) {
  const raw = String(snapshotRef ?? "").trim();
  if (!raw) {
    throw new Error("Missing <snapshot> argument. Run `agent-memory backup list` to see available snapshots.");
  }

  const expanded = expandHome(raw);
  const direct = path.resolve(expanded);
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
    return direct;
  }

  const backupDir = resolveBackupDir(cfg, outDir);
  const byName = path.join(backupDir, raw);
  if (fs.existsSync(byName) && fs.statSync(byName).isDirectory()) {
    return byName;
  }

  if (raw === "latest") {
    const snapshots = scanSnapshots(backupDir).filter((s) => !s.preRestore);
    if (snapshots.length > 0) {
      return snapshots[0].path;
    }
    throw new Error(`No snapshots found in ${backupDir}. Run \`agent-memory backup run\` first.`);
  }

  throw new Error(`Backup snapshot not found: ${raw} (checked ${direct} and ${byName})`);
}

function isWithinRoot(rootPath, targetPath) {
  const prefix = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function isSafeRelativePath(snapshotDir, relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    return false;
  }
  const rawParts = relPath.split(/[\\/]+/);
  if (rawParts.some((part) => part === "..")) return false;
  const root = path.resolve(snapshotDir);
  const resolved = path.resolve(root, relPath);
  return isWithinRoot(root, resolved);
}

function resolveSnapshotEntry(snapshotRealRoot, relPath, { mustExist = false, allowDir = false } = {}) {
  if (!isSafeRelativePath(snapshotRealRoot, relPath)) {
    throw new Error(`Unsafe path in backup snapshot: "${relPath}"`);
  }
  const targetPath = path.resolve(snapshotRealRoot, relPath);
  const segments = path.relative(snapshotRealRoot, targetPath).split(path.sep).filter(Boolean);
  let current = snapshotRealRoot;

  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        if (mustExist) {
          throw new Error(`Snapshot file missing: ${relPath}`);
        }
        return null;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in backup snapshot: ${relPath}`);
    }

    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) {
        throw new Error(`Invalid parent path in backup snapshot: ${relPath}`);
      }
    } else if (allowDir) {
      if (!st.isDirectory()) {
        throw new Error(`Expected directory in backup snapshot: ${relPath}`);
      }
    } else if (!st.isFile()) {
      throw new Error(`Refusing non-regular file in backup snapshot: ${relPath}`);
    }
  }

  const realTarget = fs.realpathSync(current);
  if (!isWithinRoot(snapshotRealRoot, realTarget)) {
    throw new Error(`Snapshot path escapes snapshot directory: ${relPath}`);
  }
  return realTarget;
}

export function validateBackupSnapshot(
  cfg,
  snapshotRef,
  { force = false, outDir = null, verifySqlite = verifySqliteIntegrity } = {},
) {
  const snapshotDir = resolveSnapshotPath(cfg, snapshotRef, { outDir });
  const snapshotRealRoot = fs.realpathSync(snapshotDir);
  const manifestPath = resolveSnapshotEntry(snapshotRealRoot, MANIFEST_FILENAME);
  const resolvedArchivePath = path.resolve(path.join(snapshotRealRoot, "archive.sqlite"));
  const warnings = [];
  let manifest = null;
  let archiveDigest = null;

  if (manifestPath) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (err) {
      throw new Error(`Invalid manifest.json in snapshot ${snapshotDir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || !manifest.files || typeof manifest.files !== "object") {
      throw new Error(`Malformed manifest.json in snapshot ${snapshotDir}: missing "files" map.`);
    }

    // Verify every file listed in manifest.files
    for (const [relPath, expected] of Object.entries(manifest.files)) {
      if (!isSafeRelativePath(snapshotRealRoot, relPath)) {
        throw new Error(`Unsafe path in manifest.json: "${relPath}"`);
      }
      const absPath = resolveSnapshotEntry(snapshotRealRoot, relPath, { mustExist: true });
      const actual = sha256File(absPath);
      if (typeof expected?.size === "number" && actual.size !== expected.size) {
        throw new Error(`Size mismatch for ${relPath}: expected ${expected.size} bytes, got ${actual.size} bytes`);
      }
      if (typeof expected?.sha256 === "string" && actual.sha256 !== expected.sha256) {
        throw new Error(`Checksum mismatch for ${relPath}: expected ${expected.sha256}, got ${actual.sha256}`);
      }
      if (path.resolve(absPath) === resolvedArchivePath) {
        archiveDigest = actual;
      }
    }
  } else if (!force) {
    throw new Error(
      `Snapshot is missing ${MANIFEST_FILENAME}: ${snapshotDir}. Pass --force to restore a manifest-less backup directory.`,
    );
  } else {
    warnings.push(`Snapshot is missing ${MANIFEST_FILENAME}; proceeding due to --force.`);
  }

  // Validate optional memory/ subdirectory before inspecting candidate payloads
  const memoryDirPath = resolveSnapshotEntry(snapshotRealRoot, "memory", { allowDir: true });

  // Locate snapshot payloads
  const rawArchivePath = resolveSnapshotEntry(snapshotRealRoot, ARCHIVE_FILENAME);
  const zstArchivePath = rawArchivePath ? null : resolveSnapshotEntry(snapshotRealRoot, ARCHIVE_ZST_FILENAME);
  const hasRawArchive = Boolean(rawArchivePath);
  const hasZstArchive = Boolean(zstArchivePath);
  const hasArchive = hasRawArchive || hasZstArchive;
  const archivePath = rawArchivePath || zstArchivePath || null;
  const archiveCompressed = hasZstArchive;

  if (!hasArchive) {
    const unsupportedArchives = fs
      .readdirSync(snapshotRealRoot)
      .filter((name) => name.startsWith(`${ARCHIVE_FILENAME}.`) && name !== ARCHIVE_ZST_FILENAME)
      .sort();
    if (unsupportedArchives.length > 0) {
      throw new Error(
        `Unsupported SQLite archive format in snapshot ${snapshotDir}: ${unsupportedArchives.join(", ")}. Expected ${ARCHIVE_FILENAME} or ${ARCHIVE_ZST_FILENAME}.`,
      );
    }
  }
  let sqliteCheck = { ok: true, status: "skipped", details: [] };
  let archiveSize = 0;
  let archiveCompressedSize = null;
  if (hasRawArchive) {
    if (!archiveDigest) {
      archiveDigest = sha256File(rawArchivePath);
    }
    sqliteCheck = verifySqlite(rawArchivePath);
    if (!sqliteCheck.ok) {
      throw new Error(`Snapshot ${ARCHIVE_FILENAME} failed PRAGMA quick_check: ${sqliteCheck.details.join("; ")}`);
    }
    archiveSize = fs.statSync(rawArchivePath).size;
  } else if (hasZstArchive) {
    archiveCompressedSize = fs.statSync(zstArchivePath).size;
    const decompressed = decompressZstArchive(zstArchivePath);
    try {
      sqliteCheck = verifySqlite(decompressed.archivePath);
      if (!sqliteCheck.ok) {
        throw new Error(`Snapshot ${ARCHIVE_ZST_FILENAME} failed PRAGMA quick_check: ${sqliteCheck.details.join("; ")}`);
      }
      archiveSize = decompressed.size;
    } finally {
      decompressed.cleanup();
    }
  }

  const bundlePath = resolveSnapshotEntry(snapshotRealRoot, BUNDLE_FILENAME);
  const hasBundle = Boolean(bundlePath);
  let bundleCheck = { ok: true, error: null, heads: [] };
  if (hasBundle) {
    bundleCheck = verifyGitBundle(bundlePath);
    if (!bundleCheck.ok) {
      throw new Error(`Snapshot memory.bundle failed verification: ${bundleCheck.error}`);
    }
  }

  const memoryMdInSubdir = memoryDirPath
    ? resolveSnapshotEntry(snapshotRealRoot, path.join("memory", "MEMORY.md"))
    : null;
  const memoryMdAtRoot = resolveSnapshotEntry(snapshotRealRoot, "MEMORY.md");
  const memoryMdSrc = memoryMdInSubdir ?? memoryMdAtRoot;

  const indexMdInSubdir = memoryDirPath
    ? resolveSnapshotEntry(snapshotRealRoot, path.join("memory", "INDEX.md"))
    : null;
  const indexMdAtRoot = resolveSnapshotEntry(snapshotRealRoot, "INDEX.md");
  const indexMdSrc = indexMdInSubdir ?? indexMdAtRoot;

  const recentMdSrc = resolveSnapshotEntry(snapshotRealRoot, "RECENT.md");
  const stateJsonSrc = resolveSnapshotEntry(snapshotRealRoot, "state.json");

  const rawLifelogPath = resolveSnapshotEntry(snapshotRealRoot, LIFELOG_FILENAME);
  const zstLifelogPath = rawLifelogPath ? null : resolveSnapshotEntry(snapshotRealRoot, LIFELOG_ZST_FILENAME);
  const lifelogPath = rawLifelogPath || zstLifelogPath || null;
  const lifelogCompressed = Boolean(zstLifelogPath);
  let lifelogSize = 0;
  if (rawLifelogPath) {
    const lc = verifySqlite(rawLifelogPath);
    if (!lc.ok) {
      throw new Error(`Snapshot ${LIFELOG_FILENAME} failed PRAGMA quick_check: ${lc.details.join("; ")}`);
    }
    lifelogSize = fs.statSync(rawLifelogPath).size;
  } else if (zstLifelogPath) {
    const decompressed = decompressZstArchive(zstLifelogPath);
    try {
      const lc = verifySqlite(decompressed.archivePath);
      if (!lc.ok) {
        throw new Error(`Snapshot ${LIFELOG_ZST_FILENAME} failed PRAGMA quick_check: ${lc.details.join("; ")}`);
      }
      lifelogSize = decompressed.size;
    } finally {
      decompressed.cleanup();
    }
  }

  if (!hasArchive && !lifelogPath && !hasBundle && !memoryMdSrc && !indexMdSrc && !recentMdSrc && !stateJsonSrc) {
    throw new Error(`Snapshot directory contains no restorable agent-memory files: ${snapshotDir}`);
  }

  const plan = {
    archiveSqlite: hasArchive
      ? {
          action: fs.existsSync(cfg.archiveDbPath) ? "replace" : "create",
          size: archiveSize,
          source: archiveCompressed ? ARCHIVE_ZST_FILENAME : ARCHIVE_FILENAME,
          compressed: archiveCompressed,
          ...(archiveCompressed ? { compressedSize: archiveCompressedSize } : {}),
        }
      : { action: "none" },
    lifelogSqlite: lifelogPath
      ? {
          action: cfg.lifelogDbPath && fs.existsSync(cfg.lifelogDbPath) ? "replace" : "create",
          size: lifelogSize,
          source: lifelogCompressed ? LIFELOG_ZST_FILENAME : LIFELOG_FILENAME,
          compressed: lifelogCompressed,
        }
      : { action: "none" },
    memoryGit: hasBundle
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
    walSidecarsToClean: ["-wal", "-shm"]
      .map((s) => `${cfg.archiveDbPath}${s}`)
      .filter((p) => fs.existsSync(p)),
  };

  return {
    snapshotId: manifest?.snapshotId || path.basename(snapshotDir),
    snapshotDir,
    createdAt: manifest?.createdAt ?? null,
    manifestVerified: Boolean(manifest),
    archiveDigest: hasArchive ? archiveDigest : null,
    sqliteCheck,
    bundleCheck,
    warnings,
    sources: {
      archivePath,
      archiveCompressed,
      lifelogPath,
      lifelogCompressed,
      bundlePath: hasBundle ? bundlePath : null,
      memoryMdSrc,
      indexMdSrc,
      recentMdSrc,
      stateJsonSrc,
    },
    plan,
  };
}

function removeWalSidecars(archiveDbPath) {
  const removed = [];
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${archiveDbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.rmSync(sidecar, { force: true });
      removed.push(sidecar);
    }
  }
  return removed;
}

function assertNoSymlinksInGitTree(repoDir) {
  if (!hasGitCommits(repoDir)) return;
  const out = runGit(["-C", repoDir, "ls-tree", "-r", "-z", "HEAD"]);
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    const header = tabIdx >= 0 ? entry.slice(0, tabIdx) : entry;
    const entryPath = tabIdx >= 0 ? entry.slice(tabIdx + 1) : entry;
    const mode = header.split(" ")[0];
    if (mode === "120000") {
      throw new Error(`Refusing symlink entry in restored Git bundle: ${entryPath}`);
    }
  }
}

function assertNoSymlinksInDir(dirPath, { skipNames = new Set([".git"]), relPrefix = "" } = {}) {
  const entries = fs.readdirSync(dirPath);
  for (const name of entries) {
    if (relPrefix === "" && skipNames.has(name)) continue;
    const fullPath = path.join(dirPath, name);
    const relPath = relPrefix ? path.join(relPrefix, name) : name;
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in staged memory directory: ${relPath}`);
    }
    if (st.isDirectory()) {
      assertNoSymlinksInDir(fullPath, { skipNames, relPrefix: relPath });
    }
  }
}

function restoreMemoryDirectory(cfg, sources) {
  const { bundlePath, memoryMdSrc, indexMdSrc } = sources;
  if (!bundlePath && !memoryMdSrc && !indexMdSrc) {
    return { restored: false, gitRestored: false, head: getHeadCommit(cfg.repoDir) };
  }

  ensurePrivateDir(cfg.dataDir);
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const stageDir = path.join(cfg.dataDir, `.memory-restore-${suffix}`);
  const backupOldDir = path.join(cfg.dataDir, `.memory-old-${suffix}`);

  try {
    if (bundlePath) {
      runGit(["-c", "core.symlinks=false", "clone", "--quiet", bundlePath, stageDir]);
      assertNoSymlinksInGitTree(stageDir);
      assertNoSymlinksInDir(stageDir);
      safeChmodSync(stageDir, 0o700);
      safeChmodSync(path.join(stageDir, ".git"), 0o700);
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

    assertNoSymlinksInDir(stageDir);
    safeChmodSync(stageDir, 0o700);
    if (fs.existsSync(path.join(stageDir, ".git"))) {
      safeChmodSync(path.join(stageDir, ".git"), 0o700);
    }

    // Swap staged memory directory into cfg.repoDir
    const hadOld = fs.existsSync(cfg.repoDir);
    if (hadOld) {
      fs.renameSync(cfg.repoDir, backupOldDir);
    }
    try {
      fs.renameSync(stageDir, cfg.repoDir);
    } catch (swapErr) {
      if (hadOld && fs.existsSync(backupOldDir) && !fs.existsSync(cfg.repoDir)) {
        try { fs.renameSync(backupOldDir, cfg.repoDir); } catch {}
      }
      throw swapErr;
    }
    if (hadOld) {
      try { fs.rmSync(backupOldDir, { recursive: true, force: true }); } catch {}
    }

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

export async function restoreBackup(
  cfg,
  snapshotRef,
  {
    dryRun = false,
    force = false,
    noInject = false,
    outDir = null,
    now = new Date(),
    verifySqlite = verifySqliteIntegrity,
    stageCopy = copyFileChunkedAndHash,
  } = {},
) {
  // Phase 1: Validate snapshot before acquiring locks or touching live files.
  const validated = validateBackupSnapshot(cfg, snapshotRef, { force, outDir, verifySqlite });

  if (dryRun) {
    const injectPreview = noInject ? null : injectTargets(cfg, { dryRun: true, force: false });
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

  // Stage and verify archive.sqlite (and optional lifelog.sqlite) on the target filesystem before acquiring locks.
  let stagedArchivePath = null;
  let stagedLifelogPath = null;
  try {
    if (validated.sources.archivePath) {
      const targetDir = path.dirname(cfg.archiveDbPath);
      ensurePrivateDir(targetDir);
      stagedArchivePath = `${cfg.archiveDbPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
      if (validated.sources.archiveCompressed) {
        const decompressed = decompressZstArchive(validated.sources.archivePath);
        try {
          const check = verifySqlite(decompressed.archivePath);
          if (!check.ok) {
            throw new Error(`Snapshot ${ARCHIVE_ZST_FILENAME} failed PRAGMA quick_check: ${check.details.join("; ")}`);
          }
          stageCopy(decompressed.archivePath, stagedArchivePath);
        } finally {
          decompressed.cleanup();
        }
      } else {
        const staged = stageCopy(validated.sources.archivePath, stagedArchivePath);
        const expected = validated.archiveDigest;
        if (!expected || staged.size !== expected.size || staged.sha256 !== expected.sha256) {
          throw new Error(
            `Staged archive.sqlite verification failed: expected ${expected?.size ?? "unknown"} bytes (${expected?.sha256 ?? "unknown"}), got ${staged.size} bytes (${staged.sha256})`,
          );
        }
      }
    }

    if (validated.sources.lifelogPath && cfg.lifelogDbPath) {
      ensurePrivateDir(path.dirname(cfg.lifelogDbPath));
      stagedLifelogPath = `${cfg.lifelogDbPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
      if (validated.sources.lifelogCompressed) {
        const decompressed = decompressZstArchive(validated.sources.lifelogPath);
        try {
          const check = verifySqlite(decompressed.archivePath);
          if (!check.ok) {
            throw new Error(`Snapshot ${LIFELOG_ZST_FILENAME} failed PRAGMA quick_check: ${check.details.join("; ")}`);
          }
          stageCopy(decompressed.archivePath, stagedLifelogPath);
        } finally {
          decompressed.cleanup();
        }
      } else {
        stageCopy(validated.sources.lifelogPath, stagedLifelogPath);
      }
    }

    // Phase 2: Acquire both dream.lock and agent-memory.lock (matching runDreamCommand lock order).
    return await withLock(cfg.dreamLockPath, async () => {
      return await withLock(cfg.lockPath, () => {
        ensurePrivateDir(cfg.dataDir);

        // Save pre-restore safety copy before modifying any live file.
        const preRestoreDir = resolveBackupDir(cfg, outDir);
        const preRestore = captureSnapshot(cfg, {
          backupDir: preRestoreDir,
          preRestore: true,
          now,
        });

        const { archivePath, lifelogPath, recentMdSrc, stateJsonSrc } = validated.sources;

        // Remove stale WAL/SHM sidecars and atomically swap pre-verified staged archive.sqlite.
        let removedSidecars = [];
        let archiveRestored = false;
        if (archivePath) {
          removedSidecars = removeWalSidecars(cfg.archiveDbPath);
          fs.renameSync(stagedArchivePath, cfg.archiveDbPath);
          stagedArchivePath = null;
          safeChmodSync(cfg.archiveDbPath, 0o600);
          archiveRestored = true;
        }

        let lifelogRestored = false;
        if (lifelogPath && stagedLifelogPath && cfg.lifelogDbPath) {
          removedSidecars.push(...removeWalSidecars(cfg.lifelogDbPath));
          fs.renameSync(stagedLifelogPath, cfg.lifelogDbPath);
          stagedLifelogPath = null;
          safeChmodSync(cfg.lifelogDbPath, 0o600);
          lifelogRestored = true;
        }

        // Restore memory/ directory and memory/.git history from memory.bundle.
        const memoryResult = restoreMemoryDirectory(cfg, validated.sources);

        // Restore RECENT.md and state.json.
        let recentRestored = false;
        if (recentMdSrc) {
          atomicCopyPrivateFile(recentMdSrc, cfg.recentMdPath);
          recentRestored = true;
        } else if (fs.existsSync(cfg.recentMdPath)) {
          fs.rmSync(cfg.recentMdPath, { force: true });
        }

        let stateRestored = false;
        if (stateJsonSrc) {
          atomicCopyPrivateFile(stateJsonSrc, cfg.statePath);
          stateRestored = true;
        } else if (fs.existsSync(cfg.statePath)) {
          fs.rmSync(cfg.statePath, { force: true });
        }

        // Refresh configured agent targets unless --no-inject is set.
        const inject = noInject ? null : injectTargets(cfg, { force: false });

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
            lifelogSqlite: lifelogRestored,
            memory: memoryResult.restored,
            gitHistory: memoryResult.gitRestored,
            gitHead: memoryResult.head,
            recentMd: recentRestored,
            stateJson: stateRestored,
          },
          removedSidecars,
          inject,
        };
      });
    });
  } finally {
    if (stagedArchivePath) {
      try { fs.rmSync(stagedArchivePath, { force: true }); } catch {}
    }
    if (stagedLifelogPath) {
      try { fs.rmSync(stagedLifelogPath, { force: true }); } catch {}
    }
  }
}

export { formatBackupTty, formatRestoreTty } from "./backup-format.mjs";
