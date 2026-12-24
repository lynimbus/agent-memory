/**
 * Configuration loader for agent-memory.
 * Precedence: CLI/explicit overrides > AGENT_MEMORY_* env vars > config.json > defaults
 * (with OPENAI_* env vars as fallback when API URL/key are unset).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandHome(p) {
  if (!p || typeof p !== "string") return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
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
 * Compatible boolean switch reader for config sections.
 * Accepts both `enabled` (recentConversations, recommender) and `enable` (sources.*, targets.*)
 * without mutating or migrating existing config.json / Home Manager schemas.
 * If both boolean keys are present (e.g. after merging user config with DEFAULT_CONFIG),
 * an explicit `false` on either key disables the section.
 */
export function normalizeRecommenderLanguage(raw) {
  return String(raw ?? "").trim().toLowerCase() === "zh" ? "zh" : "en";
}

export function isEnabled(section, defaultValue = true) {
  if (!section || typeof section !== "object") return Boolean(defaultValue);
  const hasEnabled = typeof section.enabled === "boolean";
  const hasEnable = typeof section.enable === "boolean";
  if (hasEnabled && hasEnable) return section.enabled && section.enable;
  if (hasEnabled) return section.enabled;
  if (hasEnable) return section.enable;
  return Boolean(defaultValue);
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
      enable: true,
      dir: "~/.config/alma",
      memoryFile: "~/.config/alma/MEMORY.md",
      mcpServerName: "agent-memory",
      apiUrl: "http://127.0.0.1:23001",
      autoRetrieve: true,
      maxRetrievedMemories: 5,
    },
    pi: {
      enable: true,
      dir: "~/.pi/agent",
      agentsFile: "~/.pi/agent/AGENTS.md",
    },
    antigravity: {
      enable: true,
      geminiFile: "~/.gemini/GEMINI.md",
      mcpConfigPath: "~/.gemini/config/mcp_config.json",
      mcpServerName: "agent-memory",
    },
  },
};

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

function readApiKeyFile(filePath) {
  if (!filePath || typeof filePath !== "string") return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const value = fs.readFileSync(filePath, "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

export function loadConfig(overrides = {}) {
  const configPath = expandHome(
    overrides.configPath ||
      process.env.AGENT_MEMORY_CONFIG ||
      path.join(DEFAULT_CONFIG.configDir, "config.json"),
  );

  let fileCfg = {};
  if (configPath && fs.existsSync(configPath)) {
    fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  }

  let cfg = deepMerge(DEFAULT_CONFIG, fileCfg);

  const envOverrides = {};
  if (process.env.AGENT_MEMORY_DATA_DIR) envOverrides.dataDir = process.env.AGENT_MEMORY_DATA_DIR;
  if (process.env.AGENT_MEMORY_API_URL) {
    envOverrides.apiUrl = process.env.AGENT_MEMORY_API_URL;
  } else if (!fileCfg.apiUrl && process.env.OPENAI_BASE_URL) {
    envOverrides.apiUrl = `${process.env.OPENAI_BASE_URL.replace(/\/+$/, "")}/chat/completions`;
  }
  if (process.env.AGENT_MEMORY_DREAM_MODEL) {
    envOverrides.dreaming = { model: process.env.AGENT_MEMORY_DREAM_MODEL };
  }
  if (process.env.AGENT_MEMORY_REC_MODEL) {
    envOverrides.recommender = { model: process.env.AGENT_MEMORY_REC_MODEL };
  }
  if (process.env.AGENT_MEMORY_EXCLUDED_PROJECTS !== undefined && process.env.AGENT_MEMORY_EXCLUDED_PROJECTS.trim()) {
    envOverrides.privacy = {
      excludedProjects: normalizeExcludedProjects(process.env.AGENT_MEMORY_EXCLUDED_PROJECTS),
    };
  }

  cfg = deepMerge(cfg, envOverrides);
  cfg = deepMerge(cfg, overrides);

  const rawApiKeyFile =
    overrides.apiKeyFile ||
    process.env.AGENT_MEMORY_API_KEY_FILE ||
    fileCfg.apiKeyFile ||
    null;
  const apiKeyFile = rawApiKeyFile ? expandHome(rawApiKeyFile) : null;
  cfg.apiKeyFile = apiKeyFile;

  if (overrides.apiKey) {
    cfg.apiKey = overrides.apiKey;
  } else if (overrides.apiKeyFile) {
    cfg.apiKey =
      readApiKeyFile(expandHome(overrides.apiKeyFile)) ||
      process.env.AGENT_MEMORY_API_KEY ||
      fileCfg.apiKey ||
      process.env.OPENAI_API_KEY ||
      null;
  } else if (process.env.AGENT_MEMORY_API_KEY) {
    cfg.apiKey = process.env.AGENT_MEMORY_API_KEY;
  } else if (process.env.AGENT_MEMORY_API_KEY_FILE) {
    cfg.apiKey =
      readApiKeyFile(expandHome(process.env.AGENT_MEMORY_API_KEY_FILE)) ||
      fileCfg.apiKey ||
      process.env.OPENAI_API_KEY ||
      null;
  } else if (!fileCfg.apiKey) {
    cfg.apiKey = readApiKeyFile(apiKeyFile) || process.env.OPENAI_API_KEY || null;
  }

  const dataDir = expandHome(cfg.dataDir);
  const configDir = expandHome(cfg.configDir);

  return {
    ...cfg,
    configPath,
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
    recommender: {
      ...cfg.recommender,
      language: normalizeRecommenderLanguage(cfg.recommender?.language),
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
    },
  };
}
