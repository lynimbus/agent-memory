/**
 * Configuration loader for agent-memory.
 * Precedence: CLI/explicit overrides > AGENT_MEMORY_* env vars > config.json > defaults
 * (with OPENAI_* env vars as fallback when API URL/key are unset).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_LANGUAGE, normalizeLanguage } from "./i18n.mjs";
import {
  buildProjectFilterSql,
  compileProjectMatcher,
  expandHome,
  isProjectExcluded,
  matchesProjectFilter,
  normalizeExcludedProjects,
  normalizeProjectPath,
} from "./project-filter.mjs";

export {
  buildProjectFilterSql,
  compileProjectMatcher,
  expandHome,
  isProjectExcluded,
  matchesProjectFilter,
  normalizeExcludedProjects,
  normalizeLanguage,
  normalizeProjectPath,
};

/**
 * Normalize a recommender language tag, defaulting to `"en"` when unset or blank.
 */
export function normalizeRecommenderLanguage(raw) {
  return normalizeLanguage(raw, "en");
}

function hasExplicitLanguage(raw) {
  return typeof raw === "string" && raw.trim().length > 0;
}

function parseSwitchValue(val) {
  if (typeof val === "boolean") return val;
  if (val === "auto") return true;
  return undefined;
}

/**
 * Compatible boolean switch reader for config sections.
 * Accepts both `enabled` (recentConversations, recommender) and `enable` (sources.*, targets.*)
 * without mutating or migrating existing config.json / Home Manager schemas.
 * If both boolean keys are present (e.g. after merging user config with DEFAULT_CONFIG),
 * an explicit `false` on either key disables the section.
 */
export function isEnabled(section, defaultValue = true) {
  if (!section || typeof section !== "object") return Boolean(defaultValue);
  const enabledVal = parseSwitchValue(section.enabled);
  const enableVal = parseSwitchValue(section.enable);
  if (enabledVal !== undefined && enableVal !== undefined) return enabledVal && enableVal;
  if (enabledVal !== undefined) return enabledVal;
  if (enableVal !== undefined) return enableVal;
  return Boolean(defaultValue);
}

/**
 * Resolve target enable mode:
 *   - false: explicitly disabled
 *   - true: explicitly enabled (force-create even if agent directory is absent)
 *   - "auto": enabled only when the agent's base directory already exists
 */
export function getTargetMode(section, defaultMode = false) {
  if (!section || typeof section !== "object") return defaultMode;
  if (section.enable === false || section.enabled === false) return false;
  if (section.enable === true || section.enabled === true) return true;
  if (section.enable === "auto" || section.enabled === "auto") return "auto";
  return defaultMode;
}

/**
 * Default configuration (camelCase keys).
 * Compatibility note: `recentConversations` / `recommender` use `enabled`, while
 * `sources.*` / `targets.*` use `enable` to match existing `config.json` and
 * `modules/home-manager.nix` options. Always read switches via `isEnabled()`.
 */
