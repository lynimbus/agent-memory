/**
 * Runtime prerequisites, SQLite read-only probing, storage writability,
 * memory Git repository health, and lock file diagnostics.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { withReadonlyDb } from "../store.mjs";
import { inspectLockFile } from "../utils.mjs";
import { makeCheck } from "./config-view.mjs";

function toSqliteImmutableUri(filePath) {
  const encoded = encodeURI(filePath).replaceAll("?", "%3F").replaceAll("#", "%23");
  return `file:${encoded}?mode=ro&immutable=1`;
}

/**
 * Strictly read-only SQLite probe for `doctor`.
 *
 * Invariant: Opening a WAL-mode SQLite file via plain `new DatabaseSync(dbPath, { readOnly: true })`
 * causes SQLite to materialize `-shm`/`-wal` sidecar files in writable directories when no `-wal`
 * file exists on disk, violating `doctor`'s strict read-only guarantee. Checking for `${resolved}-wal`
 * first and opening with `mode=ro&immutable=1` when absent avoids any sidecar creation; when a
 * `-wal` file already exists, we delegate to `withReadonlyDb` so uncommitted WAL frames and
 * locked-database snapshot fallbacks are read accurately.
 */
export function probeSqliteReadonly(dbPath, fn) {
  const resolved = fs.realpathSync(dbPath);
  if (!fs.existsSync(`${resolved}-wal`)) {
    const db = new DatabaseSync(toSqliteImmutableUri(resolved), { readOnly: true, timeout: 5000 });
    try {
      db.exec("PRAGMA query_only = ON;");
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  return withReadonlyDb(dbPath, fn);
}

function runGit(args, { cwd = null } = {}) {
  const fullArgs = cwd ? ["-C", cwd, ...args] : args;
  return execFileSync("git", fullArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function checkRuntimeSqlite() {
  try {
    const db = new DatabaseSync(":memory:");
    try {
      const row = db.prepare("SELECT sqlite_version() AS version").get();
      db.exec("CREATE VIRTUAL TABLE _fts_probe USING fts5(content);");
      return makeCheck(
        "runtime.sqlite",
        "runtime",
        "pass",
        `node:sqlite available (SQLite ${row?.version || "unknown"}, FTS5 enabled)`,
      );
    } finally {
      db.close();
    }
  } catch (err) {
    return makeCheck(
      "runtime.sqlite",
      "runtime",
      "fail",
      `node:sqlite with FTS5 is unavailable: ${err?.message || err}`,
      {
        remediation: "Install or switch to Node.js 24+ with built-in node:sqlite FTS5 support.",
      },
    );
  }
}

export function checkRuntimeGit() {
  try {
    const version = runGit(["--version"]);
    return makeCheck("runtime.git", "runtime", "pass", `git available (${version})`);
  } catch (err) {
    return makeCheck(
      "runtime.git",
      "runtime",
      "fail",
      `git executable not found or failed: ${err?.message || err}`,
      {
        remediation: "Install git and ensure it is available on PATH.",
      },
    );
  }
}

function checkMissingDataDirAncestor(dataDir) {
  // Walk up to nearest existing ancestor without creating any directories.
  let ancestor = path.dirname(dataDir);
  while (ancestor && !fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  try {
    if (!ancestor || !fs.existsSync(ancestor)) {
      throw new Error("no existing ancestor directory");
    }
    fs.accessSync(ancestor, fs.constants.W_OK | fs.constants.X_OK);
    return makeCheck(
      "storage.dataDir",
      "storage",
      "warn",
      `dataDir does not exist yet (parent ${ancestor} is writable): ${dataDir}`,
      { path: dataDir, remediation: "agent-memory archive" },
    );
  } catch (err) {
    return makeCheck(
      "storage.dataDir",
      "storage",
      "fail",
      `dataDir does not exist and parent directory is not writable (${err?.code || err?.message || err}): ${dataDir}`,
      { path: dataDir, remediation: `mkdir -p "${dataDir}" && chmod u+rwx "${dataDir}"` },
    );
  }
}

export function checkDataDirWritability(dataDir) {
  if (!dataDir) {
    return makeCheck("storage.dataDir", "storage", "fail", "dataDir is not configured", {
      remediation: "Set dataDir in config.json or export AGENT_MEMORY_DATA_DIR.",
    });
  }
  if (!fs.existsSync(dataDir)) {
    return checkMissingDataDirAncestor(dataDir);
  }
  try {
    const st = fs.statSync(dataDir);
    if (!st.isDirectory()) {
      return makeCheck(
        "storage.dataDir",
        "storage",
        "fail",
        `dataDir exists but is not a directory: ${dataDir}`,
        {
          path: dataDir,
          remediation:
            "Remove or rename the conflicting file, or set AGENT_MEMORY_DATA_DIR to a writable directory.",
        },
      );
    }
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
    return makeCheck("storage.dataDir", "storage", "pass", `dataDir is writable: ${dataDir}`, {
      path: dataDir,
    });
  } catch (err) {
    return makeCheck(
      "storage.dataDir",
      "storage",
      "fail",
      `dataDir is not readable/writable (${err?.code || err?.message || err}): ${dataDir}`,
      {
        path: dataDir,
        remediation: `chmod u+rwx "${dataDir}" # or set AGENT_MEMORY_DATA_DIR to a writable directory`,
      },
    );
  }
}

export function checkArchiveDb(archiveDbPath) {
  if (!archiveDbPath || !fs.existsSync(archiveDbPath)) {
    return makeCheck(
      "storage.archiveDb",
      "storage",
      "warn",
      `archive.sqlite not initialized yet: ${archiveDbPath}`,
      { path: archiveDbPath, remediation: "agent-memory archive" },
    );
  }

  try {
    const info = probeSqliteReadonly(archiveDbPath, (db) => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      const tableSet = new Set(tables);
      const hasCoreTables = tableSet.has("sessions") && tableSet.has("messages");
      const sessionCount = hasCoreTables
        ? Number(db.prepare("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0)
        : 0;
      const messageCount = hasCoreTables
        ? Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0)
        : 0;
      return { hasCoreTables, sessionCount, messageCount };
    });

    if (!info.hasCoreTables) {
      return makeCheck(
        "storage.archiveDb",
        "storage",
        "warn",
        `archive.sqlite is readable but schema is not initialized: ${archiveDbPath}`,
        { path: archiveDbPath, remediation: "agent-memory archive" },
      );
    }

    return makeCheck(
      "storage.archiveDb",
      "storage",
      "pass",
      `archive.sqlite is readable (${info.sessionCount} sessions, ${info.messageCount} messages)`,
      { path: archiveDbPath },
    );
  } catch (err) {
    return makeCheck(
      "storage.archiveDb",
      "storage",
      "fail",
      `archive.sqlite is unreadable or corrupt: ${err?.message || err}`,
      {
        path: archiveDbPath,
        remediation: `Inspect or back up "${archiveDbPath}" and re-run \`agent-memory archive --full\`.`,
      },
    );
  }
}

function tryRunGit(args, opts) {
  try {
    return runGit(args, opts);
  } catch {
    return null;
  }
}

export function checkMemoryRepo(repoDir) {
  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(repoDir) || !fs.existsSync(gitDir)) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository not initialized yet: ${repoDir}`,
      { path: repoDir, remediation: "agent-memory sync" },
    );
  }

  try {
    if (runGit(["rev-parse", "--is-inside-work-tree"], { cwd: repoDir }) !== "true") {
      throw new Error("not inside a git work tree");
    }
  } catch (err) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "fail",
      `memory Git repository is invalid or corrupt: ${err?.message || err}`,
      {
        path: repoDir,
        remediation: `Inspect "${repoDir}" with \`git -C "${repoDir}" status\` or re-initialize the repository.`,
      },
    );
  }

  const head = tryRunGit(["rev-parse", "--short", "HEAD"], { cwd: repoDir });
  if (!head) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository exists but has no commits yet: ${repoDir}`,
      { path: repoDir, remediation: "agent-memory dream" },
    );
  }

  const status = tryRunGit(["status", "--porcelain"], { cwd: repoDir });
  const dirtyLines = status ? status.split("\n").filter(Boolean) : [];
  if (dirtyLines.length > 0) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository has uncommitted changes (${dirtyLines.length} path${dirtyLines.length === 1 ? "" : "s"}, HEAD ${head})`,
      { path: repoDir, remediation: `git -C "${repoDir}" status` },
    );
  }

  return makeCheck("storage.memoryRepo", "storage", "pass", `memory Git repository is clean (HEAD ${head})`, {
    path: repoDir,
  });
}

