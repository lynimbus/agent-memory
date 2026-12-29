/**
 * Configuration loader for agent-memory.
 * Precedence: CLI/explicit overrides > AGENT_MEMORY_* env vars > config.json > defaults
 * (with OPENAI_* env vars as fallback when API URL/key are unset).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_LANGUAGE, normalizeLanguage } from "./i18n.mjs";

export { normalizeLanguage };

export function expandHome(p) {
  if (!p || typeof p !== "string") return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function getDefaultCursorStorageDir(platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    return "~/Library/Application Support/Cursor/User";
  }
  if (platform === "win32") {
    if (typeof env?.APPDATA === "string" && env.APPDATA.trim()) {
      return path.join(env.APPDATA.trim(), "Cursor", "User");
    }
    return "~/AppData/Roaming/Cursor/User";
  }
  if (typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()) {
    const expanded = expandHome(env.XDG_CONFIG_HOME.trim());
    if (path.isAbsolute(expanded)) {
      return path.join(expanded, "Cursor", "User");
    }
  }
  return "~/.config/Cursor/User";
}

export function normalizeProjectPath(raw) {
  if (typeof raw !== "string") return "";
  let s = expandHome(raw.trim()).replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) {
    s = s.replace(/\/+$/, "");
  }
  return s;
}

export function normalizeExcludedProjects(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const normalized = normalizeProjectPath(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function globPatternToRegExp(pattern) {
  if (pattern === "/") return /^\//;
  let re = "";
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith("**/", i)) {
      re += "(?:.*\\/)?";
      i += 3;
    } else if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      re += "(?:\\/.*)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else if (pattern[i] === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += pattern[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  const suffix = re.endsWith("(?:\\/.*)?") ? "$" : "(?:\\/.*)?$";
  if (pattern.startsWith("/") || pattern.startsWith("**/")) {
    return new RegExp(`^${re}${suffix}`);
  }
  return new RegExp(`(?:^|\\/)${re}${suffix}`);
}

export function compileProjectMatcher(excludedProjects = []) {
  const patterns = normalizeExcludedProjects(excludedProjects);
  if (patterns.length === 0) return () => false;
  const regexes = patterns.map(globPatternToRegExp);
  return (projectPath) => {
    const normalized = normalizeProjectPath(projectPath);
    if (!normalized) return false;
    for (const re of regexes) {
      if (re.test(normalized)) return true;
    }
    return false;
  };
}

export function isProjectExcluded(projectPath, excludedProjects = []) {
  if (!projectPath || !excludedProjects || excludedProjects.length === 0) return false;
  return compileProjectMatcher(excludedProjects)(projectPath);
}

function escapeSqlLikePattern(value) {
  return String(value ?? "").replace(/([%_\\])/g, "\\$1");
}

/**
 * Match a candidate project path/label against a project filter or active cwd.
 * Supports:
 *   - Trailing slash normalization
 *   - Exact directory paths
 *   - Child paths under a repository root
 *   - Unambiguous basename filters (exact path-segment boundary, not arbitrary substrings)
 *   - Optional ancestor matching (for cwd inside a repo whose session recorded the repo root)
 */
export function matchesProjectFilter(candidateProject, filterProject, { allowAncestor = false } = {}) {
  const filter = normalizeProjectPath(filterProject);
  if (!filter) return true;
  const candidate = normalizeProjectPath(candidateProject);
  if (!candidate) return false;

  if (filter.includes("/")) {
    if (candidate === filter) return true;
    if (filter === "/") return false;
    if (candidate.startsWith(`${filter}/`)) return true;
    const filterBase = path.posix.basename(filter);
    if (!candidate.includes("/") && filterBase && candidate === filterBase) return true;
    if (allowAncestor && candidate.includes("/") && candidate !== "/") {
      const homeDir = normalizeProjectPath(os.homedir());
      if (candidate !== homeDir && filter.startsWith(`${candidate}/`)) return true;
    }
    return false;
  }

  return candidate === filter || candidate.endsWith(`/${filter}`);
}

/**
 * Build a parameterized SQLite WHERE predicate for project filtering.
 * Mirrors matchesProjectFilter() without mutating external/read-only databases.
 */