export const DEFAULT_CONFIG = {
  dataDir: "~/.local/state/agent-memory",
  configDir: "~/.config/agent-memory",
  apiUrl: "https://api.openai.com/v1/chat/completions",
  apiKey: null,
  apiKeyFile: null,
  language: DEFAULT_LANGUAGE,
  dreaming: {
    model: "gpt-4o-mini",
    timeoutMs: 120_000,
    lookbackHours: 72,
    maxInputChars: 32_000,
    maxMsgChars: 1200,
    maxAssistantChars: 450,
    maxMemoryChars: 2600,
    maxIndexChars: 1600,
  },
  recentConversations: {
    enabled: true,
    maxSessions: 40,
    maxMsgChars: 220,
    maxMsgsPerSession: 8,
    maxTotalChars: 10_000,
    filterNoise: true,
  },
  explicitMemories: {
    enabled: true,
    maxTotalChars: 3000,
    maxEntryChars: 500,
    recentForgottenLimit: 25,
    recentForgottenDays: 30,
  },
  recommender: {
    enabled: true,
    mode: "auto", // auto | llm | heuristic | off
    language: "en", // en | zh
    model: "gpt-4o-mini",
    timeoutMs: 4500,
    maxCandidates: 14,
    maxSelected: 3,
    minScore: 0.28,
    snippetChars: 240,
  },
  privacy: {
    stripPrivateTags: true,
    excludedProjects: [],
  },
  sources: {
    alma: {
      enable: true,
      dbPath: "~/.config/alma/chat_threads.db",
    },
    obelisk: {
      enable: true,
      dbPath: "~/.obelisk/obelisk.sqlite",
    },
    antigravity: {
      enable: true,
      brainDir: "~/.gemini/antigravity-cli/brain",
    },
  },
  targets: {
    alma: {
      enable: "auto",
      dir: "~/.config/alma",
      memoryFile: "~/.config/alma/MEMORY.md",
      mcpServerName: "agent-memory",
      apiUrl: "http://127.0.0.1:23001",
      autoRetrieve: true,
      maxRetrievedMemories: 5,
    },
    pi: {
      enable: "auto",
      dir: "~/.pi/agent",
      agentsFile: "~/.pi/agent/AGENTS.md",
    },
    antigravity: {
      enable: "auto",
      geminiFile: "~/.gemini/GEMINI.md",
      mcpConfigPath: "~/.gemini/config/mcp_config.json",
      mcpServerName: "agent-memory",
    },
    claude: {
      enable: false,
      dir: "~/.claude",
      claudeFile: "~/.claude/CLAUDE.md",
      mcpConfigPath: "~/.claude.json",
      mcpServerName: "agent-memory",
      injectPrompt: true,
    },
    codex: {
      enable: false,
      dir: "~/.codex",
      agentsFile: "~/.codex/AGENTS.md",
      configPath: "~/.codex/config.toml",
      mcpServerName: "agent-memory",
      injectPrompt: true,
    },
    cursor: {
      enable: false,
      dir: "~/.cursor",
      mcpConfigPath: "~/.cursor/mcp.json",
      mcpServerName: "agent-memory",
    },
  },
};

export function resolveXdgBaseDir(envValue, fallbackRelParts) {
  if (typeof envValue === "string" && envValue.trim()) {
    const expanded = expandHome(envValue.trim());
    if (path.isAbsolute(expanded)) {
      return path.join(expanded, "agent-memory");
    }
  }
  return path.join(os.homedir(), ...fallbackRelParts, "agent-memory");
}

export function getDefaultConfigDir() {
  return resolveXdgBaseDir(process.env.XDG_CONFIG_HOME, [".config"]);
}

export function getDefaultDataDir() {
  return resolveXdgBaseDir(process.env.XDG_STATE_HOME, [".local", "state"]);
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function collectUnknownConfigKeys(obj, schema, prefix, warnings, configPath) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
  const hasToggle = Object.hasOwn(schema, "enable") || Object.hasOwn(schema, "enabled");
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    const isKnown = Object.hasOwn(schema, k) || (hasToggle && (k === "enable" || k === "enabled"));
    if (!isKnown) {
      warnings.push({
        code: "unknown_config_key",
        path: fullKey,
        message: `Unknown config key "${fullKey}" in ${configPath}`,
      });
      continue;
    }
    const schemaVal = schema[k];
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      schemaVal &&
      typeof schemaVal === "object" &&
      !Array.isArray(schemaVal)
    ) {
      collectUnknownConfigKeys(v, schemaVal, fullKey, warnings, configPath);
    }
  }
}

function readApiKeyFileDetailed(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return { value: null, warning: null };
  }
  try {
    const value = fs.readFileSync(filePath, "utf8").trim();
    if (!value) {
      return {
        value: null,
        warning: {
          code: "api_key_file_empty",
          path: filePath,
          message: `apiKeyFile is empty: ${filePath}`,
        },
      };
    }
    return { value, warning: null };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        value: null,
        warning: {
          code: "api_key_file_missing",
          path: filePath,
          message: `apiKeyFile not found: ${filePath}`,
        },
      };
    }
    const reason = err?.code || err?.message || "read error";
    return {
      value: null,
      warning: {
        code: "api_key_file_unreadable",
        path: filePath,
        message: `apiKeyFile could not be read (${filePath}): ${reason}`,
      },
    };
  }
}

const SOURCE_PATH_FIELDS = {
  alma: ["dbPath"],
  obelisk: ["dbPath"],
  antigravity: ["brainDir"],
};