function checkSingleLock(spec, killFn) {
  const info = inspectLockFile(spec.lockPath, { killFn });
  if (!info.exists) {
    return makeCheck(spec.id, "storage", "pass", `No ${spec.label} present`, { path: spec.lockPath });
  }
  if (info.unreadable) {
    return makeCheck(
      spec.id,
      "storage",
      "fail",
      `Lock file ${spec.label} exists but is unreadable: ${info.error}`,
      { path: spec.lockPath, remediation: `Inspect permissions on "${spec.lockPath}".` },
    );
  }
  if (info.isStale) {
    const pidPart = info.pid !== null ? `PID ${info.pid} (not running)` : "unknown PID";
    return makeCheck(
      spec.id,
      "storage",
      "warn",
      `Stale lock file ${spec.label} detected (${pidPart}, age ${info.formattedAge})`,
      { path: spec.lockPath, remediation: `rm -f "${spec.lockPath}"` },
    );
  }
  const pidPart = info.pid !== null ? `PID ${info.pid}` : "unknown PID";
  return makeCheck(
    spec.id,
    "storage",
    "warn",
    `Active lock file ${spec.label} currently held by ${pidPart} for ${info.formattedAge}`,
    {
      path: spec.lockPath,
      remediation: "Wait for the active agent-memory process to finish before running mutating commands.",
    },
  );
}

export function checkLocks(cfg, { killFn = process.kill } = {}) {
  const lockSpecs = [
    { id: "storage.lock.main", label: "agent-memory.lock", lockPath: cfg.lockPath },
    { id: "storage.lock.dream", label: "dream.lock", lockPath: cfg.dreamLockPath },
  ];
  return lockSpecs.map((spec) => checkSingleLock(spec, killFn));
}
