/**
 * Redacted configuration inspection view (`config`) and shared diagnostic
 * check/redaction helpers.
 */

import { isEnabled } from "../config.mjs";
import { getTargetDisplayLocation } from "../targets/registry.mjs";

export function redactSecret(text, secret) {
  const s = String(text ?? "");
  if (!secret || typeof secret !== "string") return s;
  const trimmed = secret.trim();
  if (!trimmed) return s;
  return s.replaceAll(trimmed, "[REDACTED]");
}

export function makeCheck(id, category, status, message, extra = {}) {
  return {
    id,
    category,
    status,
    message,
    ...extra,
  };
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
      const loc = src?.dbPath ?? src?.brainDir ?? "unset";
      return `  ${label} ${src?.enabled ? "enabled" : "disabled"} (${loc})`;
    }),
    "",
    "Targets:",
    ...Object.entries(data.targets || {}).map(([name, tgt]) => {
      const label = `${name}:`.padEnd(12);
      const loc = getTargetDisplayLocation(name, tgt);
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
