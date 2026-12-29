/**
 * Pure zero-dependency formatters for `agent-memory config` and `agent-memory doctor`.
 */

function parseSwitchValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (norm === "auto" || norm === "true") return true;
    if (norm === "false") return false;
  }
  return undefined;
}

function isEnabled(section, defaultValue = true) {
  if (typeof section === "boolean") return section;
  if (typeof section === "string") {
    const parsed = parseSwitchValue(section);
    return parsed !== undefined ? parsed : defaultValue;
  }
  if (!section || typeof section !== "object") return defaultValue;
  const hasEnabled = section.enabled !== undefined;
  const hasEnable = section.enable !== undefined;
  const enabledVal = hasEnabled ? parseSwitchValue(section.enabled) : undefined;
  const enableVal = hasEnable ? parseSwitchValue(section.enable) : undefined;
  if (enabledVal !== undefined && enableVal !== undefined) return enabledVal && enableVal;
  if (enabledVal !== undefined) return enabledVal;
  if (enableVal !== undefined) return enableVal;
  return defaultValue;
}

function getTargetMode(section, defaultMode = false) {
  if (!section || typeof section !== "object") return defaultMode;
  if (section.enable === false || section.enabled === false) return false;
  if (section.enable === true || section.enabled === true) return true;
  if (section.enable === "auto" || section.enabled === "auto") return "auto";
  return defaultMode;
}

function formatConfigTargetMode(tgt) {
  const mode = tgt?.mode !== undefined ? tgt.mode : getTargetMode(tgt, false);
  if (mode === "auto") {
    if (tgt?.detected === true) return "auto (detected)";
    if (tgt?.detected === false) return "auto (not detected)";
    return "auto";
  }
  if (mode === true) return "enabled";
  return "disabled";
}
/**
 * Produce a strictly redacted view of the effective resolved configuration.
 */
export function formatConfigView(cfg, { targetInspection = null } = {}) {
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
    provider: rest.provider ?? "openai",
    apiUrl: rest.apiUrl,
    retry: rest.retry,
    language: rest.language,
    apiKeyConfigured: Boolean(apiKey),
    apiKeySource: rest.apiKeySource ?? "none",
    apiKeyFile: rest.apiKeyFile ?? null,
    dreaming: (() => {
      const { apiKey: _dreamKey, ...dreamRest } = rest.dreaming || {};
      return {
        ...dreamRest,
        apiKeyConfigured: Boolean(_dreamKey),
        apiKeySource: dreamRest.apiKeySource ?? "none",
      };
    })(),
    recentConversations: {
      ...rest.recentConversations,
      enabled: isEnabled(rest.recentConversations, true),
    },
    explicitMemories: {
      ...rest.explicitMemories,
      enabled: isEnabled(rest.explicitMemories, true),
    },
    recommender: (() => {
      const { apiKey: _recKey, ...recRest } = rest.recommender || {};
      return {
        ...recRest,
        enabled: isEnabled(rest.recommender, true),
        apiKeyConfigured: Boolean(_recKey),
        apiKeySource: recRest.apiKeySource ?? "none",
      };
    })(),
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
      Object.entries(rest.targets || {}).map(([name, section]) => {
        const inspected = targetInspection?.[name] ?? null;
        const mode = inspected?.mode ?? getTargetMode(section, false);
        const enabled = inspected?.enabled ?? isEnabled(section, false);
        const detected =
          typeof inspected?.detected === "boolean"
            ? inspected.detected
            : typeof section?.detected === "boolean"
              ? section.detected
              : undefined;
        return [
          name,
          {
            ...section,
            mode,
            enabled,
            ...(detected !== undefined ? { detected } : {}),
            ...(inspected?.readiness !== undefined ? { readiness: inspected.readiness } : {}),
          },
        ];
      }),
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
    ...(data.provider ? [`  Provider:          ${data.provider}`] : []),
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
      const metaParts = [];
      if (tgt?.profile) metaParts.push(tgt.profile);
      if (typeof tgt?.maxBytes === "number" && tgt.maxBytes > 0) metaParts.push(`max ${tgt.maxBytes} B`);
      const meta = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
      return `  ${label} ${formatConfigTargetMode(tgt)}${meta} (${loc})`;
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

  const applied = Array.isArray(report.fixes?.applied) ? report.fixes.applied : [];
  const skipped = Array.isArray(report.fixes?.skipped) ? report.fixes.skipped : [];
  if (applied.length > 0 || skipped.length > 0) {
    lines.push("", "Fixes:");
    for (const item of applied) {
      lines.push(`  [FIXED] ${item.id}: ${item.message}`);
    }
    for (const item of skipped) {
      lines.push(`  [SKIPPED] ${item.id}: ${item.message}`);
    }
  }

  const s = report.summary || { total: 0, pass: 0, warn: 0, fail: 0 };
  lines.push(
    "",
    `Summary: ${s.pass} passed, ${s.warn} warning${s.warn === 1 ? "" : "s"}, ${s.fail} failed (${s.total} total)`,
  );
  return `${lines.join("\n")}\n`;
}
