/**
 * Read-only configuration inspection (`config`) and environment/health
 * diagnostics (`doctor`, with opt-in `--fix` for safe remediations).
 *
 * Guardrails:
 *   - Strictly read-only by default: never creates directories/files or mutates state unless `fix: true`.
 *   - Never prints or returns raw API keys or bearer tokens.
 *   - Offline and fast by default; network probes run only with `checkApi: true`.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { discoverCursorDbPaths } from "./collectors.mjs";
import { buildConfigOverrides, getTargetMode, isEnabled, loadConfig } from "./config.mjs";
import { inspectExplicitMemoriesBudget } from "./explicit.mjs";
import { isLoopbackUrl } from "./llm.mjs";
import { rebuildArchiveFts, withReadonlyDb } from "./store.mjs";
import {
  estimateTokens,
  inspectCodexMcpToml,
  inspectTargets,
  installTargetIntegrations,
  isTargetConfigDirDetected,
  resolveTargetMaxBytes,
  resolveTargetProfile,
  shouldSkipMissingTarget,
  TARGET_HOST_SAFETY_BYTES,
} from "./targets.mjs";
import { inspectLockFile, inspectMarkerBlock, MARKER_BEGIN, MARKER_END, redactSecret, safeChmodSync } from "./utils.mjs";
import { formatConfigView as formatConfigViewBase } from "./doctor-format.mjs";

const DEFAULT_PI_EXT = path.resolve(import.meta.dirname, "../extensions/pi-agent-memory.ts");

const execFileAsync = promisify(execFile);
const FTS_PROBE_TERM = "agent_memory_fts_probe";

export { formatConfigTty, formatDoctorTty } from "./doctor-format.mjs";

export function formatConfigView(cfg, options = {}) {
  const targetInspection = options.targetInspection ?? inspectTargets(cfg);
  return formatConfigViewBase(cfg, { ...options, targetInspection });
}

function makeCheck(id, category, status, message, extra = {}) {
  return {
    id,
    category,
    status,
    message,
    ...extra,
  };
}

function toSqliteImmutableUri(filePath) {
  const encoded = encodeURI(filePath).replaceAll("?", "%3F").replaceAll("#", "%23");
  return `file:${encoded}?mode=ro&immutable=1`;
}

function probeSqliteReadonly(dbPath, fn) {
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

function checkRuntimeSqlite() {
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

async function checkRuntimeGit() {
  try {
    const { stdout } = await execFileAsync("git", ["--version"], {
      encoding: "utf8",
    });
    const version = stdout.trim();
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

function checkDataDirWritability(dataDir) {
  if (!dataDir) {
    return makeCheck("storage.dataDir", "storage", "fail", "dataDir is not configured", {
      remediation: "Set dataDir in config.json or export AGENT_MEMORY_DATA_DIR.",
    });
  }

  if (fs.existsSync(dataDir)) {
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
            remediation: `Remove or rename the conflicting file, or set AGENT_MEMORY_DATA_DIR to a writable directory.`,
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
      {
        path: dataDir,
        remediation: "agent-memory archive",
      },
    );
  } catch (err) {
    return makeCheck(
      "storage.dataDir",
      "storage",
      "fail",
      `dataDir does not exist and parent directory is not writable (${err?.code || err?.message || err}): ${dataDir}`,
      {
        path: dataDir,
        remediation: `mkdir -p "${dataDir}" && chmod u+rwx "${dataDir}"`,
      },
    );
  }
}

function runQuickCheck(db) {
  const rows = db.prepare("PRAGMA quick_check").all();
  const values = rows
    .map((row) => String(row?.quick_check ?? Object.values(row || {})[0] ?? "").trim())
    .filter(Boolean);
  if (values.length === 1 && values[0].toLowerCase() === "ok") {
    return { ok: true, details: "ok" };
  }
  return {
    ok: false,
    details: values.join("; ") || "PRAGMA quick_check returned unexpected result",
  };
}

function inspectArchiveDb(archiveDbPath) {
  if (!archiveDbPath || !fs.existsSync(archiveDbPath)) {
    return {
      exists: false,
      quickCheckOk: false,
      hasCoreTables: false,
      ftsDrifted: false,
      check: makeCheck(
        "storage.archiveDb",
        "storage",
        "warn",
        `archive.sqlite not initialized yet: ${archiveDbPath}`,
        {
          path: archiveDbPath,
          remediation: "agent-memory archive",
        },
      ),
    };
  }

  try {
    const info = probeSqliteReadonly(archiveDbPath, (db) => {
      const quickCheck = runQuickCheck(db);
      if (!quickCheck.ok) {
        return { quickCheckOk: false, quickCheckDetails: quickCheck.details };
      }

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      const tableSet = new Set(tables);
      const hasCoreTables = tableSet.has("sessions") && tableSet.has("messages");
      if (!hasCoreTables) {
        return { quickCheckOk: true, hasCoreTables: false };
      }

      const sessionCount = Number(db.prepare("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0);
      const messageCount = Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);

      // Verify FTS5 indexes using strictly read-only queries (never run FTS5
      // `integrity-check` under `PRAGMA query_only = ON` because SQLite treats
      // it as a write statement).
      const ftsIssues = [];

      if (!tableSet.has("messages_fts")) {
        ftsIssues.push("missing messages_fts virtual table");
      } else {
        const msgFtsCountTable = tableSet.has("messages_fts_docsize")
          ? "messages_fts_docsize"
          : "messages_fts";
        const msgFtsCount = Number(
          db.prepare(`SELECT COUNT(*) AS c FROM ${msgFtsCountTable}`).get()?.c ?? 0,
        );
        if (msgFtsCount !== messageCount) {
          ftsIssues.push(
            `messages_fts row count mismatch (${msgFtsCount} indexed vs ${messageCount} messages)`,
          );
        }
        try {
          db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1").get(
            FTS_PROBE_TERM,
          );
        } catch (err) {
          ftsIssues.push(`messages_fts MATCH probe failed: ${err?.message || err}`);
        }
      }

      if (!tableSet.has("explicit_memories_fts")) {
        ftsIssues.push("missing explicit_memories_fts virtual table");
      } else {
        const activeExplicitCount = tableSet.has("explicit_memories")
          ? Number(
              db
                .prepare("SELECT COUNT(*) AS c FROM explicit_memories WHERE status = 'active'")
                .get()?.c ?? 0,
            )
          : 0;
        const explicitFtsCount = Number(
          db.prepare("SELECT COUNT(*) AS c FROM explicit_memories_fts").get()?.c ?? 0,
        );
        if (explicitFtsCount !== activeExplicitCount) {
          ftsIssues.push(
            `explicit_memories_fts row count mismatch (${explicitFtsCount} indexed vs ${activeExplicitCount} active explicit_memories)`,
          );
        }
        try {
          db.prepare(
            "SELECT rowid FROM explicit_memories_fts WHERE explicit_memories_fts MATCH ? LIMIT 1",
          ).get(FTS_PROBE_TERM);
        } catch (err) {
          ftsIssues.push(`explicit_memories_fts MATCH probe failed: ${err?.message || err}`);
        }
      }

      return {
        quickCheckOk: true,
        hasCoreTables: true,
        sessionCount,
        messageCount,
        ftsIssues,
      };
    });

    if (!info.quickCheckOk) {
      return {
        exists: true,
        quickCheckOk: false,
        hasCoreTables: false,
        ftsDrifted: false,
        check: makeCheck(
          "storage.archiveDb",
          "storage",
          "fail",
          `archive.sqlite failed PRAGMA quick_check: ${info.quickCheckDetails}`,
          {
            path: archiveDbPath,
            remediation: `Inspect or back up "${archiveDbPath}" and re-run \`agent-memory archive --full\`.`,
          },
        ),
      };
    }

    if (!info.hasCoreTables) {
      return {
        exists: true,
        quickCheckOk: true,
        hasCoreTables: false,
        ftsDrifted: false,
        check: makeCheck(
          "storage.archiveDb",
          "storage",
          "warn",
          `archive.sqlite is readable but schema is not initialized: ${archiveDbPath}`,
          {
            path: archiveDbPath,
            remediation: "agent-memory archive",
          },
        ),
      };
    }

    if (info.ftsIssues.length > 0) {
      return {
        exists: true,
        quickCheckOk: true,
        hasCoreTables: true,
        ftsDrifted: true,
        check: makeCheck(
          "storage.archiveDb",
          "storage",
          "fail",
          `archive.sqlite FTS5 index error: ${info.ftsIssues.join("; ")}`,
          {
            path: archiveDbPath,
            remediation: "agent-memory doctor --fix",
          },
        ),
      };
    }

    return {
      exists: true,
      quickCheckOk: true,
      hasCoreTables: true,
      ftsDrifted: false,
      check: makeCheck(
        "storage.archiveDb",
        "storage",
        "pass",
        `archive.sqlite is readable (${info.sessionCount} sessions, ${info.messageCount} messages, quick_check ok, FTS5 ok)`,
        { path: archiveDbPath },
      ),
    };
  } catch (err) {
    return {
      exists: true,
      quickCheckOk: false,
      hasCoreTables: false,
      ftsDrifted: false,
      check: makeCheck(
        "storage.archiveDb",
        "storage",
        "fail",
        `archive.sqlite is unreadable or corrupt: ${err?.message || err}`,
        {
          path: archiveDbPath,
          remediation: `Inspect or back up "${archiveDbPath}" and re-run \`agent-memory archive --full\`.`,
        },
      ),
    };
  }
}

function checkArchiveDb(archiveDbPath) {
  return inspectArchiveDb(archiveDbPath).check;
}

async function checkMemoryRepo(repoDir) {
  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(repoDir) || !fs.existsSync(gitDir)) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository not initialized yet: ${repoDir}`,
      {
        path: repoDir,
        remediation: "agent-memory sync",
      },
    );
  }

  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      ["-C", repoDir, "status", "--porcelain=v2", "--branch"],
      { encoding: "utf8" },
    ));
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

  let head = null;
  let dirtyCount = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# ")) {
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        if (oid && oid !== "(initial)") {
          head = oid.slice(0, 7);
        }
      }
      continue;
    }
    dirtyCount += 1;
  }

  if (!head) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository exists but has no commits yet: ${repoDir}`,
      {
        path: repoDir,
        remediation: "agent-memory dream",
      },
    );
  }

  if (dirtyCount > 0) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository has uncommitted changes (${dirtyCount} path${dirtyCount === 1 ? "" : "s"}, HEAD ${head})`,
      {
        path: repoDir,
        remediation: `git -C "${repoDir}" status`,
      },
    );
  }

  return makeCheck(
    "storage.memoryRepo",
    "storage",
    "pass",
    `memory Git repository is clean (HEAD ${head})`,
    { path: repoDir },
  );
}

function checkLocks(cfg, { killFn = process.kill } = {}) {
  const checks = [];
  const lockSpecs = [
    { id: "storage.lock.main", label: "agent-memory.lock", lockPath: cfg.lockPath },
    { id: "storage.lock.dream", label: "dream.lock", lockPath: cfg.dreamLockPath },
  ];

  for (const spec of lockSpecs) {
    const info = inspectLockFile(spec.lockPath, { killFn });
    if (!info.exists) {
      checks.push(
        makeCheck(spec.id, "storage", "pass", `No ${spec.label} present`, {
          path: spec.lockPath,
        }),
      );
      continue;
    }
    if (info.unreadable) {
      checks.push(
        makeCheck(
          spec.id,
          "storage",
          "fail",
          `Lock file ${spec.label} exists but is unreadable: ${info.error}`,
          {
            path: spec.lockPath,
            remediation: `Inspect permissions on "${spec.lockPath}".`,
          },
        ),
      );
      continue;
    }
    if (info.isStale) {
      const pidPart = info.pid !== null ? `PID ${info.pid} (not running)` : "unknown PID";
      checks.push(
        makeCheck(
          spec.id,
          "storage",
          "warn",
          `Stale lock file ${spec.label} detected (${pidPart}, age ${info.formattedAge})`,
          {
            path: spec.lockPath,
            remediation: `rm -f "${spec.lockPath}"`,
          },
        ),
      );
      continue;
    }
    const pidPart = info.pid !== null ? `PID ${info.pid}` : "unknown PID";
    checks.push(
      makeCheck(
        spec.id,
        "storage",
        "warn",
        `Active lock file ${spec.label} currently held by ${pidPart} for ${info.formattedAge}`,
        {
          path: spec.lockPath,
          remediation: "Wait for the active agent-memory process to finish before running mutating commands.",
        },
      ),
    );
  }
  return checks;
}

function checkApiCredentials(cfg, { checkApi = false } = {}) {
  const hasKey = Boolean(cfg.apiKey);
  const loopback = isLoopbackUrl(cfg.apiUrl);

  if (hasKey) {
    return makeCheck(
      "api.credentials",
      "api",
      "pass",
      `API key configured (source: ${cfg.apiKeySource || "configured"})`,
    );
  }
  if (loopback) {
    return makeCheck(
      "api.credentials",
      "api",
      "pass",
      `No API key configured; loopback endpoint (${cfg.apiUrl}) allows keyless requests`,
    );
  }
  if (!checkApi) {
    return makeCheck(
      "api.credentials",
      "api",
      "warn",
      `No API key configured for non-loopback endpoint (${cfg.apiUrl}); local archive, recent, and search work offline, while dream/sync require an API key`,
      {
        remediation: `export AGENT_MEMORY_API_KEY="<your-api-key>" # or set apiKeyFile in "${cfg.configPath}"`,
      },
    );
  }
  return makeCheck(
    "api.credentials",
    "api",
    "fail",
    `No API key configured for non-loopback endpoint (${cfg.apiUrl})`,
    {
      remediation: `export AGENT_MEMORY_API_KEY="<your-api-key>" # or set apiKeyFile in "${cfg.configPath}"`,
    },
  );
}

async function checkApiEndpoint(cfg, { fetchImpl = fetch } = {}) {
  const rawUrl = String(cfg.apiUrl || "").trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return makeCheck("api.endpoint", "api", "fail", `Invalid apiUrl: ${rawUrl || "(empty)"}`, {
      remediation: `Set a valid OpenAI-compatible apiUrl in "${cfg.configPath}" or export AGENT_MEMORY_API_URL.`,
    });
  }

  const probeUrl = rawUrl.endsWith("/chat/completions")
    ? `${rawUrl.slice(0, -"/chat/completions".length)}/models`
    : parsedUrl.toString();

  const headers = {};
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${String(cfg.apiKey).trim()}`;
  }

  try {
    const res = await fetchImpl(probeUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      return makeCheck(
        "api.endpoint",
        "api",
        "pass",
        `API endpoint reachable (HTTP ${res.status} from ${probeUrl})`,
      );
    }
    if (res.status === 401 || res.status === 403) {
      return makeCheck(
        "api.endpoint",
        "api",
        "fail",
        `API endpoint rejected credentials (HTTP ${res.status} from ${probeUrl})`,
        {
          remediation: `Verify AGENT_MEMORY_API_KEY, OPENAI_API_KEY, or apiKeyFile in "${cfg.configPath}".`,
        },
      );
    }
    if (res.status === 404 || res.status === 405) {
      return makeCheck(
        "api.endpoint",
        "api",
        "warn",
        `API host is reachable but ${probeUrl} returned HTTP ${res.status}`,
        {
          remediation: `Verify apiUrl (${rawUrl}) points to an OpenAI-compatible chat completions endpoint.`,
        },
      );
    }
    return makeCheck(
      "api.endpoint",
      "api",
      "fail",
      `API endpoint returned HTTP ${res.status} from ${probeUrl}`,
      {
        remediation: `Check upstream API availability and apiUrl (${rawUrl}).`,
      },
    );
  } catch (err) {
    const safeMsg = redactSecret(err?.message || String(err), cfg.apiKey);
    return makeCheck(
      "api.endpoint",
      "api",
      "fail",
      `API endpoint unreachable (${probeUrl}): ${safeMsg}`,
      {
        remediation: `Verify network connectivity and apiUrl (${rawUrl}).`,
      },
    );
  }
}

function checkSources(cfg) {
  const checks = [];

  if (isEnabled(cfg.sources?.alma, false)) {
    const dbPath = cfg.sources.alma.dbPath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      checks.push(
        makeCheck(
          "source.alma",
          "sources",
          "warn",
          `Alma source enabled but database not found: ${dbPath}`,
          {
            path: dbPath,
            remediation: `Set sources.alma.dbPath to your Alma chat_threads.db or set sources.alma.enable=false in "${cfg.configPath}".`,
          },
        ),
      );
    } else {
      try {
        const almaInfo = probeSqliteReadonly(dbPath, (db) => {
          const quickCheck = runQuickCheck(db);
          if (!quickCheck.ok) {
            return { quickCheckOk: false, quickCheckDetails: quickCheck.details, hasThreads: false };
          }
          const row = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_threads'")
            .get();
          return { quickCheckOk: true, hasThreads: Boolean(row) };
        });
        if (!almaInfo.quickCheckOk) {
          checks.push(
            makeCheck(
              "source.alma",
              "sources",
              "fail",
              `Alma SQLite database failed PRAGMA quick_check: ${almaInfo.quickCheckDetails}`,
              {
                path: dbPath,
                remediation: `Check SQLite integrity of "${dbPath}", or disable sources.alma in "${cfg.configPath}".`,
              },
            ),
          );
        } else if (almaInfo.hasThreads) {
          checks.push(
            makeCheck(
              "source.alma",
              "sources",
              "pass",
              `Alma SQLite database is readable (quick_check ok): ${dbPath}`,
              { path: dbPath },
            ),
          );
        } else {
          checks.push(
            makeCheck(
              "source.alma",
              "sources",
              "warn",
              `Alma SQLite database is readable but missing chat_threads table: ${dbPath}`,
              {
                path: dbPath,
                remediation: `Verify sources.alma.dbPath points to Alma's chat_threads.db.`,
              },
            ),
          );
        }
      } catch (err) {
        checks.push(
          makeCheck(
            "source.alma",
            "sources",
            "fail",
            `Alma SQLite database is unreadable or corrupt: ${err?.message || err}`,
            {
              path: dbPath,
              remediation: `Check file permissions or SQLite integrity of "${dbPath}", or disable sources.alma in "${cfg.configPath}".`,
            },
          ),
        );
      }
    }
  }

  if (isEnabled(cfg.sources?.obelisk, false)) {
    const dbPath = cfg.sources.obelisk.dbPath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      checks.push(
        makeCheck(
          "source.obelisk",
          "sources",
          "warn",
          `Obelisk optional federation enabled but database not found: ${dbPath}`,
          {
            path: dbPath,
            remediation: `Obelisk is optional. Set sources.obelisk.dbPath or set sources.obelisk.enable=false in "${cfg.configPath}".`,
          },
        ),
      );
    } else {
      try {
        const obeliskInfo = probeSqliteReadonly(dbPath, (db) => {
          const quickCheck = runQuickCheck(db);
          if (!quickCheck.ok) {
            return { quickCheckOk: false, quickCheckDetails: quickCheck.details };
          }
          db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
          return { quickCheckOk: true };
        });
        if (!obeliskInfo.quickCheckOk) {
          checks.push(
            makeCheck(
              "source.obelisk",
              "sources",
              "fail",
              `Obelisk SQLite database failed PRAGMA quick_check: ${obeliskInfo.quickCheckDetails}`,
              {
                path: dbPath,
                remediation: `Check SQLite integrity of "${dbPath}", or disable sources.obelisk in "${cfg.configPath}".`,
              },
            ),
          );
        } else {
          checks.push(
            makeCheck(
              "source.obelisk",
              "sources",
              "pass",
              `Obelisk SQLite database is readable (quick_check ok): ${dbPath}`,
              { path: dbPath },
            ),
          );
        }
      } catch (err) {
        checks.push(
          makeCheck(
            "source.obelisk",
            "sources",
            "fail",
            `Obelisk SQLite database is unreadable or corrupt: ${err?.message || err}`,
            {
              path: dbPath,
              remediation: `Check file permissions or SQLite integrity of "${dbPath}", or disable sources.obelisk in "${cfg.configPath}".`,
            },
          ),
        );
      }
    }
  }

  if (isEnabled(cfg.sources?.antigravity, false)) {
    const brainDir = cfg.sources.antigravity.brainDir;
    if (!brainDir || !fs.existsSync(brainDir)) {
      checks.push(
        makeCheck(
          "source.antigravity",
          "sources",
          "warn",
          `Antigravity source enabled but brain directory not found: ${brainDir}`,
          {
            path: brainDir,
            remediation: `Set sources.antigravity.brainDir or set sources.antigravity.enable=false in "${cfg.configPath}".`,
          },
        ),
      );
    } else {
      try {
        const st = fs.statSync(brainDir);
        if (!st.isDirectory()) {
          throw new Error("path is not a directory");
        }
        fs.accessSync(brainDir, fs.constants.R_OK);
        checks.push(
          makeCheck(
            "source.antigravity",
            "sources",
            "pass",
            `Antigravity brain directory is readable: ${brainDir}`,
            { path: brainDir },
          ),
        );
      } catch (err) {
        checks.push(
          makeCheck(
            "source.antigravity",
            "sources",
            "fail",
            `Antigravity brain directory is unreadable: ${err?.message || err}`,
            {
              path: brainDir,
              remediation: `Ensure "${brainDir}" is a readable directory or disable sources.antigravity in "${cfg.configPath}".`,
            },
          ),
        );
      }
    }
  }

  if (isEnabled(cfg.sources?.claude, false)) {
    const projectsDir = cfg.sources.claude.projectsDir;
    if (!projectsDir || !fs.existsSync(projectsDir)) {
      checks.push(
        makeCheck(
          "source.claude",
          "sources",
          "warn",
          `Claude Code source enabled but projects directory not found: ${projectsDir}`,
          {
            path: projectsDir,
            remediation: `Set sources.claude.projectsDir or set sources.claude.enable=false in "${cfg.configPath}".`,
          },
        ),
      );
    } else {
      try {
        const st = fs.statSync(projectsDir);
        if (!st.isDirectory()) {
          throw new Error("path is not a directory");
        }
        fs.accessSync(projectsDir, fs.constants.R_OK);
        checks.push(
          makeCheck(
            "source.claude",
            "sources",
            "pass",
            `Claude Code projects directory is readable: ${projectsDir}`,
            { path: projectsDir },
          ),
        );
      } catch (err) {
        checks.push(
          makeCheck(
            "source.claude",
            "sources",
            "fail",
            `Claude Code projects directory is unreadable: ${err?.message || err}`,
            {
              path: projectsDir,
              remediation: `Ensure "${projectsDir}" is a readable directory or disable sources.claude in "${cfg.configPath}".`,
            },
          ),
        );
      }
    }
  }

  if (isEnabled(cfg.sources?.codex, false)) {
    const sessionsDir = cfg.sources.codex.sessionsDir;
    if (!sessionsDir || !fs.existsSync(sessionsDir)) {
      checks.push(
        makeCheck(
          "source.codex",
          "sources",
          "warn",
          `Codex CLI source enabled but sessions directory not found: ${sessionsDir}`,
          {
            path: sessionsDir,
            remediation: `Set sources.codex.sessionsDir or set sources.codex.enable=false in "${cfg.configPath}".`,
          },
        ),
      );
    } else {
      try {
        const st = fs.statSync(sessionsDir);
        if (!st.isDirectory()) {
          throw new Error("path is not a directory");
        }
        fs.accessSync(sessionsDir, fs.constants.R_OK);
        checks.push(
          makeCheck(
            "source.codex",
            "sources",
            "pass",
            `Codex CLI sessions directory is readable: ${sessionsDir}`,
            { path: sessionsDir },
          ),
        );
      } catch (err) {
        checks.push(
          makeCheck(
            "source.codex",
            "sources",
            "fail",
            `Codex CLI sessions directory is unreadable: ${err?.message || err}`,
            {
              path: sessionsDir,
              remediation: `Ensure "${sessionsDir}" is a readable directory or disable sources.codex in "${cfg.configPath}".`,
            },
          ),
        );
      }
    }
  }

  if (isEnabled(cfg.sources?.cursor, false)) {
    const storageDir = cfg.sources.cursor.storageDir;
    if (!storageDir || !fs.existsSync(storageDir)) {
      checks.push(
        makeCheck(
          "source.cursor",
          "sources",
          "warn",
          `Cursor source enabled but storage path not found: ${storageDir}`,
          {
            path: storageDir,
            remediation: `Set sources.cursor.storageDir or set sources.cursor.enable=false in "${cfg.configPath}".`,
          },
        ),
      );
    } else {
      try {
        fs.accessSync(storageDir, fs.constants.R_OK);
        const dbs = discoverCursorDbPaths(storageDir);
        if (dbs.length === 0) {
          checks.push(
            makeCheck(
              "source.cursor",
              "sources",
              "warn",
              `Cursor storage path is readable but no state.vscdb found: ${storageDir}`,
              {
                path: storageDir,
                remediation: `Verify sources.cursor.storageDir points to Cursor's User storage directory or state.vscdb.`,
              },
            ),
          );
        } else {
          for (const entry of dbs) {
            probeSqliteReadonly(entry.dbPath, (db) => {
              db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
            });
          }
          checks.push(
            makeCheck(
              "source.cursor",
              "sources",
              "pass",
              `Cursor storage is readable (${dbs.length} SQLite database${dbs.length === 1 ? "" : "s"}): ${storageDir}`,
              { path: storageDir },
            ),
          );
        }
      } catch (err) {
        checks.push(
          makeCheck(
            "source.cursor",
            "sources",
            "fail",
            `Cursor storage is unreadable or corrupt: ${err?.message || err}`,
            {
              path: storageDir,
              remediation: `Check read permissions or SQLite integrity under "${storageDir}", or disable sources.cursor in "${cfg.configPath}".`,
            },
          ),
        );
      }
    }
  }

  return checks;
}

function checkMcpConfig(id, targetLabel, jsonPath, serverName, { rootKey = "mcpServers" } = {}) {
  if (!jsonPath || !fs.existsSync(jsonPath)) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP config not found: ${jsonPath}`,
      {
        path: jsonPath,
        remediation: "agent-memory install-targets",
      },
    );
  }
  let raw;
  try {
    raw = fs.readFileSync(jsonPath, "utf8").trim();
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config is unreadable: ${err?.message || err}`,
      {
        path: jsonPath,
        remediation: `Check read permissions on "${jsonPath}".`,
      },
    );
  }
  if (!raw) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP config is empty; server "${serverName}" is not registered`,
      {
        path: jsonPath,
        remediation: "agent-memory install-targets",
      },
    );
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config contains invalid JSON: ${err?.message || err}`,
      {
        path: jsonPath,
        remediation: `Fix JSON syntax in "${jsonPath}" and run \`agent-memory install-targets\`.`,
      },
    );
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config root must be a JSON object`,
      {
        path: jsonPath,
        remediation: `Fix "${jsonPath}" so its root is a JSON object, then run \`agent-memory install-targets\`.`,
      },
    );
  }
  const serversMap =
    doc[rootKey] && typeof doc[rootKey] === "object" && !Array.isArray(doc[rootKey])
      ? doc[rootKey]
      : null;
  const server = serversMap ? serversMap[serverName] : null;
  if (!server || typeof server !== "object" || !server.command) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP server "${serverName}" is not registered in ${jsonPath}`,
      {
        path: jsonPath,
        remediation: "agent-memory install-targets",
      },
    );
  }
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} MCP server "${serverName}" registered (${server.command})`,
    { path: jsonPath },
  );
}

function checkMarkerFile(id, targetLabel, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} memory file not found: ${filePath}`,
      {
        path: filePath,
        remediation: "agent-memory inject",
      },
    );
  }
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file is unreadable: ${err?.message || err}`,
      {
        path: filePath,
        remediation: `Check read permissions on "${filePath}".`,
      },
    );
  }
  const marker = inspectMarkerBlock(content);

  if (marker.status === "unmatched_begin") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has unmatched ${MARKER_BEGIN} without ${MARKER_END}`,
      {
        path: filePath,
        remediation: `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`,
      },
    );
  }
  if (marker.status === "stray_end") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has stray ${MARKER_END} without ${MARKER_BEGIN}`,
      {
        path: filePath,
        remediation: `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`,
      },
    );
  }
  if (marker.status === "reversed") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has ${MARKER_END} before ${MARKER_BEGIN}`,
      {
        path: filePath,
        remediation: `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`,
      },
    );
  }
  if (marker.status === "valid") {
    return makeCheck(
      id,
      "targets",
      "pass",
      `${targetLabel} marker block is valid: ${filePath}`,
      { path: filePath },
    );
  }
  return makeCheck(
    id,
    "targets",
    "warn",
    `${targetLabel} memory file exists without an agent-memory marker block yet`,
    {
      path: filePath,
      remediation: "agent-memory inject",
    },
  );
}

function validateBasicTomlSyntax(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  let inMulti = null;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    const trimmed = line.trim();

    if (!inMulti) {
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (bracketDepth === 0 && braceDepth === 0) {
        if (trimmed.startsWith("[")) {
          const isArrayTable = trimmed.startsWith("[[");
          const closeToken = isArrayTable ? "]]" : "]";
          const openLen = isArrayTable ? 2 : 1;
          let inQuote = null;
          let escaped = false;
          let closeIdx = -1;
          for (let i = openLen; i < trimmed.length; i += 1) {
            const ch = trimmed[i];
            if (inQuote === '"') {
              if (escaped) escaped = false;
              else if (ch === "\\") escaped = true;
              else if (ch === '"') inQuote = null;
            } else if (inQuote === "'") {
              if (ch === "'") inQuote = null;
            } else if (ch === '"' || ch === "'") {
              inQuote = ch;
            } else if (ch === "#") {
              break;
            } else if (trimmed.startsWith(closeToken, i)) {
              closeIdx = i;
              break;
            }
          }
          if (closeIdx === -1) {
            return { ok: false, error: `unclosed table header on line ${lineNo}` };
          }
          const inner = trimmed.slice(openLen, closeIdx).trim();
          const after = trimmed.slice(closeIdx + closeToken.length).trim();
          if (!inner || (after && !after.startsWith("#"))) {
            return { ok: false, error: `malformed table header on line ${lineNo}` };
          }
          continue;
        }
        if (!trimmed.includes("=")) {
          return { ok: false, error: `expected key = value or table header on line ${lineNo}` };
        }
      }
    }

    let i = 0;
    while (i < line.length) {
      if (inMulti) {
        if (inMulti === '"""' && line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line.startsWith(inMulti, i)) {
          inMulti = null;
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }
      const ch = line[i];
      if (ch === "#") break;
      if (line.startsWith('"""', i)) {
        inMulti = '"""';
        i += 3;
        continue;
      }
      if (line.startsWith("'''", i)) {
        inMulti = "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i += 1;
        let closed = false;
        while (i < line.length) {
          if (line[i] === "\\") i += 2;
          else if (line[i] === '"') {
            i += 1;
            closed = true;
            break;
          } else {
            i += 1;
          }
        }
        if (!closed) {
          return { ok: false, error: `unclosed double-quoted string on line ${lineNo}` };
        }
        continue;
      }
      if (ch === "'") {
        const end = line.indexOf("'", i + 1);
        if (end === -1) {
          return { ok: false, error: `unclosed single-quoted string on line ${lineNo}` };
        }
        i = end + 1;
        continue;
      }
      if (ch === "[") bracketDepth += 1;
      else if (ch === "]") {
        bracketDepth -= 1;
        if (bracketDepth < 0) {
          return { ok: false, error: `unexpected ']' on line ${lineNo}` };
        }
      } else if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth < 0) {
          return { ok: false, error: `unexpected '}' on line ${lineNo}` };
        }
      }
      i += 1;
    }
  }

  if (inMulti) return { ok: false, error: `unclosed multiline string (${inMulti})` };
  if (bracketDepth !== 0) return { ok: false, error: "unclosed array bracket '['" };
  if (braceDepth !== 0) return { ok: false, error: "unclosed inline table brace '{'" };
  return { ok: true };
}

function checkCodexMcpToml(id, targetLabel, tomlPath, serverName) {
  if (!tomlPath || !fs.existsSync(tomlPath)) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP config not found: ${tomlPath}`,
      {
        path: tomlPath,
        remediation: "agent-memory install-targets --target codex",
      },
    );
  }
  let raw;
  try {
    raw = fs.readFileSync(tomlPath, "utf8");
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config is unreadable: ${err?.message || err}`,
      {
        path: tomlPath,
        remediation: `Check read permissions on "${tomlPath}".`,
      },
    );
  }
  const syntax = validateBasicTomlSyntax(raw);
  if (!syntax.ok) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config contains invalid TOML: ${syntax.error}`,
      {
        path: tomlPath,
        remediation: `Fix TOML syntax in "${tomlPath}" and run \`agent-memory install-targets --target codex\`.`,
      },
    );
  }
  const { found, command: commandValue } = inspectCodexMcpToml(raw, serverName);
  if (!found || !commandValue) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP server "${serverName}" is not registered in ${tomlPath}`,
      {
        path: tomlPath,
        remediation: "agent-memory install-targets --target codex",
      },
    );
  }
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} MCP server "${serverName}" registered (${commandValue})`,
    { path: tomlPath },
  );
}

function checkPiExtension(extPath) {
  if (!extPath || !fs.existsSync(extPath)) {
    return makeCheck(
      "target.pi.extension",
      "targets",
      "warn",
      `Pi extension not installed: ${extPath}`,
      {
        path: extPath,
        remediation: "agent-memory install-targets",
      },
    );
  }
  try {
    fs.accessSync(extPath, fs.constants.R_OK);
    return makeCheck(
      "target.pi.extension",
      "targets",
      "pass",
      `Pi extension installed and readable: ${extPath}`,
      { path: extPath },
    );
  } catch (err) {
    return makeCheck(
      "target.pi.extension",
      "targets",
      "fail",
      `Pi extension exists but is unreadable: ${err?.message || err}`,
      {
        path: extPath,
        remediation: `Check read permissions on "${extPath}" or re-run \`agent-memory install-targets\`.`,
      },
    );
  }
}

function hasMcpJsonServerEntry(jsonPath, serverName, { rootKey = "mcpServers" } = {}) {
  if (!jsonPath || !fs.existsSync(jsonPath)) return false;
  try {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (!raw) return false;
    const doc = JSON.parse(raw);
    const serversMap =
      doc && typeof doc === "object" && !Array.isArray(doc) ? doc[rootKey] : null;
    return Boolean(
      serversMap &&
        typeof serversMap === "object" &&
        !Array.isArray(serversMap) &&
        Object.hasOwn(serversMap, serverName),
    );
  } catch {
    return false;
  }
}

function hasCodexTomlServerEntry(tomlPath, serverName) {
  if (!tomlPath || !fs.existsSync(tomlPath)) return false;
  try {
    const raw = fs.readFileSync(tomlPath, "utf8");
    const escaped = String(serverName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headerRe = new RegExp(
      `^\\s*\\[\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\]\\s*(?:#.*)?$`,
      "m",
    );
    return headerRe.test(raw);
  } catch {
    return false;
  }
}

function hasMarkerTag(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return inspectMarkerBlock(raw).status !== "missing";
  } catch {
    return false;
  }
}

function toUnmanagedTargetCheck(check, targetName, configPath) {
  const unmanagedRemediation = `Enable targets.${targetName} in "${configPath}" or run \`agent-memory uninstall-targets --target ${targetName}\``;
  if (check.status === "pass") {
    return makeCheck(
      check.id,
      "targets",
      "warn",
      `${check.message} (installed on disk but targets.${targetName} is disabled in config)`,
      {
        ...(check.path ? { path: check.path } : {}),
        unmanaged: true,
        remediation: unmanagedRemediation,
      },
    );
  }
  return makeCheck(
    check.id,
    "targets",
    check.status,
    `${check.message} (targets.${targetName} is disabled in config)`,
    {
      ...(check.path ? { path: check.path } : {}),
      unmanaged: true,
      remediation: check.remediation
        ? `${check.remediation} — or ${unmanagedRemediation}`
        : unmanagedRemediation,
    },
  );
}

function checkTargetBudget(id, targetLabel, targetName, targetCfg, filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const marker = inspectMarkerBlock(content);
  if (marker.status !== "valid") return null;

  const block = content.slice(marker.beginIndex, marker.endEnd);
  const bytes = Buffer.byteLength(block, "utf8");
  const fileBytes = Buffer.byteLength(content, "utf8");
  const chars = block.length;
  const estimatedTokens = estimateTokens(block);
  const profile = resolveTargetProfile(targetName, targetCfg);
  const maxBytes = resolveTargetMaxBytes(targetName, targetCfg);
  const hostSafetyMaxBytes = TARGET_HOST_SAFETY_BYTES[targetName] ?? null;

  const details = {
    path: filePath,
    profile,
    bytes,
    fileBytes,
    chars,
    estimatedTokens,
    maxBytes,
    hostSafetyMaxBytes,
  };

  if (hostSafetyMaxBytes !== null && (fileBytes > hostSafetyMaxBytes || bytes > hostSafetyMaxBytes)) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} [${profile}] ${bytes} B block / ${fileBytes} B file / ${chars} chars (~${estimatedTokens} tok) exceeds host safety threshold ${hostSafetyMaxBytes} B${maxBytes !== null ? ` (maxBytes: ${maxBytes} B)` : ""}`,
      {
        ...details,
        remediation: `Lower targets.${targetName}.maxBytes below ${hostSafetyMaxBytes} (or use profile: "compact") and run \`agent-memory inject\`.`,
      },
    );
  }
  if (maxBytes !== null && bytes > maxBytes) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} [${profile}] ${bytes} B / ${chars} chars (~${estimatedTokens} tok) exceeds maxBytes budget ${maxBytes} B`,
      {
        ...details,
        remediation: "agent-memory inject",
      },
    );
  }
  const budgetNote = maxBytes !== null ? `${bytes}/${maxBytes} B` : `${bytes} B`;
  const safetyNote = hostSafetyMaxBytes !== null ? `, host limit ${hostSafetyMaxBytes} B` : "";
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} [${profile}] ${chars} chars (~${estimatedTokens} tok) within budget (${budgetNote}${safetyNote})`,
    details,
  );
}

function checkExplicitMemoriesBudget(cfg) {
  if (!isEnabled(cfg?.explicitMemories, true)) return null;
  if (!cfg?.archiveDbPath || !fs.existsSync(cfg.archiveDbPath)) return null;
  try {
    const active = probeSqliteReadonly(cfg.archiveDbPath, (db) => {
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'explicit_memories'")
        .get();
      if (!table) return [];
      return db
        .prepare(
          "SELECT id, content, category, project, created_at, updated_at FROM explicit_memories WHERE status = 'active' ORDER BY updated_at_ms DESC, id DESC LIMIT 200",
        )
        .all();
    });
    const budget = inspectExplicitMemoriesBudget(cfg, active);
    if (budget.totalCount === 0) return null;
    const details = {
      totalCount: budget.totalCount,
      shownCount: budget.shownCount,
      omittedCount: budget.omittedCount,
      usedChars: budget.usedChars,
      maxTotalChars: budget.maxTotalChars,
    };
    if (budget.omittedCount > 0) {
      return makeCheck(
        "explicit.budget",
        "storage",
        "warn",
        `Pinned explicit memories overflowed explicitMemories.maxTotalChars (${budget.maxTotalChars}): ${budget.shownCount}/${budget.totalCount} shown, ${budget.omittedCount} omitted`,
        {
          ...details,
          remediation: "Increase explicitMemories.maxTotalChars or consolidate/forget stale pinned memories with `agent-memory forget`.",
        },
      );
    }
    return makeCheck(
      "explicit.budget",
      "storage",
      "pass",
      `Pinned explicit memories fit within budget (${budget.usedChars}/${budget.maxTotalChars} chars, ${budget.totalCount} active)`,
      details,
    );
  } catch {
    return null;
  }
}

function checkTargets(cfg) {
  const checks = [];

  // Alma
  if (cfg.targets?.alma) {
    const mcpPath = cfg.targets.alma.dir ? path.join(cfg.targets.alma.dir, "mcp.json") : null;
    const serverName = cfg.targets.alma.mcpServerName || "agent-memory";
    const markerPath = cfg.targets.alma.memoryFile;
    const skip = shouldSkipMissingTarget("alma", cfg.targets.alma);
    if (!skip.skip) {
      checks.push(checkMcpConfig("target.alma.mcp", "Alma", mcpPath, serverName));
      if (markerPath) {
        checks.push(checkMarkerFile("target.alma.markers", "Alma", markerPath));
        const budgetCheck = checkTargetBudget("target.alma.budget", "Alma", "alma", cfg.targets.alma, markerPath);
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasMcpJsonServerEntry(mcpPath, serverName)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMcpConfig("target.alma.mcp", "Alma", mcpPath, serverName),
            "alma",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(markerPath)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.alma.markers", "Alma", markerPath),
            "alma",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // Antigravity
  if (cfg.targets?.antigravity) {
    const mcpPath = cfg.targets.antigravity.mcpConfigPath;
    const serverName = cfg.targets.antigravity.mcpServerName || "agent-memory";
    const markerPath = cfg.targets.antigravity.geminiFile;
    const skip = shouldSkipMissingTarget("antigravity", cfg.targets.antigravity);
    if (!skip.skip) {
      checks.push(checkMcpConfig("target.antigravity.mcp", "Antigravity", mcpPath, serverName));
      if (markerPath) {
        checks.push(checkMarkerFile("target.antigravity.markers", "Antigravity", markerPath));
        const budgetCheck = checkTargetBudget(
          "target.antigravity.budget",
          "Antigravity",
          "antigravity",
          cfg.targets.antigravity,
          markerPath,
        );
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasMcpJsonServerEntry(mcpPath, serverName)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMcpConfig("target.antigravity.mcp", "Antigravity", mcpPath, serverName),
            "antigravity",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(markerPath)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.antigravity.markers", "Antigravity", markerPath),
            "antigravity",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // Pi
  if (cfg.targets?.pi) {
    const extPath = cfg.targets.pi.dir
      ? path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts")
      : null;
    const markerPath = cfg.targets.pi.agentsFile;
    const skip = shouldSkipMissingTarget("pi", cfg.targets.pi);
    if (!skip.skip) {
      checks.push(checkPiExtension(extPath));
      if (markerPath) {
        checks.push(checkMarkerFile("target.pi.markers", "Pi", markerPath));
        const budgetCheck = checkTargetBudget("target.pi.budget", "Pi", "pi", cfg.targets.pi, markerPath);
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (extPath && fs.existsSync(extPath)) {
        checks.push(toUnmanagedTargetCheck(checkPiExtension(extPath), "pi", cfg.configPath));
      }
      if (hasMarkerTag(markerPath)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.pi.markers", "Pi", markerPath),
            "pi",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // Claude
  if (cfg.targets?.claude) {
    const mcpPath = cfg.targets.claude.mcpConfigPath;
    const serverName = cfg.targets.claude.mcpServerName || "agent-memory";
    const markerPath = cfg.targets.claude.claudeFile;
    const skip = shouldSkipMissingTarget("claude", cfg.targets.claude);
    if (!skip.skip) {
      checks.push(checkMcpConfig("target.claude.mcp", "Claude", mcpPath, serverName));
      if (cfg.targets.claude.injectPrompt !== false && markerPath) {
        checks.push(checkMarkerFile("target.claude.markers", "Claude", markerPath));
        const budgetCheck = checkTargetBudget(
          "target.claude.budget",
          "Claude",
          "claude",
          cfg.targets.claude,
          markerPath,
        );
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasMcpJsonServerEntry(mcpPath, serverName)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMcpConfig("target.claude.mcp", "Claude", mcpPath, serverName),
            "claude",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(markerPath)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.claude.markers", "Claude", markerPath),
            "claude",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // Codex
  if (cfg.targets?.codex) {
    const tomlPath = cfg.targets.codex.configPath;
    const serverName = cfg.targets.codex.mcpServerName || "agent-memory";
    const markerPath = cfg.targets.codex.agentsFile;
    const skip = shouldSkipMissingTarget("codex", cfg.targets.codex);
    if (!skip.skip) {
      checks.push(checkCodexMcpToml("target.codex.mcp", "Codex", tomlPath, serverName));
      if (cfg.targets.codex.injectPrompt !== false && markerPath) {
        checks.push(checkMarkerFile("target.codex.markers", "Codex", markerPath));
        const budgetCheck = checkTargetBudget(
          "target.codex.budget",
          "Codex",
          "codex",
          cfg.targets.codex,
          markerPath,
        );
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasCodexTomlServerEntry(tomlPath, serverName)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkCodexMcpToml("target.codex.mcp", "Codex", tomlPath, serverName),
            "codex",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(markerPath)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.codex.markers", "Codex", markerPath),
            "codex",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // Cursor
  if (cfg.targets?.cursor) {
    const mcpPath = cfg.targets.cursor.mcpConfigPath;
    const serverName = cfg.targets.cursor.mcpServerName || "agent-memory";
    const skip = shouldSkipMissingTarget("cursor", cfg.targets.cursor);
    if (!skip.skip) {
      checks.push(checkMcpConfig("target.cursor.mcp", "Cursor", mcpPath, serverName));
      if (cfg.targets.cursor.injectPrompt !== false && cfg.targets.cursor.rulesFile) {
        checks.push(checkMarkerFile("target.cursor.markers", "Cursor", cfg.targets.cursor.rulesFile));
        const budgetCheck = checkTargetBudget(
          "target.cursor.budget",
          "Cursor",
          "cursor",
          cfg.targets.cursor,
          cfg.targets.cursor.rulesFile,
        );
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasMcpJsonServerEntry(mcpPath, serverName)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMcpConfig("target.cursor.mcp", "Cursor", mcpPath, serverName),
            "cursor",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(cfg.targets.cursor.rulesFile)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.cursor.markers", "Cursor", cfg.targets.cursor.rulesFile),
            "cursor",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // VS Code
  if (cfg.targets?.vscode) {
    const mcpPath = cfg.targets.vscode.mcpConfigPath;
    const serverName = cfg.targets.vscode.mcpServerName || "agent-memory";
    const skip = shouldSkipMissingTarget("vscode", cfg.targets.vscode);
    if (!skip.skip) {
      checks.push(checkMcpConfig("target.vscode.mcp", "VS Code", mcpPath, serverName, { rootKey: "servers" }));
      if (cfg.targets.vscode.injectPrompt !== false && cfg.targets.vscode.instructionsFile) {
        checks.push(checkMarkerFile("target.vscode.markers", "VS Code", cfg.targets.vscode.instructionsFile));
        const budgetCheck = checkTargetBudget(
          "target.vscode.budget",
          "VS Code",
          "vscode",
          cfg.targets.vscode,
          cfg.targets.vscode.instructionsFile,
        );
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasMcpJsonServerEntry(mcpPath, serverName, { rootKey: "servers" })) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMcpConfig("target.vscode.mcp", "VS Code", mcpPath, serverName, { rootKey: "servers" }),
            "vscode",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(cfg.targets.vscode.instructionsFile)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.vscode.markers", "VS Code", cfg.targets.vscode.instructionsFile),
            "vscode",
            cfg.configPath,
          ),
        );
      }
    }
  }

  // Windsurf
  if (cfg.targets?.windsurf) {
    const mcpPath = cfg.targets.windsurf.mcpConfigPath;
    const serverName = cfg.targets.windsurf.mcpServerName || "agent-memory";
    const skip = shouldSkipMissingTarget("windsurf", cfg.targets.windsurf);
    if (!skip.skip) {
      checks.push(checkMcpConfig("target.windsurf.mcp", "Windsurf", mcpPath, serverName));
      if (cfg.targets.windsurf.injectPrompt !== false && cfg.targets.windsurf.rulesFile) {
        checks.push(checkMarkerFile("target.windsurf.markers", "Windsurf", cfg.targets.windsurf.rulesFile));
        const budgetCheck = checkTargetBudget(
          "target.windsurf.budget",
          "Windsurf",
          "windsurf",
          cfg.targets.windsurf,
          cfg.targets.windsurf.rulesFile,
        );
        if (budgetCheck) checks.push(budgetCheck);
      }
    } else if (skip.disabled) {
      if (hasMcpJsonServerEntry(mcpPath, serverName)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMcpConfig("target.windsurf.mcp", "Windsurf", mcpPath, serverName),
            "windsurf",
            cfg.configPath,
          ),
        );
      }
      if (hasMarkerTag(cfg.targets.windsurf.rulesFile)) {
        checks.push(
          toUnmanagedTargetCheck(
            checkMarkerFile("target.windsurf.markers", "Windsurf", cfg.targets.windsurf.rulesFile),
            "windsurf",
            cfg.configPath,
          ),
        );
      }
    }
  }

  return checks;
}

async function applyDoctorFixes(
  cfg,
  { killFn = process.kill, fetchImpl = fetch, piExtensionSrc = DEFAULT_PI_EXT } = {},
) {
  const applied = [];
  const skipped = [];

  // 1. Create missing dataDir with mode 0o700
  if (cfg.dataDir && !fs.existsSync(cfg.dataDir)) {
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

  // 2. Remove stale lock files where isStale is true (never remove active locks)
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

  // 3. Rebuild drifted FTS5 indexes when PRAGMA quick_check passes and no active lock is held
  if (cfg.archiveDbPath && fs.existsSync(cfg.archiveDbPath)) {
    const archiveInfo = inspectArchiveDb(cfg.archiveDbPath);
    if (!archiveInfo.quickCheckOk) {
      skipped.push({
        id: "storage.archiveDb",
        action: "rebuild_fts5",
        path: cfg.archiveDbPath,
        reason: "PRAGMA quick_check failed",
        message: `Skipped FTS5 rebuild because archive.sqlite failed PRAGMA quick_check: ${archiveInfo.check.message}`,
      });
    } else if (archiveInfo.hasCoreTables && archiveInfo.ftsDrifted) {
      if (hasActiveLock) {
        skipped.push({
          id: "storage.archiveDb",
          action: "rebuild_fts5",
          path: cfg.archiveDbPath,
          reason: "active lock held",
          message: "Skipped FTS5 rebuild because an active lock file is held",
        });
      } else {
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
    }
  }

  // 4. Repair enabled targets missing MCP or Pi extension registrations,
  //    skipping targets with syntactically corrupt JSON, TOML, or marker files.
  const targetDefs = [
    {
      name: "alma",
      resultKey: "almaMcp",
      primaryCheck: () =>
        checkMcpConfig(
          "target.alma.mcp",
          "Alma",
          cfg.targets.alma.dir ? path.join(cfg.targets.alma.dir, "mcp.json") : null,
          cfg.targets.alma.mcpServerName || "agent-memory",
        ),
      markerCheck: () =>
        cfg.targets.alma.memoryFile
          ? checkMarkerFile("target.alma.markers", "Alma", cfg.targets.alma.memoryFile)
          : null,
    },
    {
      name: "antigravity",
      resultKey: "antigravityMcp",
      primaryCheck: () =>
        checkMcpConfig(
          "target.antigravity.mcp",
          "Antigravity",
          cfg.targets.antigravity.mcpConfigPath,
          cfg.targets.antigravity.mcpServerName || "agent-memory",
        ),
      markerCheck: () =>
        cfg.targets.antigravity.geminiFile
          ? checkMarkerFile(
              "target.antigravity.markers",
              "Antigravity",
              cfg.targets.antigravity.geminiFile,
            )
          : null,
    },
    {
      name: "pi",
      resultKey: "piExtension",
      primaryCheck: () =>
        checkPiExtension(
          cfg.targets.pi.dir
            ? path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts")
            : null,
        ),
      markerCheck: () =>
        cfg.targets.pi.agentsFile
          ? checkMarkerFile("target.pi.markers", "Pi", cfg.targets.pi.agentsFile)
          : null,
    },
    {
      name: "claude",
      resultKey: "claudeMcp",
      primaryCheck: () =>
        checkMcpConfig(
          "target.claude.mcp",
          "Claude",
          cfg.targets.claude.mcpConfigPath,
          cfg.targets.claude.mcpServerName || "agent-memory",
        ),
      markerCheck: () =>
        cfg.targets.claude.injectPrompt !== false && cfg.targets.claude.claudeFile
          ? checkMarkerFile("target.claude.markers", "Claude", cfg.targets.claude.claudeFile)
          : null,
    },
    {
      name: "codex",
      resultKey: "codexMcp",
      primaryCheck: () =>
        checkCodexMcpToml(
          "target.codex.mcp",
          "Codex",
          cfg.targets.codex.configPath,
          cfg.targets.codex.mcpServerName || "agent-memory",
        ),
      markerCheck: () =>
        cfg.targets.codex.injectPrompt !== false && cfg.targets.codex.agentsFile
          ? checkMarkerFile("target.codex.markers", "Codex", cfg.targets.codex.agentsFile)
          : null,
    },
    {
      name: "cursor",
      resultKey: "cursorMcp",
      primaryCheck: () =>
        checkMcpConfig(
          "target.cursor.mcp",
          "Cursor",
          cfg.targets.cursor.mcpConfigPath,
          cfg.targets.cursor.mcpServerName || "agent-memory",
        ),
      markerCheck: () => null,
    },
    {
      name: "vscode",
      resultKey: "vscodeMcp",
      primaryCheck: () =>
        checkMcpConfig(
          "target.vscode.mcp",
          "VS Code",
          cfg.targets.vscode.mcpConfigPath,
          cfg.targets.vscode.mcpServerName || "agent-memory",
          { rootKey: "servers" },
        ),
      markerCheck: () =>
        cfg.targets.vscode.injectPrompt !== false && cfg.targets.vscode.instructionsFile
          ? checkMarkerFile("target.vscode.markers", "VS Code", cfg.targets.vscode.instructionsFile)
          : null,
    },
    {
      name: "windsurf",
      resultKey: "windsurfMcp",
      primaryCheck: () =>
        checkMcpConfig(
          "target.windsurf.mcp",
          "Windsurf",
          cfg.targets.windsurf.mcpConfigPath,
          cfg.targets.windsurf.mcpServerName || "agent-memory",
        ),
      markerCheck: () =>
        cfg.targets.windsurf.injectPrompt !== false && cfg.targets.windsurf.rulesFile
          ? checkMarkerFile("target.windsurf.markers", "Windsurf", cfg.targets.windsurf.rulesFile)
          : null,
    },
  ];

  const targetsToInstall = [];
  for (const def of targetDefs) {
    const targetCfg = cfg.targets?.[def.name];
    if (!isEnabled(targetCfg, false)) continue;

    const primary = def.primaryCheck();
    const marker = def.markerCheck();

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

  if (targetsToInstall.length > 0) {
    const res = await installTargetIntegrations(cfg, {
      targets: targetsToInstall.map((d) => d.name),
      piExtensionSrc,
      fetchImpl,
    });
    for (const def of targetsToInstall) {
      const step = res?.[def.resultKey];
      const checkId = def.name === "pi" ? "target.pi.extension" : `target.${def.name}.mcp`;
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

  return { applied, skipped };
}

function summarizeChecks(checks, { fixes = null } = {}) {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const c of checks) {
    if (c.status === "pass") pass += 1;
    else if (c.status === "warn") warn += 1;
    else fail += 1;
  }
  return {
    ok: fail === 0,
    summary: { total: checks.length, pass, warn, fail },
    checks,
    ...(fixes ? { fixes } : {}),
  };
}

export async function runDoctor({
  configPath = null,
  language = null,
  cfg = null,
  checkApi = false,
  fix = false,
  piExtensionSrc = DEFAULT_PI_EXT,
  fetchImpl = fetch,
  killFn = process.kill,
} = {}) {
  // 1. Start async runtime git probe before synchronous runtime & config checks
  const runtimeGitPromise = checkRuntimeGit();
  const runtimeSqliteCheck = checkRuntimeSqlite();

  // 2. Configuration loading & validation
  let resolvedCfg = cfg;
  if (!resolvedCfg) {
    try {
      resolvedCfg = loadConfig(buildConfigOverrides({ configPath, language }));
    } catch (err) {
      const runtimeGitCheck = await runtimeGitPromise;
      return summarizeChecks([
        runtimeSqliteCheck,
        runtimeGitCheck,
        makeCheck(
          "config.file",
          "config",
          "fail",
          err instanceof Error ? err.message : String(err),
          {
            ...(configPath ? { path: configPath } : {}),
            remediation: configPath
              ? `Verify that "${configPath}" exists and contains valid JSON.`
              : "Verify your config.json syntax or unset AGENT_MEMORY_CONFIG.",
          },
        ),
      ], {
        fixes: fix ? { applied: [], skipped: [] } : null,
      });
    }
  }

  let fixes = null;
  if (fix) {
    fixes = await applyDoctorFixes(resolvedCfg, { killFn, fetchImpl, piExtensionSrc });
  }

  // Kick off async API probe (optional) and memory repo git check before sync local checks
  const apiEndpointPromise = checkApi
    ? checkApiEndpoint(resolvedCfg, { fetchImpl })
    : null;
  const memoryRepoPromise = checkMemoryRepo(resolvedCfg.repoDir);

  const configFileCheck = resolvedCfg.configLoaded
    ? makeCheck("config.file", "config", "pass", `Config loaded from ${resolvedCfg.configPath}`, {
        path: resolvedCfg.configPath,
      })
    : makeCheck(
        "config.file",
        "config",
        "pass",
        `Using built-in defaults (no config file at ${resolvedCfg.configPath})`,
        { path: resolvedCfg.configPath },
      );

  const warnings = Array.isArray(resolvedCfg.configWarnings) ? resolvedCfg.configWarnings : [];
  const configWarningsCheck =
    warnings.length > 0
      ? makeCheck(
          "config.warnings",
          "config",
          "warn",
          `${warnings.length} config warning${warnings.length === 1 ? "" : "s"}: ${warnings.map((w) => w.message).join("; ")}`,
          {
            path: resolvedCfg.configPath,
            remediation: `Review and fix the warned keys or apiKeyFile in "${resolvedCfg.configPath}", then run \`agent-memory config\`.`,
          },
        )
      : makeCheck("config.warnings", "config", "pass", "No configuration warnings");

  // 3. API credentials
  const apiCredentialsCheck = checkApiCredentials(resolvedCfg, { checkApi });

  // 4. Synchronous storage, archive DB, and lock file checks
  const dataDirCheck = checkDataDirWritability(resolvedCfg.dataDir);
  const archiveDbCheck = checkArchiveDb(resolvedCfg.archiveDbPath);
  const lockChecks = checkLocks(resolvedCfg, { killFn });

  // 5. Enabled sources & targets
  const explicitBudgetCheck = checkExplicitMemoriesBudget(resolvedCfg);
  const sourceChecks = checkSources(resolvedCfg);
  const targetChecks = checkTargets(resolvedCfg);

  // Await concurrent async checks and assemble in the exact original order
  const [runtimeGitCheck, apiEndpointCheck, memoryRepoCheck] = await Promise.all([
    runtimeGitPromise,
    apiEndpointPromise,
    memoryRepoPromise,
  ]);

  const checks = [
    runtimeSqliteCheck,
    runtimeGitCheck,
    configFileCheck,
    configWarningsCheck,
    apiCredentialsCheck,
    ...(apiEndpointCheck ? [apiEndpointCheck] : []),
    dataDirCheck,
    archiveDbCheck,
    ...(explicitBudgetCheck ? [explicitBudgetCheck] : []),
    memoryRepoCheck,
    ...lockChecks,
    ...sourceChecks,
    ...targetChecks,
  ];

  return summarizeChecks(checks, { fixes });
}
