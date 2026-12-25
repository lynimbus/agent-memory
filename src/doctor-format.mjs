/**
 * Zero-dependency pure formatters for `config` and `doctor` CLI output.
 * Kept separate from `src/doctor.mjs` so lightweight commands (`config`, `--help`,
 * `--version`) do not pull in `node:sqlite`, `node:worker_threads`, or `src/store.mjs`.
 */

function parseSwitchValue(val) {
  if (typeof val === "boolean") return val;
  if (val === "auto") return true;
  return undefined;
}

function isSectionEnabled(section, defaultValue = true) {
  if (!section || typeof section !== "object") return Boolean(defaultValue);
  const enabledVal = parseSwitchValue(section.enabled);
  const enableVal = parseSwitchValue(section.enable);
  if (enabledVal !== undefined && enableVal !== undefined) return enabledVal && enableVal;
  if (enabledVal !== undefined) return enabledVal;
  if (enableVal !== undefined) return enableVal;
  return Boolean(defaultValue);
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
      enabled: isSectionEnabled(rest.recentConversations, true),
    },
    explicitMemories: {
      ...rest.explicitMemories,
      enabled: isSectionEnabled(rest.explicitMemories, true),
    },
    recommender: {
      ...rest.recommender,
      enabled: isSectionEnabled(rest.recommender, true),
    },
    privacy: rest.privacy,
    sources: Object.fromEntries(
      Object.entries(rest.sources || {}).map(([name, section]) => [
        name,
        {
          ...section,
          enabled: isSectionEnabled(section, false),
        },
      ]),
    ),
    targets: Object.fromEntries(
      Object.entries(rest.targets || {}).map(([name, section]) => [
        name,
        {
          ...section,
          enabled: isSectionEnabled(section, false),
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
      const loc = src?.dbPath ?? src?.brainDir ?? "unset";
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
