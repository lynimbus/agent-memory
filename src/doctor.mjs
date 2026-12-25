/**
 * Read-only configuration inspection (`config`) and environment/health
 * diagnostics (`doctor`).
 *
 * Guardrails:
 *   - Strictly read-only: never creates directories/files or mutates state.
 *   - Never prints or returns raw API keys or bearer tokens.
 *   - Offline and fast by default; network probes run only with `checkApi: true`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { discoverCursorDbPaths } from "./collectors.mjs";
import { isEnabled, loadConfig } from "./config.mjs";
import { withReadonlyDb } from "./store.mjs";
import { inspectLockFile, MARKER_BEGIN, MARKER_END } from "./utils.mjs";

const MARKER_BEGIN_RE = /<!--\s*agent-memory\s*:\s*begin\s*-->/i;
const MARKER_END_RE = /<!--\s*agent-memory\s*:\s*end\s*-->/i;

function isLoopbackUrl(apiUrl) {
  try {
    const { hostname } = new URL(String(apiUrl || ""));
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

function redactSecret(text, secret) {
  const s = String(text ?? "");
  if (!secret || typeof secret !== "string") return s;
  const trimmed = secret.trim();
  if (!trimmed) return s;
  return s.replaceAll(trimmed, "[REDACTED]");
}

/**
 * Produce a strictly redacted view of the effective resolved configuration.
 */
