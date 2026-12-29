/**
 * Read-only configuration inspection (`config`) and environment/health
 * diagnostics (`doctor`, with opt-in `--fix` for safe remediations).
 *
 * Thin facade and top-level orchestrator backed by `src/doctor/` submodules.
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

import { buildConfigOverrides, loadConfig } from "./config.mjs";
import { formatConfigView as formatConfigViewBase } from "./doctor-format.mjs";
import { applyDoctorFixes } from "./doctor/fixes.mjs";
import { checkSources } from "./doctor/sources.mjs";
import { checkArchiveDb, checkExplicitMemoriesBudget, makeCheck } from "./doctor/sqlite.mjs";
import { checkTargets } from "./doctor/targets.mjs";
import { isLoopbackUrl } from "./llm.mjs";
import { inspectTargets } from "./targets.mjs";
import { inspectLockFile, redactSecret } from "./utils.mjs";

const DEFAULT_PI_EXT = path.resolve(import.meta.dirname, "../extensions/pi-agent-memory.ts");

const execFileAsync = promisify(execFile);

export { formatConfigTty, formatDoctorTty } from "./doctor-format.mjs";

export function formatConfigView(cfg, options = {}) {
  const targetInspection = options.targetInspection ?? inspectTargets(cfg);
  return formatConfigViewBase(cfg, { ...options, targetInspection });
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
          remediation:
            "Wait for the active agent-memory process to finish before running mutating commands.",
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
      return summarizeChecks(
        [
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
        ],
        {
          fixes: fix ? { applied: [], skipped: [] } : null,
        },
      );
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