export function buildProjectFilterSql(columnSql, filterProject, { allowAncestor = false } = {}) {
  const filter = normalizeProjectPath(filterProject);
  if (!filter) return null;

  const slashed = `REPLACE(TRIM(${columnSql}), '\\', '/')`;
  const normCol = `CASE WHEN ${slashed} = '/' THEN '/' ELSE RTRIM(${slashed}, '/') END`;
  const nonEmpty = `${columnSql} IS NOT NULL AND TRIM(${columnSql}) != ''`;

  if (filter.includes("/")) {
    if (filter === "/") {
      return { clause: `(${nonEmpty} AND ${normCol} = '/')`, params: [] };
    }
    const checks = [
      `${normCol} = ?`,
      `${normCol} LIKE ? ESCAPE '\\'`,
    ];
    const params = [filter, `${escapeSqlLikePattern(filter)}/%`];
    const filterBase = path.posix.basename(filter);
    if (filterBase) {
      checks.push(`${normCol} = ?`);
      params.push(filterBase);
    }
    if (allowAncestor) {
      const homeDir = normalizeProjectPath(os.homedir());
      checks.push(
        `(${normCol} LIKE '/%' AND ${normCol} != '/' AND ${normCol} != ? AND SUBSTR(?, 1, LENGTH(${normCol}) + 1) = (${normCol} || '/'))`,
      );
      params.push(homeDir, filter);
    }
    return {
      clause: `(${nonEmpty} AND (${checks.join(" OR ")}))`,
      params,
    };
  }

  return {
    clause: `(${nonEmpty} AND (${normCol} = ? OR ${normCol} LIKE ? ESCAPE '\\'))`,
    params: [filter, `%/${escapeSqlLikePattern(filter)}`],
  };
}

/**
 * Build an indexable parameterized SQLite WHERE predicate against a pre-normalized
 * project column (stored via normalizeProjectPath(), with NULL for empty values).
 * Mirrors matchesProjectFilter() exactly while enabling B-tree index lookups on
 * exact paths, basenames, finite ancestor paths, and descendant prefix ranges.
 */