const TARGET_PATH_FIELDS = {
  alma: ["dir", "memoryFile"],
  pi: ["dir", "agentsFile"],
  antigravity: ["geminiFile", "mcpConfigPath"],
  claude: ["dir", "claudeFile", "mcpConfigPath"],
  codex: ["dir", "agentsFile", "configPath"],
  cursor: ["dir", "mcpConfigPath"],
};

function resolveConfigFileSource(restOverrides, strictConfig, defaultConfigDir, env = process.env) {
  const explicitOverrideConfigPath =
    typeof restOverrides.configPath === "string" ? restOverrides.configPath.trim() : "";
  const envConfigPath =
    typeof env.AGENT_MEMORY_CONFIG === "string" ? env.AGENT_MEMORY_CONFIG.trim() : "";

  const configPath = expandHome(
    explicitOverrideConfigPath ||
      envConfigPath ||
      path.join(defaultConfigDir, "config.json"),
  );
  const requireConfigFile = Boolean(strictConfig || (!explicitOverrideConfigPath && envConfigPath));

  return { configPath, requireConfigFile };
}

function readConfigFile(configPath, requireConfigFile) {
  const configWarnings = [];
  if (!configPath || !fs.existsSync(configPath)) {
    if (requireConfigFile) {
      throw new Error(`Config file not found: ${configPath}`);
    }
    return { fileCfg: {}, configLoaded: false, configWarnings };
  }

  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read config file ${configPath}: ${err?.message || err}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in config file ${configPath}: ${err?.message || err}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config file ${configPath}: expected a JSON object`);
  }

  collectUnknownConfigKeys(parsed, DEFAULT_CONFIG, "", configWarnings, configPath);
  return { fileCfg: parsed, configLoaded: true, configWarnings };
}

function extractEnvOverrides(fileCfg, env = process.env) {
  const envOverrides = {};
  if (env.AGENT_MEMORY_DATA_DIR) envOverrides.dataDir = env.AGENT_MEMORY_DATA_DIR;

  const envLanguage = hasExplicitLanguage(env.AGENT_MEMORY_LANGUAGE)
    ? env.AGENT_MEMORY_LANGUAGE.trim()
    : null;
  if (envLanguage) {
    envOverrides.language = envLanguage;
  }

  if (env.AGENT_MEMORY_API_URL) {
    envOverrides.apiUrl = env.AGENT_MEMORY_API_URL;
  } else if (!fileCfg.apiUrl && env.OPENAI_BASE_URL) {
    envOverrides.apiUrl = `${env.OPENAI_BASE_URL.replace(/\/+$/, "")}/chat/completions`;
  }

  if (env.AGENT_MEMORY_DREAM_MODEL) {
    envOverrides.dreaming = { model: env.AGENT_MEMORY_DREAM_MODEL };
  }
  if (env.AGENT_MEMORY_REC_MODEL) {
    envOverrides.recommender = { model: env.AGENT_MEMORY_REC_MODEL };
  }
  if (env.AGENT_MEMORY_EXCLUDED_PROJECTS !== undefined && env.AGENT_MEMORY_EXCLUDED_PROJECTS.trim()) {
    envOverrides.privacy = {
      excludedProjects: normalizeExcludedProjects(env.AGENT_MEMORY_EXCLUDED_PROJECTS),
    };
  }

  return { envOverrides, envLanguage };
}

function resolveApiKey(restOverrides, fileCfg, configWarnings, env = process.env) {
  const rawApiKeyFile =
    restOverrides.apiKeyFile ||
    env.AGENT_MEMORY_API_KEY_FILE ||
    fileCfg.apiKeyFile ||
    null;
  const apiKeyFile = rawApiKeyFile ? expandHome(rawApiKeyFile) : null;

  const candidates = [
    { type: "value", value: restOverrides.apiKey, source: "override" },
    { type: "file", path: restOverrides.apiKeyFile, source: "override:apiKeyFile" },
    { type: "value", value: env.AGENT_MEMORY_API_KEY, source: "env:AGENT_MEMORY_API_KEY" },
    { type: "file", path: env.AGENT_MEMORY_API_KEY_FILE, source: "env:AGENT_MEMORY_API_KEY_FILE" },
    { type: "value", value: fileCfg.apiKey, source: "config:apiKey" },
    { type: "file", path: fileCfg.apiKeyFile, source: "config:apiKeyFile" },
    { type: "value", value: env.OPENAI_API_KEY, source: "env:OPENAI_API_KEY" },
  ];

  let triedFile = false;
  for (const candidate of candidates) {
    if (candidate.type === "value") {
      if (candidate.value) {
        return { apiKey: candidate.value, apiKeyFile, apiKeySource: candidate.source };
      }
      continue;
    }
    if (triedFile || !candidate.path) continue;
    triedFile = true;
    const fileRes = readApiKeyFileDetailed(expandHome(candidate.path));
    if (fileRes.warning) configWarnings.push(fileRes.warning);
    if (fileRes.value) {
      return { apiKey: fileRes.value, apiKeyFile, apiKeySource: candidate.source };
    }
  }

  return { apiKey: null, apiKeyFile, apiKeySource: null };
}

function resolveRecommenderLanguage(restOverrides, envLanguage, fileCfg) {
  const candidates = [
    restOverrides.recommender?.language,
    restOverrides.language,
    envLanguage,
    fileCfg.recommender?.language,
    fileCfg.language,
    DEFAULT_CONFIG.recommender.language,
  ];
  const raw = candidates.find(hasExplicitLanguage) ?? DEFAULT_CONFIG.recommender.language;
  return normalizeRecommenderLanguage(raw);
}

function expandSectionPaths(sectionMap, fieldSpec) {
  const out = {};
  for (const [name, fields] of Object.entries(fieldSpec)) {
    const entry = { ...sectionMap?.[name] };
    for (const field of fields) {
      entry[field] = expandHome(entry[field]);
    }
    out[name] = entry;
  }
  return out;
}

function buildDerivedRuntimePaths(dataDir) {
  return {
    archiveDbPath: path.join(dataDir, "archive.sqlite"),
    repoDir: path.join(dataDir, "memory"),
    memoryMdPath: path.join(dataDir, "memory", "MEMORY.md"),
    indexMdPath: path.join(dataDir, "memory", "INDEX.md"),
    recentMdPath: path.join(dataDir, "RECENT.md"),
    statePath: path.join(dataDir, "state.json"),
    almaSettingsSnapshotPath: path.join(dataDir, "alma-settings-snapshot.json"),
    lockPath: path.join(dataDir, "agent-memory.lock"),
    dreamLockPath: path.join(dataDir, "dream.lock"),
  };
}

export function loadConfig(overrides = {}) {
  const { strictConfig = false, ...restOverrides } = overrides || {};
  const defaultConfigDir = getDefaultConfigDir();
  const defaultDataDir = getDefaultDataDir();

  const { configPath, requireConfigFile } = resolveConfigFileSource(
    restOverrides,
    strictConfig,
    defaultConfigDir,
  );
  const { fileCfg, configLoaded, configWarnings } = readConfigFile(configPath, requireConfigFile);

  const baseDefaults = {
    ...DEFAULT_CONFIG,
    configDir: defaultConfigDir,
    dataDir: defaultDataDir,
  };
  const { envOverrides, envLanguage } = extractEnvOverrides(fileCfg);
  const merged = deepMerge(deepMerge(deepMerge(baseDefaults, fileCfg), envOverrides), restOverrides);

  const { apiKey, apiKeyFile, apiKeySource } = resolveApiKey(restOverrides, fileCfg, configWarnings);
  const dataDir = expandHome(merged.dataDir);
  const configDir = expandHome(merged.configDir);
  const resolvedLanguage = normalizeLanguage(merged.language, DEFAULT_LANGUAGE);
  const resolvedRecommenderLanguage = resolveRecommenderLanguage(restOverrides, envLanguage, fileCfg);

  return {
    ...merged,
    apiKey,
    apiKeyFile,
    language: resolvedLanguage,
    configPath,
    configLoaded,
    configWarnings,
    apiKeySource,
    configDir,
    dataDir,
    ...buildDerivedRuntimePaths(dataDir),
    recommender: {
      ...merged.recommender,
      language: resolvedRecommenderLanguage,
    },
    privacy: {
      stripPrivateTags: merged.privacy?.stripPrivateTags !== false,
      excludedProjects: normalizeExcludedProjects(merged.privacy?.excludedProjects),
    },
    sources: expandSectionPaths(merged.sources, SOURCE_PATH_FIELDS),
    targets: expandSectionPaths(merged.targets, TARGET_PATH_FIELDS),
  };
}
