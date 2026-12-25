/**
 * Doctor diagnostic runner and TTY report formatter.
 */

import { loadConfig } from "../config.mjs";
import { checkApiCredentials, checkApiEndpoint } from "./api.mjs";
import { makeCheck } from "./config-view.mjs";
import {
  checkArchiveDb,
  checkDataDirWritability,
  checkLocks,
  checkMemoryRepo,
  checkRuntimeGit,
  checkRuntimeSqlite,
} from "./runtime.mjs";
import { checkSources } from "./sources.mjs";
import { checkTargets } from "./targets.mjs";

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

function checkConfigStatus(resolvedCfg) {
  const checks = [];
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
  return checks;
}

export async function runDoctor({
  configPath = null,
  language = null,
  cfg = null,
  checkApi = false,
  fetchImpl = fetch,
  killFn = process.kill,
} = {}) {
  const checks = [checkRuntimeSqlite(), checkRuntimeGit()];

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
        makeCheck("config.file", "config", "fail", err instanceof Error ? err.message : String(err), {
          ...(configPath ? { path: configPath } : {}),
          remediation: configPath
            ? `Verify that "${configPath}" exists and contains valid JSON.`
            : "Verify your config.json syntax or unset AGENT_MEMORY_CONFIG.",
        }),
      );
      return summarizeChecks(checks);
    }
  }

  checks.push(...checkConfigStatus(resolvedCfg));
  checks.push(checkApiCredentials(resolvedCfg));
  if (checkApi) {
    checks.push(await checkApiEndpoint(resolvedCfg, { fetchImpl }));
  }

  checks.push(checkDataDirWritability(resolvedCfg.dataDir));
  checks.push(checkArchiveDb(resolvedCfg.archiveDbPath));
  checks.push(checkMemoryRepo(resolvedCfg.repoDir));
  checks.push(...checkLocks(resolvedCfg, { killFn }));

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