export function buildNormalizedProjectFilterSql(columnSql, filterProject, { allowAncestor = false } = {}) {
  const filter = normalizeProjectPath(filterProject);
  if (!filter) return null;

  if (filter.includes("/")) {
    if (filter === "/") {
      return { clause: `${columnSql} = '/'`, params: [] };
    }

    const exactSet = new Set([filter]);
    const filterBase = path.posix.basename(filter);
    if (filterBase) {
      exactSet.add(filterBase);
    }
    if (allowAncestor) {
      const homeDir = normalizeProjectPath(os.homedir());
      let idx = filter.lastIndexOf("/");
      while (idx > 0) {
        const ancestor = filter.slice(0, idx);
        if (ancestor.includes("/") && ancestor !== "/" && ancestor !== homeDir) {
          exactSet.add(ancestor);
        }
        idx = ancestor.lastIndexOf("/");
      }
    }

    const exactValues = [...exactSet];
    const exactClause =
      exactValues.length === 1
        ? `${columnSql} = ?`
        : `${columnSql} IN (${exactValues.map(() => "?").join(", ")})`;
    const rangeClause = `(${columnSql} >= ? AND ${columnSql} < ?)`;
    return {
      clause: `(${exactClause} OR ${rangeClause})`,
      params: [...exactValues, `${filter}/`, `${filter}0`],
    };
  }

  const suffix = `/${filter}`;
  return {
    clause: `(${columnSql} = ? OR SUBSTR(${columnSql}, -?) = ?)`,
    params: [filter, suffix.length, suffix],
  };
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
 * Built-in OpenAI-compatible provider presets.
 * Users can select a preset via `provider` in config.json, `AGENT_MEMORY_PROVIDER`,
 * or `programs.agent-memory.provider` in Home Manager, while still overriding
 * `apiUrl`, `dreaming.model`, `recommender.model`, or credentials explicitly.
 */
export const PROVIDER_PRESETS = Object.freeze({
  openai: Object.freeze({
    id: "openai",
    label: "OpenAI",
    apiUrl: "https://api.openai.com/v1/chat/completions",
    dreamingModel: "gpt-4o-mini",
    recommenderModel: "gpt-4o-mini",
    requiresApiKey: true,
    apiKeyEnvVars: Object.freeze(["OPENAI_API_KEY"]),
  }),
  openrouter: Object.freeze({
    id: "openrouter",
    label: "OpenRouter",
    apiUrl: "https://openrouter.ai/api/v1/chat/completions",
    dreamingModel: "openai/gpt-4o-mini",
    recommenderModel: "openai/gpt-4o-mini",
    requiresApiKey: true,
    apiKeyEnvVars: Object.freeze(["OPENROUTER_API_KEY"]),
  }),
  ollama: Object.freeze({
    id: "ollama",
    label: "Ollama (local)",
    apiUrl: "http://127.0.0.1:11434/v1/chat/completions",
    dreamingModel: "llama3.2",
    recommenderModel: "llama3.2",
    requiresApiKey: false,
    apiKeyEnvVars: Object.freeze(["OLLAMA_API_KEY"]),
  }),
  deepseek: Object.freeze({
    id: "deepseek",
    label: "DeepSeek",
    apiUrl: "https://api.deepseek.com/v1/chat/completions",
    dreamingModel: "deepseek-chat",
    recommenderModel: "deepseek-chat",
    requiresApiKey: true,
    apiKeyEnvVars: Object.freeze(["DEEPSEEK_API_KEY"]),
  }),
  "anthropic-compat": Object.freeze({
    id: "anthropic-compat",
    label: "Anthropic (OpenAI-compatible)",
    apiUrl: "https://api.anthropic.com/v1/chat/completions",
    dreamingModel: "claude-3-5-haiku-latest",
    recommenderModel: "claude-3-5-haiku-latest",
    requiresApiKey: true,
    apiKeyEnvVars: Object.freeze(["ANTHROPIC_API_KEY"]),
  }),
  "gemini-compat": Object.freeze({
    id: "gemini-compat",
    label: "Google Gemini (OpenAI-compatible)",
    apiUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    dreamingModel: "gemini-2.5-flash",
    recommenderModel: "gemini-2.5-flash",
    requiresApiKey: true,
    apiKeyEnvVars: Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
  }),
});

export const PROVIDER_NAMES = Object.freeze(Object.keys(PROVIDER_PRESETS));

export function getProviderPreset(provider) {
  if (typeof provider !== "string") return null;
  const normalized = provider.trim().toLowerCase();
  return Object.hasOwn(PROVIDER_PRESETS, normalized) ? PROVIDER_PRESETS[normalized] : null;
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
  provider: "openai",
  apiUrl: PROVIDER_PRESETS.openai.apiUrl,
  apiKey: null,
  apiKeyFile: null,
  language: DEFAULT_LANGUAGE,
  retry: {
    maxRetries: 3,
    baseDelayMs: 1000,
    maxRetryAfterMs: 60_000,
  },
  dreaming: {
    apiUrl: null, // null = inherit top-level apiUrl
    apiKey: null, // null = inherit top-level apiKey
    apiKeyFile: null, // null = inherit top-level apiKeyFile
    model: PROVIDER_PRESETS.openai.dreamingModel,
    timeoutMs: 120_000,
    retry: {
      maxRetries: null, // null = inherit top-level retry.maxRetries (default 3)
      baseDelayMs: null, // null = inherit top-level retry.baseDelayMs (default 1000)
      maxRetryAfterMs: null, // null = inherit top-level retry.maxRetryAfterMs (default 60000)
    },
    lookbackHours: 72,
    maxInputChars: 32_000,
    maxMsgChars: 1200,
    maxAssistantChars: 450,
    maxMemoryChars: 2000,
    maxIndexChars: 1600,
  },
  recentConversations: {
    enabled: true,
    maxSessions: 40,
    maxMsgChars: 220,
    maxMsgsPerSession: 5,
    maxTotalChars: 4500,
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
    language: null, // null = inherit top-level language
    apiUrl: null, // null = inherit top-level apiUrl (/systemone, /v1beta/decisions, /decisions, or /chat/completions)
    apiKey: null, // null = inherit top-level apiKey
    apiKeyFile: null, // null = inherit top-level apiKeyFile
    model: PROVIDER_PRESETS.openai.recommenderModel,
    l1FallbackThreshold: 2,
    timeoutMs: 4500,
    retry: {
      maxRetries: 0, // disabled by default to protect 4500ms interactive latency budget
      baseDelayMs: 250,
      maxRetryAfterMs: 1000,
    },
    maxCandidates: 14,
    maxSelected: 3,
    minScore: 0.28,
    snippetChars: 240,
  },
  privacy: {
    stripPrivateTags: true,
    excludedProjects: [],
  },
  backup: {
    dir: null,
    keep: null,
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
    claude: {
      enable: true,
      projectsDir: "~/.claude/projects",
    },
    codex: {
      enable: true,
      sessionsDir: "~/.codex/sessions",
    },
    cursor: {
      enable: true,
      storageDir: getDefaultCursorStorageDir(),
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
      profile: "full",
      maxBytes: 12_288,
    },
    pi: {
      enable: "auto",
      dir: "~/.pi/agent",
      agentsFile: "~/.pi/agent/AGENTS.md",
      profile: "compact",
      maxBytes: 10_240,
    },
    antigravity: {
      enable: "auto",
      geminiFile: "~/.gemini/GEMINI.md",
      mcpConfigPath: "~/.gemini/config/mcp_config.json",
      mcpServerName: "agent-memory",
      profile: "compact",
      maxBytes: 10_240,
    },
    claude: {
      enable: false,
      dir: "~/.claude",
      claudeFile: "~/.claude/CLAUDE.md",
      mcpConfigPath: "~/.claude.json",
      mcpServerName: "agent-memory",
      injectPrompt: true,
      profile: "compact",
      maxBytes: 10_240,
    },
    codex: {
      enable: false,
      dir: "~/.codex",
      agentsFile: "~/.codex/AGENTS.md",
      configPath: "~/.codex/config.toml",
      mcpServerName: "agent-memory",
      injectPrompt: true,
      profile: "compact",
      maxBytes: 10_240,
    },
    cursor: {
      enable: false,
      dir: "~/.cursor",
      rulesFile: "~/.cursor/rules/agent-memory.mdc",
      mcpConfigPath: "~/.cursor/mcp.json",
      mcpServerName: "agent-memory",
      injectPrompt: true,
      profile: "compact",
      maxBytes: 10_240,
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

function isGoogleDecisionsUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    return (
      parsed.hostname.toLowerCase() === "generativelanguage.googleapis.com" ||
      parsed.pathname.toLowerCase().includes("/v1beta/decisions")
    );
  } catch {
    return false;
  }
}

function resolveScopedApiKey(
  sectionName,
  { overrideSection, fileSection, topApiKey, topApiKeySource, topApiKeyFile, effectiveApiUrl, configWarnings },
) {
  const rawSectionFile = overrideSection?.apiKeyFile || fileSection?.apiKeyFile || null;
  const scopedKeyFile = rawSectionFile ? expandHome(rawSectionFile) : null;

  if (overrideSection?.apiKey) {
    return {
      apiKey: overrideSection.apiKey,
      apiKeySource: `override:${sectionName}.apiKey`,
      apiKeyFile: scopedKeyFile,
    };
  }
  if (overrideSection?.apiKeyFile) {
    const res = readApiKeyFileDetailed(expandHome(overrideSection.apiKeyFile));
    if (res.warning) configWarnings.push(res.warning);
    if (res.value) {
      return {
        apiKey: res.value,
        apiKeySource: `override:${sectionName}.apiKeyFile`,
        apiKeyFile: scopedKeyFile,
      };
    }
  }
  if (fileSection?.apiKey) {
    return {
      apiKey: fileSection.apiKey,
      apiKeySource: `config:${sectionName}.apiKey`,
      apiKeyFile: scopedKeyFile,
    };
  }
  if (fileSection?.apiKeyFile) {
    const res = readApiKeyFileDetailed(expandHome(fileSection.apiKeyFile));
    if (res.warning) configWarnings.push(res.warning);
    if (res.value) {
      return {
        apiKey: res.value,
        apiKeySource: `config:${sectionName}.apiKeyFile`,
        apiKeyFile: scopedKeyFile,
      };
    }
  }

  if (sectionName === "recommender" && isGoogleDecisionsUrl(effectiveApiUrl)) {
    if (process.env.GEMINI_API_KEY) {
      return { apiKey: process.env.GEMINI_API_KEY, apiKeySource: "env:GEMINI_API_KEY", apiKeyFile: scopedKeyFile ?? topApiKeyFile };
    }
    if (process.env.GOOGLE_API_KEY) {
      return { apiKey: process.env.GOOGLE_API_KEY, apiKeySource: "env:GOOGLE_API_KEY", apiKeyFile: scopedKeyFile ?? topApiKeyFile };
    }
  }

  return {
    apiKey: topApiKey,
    apiKeySource: topApiKeySource,
    apiKeyFile: scopedKeyFile,
  };
}

export function buildConfigOverrides({ configPath = null, language = null } = {}) {
  const overrides = {};
  if (configPath) {
    overrides.configPath = configPath;
    overrides.strictConfig = true;
  }
  if (language) {
    overrides.language = language;
  }
  return overrides;
}

function resolveProviderApiKeyFromEnv(preset) {
  const envVars = Array.isArray(preset?.apiKeyEnvVars) ? preset.apiKeyEnvVars : ["OPENAI_API_KEY"];
  for (const envName of envVars) {
    const val = process.env[envName];
    if (typeof val === "string" && val.trim()) {
      return { apiKey: val.trim(), apiKeySource: `env:${envName}` };
    }
  }
  return null;
}

function resolveRetryConfig(sectionRetry, fallbackRetry) {
  const src = sectionRetry && typeof sectionRetry === "object" ? sectionRetry : {};
  const fb = fallbackRetry && typeof fallbackRetry === "object" ? fallbackRetry : DEFAULT_CONFIG.retry;
  const pickInt = (val, fallback, min = 0) => {
    if (val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
  };
  return {
    maxRetries: pickInt(src.maxRetries, fb.maxRetries, 0),
    baseDelayMs: pickInt(src.baseDelayMs, fb.baseDelayMs, 0),
    maxRetryAfterMs: pickInt(src.maxRetryAfterMs, fb.maxRetryAfterMs, 0),
  };
}

export function loadConfig(overrides = {}) {
  const { strictConfig = false, ...restOverrides } = overrides || {};

  const defaultConfigDir = getDefaultConfigDir();
  const defaultDataDir = getDefaultDataDir();

  const explicitOverrideConfigPath =
    typeof restOverrides.configPath === "string" ? restOverrides.configPath.trim() : "";
  const envConfigPath =
    typeof process.env.AGENT_MEMORY_CONFIG === "string" ? process.env.AGENT_MEMORY_CONFIG.trim() : "";

  const configPath = expandHome(
    explicitOverrideConfigPath ||
      envConfigPath ||
      path.join(defaultConfigDir, "config.json"),
  );

  const requireConfigFile = Boolean(strictConfig || (!explicitOverrideConfigPath && envConfigPath));

  let fileCfg = {};
  let configLoaded = false;
  const configWarnings = [];

  if (configPath && fs.existsSync(configPath)) {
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
    fileCfg = parsed;
    configLoaded = true;
    collectUnknownConfigKeys(fileCfg, DEFAULT_CONFIG, "", configWarnings, configPath);
  } else if (requireConfigFile) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const rawProvider =
    (typeof restOverrides.provider === "string" && restOverrides.provider.trim()) ||
    (typeof process.env.AGENT_MEMORY_PROVIDER === "string" && process.env.AGENT_MEMORY_PROVIDER.trim()) ||
    (typeof fileCfg.provider === "string" && fileCfg.provider.trim()) ||
    DEFAULT_CONFIG.provider;
  const matchedPreset = getProviderPreset(rawProvider);
  if (!matchedPreset) {
    configWarnings.push({
      code: "unknown_provider",
      path: "provider",
      message: `Unknown provider preset "${rawProvider}"; falling back to "openai". Supported presets: ${PROVIDER_NAMES.join(", ")}`,
    });
  }
  const activePreset = matchedPreset ?? PROVIDER_PRESETS.openai;

  const baseDefaults = {
    ...DEFAULT_CONFIG,
    provider: activePreset.id,
    apiUrl: activePreset.apiUrl,
    dreaming: {
      ...DEFAULT_CONFIG.dreaming,
      model: activePreset.dreamingModel,
    },
    recommender: {
      ...DEFAULT_CONFIG.recommender,
      model: activePreset.recommenderModel,
    },
    configDir: defaultConfigDir,
    dataDir: defaultDataDir,
    sources: {
      ...DEFAULT_CONFIG.sources,
      cursor: {
        ...DEFAULT_CONFIG.sources.cursor,
        storageDir: getDefaultCursorStorageDir(),
      },
    },
  };
  let cfg = deepMerge(baseDefaults, fileCfg);

  const envOverrides = {};
  if (process.env.AGENT_MEMORY_DATA_DIR) envOverrides.dataDir = process.env.AGENT_MEMORY_DATA_DIR;
  const envLanguage = hasExplicitLanguage(process.env.AGENT_MEMORY_LANGUAGE)
    ? process.env.AGENT_MEMORY_LANGUAGE.trim()
    : null;
  if (envLanguage) {
    envOverrides.language = envLanguage;
  }
  if (process.env.AGENT_MEMORY_PROVIDER && matchedPreset) {
    envOverrides.provider = activePreset.id;
  }
  if (process.env.AGENT_MEMORY_API_URL) {
    envOverrides.apiUrl = process.env.AGENT_MEMORY_API_URL;
  } else if (!fileCfg.apiUrl && activePreset.id === "openai" && process.env.OPENAI_BASE_URL) {
    envOverrides.apiUrl = `${process.env.OPENAI_BASE_URL.replace(/\/+$/, "")}/chat/completions`;
  }
  if (process.env.AGENT_MEMORY_DREAM_MODEL) {
    envOverrides.dreaming = { model: process.env.AGENT_MEMORY_DREAM_MODEL };
  }
  if (process.env.AGENT_MEMORY_REC_MODEL) {
    envOverrides.recommender = { ...envOverrides.recommender, model: process.env.AGENT_MEMORY_REC_MODEL };
  }
  if (process.env.AGENT_MEMORY_EXCLUDED_PROJECTS !== undefined && process.env.AGENT_MEMORY_EXCLUDED_PROJECTS.trim()) {
    envOverrides.privacy = {
      excludedProjects: normalizeExcludedProjects(process.env.AGENT_MEMORY_EXCLUDED_PROJECTS),
    };
  }

  cfg = deepMerge(cfg, envOverrides);
  cfg = deepMerge(cfg, restOverrides);

  cfg.provider = activePreset.id;
  if (typeof cfg.apiUrl !== "string" || !cfg.apiUrl.trim()) {
    cfg.apiUrl = activePreset.apiUrl;
  }
  if (typeof cfg.dreaming?.model !== "string" || !cfg.dreaming.model.trim()) {
    cfg.dreaming = { ...cfg.dreaming, model: activePreset.dreamingModel };
  }
  if (typeof cfg.recommender?.model !== "string" || !cfg.recommender.model.trim()) {
    cfg.recommender = { ...cfg.recommender, model: activePreset.recommenderModel };
  }

  const rawApiKeyFile =
    restOverrides.apiKeyFile ||
    process.env.AGENT_MEMORY_API_KEY_FILE ||
    fileCfg.apiKeyFile ||
    null;
  const apiKeyFile = rawApiKeyFile ? expandHome(rawApiKeyFile) : null;
  cfg.apiKeyFile = apiKeyFile;

  const providerEnvAuth = resolveProviderApiKeyFromEnv(activePreset);
  let apiKeySource = null;

  if (restOverrides.apiKey) {
    cfg.apiKey = restOverrides.apiKey;
    apiKeySource = "override";
  } else if (restOverrides.apiKeyFile) {
    const fileRes = readApiKeyFileDetailed(expandHome(restOverrides.apiKeyFile));
    if (fileRes.warning) configWarnings.push(fileRes.warning);
    if (fileRes.value) {
      cfg.apiKey = fileRes.value;
      apiKeySource = "override:apiKeyFile";
    } else if (process.env.AGENT_MEMORY_API_KEY) {
      cfg.apiKey = process.env.AGENT_MEMORY_API_KEY;
      apiKeySource = "env:AGENT_MEMORY_API_KEY";
    } else if (fileCfg.apiKey) {
      cfg.apiKey = fileCfg.apiKey;
      apiKeySource = "config:apiKey";
    } else if (providerEnvAuth) {
      cfg.apiKey = providerEnvAuth.apiKey;
      apiKeySource = providerEnvAuth.apiKeySource;
    } else {
      cfg.apiKey = null;
      apiKeySource = null;
    }
  } else if (process.env.AGENT_MEMORY_API_KEY) {
    cfg.apiKey = process.env.AGENT_MEMORY_API_KEY;
    apiKeySource = "env:AGENT_MEMORY_API_KEY";
  } else if (process.env.AGENT_MEMORY_API_KEY_FILE) {
    const fileRes = readApiKeyFileDetailed(expandHome(process.env.AGENT_MEMORY_API_KEY_FILE));
    if (fileRes.warning) configWarnings.push(fileRes.warning);
    if (fileRes.value) {
      cfg.apiKey = fileRes.value;
      apiKeySource = "env:AGENT_MEMORY_API_KEY_FILE";
    } else if (fileCfg.apiKey) {
      cfg.apiKey = fileCfg.apiKey;
      apiKeySource = "config:apiKey";
    } else if (providerEnvAuth) {
      cfg.apiKey = providerEnvAuth.apiKey;
      apiKeySource = providerEnvAuth.apiKeySource;
    } else {
      cfg.apiKey = null;
      apiKeySource = null;
    }
  } else if (fileCfg.apiKey) {
    cfg.apiKey = fileCfg.apiKey;
    apiKeySource = "config:apiKey";
  } else {
    let fromFile = null;
    if (apiKeyFile) {
      const fileRes = readApiKeyFileDetailed(apiKeyFile);
      if (fileRes.warning) configWarnings.push(fileRes.warning);
      fromFile = fileRes.value;
    }
    if (fromFile) {
      cfg.apiKey = fromFile;
      apiKeySource = "config:apiKeyFile";
    } else if (providerEnvAuth) {
      cfg.apiKey = providerEnvAuth.apiKey;
      apiKeySource = providerEnvAuth.apiKeySource;
    } else {
      cfg.apiKey = null;
      apiKeySource = null;
    }
  }

  const resolvedTopRetry = resolveRetryConfig(cfg.retry, DEFAULT_CONFIG.retry);
  const resolvedDreamingRetry = resolveRetryConfig(cfg.dreaming?.retry, resolvedTopRetry);
  const resolvedRecommenderRetry = resolveRetryConfig(cfg.recommender?.retry, DEFAULT_CONFIG.recommender.retry);

  const dreamingApiUrl =
    typeof cfg.dreaming?.apiUrl === "string" && cfg.dreaming.apiUrl.trim()
      ? cfg.dreaming.apiUrl.trim()
      : null;
  const recommenderApiUrl =
    typeof cfg.recommender?.apiUrl === "string" && cfg.recommender.apiUrl.trim()
      ? cfg.recommender.apiUrl.trim()
      : null;

  const dreamingAuth = resolveScopedApiKey("dreaming", {
    overrideSection: restOverrides.dreaming,
    fileSection: fileCfg.dreaming,
    topApiKey: cfg.apiKey,
    topApiKeySource: apiKeySource,
    topApiKeyFile: apiKeyFile,
    effectiveApiUrl: dreamingApiUrl || cfg.apiUrl,
    configWarnings,
  });
  const recommenderAuth = resolveScopedApiKey("recommender", {
    overrideSection: restOverrides.recommender,
    fileSection: fileCfg.recommender,
    topApiKey: cfg.apiKey,
    topApiKeySource: apiKeySource,
    topApiKeyFile: apiKeyFile,
    effectiveApiUrl: recommenderApiUrl || cfg.apiUrl,
    configWarnings,
  });

  const dataDir = expandHome(cfg.dataDir);
  const configDir = expandHome(cfg.configDir);
  const resolvedLanguage = normalizeLanguage(cfg.language, DEFAULT_LANGUAGE);
  const rawRecommenderLanguage = hasExplicitLanguage(restOverrides.recommender?.language)
    ? restOverrides.recommender.language
    : hasExplicitLanguage(restOverrides.language)
      ? restOverrides.language
      : envLanguage
        ? envLanguage
        : hasExplicitLanguage(fileCfg.recommender?.language)
          ? fileCfg.recommender.language
          : resolvedLanguage;
  const resolvedRecommenderLanguage = normalizeLanguage(rawRecommenderLanguage, resolvedLanguage);

  const cursorDirExpanded = expandHome(cfg.targets.cursor.dir);
  const hasExplicitCursorRulesFile =
    fileCfg?.targets?.cursor?.rulesFile !== undefined ||
    restOverrides?.targets?.cursor?.rulesFile !== undefined;
  const cursorRulesFileExpanded = hasExplicitCursorRulesFile
    ? expandHome(cfg.targets.cursor.rulesFile)
    : cfg.targets.cursor.dir !== DEFAULT_CONFIG.targets.cursor.dir
      ? path.join(cursorDirExpanded, "rules", "agent-memory.mdc")
      : expandHome(cfg.targets.cursor.rulesFile);

  return {
    ...cfg,
    provider: activePreset.id,
    providerPreset: activePreset,
    retry: resolvedTopRetry,
    language: resolvedLanguage,
    configPath,
    configLoaded,
    configWarnings,
    apiKeySource,
    configDir,
    dataDir,
    archiveDbPath: path.join(dataDir, "archive.sqlite"),
    repoDir: path.join(dataDir, "memory"),
    memoryMdPath: path.join(dataDir, "memory", "MEMORY.md"),
    indexMdPath: path.join(dataDir, "memory", "INDEX.md"),
    recentMdPath: path.join(dataDir, "RECENT.md"),
    statePath: path.join(dataDir, "state.json"),
    almaSettingsSnapshotPath: path.join(dataDir, "alma-settings-snapshot.json"),
    lockPath: path.join(dataDir, "agent-memory.lock"),
    dreamLockPath: path.join(dataDir, "dream.lock"),
    backupsDir: cfg.backup?.dir ? expandHome(cfg.backup.dir) : path.join(dataDir, "backups"),
    dreaming: {
      ...cfg.dreaming,
      apiUrl: dreamingApiUrl,
      apiKeyFile: dreamingAuth.apiKeyFile,
      apiKey: dreamingAuth.apiKey,
      apiKeySource: dreamingAuth.apiKeySource,
      retry: resolvedDreamingRetry,
    },
    recommender: {
      ...cfg.recommender,
      language: resolvedRecommenderLanguage,
      apiUrl: recommenderApiUrl,
      apiKeyFile: recommenderAuth.apiKeyFile,
      apiKey: recommenderAuth.apiKey,
      apiKeySource: recommenderAuth.apiKeySource,
      retry: resolvedRecommenderRetry,
    },
    privacy: {
      stripPrivateTags: cfg.privacy?.stripPrivateTags !== false,
      excludedProjects: normalizeExcludedProjects(cfg.privacy?.excludedProjects),
    },
    sources: {
      alma: {
        ...cfg.sources.alma,
        dbPath: expandHome(cfg.sources.alma.dbPath),
      },
      obelisk: {
        ...cfg.sources.obelisk,
        dbPath: expandHome(cfg.sources.obelisk.dbPath),
      },
      antigravity: {
        ...cfg.sources.antigravity,
        brainDir: expandHome(cfg.sources.antigravity.brainDir),
      },
      claude: {
        ...cfg.sources.claude,
        projectsDir: expandHome(cfg.sources.claude.projectsDir),
      },
      codex: {
        ...cfg.sources.codex,
        sessionsDir: expandHome(cfg.sources.codex.sessionsDir),
      },
      cursor: {
        ...cfg.sources.cursor,
        storageDir: expandHome(cfg.sources.cursor.storageDir),
      },
    },
    targets: {
      alma: {
        ...cfg.targets.alma,
        dir: expandHome(cfg.targets.alma.dir),
        memoryFile: expandHome(cfg.targets.alma.memoryFile),
      },
      pi: {
        ...cfg.targets.pi,
        dir: expandHome(cfg.targets.pi.dir),
        agentsFile: expandHome(cfg.targets.pi.agentsFile),
      },
      antigravity: {
        ...cfg.targets.antigravity,
        geminiFile: expandHome(cfg.targets.antigravity.geminiFile),
        mcpConfigPath: expandHome(cfg.targets.antigravity.mcpConfigPath),
      },
      claude: {
        ...cfg.targets.claude,
        dir: expandHome(cfg.targets.claude.dir),
        claudeFile: expandHome(cfg.targets.claude.claudeFile),
        mcpConfigPath: expandHome(cfg.targets.claude.mcpConfigPath),
      },
      codex: {
        ...cfg.targets.codex,
        dir: expandHome(cfg.targets.codex.dir),
        agentsFile: expandHome(cfg.targets.codex.agentsFile),
        configPath: expandHome(cfg.targets.codex.configPath),
      },
      cursor: {
        ...cfg.targets.cursor,
        dir: cursorDirExpanded,
        rulesFile: cursorRulesFileExpanded,
        mcpConfigPath: expandHome(cfg.targets.cursor.mcpConfigPath),
      },
    },
  };
}
