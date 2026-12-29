/**
 * Shared constants and low-level primitives for native agent-memory backup and restore:
 * file permissions/atomic copy, SHA-256 hashing, SQLite VACUUM INTO & quick_check,
 * Git bundle creation/verification, and snapshot directory scanning.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expandHome } from "../config.mjs";
import { getHeadCommit } from "../dreaming.mjs";
import { safeChmodSync } from "../utils.mjs";

export const MANIFEST_VERSION = 1;
export const MANIFEST_FILENAME = "manifest.json";
export const BUNDLE_FILENAME = "memory.bundle";
export const PRE_RESTORE_SUFFIX = "-pre-restore";
export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm"];

export function createTempSuffix() {
  return `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
}

export function formatTimestampId(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function uniqueSnapshotId(baseDir, baseId) {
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
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return {
    sha256: hash.digest("hex"),
    size: buf.length,
  };
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  safeChmodSync(dirPath, 0o700);
}

export function copyPrivateFile(srcPath, destPath) {
  ensurePrivateDir(path.dirname(destPath));
  fs.copyFileSync(srcPath, destPath);
  safeChmodSync(destPath, 0o600);
}

export function atomicCopyPrivateFile(srcPath, destPath) {
  ensurePrivateDir(path.dirname(destPath));
  const tmpPath = `${destPath}.tmp.${createTempSuffix()}`;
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

export function runGit(args, { cwd } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function hasGitCommits(repoDir) {
  if (!repoDir || !fs.existsSync(path.join(repoDir, ".git"))) return false;
  try {
    runGit(["-C", repoDir, "rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

export function createGitBundle(repoDir, bundlePath) {
  ensurePrivateDir(path.dirname(bundlePath));
  if (fs.existsSync(bundlePath)) {
    fs.rmSync(bundlePath, { force: true });
  }
  runGit(["-C", repoDir, "bundle", "create", bundlePath, "HEAD", "--all"]);
  safeChmodSync(bundlePath, 0o600);
  return getHeadCommit(repoDir);
}

export function verifyGitBundle(bundlePath) {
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

export function validateKeepValue(keep) {
  if (keep === null || keep === undefined) return null;
  const n = Number(keep);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid --keep value "${keep}": must be an integer >= 1.`);
  }
  return n;
}

export function readManifestSafe(snapshotDir) {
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

export function isPreRestoreSnapshot(snapshotId, manifest) {
  return Boolean(manifest?.preRestore) || String(snapshotId).endsWith(PRE_RESTORE_SUFFIX);
}

/**
 * Scan backupDir for published snapshots (ignoring .tmp-* staging directories)
 * and return normalized summaries sorted newest-first.
 */
export function scanSnapshots(backupDir) {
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