export function formatConfigView(cfg) {
  const { apiKey, configWarnings, ...rest } = cfg;
  return {
    configPath: rest.configPath,
    configLoaded: Boolean(rest.configLoaded),
    configDir: rest.configDir,
    dataDir: rest.dataDir,
    paths: {
      archiveDbPath: rest.archiveDbPath,
      repoDir: rest.repoDir,
      memoryMdPath: rest.memoryMdPath,
      indexMdPath: rest.indexMdPath,
      recentMdPath: rest.recentMdPath,
      statePath: rest.statePath,
      lockPath: rest.lockPath,
      dreamLockPath: rest.dreamLockPath,
    },
    apiUrl: rest.apiUrl,
    language: rest.language,
    apiKeyConfigured: Boolean(apiKey),
    apiKeySource: rest.apiKeySource ?? "none",
    apiKeyFile: rest.apiKeyFile ?? null,
    dreaming: rest.dreaming,
    recentConversations: {
      ...rest.recentConversations,
      enabled: isEnabled(rest.recentConversations, true),
    },
    explicitMemories: {
      ...rest.explicitMemories,
      enabled: isEnabled(rest.explicitMemories, true),
    },
    recommender: {
      ...rest.recommender,
      enabled: isEnabled(rest.recommender, true),
    },
    privacy: rest.privacy,
    sources: Object.fromEntries(
      Object.entries(rest.sources || {}).map(([name, section]) => [
        name,
        {
          ...section,
          enabled: isEnabled(section, false),
        },
      ]),
    ),
    targets: Object.fromEntries(
      Object.entries(rest.targets || {}).map(([name, section]) => [
        name,
        {
          ...section,
          enabled: isEnabled(section, false),
        },
      ]),
    ),
    warnings: Array.isArray(configWarnings) ? configWarnings : [],
  };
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
      const loc =
        src?.dbPath ??
        src?.brainDir ??
        src?.projectsDir ??
        src?.sessionsDir ??
        src?.storageDir ??
        "unset";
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
        tgt?.rulesFile ??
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

function checkRuntimeGit() {
  try {
    const version = execFileSync("git", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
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

function checkArchiveDb(archiveDbPath) {
  if (!archiveDbPath || !fs.existsSync(archiveDbPath)) {
    return makeCheck(
      "storage.archiveDb",
      "storage",
      "warn",
      `archive.sqlite not initialized yet: ${archiveDbPath}`,
      {
        path: archiveDbPath,
        remediation: "agent-memory archive",
      },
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
        {
          path: archiveDbPath,
          remediation: "agent-memory archive",
        },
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

function checkMemoryRepo(repoDir) {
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

  try {
    const inside = execFileSync("git", ["-C", repoDir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (inside !== "true") {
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

  let head = null;
  try {
    head = execFileSync("git", ["-C", repoDir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    head = null;
  }

  let dirtyLines = [];
  try {
    const status = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    dirtyLines = status ? status.split("\n").filter(Boolean) : [];
  } catch {
    dirtyLines = [];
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

  if (dirtyLines.length > 0) {
    return makeCheck(
      "storage.memoryRepo",
      "storage",
      "warn",
      `memory Git repository has uncommitted changes (${dirtyLines.length} path${dirtyLines.length === 1 ? "" : "s"}, HEAD ${head})`,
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

function checkApiCredentials(cfg) {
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
        const hasThreads = probeSqliteReadonly(dbPath, (db) => {
          const row = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_threads'")
            .get();
          return Boolean(row);
        });
        if (hasThreads) {
          checks.push(
            makeCheck("source.alma", "sources", "pass", `Alma SQLite database is readable: ${dbPath}`, {
              path: dbPath,
            }),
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
        probeSqliteReadonly(dbPath, (db) => {
          db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
        });
        checks.push(
          makeCheck(
            "source.obelisk",
            "sources",
            "pass",
            `Obelisk SQLite database is readable: ${dbPath}`,
            { path: dbPath },
          ),
        );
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

function checkMcpConfig(id, targetLabel, jsonPath, serverName) {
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
  const server = doc.mcpServers && typeof doc.mcpServers === "object" ? doc.mcpServers[serverName] : null;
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
  const beginMatch = MARKER_BEGIN_RE.exec(content);
  const endMatch = MARKER_END_RE.exec(content);

  if (beginMatch && !endMatch) {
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
  if (!beginMatch && endMatch) {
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
  if (beginMatch && endMatch) {
    const restAfterBegin = content.slice(beginMatch.index + beginMatch[0].length);
    if (!MARKER_END_RE.test(restAfterBegin)) {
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
  const escaped = String(serverName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\]\\s*(?:#.*)?$`);
  const lines = raw.split(/\r?\n/);
  let inSection = false;
  let commandValue = null;
  for (const line of lines) {
    if (headerRe.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^\s*\[/.test(line)) break;
      const m = /^\s*command\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line);
      if (m) {
        commandValue = m[1] || m[2] || null;
        break;
      }
    }
  }
  if (!inSection || !commandValue) {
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

function checkTargets(cfg) {
  const checks = [];

  if (isEnabled(cfg.targets?.alma, false)) {
    const mcpPath = path.join(cfg.targets.alma.dir, "mcp.json");
    const serverName = cfg.targets.alma.mcpServerName || "agent-memory";
    checks.push(checkMcpConfig("target.alma.mcp", "Alma", mcpPath, serverName));
    if (cfg.targets.alma.memoryFile) {
      checks.push(checkMarkerFile("target.alma.markers", "Alma", cfg.targets.alma.memoryFile));
    }
  }

  if (isEnabled(cfg.targets?.antigravity, false)) {
    const mcpPath = cfg.targets.antigravity.mcpConfigPath;
    const serverName = cfg.targets.antigravity.mcpServerName || "agent-memory";
    checks.push(checkMcpConfig("target.antigravity.mcp", "Antigravity", mcpPath, serverName));
    if (cfg.targets.antigravity.geminiFile) {
      checks.push(
        checkMarkerFile("target.antigravity.markers", "Antigravity", cfg.targets.antigravity.geminiFile),
      );
    }
  }

  if (isEnabled(cfg.targets?.pi, false)) {
    const extPath = path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts");
    if (!fs.existsSync(extPath)) {
      checks.push(
        makeCheck(
          "target.pi.extension",
          "targets",
          "warn",
          `Pi extension not installed: ${extPath}`,
          {
            path: extPath,
            remediation: "agent-memory install-targets",
          },
        ),
      );
    } else {
      try {
        fs.accessSync(extPath, fs.constants.R_OK);
        checks.push(
          makeCheck(
            "target.pi.extension",
            "targets",
            "pass",
            `Pi extension installed and readable: ${extPath}`,
            { path: extPath },
          ),
        );
      } catch (err) {
        checks.push(
          makeCheck(
            "target.pi.extension",
            "targets",
            "fail",
            `Pi extension exists but is unreadable: ${err?.message || err}`,
            {
              path: extPath,
              remediation: `Check read permissions on "${extPath}" or re-run \`agent-memory install-targets\`.`,
            },
          ),
        );
      }
    }
    if (cfg.targets.pi.agentsFile) {
      checks.push(checkMarkerFile("target.pi.markers", "Pi", cfg.targets.pi.agentsFile));
    }
  }

  if (isEnabled(cfg.targets?.claude, false)) {
    const mcpPath = cfg.targets.claude.mcpConfigPath;
    const serverName = cfg.targets.claude.mcpServerName || "agent-memory";
    checks.push(checkMcpConfig("target.claude.mcp", "Claude", mcpPath, serverName));
    if (cfg.targets.claude.injectPrompt !== false && cfg.targets.claude.claudeFile) {
      checks.push(checkMarkerFile("target.claude.markers", "Claude", cfg.targets.claude.claudeFile));
    }
  }

  if (isEnabled(cfg.targets?.codex, false)) {
    const tomlPath = cfg.targets.codex.configPath;
    const serverName = cfg.targets.codex.mcpServerName || "agent-memory";
    checks.push(checkCodexMcpToml("target.codex.mcp", "Codex", tomlPath, serverName));
    if (cfg.targets.codex.injectPrompt !== false && cfg.targets.codex.agentsFile) {
      checks.push(checkMarkerFile("target.codex.markers", "Codex", cfg.targets.codex.agentsFile));
    }
  }

  if (isEnabled(cfg.targets?.cursor, false)) {
    const mcpPath = cfg.targets.cursor.mcpConfigPath;
    const serverName = cfg.targets.cursor.mcpServerName || "agent-memory";
    checks.push(checkMcpConfig("target.cursor.mcp", "Cursor", mcpPath, serverName));
    if (cfg.targets.cursor.injectPrompt !== false && cfg.targets.cursor.rulesFile) {
      checks.push(checkMarkerFile("target.cursor.markers", "Cursor", cfg.targets.cursor.rulesFile));
    }
  }

  return checks;
}

function summarizeChecks(checks) {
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
  };
}

export async function runDoctor({
  configPath = null,
  language = null,
  cfg = null,
  checkApi = false,
  fetchImpl = fetch,
  killFn = process.kill,
} = {}) {
  const checks = [];

  // 1. Runtime prerequisites
  checks.push(checkRuntimeSqlite());
  checks.push(checkRuntimeGit());

  // 2. Configuration loading & validation
  let resolvedCfg = cfg;
  if (!resolvedCfg) {
    try {
      const overrides = {};
      if (configPath) {
        overrides.configPath = configPath;
        overrides.strictConfig = true;
      }
      if (language) {
        overrides.language = language;
      }
      resolvedCfg = loadConfig(overrides);
    } catch (err) {
      checks.push(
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
      );
      return summarizeChecks(checks);
    }
  }

  if (resolvedCfg.configLoaded) {
    checks.push(
      makeCheck("config.file", "config", "pass", `Config loaded from ${resolvedCfg.configPath}`, {
        path: resolvedCfg.configPath,
      }),
    );
  } else {
    checks.push(
      makeCheck(
        "config.file",
        "config",
        "pass",
        `Using built-in defaults (no config file at ${resolvedCfg.configPath})`,
        { path: resolvedCfg.configPath },
      ),
    );
  }

  const warnings = Array.isArray(resolvedCfg.configWarnings) ? resolvedCfg.configWarnings : [];
  if (warnings.length > 0) {
    checks.push(
      makeCheck(
        "config.warnings",
        "config",
        "warn",
        `${warnings.length} config warning${warnings.length === 1 ? "" : "s"}: ${warnings.map((w) => w.message).join("; ")}`,
        {
          path: resolvedCfg.configPath,
          remediation: `Review and fix the warned keys or apiKeyFile in "${resolvedCfg.configPath}", then run \`agent-memory config\`.`,
        },
      ),
    );
  } else {
    checks.push(makeCheck("config.warnings", "config", "pass", "No configuration warnings"));
  }

  // 3. API credentials & optional live endpoint check
  checks.push(checkApiCredentials(resolvedCfg));
  if (checkApi) {
    checks.push(await checkApiEndpoint(resolvedCfg, { fetchImpl }));
  }

  // 4. Storage, archive DB, memory Git repo, and lock files
  checks.push(checkDataDirWritability(resolvedCfg.dataDir));
  checks.push(checkArchiveDb(resolvedCfg.archiveDbPath));
  checks.push(checkMemoryRepo(resolvedCfg.repoDir));
  checks.push(...checkLocks(resolvedCfg, { killFn }));

  // 5. Enabled sources & targets
  checks.push(...checkSources(resolvedCfg));
  checks.push(...checkTargets(resolvedCfg));

  return summarizeChecks(checks);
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
