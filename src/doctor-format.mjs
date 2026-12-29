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
    apiUrl: rest.apiUrl,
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
    keySources: rest.keySources && typeof rest.keySources === "object" ? { ...rest.keySources } : {},
    warnings: Array.isArray(configWarnings) ? configWarnings : [],
  };
}

function formatSourceTag(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.source === "env" && entry.envVar) return ` [env:${entry.envVar}]`;
  if (entry.source === "file" || entry.source === "default" || entry.source === "override" || entry.source === "env") {
    return ` [${entry.source}]`;
  }
  return "";
}

function formatConfigScalarValue(value, { redacted = false, configured = false } = {}) {
  if (redacted) {
    return configured ? "(configured, redacted)" : "(not configured)";
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(", ") : "(none)";
  }
  if (value === null || value === undefined) return "null";
  return String(value);
}

export function formatConfigTty(data) {
  if (data?.action === "path") {
    return `${data.configPath} (${data.exists ? "exists" : "not found"})\n`;
  }

  if (data?.action === "get") {
    const valStr = formatConfigScalarValue(data.value, {
      redacted: Boolean(data.redacted),
      configured: Boolean(data.configured),
    });
    const tag = formatSourceTag({ source: data.source, envVar: data.envVar });
    return `${data.key} = ${valStr}${tag}\n`;
  }

  if (data?.action === "set") {
    const valStr = formatConfigScalarValue(data.value, {
      redacted: Boolean(data.redacted),
      configured: Boolean(data.configured),
    });
    const verb = data.created ? "Created" : "Updated";
    const lines = [`${verb} ${data.key} = ${valStr} in ${data.configPath}`];
    if (data.source === "env" && data.envVar) {
      const effStr = formatConfigScalarValue(data.effectiveValue, {
        redacted: Boolean(data.redacted),
        configured: Boolean(data.configured),
      });
      lines.push(`  Effective: ${effStr} [env:${data.envVar}]`);
    }
    if (Array.isArray(data.warnings) && data.warnings.length > 0) {
      for (const w of data.warnings) {
        lines.push(`  Warning: ${w.message}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (data?.action === "unset") {
    const effStr = formatConfigScalarValue(data.effectiveValue, {
      redacted: Boolean(data.redacted),
      configured: Boolean(data.configured),
    });
    const tag = formatSourceTag({ source: data.source, envVar: data.envVar });
    const header = data.removed
      ? `Unset ${data.key} in ${data.configPath} (effective: ${effStr}${tag})`
      : `${data.key} was not set in ${data.configPath} (effective: ${effStr}${tag})`;
    const lines = [header];
    if (Array.isArray(data.warnings) && data.warnings.length > 0) {
      for (const w of data.warnings) {
        lines.push(`  Warning: ${w.message}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  const ks = data.keySources && typeof data.keySources === "object" ? data.keySources : {};
  const lines = [
    "Agent Memory Effective Configuration",
    `  Config file: ${data.configPath} (${data.configLoaded ? "loaded" : "not found, using defaults"})`,
    `  Config dir:  ${data.configDir}${formatSourceTag(ks.configDir)}`,
    `  Data dir:    ${data.dataDir}${formatSourceTag(ks.dataDir)}`,
    ...(data.language ? [`  Language:    ${data.language}${formatSourceTag(ks.language)}`] : []),
    "",
    "API & Models:",
    `  Endpoint:          ${data.apiUrl}${formatSourceTag(ks.apiUrl)}`,
    `  API key:           ${data.apiKeyConfigured ? `configured (${data.apiKeySource})` : "not configured (none)"}`,
    ...(data.apiKeyFile ? [`  API key file:      ${data.apiKeyFile}${formatSourceTag(ks.apiKeyFile)}`] : []),
    `  Dreaming model:    ${data.dreaming?.model ?? "unset"} (lookback: ${data.dreaming?.lookbackHours ?? "?"}h)${formatSourceTag(ks["dreaming.model"])}`,
    `  Recommender model: ${data.recommender?.model ?? "unset"} (mode: ${data.recommender?.mode ?? "?"}, language: ${data.recommender?.language ?? "en"})${formatSourceTag(ks["recommender.model"])}`,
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
      return `  ${label} ${src?.enabled ? "enabled" : "disabled"} (${loc})${formatSourceTag(ks[`sources.${name}.enable`])}`;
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
      return `  ${label} ${formatConfigTargetMode(tgt)}${meta} (${loc})${formatSourceTag(ks[`targets.${name}.enable`])}`;
    }),
  ];

  const excluded = data.privacy?.excludedProjects || [];
  lines.push(
    "",
    "Privacy:",
    `  stripPrivateTags: ${data.privacy?.stripPrivateTags !== false ? "true" : "false"}${formatSourceTag(ks["privacy.stripPrivateTags"])}`,
    `  excludedProjects: ${excluded.length > 0 ? excluded.join(", ") : "(none)"}${formatSourceTag(ks["privacy.excludedProjects"])}`,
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
